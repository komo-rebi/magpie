/**
 * 现场抓取测试样本清单（fixtures/targets.json）
 * 方法论要求：测试样本必须与生产输入同分布——全部从真实页面现场抓取，禁止手写/记忆补全。
 * 用法：cd server && npx tsx ../scripts/collect-fixtures.mts [platform ...]
 */
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
// playwright-core 装在 server/（pnpm workspace），scripts/ 下 ESM 解析不到——从 server 侧定位后动态 import
const requireFromServer = createRequire(resolvePath(import.meta.dirname ?? '../scripts', '../../server/src/index.js'));
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
type PW = typeof import('playwright-core');
const pwPath = requireFromServer.resolve('playwright-core');
const pwMod = await import(process.platform === 'win32' ? `file://${pwPath.split('\\').join('/')}` : pwPath);
const pw = ((pwMod as { default?: PW }).default ?? pwMod) as PW;
const { chromium } = pw;

const CDP = 'http://127.0.0.1:9222';
const OUT = new URL('../fixtures/targets.json', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
const N = 10;

type Target = { platform: string; action: string; url: string; label?: string };

async function withPage(fn: (page: import('playwright-core').Page) => Promise<Target[]>): Promise<Target[]> {
  const browser = await chromium.connectOverCDP(CDP);
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  try {
    return await fn(page);
  } finally {
    await page.close().catch(() => {});
    await browser.close();
  }
}

const abs = (h: string | null, base: string) => (h ? (h.startsWith('http') ? h : new URL(h, base).href) : null);

const collectors: Record<string, () => Promise<Target[]>> = {
  // ---- facebook：群组 feed 抓帖 / 发现页抓群 / 搜索抓主页 ----
  'facebook/post': () =>
    withPage(async (page) => {
      // 多群组轮询：单群 feed 可见深度有限（2026-11-05 实测 ~2-5 帖），读已抓的群组清单逐个抓合并
      const fs = await import('node:fs');
      let groups: string[] = [];
      try {
        const prev = JSON.parse(fs.readFileSync(OUT, 'utf-8')) as Target[];
        groups = prev.filter((t) => t.platform === 'facebook' && t.action === 'group').map((t) => t.url).slice(0, 3);
      } catch { /* ignore */ }
      if (!groups.includes('https://www.facebook.com/groups/291053670994201/')) groups.unshift('https://www.facebook.com/groups/291053670994201/');
      const out: string[] = [];
      const seen = new Set<string>();
      for (const g of groups) {
        if (out.length >= N) break;
        await page.goto(`${g}feed`, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
        await page.waitForTimeout(6000);
        for (let i = 0; i < 6 && out.length < N; i++) {
          await page.mouse.wheel(0, 3000);
          await page.waitForTimeout(2400);
          const got = await page.evaluate(() => {
            const res: string[] = [];
            const seen2 = new Set<string>();
            for (const a of document.querySelectorAll('a[href]')) {
              const h = a.getAttribute('href') || '';
              const u = h.startsWith('http') ? h : `https://www.facebook.com${h}`;
              const m = /\/groups\/(\d+)\/(?:posts|permalink)\/(pfbid[\w-]+|\d+)/.exec(u.split('?')[0] ?? '');
              if (!m) continue;
              const key = `${m[1]}/${m[2]}`;
              if (seen2.has(key)) continue;
              seen2.add(key);
              res.push(`https://www.facebook.com/groups/${m[1]}/posts/${m[2]}/`);
            }
            return res;
          });
          const fresh = got.filter((u) => !seen.has(u));
          for (const u of fresh) seen.add(u);
          out.push(...fresh.slice(0, N - out.length));
        }
      }
      return out.slice(0, N).map((u) => ({ platform: 'facebook', action: 'post', url: u }));
    }),
  'facebook/account': () =>
    withPage(async (page) => {
      await page.goto('https://www.facebook.com/search/pages/?q=official', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(7000);
      for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 2600); await page.waitForTimeout(2500); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        const bad = /\/(search|friends|watch|marketplace|gaming|feed|reel|photo|stories|settings|login|help|policies|groups|events|ads|business|plugins|sharer|dialog|hashtag|explore|policies_center|privacy|terms|reg)(\/|$|\?)/i;
        for (const a of document.querySelectorAll('a[href]')) {
          const h = a.getAttribute('href') || '';
          const u = h.startsWith('http') ? h.split('?')[0] : `https://www.facebook.com${h.split('?')[0]}`;
          let m = /facebook\.com\/people\/[^/]+\/(\d{6,})/.exec(u);
          if (m) { if (!seen.has(m[1])) { seen.add(m[1]); out.push(u); } }
          else if ((m = /facebook\.com\/([A-Za-z0-9.\-]{4,60})\/?$/.exec(u)) && !bad.test(u) && !/^(www|web|mbasic|m)\./.test(m[1])) {
            if (!seen.has(m[1])) { seen.add(m[1]); out.push(`https://www.facebook.com/${m[1]}/`); }
          }
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'facebook', action: 'account', url: u }));
      }, N);
    }),
  'facebook/group': () =>
    withPage(async (page) => {
      await page.goto('https://www.facebook.com/groups/discover/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 2600); await page.waitForTimeout(2500); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href]')) {
          const h = a.getAttribute('href') || '';
          const u = h.startsWith('http') ? h : `https://www.facebook.com${h}`;
          const m = /facebook\.com\/groups\/([^/?&#]+)\/?/.exec(u.split('?')[0] ?? '');
          if (!m || ['discover', 'feed', 'joins', 'explore'].includes(m[1]) || seen.has(m[1])) continue;
          seen.add(m[1]);
          out.push(`https://www.facebook.com/groups/${m[1]}/`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'facebook', action: 'group', url: u }));
      }, N);
    }),

  // ---- x：时间线抓帖 / 搜索抓账号（群组不做）----
  'x/post': () =>
    withPage(async (page) => {
      await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 2500); await page.waitForTimeout(2500); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/status/"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          if (!/\/status\/\d+$/.test(h) || seen.has(h)) continue;
          seen.add(h);
          out.push(`https://x.com${h}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'x', action: 'post', url: u }));
      }, N);
    }),
  'x/account': () =>
    withPage(async (page) => {
      await page.goto('https://x.com/search?q=filter%3Averified&f=user', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          const m = /^\/([A-Za-z0-9_]{4,15})$/.exec(h);
          if (!m || seen.has(m[1])) continue;
          seen.add(m[1]);
          out.push(`https://x.com/${m[1]}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'x', action: 'account', url: u }));
      }, N);
    }),

  // ---- reddit：r/all 抓帖 / 首页抓 subreddit / 用户搜索 ----
  'reddit/post': () =>
    withPage(async (page) => {
      await page.goto('https://www.reddit.com/r/all/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/comments/"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          if (!/\/comments\/[a-z0-9]+\//.test(h) || seen.has(h)) continue;
          seen.add(h);
          // href 可能已是绝对 URL（reddit 新版 DOM）——统一取 pathname 防双域名（2026-11-05 踩坑）
          out.push('https://www.reddit.com' + (h.startsWith('http') ? new URL(h).pathname : h));
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'reddit', action: 'post', url: u }));
      }, N);
    }),
  'reddit/account': () =>
    withPage(async (page) => {
      // .json API 对本机出口 403 风控（2026-11-05 实测）——从 r/all HTML 页提取帖作者链接
      await page.goto('https://www.reddit.com/r/all/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      for (let i = 0; i < 2; i++) { await page.mouse.wheel(0, 2600); await page.waitForTimeout(2500); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/user/"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          const m = /\/user\/([A-Za-z0-9_-]{3,20})\/?$/.exec(h);
          if (!m || m[1] === '[deleted]' || seen.has(m[1])) continue;
          seen.add(m[1]);
          out.push(`https://www.reddit.com/user/${m[1]}/`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'reddit', action: 'account', url: u }));
      }, N);
    }),
  'reddit/group': () =>
    withPage(async (page) => {
      // 同上：从 r/all 页提取帖所属 subreddit 链接
      await page.goto('https://www.reddit.com/r/all/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      for (let i = 0; i < 2; i++) { await page.mouse.wheel(0, 2600); await page.waitForTimeout(2500); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/r/"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          const m = /\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,20})\/?$/.exec(h);
          if (!m || ['all', 'popular', 'random', 'users'].includes(m[1]) || seen.has(m[1])) continue;
          seen.add(m[1]);
          out.push(`https://www.reddit.com/r/${m[1]}/`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'reddit', action: 'group', url: u }));
      }, N);
    }),
  // ---- youtube：首页抓 watch 帖 / 搜索抓频道 ----
  'youtube/post': () =>
    withPage(async (page) => {
      await page.goto('https://www.youtube.com/results?search_query=music&sp=EgIQAQ%253D%253D', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 2600); await page.waitForTimeout(2400); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/watch?v="]')) {
          const v = /[?&]v=([\w-]{6,15})/.exec(a.getAttribute('href') || '')?.[1];
          if (!v || seen.has(v)) continue;
          seen.add(v);
          out.push(`https://www.youtube.com/watch?v=${v}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'youtube', action: 'post', url: u }));
      }, N);
    }),
  'youtube/account': () =>
    withPage(async (page) => {
      await page.goto('https://www.youtube.com/results?search_query=news', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/@"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          if (!/^\/@[\w.-]{3,40}$/.test(h) || seen.has(h)) continue;
          seen.add(h);
          out.push(`https://www.youtube.com${h}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'youtube', action: 'account', url: u }));
      }, N);
    }),

  // ---- tiktok：foryou 抓视频 / 搜索抓账号 ----
  'tiktok/post': () =>
    withPage(async (page) => {
      await page.goto('https://www.tiktok.com/search?q=travel', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 2400); await page.waitForTimeout(2400); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          if (!/\/(video|photo)\/\d+/.test(h) || seen.has(h)) continue;
          seen.add(h);
          out.push(h.startsWith('http') ? h : `https://www.tiktok.com${h}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'tiktok', action: 'post', url: u }));
      }, N);
    }),
  'tiktok/account': () =>
    withPage(async (page) => {
      await page.goto('https://www.tiktok.com/search?q=travel', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(7000);
      return await page.evaluate((n) => {
        // 搜索结果是视频卡片，作者段在 /video/ 链接首段（2026-11-05 实测无独立 @ 链接）
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/@"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          const m = /^\/(@[\w.]{2,24})\//.exec(h);
          if (!m || seen.has(m[1])) continue;
          seen.add(m[1]);
          out.push(`https://www.tiktok.com/${m[1]}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'tiktok', action: 'account', url: u }));
      }, N);
    }),

  // ---- instagram：explore 抓帖 / 搜索抓账号 ----
  'instagram/post': () =>
    withPage(async (page) => {
      await page.goto('https://www.instagram.com/explore/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(7000);
      for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 2400); await page.waitForTimeout(2400); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          if (!/\/(p|reel)\/[\w-]{8,20}/.test(h) || seen.has(h)) continue;
          seen.add(h);
          out.push(`https://www.instagram.com${h}/`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'instagram', action: 'post', url: u }));
      }, N);
    }),
  'instagram/account': () =>
    withPage(async (page) => {
      await page.goto('https://www.instagram.com/explore/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          const m = /^\/([a-z0-9._]{3,30})\/?$/.test(h) ? h : null;
          if (!m || seen.has(h) || /\.(jpg|png)|\/p\/|\/reel\/|\/explore/.test(h)) continue;
          seen.add(h);
          out.push(`https://www.instagram.com${h}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'instagram', action: 'account', url: u }));
      }, N);
    }),

  // ---- threads：首页抓帖 / 抓账号 ----
  'threads/post': () =>
    withPage(async (page) => {
      await page.goto('https://www.threads.net/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(7000);
      for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 2400); await page.waitForTimeout(2400); }
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href*="/post/"]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          if (!/\/@[\w.]+\/post\/[\w-]{8,30}/.test(h) || seen.has(h)) continue;
          seen.add(h);
          out.push(h.startsWith('http') ? h : `https://www.threads.net${h}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'threads', action: 'post', url: u }));
      }, N);
    }),
  'threads/account': () =>
    withPage(async (page) => {
      await page.goto('https://www.threads.net/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(6000);
      return await page.evaluate((n) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const a of document.querySelectorAll('a[href]')) {
          const h = (a.getAttribute('href') || '').split('?')[0];
          const m = /^\/(@[\w.]{2,30})$/.exec(h);
          if (!m || seen.has(m[1])) continue;
          seen.add(m[1]);
          out.push(`https://www.threads.net/${m[1]}`);
          if (out.length >= n) break;
        }
        return out.map((u) => ({ platform: 'threads', action: 'account', url: u }));
      }, N);
    }),
};

