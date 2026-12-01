# Threads 帖子采集 skill

description: 采集 Threads 单帖：文本/作者/图片/互动数/发布时间，产出 PostSchema JSON

## 登录前提

公开帖匿名可看（og meta 可用）；登录态来自 IG（互通）。

## 适用目标

- `threads.net/@<user>/post/<shortcode>`
- `threads.net/t/<shortcode>`（短形态，会重定向）

## 执行流程

1. `browser_navigate` 打开帖子 URL。
2. og meta（og:description=帖子文本）+ DOM（作者/图片/互动）。
3. `browser_screenshot`；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]'))
    og[m.getAttribute('property')] = m.getAttribute('content');
  const article = document.querySelector('article') ?? document.body;
  const text = article.querySelector('div[class*="Text"]')?.innerText?.trim() ?? og['og:description'] ?? null;
  const authorLink = article.querySelector('a[href*="@"]')?.getAttribute('href') ?? null;
  const authorName = authorLink?.split('/@')[1]?.split('?')[0] ?? og['og:title'] ?? null;
  const images = [...article.querySelectorAll('img[src*="scontent"]')].map((i) => i.src).filter((s) => !s.includes('s150x150'));
  const video = article.querySelector('video')?.src ?? null;
  const time = article.querySelector('time')?.getAttribute('datetime') ?? null;
  // 互动：赞/回复计数（aria-label 或文本）
  const text2 = article.innerText.slice(0, 2000);
  const likesM = text2.match(/([\d.,]+[KM]?)\s*(?:likes|赞)/i)?.[1] ?? null;
  const repliesM = text2.match(/([\d.,]+[KM]?)\s*(?:replies|回复)/i)?.[1] ?? null;
  return { ogDesc: og['og:description'], text: (text ?? '').slice(0, 2000), authorLink, authorName,
    images: [...new Set(images)].slice(0, 10), videoSrc: video, time, likesM, repliesM, url: location.href };
}
```

## 字段口径

- **text**：帖子文本（Threads 主形态是文本）。
- **title**：无，省略。
- **author**：handle 从 authorLink/@后缀取；url=`https://www.threads.net/@<handle>`；avatar 尽量带回。
- **platformPostId**：URL 的 post/<shortcode> shortcode。
- **metrics**：`likesM → likeCount`、`repliesM → commentCount`；转推/播放 Threads 无。
- **publishedAt**：time datetime ISO → 毫秒；相对时间（"2h"）换算。
- **media.images**：帖内图（Threads 也支持多图）。
- **extra**：isRepost。

## 约束与失败

- 最多 5 次工具调用；og meta 保底。
- 帖子删除 → `NOT_FOUND`；私密账号帖 → `ACCESS_DENIED`。
