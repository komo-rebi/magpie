/**
 * 真实用例集回归脚本（Phase 0，docs/roadmap-2026-11.md）。
 *
 * 用法：
 *   npx tsx test/regression.ts            # 提交 + 轮询 + 报告
 *   npx tsx test/regression.ts --report-only <ids文件>   # 只对账已有任务
 *
 * 流程：读 cases/real-cases.json → category 映射 action → batch 提交（≤50/批）
 *       → 轮询任务终态 → 抽验 result.json 关键字段 → 输出基线报告。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const SERVER = process.env.COLLECTOR_URL ?? 'http://127.0.0.1:7421';
const ROOT = resolve(import.meta.dirname ?? '.', '..', '..');
const CASES = resolve(import.meta.dirname ?? '.', 'cases', 'real-cases.json');
const OUT_DIR = resolve(import.meta.dirname ?? '.', 'cases');

interface CaseItem { category: string; platform: string; kind: string; url: string; note?: string }
interface TaskView {
  taskId: string; platform: string; action: string; status: string;
  target: { url: string }; resultRef: string | null; error: { code?: string; message?: string } | null;
}

const CATEGORY_ACTION: Record<string, 'post' | 'account' | 'group'> = {
  '直播': 'post', 'watch': 'post', 'reel': 'post', '图片': 'post', '纯文本': 'post',
  '个人主页': 'account', '个人账号': 'account', '公共主页': 'account',
  '群组': 'group',
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${SERVER}${path}`, { headers: { 'content-type': 'application/json' }, ...init });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

async function main() {
  const cases = JSON.parse(readFileSync(CASES, 'utf-8')) as CaseItem[];
  console.log(`用例 ${cases.length} 条，服务器 ${SERVER}`);

  // 1. batch 提交（去重窗口 30min：同 URL 可能被复用旧任务，可接受——回归看的是「当前提取器能力」）
  const taskIds: Array<{ taskId: string; category: string; url: string; platform: string }> = [];
  for (let i = 0; i < cases.length; i += 50) {
    const batch = cases.slice(i, i + 50);
    const body = {
      tasks: batch.map((c) => ({
        platform: c.platform,
        action: CATEGORY_ACTION[c.category],
        target: { url: c.url },
      })),
    };
    const res = await api<{ tasks: TaskView[] }>('/tasks/batch', { method: 'POST', body: JSON.stringify(body) });
    res.tasks.forEach((t, j) => taskIds.push({ taskId: t.taskId, category: batch[j].category, url: batch[j].url, platform: batch[j].platform }));
    console.log(`  批 ${Math.floor(i / 50) + 1}: 提交 ${res.tasks.length}`);
  }
  writeFileSync(resolve(OUT_DIR, 'regression-taskids.json'), JSON.stringify(taskIds, null, 1));

  // 2. 轮询终态（串行调度 90 条预计 15-30 分钟，超时 45 分钟）
  const deadline = Date.now() + 45 * 60_000;
  const done = new Map<string, TaskView>();
  while (Date.now() < deadline) {
    const { tasks } = await api<{ tasks: TaskView[] }>(`/tasks?limit=500`);
    const byId = new Map(tasks.map((t) => [t.taskId, t]));
    let finished = 0;
    for (const { taskId } of taskIds) {
      const t = byId.get(taskId);
      if (t && ['success', 'failed', 'cancelled'].includes(t.status)) { done.set(taskId, t); finished++; }
    }
    process.stdout.write(`\r  终态 ${finished}/${taskIds.length}  `);
    if (finished === taskIds.length) break;
    await new Promise((r) => setTimeout(r, 20_000));
  }

  // 3. 抽验 result.json 关键字段（成功 ≠ 有数据）
  const KEY_FIELDS: Record<string, string[]> = {
    account: ['name'], group: ['name'], post: ['author'],
  };
  const rows = taskIds.map(({ taskId, category, url, platform }) => {
    const t = done.get(taskId);
    const row: Record<string, unknown> = { category, platform, url, taskId, status: t?.status ?? 'timeout', error: t?.error?.code ?? '' };
    if (t?.status === 'success' && t.resultRef) {
      const abs = resolve(ROOT, t.resultRef);
      if (existsSync(abs)) {
        try {
          const data = (JSON.parse(readFileSync(abs, 'utf-8')) as { data?: Record<string, unknown> }).data ?? {};
          const missing = (KEY_FIELDS[CATEGORY_ACTION[category]] ?? []).filter((k) => {
            const v = data[k];
            if (k === 'author') return !(v && typeof v === 'object' && (v as Record<string, unknown>).name);
            return v === undefined || v === null || v === '';
          });
          row.quality = missing.length ? `缺:${missing.join(',')}` : 'ok';
        } catch { row.quality = 'result解析失败'; }
      } else row.quality = 'result文件缺失';
    }
    return row;
  });

  // 4. 报告
  const agg = new Map<string, { total: number; success: number; quality: number }>();
  for (const r of rows) {
    const k = `${r.category}|${r.platform}`;
    const a = agg.get(k) ?? { total: 0, success: 0, quality: 0 };
    a.total++;
    if (r.status === 'success') { a.success++; if (r.quality === 'ok') a.quality++; }
    agg.set(k, a);
  }
  const lines = [
    `# 回归基线报告 ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    '', `> 用例 ${rows.length} 条 ｜ 成功 ${rows.filter((r) => r.status === 'success').length} ｜ 数据质量合格 ${rows.filter((r) => r.quality === 'ok').length}`, '',
    '| 类别 | 平台 | 终态/总数 | 成功率 | 质量合格 |', '|---|---|---|---|---|',
  ];
  for (const [k, a] of [...agg.entries()].sort()) {
    const [cat, plat] = k.split('|');
    lines.push(`| ${cat} | ${plat} | ${a.total} | ${(a.success / a.total * 100).toFixed(0)}% | ${a.quality} |`);
  }
  lines.push('', '## 失败明细', '');
  for (const r of rows.filter((r) => r.status !== 'success' || r.quality !== 'ok')) {
    lines.push(`- [${r.category}/${r.platform}] ${r.url} → ${r.status} ${r.error} ${r.quality ?? ''}`);
  }
  const report = resolve(OUT_DIR, `baseline-${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(report, lines.join('\n'));
  writeFileSync(resolve(OUT_DIR, 'regression-latest.json'), JSON.stringify(rows, null, 1));
  console.log(`\n报告 → ${report}`);
}

main().catch((e) => { console.error('回归失败:', e.message); process.exit(1); });
