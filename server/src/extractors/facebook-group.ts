import { join, resolve } from 'node:path';
import { ExtractFailure, type DeterministicExtractor, type ExtractResult } from './types.js';
import { renderAndEval } from './cdp.js';
import { normalizeCount } from './normalize.js';

/**
 * facebook 群组（groups/<id>）提取：登录态群组首页 DOM。
 * 页面结构（2026-11 实测）：header 区群名 + "XXK members · YYK posts" 文本行 +
 * "Public group/Private group" 隐私标注；描述在 About 弹层（首页可见简介行）。
 */

const FB_GROUP_JS = `(() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]')) og[m.getAttribute('property')] = m.getAttribute('content');
  const gid = (location.href.match(/groups\\/([^/?&#]+)/) || [])[1] || null;

  // 群名：h1 优先（群组首页 h1=群名），退化 og:title / document.title
  const h1 = (document.querySelector('h1')?.innerText || '').trim() || null;
  const ogTitle = og['og:title'] || null;
  const docTitle = document.title;

  // 全页文本行找成员/隐私（FB 文案中英双语都要覆盖）
  const lines = document.body.innerText.split(String.fromCharCode(10)).map((l) => l.trim()).filter(Boolean);
  const memberRe = /^([\\d.,]+\\s*[KMB千万]?)\\s*(?:members|成员|会员)$/i;
  const postRe = /^([\\d.,]+\\s*[KMB千万]?)\\s*(?:posts|帖子|篇帖子)$/i;
  const memberLine = lines.find((l) => memberRe.test(l)) || '';
  const postLine = lines.find((l) => postRe.test(l)) || '';
  const privacy = /private group|私密群组|私密小组/i.test(lines.join(' | ')) ? 'private' : (/public group|公开群组|公开小组/i.test(lines.join(' | ')) ? 'public' : null);

  // 描述：About 区长文本（"群组简介/Group description" 之后的行，或 og:description 兜底）
  const aboutIdx = lines.findIndex((l) => /^(群组简介|群组说明|Group description|About)$/i.test(l));
  let desc = null;
  if (aboutIdx >= 0) {
    for (let i = aboutIdx + 1; i < Math.min(aboutIdx + 6, lines.length); i++) {
      if (lines[i].length > 20 && !memberRe.test(lines[i]) && !postRe.test(lines[i])) { desc = lines[i]; break; }
    }
  }
  // 封面：最宽 scontent 图（群组封面横幅）
  const cover = Array.from(document.querySelectorAll('img[src*="scontent"]')).map((i) => ({ w: Math.round(i.getBoundingClientRect().width), src: i.src }))
    .filter((x) => x.w > 400).sort((a, b) => b.w - a.w)[0]?.src ?? null;

  // 登录墙检测
  const loginWall = /log in to|login \\|/i.test(docTitle) || !!document.querySelector('form[action*="login"]');

  const bodyText = document.body.innerText || '';
  const notFound = /此内容目前不可用|this content isn't available|page isn't available|此页面不可用|内容不存在/i.test(bodyText.slice(0, 4000));
  const permission = /加入群组|request to join|需申请|非成员|you must join|请求加入/i.test(bodyText.slice(0, 6000)) && !(h1 || ogTitle);
  return { gid, h1, ogTitle, ogDesc: og['og:description'] || null, docTitle, members: memberLine, posts: postLine, privacy, desc, cover, loginWall, notFound, permission, url: location.href, linesSample: lines.slice(0, 25).join(' | ').slice(0, 600) };
})()`;

export const facebookGroup: DeterministicExtractor = {
  platform: 'facebook',
  action: 'group',
  kind: 'cdp',
  async extract(ctx): Promise<ExtractResult> {
    const gid = /groups\/([^/?&#]+)/.exec(ctx.targetUrl)?.[1] ?? null;
    if (!gid) throw new ExtractFailure('TARGET_INVALID', `无法从 URL 解析群组 ID: ${ctx.targetUrl}`);

    let lastHtml: string | undefined;
    const { result: r } = await renderAndEval(ctx.targetUrl, FB_GROUP_JS, {
      waitMs: 2500,
      waitSelector: 'h1, [role="main"]',
      screenshotPath: join(resolve(ctx.workDir), 'group.png'),
      signal: ctx.signal,
      captureHtml: (h) => { lastHtml = h; },
    });
    const d = r as Record<string, unknown>;

    if (d.loginWall) throw new ExtractFailure('LOGIN_REQUIRED', 'FB 登录态失效（群组页跳登录）', lastHtml);
    // hb 侧需区分「群组不存在」与「无权限」（对接清单 3.3，2026-11-06）
    if (d.notFound && !(d.h1 || d.ogTitle)) throw new ExtractFailure('NOT_FOUND', 'FB 群组不存在或已被删除', lastHtml);
    if (d.permission) throw new ExtractFailure('PERMISSION_DENIED', 'FB 群组为私库/需申请加入，当前登录态无权限查看', lastHtml);

    // 群名：h1 → og:title → docTitle 前缀（"(XX) 群名 | Facebook"）
    let name = (d.h1 as string | null) ?? (d.ogTitle as string | null) ?? null;
    if (!name) {
      const m = /^\(\d+\)\s*([^|]+?)\s*\|/.exec(String(d.docTitle ?? ''));
      name = m?.[1]?.trim() ?? null;
    }
    if (!name) throw new ExtractFailure('SCRIPT_FAILED', '未取到群组名（页面结构变化）', lastHtml);

    const memberCount = normalizeCount(/^\s*([\d.,]+\s*[KMB千万]?)/i.exec(String(d.members ?? ''))?.[1] ?? null);
    const postsCount = normalizeCount(/^\s*([\d.,]+\s*[KMB千万]?)/i.exec(String(d.posts ?? ''))?.[1] ?? null);
    const description = ((d.desc as string | null) ?? (d.ogDesc as string | null)) || null;
    if (!description && !memberCount) {
      // 群名有了但描述和成员数都拿不到 → 结构可能变了，带现场报失败供修复
      throw new ExtractFailure('SCRIPT_FAILED', '未取到描述/成员数（页面结构可能变化）', lastHtml);
    }

    return {
      ok: true,
      source: 'cdp-dom',
      data: {
        platformGroupId: String(d.gid ?? gid),
        url: `https://www.facebook.com/groups/${gid}/`,
        name,
        coverUrl: (d.cover as string | null) ?? null,
        description,
        memberCount,
        privacy: (d.privacy as 'public' | 'private' | null) ?? null,
        language: null,
        region: null,
        collectedAt: Date.now(),
        extra: { postsCount },
      },
    };
  },
};
