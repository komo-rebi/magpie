/**
 * platform 业务侧调用模拟器（examples/platform-simulator）
 * ================================================
 * 站在 platform-ultra 的角度，走 Kafka 队列完整模拟外部调用：
 *
 *   1. produce  {prefix}.commands   task.create 命令（id = platform collectJobId）
 *   2. consume  {prefix}.replies    收到命令即回执（platform 同步等 5s，超时判提交失败）
 *   3. consume  {prefix}.results    任务终态推送（success 时 result 内嵌完整结果，
 *                                   media 为 platform 上传接口返回的对象 key）
 *
 * 用法：
 *   node examples/platform-simulator/index.cjs [platform] [action] [targetUrl]
 *   默认：facebook account https://www.facebook.com/zhongwen.tv
 *
 * 环境要求：magpie 节点已启动且 Kafka 桥已连（healthz.kafka.connected=true）。
 */
'use strict';

// kafkajs 从 server 的依赖解析（example 包不单独安装依赖）
const { createRequire } = require('node:module');
const serverRequire = createRequire(require('node:path').resolve(__dirname, '../../server/src/index.js'));
const Kafka = serverRequire('kafkajs').Kafka;

// ---------- 参数 ----------
const BROKERS = (process.env.HB_KAFKA_BROKERS ?? '127.0.0.1:9092').split(',');
const PREFIX = process.env.HB_TOPIC_PREFIX ?? 'magpie';
const COLLECT_JOB_ID = `${Date.now()}_mpacc_sim1`; // platform 侧 collectJobId 形态：{ts}_{类型}_{序号}
const REPLY_TIMEOUT_MS = 5_000; // platform 对回执的等待上限（超时=提交失败，错误码 12310）
const RESULT_TIMEOUT_MS = Number(process.env.HB_RESULT_TIMEOUT ?? 240_000); // 终态等待上限
const [, , argPlatform, argAction, argTarget] = process.argv;

// magpie task.create 契约（platform 对接层把 {targetUrl, platformId} 转成本格式后再发 commands）
const TASK = {
  platform: argPlatform ?? 'facebook',
  action: argAction ?? 'account',
  target: { url: argTarget ?? 'https://www.facebook.com/afad' },
};
// 采集链路 hub 化 §3.1 验证：HB_TASK_ID 模拟 hub 下发的 payload.taskId（节点应直接采用，
// replies 回执与 results 回传同值）；不设则不带（节点自生成 id，行为不变）
const HUB_TASK_ID = process.env.HB_TASK_ID ?? '';
if (HUB_TASK_ID) TASK.taskId = HUB_TASK_ID;

// ---------- 时序打点 ----------
const T0 = Date.now();
const at = () => `+${((Date.now() - T0) / 1000).toFixed(1)}s`;
const log = (tag, msg) => console.log(`[${at().padStart(7)}] ${tag.padEnd(9)} ${msg}`);

