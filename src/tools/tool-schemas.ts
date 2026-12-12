/**
 * 工具参数 / 输出 schema —— 唯一事实来源
 *
 * - inputSchema：交给 MCP SDK，自动转为 JSON Schema 并在调用时校验；
 *   count / page / timeout 都有整数与上下界约束（旧实现允许 count=-1、page=1e9、timeout=0）
 * - outputSchema：声明 structuredContent 的结构，客户端可直接按字段消费，
 *   同时 content 中保留同样的 JSON 文本以兼容只读 text 的旧客户端
 */

import { z } from 'zod';
import { BUILTIN_ENGINE_NAMES } from '../config/config-schema.js';

const engineEnum = z.enum(BUILTIN_ENGINE_NAMES);

/** 实现了 imageSearch 的内置引擎；新增图片能力时需同步这里，image-search 运行时仍会二次校验 */
export const IMAGE_ENGINE_NAMES = ['google', 'bing', 'brave', 'baidu'] as const;
const imageEngineEnum = z.enum(IMAGE_ENGINE_NAMES);

/** 实现了 videoSearch 的内置引擎；新增视频能力时需同步这里，video-search 运行时仍会二次校验 */
export const VIDEO_ENGINE_NAMES = ['baidu', 'sogou'] as const;
const videoEngineEnum = z.enum(VIDEO_ENGINE_NAMES);

// ===== 输入 =====

const baseSearchInput = z.object({
  query: z.string().trim().min(1).max(500).describe('Search keywords'),
  engine: engineEnum.optional().describe('Search engine to use; auto-selected (with fallback) if omitted'),
  region: z.string().max(10).optional().describe('Region code, e.g. cn, us, hk'),
  language: z.string().max(20).optional().describe('Language code, e.g. zh-CN, en'),
  count: z.number().int().min(1).max(50).default(10).describe('Number of results (1-50)'),
  page: z.number().int().min(1).max(10).default(1).describe('Page number (1-10)'),
  safeSearch: z.boolean().default(false).describe('Enable safe search'),
});

export const webSearchInput = baseSearchInput.extend({
  timeRange: z.enum(['day', 'week', 'month', 'year']).optional()
    .describe('Only return results published within the past day/week/month/year (engines without support ignore it and add a warning)'),
  mode: z.enum(['fallback', 'aggregate']).default('fallback')
    .describe('fallback: one engine, switch on failure (default). aggregate: query 2-3 engines concurrently and merge results by rank fusion'),
});

export const imageSearchInput = baseSearchInput.extend({
  engine: imageEngineEnum.optional().describe('Image-capable engine to use; auto-selected (with fallback) if omitted'),
  imageSize: z.enum(['small', 'medium', 'large']).optional().describe('Filter by image size'),
  imageType: z.enum(['photo', 'clipart', 'gif', 'transparent']).optional().describe('Filter by image type'),
  includeThumbnails: z.boolean().default(false).describe('Inline small thumbnails as base64 data URIs (max 20, 50KB each)'),
});

export const fetchPageInput = z.object({  url: z.string().url().max(4096).describe('URL of the webpage to fetch (http/https only)'),
  format: z.enum(['html', 'text', 'markdown']).default('markdown').describe('Response format'),
  timeout: z.number().int().min(1000).max(120_000).optional().describe('Timeout in milliseconds (1000-120000)'),
  method: z.enum(['http', 'browser']).optional().describe('http (fast) or browser (renders JavaScript)'),
  waitForSelector: z.string().max(500).optional().describe('Browser only: CSS selector to wait for before extracting'),
  maxLength: z.number().int().min(100).max(1_000_000).optional()
    .describe('Max characters of content to return (default 20000); use nextStartIndex to read the rest'),
  startIndex: z.number().int().min(0).optional()
    .describe('Character offset to start from (for reading long pages in segments; default 0)'),
});

export const videoSearchInput = z.object({
  query: z.string().trim().min(1).max(500).describe('Search keywords'),
  engine: videoEngineEnum.optional().describe('Video-capable engine to use; auto-selected (with fallback) if omitted'),
  count: z.number().int().min(1).max(50).default(10).describe('Number of results (1-50)'),
  page: z.number().int().min(1).max(10).default(1)
    .describe('Page number (1-10); engines that cannot paginate return page 1 again and say so in warnings'),
});

