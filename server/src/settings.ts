import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

/**
 * 运行时可改的全局设置（持久化到 data/settings.json，不进 DB 避免 schema 迁移）。
 * 采集端 GUI（Electron/浏览器）通过 /settings 读写；代理/浏览器路径改动需重启 Chrome 生效。
 */

const SettingsSchema = z.object({
  /** 代理 URL（http://127.0.0.1:7890），空 = 直连；作用于 Chrome(--proxy-server) */
  proxy: z.string().default(''),
  /** 浏览器 exe 路径，空 = 自动探测（chrome-watchdog 的候选列表） */
  chromePath: z.string().default(''),
  /** raw 结果自动清理天数；0 = 永不清理（默认，用户拍板） */
  autoCleanDays: z.number().int().min(0).max(3650).default(0),
  /** 远程升级源（electron-updater generic），空 = 仅手动检查不自动 */
  updateFeedUrl: z.string().default(''),
  /** API 鉴权 token，空 = 无鉴权（服务绑 127.0.0.1 时安全） */
  apiToken: z.string().default(''),
  /** Kafka 对接：内网节点反向连接 broker，命令/结果/心跳走消息队列（外网无法直连内网时用） */
  kafkaEnabled: z.boolean().default(false),
  /** broker 地址列表，逗号分隔，如 "broker1:9092,broker2:9092" */
  kafkaBrokers: z.string().default(''),
  /** topic 前缀（默认 magpie）：生成 <prefix>.commands/.results/.heartbeat/.replies */
  kafkaTopicPrefix: z.string().default('magpie'),
  /** 节点标识（心跳/回复里带上，多节点部署时区分）；空 = 取 hostname */
  kafkaNodeId: z.string().default(''),
  /** 命令消费组：多节点组成工作队列（一条命令只被一个节点执行）；默认 magpie-workers（2026-11-06 修：原按 nodeId 独立组会广播重复执行） */
  kafkaWorkerGroup: z.string().default('magpie-workers'),
  /** 无脚本的平台×动作是否回退 pi agent 实时采集（默认关：全流程脚本驱动，AI 只做开发辅助与修复） */
  agentFallback: z.boolean().default(false),
  /** hb 媒体回流：hb 服务基地址（POST {base}/resource/minio/upload）；空 = 走 MinIO 直传或本地模式 */
  hbBaseUrl: z.string().default(''),
  /** MinIO 直传（媒体回流方案 v2，2026-11-06 拍板）：端点如 http://127.0.0.1:9000；空 = 不用 MinIO */
  minioEndpoint: z.string().default(''),
  minioBucket: z.string().default('magpie-media'),
  minioAccessKey: z.string().default(''),
  minioSecretKey: z.string().default(''),
  /** 公共访问前缀（回传给 hb 的 URL 前缀）；空 = {minioEndpoint}/{minioBucket} */
  minioPublicBase: z.string().default(''),
  /** curl L0 提取器的 HTTP 代理（如 http://127.0.0.1:7897，多节点 Clash 端口不同时配置）；空 = COLLECTOR_HTTP_PROXY env 或默认 7890 */
  httpProxy: z.string().default(''),
});

export type Settings = z.infer<typeof SettingsSchema>;

const DEFAULTS: Settings = SettingsSchema.parse({});

let cached: Settings | null = null;

export function settingsPath(dataDir: string): string {
  return resolve(dataDir, 'settings.json');
}

export function loadSettings(dataDir: string): Settings {
  const p = settingsPath(dataDir);
  try {
    if (existsSync(p)) {
      cached = SettingsSchema.parse(JSON.parse(readFileSync(p, 'utf-8')));
      return cached;
    }
  } catch {
    // 损坏时回默认并落盘修复
  }
  cached = { ...DEFAULTS };
  saveSettings(dataDir, cached);
  return cached;
}

export function saveSettings(dataDir: string, s: Settings): void {
  const p = settingsPath(dataDir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(s, null, 2));
  cached = s;
}

export function getSettings(dataDir: string): Settings {
  return cached ?? loadSettings(dataDir);
}
