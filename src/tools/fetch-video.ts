/**
 * fetch_video 工具 — 视频页面解析与可选下载
 *
 * 两件事：
 * - mode=info（默认）：抓视频页面，提取标题 / 封面 / 时长 / 发布时间 / 上传者，
 *   以及页面里公开的媒体地址（mp4 / webm 直链、m3u8 / mpd 清单、播放器地址），
 *   并对前几个可下载直链发 HEAD 探测真实类型与体积
 * - mode=download：从上面找到的直链里挑第一个可下载的文件，流式下载到本地
 *
 * 边界与取舍：
 * - 不做解密、不绕过任何登录 / 付费 / 签名校验：只列页面里已经公开的地址
 * - 流媒体清单（m3u8 / mpd）需要 ffmpeg 之类拉流合并，这里只给出地址不下载
 * - 只抓静态 HTML；靠 JS 动态注入播放地址的站点可能拿不到直链，会带 warning 说明
 * - 下载走 utils/download 的流式通道，带 SSRF 逐跳校验与体积上限
 */

import { join, resolve, isAbsolute } from 'node:path';
import { getDataDir } from '../config/config-loader.js';
import type { SsrfGuard } from '../security/ssrf-guard.js';
import { httpRequest } from '../utils/http-client.js';
import { downloadToFile, resolveSavePath } from '../utils/download.js';
import { extractVideoMetadata, type VideoMediaCandidate, type VideoMetadata } from '../fetcher/video-info.js';
import { fetchImageResource } from './fetch-image.js';
import { ToolInputError } from './tool-errors.js';

export type VideoFetchErrorCode = 'FETCH_FAILED' | 'NO_DOWNLOADABLE_MEDIA' | 'SAVE_FAILED';

export class VideoFetchError extends Error {
  constructor(message: string, readonly code: VideoFetchErrorCode) {
    super(message);
    this.name = 'VideoFetchError';
  }
}

export const DEFAULT_VIDEO_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const HARD_VIDEO_DOWNLOAD_MAX_BYTES = 500 * 1024 * 1024;
/** 抓取视频页面 HTML 的上限（页面本身通常不大，但要够装下内联的播放配置） */
const PAGE_MAX_BYTES = 8 * 1024 * 1024;
/** 探测的候选地址数量上限：每条一次 HEAD，不必把整页都探一遍 */
const MAX_PROBES = 3;

export interface FetchVideoParams {
  url: string;
  mode?: 'info' | 'download';
  /** 下载落地路径；缺省写入 ~/.prismsearch/downloads/ */
  savePath?: string;
  /** 下载体积上限（字节），默认 50MB，最大 500MB */
  maxBytes?: number;
  timeout?: number;
  /** 是否对候选直链发 HEAD 探测类型与体积（默认 true） */
  probeMedia?: boolean;
  /** 是否把封面作为图片内容块一并返回（默认 false） */
  thumbnail?: boolean;
}

export interface FetchVideoToolDeps {
  ssrfGuard: SsrfGuard;
  defaultTimeoutMs?: number;
}

export interface ProbedMedia extends VideoMediaCandidate {
  /** 是否真的发过 HEAD 探测 */
  probed?: boolean;
  /** HEAD 返回的 Content-Type */
  contentType?: string;
  /** HEAD 返回的 Content-Length */
  sizeBytes?: number;
}

export interface FetchVideoResult {
  /** 调用方请求的地址 */
  pageUrl: string;
  /** 跟随重定向后的最终地址 */
  finalUrl: string;
  title?: string;
  description?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  uploadDate?: string;
  siteName?: string;
  media: ProbedMedia[];
  downloaded?: {
    path: string;
    bytes: number;
    contentType?: string;
    url: string;
  };
  fetchTime: number;
  warnings?: string[];
}

export interface FetchVideoToolOutput {
  result: FetchVideoResult;
  /** thumbnail=true 且封面可内联时的图片内容块 */
  image?: { data: string; mimeType: string };
}

