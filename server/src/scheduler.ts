import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import type { CollectorEngine } from '@magpie-collector/engine-pi';
import { ENV_ERROR_PREFIX } from '@magpie-collector/engine-pi';
import type { Action, EngineResult, Platform } from '@magpie-collector/contract';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import { extractFailure, rawArtifact, task } from './db/schema.js';
import { genArtifactId } from './ids.js';
import { getSettings } from './settings.js';
import { applyHbKeys, uploadMediaToHb, type HbMediaKeys } from './hb-upload.js';
import { uploadMediaToMinio, type MinioConfig } from './minio-upload.js';
import { registerAbort, unregisterAbort } from './cancelRegistry.js';
import { casUpdateStatus, rowToEnvelope } from './taskStore.js';
import { runExtractor } from './extractors/index.js';
import { ExtractFailure } from './extractors/types.js';
import { platformHostOf, probeReport, probePlatform } from './extractors/probe.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SchedulerOptions {
  db: Db;
  config: Config;
  engine: CollectorEngine;
  /** 任务执行超时（M1 统一 300s；M3 按形态分级） */
  taskTimeoutMs?: number;
  /** 空队列轮询间隔 */
  idlePollMs?: number;
  log?: (msg: string) => void;
}

/**
 * 内存队列调度器（V1 并发 = 1）：
 *   轮询 pending → 引擎探活（环境故障留队列）→ CAS 派单 → run → 终态回写 + raw 登记
 *   采集失败 retryCount+1，≤maxRetry 回 pending 重试，超限 failed。
 */
export class Scheduler {
  private readonly db: Db;
  private readonly config: Config;
  private readonly engine: CollectorEngine;
  private readonly taskTimeoutMs: number;
  private readonly idlePollMs: number;
  private readonly log: (msg: string) => void;
  private stopped = false;
  private running = false;

  constructor(opts: SchedulerOptions) {
    this.db = opts.db;
    this.config = opts.config;
    this.engine = opts.engine;
    this.taskTimeoutMs = opts.taskTimeoutMs ?? 300_000;
    this.idlePollMs = opts.idlePollMs ?? 1_000;
    this.log = opts.log ?? ((msg) => console.log(`[scheduler] ${msg}`));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
  }

  private async loop(): Promise<void> {
    this.log(`started (engine=${this.engine.name}, timeout=${this.taskTimeoutMs / 1000}s)`);
    while (!this.stopped) {
      let progressed = false;
      try {
        progressed = await this.tick();
      } catch (err) {
        this.log(`tick error: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`);
      }
      if (!progressed && !this.stopped) await sleep(this.idlePollMs);
    }
    this.log('stopped');
  }

