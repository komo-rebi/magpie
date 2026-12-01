# TikTok 账号资料采集 skill

description: 采集 TikTok 账号完整资料：昵称/uniqueId/头像/签名(bio)/粉丝数/点赞总数/视频数，产出 AccountSchema JSON

## 适用目标

- `tiktok.com/@<uniqueId>`（唯一形态）
- 匿名可采（网页版公开账号）

## 执行流程

1. `browser_navigate` 打开主页 URL。TikTok 可能弹登录框——**点关闭/跳过**（"Skip"/X 按钮），或直接继续（DOM 已加载）。
2. 全量数据在 `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">` 的 JSON 里——`browser_evaluate` 一次拿全。
3. `browser_screenshot` 截图；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  const raw = el ? JSON.parse(el.textContent) : {};
  // 路径可能随版本变化，做宽匹配：
  const s = JSON.stringify(raw);
  const userScope = s.match(/\{"user":\{[^{}]*"uniqueId":"([^"]+)".*?\}/);
  // 更稳：递归找 userInfo
  const find = (obj, key) => {
    if (!obj || typeof obj !== 'object') return null;
    if (obj[key] !== undefined) return obj[key];
    for (const v of Object.values(obj)) { const r = find(v, key); if (r !== null && r !== undefined) return r; }
    return null;
  };
  const userInfo = find(raw, 'userInfo') ?? {};
  const u = userInfo.user ?? {};
  const stats = userInfo.stats ?? {};
  return {
    uniqueId: u.uniqueId ?? null,           // handle
    nickname: u.nickname ?? null,           // 昵称
    avatarLarger: u.avatarLarger ?? u.avatarMedium ?? null,
    signature: u.signature ?? null,         // bio
    verified: u.verified ?? false,
    followerCount: stats.followerCount ?? null,
    followingCount: stats.followingCount ?? null,
    heartCount: stats.heartCount ?? null,   // 获赞总数
    videoCount: stats.videoCount ?? null,
    bioLink: u.bioLink?.link ?? null,
    url: location.href,
  };
}
```

## 字段口径

- **name**：nickname（昵称）。
- **username**：uniqueId（@后缀去掉）。
- **platformUserId**：u.id（数字 uid，userInfo.user.id）。
- **avatarUrl**：avatarLarger。
- **coverUrl**：TikTok 无主页封面，省略。
- **bio**：signature。
- **followerCount**：stats.followerCount。
- **followingCount**：stats.followingCount。
- **postCount**：stats.videoCount。
- **extra**：heartCount（获赞总数，TikTok 特有核心指标）/ bioLink / privateAccount。

## 约束与失败

- 最多 5 次工具调用。
- 登录弹窗不影响数据提取（JSON 已在页面）；无法跳过且页面空白 → 等 3s 重 snapshot 一次，仍失败写 `LOGIN_REQUIRED`。
- 账号不存在/封禁 → `NOT_FOUND`。
