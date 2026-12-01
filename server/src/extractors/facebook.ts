import { join, resolve } from 'node:path';
import { ExtractFailure, type DeterministicExtractor, type ExtractResult } from './types.js';
import { renderAndEval } from './cdp.js';
import { extractCountsFromAria, normalizeCount } from './normalize.js';

const UA_INFO = `(() => {
  const NL = String.fromCharCode(10);
  const lines = document.body.innerText.split(NL).map((l) => l.trim()).filter(Boolean);
  // 跳过通知壳行（未读数/Notifications/Facebook）
  const isShell = (l) => /^Number of unread/.test(l) || (/^[0-9]+$/.test(l) && lines.indexOf(l) < 3) || /^Notifications?$/.test(l) || l === 'Facebook' || l === 'Active status indicator';
  const contentLines = lines.filter((l) => !isShell(l));
  // 名字=首个社交计数行（followers/friends/likes）的上一行；找不到才退首行
  const socialIdx0 = contentLines.findIndex((l) => new RegExp('^([0-9.,]+[KMB]?) (followers|friends|likes)$', 'i').test(l));
  const name = socialIdx0 > 0 ? contentLines[socialIdx0 - 1] : (contentLines[0] ?? null);
  // 社交数：公共主页 "54M followers"、个人页 "904 friends"
  const socialRe = new RegExp('^([0-9.,]+[KMB]?) (followers|friends|likes)$', 'i');
  const socialLine = contentLines.find((l) => socialRe.test(l)) ?? '';
  const sm = socialLine.match(socialRe);
  const socialCount = sm ? sm[1] : null;
  const socialKind = sm ? sm[2].toLowerCase() : null;
  // 头像：svg <image>（FB 头像载体，img 选择器选不到），80~400px 最靠上
  const av = Array.from(document.querySelectorAll('image')).map((i) => {
    const r = i.getBoundingClientRect();
    return { w: Math.round(r.width), y: Math.round(r.top), href: i.getAttribute('xlink:href') || i.getAttribute('href') || '' };
  }).filter((i) => i.w >= 80 && i.w <= 400 && i.href.includes('scontent')).sort((a, b) => a.y - b.y)[0] ?? null;
  // 封面：最宽 scontent img
  const cover = Array.from(document.querySelectorAll('img[src*="scontent"]')).map((i) => ({ w: Math.round(i.getBoundingClientRect().width), src: i.src }))
    .sort((a, b) => b.w - a.w)[0] ?? null;
  // 简介：bio 在社交行【之后】（个人页：名字→904 friends→Message→bio；公共页：→Search→类别行）
  const socialIdx = contentLines.indexOf(socialLine);
  const isAction = (l) => /^(Message|Follow|Following|Search|More|Like|Comment|Share|See more|Join)$/.test(l);
  let bio = null;
  if (socialKind === 'friends') {
    // 个人页：社交行后跳过动作按钮，取首个长文本行（个人简介/详细框）
    bio = contentLines.slice(socialIdx + 1, socialIdx + 12).find((l) => l.length > 15 && !isAction(l)) ?? null;
  } else {
    // 公共页：类别行（"Sports league"）= 短、无数字、纯字母词组；跳过置顶帖长文和含数字的赛程行
    bio = contentLines.slice(socialIdx + 1, socialIdx + 15).find((l) => l.length >= 3 && l.length <= 40 && !/[0-9]/.test(l) && /^[A-Za-z][A-Za-z &,'.-]*$/.test(l) && !isAction(l)) ?? null;
  }
  // og meta（部分形态有）
  const ogDesc = document.querySelector('meta[property="og:description"]');
  const path0 = location.pathname.split('/').filter(Boolean)[0] ?? '';
  const isProfilePhp = location.pathname === '/profile.php';
  const username = isProfilePhp ? null : (/^(people|groups|pages)$/.test(path0) ? null : path0);
  // entityId：脚本里的唯一数字 ID
  const allIds = [...new Set([...document.scripts].map((s) => s.textContent).join('').matchAll(new RegExp('"(?:userID|entity_id|pageID)":"([0-9]{6,})"', 'g')).map((m2) => m2[1]))];
  const entityId = allIds.length === 1 ? allIds[0] : null;
  return {
    title: document.title, name, socialCount, socialKind, bio: bio ?? (ogDesc ? ogDesc.getAttribute('content') : null),
    avatar: av ? av.href : null, cover: cover ? cover.src : null, username, entityId,
    url: location.href.split('?')[0], aria: '',
  };
})()`;

