# X (Twitter) 账号资料采集 skill（需登录态）

description: 采集 X 账号资料：名字/handle/头像/横幅/简介/粉丝关注数/帖子数/认证类型，产出 AccountSchema JSON

## 登录前提

X 网页版 2023 后强制登录——引擎用专用 Chrome 的 X 登录态。登录墙（弹 Sign in 遮罩或跳 /login）→ `LOGIN_REQUIRED`。

## 适用目标

- `x.com/<handle>`、`twitter.com/<handle>`（自动重定向 x.com）

## 执行流程

1. `browser_navigate` 打开主页 URL。
2. 关闭可能出现的登录提示弹窗（点 X 或按 Esc）。
3. 数据在 profile 页 DOM + `__NEXT_DATA__`/react state 里；DOM 提取为主。
4. `browser_screenshot`；`write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  // X 的 DOM 用 data-testid 语义属性，结构稳定
  const q = (tid) => document.querySelector(`[data-testid="${tid}"]`);
  const name = q('UserName')?.innerText?.split('\n')[0]?.trim() ?? null;
  const bio = q('UserDescription')?.innerText?.trim() ?? null;
  // 关注/粉丝/帖子数在 UserProfileHeader_Items 或旁边的链接文本
  const header = q('UserProfileHeader_Items')?.parentElement?.innerText ?? '';
  const m = (re) => header.match(re)?.[1] ?? null;
  // 认证类型：徽章 svg aria-label
  const verifiedLabel = q('UserName')?.parentElement?.querySelector('svg')?.getAttribute('aria-label') ?? null;
  // 头像/横幅
  const avatar = q('UserAvatar')?.querySelector('img')?.src ?? null;
  const banner = document.querySelector('img[src*="profile_banners"]')?.src ?? null;
  return {
    name, bio,
    headerText: header.slice(0, 500),
    followingM: m(/([\d.,]+)\s*Following/)?.[1] ?? m(/([\d.,]+)\s*正在关注/)?.[1],
    followersM: m(/([\d.,]+)\s*Followers/i)?.[1] ?? m(/([\d.,]+)\s*粉丝/)?.[1],
    postsM: m(/([\d.,]+)\s*posts/i)?.[1] ?? m(/([\d.,]+)\s*条帖子/)?.[1],
    verifiedLabel, avatar, banner,
    url: location.href,
  };
}
```

## 字段口径

- **name**：UserName 区首行显示名。
- **username**：URL handle（@后缀去掉）。
- **platformUserId**：X 的数字 ID 在页面里较难拿（藏在 state），拿不到 null；handle 是唯一标识足够回填。
- **avatarUrl**：UserAvatar 的 img src（`_normal` 后缀去掉可得大图）。
- **coverUrl**：profile_banners 横幅图。
- **bio**：UserDescription 原文（含换行）。
- **followerCount / followingCount / postCount**：header 文本归一（`1,234`→1234、`1.2M`→1200000）。
- **verified**：verifiedLabel 含 "Verified"/"Gold"/"Blue" → true；类型放 extra.verifiedType。
- **extra**：joinedDate（"Joined XXXX"）/ location（UserDescription 旁的 location 块）/ url（bio 外链）。

## 约束与失败

- 最多 6 次工具调用；先写保底（name/bio/avatar 一轮就有）。
- 登录墙 → `LOGIN_REQUIRED`；账号不存在/封禁 → `NOT_FOUND`；受限账号（protected）→ 正常采资料，extra.visibility="protected"。
