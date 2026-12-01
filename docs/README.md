# magpie-collector

> 自建采集平台（中心-引擎架构）。当前活跃开发任务见：
> 设计文档与路线图见本目录（`chrome.md`、`roadmap-2026-11.md`）。
> **对外系统对接手册**：`api-integration.md`（REST /api/v1 + Kafka 协议，2026-11-05 实测版）。

## 快速摘要

- **定位**：独立 Node/TS 服务，pi agent 引擎 + 本机 Chrome（人工登录）采集 账号/群组/帖子；
  M4 以 `SupportMode.collector` 接入外部调度系统（DA），业务侧零改动。
- **本文档目录约定**：设计文档随任务迭代，唯一事实源在任务文件夹 `design/`；
  任务收口后，稳定版规范（schema/SPI/对接协议）归档回本目录。

## 相关模块

- `external-dispatch-service`（DA）：采集中转服务，对接目标
- `mobile-exec-engine`：手机端执行引擎（群组信息采集 6402 走此通道，不经 collector）
