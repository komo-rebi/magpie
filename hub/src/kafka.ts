import { Kafka, type Consumer, type Producer, type EachMessagePayload } from 'kafkajs';
import { loadConfig } from './config.js';
import { ingestResult, ingestHeartbeat } from './ingest.js';

/**
 * hub 的 Kafka 桥：
 *   消费 results（group=magpie-hub）→ ingest 落库+分发
 *   消费 heartbeat → nodes 台账
 *   生产 commands（计划/即时任务下发）+ data.*（消费者分发）
 * hub 是 commands 的唯一生产者、data.* 的唯一生产者。
 */
export interface HubKafka {
  topics: { commands: string; results: string; heartbeat: string; dataPosts: string; dataAccounts: string; dataGroups: string; dataJobs: string };
  sendCommands: (messages: { key: string; value: unknown }[]) => Promise<void>;
  sendData: (topic: 'posts' | 'accounts' | 'groups' | 'jobs', messages: { key: string; value: unknown }[]) => Promise<void>;
  stop: () => Promise<void>;
  status: { connected: boolean; resultsConsumed: number; heartbeatsConsumed: number; lastError: string | null };
}

let instance: HubKafka | null = null;

export async function startKafka(): Promise<HubKafka> {
  if (instance) return instance;
  const cfg = loadConfig();
  const prefix = cfg.HUB_KAFKA_TOPIC_PREFIX;
  const topics = {
    commands: `${prefix}.commands`,
    results: `${prefix}.results`,
    heartbeat: `${prefix}.heartbeat`,
    dataPosts: `${prefix}.data.posts`,
    dataAccounts: `${prefix}.data.accounts`,
    dataGroups: `${prefix}.data.groups`,
    dataJobs: `${prefix}.data.jobs`,
  };
  const status = { connected: false, resultsConsumed: 0, heartbeatsConsumed: 0, lastError: null as string | null };

  const kafka = new Kafka({
    clientId: 'magpie-hub',
    brokers: cfg.HUB_KAFKA_BROKERS.split(',').map((b) => b.trim()).filter(Boolean),
    retry: { initialRetryTime: 2000, retries: 8 },
  });
  const producer: Producer = kafka.producer();
  await producer.connect();

  const send = async (topic: string, messages: { key: string; value: unknown }[]) => {
    await producer.send({
      topic,
      messages: messages.map((m) => ({ key: m.key, value: JSON.stringify(m.value) })),
    });
  };

  const consumer: Consumer = kafka.consumer({ groupId: cfg.HUB_KAFKA_GROUP });
  await consumer.connect();

  const onMessage = async (payload: EachMessagePayload) => {
    const raw = payload.message.value?.toString() ?? '';
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return; // 非 JSON 直接丢（节点侧保证 JSON）
    }
    try {
      if (payload.topic === topics.results) {
        status.resultsConsumed += 1;
        await ingestResult(msg, async (kind, messages) => {
          const t = kind === 'posts' ? topics.dataPosts : kind === 'accounts' ? topics.dataAccounts : kind === 'jobs' ? topics.dataJobs : topics.dataGroups;
          await send(t, messages);
        });
      } else if (payload.topic === topics.heartbeat) {
        status.heartbeatsConsumed += 1;
        await ingestHeartbeat(msg);
      }
    } catch (err) {
      status.lastError = String(err instanceof Error ? err.message : err).slice(0, 300);
      console.error('[hub-kafka] 处理失败:', status.lastError);
    }
  };

  await consumer.subscribe({ topic: topics.results, fromBeginning: false });
  await consumer.subscribe({ topic: topics.heartbeat, fromBeginning: false });
  await consumer.run({ eachMessage: onMessage });

  status.connected = true;
  instance = {
    topics,
    status,
    sendCommands: (messages) => send(topics.commands, messages),
    sendData: (kind, messages) =>
      send(
        kind === 'posts' ? topics.dataPosts : kind === 'accounts' ? topics.dataAccounts : kind === 'jobs' ? topics.dataJobs : topics.dataGroups,
        messages,
      ),
    stop: async () => {
      await consumer.disconnect();
      await producer.disconnect();
      instance = null;
    },
  };
  return instance;
}

export function kafkaBridge(): HubKafka | null {
  return instance;
}
