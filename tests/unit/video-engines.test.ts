/**
 * 视频引擎单元测试：请求 URL 构造、结果解析、翻页拼页与错误处理。
 * fetchSearchPage 被替换为桩，不访问真实网络。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchSearchPage = vi.fn();
vi.mock('../../src/engines/scraper-http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/engines/scraper-http.js')>()),
  fetchSearchPage: (...args: unknown[]) => fetchSearchPage(...args),
}));

const { buildConfig } = await import('../../src/config/config-loader.js');
const { BaiduVideoEngine } = await import('../../src/engines/baidu/baidu-video.js');
const { SogouVideoEngine } = await import('../../src/engines/sogou/sogou-video.js');
const { EngineBlockedError, EngineParseError } = await import('../../src/engines/engine-interface.js');

function engineConfig(name: string, overrides: Record<string, unknown> = {}) {
  const { config } = buildConfig({ engines: [{ name, ...overrides }] }, {});
  return config.engines.find(e => e.name === name)!;
}

function lastUrl(): URL {
  return new URL(fetchSearchPage.mock.calls.at(-1)![0] as string);
}

function pageResult(body: string, url = 'https://example.com/search') {
  return { body, url, status: 200, headers: {} };
}

/** 一条百度视频结果（链接带前导空格，与真实页面一致） */
function baiduItem(n: number, duration = '11:42'): string {
  return `
    <div class="video_list video_short" srcid="4185">
      <a href=" http://www.baidu.com/link?url=ITEM${n} " target="_blank" class="small_img_con border-radius">
        <div class="c-img c-img-radius-large short-video-img">
          <span class="c-img-border c-img-radius-large"></span>
          <img src="https://gimg.example/poster${n}.jpg" alt="" class="border-radius">
          <div class="time_con"><i class="c-icon"></i><span class="video_play_timer">${duration}</span></div>
        </div>
      </a>
      <div class="video_small_intro">
        <a href=" http://www.baidu.com/link?url=ITEM${n} " class="video-title c-link"><em>猫</em> 视频${n}</a>
        <div class="c-color-text c-font-normal">简介：第${n}段视频</div>
        <div class="c-color-gray2 video-no-font">
          <span class="wetSource c-font-normal">来源：哔哩哔哩</span>
          <span class="c-font-normal">发布时间：27天前</span>
        </div>
      </div>
    </div>`;
}

function sogouItem(n: number): string {
  return `
    <li class="short-video-item cur">
      <a href="/vc/np?type=play&amp;docid=${n}" class="sort_lst_thumb short-video-thumb" data-src="https://i1.hdslb.com/cover${n}.jpg">
        <span class="short-video-duration">01:0${n}</span>
      </a>
      <div class="sort_lst_tit2"><a href="/vc/np?type=play&amp;docid=${n}" title="搜狗视频${n}">搜狗视频${n}_哔哩哔哩</a></div>
      <div class="short-video-meta">
        <span class="short-video-author-name">上传者${n}</span>
        <span class="short-video-date">2025-02-1${n}</span>
      </div>
    </li>`;
}

beforeEach(() => {
  fetchSearchPage.mockReset();
});

