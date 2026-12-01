import { ExtractFailure, type DeterministicExtractor, type ExtractResult } from './types.js';
import { httpGetText } from './http.js';
import { renderAndEval } from './cdp.js';

/** Threads / Instagram L0：og meta 通道（og:title/description/image 承载核心数据） */

function ogMeta(html: string): Record<string, string> {
  const og: Record<string, string> = {};
  for (const m of html.matchAll(/<meta[^>]+(?:property|name)="(og:[\w:]+|description)"[^>]+content="([^"]*)"/g)) {
    const key = m[1] ?? '';
    const val = m[2] ?? '';
    og[key] = val.replaceAll('&amp;', '&').replaceAll('&#39;', "'").replaceAll('&quot;', '"');
  }
  return og;
}

export const threadsAccount: DeterministicExtractor = {
  platform: 'threads',
  action: 'account',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const handle = /@([\w.]+)/.exec(ctx.targetUrl)?.[1];
    if (!handle) throw new ExtractFailure('TARGET_INVALID', `需要 @handle URL: ${ctx.targetUrl}`);
    // L1 CDP：threads.net 匿名 curl 只有壳（无 og），登录态渲染后 og 完整（域名自动跳 threads.com）
    const { result: thPage } = await renderAndEval<Record<string, string | null>>(
      `https://www.threads.net/@${handle}`,
      `(() => { const o = {}; for (const m of document.querySelectorAll('meta[property^="og:"]')) o[m.getAttribute('property')] = m.getAttribute('content');
        try { const t = [...document.querySelectorAll('script[type="application/json"]')].map((s) => s.textContent || '').join('|');
          const m1 = /"user_id"\\s*:\\s*"(\\d{8,30})"/.exec(t) || /"userID"\\s*:\\s*"(\\d{8,30})"/.exec(t); if (m1) o.userId = m1[1]; } catch {} return o; })()`,
      { waitMs: 0, waitSelector: 'meta[property="og:title"]', signal: ctx.signal },
    );
    const og: Record<string, string | null> = thPage ?? {};
    const title = og['og:title'] ?? '';
    const name = (title.split('(')[0]?.split('（')[0] ?? '').trim() || handle;
    const entityId: string | null = (og.userId as string | null) ?? null; // 渲染页 JSON state 的 user_id（2026-11-11 补，取不到仍 null）
    const desc = og['og:description'] ?? '';
    const followersM = desc.match(/([\d.,]+[KM]?)\s*followers/i)?.[1]
      ?? desc.match(/([\d.,]+(?:\.\d+)?)\s*万位粉丝/)?.[1] ?? null;
    const followersZh = followersM ? Math.round(parseFloat(followersM.replace(/,/g, '')) * 10_000) : null;
    if (!og['og:title']) throw new ExtractFailure('SCRIPT_FAILED', 'HTML 无 og meta（被拦或页面异常）');

    return {
      ok: true,
      source: 'og-meta',
      data: {
        platformUserId: entityId,
        url: `https://www.threads.net/@${handle}`,
        name,
        username: handle,
        avatarUrl: og['og:image'] ?? null,
        bio: og['og:description'] ?? null,
        followerCount: followersZh,
        collectedAt: Date.now(),
        extra: { note: 'og-meta 层采集：followerCount 为粗解析，精确值见 og:description 原文' },
      },
    };
  },
};