/** 按扩展名判断这个地址本身是否就是媒体文件（省掉抓页面的往返） */
function mediaUrlKind(url: string): VideoMediaCandidate | undefined {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return undefined;
  }
  const map: Array<{ ext: string; kind: VideoMediaCandidate['kind']; type: string }> = [
    { ext: '.mp4', kind: 'direct', type: 'video/mp4' },
    { ext: '.m4v', kind: 'direct', type: 'video/mp4' },
    { ext: '.webm', kind: 'direct', type: 'video/webm' },
    { ext: '.mov', kind: 'direct', type: 'video/quicktime' },
    { ext: '.mkv', kind: 'direct', type: 'video/x-matroska' },
    { ext: '.m3u8', kind: 'hls', type: 'application/vnd.apple.mpegurl' },
    { ext: '.mpd', kind: 'dash', type: 'application/dash+xml' },
  ];
  const hit = map.find(m => pathname.endsWith(m.ext));
  return hit ? { url, kind: hit.kind, type: hit.type, via: '调用方直接给出的地址' } : undefined;
}

/** 默认落地路径：<数据目录>/downloads/video-<时间戳>.<ext> */
function defaultSavePath(url: string): string {
  const dir = join(getDataDir(), 'downloads');
  const ext = (() => {
    try {
      const pathname = new URL(url).pathname.toLowerCase();
      const match = /\.(mp4|m4v|webm|mov|mkv)$/.exec(pathname);
      return match ? match[1] : 'mp4';
    } catch {
      return 'mp4';
    }
  })();
  return join(dir, `video-${Date.now()}.${ext}`);
}

