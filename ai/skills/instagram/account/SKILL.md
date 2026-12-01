# Instagram 账号资料采集 skill（需登录态）

description: 采集 Instagram 账号资料：名字/username/头像/简介/粉丝关注帖子数/认证/外部链接，产出 AccountSchema JSON

## 登录前提

Instagram 网页版强制登录——引擎使用专用 Chrome 的登录态（用户已登录 IG 账号）。遇登录墙说明登录态失效 → `LOGIN_REQUIRED`。

## 适用目标

- `instagram.com/<username>/`（唯一形态，去掉尾斜杠亦可）
- 数字 Page URL `instagram.com/<id>`（少见，会重定向）

## 执行流程

1. `browser_navigate` 打开主页 URL。
2. 登录墙（跳转 /accounts/login）→ `LOGIN_REQUIRED`。
3. **og meta 是最稳通道**（含粉丝数！）；补充 DOM。
4. `browser_screenshot`；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"], meta[name="description"]'))
    og[m.getAttribute('property') ?? m.getAttribute('name')] = m.getAttribute('content');
  // og:description 形如："1.2M Followers, 300 Following, 1,450 Posts - See Instagram photos and videos from NAME (@user)"
  const desc = og['og:description'] ?? og['description'] ?? '';
  const num = (s) => { const m = s?.match(/([\d.,]+)([KM万])?/); if (!m) return null; let n = parseFloat(m[1].replace(/,/g, '')); if (m[2] === 'K' || m[2] === '千') n *= 1000; if (m[2] === 'M' || m[2] === '万') n *= 1000000; return Math.round(n); };
  const followersM = desc.match(/([\d.,]+[KM]?)\s*Followers/i)?.[1] ?? desc.match(/([\d.,]+[万千]?)\s*粉丝/)?.[1] ?? null;
  const h1 = document.querySelector('h2, h1')?.innerText?.trim() ?? null;
  const avatar = document.querySelector('img[alt*="profile picture"], header img')?.src ?? og['og:image'] ?? null;
  // 简介块（bio）
  const bio = document.querySelector('header section div:nth-child(3)')?.innerText?.slice(0, 1000) ?? null;
  // 外链
  const link = document.querySelector('header a[href^="https://l.instagram.com"], header a[href^="http"]:not([href*="instagram.com"])')?.href ?? null;
  return { ogTitle: og['og:title'], desc, followersM, h1, avatar, bio, link, url: location.href,
    // 数字 ID：script JSON 里 entity_id / viewerId（注意排除 viewer 自己的）
    entityId: (JSON.stringify(document.scripts.textContent?.length ? {} : {}), null) };
}
```

## 字段口径

- **name**：og:title 的主名部分（`"NAME (@user) • Instagram photos"` 取 NAME），或 h2。
- **username**：URL 路径（去尾斜杠）。
- **platformUserId**：页面 script JSON 的 entity_id（`/"entity_id":"(\d+)"/` 从 document.scripts 正则）；拿不到 null，**禁止从 og:image URL 提取**（媒体 ID）。
- **avatarUrl**：og:image（Ins 的 og:image 是当前 profile 图，质量可）。
- **coverUrl**：Ins 无主页封面，省略。
- **bio**：bio 块原文（含 emoji 与换行）。
- **followerCount / followingCount / postCount**：从 og:description 的 "X Followers, Y Following, Z Posts" 解析（K/M 归一）。
- **verified**：认证徽章（svg aria-label "Verified"/已验证）→ true。
- **extra**：externalLink（l.instagram.com 解码出真实链接）/ category（类别标签，如 "Photographer"）/ businessEmail。

## 约束与失败

- 最多 6 次工具调用；先写保底（og meta 一次就有大半数据）。
- 限流（"Try again later" 弹窗）→ `RATE_LIMITED`。
- 账号不存在 → `NOT_FOUND`；私密账号：资料页可见（头像/简介/粉丝数），帖子不可见 → 正常采集资料，extra.visibility="private"。
