import { ExtractFailure, type DeterministicExtractor, type ExtractContext, type ExtractResult } from './types.js';
import { httpGetText } from './http.js';
import { renderAndEval } from './cdp.js';

/**
 * reddit .json 结构映射：about.json（账号）/ comments.json（帖子）
 * 2026-11-05 改造：本机出口 IP 被 Cloudflare 拦（http 直连 403），改走 CDP 浏览器内
 * 取 JSON（带登录态 + 浏览器指纹）。浏览器打开 .json URL 时 body 即 JSON 文本。
 */

/** CDP 通道读 .json（登录态兜底；浏览器被拦/CDP 不可达时回退 http 直连） */
export async function fetchRedditJson(url: string, ctx: Pick<ExtractContext, 'taskId' | 'signal' | 'dataDir'>): Promise<string> {
  try {
    // body 不是 JSON 时（reddit 新版会把 .json URL 渲染成普通帖页），用页内 fetch 重取（same-origin 带 cookie）
    const { result, pageUrl } = await renderAndEval<string>(url, `((async () => {
      const t = (document.body.innerText || '').trim();
      if (t.startsWith('{') || t.startsWith('[')) return t;
      const r = await fetch(location.href, { headers: { accept: 'application/json' } });
      return await r.text();
    })())`, { waitMs: 500, signal: ctx.signal, timeoutMs: 30_000 });
    const t = (result ?? '').trim();
    if (t.startsWith('{') || t.startsWith('[')) return t;
    // 会话过期信号（2026-11-06 用户情报：reddit 隔一段时间必须重登；过期后 .json 被劫持到
    // reddithelp 支持页 / login 页）→ 给运营可直接行动的 LOGIN_REQUIRED，而非含糊的 SCRIPT_FAILED
    if (/reddithelp\.com|reddit\.com\/login|reason=lor/.test(pageUrl)) {
      throw new ExtractFailure('LOGIN_REQUIRED', 'Reddit 会话过期（.json 被重定向到登录/支持页），请在采集浏览器重新登录 reddit');
    }
    throw new ExtractFailure('SCRIPT_FAILED', '页面非 JSON（可能被拦截）', t.slice(0, 200_000));
  } catch (e) {
    if (e instanceof ExtractFailure && e.code === 'SCRIPT_FAILED') throw e;
    // CDP 不可达/页面异常 → 回退 http 直连
    const { text } = await httpGetText(url, ctx, 20_000, ctx.dataDir);
    return text;
  }
}

export const redditAccount: DeterministicExtractor = {
  platform: 'reddit',
  action: 'account',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const m = /reddit\.com\/(?:user\/)?([A-Za-z0-9_-]+)/.exec(ctx.targetUrl);
    if (!m) throw new ExtractFailure('TARGET_INVALID', `无法从 URL 解析用户名: ${ctx.targetUrl}`);
    const user = m[1];
    const text = await fetchRedditJson(`https://www.reddit.com/user/${user}/about.json`, ctx);
    let json: { data?: Record<string, unknown> };
    try {
      json = JSON.parse(text);
    } catch {
      // 带响应体快照：AI 修复时能看到 Cloudflare 拦截页现场
      throw new ExtractFailure('SCRIPT_FAILED', '响应非 JSON（可能被 Cloudflare 拦截页替换）', text.slice(0, 200_000));
    }
    const data = json.data;
    if (!data) throw new ExtractFailure('SCRIPT_FAILED', `about.json 无 data 字段: ${text.slice(0, 120)}`);
    if ((data as { reason?: string }).reason) {
      throw new ExtractFailure('NOT_FOUND', `用户 ${user} 账号异常（${String((data as { reason?: string }).reason)}）`);
    }
    return {
      ok: true,
      source: 'about.json',
      data: {
        platformPostId: undefined,
        name: data.name,
        username: data.name,
        platformUserId: data.id,
        url: `https://www.reddit.com/user/${data.name}`,
        avatarUrl: data.icon_img || null,
        coverUrl: (data.subreddit as { banner_img?: string } | undefined)?.banner_img || null,
        bio: data.public_description || null,
        followerCount: (data.subreddit as { subscribers?: number } | undefined)?.subscribers ?? null,
        verified: Boolean(data.verified),
        collectedAt: Date.now(),
        extra: {
          linkKarma: data.link_karma,
          commentKarma: data.comment_karma,
          totalKarma: data.total_karma,
          createdAt: data.created ? Number(data.created) * 1000 : null,
          isEmployee: data.is_employee,
          isGold: data.is_gold,
        },
      },
    };
  },
};

