import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ACTIONS, PLATFORMS, type Action, type Platform } from '@magpie-collector/contract';
import { PLUGIN_LOADER_ENABLED, pluginsDir, pluginFileName, readRegistry, sha256Hex, type PluginRegistry } from './extractors/plugin-loader.js';

/**
 * 插件脚本投放端点（阶段2 tmwvwiuxm）：hub 经 Kafka `plugin.deploy` 命令调用（server/src/kafka.ts 映射）。
 *
 * 职责三件事：① 目录/文件名白名单校验 ② 原子写 .mjs（.tmp → rename）③ 原子更新 registry.json。
 * 安全红线：sha256 不一致拒绝落盘；白名单外 filename / 平台动作组合直接拒绝；失败不改变现有 registry
 *（registry 更新走 .tmp → rename，且只有在文件落盘成功后才执行）。
 * 开关语义：MAGPIE_PLUGIN_LOADER=0 时仍允许投放（写文件 + 登记 hash）但不激活（registry entry enabled=false），
 * 生产加载路径零变化（loader 本身不认 enabled=true 以外的激活态，且开关关时 loader 整体短路）。
 */

export interface PluginDeployPayload {
  scriptKey: string;
  platform: string;
  action: string;
  filename: string;
  contentBase64: string;
  sha256: string;
  activate?: boolean;
}

/** 校验并解码 payload；返回 {content, file} 或错误消息 */
function validatePayload(p: Partial<PluginDeployPayload>): { ok: true; content: string; file: string; platform: Platform; action: Action } | { ok: false; error: string } {
  if (!p.scriptKey || !p.platform || !p.action || !p.filename || !p.contentBase64 || !p.sha256) {
    return { ok: false, error: '缺必填字段：scriptKey/platform/action/filename/contentBase64/sha256' };
  }
  // 白名单①：platform/action 必须 ∈ contract 枚举
  if (!(PLATFORMS as readonly string[]).includes(p.platform) || !(ACTIONS as readonly string[]).includes(p.action)) {
    return { ok: false, error: `平台/动作不在白名单: ${p.platform}/${p.action}` };
  }
  // 白名单②：filename 必须严格等于约定名 <platform>_<action>.mjs（防路径逃逸/越权覆盖）
  const expected = pluginFileName(p.platform as Platform, p.action as Action);
  if (p.filename !== expected) {
    return { ok: false, error: `filename 不在白名单：期望 ${expected}，收到 ${p.filename}` };
  }
  // 红线：sha256 校验——内容解码后 hash 必须与 payload 一致（hub 台账 hash 再由 hub 侧二次核对）
  let content: string;
  try {
    content = Buffer.from(p.contentBase64, 'base64').toString('utf-8');
  } catch {
    return { ok: false, error: 'contentBase64 不是合法 base64' };
  }
  const actual = sha256Hex(content);
  if (actual !== p.sha256.toLowerCase()) {
    return { ok: false, error: `sha256 不一致：期望 ${p.sha256}，实际 ${actual}（拒绝落盘）` };
  }
  return { ok: true, content, file: expected, platform: p.platform as Platform, action: p.action as Action };
}

/** 原子更新 registry.json：读现有 → merge entry → 写 .tmp → rename；失败抛错（现有 registry 不受影响） */
async function updateRegistry(dataDir: string, key: string, entry: { file: string; contentHash: string; enabled: boolean; note?: string }): Promise<void> {
  const dir = pluginsDir(dataDir);
  const regPath = resolve(dir, 'registry.json');
  const existing: PluginRegistry = (await readRegistry(dataDir)) ?? { version: 1, scripts: {} };
  existing.scripts[key] = {
    ...existing.scripts[key],
    file: entry.file,
    contentHash: entry.contentHash,
    enabled: entry.enabled,
    ...(entry.note ? { note: entry.note } : {}),
  };
  const tmpPath = regPath + '.tmp-deploy';
  await writeFile(tmpPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');
  await rename(tmpPath, regPath); // 同目录 rename = 原子替换
}

/** 注册插件投放路由（由 admin.ts 调用；也可直接经 app.inject 被 Kafka 命令层触达） */
export function registerPluginDeployRoutes(app: FastifyInstance, deps: { dataDir: string }): void {
  /** 投放：写 .mjs + 更新 registry，回执 {written, registryUpdated, hashVerified, activated} */
  app.post('/plugin/deploy', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<PluginDeployPayload>;
    const v = validatePayload(body);
    if (!v.ok) {
      return reply.status(400).send({ ok: false, error: { code: 'REJECTED', message: v.error } });
    }
    const dir = pluginsDir(deps.dataDir);
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    const filePath = resolve(dir, v.file);
    // 目录限定双保险：resolve 后必须仍在 scripts 目录内
    if (!filePath.startsWith(dir + sep)) {
      return reply.status(400).send({ ok: false, error: { code: 'PATH_ESCAPE', message: '目标路径越界' } });
    }
    try {
      // ① 原子写文件：.tmp → rename（失败不留半文件，现有文件不受影响）
      const tmpFile = filePath + '.tmp-deploy';
      await writeFile(tmpFile, v.content, 'utf-8');
      await rename(tmpFile, filePath);
    } catch (err) {
      return reply.status(500).send({ ok: false, error: { code: 'WRITE_FAILED', message: `写文件失败: ${String(err instanceof Error ? err.message : err).slice(0, 200)}` } });
    }
    // ② 原子更新 registry（只有文件落盘成功才走到这）
    const key = `${v.platform}/${v.action}`;
    const activate = body.activate === true;
    const activated = activate && PLUGIN_LOADER_ENABLED; // 开关关：投放但永不激活
    try {
      await updateRegistry(deps.dataDir, key, {
        file: v.file,
        contentHash: body.sha256!.toLowerCase(),
        enabled: activated,
        note: activate ? `hub 投放 tmwvwiuxm ${new Date().toISOString().slice(0, 16)}` : undefined,
      });
    } catch (err) {
      // 文件已写、registry 更新失败：如实回报（文件在但不激活，loader 认 hash 一致才加载，无风险）
      return reply.status(500).send({ ok: false, error: { code: 'REGISTRY_FAILED', message: `文件已写入但 registry 更新失败: ${String(err instanceof Error ? err.message : err).slice(0, 200)}` } });
    }
    return {
      ok: true,
      data: {
        written: true,
        registryUpdated: true,
        hashVerified: true,
        activated,
        loaderEnabled: PLUGIN_LOADER_ENABLED,
        scriptKey: body.scriptKey,
        file: v.file,
        sha256: body.sha256!.toLowerCase(),
      },
    };
  });

  /** 节点插件状态（前端「当前激活版本」对比数据源）：registry + 每文件实际 hash 重算 */
  app.get('/plugin/state', async () => {
    const dir = pluginsDir(deps.dataDir);
    const reg = await readRegistry(deps.dataDir);
    const scripts: Record<string, { file: string; contentHash: string | null; fileHash: string | null; hashMatch: boolean; enabled: boolean }> = {};
    for (const [key, entry] of Object.entries(reg?.scripts ?? {})) {
      let fileHash: string | null = null;
      try {
        fileHash = sha256Hex(await readFile(resolve(dir, entry.file), 'utf-8'));
      } catch { /* 文件缺失：fileHash=null */ }
      scripts[key] = {
        file: entry.file,
        contentHash: entry.contentHash,
        fileHash,
        hashMatch: fileHash !== null && fileHash === entry.contentHash,
        enabled: entry.enabled !== false,
      };
    }
    return { ok: true, loaderEnabled: PLUGIN_LOADER_ENABLED, scripts };
  });
}
