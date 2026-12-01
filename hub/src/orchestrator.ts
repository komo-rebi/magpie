import { PLATFORM_ABBR, ACTION_ABBR, PlatformSchema, ActionSchema } from '@magpie-collector/contract';
import { z } from 'zod';
import { q, exec } from './db.js';
import { kafkaBridge } from './kafka.js';

/**
 * 任务编排：hub 是 commands 唯一生产者。
 *   submitTask() — 计划触发/即时任务统一入口：taskId 生成 → tasks 登记 → commands 下发
 *   runPlanTick() — 到期计划扫描（HUB_PLAN_TICK_MS 周期调用）
 * 亲和路由（共识 §7）：affinityNode 非空时消息 key=affinityNode，节点侧按「消息 key==自己 nodeId」过滤；
 *   空则 key=lb（负载均衡），任意节点可接。
 */

const SubmitSchema = z.object({
  source: z.enum(['plan', 'job', 'manual']).default('manual'),
  planId: z.number().int().nullish(),
  targetId: z.number().int().nullish(),
  consumer: z.string().nullish(),
  externalId: z.string().max(128).nullish(),
  platform: PlatformSchema,
  action: ActionSchema,
  targetUrl: z.string().url(),
  priority: z.number().int().min(1).max(5).default(3),
  affinityNode: z.string().max(64).nullish(),
});
export type SubmitInput = z.input<typeof SubmitSchema>;

function genHubTaskId(platform: string, action: string, now = Date.now()): string {
  const p = PLATFORM_ABBR[platform as keyof typeof PLATFORM_ABBR] ?? platform.slice(0, 2);
  const a = ACTION_ABBR[action as keyof typeof ACTION_ABBR] ?? action.slice(0, 4);
  const d = new Date(now);
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const hms = `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${p}-${a}-${ymd}-${hms}-h1-${rand}`;
}

/** 提交任务：登记 + 下发。返回 taskId；kafka 未连时任务留 queued 待重发（见 resendQueued） */
export async function submitTask(input: SubmitInput): Promise<{ taskId: string; dispatched: boolean }> {
  const cfgParsed = SubmitSchema.parse(input);
  const bridge = kafkaBridge();
  // 亲和节点：显式传参 > 目标绑定的 bound_node
  let affinity = input.affinityNode ?? null;
  if (!affinity && cfgParsed.targetId) {
    const r = await q<{ bound_node: string | null }>(`SELECT bound_node FROM targets WHERE id=?`, [cfgParsed.targetId]);
    affinity = r.length ? r[0]!.bound_node : null;
  }
  const taskId = genHubTaskId(cfgParsed.platform, cfgParsed.action);
  const now = Date.now();
  await exec(
    `INSERT INTO tasks (task_id, source, plan_id, target_id, consumer, external_id, platform, action, target_url, affinity_node, status, submitted_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?)`,
    [taskId, cfgParsed.source, cfgParsed.planId ?? null, cfgParsed.targetId ?? null, cfgParsed.consumer ?? null, cfgParsed.externalId ?? null, cfgParsed.platform, cfgParsed.action, cfgParsed.targetUrl, affinity, now],
  );
  const dispatched = await dispatchTask(taskId, cfgParsed.platform, cfgParsed.action, cfgParsed.targetUrl, cfgParsed.priority, affinity);
  return { taskId, dispatched };
}

async function dispatchTask(
  taskId: string,
  platform: string,
  action: string,
  targetUrl: string,
  priority: number,
  affinity: string | null,
): Promise<boolean> {
  const bridge = kafkaBridge();
  if (!bridge || !bridge.status.connected) return false;
  const cmdId = `cmd-${taskId}`;
  await bridge.sendCommands([
    {
      key: affinity ?? 'lb',
      value: { id: cmdId, type: 'task.create', payload: { taskId, platform, action, target: { url: targetUrl }, priority } },
    },
  ]);
  await exec(`UPDATE tasks SET status='dispatched', dispatched_at=? WHERE task_id=?`, [Date.now(), taskId]);
  return true;
}

/** 启动时/重连后重发滞留 queued 任务（kafka 断连期间的积压） */
export async function resendQueued(): Promise<number> {
  const rows = await q<{ task_id: string; platform: string; action: string; target_url: string; affinity_node: string | null }>(
    `SELECT task_id, platform, action, target_url, affinity_node FROM tasks WHERE status='queued' ORDER BY submitted_at LIMIT 100`,
  );
  let n = 0;
  for (const r of rows) {
    const ok = await dispatchTask(r.task_id, r.platform, r.action, r.target_url, 3, r.affinity_node);
    if (ok) n += 1;
  }
  return n;
}

/** 计划扫描：到期且启用的计划逐个 submitTask，推进 next_run_at */
export async function runPlanTick(): Promise<number> {
  const now = Date.now();
  const due = await q<{ id: number; target_id: number; interval_ms: number; priority: number }>(
    `SELECT id, target_id, interval_ms, priority FROM plans WHERE enabled=1 AND (next_run_at IS NULL OR next_run_at<=?) ORDER BY priority DESC, next_run_at ASC LIMIT 50`,
    [now],
  );
  let fired = 0;
  for (const plan of due) {
    const tgt = await q<{ platform: string; action: string; target_url: string; enabled: number }>(
      `SELECT platform, action, target_url, enabled FROM targets WHERE id=?`,
      [plan.target_id],
    );
    if (tgt.length === 0 || !tgt[0]!.enabled) {
      await exec(`UPDATE plans SET enabled=0, updated_at=? WHERE id=?`, [now, plan.id]); // 目标没了/停用 → 计划联动停
      continue;
    }
    const t = tgt[0]!;
    try {
      await submitTask({ source: 'plan', planId: plan.id, targetId: plan.target_id, platform: t.platform as never, action: t.action as never, targetUrl: t.target_url, priority: plan.priority });
      fired += 1;
    } catch (err) {
      console.error(`[hub-plan] 计划 ${plan.id} 触发失败:`, err);
    }
    await exec(`UPDATE plans SET last_run_at=?, next_run_at=?, updated_at=? WHERE id=?`, [now, now + plan.interval_ms, now, plan.id]);
  }
  return fired;
}

/** 节点失联扫描：超时无心跳 → offline（UI 红点用） */
export async function markOfflineNodes(offlineMs: number): Promise<number> {
  const cutoff = Date.now() - offlineMs;
  const r = await exec(`UPDATE nodes SET status='offline', updated_at=? WHERE status='online' AND last_heartbeat_at < ?`, [Date.now(), cutoff]);
  return r.affectedRows;
}
