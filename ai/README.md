# AI 模块（2026-11-05 架构调整）

> **原则（用户拍板）：采集执行全流程脚本驱动（`scrapers/`，零 LLM）；AI 只用于①辅助开发采集脚本②修复采集故障。**

## 组成

| 部分 | 说明 |
|---|---|
| `skills/` | agent 剧本（`<平台>/<动作>/SKILL.md`）：pi agent 兜底采集的提取规则知识库；脚本开发时作为「页面结构参考」喂给 LLM |
| `llm.json` | LLM 配置（主模型/小模型/provider/apiKeyEnv；key 走环境变量不落盘） |
| `mcp.json` | MCP 服务器配置（占位，按需启用） |

## AI 的三个使用场景

1. **采集脚本开发辅助**：为新平台/动作写 `scrapers/<平台>/<动作>/` 脚本时，LLM 按页面结构（SKILL.md + 失败现场 HTML）生成/完善提取逻辑
2. **AI 修复队列**：采集失败（非 ENV 类）自动入队，LLM 分析失败现场 → 产出脚本修复建议（`server/src/repair/`）
3. **agent 兜底采集**（默认关闭）：`settings.agentFallback=true` 时，无脚本的平台×动作降级 pi agent 实时采集（过渡期用，正式环境应保持关闭并补脚本）

## 与采集链路的关系

```
scheduler → scrapers 注册表（extractors，脚本通道，秒级）
              ├─ 有脚本 → 直接执行（零 LLM）✅ 主路径
              └─ 无脚本 → 任务 failed(NOT_SCRIPTED) → 修复队列/开发脚本
                          （agentFallback=true 时才走 pi agent 实时采集）
```

- pi agent 运行时：`engine-pi/`（createAgentSession + browser tools）
- 采集脚本（确定性）：`scrapers/`（注册表实现于 `server/src/extractors/`）
