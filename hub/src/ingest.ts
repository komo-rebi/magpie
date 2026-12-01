import { q, exec } from './db.js';
import type { HubKafka } from './kafka.js';

/**
 * results → 落库 + 分发的加工层（共识 §6：幂等去重 + 互动数滚动）
 *   task.terminal → tasks 状态机回填（node_id/status/error）
 *   action=account → profiles 滚动快照 → magpie.data.accounts
 *   action=post    → posts 幂等插入/互动数滚动 → magpie.data.posts
 *   action=group   → groups_info 滚动快照 → magpie.data.groups
 */

const HISTORY_CAP = 200; // metrics/stats/member 滚动历史上限条数
/** data.jobs 单条消息体积上限（kafka 默认 1MB message.max.bytes，留余量） */
export const JOB_TERMINAL_MSG_LIMIT = 900 * 1024;

interface ResultMsg {
  taskId?: string;
  platform?: string;
  action?: string;
  targetUrl?: string;
  status?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  completedAt?: number;
  result?: unknown;
  nodeId?: string;
  ts?: number;
}

/** data.jobs 任务终态消息（采集链路 hub 化设计 §3.2，hb 消费格式契约） */
export interface JobTerminalEvent {
  consumer: string;
  externalId: string | null;
  taskId: string;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  result: unknown;
  ts: number;
}

/**
 * 组装 data.jobs 终态消息（纯函数，供单测）：
 * 消息体超 JOB_TERMINAL_MSG_LIMIT 时丢 result 保 errorMessage（media 均为 MinIO URL 正常 <1MB，
 * 超限几乎只可能是异常大结果， hb 可走 GET /api/data/* 补拉）。
 */
export function buildJobTerminalEvent(args: {
  consumer: string;
  externalId: string | null;
  taskId: string;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  result: unknown;
  ts: number;
  limitBytes?: number;
}): { event: JobTerminalEvent; truncated: boolean } {
  const limit = args.limitBytes ?? JOB_TERMINAL_MSG_LIMIT;
  const event: JobTerminalEvent = {
    consumer: args.consumer,
    externalId: args.externalId,
    taskId: args.taskId,
    status: args.status,
    errorCode: args.errorCode,
    errorMessage: args.errorMessage,
    result: args.result,
    ts: args.ts,
  };
  let truncated = false;
  if (Buffer.byteLength(JSON.stringify(event), 'utf-8') > limit) {
    truncated = true;
    event.result = null;
    event.errorMessage = `${args.errorMessage ?? ''} [result truncated: payload exceeds ${limit} bytes]`.trim();
  }
  return { event, truncated };
}

