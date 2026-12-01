import { ExtractFailure, type DeterministicExtractor, type ExtractResult } from './types.js';
import { httpGetText } from './http.js';
import { renderAndEval } from './cdp.js';

/** YouTube L0：HTML 里的 ytInitialPlayerResponse / ytInitialData 直接解析，不渲染页面 */

function extractJson(html: string, marker: string): Record<string, unknown> | null {
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx);
  if (start < 0) return null;
  // 平衡括号扫描（字符串感知）
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') inStr = !inStr;
    if (inStr) continue;
    if (ch === '{') depth++;
    if (ch === '}') { depth--; if (depth === 0) { try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

export const youtubePost: DeterministicExtractor = {
  platform: 'youtube',
  action: 'post',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const id = /[?&]v=([\w-]{6,})/.exec(ctx.targetUrl)?.[1] ?? /(?:youtu\.be|shorts\/)([\w-]{6,})/.exec(ctx.targetUrl)?.[1];
    if (!id) throw new ExtractFailure('TARGET_INVALID', `无法解析视频 id: ${ctx.targetUrl}`);
    const { text: html } = await httpGetText(`https://www.youtube.com/watch?v=${id}`, ctx, 25_000, ctx.dataDir);

    const pr = extractJson(html, 'ytInitialPlayerResponse');
    const vd = (pr?.videoDetails ?? {}) as Record<string, unknown>;
    const mf = ((pr?.microformat as { playerMicroformatRenderer?: Record<string, unknown> })?.playerMicroformatRenderer ?? {}) as Record<string, unknown>;
    if (!vd.title) throw new ExtractFailure('SCRIPT_FAILED', 'HTML 无 ytInitialPlayerResponse.videoDetails（PO Token 页面？）');

    const thumbs = ((mf.thumbnail as { thumbnails?: Array<{ url: string; width: number }> })?.thumbnails ?? []);
    const cover = thumbs.length ? thumbs.reduce((a, b) => (b.width > a.width ? b : a)).url : null;
    const likeM = /"likeCount":"?(\d+)"?/.exec(html)?.[1] ?? null;
    const publishDate = (mf.publishDate ?? mf.uploadDate) as string | undefined;

    return {
      ok: true,
      source: 'ytInitialPlayerResponse',
      data: {
        platformPostId: id,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: vd.title,
        text: (vd.shortDescription as string | undefined)?.slice(0, 2000) || null,
        author: {
          platformUserId: vd.channelId,
          url: `https://www.youtube.com/channel/${vd.channelId}`,
          name: vd.author,
        },
        metrics: {
          likeCount: likeM ? Number(likeM) : null,
          commentCount: null,
          shareCount: null,
          repostCount: null,
          viewCount: vd.viewCount ? Number(vd.viewCount) : null,
        },
        publishedAt: publishDate ? new Date(publishDate).getTime() || null : null,
        collectedAt: Date.now(),
        media: { images: cover ? [cover] : null, videos: null, links: null },
        extra: {
          postType: vd.isLiveContent ? 'live' : 'video',
          lengthSeconds: vd.lengthSeconds ? Number(vd.lengthSeconds) : null,
          isLive: vd.isLiveContent,
          needsVideoDownload: true,
        },
      },
    };
  },
};

export const youtubeAccount: DeterministicExtractor = {
  platform: 'youtube',
  action: 'account',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const handle = /@([\w.-]+)/.exec(ctx.targetUrl)?.[1];
    if (!handle) throw new ExtractFailure('TARGET_INVALID', `需要 @handle 形态 URL: ${ctx.targetUrl}`);
    // L1 CDP：匿名 curl 的 about 页 ytInitialData 缺 subscriber/订阅者；登录态渲染后有
    const { result: yt } = await renderAndEval<{ html: string; subLine: string | null }>(
      `https://www.youtube.com/@${handle}/about`,
      `(() => {
        const w = window;
        const json = typeof w.ytInitialData !== 'undefined' ? JSON.stringify(w.ytInitialData) : '';
        const lines = document.body.innerText.split(String.fromCharCode(10)).map((l) => l.trim());
        const subLine = lines.find((l) => new RegExp('[0-9.,]+[KMB万亿]*\s*(subscribers|位订阅者|订阅者)$', 'i').test(l)) || null;
        return { html: json, subLine };
      })()`,
      { waitMs: 0, waitSelector: 'h1', signal: ctx.signal },
    );
    const html = yt?.html ?? '';
    let d: Record<string, unknown> | null = null;
    if (html) {
      try { d = JSON.parse(html) as Record<string, unknown>; } catch { d = null; }
    }
    if (!d) d = extractJson(html, 'ytInitialData');
    if (!d) throw new ExtractFailure('SCRIPT_FAILED', '渲染层无 ytInitialData');
    const s = JSON.stringify(d);

    const metaJson = JSON.stringify((d as Record<string, unknown>)["metadata"] ?? {});
    const ogTitle = metaJson.length > 40 ? ((metaJson.match(/"title":"((?:[^"\\]|\\.)*)"/) || [])[1] ?? "").replace(/\\u0026/g, "&").replace(/\\s*-\\s*YouTube$/, "").trim() || null : null;
    const name = (ogTitle ?? /"title":"((?:[^"\\]|\\.)*)"/.exec(s)?.[1] ?? handle ?? '').replace(/\\u0026/g, '&').replace(/\s*-\s*YouTube$/, '').trim();
    const channelId = /"channelId":"(UC[\w-]{22})"/.exec(s)?.[1] ?? /"externalId":"(UC[\w-]{22})"/.exec(s)?.[1] ?? null;
    const avatar = /"avatar":\{"thumbnails":\[\{"url":"(https:[^"]+)"/.exec(s)?.[1] ?? null;
    const banner = /"banner":\{"thumbnails":\[\{"url":"(https:[^"]+)"/.exec(s)?.[1] ?? null;
    const subsM = (yt?.subLine ?? null)
      ?? /"subscriberCountText":\{"simpleText":"([^"]+)"/.exec(s)?.[1]
      ?? /"subscriberCountText":\{"accessibility".*?"label":"([^"]+)"/.exec(s)?.[1] ?? null;
    const videosM = /"videosCountText":\{"runs":\[\{"text":"([^"]+)"/.exec(s)?.[1] ?? null;
    const desc = /"description":"((?:[^"\\]|\\.)*)"/.exec(s)?.[1]?.slice(0, 1500) ?? null;

    const norm = (v: string | null): number | null => {
      if (!v) return null;
      const zh = /([\d.]+)(?:万|位订阅者)/.exec(v.replace(/,/g, ''));
      if (zh && /万/.test(v)) return Math.round(parseFloat(zh[1] ?? '0') * 1e4) || null;
      const m = /([\d.,]+)\s*(subscribers|million|billion|[KMB万千万])?/i.exec(v.replace(/,/g, ''));
      if (!m) return null;
      let n = parseFloat(m[1] ?? '');
      const u = m[2];
      const uu = u?.toLowerCase();
      if (u === 'K' || u === '千' || uu === 'thousand') n *= 1e3;
      if (u === 'M' || u === '万' || uu === 'million') n *= 1e6;
      if (u === 'B' || u === '亿' || uu === 'billion') n *= 1e9;
      return Math.round(n) || null;
    };

    if (!name && !channelId) throw new ExtractFailure('SCRIPT_FAILED', 'ytInitialData 无频道关键字段');

    return {
      ok: true,
      source: 'ytInitialData',
      data: {
        platformUserId: channelId,
        url: `https://www.youtube.com/@${handle}`,
        name: (name ?? handle).replace(/\\n/g, ' ').trim(),
        username: handle,
        avatarUrl: avatar,
        coverUrl: banner,
        bio: desc ? (() => { try { return JSON.parse(`"${desc}"`); } catch { return desc; } })() : null,
        followerCount: norm(subsM),
        postCount: norm(videosM),
        collectedAt: Date.now(),
        extra: { subscriberCountText: subsM, videosCountText: videosM },
      },
    };
  },
};
