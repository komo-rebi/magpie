# 采集器开发计划（2026-11 起）

> 依据：160 条任务实测（总成功率 ~75%，FB 78% / IG 58% / Reddit 50%）+ 47k 失败记录分析 + 90 条真实用例集（`server/test/cases/real-cases.json`）。
> 主线思想：**对抗性环境（平台反爬）只能管理不能消灭**——目标是压缩 MTTR（失败→修复→验证的小时级闭环），把「AI 采集进化」从人肉流程产品化。

## Phase 0：回归基线（先行，一切修复的前提）

没有基线，所有修复都是盲修。

- [ ] 回归脚本 `server/test/regression.ts`：读 real-cases.json → 按 category 映射 action（直播/watch/reel/图片/纯文本→post，个人主页/个人账号/公共主页→account，群组→group）→ batch 提交 → 轮询对账 → 产出报告
- [ ] 报告维度：category × platform × status；成功任务抽验 result.json 关键字段（author.name/描述非空）
- [ ] 产出 `server/test/cases/baseline-2026-11.md` 存档
- **验收**：90 条全部有终态；报告能看到每类的真实成功率

## Phase 1：AI 闭环地基 + 确定性 bug（1 天）

### 1.1 快照补 HTML（AI 修复闭环的前提）
- [ ] 引擎提取失败时 `page.content()` 存入 `data/failures/<taskId>/page.html`（当前 44 个快照 0 个 HTML，AI 无现场可分析）
- [ ] HTTP 路径同理存响应 body
- **验收**：人为制造一次失败，快照目录有完整 HTML

### 1.2 失败分级（队列去噪）
- [ ] `ENV_*` 错误码不再逐条入 extract_failure（聚合计数），只留 SCRIPT_FAILED / SCHEMA_INVALID / EXTRACT_ERROR / TARGET_INVALID
- [ ] 环境故障在内存/表里按 (code, 分钟窗口) 聚合计数
- **验收**：新失败记录中环境噪音占比 < 5%

### 1.3 确定性 bug（小改动大收益）
- [ ] IG URL 归一化：`/<user>/p/<code>/` → `/p/<code>/`（消 TARGET_INVALID）
- [ ] FB post 作者名多路兜底：og meta → DOM 行分类 → aria-label，一路失败另一路补
- [ ] 每修一个跑 Phase 0 回归对账该类成功率变化
- **验收**：历史失败样本（快照）重放通过

## Phase 2：AI 修复闭环（核心增量，2-3 天）

- [ ] `server/test/ai-repair.ts` 工作流：读 status='open' 且有 HTML 快照的失败 → 组装上下文（URL+错误码+HTML 片段+现提取脚本）→ 调 LLM → 产出提取规则 patch（JSON diff，非任意代码）
- [ ] 离线重放器：patch 在存的 page.html 上验证（不打真实站点，快且可重复），通过才回填 `replay_of`/`replayed_at`，status→'patched'
- [ ] 人在环：patch 先落 `data/patches/` 待 review，人工批准后生效并跑 Phase 0 回归防回退
- **验收**：对 259 条历史有效失败中的 ≥10 条，闭环跑通至少 3 条真实修复

## Phase 3：稳定性（后置）

- [ ] 登录态保鲜：cookie 健康检查 + 失效告警（Threads/Reddit「时好时坏」的主因）
- [ ] 按平台分池并发：FB 慢不阻塞 X 快（V1 并发=1 吞吐瓶颈）
- [ ] X 账号登录报错归因（未闭环问题：GraphQL 返回空）
- [ ] Reddit account 字段补全（followers/bio）

## 度量

- 北极星：各 category 真实成功率（Phase 0 基线 → 每次变更后对比）
- 闭环指标：失败→修复 MTTR；AI patch 采纳率
- 队列健康：extract_failure 中有效失败占比（目标 >95%）
