import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { AccountStore, type AccountInput } from './store.js';
import { totpNow, totpRemaining } from './totp.js';
import { bringChromeToFront, uiaClickLoginButton } from './win32-foreground.js';
import { collectorPid } from '../chrome-watchdog.js';

/**
 * 一键自动登录引擎（CDP 接管专用 Chrome，全程可见窗口）。
 *
 * 流程：cookies 快照恢复（最快）→ 密码登录 → 2FA（TOTP 自动算码）→
 * 平台风控挑战（checkpoint/验证码）转人工接管（打开窗口提示用户，轮询等待完成）。
 *
 * 登录成功后导出当前 cookie 存快照；下次优先走恢复（秒级，零风控暴露）。
 */

const CDP = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';

export interface LoginStep { at: number; msg: string; kind: 'info' | 'ok' | 'warn' | 'error' }
export interface LoginJob {
  id: string;
  accountId: string;
  status: 'running' | 'success' | 'failed' | 'needs_manual' | 'canceled';
  steps: LoginStep[];
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** 本任务已把账号置为 needs_2fa（避免循环内重复写库） */
  needs2faMarked?: boolean;
}

const MANUAL_TIMEOUT_MS = 5 * 60_000; // 人工接管等待上限

export class LoginEngine {
  private jobs = new Map<string, LoginJob>();
  /** 登录全局串行链（119 实证 2026-11-12）：单 Chrome 的前台窗口+活动 tab 是独占资源，
   *  并发登录互相 bringToFront 抢活动 tab → 双双 document.hidden 卡死（编排层 30min 巡检
   *  与手动触发并发必现）。所有登录任务经此队列串行执行。 */
  private queue: Promise<void> = Promise.resolve();

  constructor(private store: InstanceType<typeof AccountStore>) {}

  getJob(id: string): LoginJob | undefined {
    return this.jobs.get(id);
  }

