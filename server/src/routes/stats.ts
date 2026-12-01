import type { FastifyInstance } from 'fastify';
import { count, and, desc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { TASK_STATUSES, PLATFORMS, type TaskStatus, type Platform } from '@magpie-collector/contract';
import { chromeWatchdogStatus } from '../chrome-watchdog.js';
import type { Db } from '../db/index.js';
import { task, extractFailure } from '../db/schema.js';

/** 总览统计（管理台 Dashboard 用）：按状态/平台聚合 */
export function registerStatsRoutes(app: FastifyInstance, db: Db): void {
  app.get('/stats', async () => {
    const rows = db
      .select({ status: task.status, platform: task.platform, n: count() })
      .from(task)
      .groupBy(task.status, task.platform)
      .all();

    const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
    const byPlatform = Object.fromEntries(PLATFORMS.map((p) => [p, 0])) as Record<Platform, number>;
    let total = 0;
    for (const row of rows) {
      const n = Number(row.n);
      byStatus[row.status as TaskStatus] = (byStatus[row.status as TaskStatus] ?? 0) + n;
      byPlatform[row.platform as Platform] = (byPlatform[row.platform as Platform] ?? 0) + n;
      total += n;
    }

    return { total, byStatus, byPlatform };
  });

  // ---- 工作台：待办计数 + 健康状态（前端据此生成行动引导清单；登录态走 /browser/logins）----
  app.get('/workbench', async () => {
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const t0 = todayStart.getTime();

    const statusRows = db.select({ status: task.status, n: count() }).from(task).groupBy(task.status).all();
    const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
    for (const r of statusRows) counts[r.status as TaskStatus] = Number(r.n);

    const todayRows = db
      .select({ status: task.status, n: count() })
      .from(task)
      .where(gte(task.createdAt, t0))
      .groupBy(task.status)
      .all();
    let todayTotal = 0;
    let todaySuccess = 0;
    let todayFailed = 0;
    for (const r of todayRows) {
      todayTotal += Number(r.n);
      if (r.status === 'success') todaySuccess += Number(r.n);
      if (r.status === 'failed') todayFailed += Number(r.n);
    }

    const openFailures = Number(
      db.select({ n: count() }).from(extractFailure).where(eq(extractFailure.status, 'open')).all()[0]?.n ?? 0,
    );

    const lastSuccessRow = db
      .select({ completedAt: task.completedAt })
      .from(task)
      .where(eq(task.status, 'success'))
      .orderBy(desc(task.completedAt))
      .limit(1)
      .all()[0];

    const avgRow = db
      .select({ avgMs: sql<number | null>`avg(completed_at - started_at)` })
      .from(task)
      .where(and(eq(task.status, 'success'), isNotNull(task.startedAt), isNotNull(task.completedAt)))
      .all()[0];

    const wd = chromeWatchdogStatus();

    return {
      now,
      counts,
      today: { total: todayTotal, success: todaySuccess, failed: todayFailed },
      openFailures,
      lastSuccessAt: lastSuccessRow?.completedAt ?? null,
      avgDurationMs: avgRow?.avgMs != null ? Math.round(Number(avgRow.avgMs)) : null,
      chrome: { ok: wd.lastOk, lastAction: wd.lastAction, restarts: wd.restarts },
    };
  });

  // ---- 大屏总览：趋势 / 平台 / 动作 / 最近成果 / 失败榜 ----
  app.get('/stats/overview', async (request) => {
    const q = (request.query ?? {}) as { days?: string };
    const days = Math.min(60, Math.max(1, Number(q.days ?? 14) || 14));
    const now = Date.now();
    const since = now - days * 86_400_000;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    // 全量按状态
    const statusRows = db.select({ status: task.status, n: count() }).from(task).groupBy(task.status).all();
    const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
    let total = 0;
    for (const r of statusRows) {
      counts[r.status as TaskStatus] = Number(r.n);
      total += Number(r.n);
    }

    // 今日
    const todayRows = db
      .select({ status: task.status, n: count() })
      .from(task)
      .where(gte(task.createdAt, todayStart.getTime()))
      .groupBy(task.status)
      .all();
    let todayTotal = 0;
    let todaySuccess = 0;
    let todayFailed = 0;
    for (const r of todayRows) {
      todayTotal += Number(r.n);
      if (r.status === 'success') todaySuccess += Number(r.n);
      if (r.status === 'failed') todayFailed += Number(r.n);
    }

    // 平均耗时（成功任务）
    const avgRow = db
      .select({ avgMs: sql<number | null>`avg(completed_at - started_at)` })
      .from(task)
      .where(and(eq(task.status, 'success'), isNotNull(task.startedAt), isNotNull(task.completedAt)))
      .all()[0];

    // 按天趋势（本地时区）
    const trendRows = db
      .all(sql`SELECT date(created_at / 1000, 'unixepoch', 'localtime') AS day,
        count(*) AS total,
        sum(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
        sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
        FROM task WHERE created_at >= ${since}
        GROUP BY day ORDER BY day`) as Array<{ day: string; total: number; success: number; failed: number }>;
    // 补齐空白天，保证 X 轴连续
    const trendMap = new Map(trendRows.map((r) => [r.day, r]));
    const trend: Array<{ date: string; total: number; success: number; failed: number }> = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now - i * 86_400_000);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const hit = trendMap.get(key);
      trend.push({ date: key, total: hit ? Number(hit.total) : 0, success: hit ? Number(hit.success) : 0, failed: hit ? Number(hit.failed) : 0 });
    }

    // 平台分布（近 N 天）
    const platRows = db
      .select({
        platform: task.platform,
        total: count(),
        success: sql<number>`sum(CASE WHEN status = 'success' THEN 1 ELSE 0 END)`,
        failed: sql<number>`sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)`,
      })
      .from(task)
      .where(gte(task.createdAt, since))
      .groupBy(task.platform)
      .all();
    const byPlatform = platRows
      .map((r) => ({ platform: r.platform, total: Number(r.total), success: Number(r.success) || 0, failed: Number(r.failed) || 0 }))
      .sort((a, b) => b.total - a.total);

    // 动作分布（近 N 天）
    const actRows = db
      .select({ action: task.action, total: count() })
      .from(task)
      .where(gte(task.createdAt, since))
      .groupBy(task.action)
      .all();
    const byAction = actRows.map((r) => ({ action: r.action, total: Number(r.total) })).sort((a, b) => b.total - a.total);

    // 最近成功成果（含 result.json 摘要）
    const recents = db
      .select({
        taskId: task.id,
        platform: task.platform,
        action: task.action,
        targetUrl: task.targetUrl,
        completedAt: task.completedAt,
        startedAt: task.startedAt,
        resultRef: task.resultRef,
      })
      .from(task)
      .where(eq(task.status, 'success'))
      .orderBy(desc(task.completedAt))
      .limit(8)
      .all();
    const config = (app as unknown as { _hcDataDir?: string })._hcDataDir;
    const recent = recents.map((t) => {
      let title = '';
      let text = '';
      let metrics: Record<string, number | null> = {};
      let author = '';
      let coverUrl = '';
      if (t.resultRef && config) {
        try {
          const p = resolve(config, t.resultRef);
          if (existsSync(p)) {
            const data = JSON.parse(readFileSync(p, 'utf-8')) as {
              data?: { title?: string; text?: string; name?: string; metrics?: Record<string, number | null>; author?: { name?: string }; coverUrl?: string };
            };
            const d = data.data ?? {};
            title = d.title ?? d.name ?? '';
            text = (d.text ?? '').slice(0, 120);
            metrics = d.metrics ?? {};
            author = d.author?.name ?? '';
            coverUrl = d.coverUrl ?? '';
          }
        } catch { /* 产物缺失不阻塞 */ }
      }
      return {
        taskId: t.taskId,
        platform: t.platform,
        action: t.action,
        url: t.targetUrl,
        completedAt: t.completedAt,
        durationMs: t.completedAt && t.startedAt ? t.completedAt - t.startedAt : null,
        title,
        text,
        author,
        coverUrl,
        metrics,
      };
    });

    // 失败榜（近 N 天按错误码）
    const failRows = db
      .all(sql`SELECT error_code AS code, count(*) AS n, max(created_at) AS lastAt
        FROM task WHERE status = 'failed' AND created_at >= ${since}
        GROUP BY error_code ORDER BY n DESC LIMIT 6`) as Array<{ code: string; n: number; lastAt: number }>;

    return {
      generatedAt: now,
      days,
      totals: { total, ...counts, successRate: counts.success + counts.failed > 0 ? counts.success / (counts.success + counts.failed) : null },
      today: { total: todayTotal, success: todaySuccess, failed: todayFailed },
      avgDurationMs: avgRow?.avgMs != null ? Math.round(Number(avgRow.avgMs)) : null,
      trend,
      byPlatform,
      byAction,
      recent,
      failures: failRows.map((r) => ({ code: r.code ?? 'unknown', n: Number(r.n), lastAt: Number(r.lastAt) })),
    };
  });
}

/** app.ts 在注册后注入 dataDir，供 result.json 读取（避免改构造签名） */
export function setStatsDataDir(app: FastifyInstance, dataDir: string): void {
  (app as unknown as { _hcDataDir?: string })._hcDataDir = dataDir;
}
