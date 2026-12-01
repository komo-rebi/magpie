/**
 * 回归对账：按 platform+url 关联任务表，生成基线报告（配合 regression.ts 提交的批次）。
 * 用法：npx tsx test/regress-report.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SERVER = process.env.COLLECTOR_URL ?? 'http://127.0.0.1:7421';
const ROOT = resolve(import.meta.dirname ?? '.', '..', '..');
const OUT_DIR = resolve(import.meta.dirname ?? '.', 'cases');

interface CaseItem { category: string; platform: string; kind: string; url: string }
interface TaskView { taskId: string; platform: string; status: string; target: { url: string }; resultRef: string | null; error: { code?: string } | null }

const CATEGORY_ACTION: Record<string, string> = {
  '直播': 'post', 'watch': 'post', 'reel': 'post', '图片': 'post', '纯文本': 'post',
  '个人主页': 'account', '个人账号': 'account', '公共主页': 'account', '群组': 'group',
};

async function main() {
  const cases = JSON.parse(readFileSync(resolve(OUT_DIR, 'regression-taskids.json'), 'utf-8')) as CaseItem[];
  const { tasks } = JSON.parse(await (await fetch(`${SERVER}/tasks?limit=1000`)).text()) as { tasks: TaskView[] };
  // 回归批次 = 今天提交的（按 taskId 日期段）；URL+platform 关联
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const byKey = new Map<string, TaskView>();
  for (const t of tasks) {
    if (!t.taskId.includes(today)) continue;
    byKey.set(`${t.platform}|${t.target.url}`, t);
  }
  const norm = (u: string) => u.replace(/\/$/, '');
  const rows = cases.map((c) => {
    const t = byKey.get(`${c.platform}|${norm(c.url)}`) ?? byKey.get(`${c.platform}|${c.url}`);
    return { ...c, taskId: t?.taskId, status: t?.status ?? '未入队', error: t?.error?.code ?? '', resultRef: t?.resultRef };
  });

  const agg = new Map<string, { total: number; success: number; failed: number; pending: number }>();
  for (const r of rows) {
    const k = `${r.category}|${r.platform}`;
    const a = agg.get(k) ?? { total: 0, success: 0, failed: 0, pending: 0 };
    a.total++;
    if (r.status === 'success') a.success++;
    else if (r.status === 'failed' || r.status === 'cancelled') a.failed++;
    else a.pending++;
    agg.set(k, a);
  }
  const fin = rows.filter((r) => ['success', 'failed', 'cancelled'].includes(r.status)).length;
  const lines = [
    `# 回归基线报告 ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    '', `> 终态 ${fin}/${rows.length} ｜ 成功 ${rows.filter((r) => r.status === 'success').length} ｜ 失败 ${rows.filter((r) => ['failed', 'cancelled'].includes(r.status)).length}`, '',
    '| 类别 | 平台 | 总数 | 成功 | 失败 | 进行中 |', '|---|---|---|---|---|---|',
  ];
  for (const [k, a] of [...agg.entries()].sort()) {
    const [cat, plat] = k.split('|');
    lines.push(`| ${cat} | ${plat} | ${a.total} | ${a.success} | ${a.failed} | ${a.pending} |`);
  }
  lines.push('', '## 未成功明细', '');
  for (const r of rows.filter((r) => r.status !== 'success')) {
    lines.push(`- [${r.category}/${r.platform}] ${r.url} → ${r.status} ${r.error}`);
  }
  writeFileSync(resolve(OUT_DIR, `baseline-${new Date().toISOString().slice(0, 10)}.md`), lines.join('\n'));
  writeFileSync(resolve(OUT_DIR, 'regression-latest.json'), JSON.stringify(rows, null, 1));
  console.log(lines.slice(0, 20).join('\n'));
  console.log(`\n→ ${resolve(OUT_DIR, 'baseline-' + new Date().toISOString().slice(0, 10) + '.md')} ｜ 终态 ${fin}/${rows.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
