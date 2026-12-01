import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

/** CDP 探活（引擎 health / 派单前环境检查共用） */
export async function probeCdp(cdpEndpoint: string): Promise<{ ok: boolean; browser?: string }> {
  try {
    const res = await fetch(`${cdpEndpoint}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false };
    const body = (await res.json()) as { Browser?: string };
    return { ok: true, browser: body.Browser };
  } catch {
    return { ok: false };
  }
}

/**
 * 本机专用 Chrome 的 CDP 接管会话。
 * connect/disconnect 只挂接不关浏览器；每任务一个 tab，用完即关。
 */
export class CdpBrowser {
  private browser: Browser | null = null;
  private page: Page | null = null;

  constructor(private readonly cdpEndpoint: string) {}

  get connected(): boolean {
    return this.browser?.isConnected() ?? false;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    let lastErr: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        this.browser = await chromium.connectOverCDP(this.cdpEndpoint, { timeout: 15_000, noDefaults: true });
        return;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 1500)); // 提取刚用完 CDP 立即连会偶发拒绝（08:39/08:07 三次实锤），重试破解
      }
    }
    throw lastErr;
  }

  /** 主 context（专用 profile 的浏览器上下文；cookie/登录态在这里） */
  getPrimaryContext(): BrowserContext | null {
    return this.browser?.contexts()[0] ?? null;
  }

  async disconnect(): Promise<void> {
    try {
      await this.closeTab();
      await this.browser?.close(); // connectOverCDP 的 close 只断开连接，不杀浏览器进程
    } finally {
      this.browser = null;
      this.page = null;
    }
  }

  /** 新开任务 tab（复用浏览器 context；人工登录态在 context 里） */
  private async ensurePage(): Promise<Page> {
    if (!this.browser) throw new Error('browser not connected');
    if (this.page && !this.page.isClosed()) return this.page;
    const context = this.browser.contexts()[0];
    if (!context) throw new Error('no browser context (profile 未加载?)');
    this.page = await context.newPage();
    return this.page;
  }

  async closeTab(): Promise<void> {
    if (this.page && !this.page.isClosed()) {
      try {
        await this.page.close();
      } catch {
        // 页面可能已崩，忽略
      }
    }
    this.page = null;
  }

  /** 导航并等待加载；返回标题与最终 URL（重定向后） */
  async navigate(
    url: string,
    signal?: AbortSignal,
  ): Promise<{ title: string; url: string }> {
    const page = await this.ensurePage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000, signal });
    // SPA 首屏渲染窗口（FB 内容较慢，固定小等待 + load 双保险）
    await page.waitForLoadState('load', { timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(2_000);
    return { title: await page.title(), url: page.url() };
  }

  /** 页面无障碍快照（给 LLM 看结构），超长截断 */
  async snapshot(): Promise<string> {
    const page = this.pageOrThrow();
    const text = await page.locator('body').ariaSnapshot({ timeout: 15_000 });
    return text.length > 40_000 ? `${text.slice(0, 40_000)}\n…[truncated]` : text;
  }

  /** 页面内执行 JS 并返回 JSON 化结果；超长截断。
   *  page.evaluate(字符串) 对多行函数的模式判定不稳定（偶发返回 undefined），
   *  统一先 new Function 转成真函数对象再传入。 */
  async evaluate(js: string, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw new Error('aborted');
    const page = this.pageOrThrow();
    let result: unknown;
    try {
      const wrapped = new Function(`return (${js});`)();
      result =
        typeof wrapped === 'function'
          ? await page.evaluate(wrapped as () => unknown)
          : await page.evaluate(`(${js})`);
    } catch (err) {
      throw new Error(`evaluate failed: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`);
    }
    const json = JSON.stringify(result, null, 1);
    if (json == null || json.length <= 50_000) return result;
    return { __truncated: true, preview: json.slice(0, 50_000) };
  }

  /** 截图到 workDir，返回绝对路径 */
  async screenshot(filePath: string): Promise<string> {
    const page = this.pageOrThrow();
    await page.screenshot({ path: filePath, fullPage: false, timeout: 15_000 });
    return filePath;
  }

  /** 在浏览器页面上下文内 fetch（走 Chrome 的代理/cookie）——受页面 CORS 限制，scontent 无 CORS 头时不可用 */
  async fetchAsBase64(url: string): Promise<{ base64: string; contentType: string; size: number }> {
    const page = await this.ensurePage();
    // 页面内 fetch 可能因无代理/CDN 掐断而永久挂起 → 45s 强制超时（媒体尽力而为，不拖死任务）
    const result = await Promise.race([
      page.evaluate(async (target) => {
      const res = await fetch(target, { credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        binary += String.fromCharCode(...buf.subarray(i, i + chunk));
      }
      return { base64: btoa(binary), contentType: blob.type, size: buf.byteLength };
    }, url),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('page fetch timeout (45s)')), 45_000)),
    ]);
    return result;
  }

  /** 导航到媒体 URL 并取响应体（走 Chrome 网络栈/代理，无 CORS 限制）。
   *  会破坏当前页面内容——仅在采集完成后的媒体下载阶段使用。 */
  async fetchBufferViaNavigation(url: string): Promise<{ buf: Buffer; contentType: string }> {
    const page = await this.ensurePage();
    const res = await page.goto(url, { waitUntil: 'commit', timeout: 30_000 });
    if (!res) throw new Error('no response');
    if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
    const contentType = res.headers()['content-type'] ?? '';
    // res.body() 同样可能挂起 → 60s 超时
    const buf = await Promise.race([
      res.body(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('body read timeout (60s)')), 60_000)),
    ]);
    return { buf, contentType };
  }

  private pageOrThrow(): Page {
    if (!this.page || this.page.isClosed()) throw new Error('no active page（先调用 browser_navigate）');
    return this.page;
  }
}
