# Reddit 账号资料采集 skill

description: 采集 Reddit 用户资料：用户名/头像/简介/karma/创建时间/是否验证，产出 AccountSchema JSON

## 适用目标

- `reddit.com/user/<name>`、`old.reddit.com/user/<name>`
- **首选 JSON 通道**：`reddit.com/user/<name>/about.json`（公开、无需登录、结构化、零 DOM 探索）

## 执行流程

1. `browser_navigate` 打开 `https://www.reddit.com/user/<name>/about.json`。
2. 页面显示原始 JSON——`browser_evaluate` 用 `() => JSON.parse(document.body.innerText)` 直接拿全量数据（**一次调用搞定，无需 snapshot**）。
3. `browser_screenshot` 截图（JSON 页面截图可作留证）。
4. `write` 写 `result.json`。

## 提取规则（JSON 字段映射）

about.json 的 `data` 对象直接映射：

```js
() => JSON.parse(document.body.innerText).data
// 关键字段：name（用户名）、icon_img（头像）、public_description（简介）、
// total_karma / link_karma / comment_karma、created（Unix 秒）、verified、is_employee、subreddit（个人版块 title/banner_img）
```

## 字段口径

- **name**：JSON 的 `name`（Reddit 用户名即唯一标识，等同 handle）。
- **username**：同 name。
- **platformUserId**：JSON 的 `id`（如 `t2_abc123`，保留 t2_ 前缀——Reddit 生态惯例）。
- **avatarUrl**：`icon_img`。
- **coverUrl**：`subreddit.banner_img`（用户可自定义个人版块横幅，常为空）。
- **bio**：`public_description`。
- **followerCount**：Reddit 无粉丝概念，省略（或用 `subreddit.subscribers`——关注其个人版块的人数）。
- **postCount**：无直接值，省略。
- **extra**：`linkKarma` / `commentKarma` / `totalKarma` / `createdAt`（created Unix 秒转毫秒）/ `isEmployee` / `isGold`。

## 约束与失败

- **2~3 次工具调用即完成**（Reddit JSON 通道效率最高）。
- 被封禁用户（suspended）：about.json 返回 `{"reason": "paused"...}` 或 404 → `NOT_FOUND`。
- 限流（429）：等待重试由调度器处理；agent 直接写 `RATE_LIMITED`。
- 其他失败码同通用协议。
