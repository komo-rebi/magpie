/**
 * AI 修复队列：定时扫描 extract_failure(open) → 串行执行 repairOne → 更新状态；
 * PASS_REVIEWED 且源码环境可用 → 自动 apply（写回 POST_INFO）。
 *
 * 设计约束：
 * - 串行（并发 1）：LLM 修复单条 3~15 分钟，排队即可，不做并发
 * - 同一 failId 生命周期只修一次（patched/review_failed/failed 不再重跑，防 LLM 费用失控）
 * - ENV 类错误不入队（scheduler 侧已过滤）；快照缺失跳过
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { extractFailure } from '../db/schema.js';
import type { Db } from '../db/index.js';
import { repairOne, applyPatch, type PatchVerdict } from './repair.js';

export interface RepairQueueDeps {
  db: Db;
  dataDir: string;
  /* eslint-disable-next-line @typescript-eslint/no-unused-vars */
  config?: { dataDir: string };
  /** 队列日志（透传到 server log） */
  log?: (line: string) => void;
  /** 自动修复开关（默认开；环境变量 COLLECTOR_AUTO_REPAIR=0 关） */
  enabled?: boolean;
}

const SCAN_INTERVAL_MS = 60_000;
/** 单条修复上限 20 分钟（LLM 多轮+互审），超时放弃本轮 */
const REPAIR_TIMEOUT_MS = 20 * 60_000;

export class RepairQueue {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private tried = new Set<string>(); // 已处理过（入队/完成）的 fail id
  private deps: RepairQueueDeps;
  private lastVerdict: (PatchVerdict & { failId: string }) | null = null;

  constructor(deps: RepairQueueDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.deps.enabled === false || process.env.COLLECTOR_AUTO_REPAIR === '0') {
      this.deps.log?.('[repair] 自动修复已关闭（COLLECTOR_AUTO_REPAIR=0）');
      return;
    }
    this.timer = setInterval(() => void this.scan(), SCAN_INTERVAL_MS);
    this.deps.log?.('[repair] 修复队列已启动（60s 扫描 open 失败）');
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** 上一次修复结论（GUI 轮询展示） */
  get last(): (PatchVerdict & { failId: string }) | null {
    return this.lastVerdict;
  }

  private async scan(): Promise<void> {
    if (this.running) return;
    let rows: Array<{ id: string; taskId: string; targetUrl: string; errorCode: string }> = [];
    try {
      rows = this.deps.db
        .select({ id: extractFailure.id, taskId: extractFailure.taskId, targetUrl: extractFailure.targetUrl, errorCode: extractFailure.errorCode })
        .from(extractFailure)
        .where(inArray(extractFailure.status, ['open']))
        .orderBy(extractFailure.createdAt)
        .limit(3)
        .all() as typeof rows;
    } catch (e) {
      this.deps.log?.(`[repair] 扫描失败: ${String((e as Error).message).slice(0, 100)}`);
      return;
    }
    for (const row of rows) {
      if (this.running) return;
      if (this.tried.has(row.id)) continue;
      const snapDir = resolve(this.deps.dataDir, 'failures', row.taskId);
      if (!existsSync(resolve(snapDir, 'page.html'))) {
        this.tried.add(row.id); // 无快照永不重试（CDP 形态偶尔无 html）
        continue;
      }
      this.tried.add(row.id);
      await this.run(row.id, row.taskId, snapDir);
    }
  }

  /** 手动触发入口（GUI 按钮） */
  async manualRun(failId: string): Promise<{ ok: boolean; reason?: string }> {
    const rows = this.deps.db.select().from(extractFailure).where(eq(extractFailure.id, failId)).limit(1).all() as Array<{ id: string; taskId: string }>;
    const row = rows[0];
    if (!row) return { ok: false, reason: '失败记录不存在' };
    const snapDir = resolve(this.deps.dataDir, 'failures', row.taskId);
    if (!existsSync(resolve(snapDir, 'page.html'))) return { ok: false, reason: '无失败快照（page.html 缺失）' };
    this.tried.add(failId);
    const v = await this.run(failId, row.taskId, snapDir);
    return v ? { ok: true } : { ok: false, reason: '修复未通过验证（详见 verdict）' };
  }

  private async run(failId: string, taskId: string, snapDir: string): Promise<boolean> {
    this.running = true;
    const log = (line: string) => this.deps.log?.(`[repair ${failId}] ${line}`);
    try {
      const v = await Promise.race([
        repairOne(this.deps.dataDir, snapDir, log),
        new Promise<null>((r) => setTimeout(() => r(null), REPAIR_TIMEOUT_MS)),
      ]);
      if (!v) {
        log('修复超时（20min），放弃本轮');
        this.deps.db.update(extractFailure).set({ status: 'repair_timeout', replayedAt: Date.now() }).where(eq(extractFailure.id, failId)).run();
        return false;
      }
      this.lastVerdict = { ...v, failId };
      // 状态流转 + 自动应用（PASS_REVIEWED 且源码环境）
      let applied = false;
      if (v.verdict === 'PASS_REVIEWED') {
        const ap = applyPatch(this.deps.dataDir, taskId);
        applied = ap.ok;
        log(ap.ok ? `patch 已自动写回 POST_INFO（备份 ${ap.backup}）` : `patch 待人工合入：${ap.reason}`);
      }
      const status = v.verdict === 'PASS_REVIEWED' ? (applied ? 'applied' : 'patched') : v.verdict === 'REVIEW_FAILED' ? 'review_failed' : v.verdict === 'FAIL' ? 'repair_failed' : 'open';
      this.deps.db
        .update(extractFailure)
        .set({ status, replayedAt: Date.now(), replayOf: taskId, snapshotRef: `failures/${taskId}` })
        .where(eq(extractFailure.id, failId))
        .run();
      log(`结论: ${v.verdict}${applied ? '（已自动应用）' : ''}`);
      return v.verdict === 'PASS_REVIEWED';
    } catch (e) {
      log(`修复异常: ${String((e as Error).message).slice(0, 150)}`);
      try {
        this.deps.db.update(extractFailure).set({ status: 'repair_failed', replayedAt: Date.now() }).where(eq(extractFailure.id, failId)).run();
      } catch { /* */ }
      return false;
    } finally {
      this.running = false;
    }
  }
}

/** patch 列表（GUI） */
export function listPatches(dataDir: string): Array<{ taskId: string; verdict: string; url: string; newReplay: unknown; reviews: unknown; applied?: { at: number } }> {
  const dir = resolve(dataDir, 'patches');
  if (!existsSync(dir)) return [];
  const out: ReturnType<typeof listPatches> = [];
  for (const d of readdirSync(dir)) {
    try {
      const v = JSON.parse(readFileSync(resolve(dir, d, 'verdict.json'), 'utf-8')) as { verdict: string; url: string; newReplay: unknown; reviews: unknown };
      let applied: { at: number } | undefined;
      const apPath = resolve(dir, d, 'applied.json');
      if (existsSync(apPath)) applied = JSON.parse(readFileSync(apPath, 'utf-8')) as { at: number };
      out.push({ taskId: d, verdict: v.verdict, url: v.url, newReplay: v.newReplay, reviews: v.reviews, applied });
    } catch { /* 半截目录忽略 */ }
  }
  return out;
}
