import { ExtractFailure, type DeterministicExtractor, type ExtractResult } from './types.js';
import { httpGetText } from './http.js';
import { fetchRedditJson } from './reddit.js';
import { normalizeCount } from './normalize.js';

/**
 * reddit 群组（subreddit）提取：about.json 公开接口，确定性映射 GroupSchema。
 * 私库/r 站点被 CF 拦截时抛 LOGIN_REQUIRED/SCRIPT_FAILED（带现场）。
 */

export const redditGroup: DeterministicExtractor = {
  platform: 'reddit',
  action: 'group',
  kind: 'http',
  async extract(ctx): Promise<ExtractResult> {
    const m = /reddit\.com\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,20})/.exec(ctx.targetUrl);
    if (!m) throw new ExtractFailure('TARGET_INVALID', `无法从 URL 解析 subreddit: ${ctx.targetUrl}`);
    const name = m[1];
    // 私库/不存在：curl HTTP 403/404 → httpGetText 抛 code=HTTP_403/404 的错误，这里转 NOT_FOUND
    let text: string;
    try {
      text = await fetchRedditJson(`https://www.reddit.com/r/${name}/about.json`, ctx);
    } catch (err) {
      const httpCode = (err as { code?: string }).code ?? '';
      if (httpCode === 'HTTP_403' || httpCode === 'HTTP_404') {
        throw new ExtractFailure('NOT_FOUND', `subreddit ${name} 不存在或为私库（${httpCode.replace('HTTP_', 'HTTP ')}）`);
      }
      throw err;
    }
    let json: { data?: Record<string, unknown> };
    try {
      json = JSON.parse(text);
    } catch {
      throw new ExtractFailure('SCRIPT_FAILED', '响应非 JSON（可能被 Cloudflare 拦截页替换）', text.slice(0, 200_000));
    }
    const data = json.data;
    if (!data) throw new ExtractFailure('SCRIPT_FAILED', `about.json 无 data 字段: ${text.slice(0, 120)}`);
    if ((data as { reason?: string }).reason) {
      throw new ExtractFailure('LOGIN_REQUIRED', `subreddit ${name} 需登录访问（${String((data as { reason?: string }).reason)}）`);
    }

    const type = String(data.subreddit_type ?? 'public');
    const members = typeof data.subscribers === 'number' ? data.subscribers : normalizeCount(String(data.subscribers ?? '')) ?? null;

    return {
      ok: true,
      source: 'about.json',
      data: {
        platformGroupId: String(data.id ?? `t5_${name}`),
        url: `https://www.reddit.com/r/${data.display_name ?? name}/`,
        name: (data.title as string) || (data.display_name as string) || name,
        coverUrl: (data.banner_img as string) || (data.mobile_banner_image as string) || (data.community_icon as string) || null,
        description: (data.public_description as string) || null,
        memberCount: members,
        privacy: type === 'public' ? 'public' : 'private',
        language: (data.language as string) || null,
        region: null,
        collectedAt: Date.now(),
        extra: {
          subredditType: type,
          over18: Boolean(data.over18),
          createdUtc: data.created_utc ? Number(data.created_utc) * 1000 : null,
          activeUsers: data.active_user_count ?? null,
          quaran: data.quarantine ?? false,
        },
      },
    };
  },
};
