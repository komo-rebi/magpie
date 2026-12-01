import { ExtractFailure, type DeterministicExtractor, type ExtractResult } from './types.js';
import { join, resolve } from 'node:path';
import { renderAndEval } from './cdp.js';
import { normalizeCount } from './normalize.js';

const X_ACCOUNT_JS = `(() => {
  const q = (tid) => document.querySelector('[data-testid="' + tid + '"]');
  const name = q('UserName')?.innerText?.split('\\n')[0]?.trim() ?? null;
  const bio = q('UserDescription')?.innerText?.trim() ?? null;
  // 锚定视觉文本（SPA 壳问题同 FB）：profile 头部的 "X Followers · Y Following · Z posts"
  const header = [...document.querySelectorAll('a[href$="/verified_followers"], a[href$="/followers"], a[href$="/following"], span')]
    .map((e) => e.innerText ?? '')
    .filter((t) => /followers/i.test(t) || /following/i.test(t) || /posts/i.test(t))
    .slice(0, 6).join(' | ');
  const avatar = q('UserAvatar')?.querySelector('img')?.src
    ?? document.querySelector('[data-testid^="UserAvatar"] img')?.src
    ?? document.querySelector('meta[property="og:image"]')?.content ?? null; // X 改版后 testid 带 Container 后缀（2026-11-11 NASA 实测缺头像），og:image 兑底
  const banner = document.querySelector('img[src*="profile_banners"]')?.src ?? null;
  const verified = q('UserName')?.parentElement?.querySelector('svg')?.getAttribute('aria-label') ?? null;
  // platformUserId：页面 react 数据里的 rest_id（hb 幂等键必填；取不到 null 尽力）
  let userId = null;
  try {
    const tag = document.querySelector('link[rel="canonical"]')?.href || location.href;
    const m2 = /x\\.com\\/([A-Za-z0-9_]+)/.exec(tag);
    if (m2) {
      const st = document.querySelector('script[data-testid="user-state"]')?.textContent || '';
      const jm = new RegExp('"rest_id":"(\\d{5,25})"').exec(document.querySelector('script#__NEXT_DATA__')?.textContent || st || '');
      userId = jm ? jm[1] : null;
    }
  } catch {}
  return { name, bio, header: header.slice(0, 400), avatar, banner, verified, userId, url: location.href };
})()`;

const X_POST_JS = `(async () => {
  const article = document.querySelector('article[data-testid="tweet"]') ?? document;
  const text = article.querySelector('[data-testid="tweetText"]')?.innerText?.trim() ?? null;
  const userLink = article.querySelector('div[data-testid="User-Name"] a')?.getAttribute('href') ?? null;
  const userNameBlock = (article.querySelector('div[data-testid="User-Name"]')?.innerText ?? '').split('\\n');
  const stat = (tid) => article.querySelector('[data-testid="' + tid + '"]')?.parentElement?.innerText?.trim() ?? null;
  const time = article.querySelector('time')?.getAttribute('datetime') ?? null;
  const imgs = [];
  try {
    // X 图片懒加载不稳定（2026-11-11：同帖 16:38 提到图 17:12 提不到），轮询等图最多 ~4s
    for (let i = 0; i < 6; i++) {
      const found = [...document.querySelectorAll('img[src*="pbs.twimg.com/media"]')].map((i) => i.src.split('?')[0] + '?format=jpg&name=large'); // 无 format 参数必 404
      if (found.length) { imgs.push(...found); break; }
      await new Promise((r) => setTimeout(r, 700));
    }
  } catch {}
  return { text, userNameBlock, userLink, reply: stat('reply'), retweet: stat('retweet'), like: stat('like'), views: stat('views'), time, imgs: [...new Set(imgs)], url: location.href };
})()`;

