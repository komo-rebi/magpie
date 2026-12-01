import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACTIONS, PLATFORMS, type Action, type Platform } from '@magpie-collector/contract';
import { renderAndEval } from './cdp.js';
import { normalizeCount } from './normalize.js';
import { ExtractFailure, type DeterministicExtractor, type ExtractLogger, type ExtractResult } from './types.js';

/**
 * 采集脚本插件加载器（方案 docs/design/plugin-extractors.md，单号 tmwvvmf7a POC）。
 *
 * 定位：extractors/index.ts 静态 REGISTRY 的「脚本优先层」前置层——
 *   resolveExtractor() = 插件(若激活且校验通过) → 内置 findExtractor() 兜底。
 * 安全边界：目录限定 + sha256 与指针一致才加载 + platform/action 白名单 + 执行超时 + 失败回落内置。
 * 开关：MAGPIE_PLUGIN_LOADER=1 才激活（默认关，生产零影响）。
 */

/** 插件层总开关：env 显式 =1 才激活 */
export const PLUGIN_LOADER_ENABLED = process.env.MAGPIE_PLUGIN_LOADER === '1';
/** 单次插件 extract 超时（防死循环挂死调度；默认 60s 与任务超时量级对齐） */
const PLUGIN_EXTRACT_TIMEOUT_MS = Number(process.env.MAGPIE_PLUGIN_TIMEOUT_MS ?? 60_000) || 60_000;

/** 本地指针表（data/scripts/registry.json）：POC 单源；二期由 hub DB active 版本同步，加载器只认本地 */
export interface PluginRegistryEntry {
  /** 相对 scripts 目录的文件名，如 x_post.mjs */
  file: string;
  /** sha256(文件原文) hex64 —— 与 hub collector_script_versions.content_hash 同算法同值 */
  contentHash: string;
  enabled?: boolean;
  /** 灰度（预留，POC 未启用）：仅 taskId 以该前缀开头的任务走插件 */
  affinityTaskPrefix?: string;
  note?: string;
}
export interface PluginRegistry {
  version: number;
  scripts: Record<string, PluginRegistryEntry>; // key = `${platform}/${action}`
}

/** 插件文件名 → 平台/动作组合约定：scripts/<platform>_<action>.mjs */
export const pluginFileName = (platform: Platform, action: Action): string => `${platform}_${action}.mjs`;

export const sha256Hex = (src: string): string => createHash('sha256').update(src, 'utf-8').digest('hex');

/** 插件目录：data/scripts/（dataDir = collector data 根） */
export const pluginsDir = (dataDir: string): string => resolve(dataDir, 'scripts');

/** 注入给插件工厂的运行时依赖（平台能力面收敛于此；二期沙箱化时即 IPC 化这份 deps） */
export interface PluginDeps {
  renderAndEval: typeof renderAndEval;
  normalizeCount: typeof normalizeCount;
  ExtractFailure: typeof ExtractFailure;
}
const pluginDeps: PluginDeps = { renderAndEval, normalizeCount, ExtractFailure };

/** 已加载模块缓存：键 `${platform}/${action}`，值含加载时 hash —— hash 变化自动失效重载（热替换） */
const moduleCache = new Map<string, { hash: string; extractor: DeterministicExtractor }>();

export function clearPluginCache(): void {
  moduleCache.clear();
}

/** 读本地指针表；文件不存在/坏 JSON → null（= 该平台无插件，静默回落内置） */
export async function readRegistry(dataDir: string): Promise<PluginRegistry | null> {
  try {
    const raw = await readFile(resolve(pluginsDir(dataDir), 'registry.json'), 'utf-8');
    const reg = JSON.parse(raw) as PluginRegistry;
    return reg && typeof reg === 'object' && reg.scripts ? reg : null;
  } catch {
    return null;
  }
}

/**
 * 解析插件提取器（不执行 extract，只加载+校验）。任何一步不满足返回 null = 回落内置。
 * 全部拒绝路径打 plugin 结构化日志（task.log.jsonl 可追溯为什么没走插件）。
 */
