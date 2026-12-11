/**
 * fetch_video：页面元数据提取、媒体地址发现、HEAD 探测、直链下载与边界情况
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractVideoMetadata, parseIsoDuration } from '../../src/fetcher/video-info.js';
import { handleFetchVideo, VideoFetchError, type FetchVideoToolDeps } from '../../src/tools/fetch-video.js';
import { makeResponse } from './helpers/mock-response.js';

function deps(overrides: Partial<FetchVideoToolDeps> = {}): FetchVideoToolDeps {
  return {
    ssrfGuard: {
      validateUrl: async () => ({ safe: true }),
      getDispatcher: () => undefined,
    } as unknown as FetchVideoToolDeps['ssrfGuard'],
    defaultTimeoutMs: 5000,
    ...overrides,
  };
}

describe('parseIsoDuration', () => {
  it('换算 ISO 8601 时长，非法输入返回 undefined', () => {
    expect(parseIsoDuration('PT1H2M33S')).toBe(3753);
    expect(parseIsoDuration('PT45S')).toBe(45);
    expect(parseIsoDuration('PT1.5S')).toBe(2);
    expect(parseIsoDuration('P0D')).toBeUndefined();
    expect(parseIsoDuration('1:30')).toBeUndefined();
    expect(parseIsoDuration(undefined)).toBeUndefined();
  });
});

describe('extractVideoMetadata', () => {
  it('合并 Open Graph / JSON-LD / video 标签 / 脚本内地址，可下载的排前面', () => {
    const html = `<!doctype html><html><head>
      <title>页面标题</title>
      <meta property="og:title" content="OG 标题">
      <meta property="og:description" content="简介">
      <meta property="og:site_name" content="示例站">
      <meta property="og:image" content="/cover.jpg">
      <meta property="og:video:secure_url" content="https://cdn.test/movie.mp4">
      <script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'VideoObject',
        name: 'JSON-LD 标题',
        duration: 'PT2M5S',
        uploadDate: '2026-01-02',
        thumbnailUrl: ['https://cdn.test/lg.jpg'],
        embedUrl: 'https://cdn.test/player/1',
      })}</script>
    </head><body>
      <video poster="https://cdn.test/poster.jpg" src="https://cdn.test/movie.mp4"></video>
      <script>var cfg = {"hls":"https://cdn.test/stream/master.m3u8"};</script>
    </body></html>`;

    const meta = extractVideoMetadata(html, 'https://site.test/watch/1');

    expect(meta.title).toBe('OG 标题');
    expect(meta.description).toBe('简介');
    expect(meta.siteName).toBe('示例站');
    expect(meta.thumbnailUrl).toBe('https://site.test/cover.jpg');
    expect(meta.durationSeconds).toBe(125);
    expect(meta.uploadDate).toBe('2026-01-02');
    expect(meta.media.map(m => [m.url, m.kind])).toEqual([
      ['https://cdn.test/movie.mp4', 'direct'],
      ['https://cdn.test/stream/master.m3u8', 'hls'],
      ['https://cdn.test/player/1', 'embed'],
    ]);
    expect(meta.warnings).toEqual([]);
  });

  it('没有媒体地址时给出提示；只有流清单时说明无法直接下载', () => {
    const empty = extractVideoMetadata('<html><head><title>t</title></head><body>空</body></html>', 'https://site.test/x');
    expect(empty.title).toBe('t');
    expect(empty.media).toEqual([]);
    expect(empty.warnings.join()).toContain('没有找到任何可用的媒体地址');

    const hlsOnly = extractVideoMetadata(
      '<html><body><script>src="https://cdn.test/a.m3u8"</script></body></html>',
      'https://site.test/x',
    );
    expect(hlsOnly.media[0]).toMatchObject({ kind: 'hls' });
    expect(hlsOnly.warnings.join()).toContain('没有可直接下载的视频文件');
  });
});

describe('handleFetchVideo', () => {
  const fetchMock = vi.fn();
  let tempDir: string;

  beforeEach(async () => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    tempDir = await mkdtemp(join(tmpdir(), 'ps-video-'));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(tempDir, { recursive: true, force: true });
  });

  const PAGE = `<!doctype html><html><head>
    <title>视频页</title>
    <meta property="og:title" content="一段视频">
    <meta property="og:video" content="https://cdn.test/v.mp4">
    <meta property="og:image" content="https://cdn.test/cover.png">
  </head><body>ok</body></html>`;

  it('解析页面并用 HEAD 探测直链类型与体积', async () => {
    fetchMock.mockImplementation(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      if (init?.method === 'HEAD') {
        const head = new Response(null, { headers: { 'content-type': 'video/mp4', 'content-length': '2048' } });
        Object.defineProperty(head, 'url', { value: url, configurable: true });
        return head;
      }
      return makeResponse(PAGE, { url });
    });

    const { result, image } = await handleFetchVideo({ url: 'https://site.test/watch/1' }, deps());

    expect(image).toBeUndefined();
    expect(result).toMatchObject({
      pageUrl: 'https://site.test/watch/1',
      title: '一段视频',
      thumbnailUrl: 'https://cdn.test/cover.png',
      durationSeconds: undefined,
    });
    expect(result.media).toHaveLength(1);
    expect(result.media[0]).toMatchObject({
      url: 'https://cdn.test/v.mp4',
      kind: 'direct',
      probed: true,
      contentType: 'video/mp4',
      sizeBytes: 2048,
    });
  });

  it('调用方直接给直链时跳过页面解析，mode=download 落盘', async () => {
    const bytes = Buffer.from('fake-mp4-payload');
    fetchMock.mockImplementation(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      if (init?.method === 'HEAD') {
        const head = new Response(null, { headers: { 'content-type': 'video/mp4' } });
        Object.defineProperty(head, 'url', { value: url, configurable: true });
        return head;
      }
      const response = new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } });
      Object.defineProperty(response, 'url', { value: url, configurable: true });
      return response;
    });

    const savePath = join(tempDir, 'out.mp4');
    const { result } = await handleFetchVideo({ url: 'https://cdn.test/clip.mp4', mode: 'download', savePath }, deps());

    expect(result.media[0]).toMatchObject({ kind: 'direct', via: '调用方直接给出的地址' });
    expect(result.downloaded).toMatchObject({ path: savePath, bytes: bytes.length, url: 'https://cdn.test/clip.mp4' });
    expect(await readFile(savePath)).toEqual(bytes);
  });

  it('只有流媒体清单时下载请求明确失败', async () => {
    fetchMock.mockResolvedValue(makeResponse(
      '<html><body><script>src="https://cdn.test/a.m3u8"</script></body></html>',
      { url: 'https://site.test/live' },
    ));
    const error = await handleFetchVideo({ url: 'https://site.test/live', mode: 'download' }, deps()).catch(e => e);
    expect(error).toBeInstanceOf(VideoFetchError);
    expect(error.code).toBe('NO_DOWNLOADABLE_MEDIA');
    expect(error.message).toContain('m3u8');
  });

  it('thumbnail=true 时把封面作为图片内容块返回', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    fetchMock.mockImplementation(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      if (init?.method === 'HEAD') {
        const head = new Response(null, { headers: { 'content-type': 'video/mp4' } });
        Object.defineProperty(head, 'url', { value: url, configurable: true });
        return head;
      }
      if (url.endsWith('cover.png')) {
        const response = new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } });
        Object.defineProperty(response, 'url', { value: url, configurable: true });
        return response;
      }
      return makeResponse(PAGE, { url });
    });

    const { image } = await handleFetchVideo({ url: 'https://site.test/watch/1', thumbnail: true }, deps());
    expect(image?.mimeType).toBe('image/png');
  });

  it('图片地址提示改用 fetch_image', async () => {
    const response = new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'content-type': 'image/png' } });
    Object.defineProperty(response, 'url', { value: 'https://site.test/a.png', configurable: true });
    fetchMock.mockResolvedValue(response);

    const error = await handleFetchVideo({ url: 'https://site.test/a.png' }, deps()).catch(e => e);
    expect(error).toBeInstanceOf(VideoFetchError);
    expect(error.message).toContain('fetch_image');
  });

  it('无扩展名的直链按响应类型认定，不做 HTML 解析', async () => {
    fetchMock.mockImplementation(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      if (init?.method === 'HEAD') {
        const head = new Response(null, { headers: { 'content-type': 'video/mp4', 'content-length': '99' } });
        Object.defineProperty(head, 'url', { value: url, configurable: true });
        return head;
      }
      const response = new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } });
      Object.defineProperty(response, 'url', { value: url, configurable: true });
      return response;
    });

    const { result } = await handleFetchVideo({ url: 'https://cdn.test/signed?token=abc' }, deps());
    expect(result.media[0]).toMatchObject({ kind: 'direct', via: '响应类型 video/*', type: 'video/mp4' });
  });
});