  /** 单轮调度；有任务执行返回 true */
  private async tick(): Promise<boolean> {
    // 1. 最早 pending
    const row = this.db
      .select()
      .from(task)
      .where(eq(task.status, 'pending'))
      .orderBy(asc(task.createdAt))
      .limit(1)
      .get();
    if (!row) return false;

    // 2. 确定性脚本优先（秒级）：有注册脚本则不依赖 Chrome/CDP，直接提取
    const extractor = (await import('./extractors/index.js')).findExtractor(row.platform as Platform, row.action as Action);
    if (extractor) {
      // 2a. CAS 派单
      const envelope0 = rowToEnvelope(row);
      if (!casUpdateStatus(this.db, row.id, 'pending', 'running', { startedAt: Date.now() })) return false;
      this.log(`dispatch ${row.id} [${row.platform}/${row.action}]（脚本通道）${row.targetUrl}`);
      const workDir0 = resolve(this.config.dataDir, 'raw', row.id);
      const controller0 = new AbortController();
      registerAbort(row.id, controller0);
      const timer0 = setTimeout(() => controller0.abort(new Error('task timeout')), this.taskTimeoutMs);
      let out: EngineResult;
      try {
        const outcome = await runExtractor(this.db, this.config.dataDir, resolve(this.config.dataDir, '..'), row.platform as Platform, row.action as Action, {
          taskId: row.id,
          targetUrl: row.targetUrl,
          workDir: workDir0,
          signal: controller0.signal,
        });
        const r = outcome.result;
        if (r?.ok) {
          out = { ok: true, data: r.data, rawDir: `data/raw/${row.id}` };
          // hb 口径：collectedAt = 快照时刻（毫秒，必填）。各平台脚本 schema 不统一（pi 脚本大多没组装），
          // 在归一层兜底注入——提取器自带的原值优先（2026-11-06 抽检发现 yt/x account 缺失）
          {
            const d0 = r.data as Record<string, unknown> | undefined;
            if (d0 && typeof d0 !== 'string' && typeof d0.collectedAt !== 'number') d0.collectedAt = Date.now();
          }
          // 媒体回流（hb 口径，2026-11-06）：配置了 hbBaseUrl 时同步 下载→上传 hb→media 回填 key（先传后推）；
          // 未配置（本地开发）保持媒体后台落盘异步化，results 推 CDN 原链接
          const st0 = getSettings(this.config.dataDir);
          if (st0.hbBaseUrl) {
            // 方案 A：hb 通用上传接口（results.media = hb 对象 key）
            try {
              const hb = await this.downloadAndUploadMedia(row.id, workDir0, r.data);
              if (hb) out.data = applyHbKeys(r.data as Record<string, unknown>, hb) as typeof r.data;
            } catch (err) {
              this.log(`hb media flow failed ${row.id}: ${String(err instanceof Error ? err.message : err).slice(0, 150)}`);
            }
          } else if (st0.minioEndpoint && st0.minioAccessKey) {
            // 方案 B（2026-11-06 拍板）：MinIO 直传，media/avatarUrl = 公共可访问 URL
            try {
              await this.uploadAndRewriteMinio(row.id, workDir0, r.data, st0);
            } catch (err) {
              this.log(`minio media flow failed ${row.id}: ${String(err instanceof Error ? err.message : err).slice(0, 150)}`);
            }
          } else {
            void this.downloadMediaAsync(row.id, workDir0, r.data).catch(() => {});
          }
        } else {
          const code = r?.error?.code ?? 'EXTRACT_ERROR';
          // 网络类失败（代理/超时）→ 留队列重试不计失败；脚本/目标类失败 → failed 进修复队列
          const envLike = code === 'NETWORK_UNREACHABLE' || code.startsWith('HTTP_') || code === 'ABORT';
          out = {
            ok: false,
            error: { code: envLike ? `ENV_${code}` : code, message: r?.error?.message ?? code, platformChanged: false },
          };
        }
      } catch (err) {
        out = { ok: false, error: { code: 'EXTRACT_CRASHED', message: String(err instanceof Error ? err.message : err).slice(0, 500), platformChanged: false } };
      } finally {
        clearTimeout(timer0);
        unregisterAbort(row.id);
      }
      await this.applyResult(row.id, row.retryCount, workDir0, out);
      return true;
    }

    // 2b. 无脚本 → 默认直接 failed（全流程脚本驱动；AI 只用于脚本开发辅助与失败修复）。
    // settings.agentFallback=true 时才降级 pi agent 实时采集（过渡期兜底开关）
    if (!getSettings(this.config.dataDir).agentFallback) {
      const envelopeNS = rowToEnvelope(row);
      if (!casUpdateStatus(this.db, row.id, 'pending', 'failed', { startedAt: Date.now(), completedAt: Date.now() })) return false;
      const msg = `[${row.platform}/${row.action}] 尚无采集脚本（scrapers 未注册）。脚本开发可在 AI 修复队列发起，或 settings.agentFallback=true 临时启用 agent 实时采集`;
      this.log(msg);
      this.db
        .update(task)
        .set({ errorCode: 'NOT_SCRIPTED', errorMessage: msg })
        .where(eq(task.id, row.id))
        .run();
      return true;
    }

    // 2c. agent 引擎路径（探活 CDP）
    const health = await this.engine.health();
    if (!health.ok) {
      this.log(`环境故障待恢复: ${health.detail}`);
      await sleep(15_000);
      return false;
    }

    // 3. CAS 派单 pending → running
    const envelope = rowToEnvelope(row);
    if (!casUpdateStatus(this.db, row.id, 'pending', 'running', { startedAt: Date.now() })) {
      return false; // 并发修改（如取消），下轮重查
    }
    // 连通性预检：不达标 → 直接 failed 返回完整网络报告（用户要求：快速失败 + 网络详情可见）
    const probe = await probePlatform(platformHostOf(row.platform));
    if (!probe.ok) {
      const detail = probeReport(probe);
      this.log(`网络异常 ${row.id}: ${detail.replaceAll('\n', ' | ')}`);
      this.db
        .update(task)
        .set({ status: 'failed', errorCode: 'ENV_NETWORK_UNREACHABLE', errorMessage: detail, completedAt: Date.now() })
        .where(eq(task.id, row.id))
        .run();
      return true;
    }
    this.log(`网络预检 ✓ ${probe.host} TTFB=${probe.ttfbMs}ms exit=${probe.exitIp}`);
    this.log(`dispatch ${row.id} [${row.platform}/${row.action}] ${row.targetUrl}`);

    // 4. 执行（带超时）
    const workDir = resolve(this.config.dataDir, 'raw', row.id);
    const controller = new AbortController();
    registerAbort(row.id, controller);
    const timer = setTimeout(() => controller.abort(new Error('task timeout')), this.taskTimeoutMs);
    let result: EngineResult;
    try {
      result = await this.engine.run(envelope, {
        workDir,
        signal: controller.signal,
        timeoutMs: this.taskTimeoutMs,
      });
    } catch (err) {
      result = {
        ok: false,
        error: { code: 'ENGINE_CRASHED', message: String(err instanceof Error ? err.message : err).slice(0, 500) },
      };
    } finally {
      clearTimeout(timer);
      unregisterAbort(row.id);
    }

    // 5. 终态回写
    await this.applyResult(row.id, row.retryCount, workDir, result);
    return true;
  }

