/* 模拟外网对接系统：消费 replies/results/heartbeat，发 task.create 命令 */
const { createRequire } = require('node:module');
// kafkajs 装在 server/（pnpm workspace），scripts/ 下直接 require 解析不到——从 server 侧解析
const serverRequire = createRequire(require('node:path').resolve(__dirname, '../server/src/index.js'));
const { Kafka } = serverRequire('kafkajs');

async function main() {
  const k = new Kafka({ clientId: 'upstream-sim', brokers: ['127.0.0.1:19092'] });
  const producer = k.producer();
  const consumer = k.consumer({ groupId: 'upstream-sim-' + Date.now() }); // 独占组：收到全部消息
  await producer.connect();
  await consumer.connect();
  for (const t of ['magpie.replies', 'magpie.results', 'magpie.heartbeat']) {
    await consumer.subscribe({ topic: t, fromBeginning: true });
  }
  const seen = { replies: [], results: [], heartbeats: 0 };
  consumer.run({
    eachMessage: async ({ topic, message }) => {
      const v = JSON.parse(message.value.toString());
      if (topic === 'magpie.replies') seen.replies.push(v);
      else if (topic === 'magpie.results') seen.results.push(v);
      else seen.heartbeats += 1;
    },
  });
  await new Promise((r) => setTimeout(r, 3000));

  // 发任务命令
  await producer.send({
    topic: 'magpie.commands',
    messages: [{ value: JSON.stringify({
      id: 'cmd-e2e-1',
      type: 'task.create',
      payload: { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/groups/291053670994201/posts/28228305410175652/?e2e=1' } },
      ts: Date.now(),
    }) }],
  });

  // 等采集完成 + 结果推送
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && (seen.results.length === 0)) await new Promise((r) => setTimeout(r, 2000));

  console.log('=== 回复 ===');
  for (const r of seen.replies) console.log(JSON.stringify(r).slice(0, 260));
  console.log('=== 心跳条数 ===', seen.heartbeats);
  console.log('=== 结果推送 ===');
  for (const r of seen.results) console.log(JSON.stringify({ taskId: r.taskId, status: r.status, author: r.result?.author?.name, text: (r.result?.text || '').slice(0, 60), nodeId: r.nodeId }));
  await consumer.disconnect();
  await producer.disconnect();
}
main().then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); });
