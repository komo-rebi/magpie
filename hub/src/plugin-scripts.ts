import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PlatformSchema, ActionSchema } from '@magpie-collector/contract';
import { q, exec } from './db.js';
import { kafkaBridge } from './kafka.js';

/**
 * 插件脚本控制台接口（阶段2 tmwvwiuxm）：把「换脚本」从人工 SFTP 变成控制台按钮流程。
 *
 *   POST /api/scripts/plugin/upload          上传 .mjs（base64 JSON）→ sha256 → collector_script_versions 台账
 *   GET  /api/scripts/:key/plugin            插件元信息 + 源码文本 + 投放历史（复用 M3 版本表/字段，不建第二套存储）
 *   POST /api/scripts/:key/plugin/deploy     生成投放任务：hub 经 Kafka plugin.deploy 命令投放节点（带 base64 内容）
 *   GET  /api/scripts/plugin/deploys/:id     投放任务进度/回执查询
 *   GET  /api/scripts/plugin/node-state/:id  节点当前 registry 状态（激活版本对比数据源）
 *
 * 版本标记约定：插件版本的 collector_script_versions.entry_path = 'scripts/<platform>_<action>.mjs'（内置脚本为
 * 'extractors/*.ts'），以此区分两类版本；content/content_hash 与 M3 节点上报同表同算法。
 * 安全红线：投放前 hub 二次核验 sha256(台账content)==台账hash；截断版本拒绝投放；节点侧仍有独立 hash 校验，
 * 两侧一致才允许落盘+激活。
 */

const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf-8').digest('hex');

/** 插件版本 entry_path 前缀（与节点 pluginFileName 落点约定一致） */
const pluginEntryPath = (platform: string, action: string): string => `scripts/${platform}_${action}.mjs`;
const pluginFileName = (platform: string, action: string): string => `${platform}_${action}.mjs`;

/** 投放台账（幂等建表；部署单 taskId = 自增 id） */
async function ensurePluginDeploysTable(): Promise<void> {
  await exec(`CREATE TABLE IF NOT EXISTS plugin_deploys (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    script_key VARCHAR(128) NOT NULL COMMENT 'platform/action',
    content_hash CHAR(64) NOT NULL COMMENT '投放的插件 sha256（与版本台账一致）',
    version VARCHAR(64) NULL COMMENT '上传时生成的版本号 upload-...',
    node_id VARCHAR(64) NOT NULL,
    activate TINYINT NOT NULL DEFAULT 1 COMMENT '期望激活；节点侧仍受 MAGPIE_PLUGIN_LOADER 开关约束',
    status VARCHAR(16) NOT NULL DEFAULT 'dispatched' COMMENT 'dispatched|done|failed',
    receipt TEXT NULL COMMENT '节点回执 JSON（done 时）',
    error VARCHAR(512) NULL,
    actor VARCHAR(64) NULL COMMENT '发起人（控制台登录名，预留）',
    created_at BIGINT NOT NULL,
    finished_at BIGINT NULL,
    KEY idx_pd_key (script_key, created_at),
    KEY idx_pd_node (node_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='插件投放任务台账（控制台发起，节点回执落档）'`);
}

const UploadSchema = z.object({
  scriptKey: z.string().regex(/^[a-z]+_[a-z]+$/, 'scriptKey 形如 platform_action'),
  platform: PlatformSchema,
  action: ActionSchema,
  /** .mjs 源码 base64（utf-8 原文编码）；同时接受 content 纯文本（兼容手贴） */
  contentBase64: z.string().optional(),
  content: z.string().optional(),
  note: z.string().max(512).nullish(),
});