/** 解析 FB 时间 aria-label（"Wednesday, October 28, 2026 at 11:44 AM"）→ ms */
function parseFbTimeAria(s: string): number | null {
  if (!s) return null;
  const t = Date.parse(s.replace(/ at /, ', '));
  return Number.isNaN(t) ? null : t;
}

export const facebookAccount: DeterministicExtractor = {
  platform: 'facebook',
  action: 'account',
  kind: 'cdp',
  async extract(ctx): Promise<ExtractResult> {
    const { result: r, pageUrl } = await renderAndEval(ctx.targetUrl, UA_INFO, {
      waitMs: 0,
      waitSelector: 'img[src*="scontent"]',
      screenshotPath: join(resolve(ctx.workDir), 'profile.png'),
      signal: ctx.signal,
    });
    const data = r as Record<string, unknown>;
    // 登录墙检测（2026-11-06 kafka 实测踩坑：FB 登录态过期后主页重定向到登录页，登录页文案
    // 会被当成 name/username 回传 success（name="探索你喜欢的事物" username="login"）→ hb 入库脏数据）
    if (/facebook\.com\/(login|checkpoint)/.test(pageUrl)) {
      throw new ExtractFailure('LOGIN_REQUIRED', 'FB 登录态过期（主页被重定向到登录页），请在采集浏览器重新登录 facebook');
    }
    const name = (data.name as string | null)?.trim() ?? null;
    // name 恰为「登录/Log in」= 登录按钮文案被当作者行（半渲染页面，2026-11-06 microsoft 主页实测）
    const loginWallText = /探索你喜欢的事物|log (?:in|into) facebook|sign up for facebook/i.test(name ?? '') || /登录.*Facebook/i.test(String(data.docTitle ?? '')) || /^(登录|登入|log ?in)$/i.test(name ?? '');
    if (loginWallText) {
      throw new ExtractFailure('LOGIN_REQUIRED', 'FB 登录态过期（页面渲染的是登录墙），请在采集浏览器重新登录 facebook');
    }
    if (!name) throw new ExtractFailure('SCRIPT_FAILED', '页面无 name（可能登录墙或页面结构变化）');
    // followers / friends（个人页）/ likes（主页）统一进 followerCount；个人页的 "904 friends" 也算粉丝口径
    const rawSocial = (data.socialCount as string | null) ?? null;
    const socialKind = (data.socialKind as string | null) ?? null;
    const followerCount = rawSocial ? normalizeCount(rawSocial) : null;
    return {
      ok: true,
      source: 'cdp-dom',
      data: {
        platformUserId: data.entityId ?? null,
        url: pageUrl.includes('profile.php') ? pageUrl : ctx.targetUrl,
        name,
        username: data.username ?? null,
        avatarUrl: data.avatar ?? null,
        coverUrl: data.cover ?? null,
        bio: data.bio ?? null,
        followerCount,
        followingCount: null,
        extra: { socialKind },
        collectedAt: Date.now(),
      },
    };
  },
};

/**
 * 帖子提取：三种形态统一处理
 *  a) 弹窗帖（permalink / 群组 multi_permalinks）：div[role=dialog] 内
 *  b) feed 流内的帖（groups/<gid>/posts/<id>）：按 post id 找到含该链接的 article
 *  c) reel/watch：viewer 内（og meta 常被清，靠 DOM + 视频元素）
 */
