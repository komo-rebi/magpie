/**
 * Chrome for Testing 自动下载（零依赖部署）：新机器没装 Chrome 时，
 * 自动从 Google CfT 官方源下载便携版到 data/chrome-for-testing/，采集与日常 Chrome 完全隔离。
 *
 * 版本策略：CfT Stable（last-known-good API，当前 157+）；CDP 协议 Chrome≥96 即兼容，
 * 但 FB/Google 登录页拒绝过老版本 → 实践最低 120+，用 Stable 一劳永逸。
 *
 * 下载：fetch 流式写盘（~160MB）+ 进度落盘 chrome-setup.json（GUI 轮询）；
 * 解压：tar -xf（Win10+ 自带 bsdtar 支持 zip，零 npm 依赖）。
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const CFT_JSON = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
export const cftDir = (dataDir: string): string => resolve(dataDir, 'chrome-for-testing');
export const cftChromeExe = (dataDir: string): string => join(cftDir(dataDir), 'chrome-win64', 'chrome.exe');

export interface ChromeSetupStatus {
  status: 'idle' | 'checking' | 'downloading' | 'extracting' | 'done' | 'error';
  version?: string;
  pct?: number;
  error?: string;
  at: number;
}

function statusPath(dataDir: string): string {
  return resolve(dataDir, 'chrome-setup.json');
}

export function readSetupStatus(dataDir: string): ChromeSetupStatus {
  try {
    return JSON.parse(readFileSync(statusPath(dataDir), 'utf-8')) as ChromeSetupStatus;
  } catch {
    return { status: 'idle', at: 0 };
  }
}

function saveStatus(dataDir: string, s: ChromeSetupStatus): void {
  try {
    writeFileSync(statusPath(dataDir), JSON.stringify(s));
  } catch { /* 磁盘异常不阻断 */ }
}

/** 已下载且解压完成 → 可直接用 */
export function cftReady(dataDir: string): boolean {
  return existsSync(cftChromeExe(dataDir));
}

let running = false;

/**
 * 确保 Chrome 可用：已有正式版/CfT → 返回路径；都没有 → 后台下载 CfT（单例防重复）。
 * 返回 null = 正在下载（GUI 轮询 /chrome/status）。
 */
export async function ensureChrome(dataDir: string, hasSystemChrome: boolean): Promise<string | null> {
  if (hasSystemChrome) return 'system';
  if (cftReady(dataDir)) return 'cft';
  if (running) return null;
  running = true;
  void download(dataDir).finally(() => {
    running = false;
  });
  return null;
}

/** 下载 + 解压 CfT Stable win64（不重复触发由 ensureChrome 单例保证） */
export async function download(dataDir: string, log?: (m: string) => void): Promise<{ ok: boolean; error?: string }> {
  const say = (m: string) => log?.(`[chrome-setup] ${m}`);
  try {
    saveStatus(dataDir, { status: 'checking', at: Date.now() });
    say('查询 CfT Stable 版本…');
    const manifest = (await (await fetch(CFT_JSON, { signal: AbortSignal.timeout(20_000) })).json()) as {
      channels: { Stable: { version: string; downloads: { chrome: Array<{ platform: string; url: string }> } } };
    };
    const stable = manifest.channels.Stable;
    const url = stable.downloads.chrome.find((d) => d.platform === 'win64')?.url;
    if (!url) throw new Error('manifest 无 win64 下载项');
    saveStatus(dataDir, { status: 'downloading', version: stable.version, pct: 0, at: Date.now() });
    say(`下载 Chrome ${stable.version}（~160MB）…`);

    const zipPath = resolve(cftDir(dataDir), 'chrome-win64.zip');
    const res = await fetch(url, { signal: AbortSignal.timeout(600_000) });
    if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    let got = 0;
    let lastPct = -1;
    const ws = createWriteStream(zipPath);
    const stream = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    stream.on('data', (chunk: Buffer) => {
      got += chunk.length;
      const pct = total ? Math.round((got / total) * 100) : 0;
      if (pct !== lastPct) {
        lastPct = pct;
        saveStatus(dataDir, { status: 'downloading', version: stable.version, pct, at: Date.now() });
      }
    });
    await pipeline(stream, ws);
    say(`下载完成（${Math.round(got / 1024 / 1024)}MB），解压…`);
    saveStatus(dataDir, { status: 'extracting', version: stable.version, pct: 100, at: Date.now() });

    // tar -xf 解 zip（Win10 1803+ 自带 bsdtar）；-o 覆盖；在目标目录内解压
    await new Promise<void>((res2, rej2) => {
      const p = spawn('tar', ['-xf', zipPath, '-C', cftDir(dataDir)], { stdio: 'ignore', windowsHide: true });
      p.on('exit', (code) => (code === 0 ? res2() : rej2(new Error(`tar 解压失败 exit ${code}`))));
      p.on('error', rej2);
    });
    if (!cftReady(dataDir)) throw new Error('解压后未找到 chrome.exe');
    try {
      unlinkSync(zipPath); // 清理 zip 省磁盘
    } catch { /* 忽略 */ }
    saveStatus(dataDir, { status: 'done', version: stable.version, pct: 100, at: Date.now() });
    say(`Chrome for Testing ${stable.version} 就绪：${cftChromeExe(dataDir)}`);
    return { ok: true };
  } catch (e) {
    const msg = String((e as Error).message).slice(0, 200);
    saveStatus(dataDir, { status: 'error', error: msg, at: Date.now() });
    say(`失败: ${msg}`);
    return { ok: false, error: msg };
  }
}
