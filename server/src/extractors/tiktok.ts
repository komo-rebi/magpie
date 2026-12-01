import { ExtractFailure, type DeterministicExtractor, type ExtractResult } from './types.js';
import { httpGetText } from './http.js';
import { renderAndEval } from './cdp.js';

/** TikTok L0：__UNIVERSAL_DATA_FOR_REHYDRATION__ 内嵌 JSON（账号 userInfo / 视频 itemStruct） */

function universalData(html: string): Record<string, unknown> | null {
  const m = /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(\{[\s\S]*?\})<\/script>/.exec(html);
  if (!m) return null;
  try { return JSON.parse(m[1] ?? '{}'); } catch { return null; }
}

function findKey(obj: unknown, key: string): Record<string, unknown> | null {
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, unknown>;
  if (o[key] !== undefined && typeof o[key] === 'object') return o[key] as Record<string, unknown>;
  for (const v of Object.values(o)) {
    const r = findKey(v, key);
    if (r) return r;
  }
  return null;
}

export const tiktokAccount: DeterministicExtractor = {
  platform: 'tiktok',
  action: 'account',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const handle = /@([\w.]+)/.exec(ctx.targetUrl)?.[1];
    if (!handle) throw new ExtractFailure('TARGET_INVALID', `需要 @handle URL: ${ctx.targetUrl}`);
    // L1 CDP：匿名 curl 只得登录弹窗壳；登录态渲染后 __UNIVERSAL_DATA__ 完整
    const { result: tt } = await renderAndEval<unknown>(
      `https://www.tiktok.com/@${handle}`,
      `(() => { const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__'); if (!el) return null; try { return JSON.parse(el.textContent || '{}'); } catch { return null; } })()`,
      { waitMs: 0, waitSelector: '#__UNIVERSAL_DATA_FOR_REHYDRATION__', signal: ctx.signal },
    );
    const raw = tt as ReturnType<typeof universalData>;
    if (!raw) throw new ExtractFailure('SCRIPT_FAILED', '页面无 __UNIVERSAL_DATA__（登录弹窗页/被拦）');
    const userInfo = findKey(raw, 'userInfo');
    if (!userInfo) throw new ExtractFailure('SCRIPT_FAILED', 'JSON 无 userInfo');
    const u = (userInfo.user ?? {}) as Record<string, unknown>;
    const stats = (userInfo.stats ?? {}) as Record<string, number>;
    if (!u.uniqueId) throw new ExtractFailure('SCRIPT_FAILED', 'userInfo 无 uniqueId');

    return {
      ok: true,
      source: '__UNIVERSAL_DATA__',
      data: {
        platformUserId: u.id ?? null,
        url: `https://www.tiktok.com/@${u.uniqueId}`,
        name: u.nickname ?? null,
        username: u.uniqueId,
        avatarUrl: u.avatarLarger ?? u.avatarMedium ?? null,
        bio: u.signature ?? null,
        followerCount: stats.followerCount ?? null,
        followingCount: stats.followingCount ?? null,
        postCount: stats.videoCount ?? null,
        verified: Boolean(u.verified),
        collectedAt: Date.now(),
        extra: { heartCount: stats.heartCount ?? null, bioLink: u.bioLink ?? null, privateAccount: u.privateAccount },
      },
    };
  },
};

export const tiktokPost: DeterministicExtractor = {
  platform: 'tiktok',
  action: 'post',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const m = /\/video\/(\d+)/.exec(ctx.targetUrl);
    if (!m) throw new ExtractFailure('TARGET_INVALID', `需要 /video/<id> URL: ${ctx.targetUrl}`);
    // L1 CDP 同上（视频页 curl 也常被登录墙拦）
    const { result: tt2 } = await renderAndEval<unknown>(
      ctx.targetUrl.split('?')[0] ?? ctx.targetUrl,
      `(() => { const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__'); if (!el) return null; try { return JSON.parse(el.textContent || '{}'); } catch { return null; } })()`,
      { waitMs: 0, waitSelector: '#__UNIVERSAL_DATA_FOR_REHYDRATION__', signal: ctx.signal },
    );
    const raw = tt2 as ReturnType<typeof universalData>;
    if (!raw) throw new ExtractFailure('SCRIPT_FAILED', '页面无 __UNIVERSAL_DATA__');
    const item = findKey(raw, 'itemStruct');
    if (!item) throw new ExtractFailure('SCRIPT_FAILED', 'JSON 无 itemStruct');
    const author = (item.author ?? {}) as Record<string, unknown>;
    const stats = (item.stats ?? {}) as Record<string, number>;
    const video = (item.video ?? {}) as Record<string, unknown>;

    return {
      ok: true,
      source: '__UNIVERSAL_DATA__',
      data: {
        platformPostId: m[1],
        url: `https://www.tiktok.com/@${author.uniqueId}/video/${m[1]}`,
        text: (item.desc as string | undefined) ?? null,
        author: {
          platformUserId: author.id ?? null,
          url: author.uniqueId ? `https://www.tiktok.com/@${author.uniqueId}` : null,
          name: author.nickname ?? null,
          username: author.uniqueId ?? null,
          avatarUrl: author.avatarLarger ?? null,
        },
        metrics: {
          likeCount: stats.diggCount ?? null,
          commentCount: stats.commentCount ?? null,
          shareCount: stats.shareCount ?? null,
          repostCount: null,
          viewCount: stats.playCount ?? null,
        },
        publishedAt: item.createTime ? Number(item.createTime) * 1000 : null,
        collectedAt: Date.now(),
        media: { images: null, videos: null, links: null },
        extra: {
          postType: 'video',
          duration: video.duration ?? null,
          music: (item.music as { title?: string } | undefined)?.title ?? null,
          needsVideoDownload: true,
          videoCoverUrl: video.cover ?? video.originCover ?? null,
        },
      },
    };
  },
};
