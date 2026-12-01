import './kafka-snappy-patch.js'; // Snappy 解码补丁：必须先于 kafkajs 消费者启动（hb 侧命令为 snappy 压缩）
import { hostname } from 'node:os';
import { Kafka, type Consumer, type Producer } from 'kafkajs';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { getSettings, type Settings } from './settings.js';

/**
 * Kafka 对接桥（2026-11-05）：内网采集节点无法被外网直连时的数据调用通道。
 *
 * 拓扑：内网节点「主动连」broker（出站连接），外网对接系统也连同一 broker——
 *   <prefix>.commands  对接方 → 节点：任务下发/查询/取消、账号管理（envelope 同 /api/v1 契约）
 *   <prefix>.replies   节点 → 对接方：命令执行结果（带原命令 id 关联）
 *   <prefix>.results   节点 → 对接方：任务终态主动推送（REST/Kafka 下发的任务都推）
 *   <prefix>.heartbeat 节点 → 对接方：健康心跳（15s 一跳）；REST /healthz 查询本地视角
 *
 * 命令 envelope：{ id, type, payload, ts }
 *   type 取值 = /api/v1 的路径映射（如 "POST /tasks"、"GET /tasks/:id"、"POST /tasks/:id/cancel"），
 *   实现为进程内 app.inject 调用 /api/v1——契约单点维护，REST 与 Kafka 永不漂移。
 * 回复 envelope：{ id, ok, data?, error?, ts }
 */

export interface KafkaStatus {
  enabled: boolean;
  connected: boolean;
  brokers: string[];
  topics: { commands: string; replies: string; results: string; heartbeat: string } | null;
  nodeId: string;
  workerGroup: string;
  lastHeartbeatAt: number | null;
  lastError: string | null;
  commandsConsumed: number;
  resultsPublished: number;
  startedAt: number | null;
}

interface BridgeState {
  status: KafkaStatus;
  stop: (() => Promise<void>) | null;
}

let state: BridgeState | null = null;

export function kafkaStatus(): KafkaStatus {
  return (
    state?.status ?? {
      enabled: false,
      connected: false,
      brokers: [],
      topics: null,
      nodeId: '',
      workerGroup: '',
      lastHeartbeatAt: null,
      lastError: null,
      commandsConsumed: 0,
      resultsPublished: 0,
      startedAt: null,
    }
  );
}