describe('BaiduVideoEngine', () => {
  it('用 baseUrl 的源站拼 /sf/vsearch，并按 pn 偏移翻页', async () => {
    fetchSearchPage.mockResolvedValue(pageResult(baiduItem(1)));
    const engine = new BaiduVideoEngine(engineConfig('baidu', { baseUrl: 'https://www.baidu.com/s' }));
    await engine.search({ query: '猫', count: 10, page: 2 });

    const url = lastUrl();
    expect(url.origin + url.pathname).toBe('https://www.baidu.com/sf/vsearch');
    expect(url.searchParams.get('pd')).toBe('video');
    expect(url.searchParams.get('wd')).toBe('猫');
    expect(url.searchParams.get('pn')).toBe('10');
  });

  it('解析标题 / 封面 / 时长 / 来源 / 发布时间，并去掉链接前导空格', async () => {
    fetchSearchPage.mockResolvedValue(pageResult(baiduItem(1)));
    const res = await new BaiduVideoEngine(engineConfig('baidu')).search({ query: 'q' });

    expect(res.engine).toBe('baidu');
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({
      title: '猫 视频1',
      url: 'http://www.baidu.com/link?url=ITEM1',
      thumbnailUrl: 'https://gimg.example/poster1.jpg',
      duration: '11:42',
      durationSeconds: 702,
      description: '简介：第1段视频',
      siteName: '哔哩哔哩',
      publishedAt: '27天前',
      source: 'baidu',
      position: 1,
    });
  });

  it('count 超过一页时按 pn 递进拼页并去重', async () => {
    fetchSearchPage
      .mockResolvedValueOnce(pageResult([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => baiduItem(n)).join('')))
      .mockResolvedValueOnce(pageResult([10, 11, 12, 13, 14].map(n => baiduItem(n)).join('')));

    const res = await new BaiduVideoEngine(engineConfig('baidu')).search({ query: 'q', count: 15 });

    expect(fetchSearchPage).toHaveBeenCalledTimes(2);
    expect(new URL(fetchSearchPage.mock.calls[1]![0] as string).searchParams.get('pn')).toBe('10');
    // ITEM10 在两页都出现，去重后正好 14 条
    expect(res.results).toHaveLength(14);
    expect(new Set(res.results.map(r => r.url)).size).toBe(14);
    expect(res.results[13]!.position).toBe(14);
    expect(res.hasMore).toBe(false);
  });

  it('凑满一页时 hasMore 为 true（百度不给总数）', async () => {
    fetchSearchPage.mockResolvedValue(pageResult([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => baiduItem(n)).join('')));
    const res = await new BaiduVideoEngine(engineConfig('baidu')).search({ query: 'q', count: 10 });
    expect(res.results).toHaveLength(10);
    expect(res.hasMore).toBe(true);
  });

  it('安全验证页抛 EngineBlockedError，零结果且不像无结果页抛 EngineParseError', async () => {
    const engine = new BaiduVideoEngine(engineConfig('baidu'));
    fetchSearchPage.mockResolvedValueOnce(pageResult('<html>百度安全验证</html>'));
    await expect(engine.search({ query: 'q' })).rejects.toBeInstanceOf(EngineBlockedError);

    fetchSearchPage.mockResolvedValueOnce(pageResult('<html><body>改版页面</body></html>'));
    await expect(engine.search({ query: 'q' })).rejects.toBeInstanceOf(EngineParseError);
    expect(engine.getLastError()).toContain('未解析到结果');
  });
});

describe('SogouVideoEngine', () => {
  it('固定请求 v.sogou.com/v，且不传页码', async () => {
    fetchSearchPage.mockResolvedValue(pageResult(sogouItem(1)));
    await new SogouVideoEngine(engineConfig('sogou')).search({ query: '猫', count: 10, page: 3 });

    const url = lastUrl();
    expect(url.origin + url.pathname).toBe('https://v.sogou.com/v');
    expect(url.searchParams.get('query')).toBe('猫');
    expect(url.searchParams.get('page')).toBeNull();
  });

  it('解析相对播放链接、封面与元信息，并声明无法翻页', async () => {
    fetchSearchPage.mockResolvedValue(pageResult(sogouItem(1) + sogouItem(2)));
    const res = await new SogouVideoEngine(engineConfig('sogou')).search({ query: 'q', page: 2 });

    expect(res.results.map(r => r.url)).toEqual([
      'https://v.sogou.com/vc/np?type=play&docid=1',
      'https://v.sogou.com/vc/np?type=play&docid=2',
    ]);
    expect(res.results[0]).toMatchObject({
      title: '搜狗视频1',
      thumbnailUrl: 'https://i1.hdslb.com/cover1.jpg',
      duration: '01:01',
      durationSeconds: 61,
      siteName: '上传者1',
      publishedAt: '2025-02-11',
      source: 'sogou',
    });
    // page 传了也不会生效：位置从第 2 页偏移继续算，但 hasMore 恒为 false
    expect(res.results[0]!.position).toBe(11);
    expect(res.hasMore).toBe(false);
  });

  it('验证码页抛 EngineBlockedError', async () => {
    fetchSearchPage.mockResolvedValue(pageResult('<html><div class="antispider">请输入验证码</div></html>'));
    await expect(new SogouVideoEngine(engineConfig('sogou')).search({ query: 'q' }))
      .rejects.toBeInstanceOf(EngineBlockedError);
  });
});