export const fetchImageInput = z.object({
  url: z.string().url().max(4096).describe('Image URL (http/https only)'),
  format: z.enum(['image', 'data-uri', 'metadata']).default('image')
    .describe('image: return an MCP image content block (png/jpeg/gif/webp). data-uri: return a base64 data URI as text. metadata: only report format/size'),
  savePath: z.string().max(4096).optional()
    .describe('Also write the image to this local path (a trailing slash means "use the URL filename")'),
  maxBytes: z.number().int().min(1).max(20_000_000).optional()
    .describe('Max image size in bytes (default 8 MB, hard limit 20 MB)'),
  timeout: z.number().int().min(1000).max(120_000).optional().describe('Timeout in milliseconds (1000-120000)'),
});

export const fetchVideoInput = z.object({
  url: z.string().url().max(4096).describe('Video page URL, or a direct media URL (http/https only)'),
  mode: z.enum(['info', 'download']).default('info')
    .describe('info: extract metadata and media URLs. download: also download the first direct file to disk'),
  savePath: z.string().max(4096).optional()
    .describe('Download destination (mode=download); defaults to ~/.prismsearch/downloads/'),
  maxBytes: z.number().int().min(1).max(500_000_000).optional()
    .describe('Download size limit in bytes (default 50 MB, hard limit 500 MB)'),
  timeout: z.number().int().min(1000).max(120_000).optional().describe('Timeout in milliseconds (1000-120000)'),
  probeMedia: z.boolean().default(true)
    .describe('HEAD-probe the first few direct media URLs for content type and size'),
  thumbnail: z.boolean().default(false).describe('Also return the cover image as an MCP image content block'),
});

export const wechatSearchInput = z.object({
  query: z.string().trim().min(1).max(200).describe('Search keywords (Chinese works best)'),
  count: z.number().int().min(1).max(10).default(10).describe('Number of results (1-10)'),
  page: z.number().int().min(1).max(10).default(1).describe('Page number (1-10)'),
});

export const listEnginesInput = z.object({});

// ===== 输出 =====

const searchResult = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
  source: z.string(),
  position: z.number(),
  timestamp: z.string().optional(),
  sources: z.array(z.string()).optional(),
});

export const searchOutput = z.object({
  results: z.array(searchResult),
  totalResults: z.number().optional(),
  engine: z.string(),
  searchTime: z.number(),
  cached: z.boolean(),
  page: z.number(),
  hasMore: z.boolean(),
  /** 聚合模式下实际成功返回结果的引擎 */
  engines: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
});

export const imageSearchOutput = z.object({
  results: z.array(z.object({
    title: z.string(),
    imageUrl: z.string(),
    thumbnailUrl: z.string(),
    sourceUrl: z.string(),
    sourceTitle: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    position: z.number(),
    source: z.string(),
    thumbnailBase64: z.string().optional(),
  })),
  engine: z.string(),
  searchTime: z.number(),
  cached: z.boolean(),
  page: z.number(),
  hasMore: z.boolean(),
  warnings: z.array(z.string()).optional(),
});

export const videoSearchOutput = z.object({
  results: z.array(z.object({
    title: z.string(),
    url: z.string(),
    thumbnailUrl: z.string(),
    siteName: z.string().optional(),
    duration: z.string().optional(),
    durationSeconds: z.number().optional(),
    description: z.string().optional(),
    publishedAt: z.string().optional(),
    position: z.number(),
    source: z.string(),
  })),
  engine: z.string(),
  searchTime: z.number(),
  cached: z.boolean(),
  page: z.number(),
  hasMore: z.boolean(),
  warnings: z.array(z.string()).optional(),
});

export const fetchImageOutput = z.object({
  url: z.string(),
  finalUrl: z.string(),
  contentType: z.string().optional(),
  /** 按文件头嗅探出的真实类型 */
  mimeType: z.string().optional(),
  format: z.string(),
  bytes: z.number(),
  width: z.number().optional(),
  height: z.number().optional(),
  /** savePath 生效时的落地绝对路径 */
  savedPath: z.string().optional(),
  /** format=image 时返回的 base64 长度（本体在 image 内容块里） */
  base64Length: z.number().optional(),
  /** format=data-uri 时的 data URI 文本 */
  dataUri: z.string().optional(),
  fetchTime: z.number(),
  warnings: z.array(z.string()).optional(),
});