/** 任务终态推送（scheduler.applyResult 调用）；未启用时静默跳过 */
export async function publishTaskResult(payload: {
  taskId: string;
  platform: string;
  action: string;
  targetUrl: string;
  status: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  completedAt: number;
  result?: unknown;
  /** 去重补推标记：值为被复用的原任务 id（hub 编排据此豁免时间窗匹配，2026-11-06） */
  dedupOf?: string | null;
}): Promise<void> {
  if (!state?.stop || !state.status.connected) return;
  const st = state.status;
  const topics = st.topics!;
  try {
    await publish(topics.results, { ...payload, nodeId: st.nodeId, ts: Date.now() });
    st.resultsPublished += 1;
  } catch (err) {
    st.lastError = `results publish: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
  }
}

let producerSend: ((topic: string, value: unknown) => Promise<void>) | null = null;

async function publish(topic: string, value: unknown): Promise<void> {
  if (!producerSend) throw new Error('kafka bridge not started');
  await producerSend(topic, value);
}

/** 启动桥（settings.kafkaEnabled 才真正连）；重复调用先停旧实例 */
export async function startKafkaBridge(app: FastifyInstance, config: { dataDir: string }): Promise<KafkaStatus> {
  await stopKafkaBridge();
  const s = getSettings(config.dataDir);
  const topics: NonNullable<KafkaStatus['topics']> = {
    commands: `${s.kafkaTopicPrefix}.commands`,
    replies: `${s.kafkaTopicPrefix}.replies`,
    results: `${s.kafkaTopicPrefix}.results`,
    heartbeat: `${s.kafkaTopicPrefix}.heartbeat`,
  };
  const st: KafkaStatus = {
    enabled: s.kafkaEnabled,
    connected: false,
    brokers: s.kafkaBrokers ? s.kafkaBrokers.split(',').map((b) => b.trim()).filter(Boolean) : [],
    topics,
    nodeId: s.kafkaNodeId || hostname(),
    workerGroup: s.kafkaWorkerGroup,
    lastHeartbeatAt: null,
    lastError: null,
    commandsConsumed: 0,
    resultsPublished: 0,
    startedAt: Date.now(),
  };
  state = { status: st, stop: null };

  if (!s.kafkaEnabled || st.brokers.length === 0) {
    return st;
  }

  try {
    const kafka = new Kafka({
      clientId: `magpie-collector-${st.nodeId}`,
      brokers: st.brokers,
      retry: { initialRetryTime: 2000, retries: 8 },
    });
    const producer = kafka.producer();
    await producer.connect();
    producerSend = async (topic: string, value: unknown) => {
      await producer.send({ topic, messages: [{ key: st.nodeId, value: JSON.stringify(value) }] });
    };

    // 双消费者路由（2026-11-10 路由修复）：
    //   共享组（magpie-workers）：只处理 key='lb' —— 工作队列语义（分区均衡，一条 lb 命令只被一个节点执行）
    //   独立组（magpie-node-{nodeId}）：只处理 key=自己 —— 定向路由（广播到全节点，各自过滤）
    // 背景：commands topic 仅 1 分区时，共享组内分区只会分给一个 member，key=其它节点的命令
    // 被分区持有者过滤丢弃 → 定向路由永远失效（2026-11-10 实测 route-test 复现）。双消费者后：
    // 定向消息经独立组广播到全节点，只有目标节点执行。
    const handleCommand = async (message: { key?: Buffer | null; value?: Buffer | null }): Promise<void> => {
      const msgKey = message.key?.toString() ?? 'lb';
      // key 形如节点名（字母开头+纯字母数字，如 yao/pc119）= 定向；其它（数字开头 collectJobId 等）= 按 lb
      const isDirectedNodeKey = /^[A-Za-z][A-Za-z0-9]*$/.test(msgKey);
      const route = isDirectedNodeKey ? msgKey : 'lb';
      if (route !== 'lb' && route !== st.nodeId) return;
      st.commandsConsumed += 1;
      const raw = message.value?.toString() ?? '';
      let cmd: { id?: string; type?: string; payload?: unknown };
      try {
        cmd = JSON.parse(raw);
      } catch {
        await publish(topics.replies, { ok: false, error: { code: 'BAD_JSON', message: '命令不是合法 JSON' }, ts: Date.now() });
        return;
      }
      const reply = await dispatchCommand(app, cmd.type ?? '', cmd.payload);
      await publish(topics.replies, { id: cmd.id ?? null, ts: Date.now(), ...reply });
    };

    // ① 共享组：只处理 lb（含非节点名 key：hb 的数字 commandId 等无定向语义，按 lb 排队）
    const consumer = kafka.consumer({ groupId: st.workerGroup || `magpie-node-${st.nodeId}` });
    await consumer.connect();
    await consumer.subscribe({ topic: topics.commands, fromBeginning: false });
    await consumer.run({ eachMessage: async ({ message }) => {
      const msgKey = message.key?.toString() ?? 'lb';
      const isDirectedNodeKey = /^[A-Za-z][A-Za-z0-9]*$/.test(msgKey);
      if (isDirectedNodeKey && msgKey !== 'lb') return; // 定向消息归独立组处理
      await handleCommand(message);
    } });

    // ② 独立组：只处理定向到自己 key 的消息（广播语义）
    const directConsumer = kafka.consumer({ groupId: `magpie-node-${st.nodeId}` });
    await directConsumer.connect();
    await directConsumer.subscribe({ topic: topics.commands, fromBeginning: false });
    await directConsumer.run({ eachMessage: async ({ message }) => {
      const msgKey = message.key?.toString() ?? 'lb';
      if (msgKey !== st.nodeId) return;
      await handleCommand(message);
    } });

    // 心跳定时器（queue 字段直接取 /api/v1/stats 概览，契约复用）
    const heartbeatOnce = async () => {
      const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
      const statsRes = await app.inject({ method: 'GET', url: '/api/v1/stats' });
      await publish(topics.heartbeat, {
        nodeId: st.nodeId,
        ts: Date.now(),
        status: 'online',
        restHealth: healthRes.json(),
        stats: statsRes.json(),
      });
      st.lastHeartbeatAt = Date.now();
    };
    const timer = setInterval(() => {
      heartbeatOnce().catch((err) => {
        st.lastError = `heartbeat: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
      });
    }, 15_000);
    // 立即发首跳
    void heartbeatOnce().catch(() => { /* 首跳失败交给定时器重试 */ });

    state.stop = async () => {
      clearInterval(timer);
      producerSend = null;
      await consumer.disconnect().catch(() => {});
      await directConsumer.disconnect().catch(() => {});
      await producer.disconnect().catch(() => {});
      st.connected = false;
    };
    st.connected = true;
    return st;
  } catch (err) {
    st.lastError = String(err instanceof Error ? err.message : err).slice(0, 300);
    return st;
  }
}

