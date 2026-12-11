/**
 * 百度视频搜索引擎（爬虫方式，抓 /sf/vsearch 视频竖版页面）
 *
 * 页面结构（2026-12 实测）：
 *   div.video_list
 *     a.small_img_con[href]          视频所在页面（经 /link?url= 跳转）
 *       .small_img_con img[src]      封面
 *       .video_play_timer            时长（"11:42"）
 *     a.video-title                  标题
 *     .c-color-text                  简介
 *     .wetSource                     来源站点（"来源：哔哩哔哩"）
 *     .video-no-font span            发布时间（"发布时间：27天前"）
 *
 * 翻页：页面按 pn 偏移（实测 pn=0 / pn=10 返回不同结果），每页固定 10 条；
 * 请求条数超过 10 时按 pn 递进多取几页再拼接去重。
 */

import * as cheerio from 'cheerio';
import type { VideoSearchRequest, VideoSearchResponse, VideoSearchResult } from '../engine-interface.js';
import { EngineBlockedError } from '../engine-interface.js';
import type { EngineConfig } from '../../config/config-schema.js';
import { assertParsed, fetchSearchPage } from '../scraper-http.js';
import { absoluteUrl, parseDurationSeconds, stripLabel } from '../video-utils.js';

/** 百度视频竖版每页固定 10 条，不接受条数参数 */
const PAGE_SIZE = 10;
/** 单次搜索最多拼接的子请求数（count 上限 50，5 页足够） */
const MAX_SUBREQUESTS = 5;

export class BaiduVideoEngine {
  readonly name = 'baidu';
  private config: EngineConfig;
  private lastError?: string;

  constructor(config: EngineConfig) {
    this.config = config;
  }

  async search(request: VideoSearchRequest): Promise<VideoSearchResponse> {
    const startTime = Date.now();
    const count = request.count ?? 10;
    const page = request.page ?? 1;

    // 视频竖版只挂在 www.baidu.com 上（备用地址 m.baidu.com 没有该入口），
    // 因此沿用主 baseUrl 的源站、固定 /sf/vsearch 路径
    const origin = (() => {
      try {
        return new URL(this.config.baseUrl).origin;
      } catch {
        return 'https://www.baidu.com';
      }
    })();

    try {
      const collected = await this.fetchAndParse(origin, request, count, page);
      const searchTime = Date.now() - startTime;
      this.lastError = undefined;

      const results = collected.slice(0, count).map((r, i) => ({
        ...r,
        position: (page - 1) * count + i + 1,
        source: this.name,
      }));

      return {
        results,
        engine: this.name,
        searchTime,
        cached: false,
        page,
        // 拿到的条数凑满一整页就认为还有下一页（百度视频没有可靠的总数信息）
        hasMore: collected.length >= count,
      };
    } catch (error: unknown) {
      // 统计与熔断由父引擎（BaiduWebEngine 的 videoStats）统一记录，这里只留最近错误供排查
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  /**
   * 从第 (page-1)*10 条开始，按 pn 递进取若干页，拼到 count 条为止。
   * 首个子请求失败按引擎失败处理（交给降级链），后续子请求失败则返回已拿到的部分。
   */
  private async fetchAndParse(
    origin: string,
    request: VideoSearchRequest,
    count: number,
    page: number,
  ): Promise<Omit<VideoSearchResult, 'source' | 'position'>[]> {
    const collected: Array<Omit<VideoSearchResult, 'source' | 'position'>> = [];
    const seen = new Set<string>();
    let offset = (page - 1) * PAGE_SIZE;
    const maxRequests = Math.min(MAX_SUBREQUESTS, Math.ceil(count / PAGE_SIZE) + 1);

    for (let i = 0; i < maxRequests && collected.length < count; i++) {
      let items: Array<Omit<VideoSearchResult, 'source' | 'position'>>;
      try {
        items = await this.fetchOnePage(origin, request, offset);
      } catch (error) {
        if (i === 0) throw error;
        break;
      }
      let fresh = 0;
      for (const item of items) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        collected.push(item);
        fresh++;
      }
      if (fresh === 0 || items.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }

    return collected;
  }

  /** 请求一页（从第 offset 条开始） */
  private async fetchOnePage(
    origin: string,
    request: VideoSearchRequest,
    offset: number,
  ): Promise<Array<Omit<VideoSearchResult, 'source' | 'position'>>> {
    const url = new URL('/sf/vsearch', origin);
    url.searchParams.set('pd', 'video');
    url.searchParams.set('wd', request.query);
    if (offset > 0) url.searchParams.set('pn', String(offset));

    const { body: html } = await fetchSearchPage(url.toString(), {
      baseUrl: this.config.baseUrl,
      timeoutMs: this.config.timeout,
      query: request.query,
      acceptLanguage: 'zh-CN,zh;q=0.9',
      signal: request.signal,
    });

    if (BaiduVideoEngine.isBlockedPage(html)) {
      throw new EngineBlockedError('百度视频搜索返回安全验证页，触发风控限制');
    }
    return assertParsed(this.parseResults(html, origin), html, '百度视频');
  }

  /** 解析视频竖版结果；页面里没有可用条目时返回空数组（由 assertParsed 判定） */
  private parseResults(html: string, origin: string): Array<Omit<VideoSearchResult, 'source' | 'position'>> {
    const $ = cheerio.load(html);
    const results: Array<Omit<VideoSearchResult, 'source' | 'position'>> = [];

    $('.video_list').each((_, el) => {
      const $el = $(el);
      const titleLink = $el.find('a.video-title').first();
      const title = titleLink.text().replace(/\s+/g, ' ').trim();
      const href = titleLink.attr('href') ?? $el.find('a.small_img_con').first().attr('href');
      // 结果链接是 /link?url=xxx 形式，随页面提供的是绝对地址；为稳妥仍按 origin 补全
      const url = absoluteUrl(href, origin);
      if (!title || !url) return;

      const thumbnailUrl = absoluteUrl($el.find('.small_img_con img').first().attr('src'), origin);
      const duration = $el.find('.video_play_timer').first().text().trim() || undefined;
      const description = $el.find('.video_small_intro .c-color-text').first().text().replace(/\s+/g, ' ').trim() || undefined;
      const siteName = stripLabel($el.find('.wetSource').first().text(), ['来源：', '来源:']);
      // 时间信息是「来源」后面的那个 span，不同页面层级略有差异，取最后一个
      const publishedAt = stripLabel($el.find('.video-no-font span').last().text(), ['发布时间：', '发布时间:']);

      results.push({
        title,
        url,
        thumbnailUrl,
        siteName,
        duration,
        durationSeconds: parseDurationSeconds(duration),
        description,
        publishedAt,
      });
    });

    return results;
  }

  /** 识别百度的安全验证 / 反爬页 */
  static isBlockedPage(html: string): boolean {
    return /百度安全验证|wappass\.baidu\.com|seccaptcha|id="captcha"|请输入验证码/i.test(html);
  }

  getLastError() {
    return this.lastError;
  }
}