/** POST 指标投影（只留变化的数值，分发与 history 共用） */
function postMetrics(data: Record<string, unknown>): Record<string, number> | null {
  const m = (data.metrics ?? null) as Record<string, unknown> | null;
  if (!m) return null;
  const out: Record<string, number> = {};
  for (const k of ['likeCount', 'commentCount', 'shareCount', 'repostCount', 'viewCount']) {
    const v = m[k];
    if (typeof v === 'number') out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

function trimHistory(history: unknown, entry: unknown, cap = HISTORY_CAP): unknown[] {
  const arr = Array.isArray(history) ? [...history] : [];
  arr.push(entry);
  while (arr.length > cap) arr.shift();
  return arr;
}

async function upsertPost(
  platform: string,
  data: Record<string, unknown>,
  taskId: string | undefined,
  targetId: number | null,
  groupRef: string | null,
): Promise<{ event: string; ref: string }> {
  const now = Date.now();
  const postId = String(data.platformPostId ?? data.url ?? '');
  const metrics = postMetrics(data);
  const media = (data.media ?? null) as unknown;

  const existing = await q<{ id: number; metrics: unknown; metrics_history: unknown; metrics_json: string | null }>(
    `SELECT id, metrics, metrics_history, metrics AS metrics_json FROM posts WHERE platform=? AND post_id=? LIMIT 1`,
    [platform, postId],
  );

  if (existing.length === 0) {
    await exec(
      `INSERT INTO posts (platform, post_id, group_ref, url, title, content_text, author_name, author_url,
        published_at, media, metrics, metrics_history, detail, target_id, first_seen_at, last_updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        platform,
        postId,
        groupRef,
        (data.url as string) ?? null,
        (data.title as string) ?? null,
        (data.text as string) ?? null,
        ((data.author as Record<string, unknown> | null)?.name as string) ?? null,
        ((data.author as Record<string, unknown> | null)?.url as string) ?? null,
        (data.publishedAt as number) ?? null,
        media ? JSON.stringify(media) : null,
        metrics ? JSON.stringify(metrics) : null,
        metrics ? JSON.stringify([{ ts: now, metrics }]) : null,
        JSON.stringify(data),
        targetId,
        now,
        now,
      ],
    );
    return { event: 'post.new', ref: postId };
  }

  // 已存在：互动数滚动（metrics 变了才追加 history；detail 每次刷新——media/文本修订也跟平台走）
  const prev = existing[0]!;
  const prevMetrics = prev.metrics_json ? (JSON.parse(prev.metrics_json) as Record<string, number>) : null;
  const changed = JSON.stringify(prevMetrics) !== JSON.stringify(metrics);
  let history = prev.metrics_history;
  if (changed && metrics) {
    history = trimHistory(history, { ts: now, metrics });
  }
  await exec(
    `UPDATE posts SET content_text=COALESCE(?, content_text), media=COALESCE(?, media),
      metrics=?, metrics_history=?, detail=?, last_updated_at=? WHERE id=?`,
    [
      (data.text as string) ?? null,
      media ? JSON.stringify(media) : null,
      metrics ? JSON.stringify(metrics) : null,
      history ? JSON.stringify(history) : null,
      JSON.stringify(data),
      now,
      prev.id,
    ],
  );
  return { event: changed ? 'post.metrics' : 'post.seen', ref: postId };
}

async function upsertProfile(
  platform: string,
  data: Record<string, unknown>,
  taskId: string | undefined,
  targetId: number | null,
): Promise<{ event: string; ref: string }> {
  const now = Date.now();
  const ref = String(data.platformUserId ?? data.username ?? data.url ?? '');
  const stats: Record<string, number> = {};
  for (const [k, key] of [
    ['followers', 'followerCount'],
    ['following', 'followingCount'],
    ['posts', 'postCount'],
  ] as const) {
    const v = data[key];
    if (typeof v === 'number') stats[k] = v;
  }
  const statsVal = Object.keys(stats).length ? stats : null;

  const existing = await q<{ id: number; stats: unknown; stats_history: unknown; stats_json: string | null }>(
    `SELECT id, stats, stats_history, stats AS stats_json FROM profiles WHERE platform=? AND account_ref=? LIMIT 1`,
    [platform, ref],
  );

  if (existing.length === 0) {
    await exec(
      `INSERT INTO profiles (platform, account_ref, name, username, avatar_url, stats, stats_history, detail, target_id, first_seen_at, last_updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        platform,
        ref,
        (data.name as string) ?? null,
        (data.username as string) ?? null,
        (data.avatarUrl as string) ?? null,
        statsVal ? JSON.stringify(statsVal) : null,
        statsVal ? JSON.stringify([{ ts: now, stats: statsVal }]) : null,
        JSON.stringify(data),
        targetId,
        now,
        now,
      ],
    );
    return { event: 'profile.new', ref };
  }
  const prev = existing[0]!;
  const prevStats = prev.stats_json ? (JSON.parse(prev.stats_json) as Record<string, number>) : null;
  const changed = JSON.stringify(prevStats) !== JSON.stringify(statsVal);
  let history = prev.stats_history;
  if (changed && statsVal) history = trimHistory(history, { ts: now, stats: statsVal });
  await exec(
    `UPDATE profiles SET name=COALESCE(?, name), username=COALESCE(?, username), avatar_url=COALESCE(?, avatar_url),
      stats=?, stats_history=?, detail=?, last_updated_at=? WHERE id=?`,
    [
      (data.name as string) ?? null,
      (data.username as string) ?? null,
      (data.avatarUrl as string) ?? null,
      statsVal ? JSON.stringify(statsVal) : null,
      history ? JSON.stringify(history) : null,
      JSON.stringify(data),
      now,
      prev.id,
    ],
  );
  return { event: changed ? 'profile.stats' : 'profile.seen', ref };
}

async function upsertGroup(
  platform: string,
  data: Record<string, unknown>,
  taskId: string | undefined,
  targetId: number | null,
): Promise<{ event: string; ref: string }> {
  const now = Date.now();
  const ref = String(data.platformGroupId ?? data.url ?? '');
  const memberCount = typeof data.memberCount === 'number' ? data.memberCount : null;

  const existing = await q<{ id: number; member_count: number | null; member_history: unknown }>(
    `SELECT id, member_count, member_history FROM groups_info WHERE platform=? AND group_ref=? LIMIT 1`,
    [platform, ref],
  );
  if (existing.length === 0) {
    await exec(
      `INSERT INTO groups_info (platform, group_ref, name, member_count, member_history, description, cover_url, detail, target_id, first_seen_at, last_updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        platform,
        ref,
        (data.name as string) ?? null,
        memberCount,
        memberCount !== null ? JSON.stringify([{ ts: now, memberCount }]) : null,
        (data.description as string) ?? null,
        (data.coverUrl as string) ?? null,
        JSON.stringify(data),
        targetId,
        now,
        now,
      ],
    );
    return { event: 'group.new', ref };
  }
  const prev = existing[0]!;
  const changed = prev.member_count !== memberCount && memberCount !== null;
  let history = prev.member_history;
  if (changed) history = trimHistory(history, { ts: now, memberCount });
  await exec(
    `UPDATE groups_info SET name=COALESCE(?, name), member_count=?, member_history=?,
      description=COALESCE(?, description), detail=?, last_updated_at=? WHERE id=?`,
    [
      (data.name as string) ?? null,
      memberCount,
      history ? JSON.stringify(history) : null,
      (data.description as string) ?? null,
      JSON.stringify(data),
      now,
      prev.id,
    ],
  );
  return { event: changed ? 'group.stats' : 'group.seen', ref };
}

/** results 单条处理：tasks 回填 + 任务终态定向分发（data.jobs）+ 数据落库 + data.* 分发 */
export async function ingestResult(
  msg: ResultMsg,
  send: (kind: 'posts' | 'accounts' | 'groups' | 'jobs', messages: { key: string; value: unknown }[]) => Promise<void>,
): Promise<void> {
  const taskId = msg.taskId;
  if (!taskId) return;
  const status = msg.status ?? 'unknown';
  const now = Date.now();

  // ① tasks 状态回填：3.1 修复后节点回传 taskId = hub 下发的 task_id，两级匹配退化为精确命中即关联；
  //    miss（旧节点/手工直提任务）才按 (platform,action,target_url) 兜底匹配最近的活跃任务，
  //    并发同 URL 串任务问题随精确命中覆盖而消除（兜底保留只为过渡期旧节点兼容）
  let hubTaskId: string | null = null;
  const exact = await q<{ task_id: string }>(`SELECT task_id FROM tasks WHERE task_id=? LIMIT 1`, [taskId]);
  if (exact.length > 0) {
    hubTaskId = taskId;
  } else {
    // 去重补推（msg.dedupOf 有值）：结果时间是原任务旧时间，豁免时间窗，直接匹配最近同 URL 活跃任务
    const isDedupReplay = typeof (msg as Record<string, unknown>).dedupOf === 'string' && (msg as Record<string, unknown>).dedupOf !== '';
    const resultTs = msg.completedAt ?? msg.ts ?? now;
    const fuzzy = await q<{ task_id: string }>(
      `SELECT task_id FROM tasks WHERE platform=? AND action=? AND target_url=? AND status IN ('queued','dispatched')
         ${isDedupReplay ? '' : 'AND submitted_at <= ?'}
       ORDER BY submitted_at DESC LIMIT 1`,
      isDedupReplay
        ? [msg.platform ?? '', msg.action ?? '', msg.targetUrl ?? '']
        : [msg.platform ?? '', msg.action ?? '', msg.targetUrl ?? '', resultTs + 5000],
    );
    if (fuzzy.length > 0) hubTaskId = fuzzy[0]!.task_id;
  }

  if (hubTaskId) {
    await exec(
      `UPDATE tasks SET node_id=COALESCE(?, node_id), status=?, error_code=?, error_message=?, completed_at=?,
        real_task_id=? WHERE task_id=?`,
      [msg.nodeId ?? null, status, msg.errorCode ?? null, (msg.errorMessage ?? '').slice(0, 500) || null, msg.completedAt ?? now, taskId, hubTaskId],
    );
    // ② 计划回填（plan 来源任务：last_run/last_status/last_task_id）
    await exec(
      `UPDATE plans p JOIN tasks t ON t.plan_id = p.id
        SET p.last_run_at=?, p.last_status=?, p.last_task_id=? WHERE t.task_id=?`,
      [now, status, taskId, hubTaskId],
    );
  }

  const platform = msg.platform ?? 'unknown';
  const action = msg.action ?? '';
  // results.result 就是契约 Data 对象本身（server publishTaskResult 传 result.data），防御式兼容包装形态；
  // 解包提前到终态分发之前：data.jobs 成功终态要带 result（与 crawl_job.raw_result 同源，§3.2）
  const raw = (msg.result ?? null) as Record<string, unknown> | { data?: Record<string, unknown> } | null;
  const data = (raw && typeof raw === 'object' && 'data' in raw && raw.data ? raw.data : raw) as Record<string, unknown> | null;

  // ③' 任务终态定向分发 magpie.data.jobs（§3.2）：失败终态也发；仅 tasks.consumer 登记的任务（按 consumer 透传，
  //    hb 各环境消费组自过滤）。孤儿（两级匹配都 miss、无 tasks 行）不定向，保持丢弃语义
  if (hubTaskId) {
    await publishJobTerminal(msg, hubTaskId, data, send);
  }

  // ④ 失败任务不产数据事件，直接结束
  if (status !== 'success') return;
  if (!data || typeof data !== 'object') return;

  // ④ 关联 target（按 targetUrl 匹配，采到但目标被删的任务容错跳过）
  const tRow = await q<{ id: number; account_id: number | null }>(`SELECT id, account_id FROM targets WHERE target_url=? LIMIT 1`, [
    msg.targetUrl ?? '',
  ]);
  const targetId = tRow.length ? tRow[0]!.id : null;

  // ⑤ 按 action 加工 + 分发
  if (action === 'post') {
    const { event, ref } = await upsertPost(platform, data, taskId, targetId, null);
    if (event !== 'post.seen') {
      await dispatchEvent(send, 'posts', event, platform, ref, taskId, data);
    }
  } else if (action === 'account') {
    const { event, ref } = await upsertProfile(platform, data, taskId, targetId);
    if (event !== 'profile.seen') {
      await dispatchEvent(send, 'accounts', event, platform, ref, taskId, data);
    }
  } else if (action === 'group') {
    const { event, ref } = await upsertGroup(platform, data, taskId, targetId);
    if (event !== 'group.seen') {
      await dispatchEvent(send, 'groups', event, platform, ref, taskId, data);
    }
  }
}

/**
 * 任务终态定向分发（magpie.data.jobs，采集链路 hub 化设计 §3.2）：
 * 按 tasks.consumer/external_id 透传，hb 按环境消费组自过滤；消息幂等入 data_events（task.terminal）。
 * 无 consumer（plan/manual 来源）不定向分发。
 */
async function publishJobTerminal(
  msg: ResultMsg,
  hubTaskId: string,
  data: Record<string, unknown> | null,
  send: (kind: 'posts' | 'accounts' | 'groups' | 'jobs', messages: { key: string; value: unknown }[]) => Promise<void>,
): Promise<void> {
  const rows = await q<{ consumer: string | null; external_id: string | null; platform: string }>(
    `SELECT consumer, external_id, platform FROM tasks WHERE task_id=? LIMIT 1`,
    [hubTaskId],
  );
  const tRow = rows[0];
  const consumer = tRow?.consumer ?? null;
  if (!consumer) return;

  const { event, truncated } = buildJobTerminalEvent({
    consumer,
    externalId: tRow?.external_id ?? null,
    taskId: msg.taskId ?? hubTaskId,
    status: msg.status ?? 'unknown',
    errorCode: msg.errorCode ?? null,
    errorMessage: msg.errorMessage ?? null,
    // result 与 crawl_job.raw_result 同源（post/account/group 三选一 + media 为 MinIO URL）；失败终态不带
    result: (msg.status ?? '') === 'success' ? data : null,
    ts: Date.now(),
  });
  if (truncated) {
    console.warn(`[hub-ingest] data.jobs result 超限已截断 task=${hubTaskId} consumer=${consumer}`);
  }

  // 幂等（kafka 重放保护）：同 (event, platform, ref, task) 只发一次，与 dispatchEvent 同一幂等键
  const dup = await q<{ id: number }>(
    `SELECT id FROM data_events WHERE event_type=? AND ref_platform=? AND ref_id=? AND task_id=? LIMIT 1`,
    ['task.terminal', tRow?.platform ?? '', hubTaskId, event.taskId],
  );
  if (dup.length > 0) return;
  await exec(
    `INSERT INTO data_events (event_type, ref_platform, ref_id, task_id, payload, topic, dispatched_at) VALUES (?,?,?,?,?,?,?)`,
    ['task.terminal', tRow?.platform ?? '', hubTaskId, event.taskId, JSON.stringify(event), 'magpie.data.jobs', Date.now()],
  );
  await send('jobs', [{ key: hubTaskId, value: event }]);
}

async function dispatchEvent(
  send: (kind: 'posts' | 'accounts' | 'groups', messages: { key: string; value: unknown }[]) => Promise<void>,
  kind: 'posts' | 'accounts' | 'groups',
  eventType: string,
  platform: string,
  ref: string,
  taskId: string | undefined,
  payload: unknown,
): Promise<void> {
  // 幂等：同 (event, platform, ref, task) 只发一次（kafka 重放保护）
  const dup = await q<{ id: number }>(
    `SELECT id FROM data_events WHERE event_type=? AND ref_platform=? AND ref_id=? AND task_id=? LIMIT 1`,
    [eventType, platform, ref, taskId ?? ''],
  );
  if (dup.length > 0) return;
  await exec(`INSERT INTO data_events (event_type, ref_platform, ref_id, task_id, payload, topic, dispatched_at) VALUES (?,?,?,?,?,?,?)`, [
    eventType,
    platform,
    ref,
    taskId ?? '',
    JSON.stringify({ platform, refId: ref, taskId, data: payload, ts: Date.now() }),
    'magpie.data.*',
    Date.now(),
  ]);
  await send(kind, [{ key: ref, value: { type: eventType, platform, refId: ref, taskId, data: payload, ts: Date.now() } }]);
}

/** heartbeat → nodes 台账（meta 里含登录态摘要） */
export async function ingestHeartbeat(msg: Record<string, unknown>): Promise<void> {
  const nodeId = String(msg.nodeId ?? '');
  if (!nodeId) return;
  const now = Date.now();
  const hostname = String((msg.restHealth as Record<string, unknown> | undefined)?.hostname ?? '') || null;
  await exec(
    `INSERT INTO nodes (node_id, hostname, status, queue_depth, last_heartbeat_at, meta, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE hostname=VALUES(hostname), status='online', queue_depth=VALUES(queue_depth),
       last_heartbeat_at=VALUES(last_heartbeat_at), meta=VALUES(meta), updated_at=VALUES(updated_at)`,
    [
      nodeId,
      hostname,
      'online',
      Number((msg.stats as Record<string, unknown> | undefined)?.active ?? 0),
      now,
      JSON.stringify({ stats: msg.stats ?? null, health: msg.restHealth ?? null }),
      now,
      now,
    ],
  );
}
