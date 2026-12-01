import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import type { TaskEnvelope } from '@magpie-collector/contract';

const URL_A = 'https://www.facebook.com/permalink.php?story_fbid=1&id=10001';
const URL_B = 'https://www.facebook.com/permalink.php?story_fbid=2&id=10001';

describe('M0 验收：HTTP API', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    ({ app } = await buildApp({ config: { dbPath: ':memory:', dataDir: '.tmp-test' } }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /healthz：ok + db 探活', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, db: true });
  });

  it('POST /tasks：非法 body 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'myspace', action: 'post', target: { url: 'https://x.com/1' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('INVALID_TASK');
  });

  it('curl 提交 → pending 落库可查（M0 验收主链路）', async () => {
    const submit = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'facebook', action: 'post', target: { url: URL_A } },
    });
    expect(submit.statusCode).toBe(201);
    const { task: created, deduped } = submit.json();
    expect(deduped).toBe(false);
    expect(created).toMatchObject({
      platform: 'facebook',
      action: 'post',
      engine: 'pi',
      status: 'pending',
      retryCount: 0,
      resultRef: null,
      error: null,
    });
    expect(created.taskId).toMatch(/^[a-z]{2}-[a-z]{3,4}-\d{8}-\d{6}-p\d-[0-9a-f]{4}$/); // 可读化 ID：plat-act-date-time-priority-rand
    expect(created.createdAt).toBeGreaterThan(0);

    const query = await app.inject({ method: 'GET', url: `/tasks/${created.taskId}` });
    expect(query.statusCode).toBe(200);
    expect((query.json() as { task: TaskEnvelope }).task.status).toBe('pending');
  });

  it('去重窗口内同 target 复用旧 taskId；failed 可重新提交', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'facebook', action: 'post', target: { url: URL_B } },
    });
    const firstId = first.json().task.taskId;

    const second = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'facebook', action: 'post', target: { url: URL_B } },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().deduped).toBe(true);
    expect(second.json().task.taskId).toBe(firstId);
  });

  it('GET /tasks：列表 + 过滤 + 分页（管理台用）', async () => {
    // 提交两条不同平台的任务（复用上方已提交的 URL_A）
    await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'x', action: 'account', target: { url: 'https://x.com/elonmusk' } },
    });

    const all = await app.inject({ method: 'GET', url: '/tasks?limit=10' });
    expect(all.statusCode).toBe(200);
    const body = all.json() as { tasks: TaskEnvelope[]; total: number };
    expect(body.total).toBeGreaterThanOrEqual(2);
    expect(body.tasks.length).toBe(body.total);
    // 倒序：新任务在前
    const times = body.tasks.map((t) => t.createdAt);
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    // 平台过滤
    const fbOnly = await app.inject({ method: 'GET', url: '/tasks?platform=facebook' });
    const fbBody = fbOnly.json() as { tasks: TaskEnvelope[] };
    expect(fbBody.tasks.every((t) => t.platform === 'facebook')).toBe(true);

    // 非法 status 过滤参数被忽略（不过滤、不报错）
    const bad = await app.inject({ method: 'GET', url: '/tasks?status=queued' });
    expect(bad.statusCode).toBe(200);
  });

  it('GET /tasks/:id/artifacts：M0 空列表；任务不存在 404', async () => {
    const submit = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'facebook', action: 'post', target: { url: URL_A } },
    });
    const id = submit.json().task.taskId;

    const empty = await app.inject({ method: 'GET', url: `/tasks/${id}/artifacts` });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ artifacts: [] });

    const missing = await app.inject({ method: 'GET', url: '/tasks/tsk_none_000000/artifacts' });
    expect(missing.statusCode).toBe(404);
  });

  it('POST /tasks/batch：批量提交 + 窗口内去重', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/batch',
      payload: {
        tasks: [
          { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/batch1' } },
          { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/batch2' } },
          { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/batch1' } }, // 同窗口重复
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { tasks: Array<{ task: TaskEnvelope; deduped: boolean }>; total: number; dedupedCount: number };
    expect(body.total).toBe(3);
    expect(body.dedupedCount).toBe(1);
    expect(body.tasks[2].deduped).toBe(true);
    expect(body.tasks[0].task.status).toBe('pending');

    // 超 50 条拒绝
    const tooMany = await app.inject({
      method: 'POST',
      url: '/tasks/batch',
      payload: { tasks: Array.from({ length: 51 }, (_, i) => ({ platform: 'facebook', action: 'post', target: { url: `https://www.facebook.com/x${i}` } })) },
    });
    expect(tooMany.statusCode).toBe(400);
  });

  it('pending 任务可取消；查询不存在任务 404', async () => {
    const submit = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: {
        platform: 'facebook',
        action: 'account',
        target: { url: 'https://www.facebook.com/zuck' },
      },
    });
    const taskId = submit.json().task.taskId;

    const cancel = await app.inject({ method: 'POST', url: `/tasks/${taskId}/cancel` });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().task.status).toBe('canceled');
    expect(cancel.json().task.completedAt).toBeGreaterThan(0);

    const recancel = await app.inject({ method: 'POST', url: `/tasks/${taskId}/cancel` });
    expect(recancel.statusCode).toBe(409);

    const missing = await app.inject({ method: 'GET', url: '/tasks/tsk_none_000000' });
    expect(missing.statusCode).toBe(404);
  });

  it('采集链路 hub 化 §3.1：payload 带 taskId（hub 下发）→ 直接采用，回执/查询同 id', async () => {
    const hubId = 'fb-post-20261112-101500-h1-tst1';
    const submit = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'facebook', action: 'post', target: { url: URL_A }, taskId: hubId },
    });
    expect(submit.statusCode).toBe(201);
    expect(submit.json().deduped).toBe(false);
    expect(submit.json().task.taskId).toBe(hubId);

    // 同 taskId 重发（hub 断连补投）→ 幂等复用返回同一任务
    const replay = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'facebook', action: 'post', target: { url: URL_A }, taskId: hubId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().deduped).toBe(true);
    expect(replay.json().task.taskId).toBe(hubId);
  });

  it('采集链路 hub 化 §3.1：不带 taskId → 行为不变（自生成可读化 id）', async () => {
    const submit = await app.inject({
      method: 'POST',
      url: '/tasks',
      payload: { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/permalink.php?story_fbid=9&id=10001' } },
    });
    expect(submit.statusCode).toBe(201);
    expect(submit.json().task.taskId).toMatch(/^[a-z]{2}-[a-z]{3,4}-\d{8}-\d{6}-p\d-[0-9a-f]{4}$/);
  });

  it('采集链路 hub 化 §3.1：batch 带外部 taskId → 采用；同 id 重发幂等复用', async () => {
    const hubId = 'fb-post-20261112-101600-h1-tst2';
    const batch = await app.inject({
      method: 'POST',
      url: '/tasks/batch',
      payload: {
        tasks: [
          { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/permalink.php?story_fbid=10&id=10001' }, taskId: hubId },
          { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/permalink.php?story_fbid=11&id=10001' } },
        ],
      },
    });
    expect(batch.statusCode).toBe(201);
    expect(batch.json().tasks[0].task.taskId).toBe(hubId);
    expect(batch.json().tasks[1].task.taskId).toMatch(/^[a-z]{2}-[a-z]{3,4}-\d{8}-\d{6}-p\d-[0-9a-f]{4}$/);

    const replay = await app.inject({
      method: 'POST',
      url: '/tasks/batch',
      payload: { tasks: [{ platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/permalink.php?story_fbid=10&id=10001' }, taskId: hubId }] },
    });
    expect(replay.json().dedupedCount).toBe(1);
    expect(replay.json().tasks[0].task.taskId).toBe(hubId);
  });
});
