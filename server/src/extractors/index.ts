import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateEngineData } from '@magpie-collector/contract';
import type { Action, Platform } from '@magpie-collector/contract';
import type { Db } from '../db/index.js';
import { extractFailure } from '../db/schema.js';
import type { DeterministicExtractor, ExtractContext, ExtractLogger, ExtractResult } from './types.js';
import { ExtractFailure } from './types.js';
import { getScriptVersion } from '../script-version.js';
import { loadPluginExtractor, runPluginSafe } from './plugin-loader.js';
import { dataRoot, saveFailureSnapshot } from './http.js';
import { redditAccount, redditPost } from './reddit.js';
import { redditGroup } from './reddit-group.js';
import { facebookGroup } from './facebook-group.js';
import { youtubeAccount, youtubePost } from './youtube.js';
import { tiktokAccount, tiktokPost } from './tiktok.js';
import { threadsAccount, threadsPost, instagramAccount, instagramPost } from './threads-instagram.js';
import { facebookAccount, facebookPost } from './facebook.js';
import { xAccount, xPost } from './x.js';

/** manifest 版本（可读版本号；任务级 scriptVersion = `<此版本>+<hash12>`，见 script-version.ts） */
export const EXTRACTOR_MANIFEST_VERSION = '2026.11.25.1';

/** 注册表：平台×动作 → 确定性提取器（脚本优先层）。无条目 = 该组合尚未脚本化 */
const REGISTRY: Partial<Record<`${Platform}/${Action}`, DeterministicExtractor>> = {
  'facebook/account': facebookAccount,
  // facebook/post：L1 提取（空数据由 schema 校验拦截，不会假成功；失败自动落失败队列）
  'facebook/post': facebookPost,
  'facebook/group': facebookGroup,
  'reddit/group': redditGroup,
  'x/account': xAccount,
  'x/post': xPost,
  'reddit/account': redditAccount,
  'reddit/post': redditPost,
  'youtube/account': youtubeAccount,
  'youtube/post': youtubePost,
  'tiktok/account': tiktokAccount,
  'tiktok/post': tiktokPost,
  'threads/account': threadsAccount,
  'threads/post': threadsPost,
  'instagram/account': instagramAccount,
  'instagram/post': instagramPost,
};

export function findExtractor(platform: Platform, action: Action): DeterministicExtractor | null {
  return REGISTRY[`${platform}/${action}` as `${Platform}/${Action}`] ?? null;
}

/**
 * 提取器解析（插件化 POC，docs/design/plugin-extractors.md）：
 * 插件层（data/scripts/，MAGPIE_PLUGIN_LOADER=1 激活）优先，内置 REGISTRY 兜底。
 * 插件执行失败（异常/超时/无结果）自动回落内置，对任务调度层完全透明。
 */
export async function resolveExtractor(
  dataDir: string,
  platform: Platform,
  action: Action,
  logger?: ExtractLogger,
  taskId?: string,
): Promise<DeterministicExtractor | null> {
  const plugin = await loadPluginExtractor(dataDir, platform, action, logger, taskId);
  if (!plugin) return findExtractor(platform, action);
  const builtin = findExtractor(platform, action);
  if (!builtin) return plugin; // 无内置实现的组合，插件是唯一实现
  // 包装：插件结果为 null（超时/异常）时回落内置重跑
  return {
    platform,
    action,
    kind: plugin.kind,
    async extract(ctx) {
      const r = await runPluginSafe(plugin, ctx);
      if (r) return r;
      ctx.logger?.({ step: 'plugin', msg: `插件无结果，回落内置实现 ${platform}/${action}` });
      return builtin.extract(ctx);
    },
  };
}

/**
 * 注册条目 → 实现文件映射（采集脚本台账基线，2026-11-25 M3）。
 * 与本模块同目录：dev（tsx 跑 src）命中 .ts 源码；生产 dist 部署无 .ts 时回退 .js 编译产物
 * （hash 语义 = 节点实际在跑的代码内容）。
 */
