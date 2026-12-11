/**
 * 从视频页面的 HTML 中提取元数据与可直接播放 / 下载的媒体地址（纯函数，便于单测）
 *
 * 抓取顺序：Open Graph / Twitter Card 元信息 → JSON-LD VideoObject → <video>/<source> 标签
 * → 页面脚本里出现的 m3u8 / mp4 / webm 地址（B 站、抖音这类站点的播放地址只出现在脚本里）。
 *
 * 只做「发现」不做「解密」：带有签名过期、需要 Referer 才能播的地址原样给出，
 * 由调用方判断能不能用；这不属于绕过任何限制，只是把页面里已经公开的地址列出来。
 */

import * as cheerio from 'cheerio';
import { absoluteUrl } from '../engines/video-utils.js';

export type MediaKind = 'direct' | 'hls' | 'dash' | 'embed';

export interface VideoMediaCandidate {
  url: string;
  /** direct：可直接下载的容器文件；hls/dash：流媒体清单；embed：播放器页 */
  kind: MediaKind;
  /** 页面声明或按扩展名推断的 MIME 类型 */
  type?: string;
  /** 该地址来自哪里（og:video / json-ld / video 标签 / 页面脚本） */
  via: string;
}

export interface VideoMetadata {
  pageUrl: string;
  title?: string;
  description?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  uploadDate?: string;
  siteName?: string;
  media: VideoMediaCandidate[];
  /** 提取过程中的提示（例如只找到流媒体清单、没有可直接下载的文件） */
  warnings: string[];
}

const MEDIA_EXTENSIONS: Array<{ ext: string; kind: MediaKind; type: string }> = [
  { ext: '.mp4', kind: 'direct', type: 'video/mp4' },
  { ext: '.m4v', kind: 'direct', type: 'video/mp4' },
  { ext: '.webm', kind: 'direct', type: 'video/webm' },
  { ext: '.mov', kind: 'direct', type: 'video/quicktime' },
  { ext: '.mkv', kind: 'direct', type: 'video/x-matroska' },
  { ext: '.m3u8', kind: 'hls', type: 'application/vnd.apple.mpegurl' },
  { ext: '.mpd', kind: 'dash', type: 'application/dash+xml' },
  // DASH 分片不是可独立播放的文件，归到 dash
  { ext: '.m4s', kind: 'dash', type: 'video/iso.segment' },
];

/** 按扩展名判断媒体类型；识别不出时归为 embed */
function classify(url: string): { kind: MediaKind; type?: string } {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return { kind: 'embed' };
  }
  for (const { ext, kind, type } of MEDIA_EXTENSIONS) {
    if (pathname.endsWith(ext)) return { kind, type };
  }
  return { kind: 'embed' };
}

/** 把 ISO 8601 时长（PT1H2M33S）换算成秒 */
export function parseIsoDuration(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value.trim());
  if (!m) return undefined;
  const [, d, h, min, s] = m;
  if (d === undefined && h === undefined && min === undefined && s === undefined) return undefined;
  const seconds = Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0);
  // 0 时长没有意义（P0D / PT0S）：当作没给
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : undefined;
}

/** JSON-LD 里 thumbnailUrl / image 可能是字符串、数组或 ImageObject */
function firstImageUrl(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const url = firstImageUrl(item);
      if (url) return url;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return firstImageUrl(obj.url ?? obj.contentUrl ?? obj['@id']);
  }
  return undefined;
}

/** 深度优先在 JSON-LD 里找 VideoObject */
function findVideoObject(node: unknown): Record<string, unknown> | undefined {
  if (!node) return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findVideoObject(item);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof node !== 'object') return undefined;
  const obj = node as Record<string, unknown>;
  const type = obj['@type'];
  const types = Array.isArray(type) ? type : [type];
  if (types.some(t => typeof t === 'string' && /videoobject/i.test(t))) return obj;
  return findVideoObject(obj['@graph']);
}

/** 收集 JSON-LD 里的媒体地址（contentUrl / embedUrl / video 字段） */
function collectJsonLdMedia(obj: Record<string, unknown>, base: string, out: VideoMediaCandidate[]): void {
  const push = (value: unknown, via: string, forceEmbed = false): void => {
    const raw = typeof value === 'string'
      ? value
      : value && typeof value === 'object'
        ? (value as Record<string, unknown>).contentUrl ?? (value as Record<string, unknown>).url
        : undefined;
    if (typeof raw !== 'string') return;
    const url = absoluteUrl(raw, base);
    if (!url) return;
    const { kind, type } = classify(url);
    out.push({ url, kind: forceEmbed ? 'embed' : kind, type, via });
  };
  push(obj.contentUrl, 'json-ld');
  push(obj.embedUrl, 'json-ld', true);
  push(obj.video, 'json-ld');
}

