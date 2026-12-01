import { spawn } from 'node:child_process';

/**
 * 平台连通性预检（任务派发前置）：
 * HEAD 目标域计时 + 出口 IP（走与采集相同的网络路径 = schannel curl + Clash 显式代理）。
 * 结果缓存 60s（同平台连续任务不重复探测）。
 */

const CLASH_PROXY = process.env.COLLECTOR_HTTP_PROXY ?? 'http://127.0.0.1:7890';
const TTFB_THRESHOLD_MS = 5_000;

export interface NetProbe {
  ok: boolean;
  host: string;
  httpCode: string;
  ttfbMs: number | null;
  exitIp: string | null;
  via: string;
  error?: string;
}

const cache = new Map<string, { at: number; result: NetProbe }>();
const CACHE_TTL = 60_000;

function curl(args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolveP) => {
    const p = spawn('curl', args, { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => (out += d.toString()));
    p.on('close', (code) => { clearTimeout(timer); resolveP({ code: code ?? -1, out }); });
    p.on('error', (err) => { clearTimeout(timer); resolveP({ code: -1, out: String(err) }); });
  });
}

let exitIpCache: { at: number; ip: string } | null = null;

async function getExitIp(): Promise<string | null> {
  if (exitIpCache && Date.now() - exitIpCache.at < 300_000) return exitIpCache.ip;
  const { out } = await curl(['-s', '-m', '10', '-x', CLASH_PROXY, 'https://ipinfo.io/json'], 12_000);
  try {
    const ip = (JSON.parse(out) as { ip?: string }).ip ?? null;
    if (ip) exitIpCache = { at: Date.now(), ip };
    return ip;
  } catch {
    return null;
  }
}

export async function probePlatform(platformHost: string): Promise<NetProbe> {
  const cached = cache.get(platformHost);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.result;

  const t0 = Date.now();
  let { code, out } = await curl(
    ['-s', '-o', 'NUL', '-I', '-m', '12', '-x', CLASH_PROXY, '-w', '%{http_code} %{time_starttransfer}', `https://${platformHost}/`],
    15_000,
  );
  // TLS 断连（exit 35）/连接失败是 Clash 出口间歇行为，重试一次再定论（2026-11-03 reddit 误判教训）
  if (code !== 0) {
    await new Promise((r) => setTimeout(r, 2000));
    ({ code, out } = await curl(
      ['-s', '-o', 'NUL', '-I', '-m', '12', '-x', CLASH_PROXY, '-w', '%{http_code} %{time_starttransfer}', `https://${platformHost}/`],
      15_000,
    ));
  }
  const parts = out.trim().split(/\s+/);
  const httpCode = parts[0] ?? '000';
  const ttfbMs = parts[1] ? Math.round(Number(parts[1]) * 1000) : null;
  const exitIp = await getExitIp();
  const via = `Clash 显式代理 ${CLASH_PROXY.replace('http://', '')}（出口 ${exitIp ?? '未知'}）`;

  const ok = code === 0 && /^2|^3/.test(httpCode) && ttfbMs != null && ttfbMs <= TTFB_THRESHOLD_MS;
  let error: string | undefined;
  if (!ok) {
    if (code !== 0) error = `连接失败（curl exit ${code}）`;
    else if (!/^2|^3/.test(httpCode)) error = `HTTP ${httpCode}`;
    else error = `TTFB ${ttfbMs}ms 超过阈值 ${TTFB_THRESHOLD_MS}ms`;
  }
  const result: NetProbe = {
    ok,
    host: platformHost,
    httpCode,
    ttfbMs,
    exitIp,
    via,
    error,
  };
  cache.set(platformHost, { at: Date.now(), result });
  return result;
}

export function platformHostOf(platform: string): string {
  const map: Record<string, string> = {
    facebook: 'www.facebook.com',
    x: 'x.com',
    instagram: 'www.instagram.com',
    threads: 'www.threads.com',
    youtube: 'www.youtube.com',
    tiktok: 'www.tiktok.com',
    reddit: 'www.reddit.com',
  };
  return map[platform] ?? map.facebook ?? 'www.facebook.com';
}

/** 不达标的用户可读报告（任务失败详情） */
export function probeReport(p: NetProbe): string {
  return [
    `网络异常：${p.host} 连通性不达标`,
    `本次网络：${p.via}`,
    `出口 IP：${p.exitIp ?? '未知'}`,
    `HTTP：${p.httpCode} ｜ 响应时间：${p.ttfbMs != null ? p.ttfbMs + 'ms' : '无响应'}`,
    `原因：${p.error ?? '未知'}`,
  ].join('\n');
}
