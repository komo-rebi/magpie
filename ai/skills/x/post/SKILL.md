# X (Twitter) 帖子采集 skill（需登录态）

description: 采集 X 单条推文：文本/作者/媒体图视频/互动数/发布时间/引用数，产出 PostSchema JSON，视频帖标记 needsVideoDownload

## 登录前提

专用 Chrome 已登录 X；登录墙 → `LOGIN_REQUIRED`。

## 适用目标

- `x.com/<user>/status/<id>`、`twitter.com/<user>/status/<id>`
- 纯 ID 短链 `x.com/i/status/<id>`

## 执行流程

1. `browser_navigate` 打开推文 URL，关闭登录弹窗。
2. 推文主体在 `[data-testid="tweetText"]`，作者行、时间、互动按钮均有 data-testid——`browser_evaluate` 提取。
3. `browser_screenshot`；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const article = document.querySelector('article[data-testid="tweet"]') ?? document;
  const text = article.querySelector('[data-testid="tweetText"]')?.innerText?.trim() ?? null;
  // 作者：推文头部（头像旁的名字与 handle）
  const userLink = article.querySelector('a[href*="/status/"] time')?.closest('a')?.previousElementSibling?.querySelector('a[href^="/"]')
    ?? article.querySelector('div[data-testid="User-Name"] a')?.getAttribute('href');
  const userNameBlock = article.querySelector('div[data-testid="User-Name"]')?.innerText?.split('\n') ?? [];
  // 互动按钮组：reply/retweet/like/views（data-testid 稳定）
  const stat = (tid) => article.querySelector(`[data-testid="${tid}"]`)?.parentElement?.innerText?.trim() ?? null;
  const time = article.querySelector('time')?.getAttribute('datetime') ?? null;   // ISO
  const imgs = [...article.querySelectorAll('img[src*="pbs.twimg.com/media"]')].map((i) => i.src.split('?')[0]);
  const video = article.querySelector('video')?.src ?? null;   // 常为 blob
  return {
    text, userNameBlock, userLink,
    reply: stat('reply'), retweet: stat('retweet'), like: stat('like'), views: stat('views'),
    time, imgs: [...new Set(imgs)], videoBlob: video, url: location.href,
  };
}
```

## 字段口径

- **text**：tweetText 全文（X 无标题）。
- **author**：userNameBlock[0]=显示名 → name；handle 从 userLink 路径取 → username；url=`https://x.com<userLink 路径>`；avatar 从 UserAvatar img。
- **platformPostId**：URL 的 status/<id> 数字。
- **metrics**：`like → likeCount`、`retweet → repostCount`（X 特有，转推）、`reply → commentCount`、`views → viewCount`；文本归一（"1.2K"→1200）。
- **publishedAt**：time datetime ISO → 毫秒。
- **media.images**：pbs.twimg.com/media 直链（`?format=jpg&name=large` 补参数得大图；存原始 img src 即可）。
- **media.videos**：video src 是 **blob:（MSE 流，不可下载）**→ 省略 media.videos，**标记 needsVideoDownload: true**（yt-dlp 支持 X 视频，下载走引擎）。
- **extra**：quoteCount（引用）/ isRetweet（文本以 "RT @" 开头）/ isReply（URL 含回复上下文）。

## 约束与失败

- 最多 6 次工具调用；先写保底（text/author/time 一轮就有）。
- 删除推文/账号封禁 → `NOT_FOUND`；年龄限制/敏感内容确认弹窗 → 点接受后继续，无法过 → `ACCESS_DENIED`。
