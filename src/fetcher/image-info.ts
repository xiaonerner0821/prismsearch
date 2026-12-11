/**
 * 图片格式与尺寸嗅探（只看文件头，不解码像素）
 *
 * 用真实字节判断格式，而不是相信 Content-Type：
 * 图床/反代返回 application/octet-stream 或写错类型的情况很常见，
 * 而 MCP 的 image 内容块要求准确声明 mimeType，给错客户端会渲染失败。
 *
 * 支持 PNG / JPEG / GIF / WebP / BMP；其余返回 unknown，尺寸为 undefined。
 */

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'unknown';

export interface ImageInfo {
  format: ImageFormat;
  /** 可用的 MIME 类型；unknown 时为 undefined */
  mimeType?: string;
  width?: number;
  height?: number;
}

const FORMAT_MIME: Record<Exclude<ImageFormat, 'unknown'>, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

/** MCP image 内容块规范允许的类型；其它类型只能以 metadata / data URI 形式返回 */
export const INLINE_IMAGE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function u16be(b: Uint8Array, i: number): number {
  return (b[i] << 8) | b[i + 1];
}

function u32be(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

function u16le(b: Uint8Array, i: number): number {
  return b[i] | (b[i + 1] << 8);
}

function u32le(b: Uint8Array, i: number): number {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
}

function startsWith(bytes: Uint8Array, sig: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  return sig.every((v, i) => bytes[offset + i] === v);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return '';
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** JPEG 尺寸藏在 SOF 段里：逐段跳读，遇到 SOF0~SOF15（除 DHT/JPG/DAC）即取尺寸 */
function jpegSize(bytes: Uint8Array): { width?: number; height?: number } {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = bytes[i + 1];
    // 段长度包含长度字段本身（2 字节）
    const length = u16be(bytes, i + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return { height: u16be(bytes, i + 5), width: u16be(bytes, i + 7) };
    }
    if (length < 2) return {};
    i += 2 + length;
  }
  return {};
}

/** WebP 三种子格式（有损 VP8 / 无损 VP8L / 扩展 VP8X）尺寸位置各不相同 */
function webpSize(bytes: Uint8Array): { width?: number; height?: number } {
  const chunk = ascii(bytes, 12, 4);
  if (chunk === 'VP8 ') {
    return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    const bits = u32le(bytes, 21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    const width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
    const height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
    return { width, height };
  }
  return {};
}

/** 按文件头判断图片格式与尺寸 */
export function sniffImage(bytes: Uint8Array): ImageInfo {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    const width = bytes.length >= 24 ? u32be(bytes, 16) : undefined;
    const height = bytes.length >= 24 ? u32be(bytes, 20) : undefined;
    return { format: 'png', mimeType: FORMAT_MIME.png, width, height };
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return { format: 'jpeg', mimeType: FORMAT_MIME.jpeg, ...jpegSize(bytes) };
  }
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) {
    return { format: 'gif', mimeType: FORMAT_MIME.gif, width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && ascii(bytes, 8, 4) === 'WEBP') {
    return { format: 'webp', mimeType: FORMAT_MIME.webp, ...webpSize(bytes) };
  }
  if (startsWith(bytes, [0x42, 0x4d])) {
    return { format: 'bmp', mimeType: FORMAT_MIME.bmp, width: u32le(bytes, 18), height: u32le(bytes, 22) };
  }
  return { format: 'unknown' };
}