async function main() {
  console.log('════════════════════════════════════════════════════════');
  console.log(' platform 调用模拟器：Kafka 通道下发采集任务');
  console.log(` broker=${BROKERS.join(',')}  prefix=${PREFIX}`);
  console.log(` collectJobId=${COLLECT_JOB_ID}`);
  console.log(` 任务: ${TASK.platform}/${TASK.action}`);
  console.log(` 目标: ${TASK.target.url}`);
  console.log('════════════════════════════════════════════════════════');

  const kafka = new Kafka({ clientId: 'platform-ultra-simulator', brokers: BROKERS });

  // ---- 先订阅（避免漏消息），再发送 ----
  const consumer = kafka.consumer({ groupId: `platform-magpie-sim-${COLLECT_JOB_ID}` });
  await consumer.connect();
  const seenReplies = [];
  const seenResults = [];
  let replyHit = null; // { taskId }
  let resultHit = null; // 完整 results 消息

  await consumer.subscribe({ topic: `${PREFIX}.replies`, fromBeginning: false });
  await consumer.subscribe({ topic: `${PREFIX}.results`, fromBeginning: false });
  consumer.run({
    eachMessage: async ({ topic, message }) => {
      let m;
      try { m = JSON.parse(message.value.toString()); } catch { return; }
      if (topic.endsWith('.replies')) {
        seenReplies.push(m);
        if (m.id === COLLECT_JOB_ID && !replyHit) replyHit = m;
      } else {
        seenResults.push(m);
        // results 按 taskId 幂等匹配（task.create 回执里的 taskId = platform 引擎任务号）
        if (replyHit?.data?.task?.taskId && m.taskId === replyHit.data.task.taskId && !resultHit) resultHit = m;
      }
    },
  });
  // 等 consumer 真正 join 消费组（join 前发送会错过回执——platform 真实场景 consumer 常驻，此处模拟同一约束）
  await new Promise((resolveJoin) => {
    const t = setTimeout(resolveJoin, 15_000);
    consumer.on(consumer.events.GROUP_JOIN, () => { clearTimeout(t); resolveJoin(); });
  });

  // ---- ① 发 task.create ----
  const producer = kafka.producer();
  await producer.connect();
  await producer.send({
    topic: `${PREFIX}.commands`,
    messages: [{ key: COLLECT_JOB_ID, value: JSON.stringify({ id: COLLECT_JOB_ID, ts: Date.now(), type: 'task.create', payload: TASK }) }],
  });
  log('commands', `→ task.create 已发送（collectJobId=${COLLECT_JOB_ID}）`);

  // ---- ② 等 replies 回执（platform 同步等待 5s）----
  const replyWaitStart = Date.now();
  while (!replyHit && Date.now() - replyWaitStart < REPLY_TIMEOUT_MS) await new Promise((r) => setTimeout(r, 200));
  if (!replyHit) {
    log('replies', `✗ ${REPLY_TIMEOUT_MS / 1000}s 回执超时 → platform 判提交失败（错误码 12310），不产生脏任务`);
    await teardown(consumer, producer);
    process.exit(2);
  }
  const replyLag = Date.now() - replyWaitStart;
  if (replyHit.ok) {
    log('replies', `✓ 收到命令即回执（${replyLag}ms）taskId=${replyHit.data?.task?.taskId}`);
  } else {
    log('replies', `✗ 回执失败（${replyLag}ms）error=${JSON.stringify(replyHit.error)}`);
    await teardown(consumer, producer);
    process.exit(3);
  }

  const taskId = replyHit.data.task.taskId;
  if (HUB_TASK_ID && taskId !== HUB_TASK_ID) {
    log('验收', `✗ §3.1 taskId 透传失败：回执 taskId=${taskId} ≠ 下发 taskId=${HUB_TASK_ID}`);
    await teardown(consumer, producer);
    process.exit(5);
  }
  if (HUB_TASK_ID) log('验收', `✓ §3.1 回执 taskId=下发值（${HUB_TASK_ID}）`);
  log('……', `等待采集终态（results 按 taskId=${taskId} 匹配）…`);

  // ---- ③ 等 results 终态 ----
  const resultWaitStart = Date.now();
  while (!resultHit && Date.now() - resultWaitStart < RESULT_TIMEOUT_MS) await new Promise((r) => setTimeout(r, 500));
  if (!resultHit) {
    log('results', `✗ ${RESULT_TIMEOUT_MS / 1000}s 未收到终态 → platform 侧 10 分钟超时兜底判 failed`);
    await teardown(consumer, producer);
    process.exit(4);
  }
  log('results', `✓ 收到终态 status=${resultHit.status}（耗时 ${((Date.now() - resultWaitStart) / 1000).toFixed(1)}s）`);
  if (HUB_TASK_ID && resultHit.taskId !== HUB_TASK_ID) {
    log('验收', `✗ §3.1 results 回传 taskId=${resultHit.taskId} ≠ 下发 taskId=${HUB_TASK_ID}`);
    await teardown(consumer, producer);
    process.exit(6);
  }
  if (HUB_TASK_ID) log('验收', `✓ §3.1 results 回传 taskId=下发值（${HUB_TASK_ID}）`);
  console.log('');
  console.log('══════════════ results 消息内容 ══════════════');
  console.log(JSON.stringify(resultHit, null, 2).slice(0, 4000));
  console.log('══════════════════════════════════════════════');

  // ---- 验收要点打分（platform 需求定义 v1 §6 口径）----
  const r = resultHit.result ?? {};
  const checks = [];
  if (resultHit.status === 'success') {
    const must = [
      ['platformUserId', r.platformUserId],
      ['url', r.url],
      ['name', r.name],
    ];
    for (const [k, v] of must) checks.push([`必填 ${k}`, v != null && v !== '' ? '✓' : '✗ 缺失']);
    checks.push(['尽力 avatarUrl(=platform key)', r.avatarUrl ? (String(r.avatarUrl).startsWith('platform/upload/') ? '✓ 对象key' : '△ 非key: ' + String(r.avatarUrl).slice(0, 40)) : '△ 缺失']);
    checks.push(['尽力 followerCount(数字)', typeof r.followerCount === 'number' ? `✓ ${r.followerCount}` : `△ ${JSON.stringify(r.followerCount)}`]);
    checks.push(['CDN 溯源 extra.sourceMedia', r.extra?.sourceMedia ? '✓' : '△']);
    checks.push(['collectedAt 毫秒', typeof r.collectedAt === 'number' ? '✓' : '✗']);
  } else {
    checks.push(['errorCode 可读', resultHit.error?.code ?? '✗ 无']);
    checks.push(['errorMessage 运营可读', resultHit.error?.message ?? '✗ 无']);
  }
  console.log('');
  console.log('── 验收要点（platform 需求定义 v1）──');
  for (const [k, v] of checks) console.log(`  ${String(v).padEnd(30)} ${k}`);
  console.log('');
  console.log(`全链路总耗时：${((Date.now() - T0) / 1000).toFixed(1)}s（回执 ${replyLag}ms + 采集 ${(resultWaitStart + (resultHit.completedAt ?? 0) - replyWaitStart > 0 ? Date.now() - resultWaitStart : 0) / 1000 | 0}s 级）`);
  await teardown(consumer, producer);
}

async function teardown(consumer, producer) {
  await consumer.disconnect().catch(() => {});
  await producer.disconnect().catch(() => {});
}

main().catch((e) => { console.error('simulator crashed:', e); process.exit(1); });