/** 上传版本号：upload-YYYYMMDD-HHmmss */
function genUploadVersion(now = Date.now()): string {
  const d = new Date(now);
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const hms = `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  return `upload-${ymd}-${hms}`;
}

export function registerPluginScriptRoutes(app: FastifyInstance): void {
  /** 上传插件脚本：sha256 落版本台账（幂等：同 key+hash 重复上传只更新 note），台账表建「期望态」行 */
  app.post('/api/scripts/plugin/upload', async (req, reply) => {
    const parsed = UploadSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: 'INVALID_BODY', detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const b = parsed.data;
    const content = b.contentBase64 ? Buffer.from(b.contentBase64, 'base64').toString('utf-8') : b.content ?? '';
    if (!content.trim()) return reply.status(400).send({ error: 'EMPTY_CONTENT', detail: 'contentBase64/content 均为空' });
    if (Buffer.byteLength(content, 'utf-8') > 200 * 1024) return reply.status(400).send({ error: 'TOO_LARGE', detail: '插件源码 >200KB，拒绝（截断会破坏 hash 一致性）' });
    const hash = sha256Hex(content);
    const now = Date.now();
    const version = genUploadVersion(now);
    const scriptKey = `${b.platform}_${b.action}`;

    // 版本台账：uk(script_key, content_hash) 幂等——重传同内容只刷新 note/content
    await exec(
      `INSERT INTO collector_script_versions (script_key, content_hash, version, entry_path, node_id, note, first_seen_at, content, content_truncated)
       VALUES (?,?,?,?,NULL,?,?,?,0)
       ON DUPLICATE KEY UPDATE note=COALESCE(NULLIF(VALUES(note),''), note), content=VALUES(content), content_truncated=0`,
      [scriptKey, hash, version, pluginEntryPath(b.platform, b.action), b.note ?? `控制台上传 ${version}`, now, content],
    );
    // 台账「期望态」行（保证脚本列表有入口；节点 collector.scripts 同步上报后回归「实际在跑」语义）
    await exec(
      `INSERT INTO collector_scripts (script_key, display_name, platform, action, entry_path, content_hash, version, kind, status, last_node, last_seen_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?, 'plugin', 'enabled', NULL, NULL, ?, ?)
       ON DUPLICATE KEY UPDATE content_hash=VALUES(content_hash), version=VALUES(version), kind='plugin', entry_path=VALUES(entry_path), updated_at=VALUES(updated_at)`,
      [scriptKey, `${b.platform}·${b.action}（插件）`, b.platform, b.action, pluginEntryPath(b.platform, b.action), hash, version, now, now],
    );
    return { ok: true, scriptKey, hash, bytes: Buffer.byteLength(content, 'utf-8'), version };
  });

  /** 插件详情：元信息 + 版本历史（含源码文本）+ 投放历史。源码与 M3 content 接口同源（collector_script_versions.content） */
  app.get('/api/scripts/:key/plugin', async (req, reply) => {
    const { key } = req.params as { key: string };
    const cur = await q<Record<string, unknown>>(`SELECT * FROM collector_scripts WHERE script_key=?`, [key]);
    if (cur.length === 0) return reply.status(404).send({ error: 'NOT_FOUND' });
    const versions = await q<Record<string, unknown>>(
      `SELECT id, content_hash, version, entry_path, note, first_seen_at, content, content_truncated
       FROM collector_script_versions WHERE script_key=? AND entry_path LIKE 'scripts/%'
       ORDER BY first_seen_at DESC, id DESC LIMIT 20`,
      [key],
    );
    const deploys = await q<Record<string, unknown>>(
      `SELECT id, script_key, content_hash, version, node_id, activate, status, error, created_at, finished_at
       FROM plugin_deploys WHERE script_key=? ORDER BY id DESC LIMIT 10`,
      [key],
    ).catch(() => [] as Record<string, unknown>[]);
    return {
      ok: true,
      current: cur[0],
      versions: versions.map((v) => ({ ...v, bytes: v.content ? Buffer.byteLength(String(v.content), 'utf-8') : 0 })),
      deploys,
    };
  });

  /** 投放：取最新插件版本 → hub 二次核验 hash → Kafka plugin.deploy（15s 等回执）→ 台账落档 */
  app.post('/api/scripts/:key/plugin/deploy', async (req, reply) => {
    const { key } = req.params as { key: string };
    const body = (req.body ?? {}) as { nodeId?: string; activate?: boolean };
    if (!body.nodeId) return reply.status(400).send({ error: 'NODE_REQUIRED' });
    await ensurePluginDeploysTable();

    const node = await q<{ node_id: string; status: string }>(`SELECT node_id, status FROM nodes WHERE node_id=?`, [body.nodeId]);
    if (node.length === 0) return reply.status(400).send({ error: 'NODE_NOT_FOUND', detail: body.nodeId });

    const rows = await q<Record<string, unknown>>(
      `SELECT id, content_hash, version, content, content_truncated FROM collector_script_versions
       WHERE script_key=? AND entry_path LIKE 'scripts/%' ORDER BY first_seen_at DESC, id DESC LIMIT 1`,
      [key],
    );
    if (rows.length === 0) return reply.status(400).send({ error: 'NO_PLUGIN_VERSION', detail: '该脚本没有控制台上传的插件版本，先上传 .mjs' });
    const v = rows[0]!;
    const content = (v.content as string | null) ?? null;
    if (!content || Number(v.content_truncated ?? 0) === 1) {
      return reply.status(400).send({ error: 'CONTENT_MISSING', detail: '版本源码缺失或被截断，拒绝投放（hash 无法核验）' });
    }
    // hub 侧红线二次核验：台账 content 与台账 hash 必须一致，才允许把内容+hash 下发给节点
    const actual = sha256Hex(content);
    const expectHash = String(v.content_hash).toLowerCase();
    if (actual !== expectHash) {
      return reply.status(500).send({ error: 'HASH_MISMATCH', detail: `台账 content 与 hash 不一致：expect ${expectHash} actual ${actual}` });
    }
    const [platform, action] = key.split('_');
    const activate = body.activate !== false; // 缺省激活
    const now = Date.now();
    const ins = await exec(
      `INSERT INTO plugin_deploys (script_key, content_hash, version, node_id, activate, status, created_at) VALUES (?,?,?,?,?, 'dispatched', ?)`,
      [key, expectHash, v.version, body.nodeId, activate ? 1 : 0, now],
    );
    const taskId = ins.insertId;

    const bridge = kafkaBridge();
    if (!bridge || !bridge.status.connected) {
      await exec(`UPDATE plugin_deploys SET status='failed', error='Kafka 未连接', finished_at=? WHERE id=?`, [Date.now(), taskId]);
      return reply.status(503).send({ error: 'KAFKA_DOWN', detail: 'Kafka 未连接，任务已记 failed', taskId });
    }
    const r = await bridge.sendCommand(body.nodeId, 'plugin.deploy', {
      scriptKey: key,
      platform,
      action,
      filename: pluginFileName(platform!, action!),
      contentBase64: Buffer.from(content, 'utf-8').toString('base64'),
      sha256: expectHash,
      activate,
    }, 15_000);
    if (r.ok) {
      await exec(`UPDATE plugin_deploys SET status='done', receipt=?, finished_at=? WHERE id=?`, [JSON.stringify(r.data ?? {}), Date.now(), taskId]);
    } else {
      const errMsg = typeof r.error === 'object' && r.error !== null ? JSON.stringify(r.error) : String(r.error ?? '未知错误');
      await exec(`UPDATE plugin_deploys SET status='failed', error=?, finished_at=? WHERE id=?`, [errMsg.slice(0, 500), Date.now(), taskId]);
    }
    return {
      ok: r.ok,
      taskId,
      status: r.ok ? 'done' : 'failed',
      ...(r.ok ? { receipt: r.data } : { error: r.error }),
    };
  });

  /** 投放任务进度/回执查询 */
  app.get('/api/scripts/plugin/deploys/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!/^\d+$/.test(id)) return reply.status(400).send({ error: 'BAD_ID' });
    await ensurePluginDeploysTable().catch(() => {});
    const rows = await q<Record<string, unknown>>(`SELECT * FROM plugin_deploys WHERE id=?`, [Number(id)]);
    if (rows.length === 0) return reply.status(404).send({ error: 'NOT_FOUND' });
    return { ok: true, deploy: rows[0] };
  });

  /** 节点当前插件状态（registry + 文件 hash 复核）：前端「目标节点当前激活版本」对比数据源 */
  app.get('/api/scripts/plugin/node-state/:nodeId', async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const bridge = kafkaBridge();
    if (!bridge || !bridge.status.connected) return reply.status(503).send({ error: 'KAFKA_DOWN' });
    const r = await bridge.sendCommand(nodeId, 'plugin.state', {}, 8_000);
    if (!r.ok) return reply.status(502).send({ error: 'NODE_UNREACHABLE', detail: r.error });
    return { ok: true, nodeId, ...(r.data as Record<string, unknown>) };
  });
}
