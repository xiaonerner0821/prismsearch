/**
 * 流式下载到文件
 *
 * http-client 的约定是「整个响应体读进内存」，适合页面 / 图片，不适合视频（动辄几十上百 MB）。
 * 这里单独实现一条流式落盘通道，与其他出站请求共用同一套安全边界：
 * - 手动逐跳跟随重定向，每一跳都调用 validateUrl（SSRF：内网 / 云元数据地址拒绝）
 * - dispatcher 可用 SSRF 安全 Agent（建连时校验解析出的 IP，防 DNS 重绑定）
 * - 超过 maxBytes 立即中止，并删掉已写入的半截文件（不留垃圾文件给调用方）
 * - 单一 AbortController 管超时，覆盖连接、重定向与传输全过程
 */

import { createWriteStream } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Dispatcher } from 'undici';
import { fetch as undiciFetch } from 'undici';
import { HttpError, pickUserAgent } from './http-client.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface DownloadOptions {
  url: string;
  /** 落地路径（相对路径按当前工作目录解析） */
  savePath: string;
  /** 字节上限，超过即中止并删除半截文件 */
  maxBytes: number;
  timeoutMs: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** SSRF 安全 Agent；有它就只剩内网地址连不通 */
  dispatcher?: Dispatcher;
  /** 逐跳 URL 校验，抛错即中止 */
  validateUrl?: (url: string) => Promise<void> | void;
  maxRedirects?: number;
}

export interface DownloadResult {
  /** 最终 URL（跟随重定向后） */
  url: string;
  /** 落地的绝对路径 */
  path: string;
  bytes: number;
  contentType?: string;
  fetchTime: number;
}

/** 相对路径按 cwd 解析成绝对路径 */
export function resolveSavePath(savePath: string): string {
  return isAbsolute(savePath) ? resolve(savePath) : resolve(process.cwd(), savePath);
}

/** 计算实际请求的源站（下载前预检用） */
function absolute(location: string, base: string): string {
  return new URL(location, base).toString();
}

export async function downloadToFile(options: DownloadOptions): Promise<DownloadResult> {
  const started = Date.now();
  const maxRedirects = options.maxRedirects ?? 5;
  const target = resolveSavePath(options.savePath);

  if (options.signal?.aborted) throw new HttpError('请求已取消', undefined, 'ABORTED');

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new HttpError(`下载超时 (${options.timeoutMs}ms)`, undefined, 'TIMEOUT')),
    options.timeoutMs,
  );
  timer.unref?.();
  const onExternalAbort = () => controller.abort(new HttpError('请求已取消', undefined, 'ABORTED'));
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let url = options.url;
  let written: string | undefined;
  try {
    await mkdir(dirname(target), { recursive: true });

    // 逐跳跟随重定向，每一跳都过 SSRF 校验
    let res: Response | undefined;
    for (let hop = 0; ; hop++) {
      if (options.validateUrl) {
        try {
          await options.validateUrl(url);
        } catch (error) {
          throw new HttpError(error instanceof Error ? error.message : String(error), undefined, 'BLOCKED');
        }
      }
      const init = {
        method: 'GET',
        headers: {
          'User-Agent': pickUserAgent(),
          Accept: '*/*',
          ...options.headers,
        },
        redirect: 'manual',
        signal: controller.signal,
      } as const;
      res = options.dispatcher
        ? ((await undiciFetch(url, { ...init, dispatcher: options.dispatcher })) as unknown as Response)
        : await globalThis.fetch(url, init);

      if (!REDIRECT_STATUSES.has(res.status)) break;
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!location) break;
      if (hop >= maxRedirects) throw new HttpError(`重定向次数超过上限 ${maxRedirects}`, res.status, 'TOO_MANY_REDIRECTS');
      url = absolute(location, url);
    }

    if (!res) throw new HttpError('未能建立连接', undefined, 'NETWORK');
    if (!res.ok) throw new HttpError(`HTTP ${res.status}: ${res.statusText}`, res.status, 'HTTP');
    if (!res.body) throw new HttpError('响应没有内容', res.status, 'NETWORK');

    const contentType = res.headers.get('content-type') ?? undefined;
    const declared = Number(res.headers.get('content-length'));
    // 先按 Content-Length 拦一次，避免白下一半
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await res.body.cancel().catch(() => undefined);
      throw new HttpError(`文件过大（${declared} 字节，上限 ${options.maxBytes}）`, res.status, 'TOO_LARGE');
    }

    written = target;
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.byteLength;
        if (bytes > options.maxBytes) {
          callback(new HttpError(`文件超过上限 ${options.maxBytes} 字节，已中止`, res!.status, 'TOO_LARGE'));
          return;
        }
        callback(null, chunk);
      },
    });

    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      counter,
      createWriteStream(target),
    );

    return { url, path: target, bytes, contentType, fetchTime: Date.now() - started };
  } catch (error: unknown) {
    // 失败时不留半截文件
    if (written) await unlink(written).catch(() => undefined);
    throw normalizeDownloadError(error, controller, options.timeoutMs);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

function normalizeDownloadError(error: unknown, controller: AbortController, timeoutMs: number): Error {
  if (error instanceof HttpError) return error;
  const reason: unknown = controller.signal.reason;
  if (controller.signal.aborted && reason instanceof HttpError) return reason;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new HttpError(`下载超时 (${timeoutMs}ms)`, undefined, 'TIMEOUT');
  }
  return new HttpError(error instanceof Error ? error.message : String(error), undefined, 'NETWORK');
}
