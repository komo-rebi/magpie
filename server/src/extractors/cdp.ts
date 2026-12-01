import { chromium, type Page } from 'playwright-core';
import { ExtractFailure } from './types.js';

const CDP = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';

/**
 * L1 渲染层：CDP 接管专用 Chrome，开 tab → 导航 → 执行提取 JS → 关 tab。
 * 性能：浏览器连接模块级复用（省 ~300ms/次）；waitSelector 作为唯一就绪信号
 * （元素出现 = 内容 hydrate 完成），替代固定 URL 稳定盲等（省 ~4.5s/次）。
 */
let cachedBrowser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null;

async function getBrowser() {
  if (cachedBrowser) {
    try {
      if (cachedBrowser.contexts().length) return cachedBrowser;
    } catch {
      // 连接已断
    }
    cachedBrowser = null;
  }
  cachedBrowser = await chromium.connectOverCDP(CDP, { timeout: 10_000, noDefaults: true });
  return cachedBrowser;
}

export async function renderAndEval<T>(
  url: string,
  js: string,
  opts: { timeoutMs?: number; waitMs?: number; signal?: AbortSignal; screenshotPath?: string; waitSelector?: string; /** 提供时在页面关闭前抓取 HTML（失败现场快照用） */ captureHtml?: (html: string) => void; /** eval 前预滚动 N 屏（feed 型锚点帖沉底时触发懒加载，2026-11-06） */ preScroll?: number;
  /** 捕获页面自身发出的 API 响应（X rest_id 等混淆页面取不到的字段从 GraphQL 响应拿，2026-11-06） */
  captureResponses?: { match: RegExp; collect: (json: unknown) => void } } = {},
): Promise<{ result: T; pageUrl: string }> {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  let browser;
  try {
    browser = await getBrowser();
  } catch (err) {
    cachedBrowser = null;
    throw new ExtractFailure('ENV_CHROME_UNREACHABLE', `CDP 不可达: ${CDP}`);
  }
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => {});
    throw new ExtractFailure('ENV_CHROME_UNREACHABLE', '无浏览器 context');
  }
  // 不复用用户可见的 tab：采集总是新开后台 tab、用完即关，goto/截图不会打断正在看的页面（2026-11-05 用户反馈）
  const page = await context.newPage();
  const reused = false;
  try {
    opts.signal?.addEventListener('abort', () => page.close().catch(() => {}), { once: true });
    if (opts.captureResponses) {
      page.on('response', (resp) => {
        if (!opts.captureResponses!.match.test(resp.url())) return;
        resp.json().then((j) => opts.captureResponses!.collect(j)).catch(() => {});
      });
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    if (opts.waitSelector) {
      // 快路径：关键元素出现 = 内容就绪（事件驱动）；+300ms 沉降等同帧的 aria/h2 渲染
      await page.waitForSelector(opts.waitSelector, { timeout: 12_000 }).catch(() => {});
      await page.waitForTimeout(300);
    } else {
      // 兜底：URL 稳定短循环（300ms 轮询，连续 2 轮相同即稳定，总上限 ~3s）
      let lastUrl = '';
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(i === 0 ? 800 : 300);
        const u = page.url();
        if (u === lastUrl && i > 0) break;
        lastUrl = u;
      }
    }
    // 预滚动：feed 型页面锚点帖可能沉在首屏外（不滚动永不渲染），滚后再回顶提取（2026-11-06 fb 群组帖实测）
    if (opts.preScroll) {
      for (let i = 0; i < opts.preScroll; i++) {
        await page.mouse.wheel(0, 1600).catch(() => {});
        await page.waitForTimeout(700);
      }
      await page.evaluate('window.scrollTo(0, 0)').catch(() => {});
      await page.waitForTimeout(500);
    }
    const result = (await page.evaluate(js)) as T;
    // 失败现场捕获：提取 JS 已跑完但结果为空时，HTML 是 AI 修复的关键证据（同步抓，页面即将关闭）
    if (opts.captureHtml) {
      try { opts.captureHtml(await page.content()); } catch { /* 捕获失败不影响主流程 */ }
    }
    // 截图异步化：留档但不阻塞提取结果返回（FB 重页面上截图可拖 5s+）
    if (opts.screenshotPath) {
      void page
        .screenshot({ path: opts.screenshotPath, timeout: 8_000 })
        .catch(() => {});
    }
    return { result, pageUrl: page.url() };
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err);
    if (/ERR_CONNECTION/.test(msg)) throw new ExtractFailure('NETWORK_UNREACHABLE', msg.slice(0, 200));
    if (/login|登录/i.test(msg) === false && /Timeout/.test(msg)) throw new ExtractFailure('EXTRACT_ERROR', msg.slice(0, 200));
    throw new ExtractFailure('EXTRACT_ERROR', msg.slice(0, 200));
  } finally {
    await page.close().catch(() => {});
    // 浏览器连接模块级复用，不在此断开
  }
}

export type { Page };
