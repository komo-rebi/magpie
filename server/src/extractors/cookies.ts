import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { exportNetscapeCookies } from '@magpie-collector/engine-pi';

/**
 * 专用 Chrome cookie 导出（带 60s 缓存）：
 * L0 HTTP 直取携带登录态 = 过 Cloudflare/平台风控的关键（X/Reddit 实证）。
 * Chrome app-bound 加密使第三方读 cookie 库失效，Playwright 从运行中的 Chrome 导出是无损路径。
 */

const CDP = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';
const CACHE_MS = 60_000;
let cache: { file: string; at: number } | null = null;

export async function getCookiesFile(dataDir: string): Promise<string | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.file;
  try {
    const browser = await chromium.connectOverCDP(CDP, { timeout: 8_000, noDefaults: true });
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close();
      return null;
    }
    const dir = resolve(dataDir, 'cookies');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'netscape.txt');
    const n = await exportNetscapeCookies(context, file);
    await browser.close();
    if (n === 0) return null;
    cache = { file, at: Date.now() };
    return file;
  } catch {
    return null;
  }
}

export async function readCookieFile(file: string): Promise<string> {
  return readFile(file, 'utf-8');
}

export const cookiePaths = { join, writeFile, resolve };
