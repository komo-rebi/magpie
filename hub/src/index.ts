import Fastify from 'fastify';
import { loadConfig } from './config.js';
import { migrate } from './migrate.js';
import { startKafka, kafkaBridge } from './kafka.js';
import { runPlanTick, resendQueued, markOfflineNodes } from './orchestrator.js';
import { registerRoutes } from './routes.js';
import { closeDb } from './db.js';

/**
 * Magpie Hub 入口：
 *   migrate → kafka 桥 → REST API → 计划 tick / 节点失联扫描 定时器
 * 优雅退出：SIGINT/SIGTERM 停桥停库。
 */
async function main(): Promise<void> {
  const cfg = loadConfig();
  console.log(`[hub] 启动 port=${cfg.HUB_PORT} db=${cfg.HUB_DB_URL.replace(/:[^:@/]+@/, ':***@')} brokers=${cfg.HUB_KAFKA_BROKERS}`);

  await migrate();
  const bridge = await startKafka();

  const app = Fastify({ logger: false });
  registerRoutes(app, kafkaBridge, { markOffline: () => markOfflineNodes(cfg.HUB_NODE_OFFLINE_MS) });
  await app.listen({ port: cfg.HUB_PORT, host: '0.0.0.0' });
  console.log(`[hub] listening on http://0.0.0.0:${cfg.HUB_PORT}`);

  // 滞留 queued 任务重发（桥连接就绪后）
  const backlogged = await resendQueued();
  if (backlogged > 0) console.log(`[hub] 重发滞留任务 ${backlogged} 条`);

  // 计划扫描定时器
  const planTimer = setInterval(() => {
    runPlanTick().catch((err) => console.error('[hub] plan tick 失败:', err));
  }, cfg.HUB_PLAN_TICK_MS);

  // 节点失联扫描（比心跳周期略缓即可）
  const offlineTimer = setInterval(() => {
    markOfflineNodes(cfg.HUB_NODE_OFFLINE_MS).catch(() => {});
  }, cfg.HUB_NODE_OFFLINE_MS);

  const shutdown = async (): Promise<void> => {
    clearInterval(planTimer);
    clearInterval(offlineTimer);
    try {
      const b = kafkaBridge();
      if (b) await b.stop();
      await app.close();
      await closeDb();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[hub] 启动失败:', err);
  process.exit(1);
});
