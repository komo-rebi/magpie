import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Chrome 保活 watchdog（M2.5）：采集 agent 的专用调试 Chrome（CDP 9222）是单点依赖，
 * 窗口被关/崩溃/假死都会让 CDP 通道全灭。本组件周期探活，死亡或假死自动拉起。
 *
 * - 死亡判定：GET /json/version 失败（连接拒绝 / 进程不在）
 * - 假死判定：HTTP 探活超时（进程在但 CDP 无响应）→ 只杀占用 CDP 端口的 PID（不误杀日常 Chrome）
 * - 拉起后等就绪再恢复探活节奏；cdp.ts 的 cachedBrowser 断线自会重连，两者配合：
 *   watchdog 管「进程存活」，cdp.ts 管「连接复用」
 */

const CDP_URL = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';
const CDP_PORT = new URL(CDP_URL).port || '9222';
const CHECK_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;
/** 连续失败 N 次才动手（防瞬时抖动误杀） */
const FAIL_THRESHOLD = 2;
const READY_TIMEOUT_MS = 40_000;

function chromeCandidates(dataDir: string): string[] {
  return [
    process.env.COLLECTOR_CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    `${process.env.LOCALAPPDATA ?? ''}/Google/Chrome/Application/chrome.exe`,
    resolve(dataDir, 'chrome-for-testing', 'chrome-win64', 'chrome.exe'), // CfT 自动下载（零依赖部署）
  ].filter((p): p is string => Boolean(p));
}

export function findChrome(dataDir: string): string | null {
  for (const p of chromeCandidates(dataDir)) if (existsSync(p)) return p;
  return null;
}

const status = { lastCheckAt: 0, lastOk: false, consecutiveFails: 0, restarts: 0, lastAction: 'init' as string, pid: 0 as number };

/** 采集专用 Chrome 主进程 pid（探活成功时从 9222 端口反查；供 win32 前台化按 pid 过滤窗口） */
export function collectorPid(): number {
  return status.pid;
}

/**
 * 实时探活（供 GET /browser/status 用，2026-11-16「打开浏览器」按钮配套）：
 * watchdog 自身的探活周期是 30s，前端 10s 轮询拿到的 lastOk 最多少滞后 30s——
 * 用户刚关掉浏览器时灯还绿着，点按钮前分不清「要不要点」。此函数现探一次（短超时，
 * 不触发重启、不改 consecutiveFails 计数），让状态灯 = 当下真实状态。
 */
export async function probeNow(timeoutMs = 2_500): Promise<boolean> {
  const ok = await probe(timeoutMs);
  status.lastCheckAt = Date.now();
  if (ok) {
    status.consecutiveFails = 0;
    const cur = await pidOnPort(CDP_PORT);
    if (cur) status.pid = cur;
  }
  status.lastOk = ok;
  return ok;
}

async function probe(timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return false;
  }
}

/** 找占用 CDP 端口的 PID（只杀调试实例，绝不 taskkill /IM 全杀） */
function pidOnPort(port: string): Promise<number | null> {
  return new Promise((pResolve) => {
    execFile('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 8_000 }, (err, stdout) => {
      if (err) return pResolve(null);
      const line = stdout.split('\n').find((l) => l.includes(`:${port} `) && /LISTENING/i.test(l));
      const pid = line ? Number(line.trim().split(/\s+/).pop()) : NaN;
      pResolve(Number.isFinite(pid) && pid > 0 ? pid : null);
    });
  });
}

function killPid(pid: number): Promise<void> {
  return new Promise((pResolve) => {
    execFile('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true, timeout: 8_000 }, () => pResolve());
  });
}

function launchChrome(chromePath: string, dataDir: string, log: (m: string) => void): void {
  const profileDir = resolve(dataDir, 'chrome-profile');
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--noerrdialogs',
    // 无头采集机场景（RDP 断开/无显示输出/窗口遮挡）：Chromium OcclusionTracker 把页面判
    // hidden 后静默丢弃所有合成输入（119 实证 2026-11-12，与 win32 前台化修复配套）
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    // 采集浏览器不需要密码管理器：关掉「保存密码？」气泡（原生 UI，CDP 无法自动化关闭）
    '--disable-features=PasswordManagerOnboardingPasswordSavingFills,PasswordGenerationEnabled',
  ];
  // 首选项层再封一道：credentials_enable_service=false（Chrome 退出时会重写该文件，
  // 所以要在 Chrome 未运行时写——本函数只在 launch 前调用）
  disablePasswordManagerPrefs(profileDir);
  // 代理设置（GUI 可配，需重启浏览器生效）；浏览器路径已在调用方选定
  const settings = loadChromeSettings(dataDir);
  if (settings.proxy) {
    args.push(`--proxy-server=${settings.proxy}`);
    // reddit 对代理出口的 TLS 间歇性断连（curl exit 35，2026-11-02/03 两次实测），
    // 直连反而稳定 → 常驻绕过；Win/Chrome 语法 <local> 表示本地地址
    args.push('--proxy-bypass-list=*.reddit.com;<local>');
  }
  const child = spawn(chromePath, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  log(`已拉起 Chrome (pid=${child.pid}, profile=${profileDir}${settings.proxy ? `, proxy=${settings.proxy}` : ''})`);
}

/** 写 Preferences 关掉密码保存提示（launch 前调用，Chrome 运行中的修改会被它退出时覆写） */
function disablePasswordManagerPrefs(profileDir: string): void {
  try {
    const prefPath = join(profileDir, 'Default', 'Preferences');
    if (!existsSync(prefPath)) return;
    const prefs = JSON.parse(readFileSync(prefPath, 'utf8')) as Record<string, unknown>;
    prefs.credentials_enable_service = false;
    prefs.credentials_enable_service_signin = false;
    const d = (prefs.profile ?? {}) as Record<string, unknown>;
    d.password_manager_enabled = false;
    prefs.profile = d;
    writeFileSync(prefPath, JSON.stringify(prefs));
  } catch {
    // Preferences 损坏/被锁时忽略——launch 不因此失败
  }
}

/** 轻量读取设置（不引入 server/settings.ts 的循环依赖风险，同样结构） */
function loadChromeSettings(dataDir: string): { proxy: string; chromePath: string } {
  try {
    const raw = JSON.parse(readFileSync(resolve(dataDir, 'settings.json'), 'utf-8')) as { proxy?: string; chromePath?: string };
    return { proxy: raw.proxy ?? '', chromePath: raw.chromePath ?? '' };
  } catch {
    return { proxy: '', chromePath: '' };
  }
}

async function waitReady(log: (m: string) => void): Promise<boolean> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await probe(3_000)) return true;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  log(`拉起后 ${READY_TIMEOUT_MS / 1000}s 仍未就绪`);
  return false;
}

