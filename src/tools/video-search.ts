/**
 * video_search 工具 — 多引擎视频搜索
 *
 * 与 image_search 同一套骨架：缓存 → 并发合并 → 引擎亲和 → 降级链 → 去重 → 重新编号。
 * 与图片的差异：
 * - 没有缩略图内联（视频封面通常由调用方按需自己取，或用 fetch_image 取）
 * - 视频竖版能接受的参数很少，schema 里只暴露 query / engine / count / page；
 *   引擎不支持翻页时（搜狗）明确给出 warning，而不是静默返回第 1 页
 */

import type { VideoSearchRequest, VideoSearchResponse, VideoSearchResult } from '../engines/engine-interface.js';
import type { EngineRegistry } from '../engines/engine-registry.js';
import type { EngineSelector } from '../engines/engine-selector.js';
import type { CacheProvider } from '../cache/cache-interface.js';
import { supportsVideoPaging } from '../engines/engine-capabilities.js';
import { normalizeUrl } from '../utils/dedup.js';
import { ToolInputError } from './tool-errors.js';
import { getLogger, redactQuery } from '../utils/logger.js';
import { fallbackWarning, runWithFallback, type EngineRateLimiters } from './search-runner.js';
import {
  buildEngineAffinityKey,
  buildSearchCacheKey,
  raceSignal,
  readAffinity,
  shouldCacheResponse,
  SingleFlight,
  writeAffinity,
} from './web-search.js';

export interface VideoSearchToolDeps {
  cache: CacheProvider;
  engineRegistry: EngineRegistry;
  engineSelector: EngineSelector;
  limiters?: EngineRateLimiters;
  /** 整个降级循环的总时长上限（毫秒） */
  deadlineMs?: number;
  /** 单个引擎一次尝试的时长上限（毫秒），包含在 deadlineMs 之内 */
  engineTimeoutMs?: number;
}

function deduplicateVideoResults(results: VideoSearchResult[]): VideoSearchResult[] {
  const seen = new Set<string>();
  return results.filter(r => {
    const key = normalizeUrl(r.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function handleVideoSearch(
  request: VideoSearchRequest,
  deps: VideoSearchToolDeps,
  signal?: AbortSignal,
): Promise<VideoSearchResponse> {
  const logger = getLogger();
  const req: VideoSearchRequest = {
    ...request,
    query: request.query.trim(),
    count: request.count ?? 10,
    page: request.page ?? 1,
  };
  delete req.signal;
  if (!req.query) throw new ToolInputError('query 不能为空');

  const cacheKey = buildSearchCacheKey('video', req as VideoSearchRequest & Record<string, unknown>);
  try {
    const cached = await deps.cache.get<VideoSearchResponse>(cacheKey);
    if (cached) {
      logger.debug('视频搜索缓存命中', { query: redactQuery(req.query), engine: cached.engine });
      return { ...cached, cached: true, results: cached.results.map(r => ({ ...r })) };
    }
  } catch (error) {
    logger.warn('读取视频搜索缓存失败', { error });
  }

  // 合并并发：共享请求不绑定单个调用方的 signal，调用方取消只是停止等待
  const shared = videoFlights.run(cacheKey, () => searchVideosUncached(req, cacheKey, deps));
  const response = await raceSignal(shared, signal);
  return { ...response, results: response.results.map(r => ({ ...r })) };
}

const videoFlights = new SingleFlight<VideoSearchResponse>();

async function searchVideosUncached(
  req: VideoSearchRequest,
  cacheKey: string,
  deps: VideoSearchToolDeps,
): Promise<VideoSearchResponse> {
  const logger = getLogger();
  const count = req.count ?? 10;
  const page = req.page ?? 1;

  // 自动选引擎的翻页：优先沿用第 1 页的引擎
  const affinityKey = buildEngineAffinityKey('video', req);
  const rankReq: VideoSearchRequest = { ...req };
  if (!req.engine && page > 1) {
    const sticky = await readAffinity(deps.cache, affinityKey);
    if (sticky) rankReq.engine = sticky;
  }

  // 翻页请求：能翻页的引擎排在前面，避免降级到只会重复第 1 页的引擎
  const candidates = deps.engineSelector.rankForVideo(rankReq, deps.engineRegistry, supportsVideoPaging);
  if (candidates.length === 0 && req.engine) {
    throw new ToolInputError(`引擎 "${req.engine}" 不支持视频搜索或当前不可用`);
  }

  const { engine, value: response, attempts } = await runWithFallback({
    candidates,
    limiters: deps.limiters,
    query: req.query,
    kind: 'video',
    isEmpty: !req.engine && page === 1 ? (r: VideoSearchResponse) => r.results.length === 0 : undefined,
    deadlineMs: deps.deadlineMs,
    engineTimeoutMs: deps.engineTimeoutMs,
    invoke: (e, sig) => {
      if (typeof e.videoSearch !== 'function') throw new Error('不支持视频搜索');
      return e.videoSearch({ ...req, signal: sig });
    },
  });

  const deduped = deduplicateVideoResults(response.results);
  response.results = deduped.slice(0, count).map((r, i) => ({ ...r, position: (page - 1) * count + i + 1 }));
  response.hasMore = response.hasMore && deduped.length >= count;
  response.engine = engine;
  response.page = page;
  response.cached = false;

  const warnings = [
    fallbackWarning(req.engine, engine, attempts),
    page > 1 && !supportsVideoPaging(engine)
      ? `引擎 ${engine} 不支持视频翻页，返回的是第 1 页结果`
      : undefined,
  ].filter((w): w is string => !!w);
  if (warnings.length) response.warnings = warnings;
  else delete response.warnings;

  if (!req.engine && page === 1) await writeAffinity(deps.cache, affinityKey, engine);

  // 指定引擎却降级到别的引擎时不缓存（缓存 key 是按请求的引擎算的）
  if (shouldCacheResponse(req.engine, engine, response.results.length)) {
    try {
      await deps.cache.set(cacheKey, response);
    } catch (error) {
      logger.warn('写入视频搜索缓存失败', { error });
    }
  }

  return response;
}