  listJobs(accountId?: string): LoginJob[] {
    const all = [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
    return accountId ? all.filter((j) => j.accountId === accountId) : all.slice(0, 30);
  }

  private step(job: LoginJob, msg: string, kind: LoginStep['kind'] = 'info'): void {
    job.steps.push({ at: Date.now(), msg, kind });
    if (job.steps.length > 200) job.steps.shift();
  }

  /** 异步启动；进度通过 getJob 轮询 */
  startLogin(accountId: string): LoginJob {
    const existing = [...this.jobs.values()].find((j) => j.accountId === accountId && j.status === 'running');
    if (existing) return existing;
    const job: LoginJob = { id: crypto.randomUUID(), accountId, status: 'running', steps: [], startedAt: Date.now() };
    this.jobs.set(job.id, job);
    void this.run(job).catch((e) => {
      job.status = 'failed';
      job.error = e instanceof Error ? e.message : String(e);
      job.finishedAt = Date.now();
    });
    return job;
  }

  private async run(job: LoginJob): Promise<void> {
    // 排队：等前序登录任务（含其 tab 清理）彻底结束再动手
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((res) => { release = res; });
    try {
      const waitStart = Date.now();
      await prev.catch(() => {});
      if (Date.now() - waitStart > 2000)
        this.step(job, `排队等待前序登录完成（${Math.round((Date.now() - waitStart) / 1000)}s，单 Chrome 前台独占防并发抢 tab）`, 'warn');
      await this.doRun(job);
    } finally {
      release();
    }
  }

  private async doRun(job: LoginJob): Promise<void> {
    const row = this.store.get(job.accountId);
    if (!row) throw new Error('账号不存在');
    if (row.status === 'disabled') throw new Error('账号已禁用');
    this.store.update(row.id, { status: 'unknown', lastError: null });

    let browser;
    try {
      browser = await chromium.connectOverCDP(CDP, { timeout: 10_000, noDefaults: true });
      const context = browser.contexts()[0];
      if (!context) throw new Error('CDP 无浏览器 context（专用 Chrome 未启动）');

      // ① cookies 快照恢复（若有）：注入 → 开首页 → 检测
      const snapshot = this.store.secretCookies(row);
      if (snapshot?.length) {
        this.step(job, `尝试 cookies 快照恢复（${snapshot.length} 条）…`);
        if (await this.tryRestore(context, job, row.id, row.platform, snapshot)) {
          this.finish(job, row.id);
          return;
        }
        this.step(job, '快照失效，改走交互登录', 'warn');
      }

      // ② oauth_google：先登录依赖的 Google 账号
      if (row.loginMethod === 'oauth_google') {
        if (!row.oauthAccountId) throw new Error('oauth_google 缺少依赖的 Google 账号');
        this.step(job, '先登录依赖的 Google 账号…');
        const gRow = this.store.get(row.oauthAccountId);
        if (!gRow) throw new Error('依赖的 Google 账号不存在（先添加该 Google 账号）');
        if (!(await this.checkByCookie(context, gRow.platform))) {
          const gJob: LoginJob = { id: 'dep', accountId: gRow.id, status: 'running', steps: [], startedAt: Date.now() };
          await this.runInteractive(gJob, context, gRow.platform, {
            username: this.store.secretPassword(gRow) ? gRow.username : null,
            password: this.store.secretPassword(gRow),
            totp: this.store.secretTotp(gRow),
            recovery: this.store.secretRecoveryCodes(gRow),
          });
          if (gJob.status !== 'success') {
            this.step(job, `Google 账号登录失败：${gJob.error ?? '见 Google 账号任务'}`, 'error');
            throw new Error('依赖的 Google 账号登录失败');
          }
        }
        // OAuth 授权链：平台点「Continue with Google」→ 复用 Google 会话选择账号
        this.step(job, '执行 OAuth 授权链…');
        const ok = await this.oauthChain(job, context, row.platform, row.username);
        if (!ok) throw new Error('OAuth 授权未完成');
        this.finish(job, row.id);
        return;
      }

      // ③ 密码登录
      await this.runInteractive(job, context, row.platform, {
        username: row.username,
        password: this.store.secretPassword(row),
        totp: this.store.secretTotp(row),
        recovery: this.store.secretRecoveryCodes(row),
      });
      if (job.status === 'success') this.finish(job, row.id);
    } finally {
      await browser?.close().catch(() => {});
    }
  }

  private finish(job: LoginJob, accountId: string): void {
    job.status = 'success';
    job.finishedAt = Date.now();
    this.store.update(accountId, { status: 'logged_in', lastLoginAt: Date.now(), lastCheckAt: Date.now(), lastError: null });
  }

  private fail(job: LoginJob, accountId: string | null, err: string): never {
    job.status = 'failed';
    job.error = err;
    job.finishedAt = Date.now();
    if (accountId) this.store.update(accountId, { status: 'login_failed', lastError: err, lastCheckAt: Date.now() });
    throw new Error(err);
  }

  /** 注入 cookie 快照 → 开平台首页 → 判定登录态 */
  private async tryRestore(
    context: BrowserContext,
    job: LoginJob,
    accountId: string,
    platform: string,
    cookies: NonNullable<ReturnType<AccountStore['secretCookies']>>,
  ): Promise<boolean> {
    try {
      await context.clearCookies();
      await context.addCookies(
        cookies.map((c) => ({
          name: c.name,
          domain: c.domain,
          path: c.path ?? '/',
          value: c.value,
          expires: c.expires && c.expires > 0 ? c.expires : undefined,
          httpOnly: c.httpOnly ?? false,
          secure: c.secure ?? true,
          sameSite: 'Lax' as const,
        })),
      );
      const page = await context.newPage();
      await page.bringToFront().catch(() => {}); // 立即激活（同 runInteractive：防 newPage 落后台 hidden）
      try {
        await page.goto(homeUrl(platform), { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await page.waitForTimeout(2500);
        const ok = await this.isLoggedIn(context, platform, page);
        if (ok) {
          this.step(job, '快照恢复成功', 'ok');
          await this.snapshotCookies(context, accountId);
          return true;
        }
        return false;
      } finally {
        await page.close().catch(() => {});
      }
    } catch (e) {
      this.step(job, `恢复异常: ${e instanceof Error ? e.message.slice(0, 80) : e}`, 'warn');
      return false;
    }
  }

  /** 交互登录：按平台流程走完（含 2FA 与人工接管） */
  private async runInteractive(
    job: LoginJob,
    context: BrowserContext,
    platform: string,
    cred: { username: string | null; password: string | null; totp: string | null; recovery: string[] },
  ): Promise<void> {
    if (!cred.username || !cred.password) {
      this.fail(job, job.accountId, '缺少用户名/密码（编辑账号补齐后重试）');
    }
    this.step(job, `打开 ${platform} 登录页…`);
    // cookie 预检（2026-11-15 Google 实测）：profile 已带有效会话时 ServiceLogin 会 302 到
    // myaccount.google.com（sign_in_no_continue），表单元素全无 → fill 静默跳过 +
    // click「找不到元素: 下一步」假失败。已登录则直接返回，交回 doRun 走正常快照路径。
    if (await this.checkByCookie(context, platform)) {
      this.step(job, '已有有效登录态（cookie 预检通过），跳过表单', 'ok');
      this.finish(job, job.accountId);
      return;
    }
    const page = await context.newPage();
    // CDP 接管场景 newPage 不保证成为活动 tab（119 实证 2026-11-12 job 4a1589c2：新开
    // login tab 被采集页顶成 document.hidden → 合成输入全废、3 次重试全败）。
    // 打开登录页后立即激活该 tab，不等交互校验失败才补救。
    await page.bringToFront().catch(() => {});
    const flow = flows[platform];
    if (!flow) this.fail(job, job.accountId, `暂无 ${platform} 自动登录流程（可用 manual 模式人工登录）`);
    let lastFilled: string | null = null; // click 不稳时 fallback Enter 提交
    try {
      await page.goto(flow.loginUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(2000);
      // 登录动作前置前台化（119 实证：非前台窗口 Chromium 丢弃所有合成输入 → fill/click 全部无效）
      await this.ensureForeground(job, page, '登录动作前置');

      for (const s of flow.steps) {
        switch (s.act) {
          case 'fill': {
            await this.checkInteractable(job, page, `填写前校验: ${s.desc ?? s.selector ?? '?'}`);
            let sel = await this.firstVisible(page, s.selector!);
            if (!sel) {
              // Google v3 signin 等 SPA 渲染慢：元素未出现时等首个 selector 可见再重试一次（否则静默跳过 → 空值报错）
              await page.waitForSelector(s.selector!.split('|')[0]!, { timeout: 12_000, state: 'visible' }).catch(() => {});
              sel = await this.firstVisible(page, s.selector!);
            }
            if (!sel) continue; // 可选字段缺失（如已记住用户名）
            // React 受控组件：fill 的 value+input 事件不总能被捕获（FB login.php 实证 Enter 被空值校验拦）
            // → 逐键真实输入（含组合键延迟）保证 onChange 触发
            // → 但新 Chrome 会话上 type 也会被 hydration 重置吞值（2026-11-05 FB 实测）
            //   → 多级兜底，每级后读回校验：type → fill → insertText（IME 式，React 必认）
            //   2026-11-10 X 实测：type 读回匹配则密码步正常解锁；偶发吞键走兜底时无校验会带病推进（密码框 inert 卡死）
            const text = this.interpolate(s.value!, cred);
            const tryFill = async (mode: 'type' | 'fill' | 'insert'): Promise<boolean> => {
              if (mode === 'fill') { await page.fill(sel, ''); await page.fill(sel, text); }
              else if (mode === 'type') { await page.fill(sel, ''); await page.type(sel, text, { delay: 15 }); }
              else { await page.fill(sel, ''); await page.focus(sel); await page.keyboard.insertText(text); }
              const got = await page.inputValue(sel).catch(() => '');
              return got === text;
            };
            let filled = await tryFill('type');
            if (!filled) { this.step(job, `type 吞值，改 fill ${s.desc ?? s.selector ?? "?"}`, 'warn'); filled = await tryFill('fill'); }
            if (!filled) { this.step(job, `fill 不生效，改 insertText ${s.desc ?? s.selector ?? "?"}`, 'warn'); filled = await tryFill('insert'); }
            if (filled) this.step(job, `填写 ${s.desc ?? s.selector ?? "?"}`);
            else this.step(job, `填写 ${s.desc ?? s.selector ?? "?"}（读回不匹配，继续推进）`, 'warn');
            lastFilled = sel;
            break;
          }
          case 'click': {
            await this.checkInteractable(job, page, `点击前校验: ${s.desc ?? s.selector ?? '?'}`);
            const sel = await this.firstVisible(page, s.selector!);
            if (!sel && s.optional) { this.step(job, `跳过可选步骤: ${s.desc ?? s.selector ?? "?"}`, 'warn'); continue; }
            if (!sel) {
              // enterFallback（2026-11-15 Google 实测）：登录页形态多变（已记住邮箱直接跳密码页 →
              // #identifierNext 不存在；SPA 慢渲染 → 按钮暂缺），硬 fail 会把整条 OAuth 依赖链拖死
              // （youtube/reddit oauth 报「找不到元素:下一步」的根因）。Google 邮箱/密码框按 Enter
              // 就是官方提交路径，等价于点「下一步」。
              if (s.enterFallback && lastFilled) {
                await this.checkInteractable(job, page, `enterFallback 提交: ${s.desc ?? '?'}`);
                await page.press(lastFilled, 'Enter');
                this.step(job, `未找到 ${s.desc ?? s.selector ?? "?"}，按 Enter 提交（enterFallback）`, 'warn');
                continue;
              }
              this.fail(job, job.accountId, `找不到元素: ${s.desc ?? s.selector ?? "?"}`);
            }
            try {
              // React 页面持续重渲染会卡 stability 检查 → force 跳过 + 短超时
              await page.click(sel, { force: true, timeout: 8_000 });
              this.step(job, `点击 ${s.desc ?? s.selector ?? "?"}`);
            } catch {
              // fallback ①：物理鼠标点击元素中心（真实输入管线，React div 按钮实测有效）
              try {
                const box = await page.locator(sel).first().boundingBox({ timeout: 3000 });
                if (!box) throw new Error('no box');
                await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
                this.step(job, `物理点击 ${s.desc ?? s.selector ?? "?"}`);
              } catch {
                // fallback ②：Enter 提交
                if (lastFilled) {
                  await page.press(lastFilled, 'Enter');
                  this.step(job, `点击不稳，改用 Enter 提交`, 'warn');
                } else this.fail(job, job.accountId, `点击失败: ${s.desc ?? s.selector ?? "?"}`);
              }
            }
            break;
          }
          case 'pressEnter': {
            await this.checkInteractable(job, page, `提交前校验: ${s.desc ?? 'form'}`);
            const sel = (s.selector && await this.firstVisible(page, s.selector)) ?? lastFilled;
            if (!sel) continue;
            await page.press(sel, 'Enter');
            // FB login.php 的提交逻辑绑在 div[role=button] 的 onClick（React 合成事件），Enter 不触发。
            // el.click() 从元素本身派发 click（冒泡到 React 根），requestSubmit() 走原生 submit 事件——双保险。
            await page.evaluate(`() => {
              const btn = Array.from(document.querySelectorAll('div[role=button],button')).find((b) => /^(登录|Log ?in)$/i.test(((b.getAttribute('aria-label') ?? '') + ' ' + (b.textContent ?? '')).trim()));
              if (btn) btn.click();
              const form = document.querySelector('form');
              if (form) form.requestSubmit();
              // 终极兜底：原生提交（绕过 React 全部拦截；隐藏 CSRF 字段原生序列化带上）
              if (form) form.submit();
            }`).catch(() => {});
            this.step(job, `提交登录表单（${s.desc ?? sel}）`);
            break;
          }
          case 'wait': {
            await page.waitForTimeout(s.ms ?? 2000);
            break;
          }
          case 'waitForUrl': {
            await page.waitForURL(s.pattern!, { timeout: 20_000 }).catch(() => {});
            break;
          }
        }
      }

      // 结果分类循环：成功 / 2FA / 挑战 / 报错
      // semiAuto（FB）：引擎下一轮自动前台化+点「登录」全自动闭环；若服务端仍拒绝全自动提交
      // （FB 强风控，2026-11-10 实测），5 分钟窗口内人工在 Chrome 点登录仍可接管
      if (flow.semiAuto) {
        job.status = 'needs_manual';
        this.step(job, '表单已自动填好，引擎将前台化并自动点击「登录」；若平台拒绝全自动提交，5 分钟内人工点击仍可接管', 'warn');
        this.store.update(job.accountId, { status: 'needs_manual', lastError: '等待登录确认' });
      }
      await this.classifyOutcome(job, context, page, platform, cred);
    } finally {
      // tab 清理防堆积（119 实证：仅 success 才关 → failed/超时 tab 残留曾堆积 3 个）：
      // success → 延迟 3s 关（让最终跳转落定）；needs_manual → 不关（用户正在窗口里操作）；
      // failed/canceled → 立即关
      if (job.status === 'success') setTimeout(() => page.close().catch(() => {}), 3000);
      else if (job.status !== 'needs_manual') await page.close().catch(() => {});
    }
  }

  private interpolate(tpl: string, cred: { username: string | null; password: string | null }): string {
    return tpl.replace('{username}', cred.username ?? '').replace('{password}', cred.password ?? '');
  }

  private async firstVisible(page: Page, selectors: string): Promise<string | null> {
    for (const sel of selectors.split('|')) {
      try {
        if (await page.isVisible(sel, { timeout: 1500 })) return sel;
      } catch { /* 无效 selector 跳过 */ }
    }
    return null;
  }

  /** 页面可见且聚焦（合成输入可被受理的前提） */
  private async interactable(page: Page): Promise<boolean> {
    const st = (await page
      .evaluate('() => ({ v: document.visibilityState, f: document.hasFocus() })')
      .catch(() => null)) as { v: string; f: boolean } | null;
    return !!st && st.v === 'visible' && !!st.f;
  }

  /**
   * 合成输入铁律（119 实证 2026-11-12）：Chrome 窗口非前台（最小化/失活/锁屏会话）时
   * Chromium 静默丢弃所有合成输入事件；CDP bringToFront 无法还原最小化窗口，
   * 必须 win32 三件套：ShowWindow(SW_RESTORE)+AttachThreadInput+SetForegroundWindow。
   * 两层互补：win32 管窗口前台，page.bringToFront() 管 tab 激活（hasFocus 只看活动 tab）。
   * 前台化后校验 visibilityState==='visible' && hasFocus，不满足则重试。
   */
  private async ensureForeground(job: LoginJob, page: Page, reason: string, tries = 3): Promise<boolean> {
    this.step(job, `[前台化] ${reason}：win32 SW_RESTORE+AttachThreadInput+SetForegroundWindow`);
    for (let i = 1; i <= tries; i++) {
      const r = await bringChromeToFront({ pid: collectorPid() });
      if (!r.ok) this.step(job, `[前台化] 未找到 Chrome 主窗口（第 ${i}/${tries} 次）`, 'warn');
      else if (r.restored || i > 1)
        this.step(job, `[前台化] 执行完成（restored=${r.restored} foreground=${r.foreground}）`);
      await page.bringToFront().catch(() => {});
      await page.waitForTimeout(700);
      if (await this.interactable(page)) {
        if (i > 1) this.step(job, '[前台化] 页面恢复可交互（visible+focus）', 'ok');
        return true;
      }
      this.step(job, `[前台化] 第 ${i}/${tries} 次后页面仍不可交互（visibility/focus 未达标）`, 'warn');
    }
    this.step(job, '[前台化] 多次未达标，继续推进（合成输入可能被丢弃）', 'warn');
    return false;
  }

  /** 轻量校验：页面可见且聚焦；不满足时升级为 win32 前台化 */
  private async checkInteractable(job: LoginJob, page: Page, reason: string): Promise<void> {
    if (await this.interactable(page)) return;
    await this.ensureForeground(job, page, reason);
  }

  /** CDP 真实点击（Input 域物理坐标序列：move→down→up），窗口前台化后有效 */
  private async cdpRealClickAt(page: Page, x: number, y: number): Promise<void> {
    await page.mouse.move(x, y);
    await page.waitForTimeout(200);
    await page.mouse.down();
    await page.waitForTimeout(80);
    await page.mouse.up();
  }

  /**
   * 设备确认/记住浏览器页（119 实证误判根因）：URL 常带 checkpoint/two_factor，
   * 但页面只是「确认这是你的常用设备/保存浏览器」——有确认按钮、无验证码输入框、无人机验证。
   * 不是真 2FA/风控，自动点击即可恢复登录。
   * 2026-11-15 A4 扩展：文本白名单加「保存浏览器/保存设备/记住浏览器」类（FB
   * two_factor/remember_browser 页一并处理），并放开平台限制（Reddit「保持登录」等同场景受益）。
   * 返回确认按钮中心视口坐标（供 CDP 物理点击）。 */
  private async findDeviceConfirm(page: Page, platform: string): Promise<{ x: number; y: number } | null> {
    void platform;
    // 无 dom lib：evaluate 用字符串形式，DOM 操作不进 TS 类型检查（与 pressEnter 提交同款做法）
    return (await page
      .evaluate(
        `() => {
        const vis = (el) => !!(el && el.offsetParent);
        const btns = Array.from(document.querySelectorAll('button,[role=button],a[role=button],input[type=submit]'));
        const re = /^(continue|继续|保存浏览器|save browser|保存设备|save device|记住浏览器|remember browser|记住此浏览器|下次不再询问|不再询问|保持登录|stay signed in|save login info|保存登录信息)$/i;
        const cont = btns.find((b) => {
          const t = ((b.textContent ?? '') + ' ' + (b.getAttribute('aria-label') ?? '') + ' ' + (b.value ?? '')).trim();
          return re.test(t) && vis(b);
        });
        const hasOtp = !!document.querySelector('input[name=approvals_code],input[name=otc],input[autocomplete=one-time-code]');
        const hasCaptcha = !!document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[title*="captcha" i]');
        if (!cont || hasOtp || hasCaptcha) return null;
        const r = cont.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }`,
      )
      .catch(() => null)) as { x: number; y: number } | null;
  }

  /**
   * Google 系安全提示/插页「跳过」入口（2026-11-15 google 一等公民）：登录成功后可能插
   * 「验证邮箱/保护您的账号/安全提示确认」页（speedbump/gds chip 等非挑战 URL），有
   * 「跳过/以后再说/Not now」入口；不点会卡住不进 continue URL → 判定超时失败。
   * 仅当页面无人机验证时返回坐标（挑战页一律转人工，不冒点）。
   */
  private async findGoogleSkip(page: Page): Promise<{ x: number; y: number } | null> {
    return (await page
      .evaluate(
        `() => {
        const vis = (el) => !!(el && el.offsetParent);
        const els = Array.from(document.querySelectorAll('button,[role=button],a[role=button],a'));
        const skip = els.find((b) => /^(跳过|以后再说|不是现在|稍后再说|下次再说|skip|not now|maybe later)$/i.test((b.textContent ?? '').trim()) && vis(b));
        const hasCaptcha = !!document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[title*="captcha" i]');
        const hasOtp = !!document.querySelector('input[name=approvals_code],input[name=otc],input[autocomplete=one-time-code],input#totpPin');
        if (!skip || hasCaptcha || hasOtp) return null;
        const r = skip.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }`,
      )
      .catch(() => null)) as { x: number; y: number } | null;
  }

  /**
   * FB two_step_verification 页（119 实测 2026-11-12）：账密提交成功后跳转的两步验证页
   * 初始是 SSR 壳态——只有「Try another way / 尝试其他方式」入口，无验证码输入框；
   * 点入口后等 React hydrate 才渲染 input[name=approvals_code]。
   * 返回可用的 OTP 输入框 selector；入口找不到/展开失败返回 null（由调用方落入 challenge 兜底）。
   */
  private async expandFbTwoStep(job: LoginJob, page: Page): Promise<string | null> {
    const pos = (await page.evaluate(
      `() => {
        const vis = (el) => !!(el && el.offsetParent);
        const els = Array.from(document.querySelectorAll('button,[role=button],a[role=button]'));
        const btn = els.find((b) => /try another way|尝试其他|其他方式|另一种方式/i.test((b.textContent ?? '').trim()) && vis(b));
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }`,
    ).catch(() => null)) as { x: number; y: number } | null;
    if (!pos) {
      this.step(job, 'FB 两步验证页未找到「Try another way」入口（页面形态可能已变，转兜底流程）', 'warn');
      return null;
    }
    await this.ensureForeground(job, page, 'FB 两步验证展开');
    await this.cdpRealClickAt(page, pos.x, pos.y);
    this.step(job, '已点「Try another way」，等待验证码输入框 hydrate…');
    await page.waitForSelector('input[name=approvals_code]', { timeout: 15_000, state: 'visible' }).catch(() => {});
    return await this.firstVisible(page, '#approvals_code|input[name=approvals_code]');
  }

  /** 自动处理 Continue 设备确认页：前台化 → CDP 真实点击 → Chrome 密码 bubble UIA「登录」+SendInput 兜底 */
  private async handleDeviceConfirm(job: LoginJob, page: Page, platform: string): Promise<void> {
    await this.ensureForeground(job, page, 'Continue 设备确认自动点击');
    const pos = await this.findDeviceConfirm(page, platform);
    if (pos) {
      await this.cdpRealClickAt(page, pos.x, pos.y);
      this.step(job, '已自动点击 Continue（one-tap 设备确认）', 'ok');
    } else {
      this.step(job, 'Continue 按钮消失（页面已跳转）', 'warn');
    }
    // Chrome 密码 bubble 是浏览器原生 UI（不在网页 DOM，CDP 够不着）：UIA 定位「登录」→ SendInput
    await page.waitForTimeout(3000);
    const uia = await uiaClickLoginButton({ pid: collectorPid() });
    if (uia.clicked) this.step(job, `Chrome 密码 bubble【登录】已 OS 级点击（${uia.x},${uia.y}）`, 'ok');
  }

  /** semiAuto 平台（FB）自动闭环：前台化 + 自动点「登录」提交表单（不再必须人工） */
  private async autoClickLoginSubmit(job: LoginJob, page: Page): Promise<void> {
    await this.ensureForeground(job, page, '自动提交登录表单');
    const pos = (await page
      .evaluate(
        `() => {
        const vis = (el) => !!(el && el.offsetParent);
        const btns = Array.from(document.querySelectorAll('button,[role=button]'));
        const btn = btns.find((b) => /^(登录|log ?in)$/i.test(((b.getAttribute('aria-label') ?? '') + ' ' + (b.textContent ?? '')).trim()) && vis(b));
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }`,
      )
      .catch(() => null)) as { x: number; y: number } | null;
    if (!pos) {
      this.step(job, '登录页无「登录」按钮（可能已提交跳转），交由结果分类循环', 'warn');
      return;
    }
    await this.cdpRealClickAt(page, pos.x, pos.y);
    this.step(job, '已自动点击「登录」提交表单（全自动闭环）', 'ok');
  }

  /** 登录提交后的状态机：成功 / TOTP / 短信备用码 / 风控挑战 / 密码错误 */
  private async classifyOutcome(
    job: LoginJob,
    context: BrowserContext,
    page: Page,
    platform: string,
    cred: { username: string | null; password: string | null; totp: string | null; recovery: string[] },
  ): Promise<void> {
    // 半自动模式（FB）：引擎先自动闭环（前台化+点登录），5 分钟窗口仅作人工兜底；全自动 90s 足够
    const flow = flows[platform];
    const deadline = Date.now() + (flow?.semiAuto ? 300_000 : 90_000);
    if (flow?.semiAuto) await this.autoClickLoginSubmit(job, page);
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      if (await this.isLoggedIn(context, platform, page)) {
        this.step(job, '登录成功，保存 cookies 快照', 'ok');
        await this.snapshotCookies(context, job.accountId);
        job.status = 'success';
        job.finishedAt = Date.now();
        this.store.update(job.accountId, { status: 'logged_in', lastLoginAt: Date.now(), lastCheckAt: Date.now(), lastError: null });
        return;
      }
      const url = page.url();
      const body = ((await page.textContent('body').catch(() => '')) ?? '').slice(0, 3000);

      // 账号被平台停用（2026-11-16 119 实证：Google 测试号 11-14 被停用，密码提交后跳到
      // /v3/signin/speedbump/disabled/explanation → 页面「您的账号已停用…此账号在 2026年11月14日
      // 遭到停用」）。旧逻辑识别不了 → 干等 90s 报「登录超时」，运维误以为是引擎/风控问题。
      // 这类是账号态终局错误：立即失败并写清原因，扛住重试（重试必然同样失败）。
      if (/账号(已|已被|被|遭到)停用|Account (has been )?disabled|account is suspended|账号已被禁|已被永久停用/i.test(body)
        || /speedbump\/disabled|\/signin\/disabled/i.test(url)) {
        const detail = (body.match(/[^。\n]{0,80}(停用|disabled)[^。\n]{0,60}/i)?.[0] ?? '').trim();
        const head = (body.match(/您的账号已停用|Account disabled/i)?.[0] ?? '账号已被平台停用');
        this.fail(job, job.accountId, `${head}${detail ? '：' + detail : ''}——非登录流程问题，需换可用账号或申诉，重试无效`);
        this.store.update(job.accountId, { status: 'login_failed', lastError: `${head}（重试无效，需换号/申诉）` });
        this.step(job, '识别到「账号已停用」页，终止任务（重试无效）', 'error');
        return;
      }

      // 已有 2FA 输入框（真 2FA 挑战——Continue 设备确认页无验证码输入框，不会误进这分支）
      if (cred.totp) {
        let otpSel = await this.firstVisible(page, otpSelectors[platform] ?? 'input[name=otc]|input[autocomplete=one-time-code]|input[type=tel]');
        // FB two_step_verification（119 实测 2026-11-12）：初始是 SSR 壳态，只有「Try another way」
        // 入口无输入框 → firstVisible 永远 miss → 掉进下方 challenge 正则（URL 含 verify）误转人工。
        // 点入口展开并等 hydrate 后才出 name=approvals_code
        if (!otpSel && platform === 'facebook') otpSel = await this.expandFbTwoStep(job, page);
        if (otpSel) {
          if (!job.needs2faMarked) {
            job.needs2faMarked = true;
            this.store.update(job.accountId, { status: 'needs_2fa', lastError: '真 2FA 挑战，TOTP 自动填码中' });
            this.step(job, '真 2FA 挑战，账号状态置 needs_2fa', 'warn');
          }
          await this.checkInteractable(job, page, '2FA 自动填码');
          const code = totpNow(cred.totp);
          this.step(job, `检测到 2FA，自动填码（${totpRemaining()}s 后刷新）`);
          // FB React 受控输入裸 fill 会吞值（登录表单同款实证）→ type 逐键优先 + 读回校验，
          // 兜底 fill / insertText（IME 式，React 必认）；读回一致才算填码成功
          await page.fill(otpSel, '').catch(() => {});
          await page.type(otpSel, code, { delay: 60 }).catch(() => {});
          let filled = (await page.inputValue(otpSel).catch(() => '')) === code;
          if (!filled) { this.step(job, 'type 吞值，改 fill 填码', 'warn'); await page.fill(otpSel, code).catch(() => {}); filled = (await page.inputValue(otpSel).catch(() => '')) === code; }
          if (!filled) { this.step(job, 'fill 不生效，改 insertText 填码', 'warn'); await page.focus(otpSel).catch(() => {}); await page.keyboard.insertText(code).catch(() => {}); filled = (await page.inputValue(otpSel).catch(() => '')) === code; }
          this.step(job, filled ? '2FA 码已填入（读回一致）' : '2FA 码读回不匹配，仍尝试提交', filled ? 'info' : 'warn');
          // Meta 系新表单提交按钮是 div[role=button]（threads 2FA 实测：纯 button 候选全不命中→反复填码不提交）
          // FB six 位码填满也可能自动提交（119 实测）→ 无按钮不阻塞，回循环查登录态
          const sub = await this.firstVisible(page, 'button[type=submit]|#login_submit|[data-testid=LoginButton]|button:has-text("提交")|button:has-text("Verify")|button:has-text("Submit")|div[role=button]:has-text("下一步")|div[role=button]:has-text("Next")|div[role=button]:has-text("提交")|div[role=button]:has-text("验证")|div[role=button]:has-text("Submit")|div[role=button]:has-text("Verify")');
          if (sub) await page.click(sub, { force: true, timeout: 8_000 }).catch(() => {});
          continue;
        }
      }
      // 备用码
      if (cred.recovery.length) {
        const rcSel = await this.firstVisible(page, 'input[name=recovery_code]|input[placeholder*="recovery" i]|input[placeholder*="备用" i]');
        if (rcSel) {
          const code = cred.recovery.shift()!;
          this.step(job, '使用备用恢复码', 'warn');
          await page.fill(rcSel, code);
          const sub = await this.firstVisible(page, 'button[type=submit]|button:has-text("提交")|button:has-text("Submit")');
          if (sub) await page.click(sub);
          this.store.update(job.accountId, { recoveryCodes: cred.recovery }); // 回存剩余码
          continue;
        }
      }
      // 密码自愈（2026-11-10 youtube 实测）：上一步密码页渲染慢 fill 被静默跳过后，
      // 页面停在等密码输入（Google /signin/challenge/pwd 的 URL 天然带 challenge 字样），
      // 若仅按 URL 判挑战会误转人工 → 在挑战判定前先尝试补填密码
      if (cred.password) {
        const pwSel = await this.firstVisible(page, 'input[name=password]|input[type=password]:visible');
        if (pwSel) {
          const cur = await page.inputValue(pwSel).catch(() => '');
          if (!cur) {
            this.step(job, '发现空密码框，补填并提交', 'warn');
            await page.fill(pwSel, cred.password).catch(() => {});
            const sub = await this.firstVisible(page, '#passwordNext|button[type=submit]|div[role=button]:has-text("下一步")|button:has-text("下一步")|button:has-text("Next")|div[role=button]:has-text("登录")|button[type=submit]');
            if (sub) await page.click(sub, { force: true, timeout: 8000 }).catch(() => {});
            continue;
          }
        }
      }
      // FB Continue one-tap 设备确认页（119 实证误判根因 2026-11-12）：URL 常带 checkpoint
      // 但只是「确认这是你的常用设备」（有 Continue 按钮、无验证码输入框）——不是真 2FA/风控。
      // 旧正则会把它误判成 challenge → needs_manual 5 分钟超时。改为自动点击闭环：
      // 前台化 → CDP 真实点击 Continue → Chrome 密码 bubble 场景 UIA「登录」+SendInput 兜底
      const devPos = await this.findDeviceConfirm(page, platform);
      if (devPos) {
        await this.handleDeviceConfirm(job, page, platform);
        continue;
      }
      // Google 系安全提示/插页（2026-11-15 google 一等公民）：「验证邮箱/保护您的账号」等
      // 非挑战插页有「跳过/以后再说」入口，不点会卡住不进 continue URL → 判超时失败。
      // 必须在挑战判定之前（插页 URL 可能含 verify/security 字样误触发挑战分支）；
      // findGoogleSkip 内部已排除 captcha/OTP 页，真挑战仍会落入下方 manualTakeover。
      if (platform === 'google' || platform === 'youtube') {
        const skipPos = await this.findGoogleSkip(page);
        if (skipPos) {
          await this.ensureForeground(job, page, 'Google 安全提示自动跳过');
          await this.cdpRealClickAt(page, skipPos.x, skipPos.y);
          this.step(job, '已自动跳过安全提示/插页', 'ok');
          await page.waitForTimeout(1500);
          continue;
        }
      }
      // 风控挑战：checkpoint（FB）/ 疑似验证码 / 识别不了的人机验证 → 人工接管
      // 排除 Google 正常流程步骤 URL（/signin/challenge/pwd、/challenge/totp 是密码/2FA 步，不是风控）
      const isNormalStep = /signin\/challenge\/(pwd|totp|ipt|username)/i.test(url);
      const isChallenge = !isNormalStep && /checkpoint|challenge|verify|captcha|security check|异常|验证/i.test(url + ' ' + body);
      const hasCaptcha = await this.firstVisible(page, 'iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[title*="captcha" i],[data-testid=captcha]');
      if (isChallenge || hasCaptcha) {
        await this.manualTakeover(job, page, platform, cred, context);
        return;
      }
      // 明确的凭据错误
      if (/incorrect|wrong password|密码错误|找不到帐号|didn.t match|用户名或密码/i.test(body)) {
        this.fail(job, job.accountId, '凭据被平台拒绝（用户名/密码错误）');
      }
    }
    this.fail(job, job.accountId, `登录超时（${flow?.semiAuto ? '5 分钟内未确认登录态，请重新发起并在 Chrome 窗口点击登录' : '90s 内未确认登录态'}）`);
  }

  /** 人工接管：提示用户在可见窗口完成挑战，轮询等待结果 */
  private async manualTakeover(
    job: LoginJob,
    page: Page,
    platform: string,
    cred: { totp: string | null },
    context: BrowserContext,
  ): Promise<void> {
    job.status = 'needs_manual';
    this.store.update(job.accountId, { status: 'needs_manual', lastError: '平台风控挑战，请在 Chrome 窗口人工完成' });
    this.step(job, '触发平台风控挑战（checkpoint/验证码）——请在专用 Chrome 窗口人工完成，本引擎持续等待…', 'warn');
    // TOTP 场景：挑战页若有验证码输入框，也先试自动
    const deadline = Date.now() + MANUAL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await page.waitForTimeout(3000);
      if ((job.status as string) === 'canceled') throw new Error('已取消');
      if (await this.isLoggedIn(context, platform, page)) {
        this.step(job, '人工操作完成，登录成功，保存快照', 'ok');
        await this.snapshotCookies(context, job.accountId);
        job.status = 'success';
        job.finishedAt = Date.now();
        this.store.update(job.accountId, { status: 'logged_in', lastLoginAt: Date.now(), lastCheckAt: Date.now(), lastError: null });
        return;
      }
      // 挑战页若出现 TOTP 输入框（FB checkpoint 支持 code generator），继续自动填
      if (cred.totp) {
        const otpSel = await this.firstVisible(page, otpSelectors[platform] ?? 'input[name=otc]');
        if (otpSel) {
          if (!job.needs2faMarked) {
            job.needs2faMarked = true;
            this.store.update(job.accountId, { status: 'needs_2fa', lastError: '真 2FA 挑战，TOTP 自动填码中' });
            this.step(job, '真 2FA 挑战，账号状态置 needs_2fa', 'warn');
          }
          await this.checkInteractable(job, page, 'checkpoint TOTP 自动填码');
          const code = totpNow(cred.totp);
          await page.fill(otpSel, code).catch(() => {});
          const sub = await this.firstVisible(page, 'button[type=submit]|#login_submit|button:has-text("提交")|div[role=button]:has-text("下一步")|div[role=button]:has-text("Next")|div[role=button]:has-text("提交")');
          if (sub) { await page.click(sub).catch(() => {}); this.step(job, 'checkpoint 页自动填 TOTP'); }
        }
      }
    }
    this.fail(job, job.accountId, '人工接管超时（5 分钟未完成）');
  }

  /** OAuth 授权链（平台 Google 登录按钮 → Google 账号选择 → 回跳） */
  private async oauthChain(job: LoginJob, context: BrowserContext, platform: string, _username: string | null): Promise<boolean> {
    const flow = flows[platform];
    if (!flow?.oauthUrl) { this.step(job, `暂无 ${platform} OAuth 流程`, 'error'); return false; }
    const page = await context.newPage();
    await page.bringToFront().catch(() => {}); // 立即激活（同 runInteractive：防 newPage 落后台 hidden）
    try {
      await page.goto(flow.oauthUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(2500);
      // 点 Google 按钮（存在会话时会直接列出账号，点第一个账号；无会话转人工）
      const gbtn = await this.firstVisible(page, flow.oauthButton!);
      if (!gbtn) { await this.manualTakeover(job, page, platform, { totp: null }, context); return job.status === 'success'; }
      await this.ensureForeground(job, page, 'OAuth：点击平台 Google 登录按钮');
      await page.click(gbtn);
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        await page.waitForTimeout(2500);
        if (await this.isLoggedIn(context, platform, page)) {
          this.step(job, 'OAuth 回跳完成，登录成功', 'ok');
          await this.snapshotCookies(context, job.accountId);
          job.status = 'success';
          job.finishedAt = Date.now();
          this.store.update(job.accountId, { status: 'logged_in', lastLoginAt: Date.now(), lastCheckAt: Date.now() });
          return true;
        }
        // Google 账号选择页：点第一个账号
        const acc = await this.firstVisible(page, 'div[role=link][data-identifier],div[role=link]');
        if (acc) { await this.checkInteractable(job, page, 'OAuth：选择 Google 账号'); await page.click(acc).catch(() => {}); this.step(job, '选择 Google 账号'); }
        // OAuth consent 确认页（reddit「Continue with Google」走真 OAuth 授权时出现）：自动点「继续/允许」。
        // （旧版只点账号选择不处理 consent → 60s 超时转人工；账号选择页无「继续」按钮不会误点）
        const consent = await this.firstVisible(page, 'div[role=button]:has-text("继续")|button:has-text("继续")|div[role=button]:has-text("Continue")|button:has-text("Continue")|button:has-text("允许")|button:has-text("Allow")|div[role=button]:has-text("允许")');
        if (consent) { await this.checkInteractable(job, page, 'OAuth：consent 确认'); await page.click(consent, { force: true, timeout: 8000 }).catch(() => {}); this.step(job, '确认 OAuth 授权（继续）'); }
      }
      await this.manualTakeover(job, page, platform, { totp: null }, context);
      return job.status === 'success';
    } finally {
      // tab 清理（同 runInteractive：success 延迟关 / failed 立即关 / needs_manual 不关）
      if (job.status === 'success') setTimeout(() => page.close().catch(() => {}), 3000);
      else if (job.status !== 'needs_manual') await page.close().catch(() => {});
    }
  }

  /** 登录态检测：优先平台关键 cookie（免开页），兜底页面 DOM 特征 */
  async isLoggedIn(context: BrowserContext, platform: string, page?: Page): Promise<boolean> {
    try {
      const cookies = await context.cookies();
      const has = (name: string) => cookies.some((c) => c.name === name && c.value);
      switch (platform) {
        case 'facebook': return has('c_user') && has('xs');
        case 'x': return has('auth_token');
        case 'instagram': return has('ds_user_id') || has('sessionid');
        case 'reddit': return has('token_v2') || has('reddit_session');
        case 'youtube': return has('SID') && (has('SAPISID') || has('__Secure-1PSID'));
        case 'tiktok': return has('sessionid');
        case 'threads': return has('ds_user_id');
        // google 账号（oauth_google 的依赖账号）：会话与 YouTube 同源（Google 全域 cookie）
        // 2026-11-10 验证：缺此 case 时 google 账号交互登录即使成功也判 false → 必然超时失败
        case 'google': return has('SID') && (has('SAPISID') || has('__Secure-1PSID'));
      }
    } catch { /* fallthrough */ }
    void page; // 无 dom lib：cookie 判定足够，页面特征留给各平台 extractor
    return false;
  }

  /** 平台登录态快检（cookie 名判定，秒级） */
  async checkByCookie(context: BrowserContext, platform: string): Promise<boolean> {
    try {
      return await this.isLoggedIn(context, platform);
    } catch { return false; }
  }

  private async snapshotCookies(context: BrowserContext, accountId: string): Promise<void> {
    const cookies = await context.cookies();
    const slim = cookies.map((c) => ({ name: c.name, domain: c.domain, value: c.value, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure }));
    this.store.update(accountId, { cookiesJson: JSON.stringify(slim) });
  }

  /** 批量登录：按平台过滤；串行执行避免同平台并发触发风控 */
  startLoginAll(platform?: string): Array<{ accountId: string; jobId: string }> {
    const rows = platform ? this.store.byPlatform(platform) : this.store.list();
    const targets = rows.filter((r) => r.status !== 'disabled' && r.loginMethod !== 'manual');
    void (async () => {
      for (const r of targets) {
        const j = this.startLogin(r.id);
        while (this.jobs.get(j.id)?.status === 'running') await new Promise((res) => setTimeout(res, 1500));
      }
    })();
    return targets.map((r) => ({ accountId: r.id, jobId: 'queued' }));
  }
}

// ---- 平台流程配置（selector 用多候选 | 分隔，实测后持续修正） ----

const homeUrl = (p: string): string =>
  (({
    facebook: 'https://www.facebook.com/',
    x: 'https://x.com/home',
    instagram: 'https://www.instagram.com/',
    reddit: 'https://www.reddit.com/',
    youtube: 'https://www.youtube.com/',
    tiktok: 'https://www.tiktok.com/',
    threads: 'https://www.threads.net/',
    google: 'https://www.google.com/',
  })[p] ?? 'about:blank');

const otpSelectors: Record<string, string> = {
  facebook: '#approvals_code|input[name=approvals_code]',
  x: 'input[data-testid=otp]|input[name=text]',
  instagram: 'input[name=confirmationCode]|input[autocomplete=one-time-code]',
  reddit: 'input[name=otp]|input[autocomplete=one-time-code]',
  tiktok: 'input[name=code]|input[type=tel]',
  google: '#totpPin|input[name=totpPin]|input[type=tel]',
};

interface FlowStep { act: 'fill' | 'click' | 'pressEnter' | 'wait' | 'waitForUrl'; selector?: string; value?: string; desc?: string; ms?: number; pattern?: string; optional?: boolean; /** 找不到目标元素时对最后填写的输入框按 Enter 提交（Google 邮箱/密码框 Enter=官方提交路径，页面形态多变时的兜底） */ enterFallback?: boolean }
interface PlatformFlow { loginUrl: string; semiAuto?: boolean; steps: FlowStep[]; oauthUrl?: string; oauthButton?: string }

const flows: { [k: string]: PlatformFlow } = {
  google: {
    // 2026-11-15 google 一等公民实测重构：无 semiAuto——表单两步各自全自动提交
    // （click「下一步」；找不到时 enterFallback 对已填框按 Enter，Google 官方提交路径）。
    // 登录后的安全提示插页由 classifyOutcome 的 findGoogleSkip 自动跳过；真挑战转人工。
    loginUrl: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.google.com%2F',
    steps: [
      { act: 'fill', selector: '#identifierId|input[name=identifier]|input[autocomplete*=username]', value: '{username}', desc: 'Google 邮箱' },
      { act: 'click', selector: '#identifierNext|div[role=button]:has-text("下一步")|div[role=button]:has-text("Next")|button:has-text("下一步")|button:has-text("Next")', desc: '下一步', enterFallback: true },
      { act: 'wait', ms: 4000 },
      { act: 'fill', selector: 'input[name=password]|input[type=password]:visible', value: '{password}', desc: '密码' },
      { act: 'click', selector: '#passwordNext|div[role=button]:has-text("下一步")|div[role=button]:has-text("Next")|button:has-text("下一步")|button:has-text("Next")', desc: '提交密码', enterFallback: true },
      { act: 'wait', ms: 3000 },
    ],
  },
  facebook: {
    // 2026-11-10 验证：旧入口 login.php 已被 FB 下线（HTTP 404），改用 /login/（200）。
    // ⚠️ 专用 Chrome 当前已登录无法实测未登录表单，#email/#pass selector 待登出态校准
    oauthUrl: 'https://www.facebook.com/login/',
    oauthButton: 'role=button[name*="Google"]',
    // FB 强风控：密码全自动提交被服务端拒（新版缺 CSRF / 降级版同样拒，实测多次）。
    // 改半自动：引擎填表 + 2FA 自动填码，用户只点一次「登录」，引擎守候成功后自动存快照
    loginUrl: 'https://www.facebook.com/login/',
    semiAuto: true,
    steps: [
      { act: 'fill', selector: '#email|input[name=email]', value: '{username}', desc: '邮箱/手机号' },
      { act: 'fill', selector: '#pass|input[name=pass]', value: '{password}', desc: '密码' },
      { act: 'wait', ms: 1000 },
    ],
  },
  x: {
    loginUrl: 'https://x.com/i/flow/login',
    steps: [
      // 2026-11-10 实测（Chrome 157，新 onboarding 页）：两步流，密码框初始 inert，
      // 点继续后才解锁——老「两框同填」假设不成立（inert 框 fill 30s 超时，实测踩坑）。
      // 继续按钮用 :below(input) 定位，避开「使用手机/Google/Apple 继续」入口按钮（都在输入框上方）
      { act: 'fill', selector: 'input[name=username_or_email]|input[autocomplete=username]|input[name=text]', value: '{username}', desc: '用户名' },
      { act: 'click', selector: 'button:has-text("继续"):below(input[name=username_or_email])|button:has-text("Next"):below(input[name=username_or_email])|[data-testid=ocfEnterTextNextButton]', desc: '继续' },
      { act: 'wait', ms: 3000 },
      // 身份确认兜底（X 要求手机/邮箱验证时出现；正常不触发）
      { act: 'fill', selector: 'input[data-testid=ocfEnterTextTextInput]', value: '{username}', desc: '身份验证', optional: true },
      { act: 'click', selector: '[data-testid=ocfEnterTextNextButton]', desc: '身份验证下一步', optional: true },
      { act: 'wait', ms: 1000 },
      { act: 'fill', selector: 'input[name=password]|input[type=password]:visible', value: '{password}', desc: '密码' },
      // 密码步提交按钮同样叫「继续」（2026-11-10 密码步探测：无 LoginForm_Login_Button testid、无「登录」文本）
      { act: 'click', selector: 'button:has-text("继续"):below(input[name=password])|button:has-text("Next"):below(input[name=password])', desc: '提交密码' },
      { act: 'wait', ms: 3000 },
    ],
  },
  instagram: {
    loginUrl: 'https://www.instagram.com/accounts/login/',
    steps: [
      { act: 'fill', selector: 'input[name=username]|input[name=email]', value: '{username}', desc: '用户名' },
      { act: 'fill', selector: 'input[name=password]|input[name=pass]', value: '{password}', desc: '密码' },
      // 新版登录按钮是 div[role=button]（物理点击已实测有效）
      { act: 'click', selector: 'button[type=submit]|div[role=button]:has-text("登录")|div[role=button]:has-text("Log in")', desc: '登录' },
      { act: 'wait', ms: 3000 },
    ],
  },
  reddit: {
    oauthUrl: 'https://www.reddit.com/login/',
    oauthButton: 'button:has-text("Google")|button:has-text("继续使用 Google")',
    loginUrl: 'https://www.reddit.com/login/',
    steps: [
      { act: 'fill', selector: 'input[name=username]', value: '{username}', desc: '用户名' },
      { act: 'click', selector: 'button:has-text("继续")|button:has-text("Continue")', desc: '继续' },
      { act: 'wait', ms: 1500 },
      { act: 'fill', selector: 'input[name=password]', value: '{password}', desc: '密码' },
      { act: 'click', selector: 'button[type=submit]', desc: '登录' },
      { act: 'wait', ms: 3000 },
    ],
  },
  youtube: {
    // Google 链路复杂（多步+风控），password 模式也走 Google 标准表单，2FA 自动。
    // 2026-11-15 与 google flow 同款重构：click 加强 selector + enterFallback 兜底
    // （修 youtube oauth 依赖账号登录报「找不到元素:下一步」）
    loginUrl: 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.youtube.com%2F',
    steps: [
      { act: 'fill', selector: '#identifierId|input[name=identifier]|input[type=email]', value: '{username}', desc: 'Google 邮箱' },
      { act: 'click', selector: '#identifierNext|div[role=button]:has-text("下一步")|div[role=button]:has-text("Next")|button:has-text("下一步")|button:has-text("Next")', desc: '下一步', enterFallback: true },
      { act: 'wait', ms: 4000 },
      { act: 'fill', selector: 'input[name=password]|input[type=password]:visible', value: '{password}', desc: '密码' },
      { act: 'click', selector: '#passwordNext|div[role=button]:has-text("下一步")|div[role=button]:has-text("Next")|button:has-text("下一步")|button:has-text("Next")', desc: '提交密码', enterFallback: true },
      { act: 'wait', ms: 3000 },
    ],
  },
  tiktok: {
    oauthUrl: 'https://www.tiktok.com/login/phone-or-email/email',
    oauthButton: 'div:has-text("Continue with Google")|button:has-text("Google")',
    loginUrl: 'https://www.tiktok.com/login/phone-or-email/email',
    steps: [
      { act: 'fill', selector: 'input[name=username]|input[type=text]', value: '{username}', desc: '用户名/邮箱' },
      { act: 'fill', selector: 'input[type=password]', value: '{password}', desc: '密码' },
      { act: 'click', selector: '[data-e2e=login-button]|button[type=submit]', desc: '登录' },
      { act: 'wait', ms: 3000 },
    ],
  },
  threads: {
    loginUrl: 'https://www.threads.net/login',
    steps: [
      // threads 复用 IG 会话；独立登录走自有表单。
      // 2026-11-10 实测（threads.com/login）：新表单 input 无 name 属性，
      // 旧 selector input[name=username/password]/button[type=submit] 全部失效；
      // autocomplete/type 选择器实测命中（locator 穿透 shadow DOM 验证）
      { act: 'fill', selector: 'input[autocomplete*=username]|input[type=text]', value: '{username}', desc: '用户名' },
      { act: 'fill', selector: 'input[type=password]', value: '{password}', desc: '密码' },
      { act: 'click', selector: 'div[role=button]:has-text("登录")|button[type=submit]', desc: '登录' },
      { act: 'wait', ms: 3000 },
    ],
  },
};

