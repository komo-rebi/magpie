# Reddit 版块（group）采集 skill

description: 采集 Reddit 版块信息：版块名/标题/订阅数/在线人数/简介/创建时间/图标横幅等，产出 GroupSchema JSON

## 适用目标

- `reddit.com/r/<sub>`（如 `r/nba`、`r/AskReddit`）
- **首选 JSON 通道**：`reddit.com/r/<sub>/about.json`——公开、结构化、零 DOM

## 执行流程

1. `browser_navigate` 打开 `https://www.reddit.com/r/<sub>/about.json`。
2. 若返回 403/被拒：改开 `https://www.reddit.com/r/<sub>/` 页面，走 DOM 提取（Chrome 真 UA+cookie 通常可过）。
3. `browser_evaluate` 一次提取（JSON 通道 `JSON.parse(document.body.innerText)`）。
4. `browser_screenshot` 截图 1 张。
5. `write` 写 `result.json`。

## 提取规则（about.json 字段映射）

```js
() => {
  const d = JSON.parse(document.body.innerText).data;
  return {
    name: d.display_name,                    // "nba"
    title: d.title,                          // "NBA"
    desc: d.public_description || null,
    members: d.subscribers,                  // 订阅数
    online: d.accounts_active ?? null,       // 当前在线
    createdUtc: d.created_utc,
    icon: d.community_icon || d.icon_img || null,
    banner: d.banner_background_image || d.mobile_banner_image || null,
    url: 'https://www.reddit.com/r/' + d.display_name + '/',
    isNsfw: d.over18 ?? false,
  };
}
```

## DOM 兜底（about.json 403 时）

- 版块名/标题：`header` 内文本，或 `document.title`（"NBA - Reddit" 拆分）
- 订阅数：`span` 中 "X Members" / "X,XXX Members" 形态文本，正则提取数字
- 简介：`[data-test-id="about-description"]` 或侧栏第一个描述块
- 字段缺失可 null，但 `name` 必填

## 失败语义

- 版块不存在（JSON 404 / 页面 "Sorry, nobody on Reddit has gone by that name"）→ `NOT_FOUND`
- 被限流/封锁页（"whoa there, pardner"）→ `BLOCKED`，附截图