const POST_INFO = `(() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]')) og[m.getAttribute('property')] = m.getAttribute('content');
  const BS = String.fromCharCode(92); const pidMatch = location.href.match(new RegExp(BS + '/(?:posts|permalink)' + BS + '/(?:pfbid[' + BS + 'w-]+' + BS + '/)?(' + BS + 'd+)'));
  const pid = pidMatch ? pidMatch[1] : null;
  // 群组锦点帖（?multi_permalinks=<pid>）：pid 在 query 里，帖在 feed 流内（无 dialog）
  const anchorPid = pid || ((location.href.match(/[?&](?:multi_permalinks|fbpostid)=(\\d+)/) || [])[1] || null);

  // 容器定位：dialog（群组帖/弹窗帖）优先，article 兜底（feed 帖）。
  // ⚠️ 群组帖正文不在 role=article 里（article 全是评论），必须 dialog 级提取
  let root = null;
  const allDialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
  // 目标帖 dialog 的语义锚：标题为 "<作者>'s Post"（通知条/评论 dialog 标题不含此特征，2026-11-05 实测）
  root = allDialogs.find((d) => /'s Post/.test(d.querySelector('h2, h3')?.innerText || '')) || null;
  if (!root && pid) root = allDialogs.find((d) => d.innerHTML.includes(pid)) || null;
  if (!root) root = allDialogs.find((d) => d.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]')) || null;
  // 锚点帖：在 feed 内按含锚点 pid 的链接（时间戳 permalink）向上找 article——
  // 不能盲取第一个 article（可能是无关帖/通知外壳，2026-11-05 实测抓到 "push notifications" 条）
  if (!root && anchorPid) {
    // 帖内链接（时间戳/分享链）才在 article 里；页面顶部锚点链接不在——必须过滤
    const anchorLink = Array.from(document.querySelectorAll('a[href]')).find((a) => a.href.includes(anchorPid) && a.closest('div[role="article"]'));
    if (anchorLink) root = anchorLink.closest('div[role="article"]');
    // 二级：锚点帖页面上唯一的 message 元素就是目标帖正文（2026-11-05 实测 msgCount=1），向上找容器
    if (!root) {
      const msgEl = document.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
      if (msgEl) root = msgEl.closest('[aria-posinset]') || msgEl.closest('div[role="article"]') || msgEl.parentElement;
    }
  }
  if (!root) root = document.querySelector('div[role="article"]');
  // 新版主页帖（/PageName/posts/pfbid…）：正文不在 dialog 也不在 article，
  // 直接挂在带 aria-posinset 的 story 根下 —— 由 message 元素向上找（msg-ancestor）
  const msgEl0 = document.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
  if (!root && msgEl0) root = msgEl0.closest('[aria-posinset]') || msgEl0.closest('div[role="article"]') || msgEl0.parentElement;

  // 作者：优先容器内 h2/h3 链接；新版主页帖的作者链是 a[href*="/<页面名>"]，
  // 页面名从 location.href（帖子 URL）提取（/PageName/posts/…）
  const pageUser = (location.href.match(new RegExp('facebook\.com\/([^\/?&]+)')) || [])[1];
  const authorCandidates = ['h2 a[href]', 'h3 a[href]', 'a[href*="/user/"]', 'a[href*="profile.php?id="]'];
  if (pageUser && !['pages', 'groups', 'profile.php', 'photo', 'watch', 'reel', 'stories'].includes(pageUser)) authorCandidates.unshift('a[href*="/' + pageUser + '"]');
  const BAD_AUTHOR = /online\\s*status|^\\s*active\\s*$|在线状态|^\\s*活跃\\s*$/i;
  let authorEl = root ? authorCandidates.map((s2) => root.querySelector(s2)).find((a) => {
    if (!a) return false;
    const t = (a.innerText || '').trim();
    if (!t) return false;
    if (BAD_AUTHOR.test(t) || (t.includes('\\n') && t.length > 20)) return false; // 在线状态条/多行状态文本不是作者名（模板串内需双写转义）
    return true;
  }) : null;
  // 群组帖（2026-11-05 实测）：h2/首个链接常是群组名（如 "やっぱり富士山 · Join"）——
  // 作者行是作者名+时间的第二行链接，从 root 内所有 role=link 里选「非群组名/非 Join/非时间」的带文本链接
  if (root) {
    const linkTexts = Array.from(root.querySelectorAll('a[role="link"], h2 a, strong a'))
      .map((a) => ({ el: a, t: (a.innerText || '').trim(), href: a.getAttribute('href') || '' }))
      .filter((x) => x.t.length > 0 && x.t.length < 80 && !/join|group/i.test(x.t) && !/^\d/.test(x.t));
    const authorCand = linkTexts.find((x) => x.href.indexOf('profile.php') >= 0 || x.href.indexOf('/user/') >= 0) ?? linkTexts[1] ?? null;
    if (authorCand && (!authorEl || (authorEl.getAttribute('href') || '').indexOf('/groups/') >= 0)) {
      authorEl = authorCand.el;
    }
  }

  let authorHref = authorEl ? (authorEl.getAttribute('href') || '') : '';
  let authorName = authorEl ? (authorEl.innerText || '').trim() : '';
  const authorAvatar = root ? (root.querySelector('a[href*="/user/"] img, a[href*="profile.php?id="] img')?.src || null) : null;

  // reel/watch 形态：无 post 容器（dialog/article 全 0），作者名在
  // [aria-label="<名字>., see owner profile"] 或带文本的 profile 链接（2026-11-03 实测）
  if (!authorName) {
    const ownerAria = Array.from(document.querySelectorAll('[aria-label]')).find((e) => /,\s*see owner profile/i.test(e.getAttribute('aria-label') || ''));
    if (ownerAria) {
      authorName = (ownerAria.getAttribute('aria-label') || '').replace(/,\s*see owner profile.*$/i, '').trim();
      const a = ownerAria.closest('a') || (ownerAria.tagName === 'A' ? ownerAria : null);
      if (a) authorHref = a.getAttribute('href') || '';
    }
  }
  if (!authorName) {
    const pl = Array.from(document.querySelectorAll('a[href*="profile.php"], a[href^="/user/"]'))
      .find((a) => { const t = (a.innerText || '').trim(); return t.length > 0 && t.length < 80 && !/^(unread|notifications)/i.test(t); });
    if (pl) { authorName = (pl.innerText || '').trim(); authorHref = pl.getAttribute('href') || ''; }
  }

  // 帖子标题：容器内 h2（群组帖是 "<作者>'s Post"）
  const postTitle = root ? (root.querySelector('h2')?.innerText || '').trim() : '';

  let msg = root ? (root.querySelector('div[data-ad-preview="message"], [data-ad-comet-preview="message"]')?.innerText || '').trim() : '';
  // 群组帖（2026-11-05 直链实测）：正文不在 message 元素，是翻译引言框里的 span[dir=auto]
  // （例："2026.11.2 Fujisaki Taniguchi Port"）。⚠️ 只能在 root 内找——document 级兜底曾抓到通知条文本
  if (!msg && root) {
    const autoSpans = Array.from(root.querySelectorAll('span[dir="auto"]'))
      // 可见性过滤：FB 在 dialog 里埋大量隐藏混淆/token span（反爬），不可见的全排掉（2026-11-05 实测）
      .filter((s2) => s2.offsetParent !== null && s2.getBoundingClientRect().width > 0)
      .map((s2) => (s2.innerText || '').trim())
      .filter((t) => t.length > 15 && t.length < 2000 && !/^\\d+$/.test(t) && !t.includes('\u034F') && !/^[A-Za-z0-9+/=]{30,}$/.test(t) && t.replace(/\u034F/g, '').length > t.length * 0.5 && !/see original|rate this translation|see translation/i.test(t));
    msg = autoSpans.sort((a, b) => b.length - a.length)[0] || '';
  }
  // reel/watch：容器全 0，caption 在长文本 span[dir=auto] 里（2026-11-03 实测；保持 document 级但排除通知条特征）
  if (!msg) {
    const capSpan = Array.from(document.querySelectorAll('span[dir="auto"]')).map((s2) => (s2.innerText || '').trim())
      .find((t) => t.length > 15 && t.length < 2000 && !/^\d+$/.test(t) && !/see owner profile/i.test(t) && !/notifications|turn on/i.test(t));
    if (capSpan) msg = capSpan;
  }
  const imgs = root ? Array.from(root.querySelectorAll('img[src*="scontent"]')).map((i) => ({ src: i.src, w: i.getBoundingClientRect().width || i.naturalWidth || 0 })) : [];
  // 头像：作者链接邻域（祖先 3 层内）尺寸 20~120px 的 scontent 图；兑底 root 内 <=60px 小图（2026-11-11 个人主页帖实测头像在作者行邻域）
  let avatarImg = null;
  if (authorEl) {
    let scope = authorEl.parentElement;
    for (let k = 0; k < 3 && scope && !avatarImg; k++) {
      const cand = Array.from(scope.querySelectorAll('img[src*="scontent"]')).map((i) => ({ src: i.src, w: i.getBoundingClientRect().width || i.naturalWidth || 0 })).find((i) => i.w === 0 || (i.w > 20 && i.w <= 120));
      if (cand) { avatarImg = cand; break; }
      scope = scope.parentElement;
    }
  }
  if (!avatarImg) { avatarImg = imgs[0] || null; } // root 内第一个 scontent 图（作者行在 DOM 前部，headless 下尺寸常为 0 不限尺寸）
  if (!avatarImg && pageUser) {
    const uav = Array.from(document.querySelectorAll('a[href*="/' + pageUser + '"] img[src*="scontent"]')).map((i) => ({ src: i.src, w: i.getBoundingClientRect().width || i.naturalWidth || 0 })).find((i) => i.w === 0 || (i.w > 20 && i.w <= 200));
    if (uav) { avatarImg = uav; } // 作者名链接内包的图（头像链接结构：a[href=主页]>img，名字链接纯文本不命中）
  }
  if (!avatarImg) {
    // 背景图式头像（FB 新版常见）：作者名链接邻域内 background-image 抽 scontent url
    const scopes2 = authorEl ? [authorEl.closest('div'), authorEl.closest('div') && authorEl.closest('div').parentElement, authorEl.parentElement].filter(Boolean) : [];
    for (const sc of scopes2) {
      const bg = Array.from(sc.querySelectorAll('div[style*="background"]')).map((dv) => { const m2 = (dv.getAttribute('style') || '').match(/url\\(([^)]+)\\)/); return m2 && /scontent/.test(m2[1]) ? m2[1].replace(/&amp;/g, '&').replace(/^['"]|['"]$/g, '') : null; }).find(Boolean);
      if (bg) { avatarImg = { src: bg, w: 0 }; break; }
    }
  }
  const debugAuthor = avatarImg ? null : (authorEl ? String(authorEl.closest('div') && authorEl.closest('div').parentElement ? authorEl.closest('div').parentElement.outerHTML.slice(0, 1500) : '').slice(0, 1500) : 'NO_AUTHOR_EL');
  const postImgs = imgs.filter((i) => i !== avatarImg && !i.src.includes('static') && (i.w === 0 || i.w > 100)).map((i) => i.src);
  // reel/watch 形态 root 为 null → 互动 aria 在 viewer 容器（无 dialog/article）里，回退 document 级收集
  const ariaScope = root || document;
  const aria = Array.from(ariaScope.querySelectorAll('[aria-label]')).map((e) => e.getAttribute('aria-label')).join('|').slice(0, 3000);
  // 发布时间：帖子链接的 aria-label（"Wednesday, October 28, 2026 at 11:44 AM"）；无 abbr[data-utime] 的形态靠它；
  // root 内找不到时 document 级兑底（2026-11-11 个人主页帖实测：时间链接可能不在 root 容器内）
  const timeAria = (root ? Array.from(root.querySelectorAll('a[aria-label]')) : []).map((a) => a.getAttribute('aria-label') || '').find((l) => /(20\\d\\d)/.test(l) && /(at|AM|PM)/.test(l))
    || Array.from(document.querySelectorAll('a[aria-label]')).map((a) => a.getAttribute('aria-label') || '').find((l) => /(20\d\d)/.test(l) && /(at|AM|PM)/.test(l));
  const utime = (root && root.querySelector('abbr[data-utime]')?.getAttribute('data-utime')) || document.querySelector('abbr[data-utime]')?.getAttribute('data-utime') || null;
  // 视频四路兜底（2026-11-05 形态全覆盖）：root video → document video（reel/watch 无 root）
  // → og:video（photo/watch 常有 og meta）→ blob 不可直取时留 poster 由下载器处理
  const videoEl = (root && root.querySelector('video')) || document.querySelector('video');
  const video = (videoEl && videoEl.src && !videoEl.src.startsWith('blob:')) ? videoEl.src : ((og['og:video:url'] || og['og:video'] || null));
  const videoCover = (videoEl && videoEl.getAttribute('poster')) || og['og:image'] || null;
  // live 判定：viewer 页存在 LIVE 标识 / og 标题带 live（2026-11-05）
  const isLive = /live|正在直播|直播中/i.test(root ? root.innerText : document.body.innerText.slice(0, 3000)) && Boolean(videoEl);

  return {
    pid, ogDesc: og['og:description'] || null, ogImage: og['og:image'] || null, ogTitle: og['og:title'] || null,
    docTitle: document.title,
    msg: msg || og['og:description'] || null,
    postTitle, authorHref, authorName, authorAvatar,
    postImgs: Array.from(new Set(postImgs)).slice(0, 10), aria, utime, timeAria, video, videoCover, isLive, hasVideoElement: Boolean(videoEl), docTitle: document.title, url: location.href, debugAuthor,
  };
})()`;

