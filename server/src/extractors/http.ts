import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { ExtractContext } from './types.js';
import { loadSettings } from '../settings.js';
import { getCookiesFile } from './cookies.js';

/**
 * L0 HTTP 直取：统一走 schannel curl.exe + Clash 显式代理。
 * 为什么：本机网络下 node fetch 直连对 youtube/tiktok 等域名被 DNS 污染/掐断；
 * curl(schannel) + 显式代理实测可达 youtube/tiktok/facebook（threads/googlevideo 受限于当前节点，待换节点）。
 * DNS 由 Clash 代解析（无污染），TLS 用 schannel 指纹（中间盒放行）。
 */

const CLASH_PROXY = process.env.COLLECTOR_HTTP_PROXY ?? 'http://127.0.0.1:7890';

/** curl 代理优先级：settings.httpProxy（多节点 Clash 端口不同）> env > 默认 7890 */
function clashProxy(dataDir?: string): string {
  if (dataDir) {
    try {
      const s = loadSettings(dataDir); // 带缓存，开销可忽略
      if (s.httpProxy) return s.httpProxy;
    } catch { /* settings 不可用时回退 env/默认 */ }
  }
  return CLASH_PROXY;
}

function curlGet(url: string, timeoutMs: number, signal?: AbortSignal, cookieFile?: string | null, direct = false, dataDir?: string): Promise<{ code: number; body: string; contentType: string }> {
  return new Promise((resolveP) => {
    const args = ['-s', '-L', '-m', String(Math.ceil(timeoutMs / 1000))];
    if (!direct) args.push('-x', clashProxy(dataDir));
    // Cloudflare/Reddit 对 curl 默认 UA 静默拦截，必须带浏览器 UA
    args.push('-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    if (cookieFile) args.push('-b', cookieFile);
    args.push('-w', '\n%{content_type}', url);
    const p = spawn('curl', args, { windowsHide: true });
    let body = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) p.kill('SIGKILL');
    }, timeoutMs);
    const abort = () => p.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    p.stdout.on('data', (d) => (body += d.toString()));
    p.on('close', (code) => {
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const nl = body.lastIndexOf('\n');
      const contentType = nl >= 0 ? body.slice(nl + 1).trim() : '';
      resolveP({ code: code ?? -1, body: nl >= 0 ? body.slice(0, nl) : body, contentType });
    });
    p.on('error', (err) => {
      done = true;
      clearTimeout(timer);
      resolveP({ code: -1, body: String(err), contentType: '' });
    });
  });
}

/** GET 页面/JSON 并返回文本；非 2xx 抛 ExtractFailure；自动携带专用 Chrome 登录 cookie */
export async function httpGetText(
  url: string,
  ctx: Pick<ExtractContext, 'taskId' | 'signal'>,
  timeoutMs = 20_000,
  dataDir?: string,
  opts?: { direct?: boolean },
): Promise<{ text: string; contentType: string }> {
  const cookieFile = dataDir ? await getCookiesFile(dataDir) : null;
  const { code, body, contentType } = await curlGet(url, timeoutMs, ctx.signal, cookieFile, opts?.direct ?? false, dataDir);
  if (code !== 0) {
    const e = new Error(`curl exit ${code}: ${body.slice(0, 200)}`);
    (e as Error & { code?: string }).code = 'NETWORK_UNREACHABLE';
    throw e;
  }
  if (!/^2/.test(String(code)) && code !== 0) {
    const e = new Error(`HTTP ${code}`);
    (e as Error & { code?: string }).code = `HTTP_${code}`;
    throw e;
  }
  return { text: body, contentType };
}

/** 失败现场快照：HTML/错误存 data/failures/<taskId>/（供 LLM 离线分析与重放） */
export async function saveFailureSnapshot(
  dataDir: string,
  taskId: string,
  payload: { url: string; error: string; html?: string; note?: string },
): Promise<string> {
  const dir = resolve(dataDir, 'failures', taskId);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'snapshot.json');
  await writeFile(file, JSON.stringify({ ...payload, savedAt: Date.now() }, null, 1), 'utf-8');
  if (payload.html) await writeFile(join(dir, 'page.html'), payload.html, 'utf-8');
  return `data/failures/${taskId}`;
}

export const dataRoot = (engineCwd: string): string => resolve(engineCwd, '..', 'data');