export const xAccount: DeterministicExtractor = {
  platform: 'x',
  action: 'account',
  kind: 'cdp',
  async extract(ctx): Promise<ExtractResult> {
    // rest_id：页面 HTML 被抽引号混淆（"screen_name"→" creen_name"），正则抓不到；
    // 从页面自己发的 GraphQL UserByScreenName 响应里拿（2026-11-06 实测）
    let restId: string | null = null;
    const parseRest = (j: unknown) => {
      const d = (j as { data?: { user?: { result?: { rest_id?: string } } } })?.data?.user?.result;
      if (d?.rest_id && /^\d{5,25}$/.test(d.rest_id)) restId = d.rest_id;
    };
    const { result: r } = await renderAndEval(ctx.targetUrl, X_ACCOUNT_JS, {
      captureResponses: { match: /UserByScreenName/i, collect: parseRest },
      waitMs: 0,
      waitSelector: '[data-testid="UserName"], [data-testid="UserProfileHeader_Items"]',
      signal: ctx.signal,
    });
    const d = r as Record<string, unknown>;
    const name = d.name as string | null;
    if (!name || /log in|登录/i.test(name)) throw new ExtractFailure('LOGIN_REQUIRED', 'X 登录态失效');
    const header = String(d.header ?? '');
    const followers = normalizeCount(/([\d.,]+\s*[KMB]?)\s*(?:verified_)?followers/i.exec(header)?.[1] ?? null);
    const following = normalizeCount(/([\d.,]+\s*[KMB]?)\s*following/i.exec(header)?.[1] ?? null);
    const posts = normalizeCount(/([\d.,]+\s*[KMB]?)\s*posts/i.exec(header)?.[1] ?? null);
    const handle = /x\.com\/([\w]+)/.exec(String(d.url ?? ''))?.[1] ?? ctx.targetUrl.split('x.com/')[1]?.split(/[?/]/)[0] ?? null;
    return {
      ok: true,
      source: 'cdp-dom',
      data: {
        url: handle ? `https://x.com/${handle}` : ctx.targetUrl,
        name,
        platformUserId: restId ?? ((d.userId as string | null) || null),
        username: handle,
        avatarUrl: d.avatar ?? null,
        coverUrl: d.banner ?? null,
        bio: d.bio ?? null,
        followerCount: followers,
        followingCount: following,
        postCount: posts,
        verified: Boolean(d.verified),
        collectedAt: Date.now(),
        extra: { verifiedType: d.verified ?? null },
      },
    };
  },
};

export const xPost: DeterministicExtractor = {
  platform: 'x',
  action: 'post',
  kind: 'cdp',
  async extract(ctx): Promise<ExtractResult> {
    const { result: r, pageUrl } = await renderAndEval(ctx.targetUrl, X_POST_JS, {
      waitMs: 0,
      waitSelector: 'article[data-testid="tweet"]',
      screenshotPath: join(resolve(ctx.workDir), 'post.png'),
      signal: ctx.signal,
    });
    const d = r as Record<string, unknown>;
    const text = d.text as string | null;
    if (!text) throw new ExtractFailure('SCRIPT_FAILED', '推文主体未找到（删除/受限/加载失败）');
    const block = (d.userNameBlock as string[] | undefined) ?? [];
    const handle = (d.userLink as string | undefined)?.split('/')[1] ?? null;
    const postId = /status\/(\d+)/.exec(pageUrl)?.[1] ?? /status\/(\d+)/.exec(ctx.targetUrl)?.[1] ?? null;
    return {
      ok: true,
      source: 'cdp-dom',
      data: {
        platformPostId: postId,
        url: handle && postId ? `https://x.com/${handle}/status/${postId}` : pageUrl,
        text,
        author: {
          name: block[0] ?? null,
          username: handle,
          url: handle ? `https://x.com/${handle}` : null,
        },
        metrics: {
          likeCount: normalizeCount(d.like as string | null),
          commentCount: normalizeCount(d.reply as string | null),
          shareCount: null,
          repostCount: normalizeCount(d.retweet as string | null),
          viewCount: normalizeCount(d.views as string | null),
        },
        publishedAt: d.time ? new Date(String(d.time)).getTime() || null : null,
        collectedAt: Date.now(),
        media: { images: (d.imgs as string[] | undefined)?.length ? (d.imgs as string[]) : null, videos: null, links: null },
        extra: { postType: (d.imgs as string[] | undefined)?.length ? 'photo' : /\/video\//.test(String(d.url ?? ctx.targetUrl)) ? 'video' : 'text', needsVideoDownload: true, note: 'X 视频为 MSE 流，视频文件经引擎下载通道（cookie 注入）' },
      },
    };
  },
};
