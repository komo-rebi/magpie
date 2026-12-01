/* 批量矩阵测试：读 fixtures/targets.json → 逐条下发 → 轮询终态 → 汇总矩阵
 * 用法：node scripts/run-matrix.cjs [--limit N]
 */
const fs = require('node:fs');
const path = require('node:path');
const BASE = 'http://127.0.0.1:7421';
const FIXTURES = path.resolve(__dirname, '../fixtures/targets.json');
const RESULT = path.resolve(__dirname, '../fixtures/matrix-result.json');

const limit = Number(process.argv.includes('--limit') ? process.argv[process.argv.indexOf('--limit') + 1] : 0);
const targets = JSON.parse(fs.readFileSync(FIXTURES, 'utf-8')).filter((t) => t.url);
const batch = limit > 0 ? targets.slice(0, limit) : targets;
console.log(`共 ${batch.length} 条样本，开始下发…`);

const post = async (p, body) => {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
};
const get = async (p) => (await fetch(BASE + p)).json();

(async () => {
  const jobs = [];
  for (const t of batch) {
    try {
      const r = await post('/api/v1/tasks', { platform: t.platform, action: t.action, target: { url: t.url } });
      const taskId = r?.data?.task?.taskId;
      if (!taskId) { console.log(`下发失败 ${t.platform}/${t.action}: ${JSON.stringify(r).slice(0, 100)}`); continue; }
      jobs.push({ ...t, taskId, status: 'pending' });
    } catch (e) { console.log(`下发异常: ${e.message}`); }
    await new Promise((r) => setTimeout(r, 400));
  }
  console.log(`已下发 ${jobs.length} 条，轮询终态…`);
  const t0 = Date.now();
  while (Date.now() - t0 < 45 * 60_000) {
    let unsettled = 0;
    for (const j of jobs) {
      if (['success', 'failed', 'cancelled'].includes(j.status)) continue;
      try {
        const r = await get(`/api/v1/tasks/${j.taskId}`);
        const st = r?.data?.task?.status;
        if (st && st !== j.status) {
          j.status = st;
          j.error = r?.data?.task?.error?.code ?? r?.data?.task?.errorCode ?? null;
          if (['success', 'failed', 'cancelled'].includes(st)) j.doneAt = Date.now();
        }
      } catch { /* ignore */ }
      if (!['success', 'failed', 'cancelled'].includes(j.status)) unsettled++;
    }
    const done = jobs.length - unsettled;
    process.stdout.write(`\r[${new Date().toLocaleTimeString('zh-CN')}] 终态 ${done}/${jobs.length}`);
    fs.writeFileSync(RESULT, JSON.stringify({ startedAt: t0, jobs }, null, 1));
    if (!unsettled) break;
    await new Promise((r) => setTimeout(r, 8000));
  }
  // 汇总
  const matrix = {};
  for (const j of jobs) {
    const k = `${j.platform}/${j.action}`;
    matrix[k] = matrix[k] ?? { total: 0, success: 0, failed: 0, errCodes: {} };
    matrix[k].total++;
    if (j.status === 'success') matrix[k].success++;
    else matrix[k].failed++;
    if (j.error) matrix[k].errCodes[j.error] = (matrix[k].errCodes[j.error] ?? 0) + 1;
  }
  fs.writeFileSync(RESULT, JSON.stringify({ startedAt: t0, finishedAt: Date.now(), matrix, jobs }, null, 1));
  console.log('\n=== 矩阵汇总 ===');
  for (const [k, m] of Object.entries(matrix)) {
    console.log(`${k}: ${m.success}/${m.total} 成功${m.failed ? ` | 失败码: ${JSON.stringify(m.errCodes)}` : ''}`);
  }
  const totalOk = jobs.filter((j) => j.status === 'success').length;
  console.log(`\n总计: ${totalOk}/${jobs.length}`);
})();
