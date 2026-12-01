import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, type Config } from './config.js';
import { openDb, runMigrations, type Db } from './db/index.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerStatsRoutes, setStatsDataDir } from './routes/stats.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAccountRoutes } from './routes/accounts.js';
import { registerApiV1Routes } from './routes/apiv1.js';
import { startKafkaBridge, stopKafkaBridge, restartKafkaBridgeIfChanged } from './kafka.js';
import { getSettings } from './settings.js';

export interface AppOptions {
  /** 传 :memory: 用于测试（跳过 data/ 目录创建，由 config 覆盖 dbPath） */
  config?: Partial<Config>;
  /** 测试注入：跳过迁移（外层已建表） */
  skipMigrations?: boolean;
}

export async function buildApp(options: AppOptions = {}): Promise<{ app: FastifyInstance; db: Db; sqlite: Database.Database; config: Config }> {
  const config = loadConfig(options.config);
  const { db, sqlite } = openDb(config.dbPath);
  if (!options.skipMigrations) runMigrations(db);

  const app = Fastify({ logger: false });

  // API 鉴权（可选）：设置里配了 apiToken 则校验 X-Api-Token；未配则开放（服务绑 127.0.0.1 时安全）
  app.addHook('onRequest', async (request, reply) => {
    const token = getSettings(config.dataDir).apiToken;
    if (!token) return;
    const url = request.url.split('?')[0] ?? request.url;
    // healthz 与静态资源免鉴权；/api/v1/health 免鉴权（对接方探活标准做法）；其余 API 全部校验
    if (url === '/healthz' || url === '/api/v1/health' || url === '/' || url.startsWith('/assets') || url.startsWith('/ui')) return;
    if (request.headers['x-api-token'] !== token) {
      void reply.code(401).send({ ok: false, error: 'unauthorized' });
    }
  });

  registerHealthRoutes(app, db);
  registerStatsRoutes(app, db);
  setStatsDataDir(app, config.dataDir);
  registerTaskRoutes(app, { db, config });
  registerAdminRoutes(app, { db, config, rootDir: resolve(config.dataDir, '..') });
  registerAccountRoutes(app, { db, config });
  registerApiV1Routes(app);
  // Kafka 对接桥：settings.kafkaEnabled 才真正连 broker；命令/结果/心跳见 src/kafka.ts 头注
  await startKafkaBridge(app, config);

  // GUI 静态托管：Electron 壳注入 COLLECTOR_UI_DIR（resources/ui）；开发模式回退 collector/ui
  // fastifyStatic 要求绝对路径（测试传相对 dataDir 时 resolve 结果仍是相对 → 统一转绝对）
  const uiRoot = resolve(process.env.COLLECTOR_UI_DIR ?? resolve(config.dataDir, '..', 'ui'));
  if (existsSync(join(uiRoot, 'index.html'))) {
    await app.register(fastifyStatic, { root: uiRoot, prefix: '/', decorateReply: true });
  }

  // 任务产物（截图/媒体）：详情页 <img src="/data/raw/<taskId>/xx.png"> 直读。
  // 仅 127.0.0.1 监听，本机风险可控；decorateReply false 因 fastifyStatic 多实例限制
  const dataRootAbs = resolve(config.dataDir);
  if (existsSync(dataRootAbs)) {
    await app.register(fastifyStatic, { root: dataRootAbs, prefix: '/data/', decorateReply: false });
  }

  app.addHook('onClose', async () => {
    await stopKafkaBridge();
    sqlite.close();
  });

  return { app, db, sqlite, config };
}
