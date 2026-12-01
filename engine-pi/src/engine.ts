import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  createAgentSession,
  SessionManager,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import {
  EngineResultSchema,
  validateEngineData,
  type EngineResult,
  type Task,
} from '@magpie-collector/contract';
import { probeCdp, CdpBrowser } from './browser.js';
import { createBrowserTools } from './tools.js';
import { createResourceLoader, loadSkill } from './skills.js';
import { buildTaskPrompt } from './prompt.js';
import { downloadMedia } from './media.js';
import { isVideoPost, downloadVideoWithYtDlp } from './ytdlp.js';
import type { CollectorEngine, EngineContext } from './types.js';

export interface PiEngineOptions {
  /** CDP 端点，默认 http://127.0.0.1:9222 */
  cdpEndpoint?: string;
  /** 采集 skill 根目录（skills/<platform>/<action>/SKILL.md） */
  skillsRoot: string;
  /** engine-pi 包根（作为 agent 会话 cwd） */
  engineCwd: string;
  /** 运行日志 */
  log?: (msg: string) => void;
}

/** 环境类错误码前缀：scheduler 据此区分「环境故障（留队列）」与「采集失败（进终态/重试）」 */
export const ENV_ERROR_PREFIX = 'ENV_';
const RESULT_FILE = 'result.json';

export class PiCollectorEngine implements CollectorEngine {
  readonly name = 'pi';
  readonly supportedActions = ['account', 'group', 'post'] as const;

  private readonly cdpEndpoint: string;

  constructor(private readonly opts: PiEngineOptions) {
    this.cdpEndpoint = opts.cdpEndpoint ?? process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    const probe = await probeCdp(this.cdpEndpoint);
    return probe.ok
      ? { ok: true, detail: probe.browser }
      : { ok: false, detail: `CDP 不可达: ${this.cdpEndpoint}（先运行 scripts/start-chrome.ps1）` };
  }