export async function stopKafkaBridge(): Promise<void> {
  if (state?.stop) await state.stop();
  state = null;
}

/** 设置保存后 kafk* 字段有变化 → 重启桥 */
export async function restartKafkaBridgeIfChanged(app: FastifyInstance, config: { dataDir: string }, prev: Settings): Promise<void> {
  const cur = getSettings(config.dataDir);
  const changed =
    cur.kafkaEnabled !== prev.kafkaEnabled ||
    cur.kafkaBrokers !== prev.kafkaBrokers ||
    cur.kafkaTopicPrefix !== prev.kafkaTopicPrefix ||
    cur.kafkaNodeId !== prev.kafkaNodeId;
  if (changed) await startKafkaBridge(app, config);
}

/** 命令 → /api/v1 契约映射（type 与文档保持一致）；返回统一 envelope */
async function dispatchCommand(
  app: FastifyInstance,
  type: string,
  payload: unknown,
): Promise<{ ok: boolean; data?: unknown; error?: unknown }> {
  const p = (payload ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string => String(v ?? '');
  const map: Record<string, () => { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; body?: unknown }> = {
    'health.get': () => ({ method: 'GET', url: '/api/v1/health' }),
    'stats.get': () => ({ method: 'GET', url: '/api/v1/stats' }),
    'tasks.list': () => ({ method: 'GET', url: `/api/v1/tasks?${new URLSearchParams(strMap(p.filter as Record<string, string>)).toString()}` }),
    'task.get': () => ({ method: 'GET', url: `/api/v1/tasks/${str(p.taskId)}` }),
    'task.create': () => ({ method: 'POST', url: '/api/v1/tasks', body: p }),
    'tasks.batch': () => ({ method: 'POST', url: '/api/v1/tasks/batch', body: p }),
    'task.cancel': () => ({ method: 'POST', url: `/api/v1/tasks/${str(p.taskId)}/cancel` }),
    'task.result': () => ({ method: 'GET', url: `/api/v1/tasks/${str(p.taskId)}/result` }),
    'task.artifacts': () => ({ method: 'GET', url: `/api/v1/tasks/${str(p.taskId)}/artifacts` }),
    'accounts.list': () => ({ method: 'GET', url: '/api/v1/accounts' }),
    'account.get': () => ({ method: 'GET', url: `/api/v1/accounts/${str(p.accountId)}` }),
    'account.create': () => ({ method: 'POST', url: '/api/v1/accounts', body: p }),
    'account.update': () => ({ method: 'PATCH', url: `/api/v1/accounts/${str(p.accountId)}`, body: p }),
    'account.delete': () => ({ method: 'DELETE', url: `/api/v1/accounts/${str(p.accountId)}` }),
    'account.login': () => ({ method: 'POST', url: `/api/v1/accounts/${str(p.accountId)}/login` }),
    'account.loginStatus': () => ({ method: 'GET', url: `/api/v1/accounts/login-jobs/${str(p.jobId)}` }),
    'account.check': () => ({ method: 'POST', url: `/api/v1/accounts/${str(p.accountId)}/check` }),
    'account.cookies': () => ({ method: 'POST', url: `/api/v1/accounts/${str(p.accountId)}/cookies`, body: p }),
  };
  const spec = map[type];
  if (!spec) {
    return { ok: false, error: { code: 'UNKNOWN_COMMAND', message: `未知命令 type: ${type}（可用：${Object.keys(map).join(', ')}）` } };
  }
  const { method, url, body } = spec();
  const opts: InjectOptions = body !== undefined ? { method, url, payload: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : { method, url };
  const res = await app.inject(opts);
  // hb 口径回执（2026-11-09 联调修复）：节点 REST 响应本身已带全局 {ok,data} 包装，
  // 成功时直接透传即满足 hb RemoteCommandReply（data.task.taskId）；
  // 仅失败（HTTP>=400 或响应无 ok 字段）时补包 {ok:false,error:{code,message}}
  try {
    const body = res.json() as Record<string, unknown>;
    if (res.statusCode < 400 && (body as { ok?: unknown })?.ok === true) return body as { ok: boolean; data?: unknown; error?: unknown };
    const err = body?.error as unknown;
    const code = typeof err === 'string' && err ? err : 'HTTP_ERROR';
    return { ok: false, error: { code, message: res.body.slice(0, 300) } };
  } catch {
    return { ok: false, error: { code: 'BAD_RESPONSE', message: res.body.slice(0, 200) } };
  }
}

function strMap(obj: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj ?? {})) if (v != null) out[k] = String(v);
  return out;
}
