# Facebook 账号资料采集 skill

description: 采集 Facebook 账号/主页完整资料：名字/username(fid)/头像/封面/简介/粉丝关注数等，产出 AccountSchema JSON

## 适用目标

- 个人主页：`facebook.com/<username>`、`profile.php?id=<fid>`、`/people/<name>/<id>`
- 公共主页（Page）：`facebook.com/<pagename>`、`facebook.com/<name>/about`、**`facebook.com/<纯数字ID>`（数字 Page URL，会自动重定向到 vanity 名，直接采）**
- 群组内用户：`/groups/<gid>/user/<uid>`（会重定向或展示受限资料）

## 执行流程

1. `browser_navigate` 打开主页 URL。
2. 若重定向到登录页 → `LOGIN_REQUIRED`；提示「内容不可用/页面不存在」→ `NOT_FOUND`。
3. 用 `browser_snapshot` 了解结构（个人 profile 与公共 Page 结构差异大）。
4. `browser_evaluate` 提取（优先 og meta + DOM 双路）。
5. `browser_screenshot` 截图 1 张。
6. `write` 写 `result.json`。

## 提取规则（evaluate JS 建议）

```js
() => {
  const og = {};
  for (const m of document.querySelectorAll('meta[property^="og:"]'))
    og[m.getAttribute('property')] = m.getAttribute('content');
  const h1 = document.querySelector('h1')?.innerText?.trim() ?? null;
  // 头像：profile 大图（img[alt] 含名字/Profile picture，或 og:image）
  const avatar = document.querySelector('img[alt*="Profile picture"], img[alt*="头像"]')?.src
    ?? og['og:image'] ?? null;
  // 封面横幅：通常在页面顶部区域的大尺寸 img
  const covers = [...document.querySelectorAll('img[src*="scontent"]')]
    .filter((i) => /s(\d{4,})x|\d{3,}x\d{3,}/.test(i.src) && i.getBoundingClientRect().width > 500);
  const cover = covers[0]?.src ?? null;
  // 简介/签名区（个人 profile 顶部的 bio 段落）
  const bio = document.querySelector('div[data-testid="intro-container"], [data-ad-comet-preview="message"]')?.innerText?.trim() ?? null;
  // 计数：aria-label 里抓 "X followers / X 名关注者 / X likes"
  const aria = [...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).join('|');
  // username：个人主页 URL 路径（非 profile.php 数字型才有）
  const path = location.pathname.replace(/^\//, '').split('/')[0];
  const username = /^profile\.php|^people$|^groups$/.test(path) ? null : path;
  return { h1, ogTitle: og['og:title'], ogDesc: og['og:description'], avatar, cover, bio, aria: aria.slice(0, 1500), username, url: location.href };
}
```

## 字段口径

- **name**：页面 h1 或 og:title 的主名。
- **platformUserId**：**禁止从 og:image/头像/媒体 URL 里提取数字**（那是媒体 attachment ID，不是用户 ID，会造成张冠李戴）！正确来源：
  1. 页面 script JSON 里的 userID/entity_id/pageID：
     ```js
     () => {
       const m = [...document.scripts].map((s) => s.textContent).join('')
         .match(/"(?:userID|entity_id|pageID)":"(\d{6,})"/);
       return m ? m[1] : null;
     }
     ```
  2. `profile.php?id=<数字>` 的 id 参数。
  拿不到就 null，绝不猜测或复制其他 ID。
- **username（fid/handle）**：URL 路径的 handle（如 `zuck`）；**数字型 ID（profile.php?id=xxx）不是 username**，把数字放 `platformUserId`，username 为 null——不要编造。
- **avatarUrl**：头像大图直链（scontent）；尽量取高分辨率（URL 中 `stp=dst-jpg_p960x960` 类，去掉尺寸限制参数可得原图）。
- **coverUrl**：主页顶部背景横幅大图；个人 profile 无封面则省略。
- **bio**：个人简介段落原文；公共 Page 用 intro/about 描述。
- **followerCount / followingCount / postCount**：从 aria-label 或可见文本解析，`1.2万` → 12000、`12K` → 12000；取不到省略。
- **verified**：页面存在认证徽章（aria-label 含 "verified account"/"认证账号"）→ true。
- **extra 可带**：worksAt / livesIn / joinedDate / category（Page 类别）/ likesCount（Page 点赞数）/ contactInfo 等可见资料项，键名用英文。

## 约束与失败

- 最多 6 次工具调用内完成，先写保底再补充。
- 视频/动态列表**不要**采集（那是别的动作）；只采资料页本身。
- 限制访问（好友可见）：能取多少写多少，取不到的字段省略，extra.visibility 注明 "limited"。
- 一次 evaluate 尽量拿全；**绝不不写 result.json 就结束**。

## 失败输出（写 result.json）

- `{"error":{"code":"LOGIN_REQUIRED","message":"..."}}`
- `{"error":{"code":"NOT_FOUND","message":"..."}}`
- `{"error":{"code":"PLATFORM_CHANGED","platformChanged":true,"message":"..."}}`
- `{"error":{"code":"EXTRACT_FAILED","message":"..."}}`
