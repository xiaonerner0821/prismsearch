/**
 * fetch_image 工具 — 按 URL 取图片本体
 *
 * image_search 只给地址，调用方（尤其是视觉模型）看不到图；fetch_page 又明确拒绝二进制内容。
 * 这个工具补上中间那一环：把图片真正取回来，按需返回成
 * - image：MCP image 内容块（base64 + mimeType），客户端可直接渲染 / 交给视觉模型看
 * - data-uri：文本形式的 data URI，便于写进 HTML / Markdown
 * - metadata：只报格式、尺寸、体积，不传图片本体
 *
 * 安全边界（与缩略图抓取同一套）：
 * - 走 SsrfGuard 调度的 http-client：建连时校验 IP，重定向逐跳校验，内网 / 云元数据地址直接拒绝
 * - 流式读取并限制体积，超过 maxBytes 立即中止
 * - 按真实文件头判断格式，不信 Content-Type；SVG 一律拒绝（可内嵌脚本）
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import type { SsrfGuard } from '../security/ssrf-guard.js';
import { httpRequest, HttpError } from '../utils/http-client.js';
import { INLINE_IMAGE_MIME_TYPES, sniffImage, type ImageInfo } from '../fetcher/image-info.js';
import { ToolInputError } from './tool-errors.js';

export type ImageFetchErrorCode = 'UNSUPPORTED_CONTENT_TYPE' | 'TOO_LARGE' | 'FETCH_FAILED' | 'SAVE_FAILED';

export class ImageFetchError extends Error {
  constructor(message: string, readonly code: ImageFetchErrorCode) {
    super(message);
    this.name = 'ImageFetchError';
  }
}

export const DEFAULT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const HARD_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export interface FetchImageParams {
  url: string;
  format?: 'image' | 'data-uri' | 'metadata';
  /** 保存到本地文件（绝对路径，或以目录结尾表示按 URL 文件名落地） */
  savePath?: string;
  maxBytes?: number;
  timeout?: number;
}

export interface FetchImageToolDeps {
  ssrfGuard: SsrfGuard;
  defaultTimeoutMs?: number;
  defaultMaxBytes?: number;
}

export interface ImageResource {
  finalUrl: string;
  contentType?: string;
  body: Uint8Array;
  info: ImageInfo;
}

export interface FetchImageResult {
  url: string;
  finalUrl: string;
  /** 服务端声明的 Content-Type */
  contentType?: string;
  /** 嗅探得到的真实类型 */
  mimeType?: string;
  format: string;
  bytes: number;
  width?: number;
  height?: number;
  savedPath?: string;
  base64Length?: number;
  dataUri?: string;
  fetchTime: number;
  warnings?: string[];
}

