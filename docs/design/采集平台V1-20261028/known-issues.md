# 采集能力矩阵与已知问题（截至 2026-10-29）

> 本文是 V1 当前采集能力的唯一事实源。每项均经真实任务实测。
> 压测记录：2026-10-29 批量 20 任务（7 平台混合）**20/20 全部成功**。

## 一、能力矩阵

### 资料采集（account）

| 平台 | 状态 | 实测样例 | 可得字段 |
|---|---|---|---|
| Facebook | ✅ | TheKiltedPhoto（Page）/ Luyao Wang（个人）| name/username/头像/封面/bio/粉丝关注数/认证/工作教育居住/商业资料（电话网站地址）|
| X | ✅ | @X 官方 | name/handle/bio/粉丝关注帖子数/认证类型/加入时间/位置/外链 |
| Instagram | ✅ | @instagram（6.86 亿粉）| name/username/头像/bio/粉丝关注帖子数（og:description 解析）/认证/外链 |
| Threads | ✅ | @instagram | name/handle/头像/bio/粉丝数/认证（匿名可采）|
| YouTube | ✅ | @MrBeast（5.24 亿订阅）| 频道名/handle/UC ID/头像/横幅/简介/订阅数/视频数/注册时间/总观看/国家 |
| TikTok | ✅ | @tiktok（9650 万粉）| 昵称/uniqueId/uid/头像/签名/粉丝关注/获赞总数/视频数 |
| Reddit | ✅ | u/reddit | 用户名/t2 ID/头像/karma 全家桶/创建时间/认证（.json 通道，零 DOM）|

### 帖子采集（post）

| 平台 | 状态 | 实测样例 | 可得字段 |
|---|---|---|---|
| Facebook | ✅ | reel/群组帖/普通帖 | 文本/作者全维/互动计数（K 归一）/图片 URL/发布时间/评论 |
| X | ✅ | 推文（452 赞）| 全文/作者全维/时间/赞转评看四项互动/图片 |
| Instagram | ✅ | Oakley 联名帖 | caption/作者/时间/赞评数/轮播图/是否 Reel |
| Threads | ✅ | 中文帖（337 观看）| 文本/作者/时间/赞/回复/观看/图片 |
| YouTube | ✅ | Rick Astley（18.3 亿播放）| 标题/描述/频道/时间/播放点赞/时长/分类 |
| TikTok | ✅ | 官方视频 | 文案/作者/赞评转/封面/音乐/发布时间 |
| Reddit | ✅ | Halloween 帖 | 标题/markdown 正文/作者/版块/upvote/评论数/图组/时间 |

### 群组采集（group）

| 平台 | 状态 | 实测样例 |
|---|---|---|
| Facebook | ✅ | Urban Street Photography（80.5 万成员/public/封面/简介/vanityName）|
| 其他平台 | ➖ | X/Ins/Threads 无群组概念；YouTube 频道=account；Reddit 子版块 V1.1 评估 |

### 媒体文件落盘（data/raw/<taskId>/media/）

| 类型 | 状态 | 说明 |
|---|---|---|
| 帖子图片 | ✅ | FB/Reddit/Threads 实测（scontent 直链 + 浏览器通道下载）|
| 账号头像/封面 | ✅ | account/group 通用（avatar.jpg/cover.jpg 固定名）|
| 帖子视频 | ⚠️ 分平台 | FB ✅ mp4 实测；X ✅ mp4 实测（需登录 cookie）；其他平台见问题清单 |

## 二、已知问题与解决路线

| # | 问题 | 影响范围 | 根因（已诊断确认）| 候选解法 | 优先级 |
|---|---|---|---|---|---|
| P1 | **视频源文件：YouTube/TikTok/Threads 下载失败** | post 动作的视频帖 | 本机网络系统性拦截：非浏览器 TLS 指纹 + 数据中心出口 IP 的组合被目标站 RST（googlevideo 另有 DNS 污染 + YouTube PO Token 机制）| A. 海外 VPS 跑 yt-dlp 中继（$5/月，推荐）；B. CDP 播放截获（免费，1~2 天开发）；C. Clash 换不限制视频流量的节点 | 高 |
| P2 | **Reddit 出口 IP 被 Cloudflare 拦截** | reddit 全动作（登录态下已缓解）| 数据中心/家宽 IP 被 Reddit 风控标记 | 同 P1（VPS 出口顺带解决）；保持登录态 | 中 |
| P3 | **TikTok 连接间歇被掐** | tiktok 全动作（登录未能完成）| 连接层 RST（与 P1 同源）| 同 P1；重试+换时段 | 中 |
| P4 | **Threads 帖子 URL 自动抓取失败** | threads post 目标发现 | 帖子卡片 React 动态渲染，a[href] 直抓不到 | 真实业务帖直接提交；或深挖 DOM 选择器 | 低 |
| P5 | **X platformUserId 数字 ID 难取** | x account | 数字 ID 藏在页面 state 深处 | handle 已是唯一标识，够用；需要时再挖 | 低 |
| P6 | **代理池 38.x 短时效** | 视频下载代理候选 | 动态会话池（忽通忽断），机房 IP 段被 CF 掐 | 群控平台白名单机制待确认；或弃用 | 低 |
| P7 | **YouTube PO Token** | youtube 视频（叠加 P1）| YouTube 2024+ 要求真实浏览器环境的 Proof of Origin Token | VPS + bgutil-ytdlp-pot-provider 插件 | 随 P1 |

## 三、已验证的网络事实（本机环境）

- 出口 IP：北京联通家宽（123.113.248.76）+ Clash 节点（Akari 东京机房 185.220.238.168）
- FB 的 CDN 是唯一对「机房 IP + 脚本 TLS 指纹」不敏感的通道 → FB 视频下载本机可通
- Cloudflare/Google 对「机房 IP + curl_cffi 指纹」直接 RST（TLS 握手层，换代理方式无效）
- 系统 DNS 对 googlevideo 存在污染（解析到 Dropbox/FB 的 IP）；Chrome 靠 DoH 幸免
- yt-dlp 可用配方（FB）：清代理 env + `--impersonate Chrome-131` + profile cookie 导出
- 代理池：3598 条设备代理，38.x 段（美国 socks5）实测可通但短时效；2333/7778 端口疑似需 IP 白名单（本机 IP 123.113.248.76 待加白）

## 四、V1.1 视频下载路线（决策待定）

1. **首选**：海外 VPS（$5/月）跑 yt-dlp 服务 → 引擎远程下载通道（半天工程，全平台+Reddit 顺带解决）
2. **免费备选**：CDP 播放截获（Chrome 播放时旁路抓流，1~2 天工程，慢但零成本）
3. **网络侧**：Clash 换不限制视频流量的节点 / 群控代理白名单