export const fetchVideoOutput = z.object({
  pageUrl: z.string(),
  finalUrl: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  thumbnailUrl: z.string().optional(),
  durationSeconds: z.number().optional(),
  uploadDate: z.string().optional(),
  siteName: z.string().optional(),
  media: z.array(z.object({
    url: z.string(),
    kind: z.enum(['direct', 'hls', 'dash', 'embed']),
    type: z.string().optional(),
    via: z.string(),
    probed: z.boolean().optional(),
    contentType: z.string().optional(),
    sizeBytes: z.number().optional(),
  })),
  downloaded: z.object({
    path: z.string(),
    bytes: z.number(),
    contentType: z.string().optional(),
    url: z.string(),
  }).optional(),
  fetchTime: z.number(),
  warnings: z.array(z.string()).optional(),
});

export const fetchPageOutput = z.object({
  url: z.string(),
  content: z.string(),
  rawHtml: z.string().optional(),
  title: z.string().optional(),
  statusCode: z.number(),
  contentType: z.string().optional(),
  contentLength: z.number().optional(),
  fetchTime: z.number(),
  fetchedBy: z.string().optional(),
  cached: z.boolean().optional(),
  /** content 被 maxLength 截断（后面还有内容，用 nextStartIndex 续读） */
  truncated: z.boolean().optional(),
  /** 完整正文的字符数 */
  totalLength: z.number().optional(),
  /** 下一段的 startIndex；没有更多内容时不出现 */
  nextStartIndex: z.number().optional(),
  /** 响应体超过 maxBytes，只抓到了开头部分 */
  bodyTruncated: z.boolean().optional(),
  warnings: z.array(z.string()).optional(),
});

export const listEnginesOutput = z.object({
  engines: z.array(z.object({
    name: z.string(),
    displayName: z.string(),
    type: z.enum(['scraper', 'api']),
    enabled: z.boolean(),
    available: z.boolean(),
    priority: z.number(),
    regions: z.array(z.string()),
    tools: z.array(z.string()),
    supportsImageSearch: z.boolean(),
    supportsVideoSearch: z.boolean(),
    /** 该引擎是否支持各可选搜索参数（不支持的参数会被忽略并在结果 warnings 中说明） */
    capabilities: z.object({
      safeSearch: z.boolean(),
      region: z.boolean(),
      language: z.boolean(),
      timeRange: z.boolean(),
    }),
    stats: z.object({
      avgLatency: z.number(),
      successRate: z.number(),
      lastUsed: z.number().optional(),
      lastError: z.string().optional(),
    }),
    /** 图片搜索的独立统计（仅支持图片搜索的引擎有） */
    imageStats: z.object({
      available: z.boolean(),
      avgLatency: z.number(),
      successRate: z.number(),
      lastUsed: z.number().optional(),
      lastError: z.string().optional(),
    }).optional(),
    /** 视频搜索的独立统计（仅支持视频搜索的引擎有） */
    videoStats: z.object({
      available: z.boolean(),
      avgLatency: z.number(),
      successRate: z.number(),
      lastUsed: z.number().optional(),
      lastError: z.string().optional(),
    }).optional(),
    /** 视频竖版能力声明（仅支持视频搜索的引擎有）；目前只有能否翻页 */
    videoCapabilities: z.object({
      paging: z.boolean(),
    }).optional(),
  })),
  totalConfigured: z.number(),
  totalEnabled: z.number(),
  totalAvailable: z.number(),
  workers: z.array(z.object({
    name: z.string(),
    url: z.string(),
    healthy: z.boolean(),
    capabilities: z.array(z.string()),
    inFlight: z.number(),
    lastError: z.string().optional(),
  })).optional(),
});

export type WebSearchInput = z.infer<typeof webSearchInput>;
export type ImageSearchInput = z.infer<typeof imageSearchInput>;
export type VideoSearchInput = z.infer<typeof videoSearchInput>;
export type FetchPageInput = z.infer<typeof fetchPageInput>;
export type FetchImageInput = z.infer<typeof fetchImageInput>;
export type FetchVideoInput = z.infer<typeof fetchVideoInput>;
export type WechatSearchInput = z.infer<typeof wechatSearchInput>;
