/**
 * 离线重放器（Phase 2，docs/roadmap-2026-11.md）：在存的失败快照 page.html 上重跑提取 JS。
 *
 * 关键技巧：Playwright route 拦截（route.fulfill 返回本地 HTML）+ goto 原URL ——
 * 浏览器地址栏是真实 URL（location.href/document.title 正确），内容全部本地，不打真实站点。
 *
 * 用法：
 *   npx tsx test/replay.ts <快照目录|data/failures/xxx> [提取JS文件]   # 提取JS缺省=当前 facebook.ts 的 POST_INFO
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { chromium } from 'playwright-core';

const CDP = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';

/** 从 facebook.ts 源码截取 POST_INFO 模板串（与提取器运行时同一份） */
export function loadPostInfoJs(): string {
  const src = readFileSync(resolve(import.meta.dirname ?? '.', '..', 'src', 'extractors', 'facebook.ts'), 'utf-8');
  const start = src.indexOf('const POST_INFO = `');
  if (start < 0) throw new Error('facebook.ts 中未找到 POST_INFO');
  const bodyStart = start + 'const POST_INFO = `'.length;
  // 结束行形如 })()`;（CRLF），按行扫描定位
  const rest = src.slice(bodyStart);
  const lines = rest.split('\n');
  const endLine = lines.findIndex((l) => l.trim() === '})()`;');
  if (endLine < 0) throw new Error('POST_INFO 结束点未找到');
  const body = lines.slice(0, endLine).join('\n') + '\n})()';
  // POST_INFO 源码里 ${} 转义为 \${}（在 ts 模板串中），重放时还原为真插值
  return body.replaceAll('\\${', '${');
}

export interface ReplayOutcome {
  /** evaluate 是否成功执行 */
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  durationMs: number;
}

/** 在快照 HTML 上重放提取 JS */
export async function replayOnSnapshot(
  htmlPath: string,
  originalUrl: string,
  extractJs: string,
): Promise<ReplayOutcome> {
  const t0 = Date.now();
  const html = readFileSync(htmlPath, 'utf-8');
  const browser = await chromium.connectOverCDP(CDP, { timeout: 10_000, noDefaults: true });
  const context = browser.contexts()[0];
  const page = await context.newPage();
  try {
    // 本地应答：主文档回快照 HTML，其余子资源全部空应答（避免几百个请求 × 2.76MB 解析爆炸）
    await page.route('**/*', (route) => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ body: html, contentType: 'text/html; charset=utf-8' });
      }
      return route.fulfill({ status: 204, body: '' });
    });
    await page.goto(originalUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    // 提取 JS 已是 IIFE（如 LLM patch 产物）→ 直接求值；否则（函数体形态）包一层
    const isIife = /^\(\(\s*\)?\s*=>\s*\{/.test(extractJs.trim()) || /^\(function/.test(extractJs.trim());
    const wrapped = isIife ? extractJs : `(() => {\n${extractJs}\n})()`;
    const result = (await page.evaluate(wrapped, undefined, { timeout: 15_000 })) as Record<string, unknown>;
    return { ok: true, result, durationMs: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err).slice(0, 300), durationMs: Date.now() - t0 };
  } finally {
    await page.unroute('**/*').catch(() => {});
    await page.close().catch(() => {});
    // 连接复用，不断开浏览器
  }
}

// CLI 入口
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename ?? '')) {
  const [dir, jsFile] = process.argv.slice(2);
  if (!dir) {
    console.error('用法: npx tsx test/replay.ts <快照目录> [提取JS文件]');
    process.exit(1);
  }
  const snap = resolve(dir);
  const meta = JSON.parse(readFileSync(resolve(snap, 'snapshot.json'), 'utf-8')) as { url: string };
  const js = jsFile ? readFileSync(jsFile, 'utf-8') : loadPostInfoJs();
  const htmlPath = resolve(snap, 'page.html');
  if (!existsSync(htmlPath)) {
    console.error('快照无 page.html:', snap);
    process.exit(1);
  }
  const out = await replayOnSnapshot(htmlPath, meta.url, js);
  if (out.ok) {
    const d = out.result ?? {};
    console.log(`重放 ✓ ${out.durationMs}ms`);
    for (const k of ['authorName', 'authorHref', 'postTitle', 'msg', 'docTitle', 'pid']) {
      const v = d[k];
      console.log(`  ${k}: ${v === null || v === undefined || v === '' ? '(空)' : String(v).slice(0, 60)}`);
    }
  } else {
    console.log(`重放 ✗ ${out.durationMs}ms`, out.error);
  }
}