const REGISTRY_FILES: Partial<Record<`${Platform}/${Action}`, string>> = {
  'facebook/account': 'facebook.ts',
  'facebook/post': 'facebook.ts',
  'facebook/group': 'facebook-group.ts',
  'reddit/group': 'reddit-group.ts',
  'x/account': 'x.ts',
  'x/post': 'x.ts',
  'reddit/account': 'reddit.ts',
  'reddit/post': 'reddit.ts',
  'youtube/account': 'youtube.ts',
  'youtube/post': 'youtube.ts',
  'tiktok/account': 'tiktok.ts',
  'tiktok/post': 'tiktok.ts',
  'threads/account': 'threads-instagram.ts',
  'threads/post': 'threads-instagram.ts',
  'instagram/account': 'threads-instagram.ts',
  'instagram/post': 'threads-instagram.ts',
};

export interface CollectorScriptReport {
  /** platform_action_文件名（去扩展名），全局唯一 */
  scriptKey: string;
  platform: Platform;
  action: Action;
  /** 相对 server/src 的入口路径，如 extractors/facebook.ts */
  entryPath: string;
  kind: string;
  /** sha256(节点实际加载的实现文件内容) */
  contentHash: string;
  /** manifest 版本（EXTRACTOR_MANIFEST_VERSION） */
  version: string;
  /** 源码原文（2026-11-25 M3补，hub 版本表落库用）；>200KB 截断，truncated=true */
  content?: string;
  truncated?: boolean;
}

/** 源码上报上限：200KB（超出截断，hash 仍为完整原文 hash） */
const CONTENT_LIMIT = 200 * 1024;

/** 采集脚本清单（hub 台账上报数据源）：对全部注册条目计算实现文件内容 hash */
export async function listCollectorScripts(): Promise<CollectorScriptReport[]> {
  const out: CollectorScriptReport[] = [];
  for (const [key, file] of Object.entries(REGISTRY_FILES)) {
    const [platform, action] = key.split('/') as [Platform, Action];
    const ex = REGISTRY[key as `${Platform}/${Action}`];
    if (!ex || !file) continue;
    // 优先同目录 .ts 源文件（dev/tsx 模式）；dist 部署无 .ts → 回退 .js 编译产物
    let entryUrl = new URL(`./${file}`, import.meta.url);
    try {
      await access(entryUrl);
    } catch {
      entryUrl = new URL(`./${file.replace(/\.ts$/, '.js')}`, import.meta.url);
    }
    let contentHash = '';
    let content: string | undefined;
    let truncated = false;
    try {
      const raw = await readFile(entryUrl, 'utf8');
      contentHash = createHash('sha256').update(raw).digest('hex');
      if (raw.length > CONTENT_LIMIT) {
        content = raw.slice(0, CONTENT_LIMIT);
        truncated = true;
      } else {
        content = raw;
      }
    } catch {
      contentHash = 'unreadable'; // 文件缺失不该挡清单上报，hash 置哨兵值
      content = undefined;
    }
    const stem = file.replace(/\.ts$/, '');
    out.push({
      scriptKey: `${platform}_${action}_${stem}`,
      platform,
      action,
      entryPath: `extractors/${file}`,
      kind: ex.kind,
      contentHash,
      version: EXTRACTOR_MANIFEST_VERSION,
      content,
      truncated,
    });
  }
  return out;
}

/** 采集脚本模块清单（UI/文档呈现用）：所有平台×动作的脚本化状态 */
export function listScrapers(): Array<{ platform: Platform; action: Action; scripted: boolean; supported: boolean; kind: string | null }> {
  const out: Array<{ platform: Platform; action: Action; scripted: boolean; supported: boolean; kind: string | null }> = [];
  const platforms: Platform[] = ['facebook', 'x', 'instagram', 'threads', 'youtube', 'tiktok', 'reddit'];
  const actions: Action[] = ['post', 'group', 'account'];
  // 群组仅这三个平台有此概念（用户拍板 2026-11-05）；其余平台 group = 平台不支持
  const GROUP_SUPPORTED: ReadonlySet<Platform> = new Set(['facebook', 'reddit']); // X Communities 不做（用户拍板 2026-11-05）
  for (const platform of platforms)
    for (const action of actions) {
      const supported = action !== 'group' || GROUP_SUPPORTED.has(platform);
      const ex = supported ? REGISTRY[`${platform}/${action}` as `${Platform}/${Action}`] : null;
      out.push({ platform, action, scripted: !!ex, supported, kind: ex ? ex.kind : null });
    }
  return out;
}