export const redditPost: DeterministicExtractor = {
  platform: 'reddit',
  action: 'post',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const m = /reddit\.com\/r\/([\w-]+)\/comments\/([a-z0-9]+)/.exec(ctx.targetUrl);
    if (!m) throw new ExtractFailure('TARGET_INVALID', `无法从 URL 解析帖子: ${ctx.targetUrl}`);
    const jsonUrl = (ctx.targetUrl.split('?')[0] ?? ctx.targetUrl).replace(/\/$/, '') + '.json';
    const text = await fetchRedditJson(jsonUrl + '?limit=80', ctx);
    let arr: Array<{ data: { children: Array<{ kind: string; data: Record<string, unknown> }> } }>;
    try {
      arr = JSON.parse(text);
    } catch {
      throw new ExtractFailure('SCRIPT_FAILED', '响应非 JSON（可能被 Cloudflare 拦截页替换）', text.slice(0, 200_000));
    }
    const post = arr?.[0]?.data?.children?.find((c) => c.kind === 't3')?.data;
    if (!post) throw new ExtractFailure('SCRIPT_FAILED', 'comments.json 无 t3 帖子节点');
    const mediaMeta = (post.media_metadata ?? {}) as Record<string, { e?: string; s?: { u?: string }; status?: string }>; // prettier-ignore
    const gallery = Object.values(mediaMeta)
      .filter((mm) => mm.status === 'valid' && mm.e === 'Image' && mm.s?.u)
      .map((mm) => String(mm.s?.u).replaceAll('&amp;', '&'));
    const preview = (post.preview as { images?: Array<{ source?: { url?: string } }> })?.images?.[0]?.source?.url;
    const rv = (post.secure_media as { reddit_video?: { fallback_url?: string } })?.reddit_video?.fallback_url;
    const decode = (s: string) => s.replaceAll('&amp;', '&');
    const rvCover = (post.preview as { images?: { source?: { url?: string } }[] } | undefined)?.images?.[0]?.source?.url
      ? decode(String((post.preview as { images: { source?: { url?: string } }[] }).images?.[0]?.source?.url ?? ''))
      : null;
    return {
      ok: true,
      source: 'comments.json',
      data: {
        platformPostId: post.id,
        url: `https://www.reddit.com${post.permalink}`,
        title: post.title,
        text: post.selftext || null,
        author: {
          name: post.author,
          username: post.author,
          url: `https://www.reddit.com/user/${post.author}`,
        },
        metrics: {
          likeCount: post.ups ?? null,
          commentCount: post.num_comments ?? null,
          shareCount: null,
          repostCount: null,
          viewCount: null,
        },
        publishedAt: post.created_utc ? Number(post.created_utc) * 1000 : null,
        collectedAt: Date.now(),
        // video 封面：preview 首图（reddit 视频无直接 poster 字段）
        media: {
          images: gallery.length ? gallery : preview ? [decode(preview)] : null,
          videos: rv ? [{ url: decode(rv), coverUrl: rvCover }] : null,
          links: null,
        },
        extra: {
          subreddit: post.subreddit_name_prefixed,
          upvoteRatio: post.upvote_ratio,
          isVideo: post.is_video,
          postType: post.is_video ? 'video' : post.is_gallery || post.is_reddit_media_domain || post.post_hint === 'image' ? 'photo' : post.post_hint === 'link' ? 'link' : 'text',
        },
      },
    };
  },
};
