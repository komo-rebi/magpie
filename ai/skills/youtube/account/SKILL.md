# YouTube 频道资料采集 skill

description: 采集 YouTube 频道完整资料：频道名/handle/头像/横幅/简介/订阅数/视频数，产出 AccountSchema JSON

## 适用目标

- `youtube.com/@<handle>`（新版 handle）
- `youtube.com/channel/<UCcid>`（频道 ID）
- `youtube.com/c/<name>`、`youtube.com/user/<name>`（旧形态，会重定向）

## 执行流程

1. `browser_navigate` 打开频道 URL（**加 /about 后缀**：`youtube.com/@<handle>/about`，资料最全）。
2. YouTube 匿名可采，一般无登录墙；出现 consent 页（"Sign in to confirm"）→ 尝试点同意按钮，仍不行 → `LOGIN_REQUIRED`。
3. 频道数据藏在 `ytInitialData` script JSON 里（结构深但全）——`browser_evaluate` 直接从 `window.ytInitialData` 挖。
4. `browser_screenshot` 截图 1 张；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]'))
    og[m.getAttribute('property')] = m.getAttribute('content');
  const d = window.ytInitialData ?? {};
  const s = JSON.stringify(d);
  const out = {
    ogTitle: og['og:title'], ogImage: og['og:image'], url: location.href,
    // header 区
    h1: document.querySelector('h1')?.innerText?.trim() ?? null,
    // meta 区文本（订阅数/视频数/简介 通常在 #channel-header #wrapper 或 ytd-channel-about-page-renderer）
    headerText: document.querySelector('#page-header, ytd-c4-tabbed-header-renderer')?.innerText?.slice(0, 1200) ?? null,
    aboutText: document.querySelector('ytd-channel-about-page-renderer')?.innerText?.slice(0, 2000) ?? null,
    // 正则挖 ytInitialData 关键数字
    subsM: s.match(/"subscriberCountText":\{"simpleText":"([^"]+)"/)?.[1] ?? s.match(/"subscriberCountText":\{"accessibility".*?"label":"([^"]+)"/)?.[1] ?? null,
    videosM: s.match(/"videosCountText":\{"runs":\[\{"text":"([^"]+)"/)?.[1] ?? null,
    channelId: s.match(/"channelId":"(UC[\w-]{22})"/)?.[1] ?? null,
    avatar: s.match(/"avatar":\{"thumbnails":\[\{"url":"(https:[^"]+)"/)?.[1] ?? null,
    banner: s.match(/"banner":\{"thumbnails":\[\{"url":"(https:[^"]+)"/)?.[1] ?? null,
    desc: s.match(/"description":"((?:[^"\\]|\\.)*)"/)?.[1]?.slice(0, 1500) ?? null,
  };
  return out;
}
```

## 字段口径

- **name**：h1（频道名）。
- **username**：@handle（去掉 @；channel/UCcid 形态则 null，UCcid 放 platformUserId）。
- **platformUserId**：UC 开头的 channelId。
- **avatarUrl**：频道头像（用最大尺寸变体，`s176-c-k-c0x00ffffff-no-rj` 类）。
- **coverUrl**：频道横幅 banner。
- **bio**：about 的 description。
- **followerCount**：订阅数，`1.2M subscribers → 1200000`、`123万 → 1230000`。
- **postCount**：视频数（`videosM`）。
- **extra**：joinedDate（加入时间）/ totalViews（总观看）/ country（国家）等 about 页可见项。

## 约束与失败

- 最多 6 次工具调用；先写保底（og meta 至少能定 name/avatar）。
- 失败码：`LOGIN_REQUIRED` / `NOT_FOUND` / `PLATFORM_CHANGED` / `EXTRACT_FAILED`。
