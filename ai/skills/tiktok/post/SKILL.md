# TikTok 视频采集 skill

description: 采集 TikTok 单视频：描述/作者/封面/播放点赞评论分享数/音乐/发布时间，产出 PostSchema JSON，标记 needsVideoDownload

## 适用目标

- `tiktok.com/@<user>/video/<id>`
- `tiktok.com/@<user>/photo/<id>`（图集帖）
- 短链 `vm.tiktok.com/<code>`、`vt.tiktok.com/<code>`（自动重定向）

## 执行流程

1. `browser_navigate` 打开视频 URL，跳过登录弹窗。
2. 数据在 `__UNIVERSAL_DATA_FOR_REHYDRATION__` 的 `itemStruct`——`browser_evaluate` 一次拿全。
3. `browser_screenshot` 截图；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  const raw = el ? JSON.parse(el.textContent) : {};
  const find = (obj, key) => {
    if (!obj || typeof obj !== 'object') return null;
    if (obj[key] !== undefined) return obj[key];
    for (const v of Object.values(obj)) { const r = find(v, key); if (r !== null && r !== undefined) return r; }
    return null;
  };
  const item = find(raw, 'itemStruct') ?? {};
  const author = item.author ?? {};
  const stats = item.stats ?? {};
  const video = item.video ?? {};
  return {
    desc: item.desc ?? null,                  // 文案（含 hashtag）
    author: { uniqueId: author.uniqueId, nickname: author.nickname, avatar: author.avatarLarger, uid: author.id },
    stats,                                     // playCount/diggCount/commentCount/shareCount/collectCount
    createTime: item.createTime,               // Unix 秒
    cover: video.cover ?? video.originCover ?? null,
    playAddr: video.playAddr ?? video.downloadAddr ?? null,
    duration: video.duration ?? null,
    music: item.music?.title ?? null,
    url: location.href,
  };
}
```

## 字段口径

- **text**：desc（文案，含 #hashtag）。
- **title**：TikTok 无标题，省略。
- **author**：nickname → name；主页 URL `https://www.tiktok.com/@<uniqueId>`；avatarLarger → avatarUrl。
- **platformPostId**：视频 id（URL 末段数字）。
- **url**：规范化 `https://www.tiktok.com/@<uniqueId>/video/<id>`。
- **metrics**：`playCount → viewCount`、`diggCount → likeCount`、`commentCount → commentCount`、`shareCount → shareCount`、`collectCount` 放 extra。
- **publishedAt**：createTime × 1000。
- **media.images**：图集帖（photo/）的图片列表（itemStruct.imagePost.images[].imageURL.url）。
- **extra**：duration / music / isPhotoPost；**needsVideoDownload: true**（视频帖必须标记，yt-dlp 下载无水印 mp4）。

## 约束与失败

- 最多 5 次工具调用。
- 登录弹窗照常跳过；视频不存在/删除 → `NOT_FOUND`；地区限制 → `ACCESS_DENIED`。
