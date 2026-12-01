# Threads 账号资料采集 skill

description: 采集 Threads 账号资料：名字/handle/头像/简介/粉丝数/认证，产出 AccountSchema JSON（Threads 与 Instagram 账号互通）

## 登录前提

Threads 网页版（threads.net）匿名可浏览公开账号资料（部分互动数受限）。登录墙出现时（较少）→ 用专用 Chrome 的 Instagram 登录态（Threads 与 IG 账号互通）。

## 适用目标

- `threads.net/@<username>`（唯一形态）

## 执行流程

1. `browser_navigate` 打开主页 URL。
2. og meta 优先 + DOM 补充。
3. `browser_screenshot`；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"], meta[name="description"]'))
    og[m.getAttribute('property') ?? m.getAttribute('name')] = m.getAttribute('content');
  const h1 = document.querySelector('h1')?.innerText?.trim() ?? null;
  const avatar = og['og:image'] ?? document.querySelector('header img, img[src*="scontent"]')?.src ?? null;
  // 粉丝数：页头 "X followers / X 位粉丝"
  const text = document.body.innerText.slice(0, 6000);
  const followersM = text.match(/([\d.,]+[KM]?)\s*followers/i)?.[1] ?? text.match(/([\d.,]+[万千]?)\s*粉丝/)?.[1] ?? null;
  // bio：og:description 或名字下的文本块
  const bio = og['og:description'] ?? null;
  // 认证徽章
  const verified = !!document.querySelector('svg[aria-label*="Verified"], svg[aria-label*="已验证"]');
  return { ogTitle: og['og:title'], h1, avatar, bio, followersM, verified, url: location.href };
}
```

## 字段口径

- **name**：og:title 主名（`"NAME (@user) • Threads"` 取 NAME）或 h1。
- **username**：URL handle。
- **platformUserId**：script JSON 的 entity_id（与 IG 同体系，`/"entity_id":"(\d+)"/`）；拿不到 null。
- **avatarUrl**：og:image 或 header img。
- **bio**：og:description（Threads 的 bio 就是 IG bio）。
- **followerCount**：followers 文本归一。
- **verified**：徽章。
- **extra**：isPrivate（私密账号标记）。

## 约束与失败

- 最多 5 次工具调用；og meta 一轮保底。
- 账号不存在 → `NOT_FOUND`。