async function main() {
  const only = process.argv.slice(2);
  const keys = Object.keys(collectors).filter((k) => (only.length ? only.some((o) => k.startsWith(o)) : true));
  let all: Target[] = [];
  const fs = await import('node:fs');
  if (fs.existsSync(OUT)) all = JSON.parse(fs.readFileSync(OUT, 'utf-8'));
  const byKey = new Map<string, Target[]>();
  for (const t of all) {
    const k = `${t.platform}/${t.action}`;
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(t);
  }
  for (const k of keys) {
    process.stdout.write(`抓取 ${k} …`);
    try {
      const got = await collectors[k]();
      byKey.set(k, got.slice(0, N));
      console.log(` ${got.length} 条`);
    } catch (e) {
      console.log(` 失败: ${String(e instanceof Error ? e.message : e).slice(0, 120)}（保留已有 ${(byKey.get(k) ?? []).length} 条）`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  const merged: Target[] = [];
  for (const [k, list] of byKey) for (const t of list) merged.push(t);
  fs.mkdirSync(new URL('../fixtures/', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(merged, null, 1));
  const summary = [...byKey.entries()].map(([k, l]) => `${k}:${l.length}`).join(' | ');
  console.log(`已写 ${OUT}`);
  console.log(summary);
}
void main();