/** 取回图片字节并识别格式；非图片 / SVG / 超限都抛 ImageFetchError */
export async function fetchImageResource(
  url: string,
  options: { ssrfGuard: SsrfGuard; maxBytes: number; timeoutMs: number; signal?: AbortSignal },
): Promise<ImageResource> {
  const check = await options.ssrfGuard.validateUrl(url);
  if (!check.safe) {
    throw new ImageFetchError(`URL 被 SSRF 防护拒绝：${check.reason ?? '不允许的地址'}`, 'FETCH_FAILED');
  }

  let response;
  try {
    response = await httpRequest(url, {
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      dispatcher: options.ssrfGuard.getDispatcher(),
      redirect: 'manual-checked',
      validateUrl: async target => {
        const r = await options.ssrfGuard.validateUrl(target);
        if (!r.safe) throw new Error(r.reason ?? '不允许的地址');
      },
      throwOnHttpError: false,
      signal: options.signal,
      headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.9,*/*;q=0.1' },
    });
  } catch (error: unknown) {
    if (error instanceof HttpError && error.code === 'TOO_LARGE') {
      throw new ImageFetchError(`图片超过上限 ${options.maxBytes} 字节（可用 maxBytes 放宽，最大 ${HARD_IMAGE_MAX_BYTES}）`, 'TOO_LARGE');
    }
    throw error;
  }

  if (!response.ok) {
    throw new ImageFetchError(`抓取图片失败：HTTP ${response.status} ${response.statusText}`, 'FETCH_FAILED');
  }

  const contentType = response.headers.get('content-type') ?? undefined;
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (mime.includes('svg')) {
    throw new ImageFetchError(
      '不支持 SVG（可内嵌脚本，作为图片内联不安全）。需要 SVG 源码请用 fetch_page 以 text 读取',
      'UNSUPPORTED_CONTENT_TYPE',
    );
  }
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    throw new ImageFetchError(
      '该地址返回的是网页而不是图片：可能是图片防盗链或落地页。可先用 image_search 拿到原图地址，或用 fetch_page 读页面',
      'UNSUPPORTED_CONTENT_TYPE',
    );
  }

  const info = sniffImage(response.body);
  if (info.format === 'unknown') {
    throw new ImageFetchError(
      `内容不是可识别的图片格式（Content-Type: ${contentType ?? '未声明'}，前 8 字节 ${Buffer.from(response.body.subarray(0, 8)).toString('hex')}）`,
      'UNSUPPORTED_CONTENT_TYPE',
    );
  }

  return { finalUrl: response.url, contentType, body: response.body, info };
}

/** 目录（或以分隔符结尾）时按 URL 文件名拼出落地路径 */
function resolveSavePath(savePath: string, url: string, mimeType: string | undefined): string {
  const looksLikeDir = /[\\/]$/.test(savePath);
  const base = looksLikeDir ? resolve(savePath) : (isAbsolute(savePath) ? savePath : resolve(process.cwd(), savePath));
  if (!looksLikeDir) return base;

  // URL 解析失败时退回统一的默认文件名，不要拿空串去拼路径
  const fromUrl = (() => {
    try {
      return basename(new URL(url).pathname);
    } catch {
      return '';
    }
  })();
  let name = fromUrl || 'image';
  if (!extname(name)) {
    const ext = (mimeType ?? '').split('/')[1] ?? 'bin';
    name = `${name}.${ext === 'jpeg' ? 'jpg' : ext}`;
  }
  return join(base, name);
}

export interface FetchImageToolOutput {
  result: FetchImageResult;
  /** format=image 时给 MCP 层组装 image 内容块的 base64 */
  image?: { data: string; mimeType: string };
}

export async function handleFetchImage(
  params: FetchImageParams,
  deps: FetchImageToolDeps,
  signal?: AbortSignal,
): Promise<FetchImageToolOutput> {
  const started = Date.now();
  const url = params.url?.trim();
  if (!url) throw new ToolInputError('url 不能为空');
  if (!/^https?:\/\//i.test(url)) throw new ToolInputError('url 必须是 http(s) 地址');

  const format = params.format ?? 'image';
  const maxBytes = Math.min(params.maxBytes ?? deps.defaultMaxBytes ?? DEFAULT_IMAGE_MAX_BYTES, HARD_IMAGE_MAX_BYTES);
  if (maxBytes <= 0) throw new ToolInputError('maxBytes 必须是正整数');
  const timeoutMs = params.timeout ?? deps.defaultTimeoutMs ?? 15_000;

  const resource = await fetchImageResource(url, { ssrfGuard: deps.ssrfGuard, maxBytes, timeoutMs, signal });
  const { info } = resource;
  const warnings: string[] = [];

  const result: FetchImageResult = {
    url,
    finalUrl: resource.finalUrl,
    contentType: resource.contentType,
    mimeType: info.mimeType,
    format: info.format,
    bytes: resource.body.byteLength,
    width: info.width,
    height: info.height,
    fetchTime: Date.now() - started,
  };

  if (format === 'image' && (!info.mimeType || !INLINE_IMAGE_MIME_TYPES.includes(info.mimeType))) {
    throw new ImageFetchError(
      `格式 ${info.mimeType ?? info.format} 不能作为 MCP image 内容块内联（仅支持 png / jpeg / gif / webp），请改用 format=data-uri 或 format=metadata`,
      'UNSUPPORTED_CONTENT_TYPE',
    );
  }

  if (params.savePath) {
    const target = resolveSavePath(params.savePath, resource.finalUrl, info.mimeType);
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, resource.body);
      result.savedPath = target;
    } catch (error: unknown) {
      throw new ImageFetchError(`写入文件失败：${error instanceof Error ? error.message : String(error)}`, 'SAVE_FAILED');
    }
  }

  let image: FetchImageToolOutput['image'];
  if (format === 'image') {
    const base64 = Buffer.from(resource.body).toString('base64');
    image = { data: base64, mimeType: info.mimeType! };
    result.base64Length = base64.length;
  } else if (format === 'data-uri') {
    result.dataUri = `data:${info.mimeType ?? 'application/octet-stream'};base64,${Buffer.from(resource.body).toString('base64')}`;
  }

  if (info.width && info.height && info.width * info.height > 40_000_000) {
    warnings.push(`图片尺寸较大（${info.width}×${info.height}），部分客户端可能拒绝渲染`);
  }
  if (resource.body.byteLength >= maxBytes) {
    warnings.push('图片体积达到上限，可能不完整：可用 maxBytes 放宽后重试');
  }
  if (warnings.length) result.warnings = warnings;

  return { result, image };
}
