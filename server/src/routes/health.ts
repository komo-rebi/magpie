import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { chromeWatchdogStatus } from '../chrome-watchdog.js';
import { kafkaStatus } from '../kafka.js';

export function registerHealthRoutes(app: FastifyInstance, db: Db): void {
  app.get('/healthz', async () => {
    let dbOk = false;
    try {
      db.run(sql`select 1`);
      dbOk = true;
    } catch {
      dbOk = false;
    }
    return {
      ok: dbOk,
      db: dbOk,
      chrome: chromeWatchdogStatus(),
      kafka: kafkaStatus(),
    };
  });
}
