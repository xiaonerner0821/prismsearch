/**
 * fetch_image：格式嗅探、三种返回形态、落盘与安全边界（SSRF / SVG / 非图片 / 超限）
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleFetchImage, ImageFetchError, type FetchImageToolDeps } from '../../src/tools/fetch-image.js';
import { sniffImage } from '../../src/fetcher/image-info.js';
import { makeResponse } from './helpers/mock-response.js';

/** 构造最小 PNG（只有文件头 + IHDR，足够嗅探尺寸） */
function pngBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

/** 构造最小 GIF（GIF89a + 宽高） */
function gifBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(16);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function binaryResponse(bytes: Buffer, contentType: string, url = 'https://img.test/a.png'): Response {
  const response = new Response(new Uint8Array(bytes), { headers: { 'content-type': contentType } });
  Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

function deps(overrides: Partial<FetchImageToolDeps> = {}): FetchImageToolDeps {
  return {
    ssrfGuard: {
      validateUrl: async () => ({ safe: true }),
      getDispatcher: () => undefined,
    } as unknown as FetchImageToolDeps['ssrfGuard'],
    defaultTimeoutMs: 5000,
    ...overrides,
  };
}

const fetchMock = vi.fn();
let tempDir: string;

beforeEach(async () => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  tempDir = await mkdtemp(join(tmpdir(), 'ps-image-'));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(tempDir, { recursive: true, force: true });
});

describe('sniffImage', () => {
  it('按文件头识别 png / gif / bmp / jpeg，并读出尺寸', () => {
    expect(sniffImage(new Uint8Array(pngBytes(120, 80)))).toMatchObject({ format: 'png', mimeType: 'image/png', width: 120, height: 80 });
    expect(sniffImage(new Uint8Array(gifBytes(64, 32)))).toMatchObject({ format: 'gif', width: 64, height: 32 });

    const bmp = Buffer.alloc(26);
    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(40, 18);
    bmp.writeUInt32LE(20, 22);
    expect(sniffImage(new Uint8Array(bmp))).toMatchObject({ format: 'bmp', width: 40, height: 20 });

    // JPEG：SOI + SOF0 段（高度 100，宽度 200）
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x00]);
    expect(sniffImage(new Uint8Array(jpeg))).toMatchObject({ format: 'jpeg', width: 200, height: 100 });

    expect(sniffImage(new Uint8Array(Buffer.from('not an image')))).toEqual({ format: 'unknown' });
  });
});

describe('handleFetchImage', () => {
  it('format=image 返回图片内容块，尺寸与类型来自真实文件头', async () => {
    fetchMock.mockResolvedValue(binaryResponse(pngBytes(300, 150), 'application/octet-stream'));
    const { result, image } = await handleFetchImage({ url: 'https://img.test/a.png' }, deps());

    expect(image?.mimeType).toBe('image/png');
    expect(Buffer.from(image!.data, 'base64').subarray(1, 4).toString('ascii')).toBe('PNG');
    expect(result).toMatchObject({
      finalUrl: 'https://img.test/a.png',
      format: 'png',
      mimeType: 'image/png',
      width: 300,
      height: 150,
      bytes: 33,
    });
    expect(result.dataUri).toBeUndefined();
  });

  it('format=data-uri 只给文本 data URI，不返回图片内容块', async () => {
    fetchMock.mockResolvedValue(binaryResponse(gifBytes(10, 10), 'image/gif'));
    const { result, image } = await handleFetchImage({ url: 'https://img.test/a.gif', format: 'data-uri' }, deps());
    expect(image).toBeUndefined();
    expect(result.dataUri).toMatch(/^data:image\/gif;base64,/);
  });

  it('format=metadata 不传本体；savePath 写文件并按目录推导文件名', async () => {
    const bytes = pngBytes(2, 2);
    fetchMock.mockResolvedValue(binaryResponse(bytes, 'image/png', 'https://img.test/dir/cat.png'));
    const { result, image } = await handleFetchImage(
      { url: 'https://img.test/dir/cat.png', format: 'metadata', savePath: `${tempDir}/` },
      deps(),
    );

    expect(image).toBeUndefined();
    expect(result.dataUri).toBeUndefined();
    expect(result.savedPath).toBe(join(tempDir, 'cat.png'));
    expect(await readFile(result.savedPath!)).toEqual(bytes);
  });

  it('SVG 与网页一律拒绝，并说明替代做法', async () => {
    fetchMock.mockResolvedValue(binaryResponse(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'));
    await expect(handleFetchImage({ url: 'https://img.test/a.svg' }, deps()))
      .rejects.toThrow(/SVG/);

    fetchMock.mockResolvedValue(makeResponse('<html><body>落地页</body></html>', { url: 'https://img.test/page' }));
    await expect(handleFetchImage({ url: 'https://img.test/page' }, deps()))
      .rejects.toThrow(/网页而不是图片/);
  });

  it('不是图片的二进制内容给出可排查的报错', async () => {
    fetchMock.mockResolvedValue(binaryResponse(Buffer.from('PK\u0003\u0004zipdata'), 'application/zip'));
    const error = await handleFetchImage({ url: 'https://img.test/a.zip' }, deps()).catch(e => e);
    expect(error).toBeInstanceOf(ImageFetchError);
    expect(error.code).toBe('UNSUPPORTED_CONTENT_TYPE');
    expect(error.message).toContain('504b0304');
  });

  it('MCP image 内容块不支持的格式要求换 format', async () => {
    const bmp = Buffer.alloc(26);
    bmp.write('BM', 0, 'ascii');
    fetchMock.mockResolvedValue(binaryResponse(bmp, 'image/bmp'));
    const error = await handleFetchImage({ url: 'https://img.test/a.bmp' }, deps()).catch(e => e);
    expect(error.code).toBe('UNSUPPORTED_CONTENT_TYPE');
    expect(error.message).toContain('data-uri');

    fetchMock.mockResolvedValue(binaryResponse(bmp, 'image/bmp'));
    const ok = await handleFetchImage({ url: 'https://img.test/a.bmp', format: 'data-uri' }, deps());
    expect(ok.result.dataUri).toMatch(/^data:image\/bmp;base64,/);
  });

  it('超过 maxBytes 抛 TOO_LARGE（按 Content-Length 提前拦截）', async () => {
    fetchMock.mockResolvedValue(binaryResponse(pngBytes(10, 10), 'image/png'));
    const error = await handleFetchImage({ url: 'https://img.test/big.png', maxBytes: 8 }, deps()).catch(e => e);
    expect(error).toBeInstanceOf(ImageFetchError);
    expect(error.code).toBe('TOO_LARGE');
  });

  it('SSRF 防护拒绝的地址不会发出请求', async () => {
    const blocked = deps({
      ssrfGuard: {
        validateUrl: async () => ({ safe: false, reason: '禁止访问内网地址 127.0.0.1' }),
        getDispatcher: () => undefined,
      } as unknown as FetchImageToolDeps['ssrfGuard'],
    });
    const error = await handleFetchImage({ url: 'http://127.0.0.1/a.png' }, blocked).catch(e => e);
    expect(error).toBeInstanceOf(ImageFetchError);
    expect(error.message).toContain('SSRF');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
