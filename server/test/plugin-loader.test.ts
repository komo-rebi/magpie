import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginRegistry } from '../src/extractors/plugin-loader.js';
import type { DeterministicExtractor } from '../src/extractors/types.js';

/**
 * 插件加载器单测（POC tmwvvmf7a）：不连 CDP，用「纯 JS 假插件」覆盖全部分支。
 * 真实双通道对比（内置 vs 插件）见 scripts/verify-plugin-poc.mjs（119 节点）。
 * 注：PLUGIN_LOADER_ENABLED 是模块加载时求值的常量 → 必须在设 env 后动态 import 被测模块。
 */

// 假插件：extract 直接返回固定数据（不触 CDP），工厂形态
const FAKE_PLUGIN = `export function create(deps) {
  return {
    platform: 'x', action: 'post', kind: 'http',
    async extract(ctx) {
      if (globalThis.__pocBoom) throw new Error('boom');
      return { ok: true, source: 'plugin-test', data: { __from: 'plugin' } };
    },
  };
}
`;

let sha256Hex: (s: string) => string;
let pluginFileName: (p: string, a: string) => string;
let pluginsDir: (d: string) => string;
let loadPluginExtractor: (...args: unknown[]) => Promise<DeterministicExtractor | null>;
let clearPluginCache: () => void;
let xPost: DeterministicExtractor;

let GOOD_HASH = '';
let dataDir: string;

function writeFixture(pluginSrc: string | null, reg: Partial<PluginRegistry> | null): void {
  mkdirSync(pluginsDir(dataDir), { recursive: true });
  if (pluginSrc !== null) writeFileSync(join(pluginsDir(dataDir), 'x_post.mjs'), pluginSrc);
  if (reg !== null) {
    writeFileSync(join(pluginsDir(dataDir), 'registry.json'), JSON.stringify({ version: 1, scripts: { 'x/post': { file: 'x_post.mjs', contentHash: GOOD_HASH, enabled: true }, ...reg.scripts } }, null, 2));
  } else {
    try { rmSync(join(pluginsDir(dataDir), 'registry.json')); } catch { /* 首轮无文件 */ }
  }
}

