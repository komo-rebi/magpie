# YouTube 视频采集 skill

description: 采集 YouTube 单视频：标题/描述/频道/封面/时长/观看点赞数/发布时间，产出 PostSchema JSON，并标记 needsVideoDownload

## 适用目标

- `youtube.com/watch?v=<id>`、`youtu.be/<id>`
- `youtube.com/shorts/<id>`（Shorts，同通道）
- 直播回放 `youtube.com/live/<id>`

## 执行流程

1. `browser_navigate` 打开视频 URL。
2. 视频数据全在 `ytInitialPlayerResponse`（videoDetails）+ `ytInitialData` 里——`browser_evaluate` 一次拿全。
3. `browser_screenshot` 截图 1 张；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const pr = window.ytInitialPlayerResponse ?? {};
  const vd = pr.videoDetails ?? {};
  const mf = pr.microformat?.playerMicroformatRenderer ?? {};
  return {
    title: vd.title ?? null,
    desc: (vd.shortDescription ?? '').slice(0, 2000) || null,
    channelId: vd.channelId ?? null,
    channelName: vd.author ?? null,
    viewCount: Number(vd.viewCount ?? 0) || null,
    lengthSec: Number(vd.lengthSeconds ?? 0) || null,
    cover: (mf.thumbnail?.thumbnails ?? []).at(-1)?.url
      ?? document.querySelector('img.ytCinematicContainerViewModelBackgroundImage, ytd-thumbnail img')?.src ?? null,
    publishDate: mf.publishDate ?? mf.uploadDate ?? null,   // "2024-05-01T..." ISO
    likesM: (JSON.stringify(window.ytInitialData ?? {}).match(/"likeCount":"?(\d+)"?/) ?? [])[1] ?? null,
    avatar: (JSON.stringify(window.ytInitialData ?? {}).match(/"channelThumbnailWithLink":\{"thumbnails":\[\{"url":"(https:[^"]+)"/) ?? [])[1] ?? null,
    url: location.href,
  };
}
```

## 字段口径

- **title**：视频标题（FB 无标题但 YouTube 必有）。
- **text**：描述（shortDescription）。
- **author**：频道名 name + 频道页 URL `https://www.youtube.com/channel/<channelId>`（或 @handle），avatar 尽量带回。
- **platformPostId**：视频 id（URL v= 参数）。
- **metrics.viewCount**：观看数；**likeCount**：点赞（ytInitialData 里，取不到省略）；FB 式评论数 YouTube 网页不直接给（评论要展开），省略。
- **publishedAt**：publishDate ISO → 毫秒；相对时间（"3 days ago"）按当前时间换算。
- **media.images**：封面图（可省，封面放 media.videos[].coverUrl 更贴语义——但封面单图时放 images 亦可，二选一保持一致）。
- **extra**：lengthSec（时长秒）/ isShort（shorts 帖）/ category 等。
- **extra.needsVideoDownload: true** —— **YouTube 视频帖必须标记**，引擎 yt-dlp 会下载 mp4（YouTube 是 yt-dlp 支持最好的平台）。

## 约束与失败

- 最多 5 次工具调用；先写保底。
- 年龄限制/会员视频：拿不到 → `ACCESS_DENIED`。
- 失败码同 FB skill。