  /**
   * hb 媒体回流链路：下载媒体落盘 → 上传 hb → 返回 key 集（先传后推，hb 清单 v2 Q4 承诺）。
   * 下载失败/无媒体返回 null（任务仍 success，media 走 CDN 溯源），符合「个别文件失败不判任务失败」。
   */
  /**
   * MinIO 直传回流（方案 B）：下载媒体 → 上传 MinIO → data 的 media/avatarUrl/coverUrl 直接改写为公共 URL。
   * sourceMedia（CDN 原链接）移入 extra.sourceMedia 溯源——与 hb-upload 的 applyHbKeys 同一套口径。
   */
  private async uploadAndRewriteMinio(
    taskId: string,
    workDir: string,
    data: unknown,
    st: { minioEndpoint: string; minioBucket: string; minioAccessKey: string; minioSecretKey: string; minioPublicBase: string },
  ): Promise<void> {
    const d = data as Record<string, unknown>;
    const { CdpBrowser, downloadMedia } = await import('@magpie-collector/engine-pi');
    const browser = new CdpBrowser(process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222');
    await browser.connect();
    let local;
    try {
      local = await downloadMedia(d, workDir, resolve(this.config.dataDir), browser, (m) => this.log(m));
    } finally {
      await browser.disconnect();
    }
    if (!local) return;
    const root0 = resolve(this.config.dataDir, '..');
    const cfg: MinioConfig = {
      endpoint: st.minioEndpoint,
      bucket: st.minioBucket,
      accessKey: st.minioAccessKey,
      secretKey: st.minioSecretKey,
      publicBase: st.minioPublicBase || undefined,
    };
    const abs = {
      images: local.images.map((p: string) => resolve(root0, p)),
      videos: local.videos.map((p: string) => resolve(root0, p)),
      avatar: local.avatar ? resolve(root0, local.avatar) : undefined,
      cover: local.cover ? resolve(root0, local.cover) : undefined,
    };
    const { urls, failed } = await uploadMediaToMinio(cfg, taskId, abs, (m) => this.log(m));
    const extra = { ...((d.extra ?? {}) as Record<string, unknown>) };
    const sourceMedia: Record<string, unknown> = {};
    const media0 = (d.media ?? {}) as Record<string, unknown>;
    if (urls.images.length) sourceMedia.images = media0.images ?? [];
    if (urls.videos.length) sourceMedia.videos = media0.videos ?? [];
    if (urls.avatar && d.avatarUrl) sourceMedia.avatarUrl = d.avatarUrl;
    if (urls.cover && d.coverUrl) sourceMedia.coverUrl = d.coverUrl;
    d.media = { images: urls.images, videos: urls.videos, links: media0.links ?? null };
    if (urls.avatar) d.avatarUrl = urls.avatar;
    if (urls.cover) d.coverUrl = urls.cover;
    extra.sourceMedia = sourceMedia;
    if (failed.length) extra.uploadFailed = failed;
    d.extra = extra;
    this.log(`media: minio 回填 ${urls.images.length} 图 ${urls.videos.length} 视频${urls.avatar ? ' +avatar' : ''}${failed.length ? `（失败 ${failed.length}）` : ''}`);
  }

  private async downloadAndUploadMedia(taskId: string, workDir: string, data: unknown): Promise<HbMediaKeys | null> {
    const { CdpBrowser, downloadMedia } = await import('@magpie-collector/engine-pi');
    const dataRoot = resolve(this.config.dataDir);
    const browser = new CdpBrowser(process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222');
    await browser.connect();
    let local;
    try {
      local = await downloadMedia(data, workDir, dataRoot, browser, (m) => this.log(m));
    } finally {
      await browser.disconnect();
    }
    const hasAny = local.images.length || local.videos.length || local.avatar || local.cover;
    if (!hasAny) return null;
    // local 里是相对 collector 根的路径（toRel），上传前转绝对（server 进程 cwd 是 server/，直接 readFile 会 ENOENT）
    const root0 = resolve(this.config.dataDir, '..');
    const abs = { images: local.images.map((p) => resolve(root0, p)), videos: local.videos.map((p) => resolve(root0, p)), avatar: local.avatar ? resolve(root0, local.avatar) : undefined, cover: local.cover ? resolve(root0, local.cover) : undefined };
    const hb = await uploadMediaToHb({ baseUrl: getSettings(this.config.dataDir).hbBaseUrl }, taskId, abs, (m) => this.log(m));
    if (!hb) return null;
    // 落盘文件回写 result.json（localMedia，artifacts 兜底可查）
    try {
      const resultFile = join(workDir, 'result.json');
      const content = JSON.parse(await readFile(resultFile, 'utf-8'));
      content.data.extra = { ...((content.data.extra ?? {}) as Record<string, unknown>), localMedia: local };
      await writeFile(resultFile, JSON.stringify(content, null, 1));
    } catch { /* result.json 回写失败不影响推送 */ }
    return hb;
  }

  /** 媒体后台下载：完成后回写 result.json 的 localMedia 并重新登记 artifacts */
  private async downloadMediaAsync(taskId: string, workDir: string, data: unknown): Promise<void> {
    try {
      const { CdpBrowser, downloadMedia } = await import('@magpie-collector/engine-pi');
      const dataRoot = resolve(this.config.dataDir);
      const browser = new CdpBrowser(process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222');
      await browser.connect();
      try {
        const local = await downloadMedia(data, workDir, dataRoot, browser, (m) => this.log(m));
        if (local.images.length || local.videos.length || local.failed.length || local.avatar || local.cover) {
          const resultFile = join(workDir, 'result.json');
          const content = JSON.parse(await readFile(resultFile, 'utf-8'));
          content.data.extra = { ...((content.data.extra ?? {}) as Record<string, unknown>), localMedia: local };
          await writeFile(resultFile, JSON.stringify(content, null, 1));
          await this.registerArtifacts(taskId, workDir);
          this.log(`media async: ${taskId} 已补登`);
        }
      } finally {
        await browser.disconnect();
      }
    } catch (err) {
      this.log(`media async failed ${taskId}: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`);
    }
  }

  private async applyResult(
    taskId: string,
    retryCount: number,
    workDir: string,
    result: EngineResult,
  ): Promise<void> {
    if (result.ok) {
      // 结果 JSON 兜底落盘（agent 已写一份，这里保证存在与规范）
      if (result.data != null) {
        await writeFile(
          join(workDir, 'result.json'),
          JSON.stringify({ ok: true, task: taskId, data: result.data }, null, 2),
        );
      }
      const ok = casUpdateStatus(this.db, taskId, 'running', 'success', {
        completedAt: Date.now(),
        resultRef: `data/raw/${taskId}/result.json`,
      });
      if (ok) {
        await this.registerArtifacts(taskId, workDir);
        this.log(`success ${taskId}（raw 已登记）`);
        // Kafka 对接：终态主动推送（REST/Kafka 下发的任务都推；未启用时内部静默跳过）
        const row = this.db.select().from(task).where(eq(task.id, taskId)).get();
        if (row) {
          void import('./kafka.js').then((k) =>
            k.publishTaskResult({
              taskId,
              platform: row.platform,
              action: row.action,
              targetUrl: row.targetUrl,
              status: 'success',
              completedAt: Date.now(),
              result: result.data,
            }),
          );
        }
      }
      return;
    }

    const err = result.error ?? { code: 'UNKNOWN', message: 'no error detail' };

    // 统一失败捕获：只收「提取逻辑/目标」类失败进 AI 修复队列；ENV_* 是环境故障（探活/网络），
    // 重试即可恢复，逐条入队只会污染 LLM 修复数据源（历史 47k 条中 99.4% 是 ENV_CHROME_UNREACHABLE）
    if (!err.code.startsWith('ENV_') && err.code !== 'ENGINE_CRASHED' && err.code !== 'EXTRACT_CRASHED') {
      try {
        const rowFail = this.db.select().from(task).where(eq(task.id, taskId)).get();
        if (rowFail) {
          this.db
            .insert(extractFailure)
            .values({
              id: `fail_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              taskId,
              platform: rowFail.platform,
              action: rowFail.action,
              targetUrl: rowFail.targetUrl,
              errorCode: err.code,
              errorMessage: err.message.slice(0, 400),
              snapshotRef: null,
              scriptVersion: 'agent-path',
              status: 'open',
              createdAt: Date.now(),
            })
            .run();
        }
      } catch {
        // 失败记录失败不影响主流程
      }
    }

    // 环境故障（CDP 断开等）：回 pending 留队列，不消耗重试
    if (err.code.startsWith(ENV_ERROR_PREFIX)) {
      this.log(`env failure ${taskId}: ${err.code}，回队列`);
      casUpdateStatus(this.db, taskId, 'running', 'pending');
      return;
    }

    // 采集失败：≤maxRetry 回 pending 重试，否则 failed
    if (retryCount < this.config.maxRetry) {
      const ok = casUpdateStatus(this.db, taskId, 'running', 'pending');
      if (ok) {
        this.db
          .update(task)
          .set({
            retryCount: retryCount + 1,
            errorCode: err.code,
            errorMessage: err.message.slice(0, 500),
          })
          .where(and(eq(task.id, taskId), eq(task.status, 'pending')))
          .run();
        this.log(`retry ${taskId} (${retryCount + 1}/${this.config.maxRetry}): ${err.code}`);
        await sleep(5_000); // 简易间隔，M3 换指数退避
      }
      return;
    }

    casUpdateStatus(this.db, taskId, 'running', 'failed', { completedAt: Date.now() });
    this.db
      .update(task)
      .set({ errorCode: err.code, errorMessage: err.message.slice(0, 500) })
      .where(eq(task.id, taskId))
      .run();
    this.log(`failed ${taskId}: ${err.code}（重试耗尽）`);
    // Kafka 对接：失败终态同样推送
    {
      const row = this.db.select().from(task).where(eq(task.id, taskId)).get();
      if (row) {
        void import('./kafka.js').then((k) =>
          k.publishTaskResult({
            taskId,
            platform: row.platform,
            action: row.action,
            targetUrl: row.targetUrl,
            status: 'failed',
            errorCode: err.code,
            errorMessage: err.message.slice(0, 500),
            completedAt: Date.now(),
          }),
        );
      }
    }
  }

  /** raw 留档登记（重试场景先清旧记录）；workDir/media/ 下的为下载的媒体源文件 */
  private async registerArtifacts(taskId: string, workDir: string): Promise<void> {
    this.db.delete(rawArtifact).where(eq(rawArtifact.taskId, taskId)).run();
    let files: string[];
    try {
      files = await readdir(workDir);
    } catch {
      return;
    }
    for (const f of files) {
      const abs = join(workDir, f);
      let st;
      try {
        st = await stat(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        // media/ 子目录：引擎下载的多媒体源文件
        if (f !== 'media') continue;
        let mediaFiles: string[];
        try {
          mediaFiles = await readdir(abs);
        } catch {
          continue;
        }
        for (const mf of mediaFiles) {
          await this.insertArtifact(taskId, join(abs, mf), `data/raw/${taskId}/media/${mf}`, 'media');
        }
        continue;
      }
      const kind = f === 'result.json' ? 'result' : f.endsWith('.png') || f.endsWith('.jpg') ? 'screenshot' : null;
      if (kind) await this.insertArtifact(taskId, abs, `data/raw/${taskId}/${f}`, kind);
    }
  }

  private async insertArtifact(
    taskId: string,
    absPath: string,
    relPath: string,
    kind: 'result' | 'screenshot' | 'media',
  ): Promise<void> {
    const size = await stat(absPath)
      .then((s) => s.size)
      .catch(() => null);
    this.db
      .insert(rawArtifact)
      .values({
        id: genArtifactId(),
        taskId,
        kind,
        path: relPath,
        sizeBytes: size,
        createdAt: Date.now(),
      })
      .run();
  }
}