describe('plugin-loader（POC）', () => {
  let prevEnv: string | undefined;
  beforeAll(async () => {
    prevEnv = process.env.MAGPIE_PLUGIN_LOADER;
    process.env.MAGPIE_PLUGIN_LOADER = '1';
    const pl = await import('../src/extractors/plugin-loader.js');
    sha256Hex = pl.sha256Hex;
    pluginFileName = pl.pluginFileName;
    pluginsDir = pl.pluginsDir;
    loadPluginExtractor = pl.loadPluginExtractor as typeof loadPluginExtractor;
    clearPluginCache = pl.clearPluginCache;
    ({ xPost } = await import('../src/extractors/x.js'));
    GOOD_HASH = sha256Hex(FAKE_PLUGIN);
    dataDir = mkdtempSync(join(tmpdir(), 'poc-plugins-'));
  });
  afterAll(() => {
    if (prevEnv === undefined) delete process.env.MAGPIE_PLUGIN_LOADER;
    else process.env.MAGPIE_PLUGIN_LOADER = prevEnv;
    rmSync(dataDir, { recursive: true, force: true });
    clearPluginCache();
  });

  it('工具函数：文件名约定与目录定位', () => {
    expect(pluginFileName('x', 'post')).toBe('x_post.mjs');
    expect(pluginsDir(dataDir)).toContain('scripts');
  });

  it('无 registry / 无插件文件 → null（静默回落内置）', async () => {
    writeFixture(null, null);
    expect(await loadPluginExtractor(dataDir, 'x', 'post')).toBeNull();
  });

  it('registry enabled=false → null（下线即回内置）', async () => {
    writeFixture(FAKE_PLUGIN, { scripts: { 'x/post': { file: 'x_post.mjs', contentHash: GOOD_HASH, enabled: false } } });
    clearPluginCache();
    expect(await loadPluginExtractor(dataDir, 'x', 'post')).toBeNull();
  });

  it('hash 不符（投递不完整/被篡改）→ 拒绝加载返回 null，日志可追溯', async () => {
    writeFixture(FAKE_PLUGIN + '\n// tampered', {}); // registry hash 仍是 GOOD_HASH
    const logs: unknown[] = [];
    const r = await loadPluginExtractor(dataDir, 'x', 'post', (e) => logs.push(e));
    expect(r).toBeNull();
    expect(JSON.stringify(logs)).toContain('hash 不符');
  });

  it('platform/action 白名单外 → 直接 null（不读文件）', async () => {
    writeFixture(FAKE_PLUGIN, {});
    expect(await loadPluginExtractor(dataDir, 'weixin', 'post' as never)).toBeNull();
  });

  it('registry 路径越界（../ 逃逸）→ 拒绝', async () => {
    mkdirSync(pluginsDir(dataDir), { recursive: true });
    writeFileSync(join(pluginsDir(dataDir), 'registry.json'), JSON.stringify({ version: 1, scripts: { 'x/post': { file: '../evil.mjs', contentHash: GOOD_HASH } } }));
    const logs: unknown[] = [];
    expect(await loadPluginExtractor(dataDir, 'x', 'post', (e) => logs.push(e))).toBeNull();
    expect(JSON.stringify(logs)).toContain('越界');
  });

  it('正常加载：工厂形态 + deps 注入 + 缓存命中（extract 可执行）', async () => {
    writeFixture(FAKE_PLUGIN, {});
    clearPluginCache();
    const a = await loadPluginExtractor(dataDir, 'x', 'post');
    expect(a).not.toBeNull();
    expect(a!.platform).toBe('x');
    expect(a!.action).toBe('post');
    const r = await a!.extract({ taskId: 'poc_t1', targetUrl: '', workDir: '', dataDir, scriptVersion: 'poc' });
    expect(r.ok).toBe(true);
    expect((r.data as Record<string, unknown>).__from).toBe('plugin');
    // 缓存命中：再次加载返回同一实例
    const b = await loadPluginExtractor(dataDir, 'x', 'post');
    expect(b).toBe(a);
  });

  it('插件执行抛异常 → 回落内置实现', async () => {
    writeFixture(FAKE_PLUGIN, {});
    clearPluginCache();
    const { resolveExtractor } = await import('../src/extractors/index.js');
    (globalThis as Record<string, unknown>).__pocBoom = true;
    try {
      const ex = await resolveExtractor(dataDir, 'x', 'post');
      expect(ex).not.toBeNull();
      const logs: unknown[] = [];
      // 内置 xPost 需要真实 CDP（本机无）→ 抛 ExtractFailure(ENV_CHROME_UNREACHABLE)：
      // 回落内置=透传内置行为（含抛错），由 runExtractor 统一落失败队列，这里只验「回落发生了」
      await expect(
        ex!.extract({ taskId: 'poc_t2', targetUrl: '', workDir: '', dataDir, scriptVersion: 'poc', logger: (e) => logs.push(e) }),
      ).rejects.toThrow('CDP');
      expect(JSON.stringify(logs)).toContain('回落内置');
    } finally {
      delete (globalThis as Record<string, unknown>).__pocBoom;
    }
  }, 20_000);

  it('resolveExtractor：插件命中时不再走内置；无插件时返回内置 xPost', async () => {
    writeFixture(FAKE_PLUGIN, {});
    clearPluginCache();
    const { resolveExtractor } = await import('../src/extractors/index.js');
    const ex = await resolveExtractor(dataDir, 'x', 'post');
    const r = await ex!.extract({ taskId: 'poc_t3', targetUrl: '', workDir: '', dataDir, scriptVersion: 'poc' });
    expect((r.data as Record<string, unknown>).__from).toBe('plugin');

    // 无激活插件（enabled=false）→ 返回内置 xPost 实例
    // （MAGPIE_PLUGIN_LOADER=0 的进程级开关是模块加载时常量，单测进程内无法重置，由 119 验证脚本独立进程覆盖）
    writeFixture(FAKE_PLUGIN, { scripts: { 'x/post': { file: 'x_post.mjs', contentHash: GOOD_HASH, enabled: false } } });
    clearPluginCache();
    const builtin = await resolveExtractor(dataDir, 'x', 'post');
    expect(builtin).toBe(xPost); // 同一内置实例
    clearPluginCache();
  });
});