export interface ExtractOutcome {
  mode: 'extractor' | 'none';
  result?: ExtractResult;
  failureId?: string;
}

/**
 * 确定性提取入口：有注册脚本 → 执行；失败 → 现场快照入失败队列（LLM 离线修复的数据源）。
 * 无注册脚本 → mode=none（调用方决定：暂记失败或走 agent）。
 */
export async function runExtractor(
  db: Db,
  dataDir: string,
  engineCwd: string,
  platform: Platform,
  action: Action,
  base: { taskId: string; targetUrl: string; workDir: string; signal?: AbortSignal; logger?: ExtractLogger },
): Promise<ExtractOutcome> {
  const extractor = await resolveExtractor(dataDir, platform, action, base.logger, base.taskId);
  if (!extractor) return { mode: 'none' };

  const ctx: ExtractContext = {
    taskId: base.taskId,
    targetUrl: base.targetUrl,
    workDir: base.workDir,
    dataDir,
    signal: base.signal,
    logger: base.logger,
    scriptVersion: getScriptVersion(EXTRACTOR_MANIFEST_VERSION),
  };
  try {
    base.logger?.({ step: 'extract', msg: `开始提取 ${platform}/${action}` });
    const result = await extractor.extract(ctx);
    if (result.ok) {
      // ⚠️ 与 agent 路径同标准的 schema 校验：空数据/缺字段不得假成功
      const checked = validateEngineData({ ok: true, data: result.data }, action);
      if (!checked.ok) {
        const issues = checked.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}:${i.message}`).join('; ');
        throw new ExtractFailure('SCHEMA_INVALID', `提取数据不符 schema: ${issues}`);
      }
      base.logger?.({ step: 'extract', msg: `提取成功 ${platform}/${action}` });
      return { mode: 'extractor', result: { ...result, data: checked.data } };
    }
    throw new ExtractFailure(result.error?.code ?? 'SCRIPT_FAILED', result.error?.message ?? 'extractor returned not-ok');
  } catch (err) {
    const code = err instanceof ExtractFailure ? err.code : 'EXTRACT_ERROR';
    const message = String(err instanceof Error ? err.message : err).slice(0, 400);
    // 失败现场快照（LLM 修复工作流的数据源）：错误 + 页面 HTML（extractor 经 ExtractFailure.html 传出）
    const html = err instanceof ExtractFailure ? err.html : undefined;
    let snapshotRef = '';
    try {
      snapshotRef = await saveFailureSnapshot(dataDir, base.taskId, {
        url: base.targetUrl,
        error: `${code}: ${message}`,
        html: html ?? undefined,
        note: `extractor=${platform}/${action} version=${EXTRACTOR_MANIFEST_VERSION}`,
      });
    } catch {
      // 快照失败不影响主流程
    }
    db.insert(extractFailure)
      .values({
        id: `fail_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        taskId: base.taskId,
        platform,
        action,
        targetUrl: base.targetUrl,
        errorCode: code,
        errorMessage: message.slice(0, 400),
        snapshotRef: snapshotRef || null,
        scriptVersion: EXTRACTOR_MANIFEST_VERSION,
        status: 'open',
        createdAt: Date.now(),
      })
      .run();
    return {
      mode: 'extractor',
      result: { ok: false, error: { code, message } },
      failureId: snapshotRef ? base.taskId : undefined,
    };
  }
}

export { dataRoot };
export const extractorDirs = { dataDir: (cwd: string) => resolve(dataRoot(cwd)) };
export { join as pjoin };
export const ensureDir = mkdir;
export const writeText = writeFile;
