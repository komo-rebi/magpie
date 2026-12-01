# Facebook 帖子采集 skill

description: 采集 Facebook 单条帖子：正文/作者/媒体/互动量/发布时间，产出 PostSchema JSON

## 适用目标

- permalink：`facebook.com/<page>/posts/<id>`、`permalink.php?story_fbid=`
- watch/reel：`facebook.com/watch/?v=<id>`、`facebook.com/reel/<id>`
- 分享链接（最终重定向到上述形态）

## 执行流程

1. `browser_navigate` 打开目标 URL。
2. 若重定向到 `/login` 或出现登录弹窗 → 写失败结果 `LOGIN_REQUIRED`，结束。
3. 若页面提示「内容不可用/此内容目前已无法查看」→ `NOT_FOUND`。
4. 用 `browser_snapshot` 看清结构，再用 `browser_evaluate` 精确提取（**优先 evaluate，snapshot 只用来定位**）。
5. `browser_screenshot` 截图 1 张。
6. `write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

FB DOM 类名是哈希化的，**用语义属性选择器**，不要用类名：

```js
() => {
  const q = (sel) => document.querySelector(sel);
  const text = (sel) => q(sel)?.textContent?.trim() ?? null;
  const article = q('div[role="article"], article');
  const msg = article?.querySelector('div[data-ad-preview="message"], [data-ad-comet-preview="message"]');
  const authorLink = article?.querySelector('a[href*="/user/"], a[href*="/pages/"], h2 a, h4 a')?.getAttribute('href');
  const img = [...(article?.querySelectorAll('img[src*="scontent"]') ?? [])]
    .map((i) => i.src).filter((s) => !s.includes('safe_image'));
  const time = article?.querySelector('abbr[data-utime], abbr')?.getAttribute('data-utime');
  const ariaTexts = [...(article?.querySelectorAll('[aria-label]') ?? [])]
    .map((e) => e.getAttribute('aria-label')).join('|');
  return {
    text: msg?.innerText?.trim() ?? null,
    authorHref: authorLink,
    authorName: text('h2 a, h4 a, strong span'),
    images: [...new Set(img)],
    utime: time ? Number(time) : null,
    ariaLabels: ariaTexts.slice(0, 2000),
  };
}
```

- **作者**：链接相对路径补全为 `https://www.facebook.com/...`；作者名取文章头部链接文本。
- **互动量**：`ariaLabels` 里找 `赞：N`、`N 条评论`、`N 次分享`、`Like · Comment` 等，正则归一；"1.2K"→1200、万/千乘系数。
- **发布时间**：`data-utime` 是秒 → ×1000 得毫秒；没有就用 `browser_evaluate` 从 `aria-label`（如 "2026年10月20日 18:30"）解析；仍无则省略 publishedAt。
- **媒体**：视频页通常有 `video` 元素或 og:video:url（`browser_evaluate` 读 `document.querySelector('meta[property="og:video:url"]')?.content`）。
- **正文为空**：纯图/纯视频帖 text 可为 null，但必须留 author 与 collectedAt。
- **collectedAt**：`Date.now()`。

## 常规帖 / 群组帖专项（含 multi_permalinks）

群组帖 URL 形如 `groups/<gid>/?multi_permalinks=<pid>`：打开后两种形态——
- **dialog 弹窗**（div[role="dialog"]，标题 "X's Post"）→ article 在 dialog 内部，优先在 dialog 里找；
- **feed 锚点帖**（无 dialog，2026-11-05 实测）：目标帖直接渲染在 feed 流里，页面上唯一的 message 元素就是目标帖正文。

⚠️ **绝不许盲取第一个 `div[role="article"]`**——锚点帖页面第一个 article 常是通知条/无关帖（实测抓到 "Your push notifications are off"）。

锚点帖正确容器定位（先 dialog，后 message 向上，再帖内链接）：

```js
() => {
  const anchorPid = (location.href.match(/[?&](?:multi_permalinks|fbpostid)=(\d+)/) || [])[1] || null;
  // ① dialog 弹窗形态。⚠️ 页面常有多个 dialog（通知提示条也是 dialog！）——
  //    必须选「含 message 元素」或「含锚点 pid」的那个，第一个常是通知条（实测标题 "Your push notifications are off"）
  const dialogs = [...document.querySelectorAll('div[role="dialog"]')];
  const postDialog = dialogs.find((d) => d.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]')) ?? (anchorPid ? dialogs.find((d) => d.innerHTML.includes(anchorPid)) : null);
  let art = postDialog ? postDialog.querySelector('div[role="article"]') : null;
  // ② feed 锚点帖：唯一的 message 元素即目标帖正文，向上找容器
  if (!art && anchorPid) {
    const msgEl = document.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
    art = msgEl?.closest('[aria-posinset]') ?? msgEl?.closest('div[role="article"]') ?? null;
  }
  // ③ 帖内含 pid 的链接（时间戳/分享链）向上找；页面顶部锚点链接不在 article 内，必须过滤
  if (!art && anchorPid) {
    const link = [...document.querySelectorAll('a[href]')].find((a) => a.href.includes(anchorPid) && a.closest('div[role="article"]'));
    art = link?.closest('div[role="article"]') ?? null;
  }
  // ④ 兕底（非锚点页才安全）
  if (!art) art = document.querySelector('div[role="article"]');

  const authorLink = art?.querySelector('h2 a, h3 a, a[role="link"]');
  const img = [...(art?.querySelectorAll('img[src*="scontent"]') ?? [])]
    .map((i) => ({ src: i.src, alt: i.alt ?? '', w: i.naturalWidth || i.width || 0 }));
  // 头像：作者行附近的小尺寸圆/方图（/s32x32/ /p40x40/ /p50x50/ 路径特征）；帖子图片是大图
  const avatar = img.find((i) => /s3[0-9]x3[0-9]|s4[0-9]x4[0-9]|s5[0-9]x5[0-9]|p3[0-9]x3[0-9]|p4[0-9]x4[0-9]|p5[0-9]x5[0-9]|/.test(i.src)) ?? img.find((i) => i.w > 0 && i.w <= 60);
  const postImgs = img.filter((i) => i !== avatar && !i.src.includes('static') && (i.w === 0 || i.w > 100));
  return {
    text: art?.querySelector('div[data-ad-preview="message"], [data-ad-comet-preview="message"]')?.innerText?.trim() ?? null,
    authorUrl: authorLink?.href ?? null,
    authorName: authorLink?.textContent?.trim() ?? null,
    authorAvatar: avatar?.src ?? null,
    images: postImgs.map((i) => i.src),
    videoSrc: art?.querySelector('video')?.src ?? null,
    utime: art?.querySelector('abbr[data-utime]')?.getAttribute('data-utime') ?? null,
    ariaLabels: [...(art?.querySelectorAll('[aria-label]') ?? [])].map((e) => e.getAttribute('aria-label')).filter(Boolean).slice(0, 15),
  };
}
```

