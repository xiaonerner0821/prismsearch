/**
 * 视频相关的小工具（各视频搜索引擎共用）
 */

/** 把 "11:42" / "1:02:33" / "4:07" 换算成秒；无法解析时返回 undefined */
export function parseDurationSeconds(text: string | undefined | null): number | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(':').map(p => Number(p));
  if (parts.some(p => !Number.isFinite(p) || p < 0)) return undefined;
  if (parts.length < 2 || parts.length > 3) return undefined;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

/** 去掉「来源：」「发布时间：」这类前缀 */
export function stripLabel(text: string | undefined, labels: string[]): string | undefined {
  if (!text) return undefined;
  let value = text.trim();
  for (const label of labels) {
    if (value.startsWith(label)) value = value.slice(label.length).trim();
  }
  return value || undefined;
}

/** 把可能是相对地址的链接补成绝对地址；解析失败时返回空串 */
export function absoluteUrl(href: string | undefined, base: string): string {
  if (!href) return '';
  const trimmed = href.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed, base);
    return /^https?:$/.test(url.protocol) ? url.toString() : '';
  } catch {
    return '';
  }
}