export const threadsPost: DeterministicExtractor = {
  platform: 'threads',
  action: 'post',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const m = /\/post\/([\w-]+)/.exec(ctx.targetUrl);
    if (!m) throw new ExtractFailure('TARGET_INVALID', `需要 /post/<shortcode> URL: ${ctx.targetUrl}`);
    // L1 CDP：threads 匿名 curl 只有壳（无 og），登录态渲染后 og 完整
    const { result: thPage } = await renderAndEval<Record<string, string | null>>(
      ctx.targetUrl.split('?')[0] ?? ctx.targetUrl,
      `(() => { const o = {}; for (const meta of document.querySelectorAll('meta[property^="og:"]')) o[meta.getAttribute('property')] = meta.getAttribute('content'); return o; })()`,
      { waitMs: 0, waitSelector: 'meta[property="og:title"]', signal: ctx.signal },
    );
    const og: Record<string, string | null> = thPage ?? {};
    if (!og['og:description'] && !og['og:title']) throw new ExtractFailure('SCRIPT_FAILED', 'HTML 无 og meta');
    const authorHandle = og['og:url'] ? (/threads\.[a-z]+\/@([\w.]+)/.exec(og['og:url'])?.[1] ?? null) : null;
    return {
      ok: true,
      source: 'og-meta',
      data: {
        platformPostId: m[1],
        url: (ctx.targetUrl.split('?')[0] ?? ctx.targetUrl),
        title: null,
        text: og['og:description'] ?? null,
        author: authorHandle
          ? { url: `https://www.threads.com/@${authorHandle}`, username: authorHandle, name: authorHandle }
          : undefined,
        metrics: { likeCount: null, commentCount: null, shareCount: null, repostCount: null, viewCount: null },
        publishedAt: null,
        collectedAt: Date.now(),
        media: { images: og['og:image'] ? [og['og:image']] : null, videos: null, links: null },
        extra: { note: 'og-meta 层：互动数需 L1 渲染层补充' },
      },
    };
  },
};

export const instagramAccount: DeterministicExtractor = {
  platform: 'instagram',
  action: 'account',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const handle = /instagram\.com\/([\w.]+)/.exec(ctx.targetUrl)?.[1];
    if (!handle || /^(p|reel|explore|accounts)$/.test(handle)) {
      throw new ExtractFailure('TARGET_INVALID', `需要 profile URL: ${ctx.targetUrl}`);
    }
    // L1 CDP 渲染：IG 对匿名 curl 返回 SPA 壳（无 og meta），登录态渲染后 og 才出现
    const { result: igPage } = await renderAndEval<Record<string, string | null>>(
      `https://www.instagram.com/${handle}/`,
      `(() => { const o = {}; for (const m of document.querySelectorAll('meta[property^="og:"]')) o[m.getAttribute('property')] = m.getAttribute('content');
        try { const t = [...document.querySelectorAll('script[type="application/json"]')].map((s) => s.textContent || '').join('|');
          const m1 = /"user":\\{"id":"(\\d{8,30})"/.exec(t) || /"user_id"\\s*:\\s*"(\\d{8,30})"/.exec(t) || /"pk"\\s*:\\s*"?(\\d{8,30})"?/.exec(t); if (m1) o.userId = m1[1]; } catch {} return o; })()`,
      { waitMs: 0, waitSelector: 'meta[property="og:title"]', signal: ctx.signal },
    );
    const og: Record<string, string | null> = igPage ?? {};
    const title = og['og:title'] ?? '';
    const name = (title.split('(')[0] ?? '').trim() || handle;
    // og:description: "88M 位粉丝、已关注 1,357 人、 108K 篇帖子 - ..."（中文形态）或英文形态
    const desc = og['og:description'] ?? og['description'] ?? '';
    const num = (s: string | undefined): number | null => {
      if (!s) return null;
      const m = /([\d.,]+)\s*([KM])?/.exec(s.replace(/,/g, ''));
      if (!m) return null;
      let n = parseFloat(m[1] ?? '');
      if (m[2] === 'K') n *= 1e3;
      if (m[2] === 'M') n *= 1e6;
      return Math.round(n) || null;
    };
    const followers = num(desc.match(/([\d.,]+\s*[KMB万千万]?)\s*(?:Followers|位粉丝|粉丝)/i)?.[1]);
    const following = num(desc.match(/([\d.,]+\s*[KMB万千万]?)\s*(?:Following|已关注|关注)/i)?.[1]);
    const posts = num(desc.match(/([\d.,]+\s*[KMB万千万]?)\s*(?:Posts|篇帖子|帖子)/i)?.[1]);
    if (!og['og:title']) throw new ExtractFailure('SCRIPT_FAILED', 'HTML 无 og meta（登录墙）');

    return {
      ok: true,
      source: 'og-meta',
      data: {
        platformUserId: og.userId ?? null,
        url: `https://www.instagram.com/${handle}/`,
        name,
        username: handle,
        avatarUrl: og['og:image'] ?? null,
        bio: og['og:description'] ?? null,
        followerCount: followers,
        followingCount: following,
        postCount: posts,
        collectedAt: Date.now(),
        extra: { sourceDescription: desc },
      },
    };
  },
};