export const facebookPost: DeterministicExtractor = {
  platform: 'facebook',
  action: 'post',
  kind: 'cdp',
  async extract(ctx): Promise<ExtractResult> {
    // 等正文消息元素出现（[data-ad-preview=message] 是主帖正文的可靠信号，
    // 比 dialog/article 早 2~3s；goto domcontentloaded 后通常 <1.5s 即出现）
    let lastHtml: string | undefined;
    const { result: r, pageUrl } = await renderAndEval(ctx.targetUrl, POST_INFO, {
      waitMs: 0,
      waitSelector: '[data-ad-preview="message"], [data-ad-comet-preview="message"], video[src]',
      // 锚点帖在群组 feed 里可能沉底：滚动 4 屏触发懒加载后回顶（2026-11-06 实测首屏无锚点帖时作者全空）
      preScroll: 4,
      screenshotPath: join(resolve(ctx.workDir), 'post.png'),
      signal: ctx.signal,
      captureHtml: (h) => { lastHtml = h; },
    });
    const d = r as Record<string, unknown>;
    const postId =
      /(?:multi_permalinks|story_fbid)=(\d+)/.exec(ctx.targetUrl)?.[1] ??
      /\/(?:posts|permalink)\/(?:pfbid[\w-]+\/)?(\d+)/.exec(ctx.targetUrl)?.[1] ??
      /\/(?:posts|permalink)\/(pfbid[\w-]+)/.exec(ctx.targetUrl)?.[1] ??
      (d.pid as string | null) ??
      null;
    const aria = String(d.aria ?? '') + '|' + String(d.timeAria ?? '');
    const counts = extractCountsFromAria(aria, [
      { key: 'likeCount', patterns: [/([\d.,]+\s*[KMB万千万]?)\s*(?:赞|Like)/i, /Like,\s*([\d.,]+\s*[KMB万千万]?)\s*reactions?/i] },
      { key: 'commentCount', patterns: [/([\d.,]+\s*[KMB万千万]?)\s*(?:条评论|评论|comments?)/i, /Comments?,\s*([\d.,]+\s*[KMB万千万]?)/i] },
      { key: 'shareCount', patterns: [/([\d.,]+\s*[KMB万千万]?)\s*(?:次分享|分享|shares?)/i, /Shares?,\s*([\d.,]+\s*[KMB万千万]?)/i] },
    ]);
    const likePeople = /Like:\s*([\d.,]+\s*[KMB万千万]?)\s*people/i.exec(aria);
    if (likePeople && !counts.likeCount) counts.likeCount = normalizeCount(likePeople[1]);
    const authorHref = String(d.authorHref ?? '');
    const postTitleRaw = (d.postTitle as string | null) ?? null;
    const postTitle = postTitleRaw;
    // 作者名：作者链接文本 → 群组帖标题 "<作者>'s Post" → document.title 前缀
    let authorName = (d.authorName as string | null) ?? null;
    if (authorName && (/online\s*status|^\s*active\s*$/i.test(authorName) || /在线状态|^\s*活跃\s*$/.test(authorName))) authorName = null; // 状态条文本不是作者名，走兑底
    if (!authorName) {
      const strip = /^(.+?)'s Post$/.exec(postTitleRaw ?? '');
      if (strip?.[1]) authorName = strip[1].trim();
    }
    if (!authorName) {
      const docTitle = String(d.docTitle ?? '');
      const m = /^\(\d+\)\s*([^|]+?)\s*\|/.exec(docTitle);
      authorName = m?.[1]?.trim() ?? null;
    }
    if (!authorName) throw new ExtractFailure('SCRIPT_FAILED', '未取到作者名（页面结构变化）', lastHtml);

    const text = (d.msg as string | null) ?? null;
    // 形态全覆盖判定（2026-11-05）：URL 形态优先，回退内容判定
    const u = ctx.targetUrl;
    const postType =
      (/\/reel\//.test(u) ? 'reel'
        : /\/watch\/?\?v=|\/watch\/\d+/.test(u) ? 'watch'
        : /\/live/.test(u) || d.isLive ? 'live'
        : /\/videos\//.test(u) ? 'video'
        : (d.postImgs as string[] | undefined)?.length ? 'photo'
        : d.video || d.hasVideoElement ? 'video'
        : 'text');
    if (!postTitle && !text && !d.video && postType === 'text') throw new ExtractFailure('SCRIPT_FAILED', '未取到帖子标题或正文', lastHtml);

    return {
      ok: true,
      source: 'cdp-dom',
      data: {
        platformPostId: postId,
        url: ctx.targetUrl.split('?')[0] ?? ctx.targetUrl,
        title: postTitle,
        text,
        author: {
          url: authorHref ? (authorHref.startsWith('http') ? authorHref.split('?')[0] : `https://www.facebook.com${authorHref.split('?')[0]}`) : null,
          username: authorHref ? ((authorHref.split('?')[0] ?? '').split('/').pop() ?? null) : null,          name: authorName,
          avatarUrl: d.authorAvatar ?? null,
          debugAuthor: (d as Record<string, unknown>).debugAuthor ?? null,
        },
        metrics: {
          likeCount: counts.likeCount,
          commentCount: counts.commentCount,
          shareCount: counts.shareCount,
          repostCount: null,
          viewCount: null,
        },
        publishedAt: d.utime ? Number(d.utime) * 1000 : parseFbTimeAria(String(d.timeAria ?? '')),
        collectedAt: Date.now(),
        media: {
          images: (d.postImgs as string[] | undefined)?.length ? (d.postImgs as string[]) : null,
          videos: d.video ? [{ url: String(d.video), coverUrl: (d.videoCover as string | null) ?? null }] : null,
          links: null,
        },
        extra: { form: postType, postType, isLive: Boolean(d.isLive), needsVideoDownload: Boolean(d.video || d.hasVideoElement) },
      },
    };
  },
};