export async function loadPluginExtractor(
  dataDir: string,
  platform: Platform,
  action: Action,
  logger?: ExtractLogger,
  taskId?: string,
): Promise<DeterministicExtractor | null> {
  if (!PLUGIN_LOADER_ENABLED) return null;
  // 白名单：platform/action 必须 ∈ contract 枚举
  if (!(PLATFORMS as readonly string[]).includes(platform) || !(ACTIONS as readonly string[]).includes(action)) {
    return null;
  }
  const key = `${platform}/${action}` as `${Platform}/${Action}`;
  const dir = pluginsDir(dataDir);
  const reg = await readRegistry(dataDir);
  const entry = reg?.scripts[key];
  if (!entry || entry.enabled === false) return null;

  const file = resolve(dir, entry.file || pluginFileName(platform, action));
  // 目录限定：resolve 后必须仍在 scripts 目录内（防 registry 被写 ../ 逃逸）
  if (!file.startsWith(dir + sep)) {
    logger?.({ step: 'plugin', msg: `插件路径越界，拒绝加载: ${entry.file}` });
    return null;
  }

  let src: string;
  try {
    src = await readFile(file, 'utf-8');
  } catch {
    return null; // 无插件文件 = 静默回落（常态路径，不打点）
  }
  const hash = sha256Hex(src);
  // hash 校验（最低安全门槛）：内容必须与指针登记一致，防投递不完整/被篡改/传错文件
  if (entry.contentHash !== hash) {
    logger?.({
      step: 'plugin',
      msg: `插件 hash 不符，拒绝加载（预期 ${entry.contentHash.slice(0, 12)}，实际 ${hash.slice(0, 12)}）: ${entry.file}`,
    });
    return null;
  }

  // 灰度前缀（预留字段，POC 已实现语义）：指定时仅命中前缀的任务用插件
  if (entry.affinityTaskPrefix && (!taskId || !taskId.startsWith(entry.affinityTaskPrefix))) return null;

  // 缓存命中（同 hash 复用；ESM 同 URL import 天然幂等）
  const hit = moduleCache.get(key);
  if (hit && hit.hash === hash) return hit.extractor;

  // 动态加载 + 形状校验
  try {
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const factory = mod.create;
    const extractor = (
      typeof factory === 'function' ? (factory as (d: PluginDeps) => unknown)(pluginDeps) : (mod.default ?? mod.extractor)
    ) as DeterministicExtractor | undefined;
    if (
      !extractor ||
      typeof extractor.extract !== 'function' ||
      extractor.platform !== platform ||
      extractor.action !== action
    ) {
      throw new Error(
        `插件形状不符（需 {platform:'${platform}', action:'${action}', kind, extract}，工厂 create(deps) 或 default）`,
      );
    }
    moduleCache.set(key, { hash, extractor });
    logger?.({ step: 'plugin', msg: `插件已加载 ${key} hash=${hash.slice(0, 12)} file=${entry.file}` });
    return extractor;
  } catch (err) {
    moduleCache.delete(key);
    logger?.({
      step: 'plugin',
      msg: `插件加载失败，回落内置: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
    });
    return null;
  }
}

/** 插件 extract 执行包装：超时 + 异常吞掉返回 null（= 回落内置，任务不因插件故障失败） */
export async function runPluginSafe(extractor: DeterministicExtractor, ctx: Parameters<DeterministicExtractor['extract']>[0]): Promise<ExtractResult | null> {
  try {
    return await Promise.race([
      extractor.extract(ctx),
      new Promise<null>((resolvePromise) =>
        setTimeout(() => resolvePromise(null), PLUGIN_EXTRACT_TIMEOUT_MS),
      ),
    ]);
  } catch (err) {
    ctx.logger?.({
      step: 'plugin',
      msg: `插件执行异常，回落内置: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
    });
    return null;
  }
}
