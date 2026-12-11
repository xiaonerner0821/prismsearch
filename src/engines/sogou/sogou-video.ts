/**
 * 搜狗视频搜索引擎（爬虫方式，抓 v.sogou.com 视频搜索页）
 *
 * 页面结构（2026-12 实测）：
 *   li.short-video-item
 *     a.sort_lst_thumb[href][data-src]   播放页（相对 /vc/np?…）+ 封面
 *       .short-video-duration            时长（"01:01"，部分条目没有）
 *     .sort_lst_tit2 a[title]            标题
 *     .short-video-author-name           上传者
 *     .short-video-date                  发布时间
 *
 * 翻页：page 参数被忽略（page=2 与第 1 页结果一致），只返回第 1 页；
 * video_search 层会据此把可翻页的引擎排在前面，或给调用方明确的 warning。
 */

import * as cheerio from 'cheerio';
import type { VideoSearchRequest, VideoSearchResponse, VideoSearchResult } from '../engine-interface.js';
import { EngineBlockedError } from '../engine-interface.js';
import type { EngineConfig } from '../../config/config-schema.js';
import { assertParsed, fetchSearchPage } from '../scraper-http.js';
import { absoluteUrl, parseDurationSeconds } from '../video-utils.js';

/** 搜狗视频搜索固定挂在 v.sogou.com（与网页搜索的 www.sogou.com 不是同一个站点） */
const VIDEO_BASE = 'https://v.sogou.com/v';

export class SogouVideoEngine {
  readonly name = 'sogou';
  private config: EngineConfig;
  private lastError?: string;

  constructor(config: EngineConfig) {
    this.config = config;
  }

  async search(request: VideoSearchRequest): Promise<VideoSearchResponse> {
    const startTime = Date.now();
    const count = request.count ?? 10;
    const page = request.page ?? 1;

    const url = new URL(VIDEO_BASE);
    url.searchParams.set('query', request.query);

    try {
      const { body: html } = await fetchSearchPage(url.toString(), {
        baseUrl: VIDEO_BASE,
        timeoutMs: this.config.timeout,
        query: request.query,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        signal: request.signal,
      });

      if (SogouVideoEngine.isBlockedPage(html)) {
        throw new EngineBlockedError('搜狗视频搜索返回验证码 / 反爬页面，触发风控限制');
      }

      const parsed = assertParsed(this.parseResults(html), html, '搜狗视频');
      const results: VideoSearchResult[] = parsed.slice(0, count).map((r, i) => ({
        ...r,
        position: (page - 1) * count + i + 1,
        source: this.name,
      }));
      const searchTime = Date.now() - startTime;
      this.lastError = undefined;

      return {
        results,
        engine: this.name,
        searchTime,
        cached: false,
        page,
        // 该引擎无法翻页：一次拿到的就是全部，明确不声称还有更多
        hasMore: false,
      };
    } catch (error: unknown) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private parseResults(html: string): Array<Omit<VideoSearchResult, 'source' | 'position'>> {
    const $ = cheerio.load(html);
    const results: Array<Omit<VideoSearchResult, 'source' | 'position'>> = [];

    $('li.short-video-item, .short-video-item').each((_, el) => {
      const $el = $(el);
      const thumbLink = $el.find('a.sort_lst_thumb').first();
      const titleLink = $el.find('.sort_lst_tit2 a').first();
      const title = (titleLink.attr('title') ?? titleLink.text()).replace(/\s+/g, ' ').trim();
      const url = absoluteUrl(thumbLink.attr('href') ?? titleLink.attr('href'), VIDEO_BASE);
      if (!title || !url) return;

      const thumbnailUrl = absoluteUrl(
        thumbLink.attr('data-src') ?? $el.find('.short-video-thumb img').first().attr('src'),
        VIDEO_BASE,
      );
      const duration = $el.find('.short-video-duration').first().text().trim() || undefined;
      const uploader = $el.find('.short-video-author-name').first().text().trim() || undefined;
      const publishedAt = $el.find('.short-video-date').first().text().trim() || undefined;

      results.push({
        title,
        url,
        thumbnailUrl,
        // 搜狗给出的是上传者而不是站点名，用它作为 siteName
        siteName: uploader,
        duration,
        durationSeconds: parseDurationSeconds(duration),
        publishedAt,
      });
    });

    return results;
  }

  /** 识别搜狗的反爬 / 验证码页 */
  static isBlockedPage(html: string): boolean {
    return /antispider|请输入验证码|验证码识别|seccaptcha|captcha\.sogou/i.test(html);
  }

  getLastError() {
    return this.lastError;
  }
}
