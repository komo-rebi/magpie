import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PlatformSchema, ActionSchema } from '@magpie-collector/contract';
import { q, exec } from './db.js';
import { submitTask, runPlanTick } from './orchestrator.js';
import type { HubKafka } from './kafka.js';

/**
 * hub REST API（一期无鉴权，共识 §9）
 *   GET  /healthz                 健康与桥状态
 *   GET  /api/nodes               节点台账（在线状态/队列/登录态摘要）
 *   POST /api/jobs                即时任务提交（消费者入口，如 hb）
 *   GET  /api/jobs/:taskId        即时任务状态（终态含 result）
 *   CRUD /api/targets             目标管理
 *   CRUD /api/plans               计划管理（POST 即建即启用；PATCH 暂停/改频率）
 *   POST /api/plans/tick          手动触发一轮计划扫描（调试用）
 *   GET  /api/data/posts|profiles|groups   数据查询（分页，消费者补拉/对账）
 */
export function registerRoutes(app: FastifyInstance, bridge: () => HubKafka | null, opts: { markOffline: () => Promise<number> }): void {
  app.get('/healthz', async () => {
    const b = bridge();
    return {
      ok: true,
      kafka: b ? { connected: b.status.connected, resultsConsumed: b.status.resultsConsumed, heartbeatsConsumed: b.status.heartbeatsConsumed, lastError: b.status.lastError } : null,
      ts: Date.now(),
    };
  });

  // ---- 节点 ----
  app.get('/api/nodes', async () => {
    const rows = await q<Record<string, unknown>>(`SELECT * FROM nodes ORDER BY status DESC, node_id`);
    await opts.markOffline();
    return { nodes: rows };
  });

  // ---- 即时任务（消费者入口）----
  const JobSchema = z.object({
    platform: PlatformSchema,
    action: ActionSchema,
    targetUrl: z.string().url(),
    priority: z.number().int().min(1).max(5).default(3),
    consumer: z.string().default('unknown'),
    externalId: z.string().max(128).optional(),
  });
  app.post('/api/jobs', async (request, reply) => {
    const parsed = JobSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'INVALID_JOB', detail: parsed.error.issues });
    const { taskId, dispatched } = await submitTask({
      source: 'job',
      consumer: parsed.data.consumer,
      externalId: parsed.data.externalId,
      platform: parsed.data.platform,
      action: parsed.data.action,
      targetUrl: parsed.data.targetUrl,
      priority: parsed.data.priority,
    });
    return reply.status(202).send({ taskId, externalId: parsed.data.externalId ?? null, dispatched });
  });

  app.get('/api/jobs/:taskId', async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    // 支持按 hub taskId 或消费者 externalId 查询（externalId 取最近一条）
    const rows = await q<Record<string, unknown>>(
      `SELECT * FROM tasks WHERE task_id=? OR (external_id=? AND submitted_at=(SELECT MAX(submitted_at) FROM tasks WHERE external_id=?)) LIMIT 1`,
      [taskId, taskId, taskId],
    );
    if (rows.length === 0) return reply.status(404).send({ error: 'NOT_FOUND' });
    const t = rows[0]!;
    // 终态附 result 原始数据（从 posts/profiles/groups 反查 detail，保持响应体可控）
    // 兼容两种状态口径：migrate 注释的 'succeeded' 与 ingest 实际回填的节点口径 'success'
    if (String(t.status) === 'succeeded' || String(t.status) === 'success') {
      const platform = String(t.platform);
      // mysql2 对 JSON 列返回已 parse 的对象，兼容字符串/对象两种形态
      const parseDetail = (d: unknown) => (typeof d === 'string' ? JSON.parse(d) : d) as Record<string, unknown>;
      if (String(t.action) === 'account') {
        const r = await q<{ detail: string }>(`SELECT detail FROM profiles WHERE platform=? ORDER BY last_updated_at DESC LIMIT 1`, [platform]);
        if (r.length) (t as Record<string, unknown>).result = { data: parseDetail(r[0]!.detail) };
      } else if (String(t.action) === 'post') {
        const url = String(t.target_url);
        const r = await q<{ detail: string }>(`SELECT detail FROM posts WHERE detail->>'$.url'=? LIMIT 1`, [url]);
        if (r.length) (t as Record<string, unknown>).result = { data: parseDetail(r[0]!.detail) };
      }
    }
    return t;
  });

  // ---- 目标 ----
  const TargetSchema = z.object({
    platform: PlatformSchema,
    action: ActionSchema,
    targetUrl: z.string().url(),
    targetRef: z.string().max(256).nullish(),
    name: z.string().max(256).nullish(),
    accountId: z.number().int().nullish(),
    boundNode: z.string().max(64).nullish(),
  });
  app.post('/api/targets', async (request, reply) => {
    const parsed = TargetSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'INVALID_TARGET', detail: parsed.error.issues });
    const d = parsed.data;
    const now = Date.now();
    try {
      const r = await exec(
        `INSERT INTO targets (platform, action, target_url, target_ref, name, account_id, bound_node, enabled, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,1,?,?)`,
        [d.platform, d.action, d.targetUrl, d.targetRef ?? null, d.name ?? null, d.accountId ?? null, d.boundNode ?? null, now, now],
      );
      return { id: r.insertId };
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err);
      if (msg.includes('Duplicate')) return reply.status(409).send({ error: 'DUPLICATE_TARGET' });
      throw err;
    }
  });
  app.get('/api/targets', async (request) => {
    const { platform, enabled } = request.query as { platform?: string; enabled?: string };
    const rows = await q<Record<string, unknown>>(
      `SELECT * FROM targets WHERE (? IS NULL OR platform=?) AND (? IS NULL OR enabled=?) ORDER BY id DESC LIMIT 500`,
      [platform ?? null, platform ?? null, enabled ?? null, enabled === undefined ? null : Number(enabled)],
    );
    return { targets: rows };
  });
  app.patch('/api/targets/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = TargetSchema.partial().safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'INVALID_TARGET', detail: parsed.error.issues });
    const d = parsed.data;
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [col, v] of [
      ['name', d.name],
      ['target_ref', d.targetRef],
      ['account_id', d.accountId],
      ['bound_node', d.boundNode],
      ['enabled', 'enabled' in d ? (d.enabled ? 1 : 0) : undefined],
    ] as const) {
      if (v !== undefined) {
        sets.push(`${col}=?`);
        vals.push(v);
      }
    }
    if (sets.length === 0) return reply.status(400).send({ error: 'EMPTY_PATCH' });
    vals.push(Date.now(), id);
    await exec(`UPDATE targets SET ${sets.join(', ')}, updated_at=? WHERE id=?`, vals);
    return { ok: true };
  });
  app.delete('/api/targets/:id', async (request) => {
    const { id } = request.params as { id: string };
    const now = Date.now();
    await exec(`UPDATE targets SET enabled=0, updated_at=? WHERE id=?`, [now, id]); // 软删：计划/任务历史保留引用
    await exec(`UPDATE plans SET enabled=0, updated_at=? WHERE target_id=?`, [now, id]);
    return { ok: true };
  });

  // ---- 计划 ----
  const PlanSchema = z.object({
    targetId: z.number().int(),
    intervalMs: z.number().int().min(60_000),
    priority: z.number().int().min(1).max(5).default(3),
    enabled: z.boolean().default(true),
  });
  app.post('/api/plans', async (request, reply) => {
    const parsed = PlanSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'INVALID_PLAN', detail: parsed.error.issues });
    const d = parsed.data;
    const now = Date.now();
    const r = await exec(
      `INSERT INTO plans (target_id, interval_ms, priority, enabled, next_run_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
      [d.targetId, d.intervalMs, d.priority, d.enabled ? 1 : 0, d.enabled ? now : null, now, now],
    );
    return { id: r.insertId };
  });
  app.get('/api/plans', async () => {
    const rows = await q<Record<string, unknown>>(
      `SELECT p.*, t.platform, t.action, t.target_url, t.name AS target_name FROM plans p LEFT JOIN targets t ON t.id=p.target_id ORDER BY p.id DESC LIMIT 500`,
    );
    return { plans: rows };
  });
  app.patch('/api/plans/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = PlanSchema.partial().safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'INVALID_PLAN', detail: parsed.error.issues });
    const d = parsed.data;
    const now = Date.now();
    if (d.enabled !== undefined) {
      await exec(`UPDATE plans SET enabled=?, next_run_at=?, updated_at=? WHERE id=?`, [d.enabled ? 1 : 0, d.enabled ? now : null, now, id]);
    }
    if (d.intervalMs !== undefined) {
      await exec(`UPDATE plans SET interval_ms=?, next_run_at=?, updated_at=? WHERE id=?`, [d.intervalMs, now + d.intervalMs, now, id]);
    }
    if (d.priority !== undefined) {
      await exec(`UPDATE plans SET priority=?, updated_at=? WHERE id=?`, [d.priority, now, id]);
    }
    return { ok: true };
  });
  app.delete('/api/plans/:id', async (request) => {
    const { id } = request.params as { id: string };
    await exec(`DELETE FROM plans WHERE id=?`, [id]);
    return { ok: true };
  });
  app.post('/api/plans/tick', async () => {
    const fired = await runPlanTick();
    return { fired };
  });

  // ---- 数据查询（消费者补拉/对账）----
  app.get('/api/data/posts', async (request) => {
    const { platform, groupId, since, limit } = request.query as { platform?: string; groupId?: string; since?: string; limit?: string };
    const rows = await q<Record<string, unknown>>(
      `SELECT * FROM posts WHERE (? IS NULL OR platform=?) AND (? IS NULL OR group_ref=?) AND (? IS NULL OR last_updated_at>=?)
       ORDER BY last_updated_at DESC LIMIT ?`,
      [platform ?? null, platform ?? null, groupId ?? null, groupId ?? null, since ?? null, since ? Number(since) : null, Math.min(Number(limit ?? 100), 500)],
    );
    return { posts: rows };
  });
  app.get('/api/data/profiles', async (request) => {
    const { platform, limit } = request.query as { platform?: string; limit?: string };
    const rows = await q<Record<string, unknown>>(
      `SELECT * FROM profiles WHERE (? IS NULL OR platform=?) ORDER BY last_updated_at DESC LIMIT ?`,
      [platform ?? null, platform ?? null, Math.min(Number(limit ?? 100), 500)],
    );
    return { profiles: rows };
  });
  app.get('/api/data/groups', async (request) => {
    const { platform, limit } = request.query as { platform?: string; limit?: string };
    const rows = await q<Record<string, unknown>>(
      `SELECT * FROM groups_info WHERE (? IS NULL OR platform=?) ORDER BY last_updated_at DESC LIMIT ?`,
      [platform ?? null, platform ?? null, Math.min(Number(limit ?? 100), 500)],
    );
    return { groups: rows };
  });
}
