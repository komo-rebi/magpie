/**
 * e2e 验证辅助：监听 magpietest.data.jobs，把收到的消息追加写到 data-jobs-received.jsonl
 * 用法：node scripts/watch-data-jobs.cjs [秒数]
 */
'use strict';
const { createRequire } = require('node:module');
const path = require('node:path');
const serverRequire = createRequire(path.resolve(__dirname, '../server/src/index.js'));
const Kafka = serverRequire('kafkajs').Kafka;
const fs = require('node:fs');

const BROKERS = (process.env.HB_KAFKA_BROKERS ?? '127.0.0.1:9092').split(',');
const PREFIX = process.env.HB_TOPIC_PREFIX ?? 'magpietest';
const SECONDS = Number(process.argv[2] ?? 120);
const OUT = path.resolve(__dirname, '../data-dev-cl/data-jobs-received.jsonl');

(async () => {
  const kafka = new Kafka({ clientId: 'data-jobs-watcher', brokers: BROKERS });
  const consumer = kafka.consumer({ groupId: `data-jobs-watcher-${Date.now()}` });
  await consumer.connect();
  await consumer.subscribe({ topic: `${PREFIX}.data.jobs`, fromBeginning: false });
  consumer.run({
    eachMessage: async ({ message }) => {
      const raw = message.value?.toString() ?? '';
      fs.appendFileSync(OUT, raw + '\n');
      console.log(`[data.jobs] ${raw.slice(0, 600)}`);
    },
  });
  console.log(`watching ${PREFIX}.data.jobs for ${SECONDS}s → ${OUT}`);
  setTimeout(async () => {
    await consumer.disconnect().catch(() => {});
    process.exit(0);
  }, SECONDS * 1000);
})().catch((e) => { console.error(String(e)); process.exit(1); });