export const instagramPost: DeterministicExtractor = {
  platform: 'instagram',
  action: 'post',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const m = /instagram\.com\/(?:[\w.]+\/)?(p|reel)\/([\w-]+)/.exec(ctx.targetUrl);
    if (!m) throw new ExtractFailure('TARGET_INVALID', `需要 /p/<code> URL: ${ctx.targetUrl}`);
    // L1 CDP：匿名 curl 拿不到 og（SPA 壳），登录态渲染后有；同时捕获页面 HTML 供失败快照
    let lastHtml: string | undefined;
    const { result: igPage } = await renderAndEval<Record<string, string | null>>(
      `https://www.instagram.com/${m[1]}/${m[2]}/`,
      `(() => { const o = {}; for (const meta of document.querySelectorAll('meta[property^="og:"]')) o[meta.getAttribute('property')] = meta.getAttribute('content'); return o; })()`,
      { waitMs: 0, waitSelector: 'meta[property="og:title"]', signal: ctx.signal, captureHtml: (h) => { lastHtml = h; } },
    );
    const og: Record<string, string | null> = igPage ?? {};
    if (!og['og:image'] && !og['og:description']) {
      // 渲染层 HTML 随失败快照落盘（AI 修复闭环数据源）
      throw new ExtractFailure('SCRIPT_FAILED', 'HTML 无 og meta', lastHtml);
    }
    const authorLink = og['og:url'] ? (/instagram\.com\/([\w.]+)\//.exec(og['og:url'])?.[1] ?? null) : null;
    // og:description 头部 "293K likes, 615 comments"（英文）/"29.3万次赞、615条评论"（中文）
    const igDesc = og['og:description'] ?? '';
    const numK = (v: string): number => {
      const m = /([\d.]+)\s*([KMB万])?/.exec(v.replace(/,/g, ''));
      if (!m) return 0;
      let n = parseFloat(m[1] ?? '0');
      if (m[2] === 'K') n *= 1e3;
      if (m[2] === 'M') n *= 1e6;
      if (m[2] === '万') n *= 1e4;
      return Math.round(n);
    };
    const igLikes = /([\d.,]+\s*[KMB万]?)\s*(?:likes|次赞|个赞)/i.exec(igDesc)?.[1];
    const igComments = /([\d.,]+\s*[KMB万]?)\s*(?:comments|条评论|则评论)/i.exec(igDesc)?.[1];
    const igDate = /(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s*(\d{4})/.exec(igDesc);
    const igPublished = igDate ? new Date(`${igDate[1]} ${igDate[2]}, ${igDate[3]} UTC`).getTime() || null : null;
    return {
      ok: true,
      source: 'og-meta',
      data: {
        platformPostId: m[2],
        url: `https://www.instagram.com/${m[1]}/${m[2]}/`,
        text: og['og:description'] ?? null,
        author: {
          url: authorLink ? `https://www.instagram.com/${authorLink}/` : null,
          username: authorLink,
          name: authorLink ?? 'instagram-user',
        },
        metrics: { likeCount: igLikes ? numK(igLikes) : null, commentCount: igComments ? numK(igComments) : null, shareCount: null, repostCount: null, viewCount: null },
        publishedAt: igPublished,
        collectedAt: Date.now(),
        media: { images: og['og:image'] ? [og['og:image']] : null, videos: null, links: null },
        extra: { postType: m[1] === 'reel' ? 'reel' : 'text', isReel: m[1] === 'reel', note: 'og-meta 层：互动数/caption 全文需 L1（登录渲染）' },
      },
    };
  },
};