/** HEAD 探测候选地址的真实类型与体积；失败只标记未探测成功，不影响整体结果 */
async function probeMedia(
  candidates: VideoMediaCandidate[],
  deps: FetchVideoToolDeps,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProbedMedia[]> {
  const out: ProbedMedia[] = [...candidates];
  let probes = 0;
  for (const item of out) {
    if (item.kind !== 'direct' || probes >= MAX_PROBES) continue;
    probes++;
    try {
      const res = await httpRequest(item.url, {
        method: 'HEAD',
        timeoutMs: Math.min(timeoutMs, 10_000),
        // HEAD 没有响应体：体积上限只用来兜住异常服务器，不能按 Content-Length 拦截
        maxBytes: 1024,
        onTooLarge: 'truncate',
        dispatcher: deps.ssrfGuard.getDispatcher(),
        throwOnHttpError: false,
        signal,
      });
      if (!res.ok) continue;
      item.probed = true;
      item.contentType = res.headers.get('content-type') ?? undefined;
      const length = Number(res.headers.get('content-length'));
      if (Number.isFinite(length) && length > 0) item.sizeBytes = length;
    } catch {
      // 探测失败不影响结果：候选地址仍然列出来，调用方可以自己判断
    }
  }
  return out;
}

export async function handleFetchVideo(
  params: FetchVideoParams,
  deps: FetchVideoToolDeps,
  signal?: AbortSignal,
): Promise<FetchVideoToolOutput> {
  const started = Date.now();
  const url = params.url?.trim();
  if (!url) throw new ToolInputError('url 不能为空');
  if (!/^https?:\/\//i.test(url)) throw new ToolInputError('url 必须是 http(s) 地址');

  const mode = params.mode ?? 'info';
  const probe = params.probeMedia ?? true;
  const timeoutMs = params.timeout ?? deps.defaultTimeoutMs ?? 20_000;
  const warnings: string[] = [];

  // 1. 直接给了媒体地址：跳过页面解析
  const directMedia = mediaUrlKind(url);
  let metadata: VideoMetadata;
  let finalUrl = url;

  if (directMedia) {
    metadata = {
      pageUrl: url,
      media: [directMedia],
      warnings: [],
    };
  } else {
    const check = await deps.ssrfGuard.validateUrl(url);
    if (!check.safe) {
      throw new VideoFetchError(`URL 被 SSRF 防护拒绝：${check.reason ?? '不允许的地址'}`, 'FETCH_FAILED');
    }

    let response;
    try {
      response = await httpRequest(url, {
        timeoutMs,
        maxBytes: PAGE_MAX_BYTES,
        dispatcher: deps.ssrfGuard.getDispatcher(),
        redirect: 'manual-checked',
        validateUrl: async target => {
          const r = await deps.ssrfGuard.validateUrl(target);
          if (!r.safe) throw new Error(r.reason ?? '不允许的地址');
        },
        throwOnHttpError: false,
        onTooLarge: 'truncate',
        signal,
        headers: { Accept: 'text/html,application/xhtml+xml,video/*;q=0.8,*/*;q=0.5' },
      });
    } catch (error: unknown) {
      throw new VideoFetchError(
        `抓取视频页面失败：${error instanceof Error ? error.message : String(error)}`,
        'FETCH_FAILED',
      );
    }
    finalUrl = response.url;

    if (!response.ok) {
      throw new VideoFetchError(`抓取视频页面失败：HTTP ${response.status} ${response.statusText}`, 'FETCH_FAILED');
    }

    const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (mime.startsWith('image/')) {
      throw new VideoFetchError('这个地址返回的是图片：请改用 fetch_image', 'FETCH_FAILED');
    }
    if (mime.startsWith('video/')) {
      // 无扩展名的直链（签名地址常见）：按响应类型认定为可直接下载的视频
      metadata = {
        pageUrl: url,
        media: [{ url: finalUrl, kind: 'direct', type: mime, via: '响应类型 video/*' }],
        warnings: [],
      };
    } else {
      metadata = extractVideoMetadata(response.text(), finalUrl);
      if (response.truncated) warnings.push(`页面超过 ${PAGE_MAX_BYTES} 字节，只解析了前面部分，可能漏掉媒体地址`);
    }
  }

  warnings.push(...metadata.warnings);

  // 2. 可选：HEAD 探测直链
  const media: ProbedMedia[] = probe ? await probeMedia(metadata.media, deps, timeoutMs, signal) : metadata.media;

  const result: FetchVideoResult = {
    pageUrl: url,
    finalUrl,
    title: metadata.title,
    description: metadata.description,
    thumbnailUrl: metadata.thumbnailUrl,
    durationSeconds: metadata.durationSeconds,
    uploadDate: metadata.uploadDate,
    siteName: metadata.siteName,
    media,
    fetchTime: Date.now() - started,
  };

  // 3. 可选：下载
  if (mode === 'download') {
    const downloadable = media.find(item => item.kind === 'direct');
    if (!downloadable) {
      throw new VideoFetchError(
        '没有可直接下载的视频文件（只找到流媒体清单或播放器地址）。m3u8 / mpd 需要用 ffmpeg 之类的工具拉流合并，本工具不处理',
        'NO_DOWNLOADABLE_MEDIA',
      );
    }
    const maxBytes = Math.min(
      params.maxBytes ?? DEFAULT_VIDEO_DOWNLOAD_MAX_BYTES,
      HARD_VIDEO_DOWNLOAD_MAX_BYTES,
    );
    const savePath = params.savePath
      ? (isAbsolute(params.savePath) ? resolve(params.savePath) : resolveSavePath(params.savePath))
      : defaultSavePath(downloadable.url);

    const download = await downloadToFile({
      url: downloadable.url,
      savePath,
      maxBytes,
      timeoutMs: Math.max(timeoutMs, 60_000),
      dispatcher: deps.ssrfGuard.getDispatcher(),
      validateUrl: async target => {
        const r = await deps.ssrfGuard.validateUrl(target);
        if (!r.safe) throw new Error(r.reason ?? '不允许的地址');
      },
      signal,
    });
    result.downloaded = {
      path: download.path,
      bytes: download.bytes,
      contentType: download.contentType ?? downloadable.contentType,
      url: download.url,
    };
    result.fetchTime = Date.now() - started;
  }

  // 4. 可选：封面图内容块
  let image: FetchVideoToolOutput['image'];
  if (params.thumbnail && metadata.thumbnailUrl) {
    try {
      const cover = await fetchImageResource(metadata.thumbnailUrl, {
        ssrfGuard: deps.ssrfGuard,
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: Math.min(timeoutMs, 15_000),
        signal,
      });
      if (cover.info.mimeType) {
        image = { data: Buffer.from(cover.body).toString('base64'), mimeType: cover.info.mimeType };
      }
    } catch (error: unknown) {
      warnings.push(`封面图获取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (warnings.length) result.warnings = warnings;
  return { result, image };
}