  async run(task: Task, ctx: EngineContext): Promise<EngineResult> {
    const log = this.opts.log ?? (() => {});
    const browser = new CdpBrowser(this.cdpEndpoint);
    let session: AgentSession | null = null;
    const abortHandler = () => void session?.abort();
    ctx.signal.addEventListener('abort', abortHandler, { once: true });

    try {
      // 1. 环境检查：CDP 不可达 = 环境故障（scheduler 会留队列，不算采集失败）
      const probe = await probeCdp(this.cdpEndpoint);
      if (!probe.ok) {
        return this.fail('ENV_CHROME_UNREACHABLE', `CDP 不可达: ${this.cdpEndpoint}`);
      }

      // 2. 接管浏览器
      await browser.connect();

      // 3. 组装 agent 会话（每任务独立 inMemory 会话；只注入本动作 skill + browser_* 工具）
      const skill = loadSkill(this.opts.skillsRoot, task.platform, task.action);
      const loader = createResourceLoader({ engineCwd: this.opts.engineCwd, skill });
      await loader.reload();

      session = (
        await createAgentSession({
          sessionManager: SessionManager.inMemory(),
          cwd: this.opts.engineCwd,
          resourceLoader: loader,
          // 黑名单排除 bash/edit（白名单 tools 会连 customTools 一起过滤）
          excludeTools: ['bash', 'edit'],
          // 浏览器操作面：进程内 playwright CDP 实现
          customTools: createBrowserTools(browser, ctx.workDir, log),
        })
      ).session;

      // 事件日志（过程可观测；M3 起可接入告警统计）
      const unsubscribe = session.subscribe((event) => {
        if (event.type === 'tool_execution_start') {
          log(`tool: ${event.toolName}`);
        } else if (event.type === 'agent_end') {
          log('agent run ended');
        }
      });

      // 4. 执行采集
      const resultFile = join(ctx.workDir, RESULT_FILE);
      const prompt = buildTaskPrompt(task, ctx.workDir, resultFile);
      await session.prompt(prompt);
      unsubscribe();

      // 5. 读取产出并校验
      return await this.collectResult(task, ctx, browser, resultFile, log);
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err).slice(0, 500);
      log(`engine error: ${message}`);
      return this.fail('ENGINE_ERROR', message);
    } finally {
      ctx.signal.removeEventListener('abort', abortHandler);
      try {
        session?.dispose();
      } catch {
        // ignore
      }
      await browser.disconnect();
    }
  }

  /** result.json → EngineResult：error 包装 = 失败；数据 = schema 校验 */
  private async collectResult(
    task: Task,
    ctx: EngineContext,
    browser: CdpBrowser,
    resultFile: string,
    log: (msg: string) => void,
  ): Promise<EngineResult> {
    let rawText: string;
    try {
      rawText = await readFile(resultFile, 'utf-8');
    } catch {
      return this.fail(
        'NO_RESULT_FILE',
        'agent 未产出 result.json（超时/异常/未遵循指令）',
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return this.fail('RESULT_NOT_JSON', 'result.json 不是合法 JSON');
    }

    // 失败包装：{"error": {code, message, platformChanged?}}
    const errorProbe = (parsed as { error?: unknown }).error;
    if (errorProbe && typeof errorProbe === 'object') {
      const r = EngineResultSchema.parse({ ok: false, error: errorProbe });
      log(`task failed by agent: ${(errorProbe as { code?: string }).code}`);
      return r;
    }

    // 数据：空串归一后按 action schema 校验
    const checked = validateEngineData({ ok: true, data: normalizeEmptyStrings(parsed) }, task.action);
    if (!checked.ok) {
      const issues = checked.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      log(`schema invalid: ${issues}`);
      return this.fail('SCHEMA_INVALID', `数据不符合 schema: ${issues}`);
    }

    // 媒体本地化（写入 extra.localMedia；失败不影响任务成功）
    await this.localizeMedia(task, checked.data, ctx.workDir, browser, log);

    return {
      ok: true,
      data: checked.data,
      /** 相对 data/ 的路径（契约 docs/02 §5） */
      rawDir: `data/raw/${task.taskId}`,
    };
  }

  private dataRoot(): string {
    return resolve(this.opts.engineCwd, '..', 'data');
  }

  /** 采集成功后媒体本地化（尽力而为），结果回写 data.extra.localMedia */
  private async localizeMedia(
    task: Task,
    data: unknown,
    workDir: string,
    browser: CdpBrowser,
    log: (msg: string) => void,
  ): Promise<void> {
    try {
      const local = await downloadMedia(data, workDir, this.dataRoot(), browser, log);
      if (local.images.length || local.videos.length || local.failed.length || local.avatar || local.cover) {
        const d = data as { extra?: Record<string, unknown> };
        d.extra = { ...(d.extra ?? {}), localMedia: local };
        log(`media localized: ${local.images.length} img / ${local.videos.length} video / ${local.failed.length} failed`);
      }
    } catch (err) {
      log(`media download skipped: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`);
    }

    // 视频帖：yt-dlp 下载源文件（跨平台组件；FB/YouTube/X/TikTok/Ins 通用）
    // 仅 post 动作触发：account/group 的 extra 里若被 agent 误标 needsVideoDownload 也跳过
    if (!isVideoPost(data) || task.action !== 'post') return;
    const context = browser.getPrimaryContext();
    if (!context) {
      log('yt-dlp skipped: no browser context');
      return;
    }
    try {
      const r = await downloadVideoWithYtDlp(task, context, workDir, this.dataRoot(), log);
      const d = data as { extra?: Record<string, unknown> };
      d.extra = {
        ...(d.extra ?? {}),
        videoFile: r.ok ? r.file : null,
        videoDownload: r.ok ? 'ok' : `failed: ${r.detail ?? ''}`,
      };
    } catch (err) {
      log(`yt-dlp crashed: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`);
      const d = data as { extra?: Record<string, unknown> };
      d.extra = { ...(d.extra ?? {}), videoFile: null, videoDownload: `crashed: ${String(err).slice(0, 120)}` };
    }
  }

  private fail(code: string, message: string): EngineResult {
    return {
      ok: false,
      error: { code, message, platformChanged: false },
    };
  }
}

/** 空字符串 → null（契约语义：null=未采集到；agent 有时产出 "" 会污染回填） */
function normalizeEmptyStrings(v: unknown): unknown {
  if (v === '') return null;
  if (Array.isArray(v)) return v.map(normalizeEmptyStrings);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, normalizeEmptyStrings(val)]),
    );
  }
  return v;
}
