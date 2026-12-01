import type { FastifyInstance } from 'fastify';
import { mkdirSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { and, count, desc, eq } from 'drizzle-orm';
import {
  ActionSchema,
  PlatformSchema,
  TaskStatusSchema,
  TaskTargetSchema,
  type TaskEnvelope,
} from '@magpie-collector/contract';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { rawArtifact, task } from '../db/schema.js';
import { genTaskId } from '../ids.js';
import { DEFAULT_PRIORITY, PrioritySchema } from '@magpie-collector/contract';
import { findReusableTask, getTaskRow, rowToEnvelope } from '../taskStore.js';
import { z } from 'zod';

export const SubmitTaskBodySchema = z.object({
  platform: PlatformSchema,
  action: ActionSchema,
  target: TaskTargetSchema,
  priority: PrioritySchema.default(DEFAULT_PRIORITY),
  /** 外部任务号（hub 下发 task.create payload 带 taskId，采集链路 hub 化设计 §3.1）：带则直接采用，results 回传同值；缺省自生成 */
  taskId: z.string().max(128).optional(),
});

export const BatchBodySchema = z.object({
  tasks: z.array(SubmitTaskBodySchema).min(1).max(50),
});

interface AppDeps {
  db: Db;
  config: Config;
}

export function registerTaskRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { db, config } = deps;

  /** 提交任务：校验 → 去重 → 落库 pending → 建 raw 目录 */
  app.post('/tasks', async (request, reply) => {
    const parsed = SubmitTaskBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'INVALID_TASK', detail: parsed.error.issues });
    }
    const { platform, action, target, priority } = parsed.data;
    const externalTaskId = parsed.data.taskId;
    const now = Date.now();

    // URL 入口校验（2026-11-05 用户拍板放宽）：只校验域名归属，不做内容形态白名单——
    // 链接是否真的是帖子由采集过程判断（打不开/非帖子 → extractor 报错进修复队列），入口不预拒
    if (action === 'post' && platform === 'facebook') {
      if (!/^https?:\/\/(www\.|m\.|web\.)?facebook\.com\//i.test(target.url)) {
        return reply.status(400).send({
          error: 'NOT_A_POST_URL',
          detail: '仅接受 facebook.com 链接（含 www./m./web. 前缀）。链接是否为有效帖子由采集过程判断，无效链接会以提取失败收场',
        });
      }
      // 群组锚点帖规范化（确定性优化，非校验）：groups/<gid>/?multi_permalinks=<pid> → /groups/<gid>/posts/<pid>/ 直链。
      // 直链呈现单帖 dialog；锚点页是 feed 流 + 通知条 dialog 干扰，确定性差（2026-11-05 实测）
      const anchorMatch = /[?&]multi_permalinks=(\d+)/.exec(target.url);
      const groupMatch = /facebook\.com\/groups\/(\d+)\//i.exec(target.url);
      const fbPath = target.url.replace(/^https?:\/\/(www\.|m\.|web\.)?facebook\.com\//i, '');
      if (anchorMatch && groupMatch && !/\/posts\//.test(fbPath)) {
        target.url = `https://www.facebook.com/groups/${groupMatch[1]}/posts/${anchorMatch[1]}/`;
      }
    }

    // 外部 taskId（hub 下发）幂等：hub 断连重发/补投会带同一 taskId 重发 task.create，
    // 已存在则直接返回该任务（results 回传该 id，hub 精确关联）；带外部 id 时跳过 URL 去重
    //（hub 期望拿回自己下发的 id，且 hub/hb 层各自有 30min 去重挡重复采集）
    if (externalTaskId) {
      const existing = getTaskRow(db, externalTaskId);
      if (existing) {
        return reply.status(200).send({ task: rowToEnvelope(existing), deduped: true });
      }
      const taskId = externalTaskId;
      mkdirSync(resolve(config.dataDir, 'raw', taskId), { recursive: true });
      db.insert(task)
        .values({ id: taskId, platform, action, targetUrl: target.url, priority, status: 'pending', createdAt: now })
        .run();
      const row = getTaskRow(db, taskId);
      if (!row) {
        return reply.status(500).send({ error: 'INTERNAL', detail: 'task vanished after insert' });
      }
      return reply.status(201).send({ task: rowToEnvelope(row), deduped: false });
    }

    const reusedId = findReusableTask(
      db,
      { platform, action, url: target.url },
      now,
      config.dedupWindowMs,
    );
    if (reusedId) {
      const row = getTaskRow(db, reusedId);
      if (row) {
        // 去重命中且原任务已终态：results 已推过一次，调用方（hb）可能错过——补推一次
        //（results 按 taskId 幂等，重复推送无害；跑行中的任务终态自然推，无需补）（2026-11-06 hb 联调发现）
        if (['success', 'failed', 'canceled'].includes(row.status)) {
          void import('../kafka.js').then(async (k) => {
            let resultData: unknown = null;
            try {
              const rf = resolve(config.dataDir, 'raw', row.id, 'result.json');
              resultData = JSON.parse(await readFile(rf, 'utf-8'))?.data ?? null;
            } catch { /* 无 result 文件（failed 常态）置 null */ }
            k.publishTaskResult({
              taskId: row.id,
              platform: row.platform,
              action: row.action,
              targetUrl: row.targetUrl,
              status: row.status as 'success' | 'failed' | 'canceled',
              completedAt: row.completedAt ?? now,
              result: resultData,
              dedupOf: row.id,
              errorCode: row.status === 'success' ? null : (row.errorCode ?? 'REPLAYED'),
              errorMessage: row.status === 'success' ? null : (row.errorMessage ?? '去重命中：原任务终态补推'),
            });
          });
        }
        return reply.status(200).send({ task: rowToEnvelope(row), deduped: true });
      }
    }

    const taskId = genTaskId(platform, action, priority, now);
    mkdirSync(resolve(config.dataDir, 'raw', taskId), { recursive: true });
    db.insert(task)
      .values({
        id: taskId,
        platform,
        action,
        targetUrl: target.url,
        priority,
        status: 'pending',
        createdAt: now,
      })
      .run();

    const row = getTaskRow(db, taskId);
    if (!row) {
      return reply.status(500).send({ error: 'INTERNAL', detail: 'task vanished after insert' });
    }
    return reply.status(201).send({ task: rowToEnvelope(row), deduped: false });
  });

  app.get('/tasks/:taskId', async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const row = getTaskRow(db, taskId);
    if (!row) return reply.status(404).send({ error: 'TASK_NOT_FOUND' });
    return reply.send({ task: rowToEnvelope(row) });
  });

  /** 任务列表（管理台用）：状态/平台/动作过滤 + 分页，按创建时间倒序 */
  app.get('/tasks', async (request) => {
    const q = request.query as {
      status?: string;
      platform?: string;
      action?: string;
      limit?: string;
      offset?: string;
    };

    const conditions = [];
    if (q.status && TaskStatusSchema.safeParse(q.status).success) {
      conditions.push(eq(task.status, q.status));
    }
    if (q.platform && PlatformSchema.safeParse(q.platform).success) {
      conditions.push(eq(task.platform, q.platform));
    }
    if (q.action && ActionSchema.safeParse(q.action).success) {
      conditions.push(eq(task.action, q.action));
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const offset = Math.max(Number(q.offset) || 0, 0);

    const rows = db
      .select()
      .from(task)
      .where(where)
      .orderBy(desc(task.createdAt))
      .limit(limit)
      .offset(offset)
      .all();
    const totalRow = db.select({ n: count() }).from(task).where(where).get();

    return { tasks: rows.map(rowToEnvelope), total: totalRow?.n ?? 0, limit, offset };
  });

  /** 任务的 raw 留档索引（M0 为空，M1 起 server 写入） */
  app.get('/tasks/:taskId/artifacts', async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    if (!getTaskRow(db, taskId)) return reply.status(404).send({ error: 'TASK_NOT_FOUND' });
    const rows = db
      .select()
      .from(rawArtifact)
      .where(eq(rawArtifact.taskId, taskId))
      .orderBy(desc(rawArtifact.createdAt))
      .all();
    return { artifacts: rows };
  });

  /** 成功任务的提取结果（result.json 内容，GUI 详情页用） */
  app.get('/tasks/:taskId/result', async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const row = getTaskRow(db, taskId);
    if (!row) return reply.status(404).send({ error: 'TASK_NOT_FOUND' });
    if (!row.resultRef) return reply.status(404).send({ error: 'NO_RESULT' });
    try {
      // 兼容两代 ref 格式：新 ref 相对 dataDir（raw/<id>/result.json），
      // 旧 ref 自带 data/ 前缀（data/raw/...）——去掉前缀再拼，否则双 data/ 404
      const rel = row.resultRef.replace(/^[\\/]?data[\\/]/, '');
      const candidates = [resolve(config.dataDir, rel), resolve(config.dataDir, row.resultRef)];
      const found = candidates.find((p) => existsSync(p));
      if (!found) throw new Error('missing');
      const content = await readFile(found, 'utf-8');
      return reply.type('application/json').send(JSON.parse(content));
    } catch {
      return reply.status(404).send({ error: 'RESULT_FILE_MISSING', detail: row.resultRef });
    }
  });

  /** 批量提交（M2）：逐个去重建任务，同 target 窗口内复用 */
  app.post('/tasks/batch', async (request, reply) => {
    const parsed = BatchBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'INVALID_BATCH', detail: parsed.error.issues });
    }
    const now = Date.now();
    const results: Array<{ task: TaskEnvelope; deduped: boolean }> = [];
    let dedupedCount = 0;
    for (const t of parsed.data.tasks) {
      // 外部 taskId（hub 下发）幂等：同 id 重发直接复用（防主键冲突）
      if (t.taskId) {
        const existing = getTaskRow(db, t.taskId);
        if (existing) {
          results.push({ task: rowToEnvelope(existing), deduped: true });
          dedupedCount++;
          continue;
        }
      }
      const reusedId = findReusableTask(
        db,
        { platform: t.platform, action: t.action, url: t.target.url },
        now,
        config.dedupWindowMs,
      );
      if (reusedId) {
        const row = getTaskRow(db, reusedId);
        if (row) {
          results.push({ task: rowToEnvelope(row), deduped: true });
          dedupedCount++;
          continue;
        }
      }
      const taskId = t.taskId ?? genTaskId(t.platform, t.action, t.priority, now + results.length);
      mkdirSync(resolve(config.dataDir, 'raw', taskId), { recursive: true });
      db.insert(task)
        .values({ id: taskId, platform: t.platform, action: t.action, targetUrl: t.target.url, priority: t.priority, status: 'pending', createdAt: now })
        .run();
      const row = getTaskRow(db, taskId);
      if (row) results.push({ task: rowToEnvelope(row), deduped: false });
    }
    return reply.status(201).send({ tasks: results, total: results.length, dedupedCount });
  });

  /** 取消：仅 pending 可直接取消；running 的取消 M1 接引擎 AbortSignal 后开放 */
  app.post('/tasks/:taskId/cancel', async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const row = getTaskRow(db, taskId);
    if (!row) return reply.status(404).send({ error: 'TASK_NOT_FOUND' });

    // running：CAS 抢占终态后发 abort 信号，引擎返回被 applyResult 的 CAS 拒绝，不会覆盖终态
    if (row.status === 'running') {
      const cas = db
        .update(task)
        .set({ status: 'canceled', completedAt: Date.now() })
        .where(and(eq(task.id, taskId), eq(task.status, 'running')))
        .run();
      if (!cas.changes) {
        return reply.status(409).send({ error: 'STATE_CHANGED', detail: '任务刚结束，请刷新' });
      }
      const { abortRunning } = await import('../cancelRegistry.js');
      const signalled = abortRunning(taskId);
      const updated = getTaskRow(db, taskId);
      return reply.send({ task: updated ? rowToEnvelope(updated) : undefined, aborted: signalled });
    }
    if (row.status !== 'pending') {
      return reply.status(409).send({ error: 'NOT_CANCELLABLE', detail: `status=${row.status}` });
    }

    const result = db
      .update(task)
      .set({ status: 'canceled', completedAt: Date.now() })
      .where(and(eq(task.id, taskId), eq(task.status, 'pending')))
      .run();
    if (!result.changes) {
      return reply.status(409).send({ error: 'STATE_CHANGED', detail: '并发修改，请重查' });
    }

    const updated = getTaskRow(db, taskId);
    return reply.send({ task: updated ? rowToEnvelope(updated) : undefined });
  });
}

export type { TaskEnvelope };
