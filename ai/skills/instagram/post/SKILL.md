# Instagram 帖子采集 skill（需登录态）

description: 采集 Instagram 帖子/Reel：文案/作者/图片/视频封面/点赞评论数/发布时间，产出 PostSchema JSON

## 登录前提

专用 Chrome 已登录 IG；登录墙 → `LOGIN_REQUIRED`。

## 适用目标

- 图片帖：`instagram.com/p/<shortcode>/`
- Reel：`instagram.com/reel/<shortcode>/`
- 多图轮播：同 /p/ 形态

## 执行流程

1. `browser_navigate` 打开帖子 URL。
2. og meta 先行（匿名也可读：og:title/og:description(caption 截断)/og:image）；登录态下补 DOM（完整 caption、互动数）。
3. `browser_screenshot`；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]'))
    og[m.getAttribute('property')] = m.getAttribute('content');
  const article = document.querySelector('article') ?? document;
  // 作者行：文章头部 a[href*="/"] 带 img 的
  const authorLink = article.querySelector('header a[href^="/"]')?.getAttribute('href') ?? null;
  const authorName = article.querySelector('header h2, header span>a')?.innerText?.trim() ?? null;
  // caption：完整文案在 "more" 展开区
  const caption = article.querySelector('h1 + div, div[data-testid="post-comment-root"]')?.innerText?.trim() ?? og['og:description'] ?? null;
  // 媒体：轮播图/视频
  const images = [...article.querySelectorAll('img[src*="scontent"]')].map((i) => i.src).filter((s) => !s.includes('profile_pic') && !s.includes('s150x150'));
  const video = article.querySelector('video')?.src ?? null;
  // 互动：aria-label "X likes"/"X, Y likes"
  const likesM = [...article.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).join('|').match(/([\d.,]+[KM]?)\s*likes?/i)?.[1] ?? null;
  const timeEl = article.querySelector('time')?.getAttribute('datetime') ?? article.querySelector('time')?.getAttribute('title') ?? null;
  return { ogTitle: og['og:title'], ogDesc: og['og:description'], ogImage: og['og:image'],
    authorLink, authorName, caption: (caption ?? '').slice(0, 2000), images: [...new Set(images)].slice(0, 10),
    videoSrc: video, likesM, timeEl, url: location.href };
}
```

## 字段口径

- **text**：caption 完整文案（og:description 是截断版，登录态 DOM 拿全文）。
- **title**：Ins 无标题，省略。
- **author**：authorLink 补全 `https://www.instagram.com<authorLink>` → name=作者名，username=路径；avatar 尽量带回。
- **platformPostId**：shortcode（/p/<shortcode>/ 的 shortcode）。
- **metrics**：likeCount（likesM 归一）；评论数要展开评论才可见，省略；viewCount（Reel 播放数 aria "X plays"）可选。
- **publishedAt**：time datetime ISO → 毫秒；title 属性（"January 1, 2025"）→ Date.parse。
- **media.images**：轮播全部图（去重、排除头像小图）。
- **media.videos**：video src（Ins 的 video src 常是分片 blob——blob:开头**不能下载**，改存 extra.videoPageUrl=原帖 URL 并标记 needsVideoDownload，yt-dlp 支持 Instagram）。
- **extra**：isReel / location（帖子定位）。

## 约束与失败

- 最多 6 次工具调用；先写保底（og meta）。
- 帖子删除 → `NOT_FOUND`；私密账号帖子 → `ACCESS_DENIED`；限流 → `RATE_LIMITED`。