/** 从脚本正文里扫出媒体地址（不少站点的播放地址只出现在内联 JSON 中） */
function collectScriptMedia(html: string, out: VideoMediaCandidate[], limit = 10): void {
  // 内联 JSON 里的地址常被转义成 https:\/\/…，两种写法都要认
  const pattern = /https?:\\?\/\\?\/[^\s"'\\<>]+?\.(?:m3u8|mpd|mp4|webm|mov|m4s)(?:\?[^\s"'\\<>]*)?/gi;
  const seen = new Set<string>();
  for (const match of html.matchAll(pattern)) {
    const url = match[0].replace(/\\\//g, '/');
    if (seen.has(url)) continue;
    seen.add(url);
    const { kind, type } = classify(url);
    out.push({ url, kind, type, via: '页面脚本' });
    if (seen.size >= limit) break;
  }
}

/** 提取视频页面的元数据与媒体候选地址 */
export function extractVideoMetadata(html: string, pageUrl: string): VideoMetadata {
  const $ = cheerio.load(html);
  const media: VideoMediaCandidate[] = [];
  const warnings: string[] = [];

  const meta = (selector: string): string | undefined => {
    const value = $(selector).first().attr('content')?.trim();
    return value || undefined;
  };

  let title = meta('meta[property="og:title"]') ?? meta('meta[name="twitter:title"]') ?? undefined;
  let description = meta('meta[property="og:description"]') ?? meta('meta[name="description"]') ?? undefined;
  let thumbnailUrl = absoluteUrl(
    meta('meta[property="og:image"]') ?? meta('meta[property="og:image:url"]') ?? meta('meta[name="twitter:image"]'),
    pageUrl,
  ) || undefined;
  const siteName = meta('meta[property="og:site_name"]') ?? undefined;
  let durationSeconds: number | undefined = (() => {
    const raw = meta('meta[property="og:video:duration"]') ?? meta('meta[itemprop="duration"]');
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  })();
  let uploadDate: string | undefined = meta('meta[itemprop="datePublished"]') ?? undefined;

  // Open Graph / Twitter 的媒体地址
  for (const selector of [
    'meta[property="og:video:secure_url"]',
    'meta[property="og:video:url"]',
    'meta[property="og:video"]',
    'meta[name="twitter:player:stream"]',
  ]) {
    const raw = meta(selector);
    if (!raw) continue;
    const url = absoluteUrl(raw, pageUrl);
    if (!url) continue;
    const { kind, type } = classify(url);
    media.push({ url, kind, type: meta('meta[property="og:video:type"]') ?? type, via: selector });
  }

  // JSON-LD VideoObject
  $('script[type="application/ld+json"]').each((_, el) => {
    const text = $(el).text().trim();
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      warnings.push('页面中有无法解析的 JSON-LD（可能是被注释掉的片段），已跳过');
      return;
    }
    const obj = findVideoObject(parsed);
    if (!obj) return;
    if (typeof obj.name === 'string') title = title ?? obj.name;
    if (typeof obj.description === 'string') description = description ?? obj.description;
    thumbnailUrl = thumbnailUrl ?? firstImageUrl(obj.thumbnailUrl ?? obj.image);
    durationSeconds = durationSeconds ?? parseIsoDuration(typeof obj.duration === 'string' ? obj.duration : undefined);
    if (typeof obj.uploadDate === 'string') uploadDate = uploadDate ?? obj.uploadDate;
    collectJsonLdMedia(obj, pageUrl, media);
  });

  // <video> / <source> 标签
  $('video').each((_, el) => {
    const $el = $(el);
    const poster = absoluteUrl($el.attr('poster'), pageUrl);
    if (poster && !thumbnailUrl) thumbnailUrl = poster;
    const src = absoluteUrl($el.attr('src'), pageUrl);
    if (src) {
      const { kind, type } = classify(src);
      media.push({ url: src, kind, type, via: 'video 标签' });
    }
    $el.find('source[src]').each((__, source) => {
      const url = absoluteUrl($(source).attr('src'), pageUrl);
      if (!url) return;
      const { kind, type } = classify(url);
      media.push({ url, kind, type: $(source).attr('type') ?? type, via: 'source 标签' });
    });
  });

  collectScriptMedia(html, media);

  // 去重（同一地址只留来源最可信的一条）并稳定排序：可下载的排前面，流媒体次之，播放器页最后
  const byUrl = new Map<string, VideoMediaCandidate>();
  for (const item of media) if (!byUrl.has(item.url)) byUrl.set(item.url, item);
  const rank: Record<MediaKind, number> = { direct: 0, hls: 1, dash: 2, embed: 3 };
  const candidates = [...byUrl.values()].sort((a, b) => rank[a.kind] - rank[b.kind]);

  if (candidates.length === 0) warnings.push('页面里没有找到任何可用的媒体地址（可能需要登录、付费或由 JS 动态加载）');
  else if (!candidates.some(c => c.kind === 'direct')) {
    warnings.push('只找到流媒体清单（m3u8 / mpd）或播放器地址，没有可直接下载的视频文件');
  }

  return {
    pageUrl,
    title: title ?? ($('title').first().text().trim() || undefined),
    description,
    thumbnailUrl,
    durationSeconds,
    uploadDate,
    siteName,
    media: candidates,
    warnings,
  };
}
