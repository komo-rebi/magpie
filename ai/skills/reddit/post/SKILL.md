# Reddit 帖子采集 skill

description: 采集 Reddit 帖子：标题/正文/作者/版块/投票数/评论数/发布时间/链接，产出 PostSchema JSON

## 适用目标

- `reddit.com/r/<sub>/comments/<id>/<slug>/`
- `reddit.com/r/<sub>/comments/<id>/`（无 slug 也可）
- 跨版块短链 `redd.it/<id>`
- **首选 JSON 通道**：原 URL 加 `.json` 后缀（`.../comments/<id>/<slug>.json`）——公开、结构化、零 DOM

## 执行流程

1. `browser_navigate` 打开 `原URL.json`（确保以 .json 结尾）。
2. 返回的是数组 `[帖子listing, 评论listing]`——`browser_evaluate` 一次 `JSON.parse` 提取。
3. `browser_screenshot` 截图；`write` 写 `result.json`。

## 提取规则（JSON 字段映射）

```js
() => {
  const arr = JSON.parse(document.body.innerText);
  const post = arr[0].data.children[0].data;
  return {
    title: post.title,
    selftext: post.selftext ?? null,          // 正文（md 格式）
    author: post.author,                       // "u_<name>" 的 name 部分
    subreddit: post.subreddit_name_prefixed,   // "r/aww"
    ups: post.ups, upsRatio: post.upvote_ratio,
    numComments: post.num_comments,
    createdUtc: post.created_utc,              // Unix 秒
    url: post.url,                             // 帖子外链或媒体
    isVideo: post.is_video ?? false,
    mediaUrl: post.secure_media?.reddit_video?.fallback_url ?? null,
    preview: post.preview?.images?.[0]?.source?.url ?? null,   // 帖子图片
    gallery: (post.media_metadata ? Object.values(post.media_metadata) : [])
      .filter((m) => m.status === 'valid' && m.e === 'Image').map((m) => ('https://preview.redd.it/' + m.id + '.png')),
    crosspost: post.crosspost_parent_list?.[0]?.title ?? null,
  };
}
```

## 字段口径

- **title**：帖子标题（Reddit 必有）。
- **text**：selftext 正文。
- **author**：`name` → name=用户名，url=`https://www.reddit.com/user/<name>`；`[deleted]` 作者 → 保留文本但 author.name 写 "[deleted]"。
- **platformPostId**：帖子 id（t3_ 前缀去掉，纯 base36 id）。
- **url**：原帖 URL（规范 `reddit.com/r/<sub>/comments/<id>`）。
- **metrics**：`ups → likeCount`（Reddit 是 upvote）、`numComments → commentCount`；`upvote_ratio` 放 extra。
- **publishedAt**：`created_utc × 1000`。
- **media.images**：preview.source.url（&amp; 解码）+ gallery 图组。
- **media.videos**：is_video 时 reddit_video.fallback_url（**mp4 直链**，可直接下载，标记 needsVideoDownload）。
- **extra**：subreddit / upvoteRatio / isVideo / crosspostTitle。

## 约束与失败

- **2~3 次工具调用即完成**（JSON 通道效率最高）。
- 限流 429 → `RATE_LIMITED`；403/404（删帖/私密版块）→ `NOT_FOUND`；quarantined 版块 → `ACCESS_DENIED`。
