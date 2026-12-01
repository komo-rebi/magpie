# 采集 Skill 包

引擎（engine-pi）内 agent 使用的采集规则，按 `平台/动作` 组织，与引擎代码解耦（可独立热更）。

## 结构约定

```
skills/<platform>/<action>/
├── SKILL.md        # pi skill：目标、入口 URL 模式、提取要点、异常情形
└── (可选辅助脚本/示例 JSON)
```

- `platform`：facebook / x / reddit / youtube / ...
- `action`：account（账号资料）/ group（群组信息）/ post（帖子信息）

## 产出要求（所有 skill 一致）

1. 严格按 `docs/03-数据契约.md` 对应 schema 输出 JSON（空字段用 null，不编造）。
2. 至少 1 张页面截图存到任务 workDir（raw 留档）。
3. 相对时间（"3h"、"昨天"）必须换算为绝对时戳。
4. 成员数/互动量等 "3k/1.2万" 文案必须归一为数字。

## V1 计划清单

| 平台 | action | 里程碑 |
|---|---|---|
| facebook | post | M1 |
| facebook | account / group | M2 |
| x 或 reddit/youtube | post / account | M2（第二平台） |