- **username**：作者名旁边或 hover 卡片里的 handle（facebook.com/<username> 形式的主页链接路径）；群组帖作者常为 `profile.php?id=` 或 `/groups/<gid>/user/<id>` 数字型，此时 username 省略（null），不要编造。
- **头像 avatarUrl**：作者行的小图（群组帖头像可能是发帖群组的方形图标，同样是有效头像来源）；必须是完整 http(s) URL，拿不到写 null，**禁止空字符串**；不进 media.images。
- **标题 title**：FB 帖子多数无标题，为 null 即可；分享链接帖可能有标题。
- **互动量**：ariaLabels 里解析「赞/Like」「评论/Comment」「分享/Share」「浏览/views」，归一 K/万；repostCount 仅 X 类平台有，FB 留 null。
- **图片 media.images**：必须是**可直接加载的图片文件 URL**（img[src]，特征 scontent.xx.fbcdn.net 或 og:image）；**禁止存 photo/?fbid= 相册页路由**（那是页面地址不是图片，无法 <img> 显示）——agent 若只拿到 photo 页 URL，用 evaluate 从 img 元素取 src，或打开该 photo 页读 og:image；photo 页 URL 可进 extra.photoPages 备查。
- **视频 media.videos**：video 元素 src 或 og:video:url；封面 og:image 放 media.videos[].coverUrl。直播中/回放的 m3u8/dash 流也接受（能播就行）；实在拿不到流地址就省略 videos，但要在 extra.note 说明。
- **时间管理**：沿用「6 次工具调用内、先写保底」规则。

## Reel / 视频帖专项

Reel 页面是重视频形态，按以下顺序快速提取（og meta 最可靠）：

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]'))
    og[m.getAttribute('property')] = m.getAttribute('content');
  return {
    ogTitle: og['og:title'] ?? null,        // 通常形如 "作者名 - 视频标题"
    ogDesc: og['og:description'] ?? null,   // 描述文本（常可当 text）
    ogUrl: og['og:url'] ?? null,            // 帖子真实 URL
    ogImage: og['og:image'] ?? null,        // 封面图
    ogVideo: og['og:video:url'] ?? null,    // 视频
    videoSrc: document.querySelector('video')?.src ?? null,
    utime: document.querySelector('abbr[data-utime]')?.getAttribute('data-utime') ?? null,
    ariaLabels: [...document.querySelectorAll('[aria-label]')]
      .map((e) => e.getAttribute('aria-label')).filter((s) => s && /赞|评论|分享|Like|Comment|Share/.test(s)).slice(0, 10),
  };
}
```

- **作者**：og:title 按 " - " 或 " | " 切分取首段作为 name；author.url 取 og:url（无则用帖子 URL）。
- **text**：ogDesc 非空就用它。
- **media.videos**：ogVideo 或 videoSrc；media.images 用 ogImage 作封面（coverUrl）。
- **publishedAt**：utime 存在则 ×1000；否则省略。

## 时间管理（硬性要求）

- 最多 6 次工具调用内完成；**先写一版 result.json 保底**（og 提取的字段就够），之后再决定是否补充。
- 绝不允许不写 result.json 就结束；提取不到的字段省略，不要反复试探。
- 一次 evaluate 尽量拿全所需字段，不要为单个字段多次调用。
- **视频帖（含 reel/watch/live/任何 video 元素）必须在 extra 里写 "needsVideoDownload": true**——引擎会据此用 yt-dlp 下载视频源文件；同时尽量把封面图 URL 写进 extra.videoCoverUrl。

## 反爬与风控注意

- 不要在会话里打开 5 个以上页面；单帖一次导航完成。
- 若被要求「检查浏览器/安全验证」→ 写 `{"error":{"code":"RATE_LIMITED","message":"checkpoint"}}`。
- 提取不到任何字段且 DOM 明显改版（无 role=article）→ `PLATFORM_CHANGED`，platformChanged: true。