async function ensureAlive(dataDir: string, log: (m: string) => void): Promise<void> {
  const ok = await probe();
  status.lastCheckAt = Date.now();
  status.lastOk = ok;
  if (ok) {
    status.consecutiveFails = 0;
    // 反查/刷新采集 Chrome pid（login-engine 的 win32 前台化按此过滤窗口，防止打到个人 Chrome）
    const cur = await pidOnPort(CDP_PORT);
    if (cur && cur !== status.pid) {
      status.pid = cur;
      log(`采集 Chrome pid=${cur}`);
    }
    return;
  }
  status.consecutiveFails += 1;
  if (status.consecutiveFails < FAIL_THRESHOLD) {
    status.lastAction = `探活失败 ${status.consecutiveFails}/${FAIL_THRESHOLD}，观察`;
    log(status.lastAction);
    return;
  }

  // 确认死亡/假死 → 处置
  const settings = loadChromeSettings(dataDir);
  const chromePath = settings.chromePath && existsSync(settings.chromePath) ? settings.chromePath : findChrome(dataDir);
  if (!chromePath) {
    status.lastAction = '未找到 chrome.exe（在设置里配置浏览器路径或设 COLLECTOR_CHROME_PATH）';
    log(status.lastAction);
    return;
  }
  // 假死：进程在但 CDP 无响应 → 精准杀占用端口的 PID
  const pid = await pidOnPort(CDP_PORT);
  if (pid) {
    status.lastAction = `假死（CDP 无响应），杀占用 ${CDP_PORT} 的 pid=${pid}`;
    log(status.lastAction);
    await killPid(pid);
    await new Promise((r) => setTimeout(r, 3_000));
  }
  launchChrome(chromePath, dataDir, log);
  status.restarts += 1;
  const ready = await waitReady(log);
  status.lastAction = ready ? `已恢复（第 ${status.restarts} 次拉起）` : '拉起后仍未就绪，下轮继续';
  status.consecutiveFails = 0;
  log(status.lastAction);
}

/** 强制重启 Chrome（GUI 手动重启 / 登录管理拉起） */
export function forceRestartChrome(dataDir: string, reason: string): void {
  const log = (m: string) => console.log(`[chrome-watchdog] ${m}`);
  void (async () => {
    const settings = loadChromeSettings(dataDir);
    const chromePath = settings.chromePath && existsSync(settings.chromePath) ? settings.chromePath : findChrome(dataDir);
    if (!chromePath) {
      status.lastAction = '未找到 chrome.exe';
      log(status.lastAction);
      return;
    }
    const pid = await pidOnPort(CDP_PORT);
    if (pid) await killPid(pid);
    await new Promise((r) => setTimeout(r, 2_000));
    launchChrome(chromePath, resolve(dataDir), log);
    status.restarts += 1;
    status.lastAction = `手动重启（${reason}）`;
    void waitReady(log);
  })();
}

export function startChromeWatchdog(opts: { dataDir: string; log?: (m: string) => void; intervalMs?: number }): void {
  const log = opts.log ?? ((m) => console.log(`[chrome-watchdog] ${m}`));
  const dataDir = resolve(opts.dataDir);
  // 启动即探活一次：Chrome 已在 → 不动；不在 → 立即拉起（不等两轮）
  void ensureAlive(dataDir, log).then(() => {
    if (!status.lastOk && status.restarts === 0) {
      const chromePath = findChrome(dataDir);
      if (chromePath) {
        launchChrome(chromePath, dataDir, log);
        status.restarts += 1;
        void waitReady(log);
      }
    }
  });
  const timer = setInterval(() => {
    void ensureAlive(dataDir, log).catch((e) => log(`watchdog 循环异常（继续）: ${String(e).slice(0, 120)}`));
  }, opts.intervalMs ?? CHECK_INTERVAL_MS);
  timer.unref();
}

export function chromeWatchdogStatus() {
  return { ...status, cdpUrl: CDP_URL };
}
