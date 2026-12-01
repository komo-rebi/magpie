# Facebook 群组信息采集 skill

description: 采集 Facebook 群组完整资料：群名/群ID/头像封面/成员数/隐私类型/简介等，产出 GroupSchema JSON

## 适用目标

- `facebook.com/groups/<gid>`（数字 ID）
- `facebook.com/groups/<vanity-name>`（自定义短名）
- 带 query 的定位 URL（`?multi_permalinks=` 等）→ 去掉 query 直接访问群组主页

## 执行流程

1. `browser_navigate` 打开群组 URL（**去掉 query 参数**，用纯 `groups/<id>`）。
2. 登录墙 → `LOGIN_REQUIRED`；私密群且未加入（提示「仅成员可见」）→
   `{"error":{"code":"ACCESS_DENIED","message":"private group"}}`。
3. `browser_snapshot` + `browser_evaluate` 提取。
4. `browser_screenshot` 截图 1 张。
5. `write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]'))
    og[m.getAttribute('property')] = m.getAttribute('content');
  const h1 = document.querySelector('h1')?.innerText?.trim() ?? null;
  // 群头像（圆形/方形小图）与封面（顶部横幅大图）
  const imgs = [...document.querySelectorAll('img[src*="scontent"]')]
    .map((i) => ({ src: i.src, w: i.getBoundingClientRect().width || i.naturalWidth || 0 }));
  const cover = imgs.find((i) => i.w > 300)?.src ?? og['og:image'] ?? null;
  // 成员数：aria-label 或文本 "X members / X 名成员 / X members · Y posts"
  const aria = [...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).join('|');
  const bodyText = document.body.innerText.slice(0, 8000);
  // 简介：About/简介 区块
  const about = [...document.querySelectorAll('div')]
    .find((d) => /^(about|简介|关于)$/.test(d.innerText?.trim() ?? ''))?.parentElement?.innerText?.trim() ?? null;
  // 隐私：Public group / Private group / 公开群 / 私密群
  const privacy = /Private group|私密群/i.test(bodyText + aria) ? 'private'
    : /Public group|公开群/i.test(bodyText + aria) ? 'public' : null;
  return {
    h1, ogTitle: og['og:title'], ogDesc: og['og:description'],
    cover, aria: aria.slice(0, 1500), bodyTextSnip: bodyText.slice(0, 2000), about, privacy,
    url: location.href,
  };
}
```

## 字段口径

- **name**：h1 或 og:title 群名。
- **platformGroupId**：URL 中的数字 gid；vanity name 短名放 `extra.vanityName`，gid 拿不到才用短名。
- **url**：规范为 `https://www.facebook.com/groups/<gid>`。
- **coverUrl**：群头像或封面横幅的 scontent 直链。
- **description**：About/简介区块原文（长简介截断到 2000 字符）。
- **memberCount**：`"1.2万位成员" → 12000`、`"3.4K members" → 3400`、`"12,345 members" → 12345`；附带的历史帖文数放 `extra.postCount`。
- **privacy**：`public | private`（公开群/私密群）；可见性描述放 extra。
- **extra 可带**：vanityName / groupType（如 "General"/"Buy and Sell"）/ joinedFriends（好友中 X 位成员）/ activity（每日新帖数）等可见项。

## 约束与失败

- 最多 6 次工具调用内完成，先写保底。
- 群组首页可见的资料足够；**不要点进成员列表/帖子**（那是 V1.1 列表型任务）。
- 成员数取不到时省略，不编造。

## 失败输出（写 result.json）

- `{"error":{"code":"LOGIN_REQUIRED","message":"..."}}`
- `{"error":{"code":"ACCESS_DENIED","message":"private group not joined"}}`
- `{"error":{"code":"NOT_FOUND","message":"..."}}`
- `{"error":{"code":"PLATFORM_CHANGED","platformChanged":true,"message":"..."}}`
