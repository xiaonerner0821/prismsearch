/**
 * video_search：引擎选择、翻页能力提示、去重与缓存
 */

import { describe, it, expect, vi } from 'vitest';
import { handleVideoSearch } from '../../src/tools/video-search.js';
import { EngineRegistry } from '../../src/engines/engine-registry.js';
import { EngineSelector } from '../../src/engines/engine-selector.js';
import { ToolInputError } from '../../src/tools/tool-errors.js';
import type { CacheProvider } from '../../src/cache/cache-interface.js';
import type { VideoSearchRequest, VideoSearchResponse, VideoSearchResult } from '../../src/engines/engine-interface.js';
import type { SearchProvider } from '../../src/engines/engine-interface.js';

function memCache(): CacheProvider {
  const store = new Map<string, unknown>();
  return {
    backend: 'memory',
    get: async <T>(k: string) => (store.has(k) ? structuredClone(store.get(k)) as T : null),
    set: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); },
    delete: async (k: string) => store.delete(k),
    clear: async () => store.clear(),
    has: async (k: string) => store.has(k),
    stats: async () => ({ backend: 'memory', size: store.size, hits: 0, misses: 0 }),
    cleanup: async () => 0,
    close: async () => undefined,
  };
}

function result(title: string, url: string): VideoSearchResult {
  return { title, url, thumbnailUrl: `${url}.jpg`, position: 0, source: 'fake' };
}

interface FakeOptions {
  available?: boolean;
  results?: VideoSearchResult[];
  hasMore?: boolean;
  throws?: Error;
}

function fakeEngine(name: string, options: FakeOptions = {}): SearchProvider & { calls: VideoSearchRequest[] } {
  const calls: VideoSearchRequest[] = [];
  return {
    name,
    displayName: name,
    calls,
    search: vi.fn(),
    getStatus: () => ({ name, available: options.available ?? true, latency: 10, successRate: 1 }),
    isAvailable: () => options.available ?? true,
    isVideoAvailable: () => options.available ?? true,
    getVideoStatus: () => ({ name, available: options.available ?? true, latency: 10, successRate: 1 }),
    tryAcquire: () => true,
    videoSearch: async (request: VideoSearchRequest): Promise<VideoSearchResponse> => {
      calls.push(request);
      if (options.throws) throw options.throws;
      return {
        results: options.results ?? [],
        engine: name,
        searchTime: 5,
        cached: false,
        page: request.page ?? 1,
        hasMore: options.hasMore ?? false,
      };
    },
  } as unknown as SearchProvider & { calls: VideoSearchRequest[] };
}

function setup(engines: SearchProvider[]) {
  const registry = new EngineRegistry();
  for (const engine of engines) registry.register(engine);
  const selector = new EngineSelector();
  return { registry, selector, cache: memCache() };
}

describe('handleVideoSearch', () => {
  it('自动选引擎、去重并按页偏移重新编号', async () => {
    const baidu = fakeEngine('baidu', { results: [result('A', 'https://v.test/a'), result('A', 'https://v.test/a'), result('B', 'https://v.test/b')] });
    const { registry, selector, cache } = setup([baidu]);

    const res = await handleVideoSearch({ query: '猫', count: 10, page: 2 }, { cache, engineRegistry: registry, engineSelector: selector });

    expect(res.engine).toBe('baidu');
    expect(res.results.map(r => r.url)).toEqual(['https://v.test/a', 'https://v.test/b']);
    expect(res.results.map(r => r.position)).toEqual([11, 12]);
    expect(res.cached).toBe(false);
  });

  it('同一请求第二次命中缓存', async () => {
    const baidu = fakeEngine('baidu', { results: [result('A', 'https://v.test/a')] });
    const { registry, selector, cache } = setup([baidu]);
    const deps = { cache, engineRegistry: registry, engineSelector: selector };

    await handleVideoSearch({ query: '狗' }, deps);
    const second = await handleVideoSearch({ query: '狗' }, deps);

    expect(second.cached).toBe(true);
    expect(baidu.calls).toHaveLength(1);
  });

  it('翻页时优先选能翻页的引擎；落在不能翻页的引擎上会明确提示', async () => {
    const baidu = fakeEngine('baidu', { results: [result('A', 'https://v.test/a')], available: false });
    const sogou = fakeEngine('sogou', { results: [result('B', 'https://v.test/b')] });
    const { registry, selector, cache } = setup([baidu, sogou]);

    const res = await handleVideoSearch({ query: '猫', page: 2 }, { cache, engineRegistry: registry, engineSelector: selector });

    expect(res.engine).toBe('sogou');
    expect(res.warnings?.join()).toContain('不支持视频翻页');
    expect(res.results[0]!.position).toBe(11);
  });

  it('指定引擎失败时降级并给出提示', async () => {
    const baidu = fakeEngine('baidu', { throws: new Error('boom') });
    const sogou = fakeEngine('sogou', { results: [result('B', 'https://v.test/b')] });
    const { registry, selector, cache } = setup([baidu, sogou]);

    const res = await handleVideoSearch({ query: '猫', engine: 'baidu' }, { cache, engineRegistry: registry, engineSelector: selector });

    expect(res.engine).toBe('sogou');
    expect(res.warnings?.join()).toContain('已降级到 sogou');
  });

  it('指定的引擎不支持视频搜索时直接报输入错误', async () => {
    const fake = fakeEngine('google');
    delete (fake as { videoSearch?: unknown }).videoSearch;
    const { registry, selector, cache } = setup([fake]);

    await expect(handleVideoSearch({ query: 'q', engine: 'google' }, { cache, engineRegistry: registry, engineSelector: selector }))
      .rejects.toBeInstanceOf(ToolInputError);
  });
});
