import { z } from 'zod';

/**
 * hub 运行配置（环境变量，无配置文件——中心侧环境固定，保持零状态）
 * 部署在 124：DB/KAFKA 均同机（127.0.0.1）；本机开发时指向 127.0.0.1。
 */
const EnvSchema = z.object({
  HUB_PORT: z.coerce.number().int().default(7430),
  /** MySQL 连接串（magpie_hub 库） */
  HUB_DB_URL: z
    .string()
    .default('mysql://root:password@127.0.0.1:3306/magpie_hub'),
  HUB_KAFKA_BROKERS: z.string().default('127.0.0.1:9092'),
  HUB_KAFKA_TOPIC_PREFIX: z.string().default('magpie'),
  /** hub 消费 results/heartbeat 的 group（hub 唯一实例即可，单 group）。
   *  ⚠️ 本地开发调试必须覆盖为独立组（如 hb-local-dev-hub），严禁与 124 生产 hub 的 magpie-hub 组同名抢消息 */
  HUB_KAFKA_GROUP: z.string().default('magpie-hub'),
  /** 节点工作队列组（与节点 settings.kafkaWorkerGroup 一致） */
  HUB_NODE_WORKER_GROUP: z.string().default('magpie-workers'),
  /** 计划扫描精度（ms）：到点计划的检查周期 */
  HUB_PLAN_TICK_MS: z.coerce.number().int().default(30_000),
  /** 节点心跳超时：超过该时长无心跳判 offline */
  HUB_NODE_OFFLINE_MS: z.coerce.number().int().default(60_000),
});

export type HubConfig = z.infer<typeof EnvSchema>;

let cached: HubConfig | null = null;

export function loadConfig(): HubConfig {
  if (!cached) cached = EnvSchema.parse(process.env);
  return cached;
}
