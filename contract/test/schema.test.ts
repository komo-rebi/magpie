import { describe, expect, it } from 'vitest';
import {
  AccountSchema,
  EngineResultSchema,
  GroupSchema,
  PostSchema,
  TaskEnvelopeSchema,
  assertTransition,
  canTransition,
  isFinalStatus,
  validateEngineData,
} from '../src/index.js';

const NOW = 1_770_000_000_000;

describe('AccountSchema', () => {
  it('合法最小样例通过', () => {
    expect(AccountSchema.parse({ url: 'https://facebook.com/zuck', name: 'Mark' })).toMatchObject({
      name: 'Mark',
    });
  });

  it('缺 name / url 拒绝', () => {
    expect(AccountSchema.safeParse({ url: 'https://x.com/a' }).success).toBe(false);
    expect(AccountSchema.safeParse({ name: 'a', url: 'not-a-url' }).success).toBe(false);
  });

  it('负数粉丝数拒绝', () => {
    expect(
      AccountSchema.safeParse({
        url: 'https://x.com/a',
        name: 'a',
        followerCount: -1,
      }).success,
    ).toBe(false);
  });
});

describe('GroupSchema', () => {
  it('合法样例通过，privacy 枚举外拒绝', () => {
    expect(
      GroupSchema.parse({ url: 'https://facebook.com/groups/123', name: '群', memberCount: 3000 }),
    ).toMatchObject({ memberCount: 3000 });
    expect(
      GroupSchema.safeParse({
        url: 'https://facebook.com/groups/123',
        name: '群',
        privacy: 'secret',
      }).success,
    ).toBe(false);
  });
});

describe('PostSchema', () => {
  const base = {
    url: 'https://facebook.com/permalink/1',
    author: { name: '张三', url: 'https://facebook.com/zhangsan' },
    collectedAt: NOW,
  };

  it('最小合法样例通过（纯媒体帖 text 可空）', () => {
    expect(PostSchema.parse(base)).toMatchObject({ collectedAt: NOW });
  });

  it('author 缺 name / url 拒绝', () => {
    expect(PostSchema.safeParse({ ...base, author: { name: '张三' } }).success).toBe(false);
    expect(
      PostSchema.safeParse({ ...base, author: { url: 'https://x.com/a' } }).success,
    ).toBe(false);
  });

  it('collectedAt 缺失拒绝（快照口径必填）', () => {
    const { collectedAt: _omit, ...noCollectedAt } = base;
    expect(PostSchema.safeParse(noCollectedAt).success).toBe(false);
  });

  it('metrics 负数拒绝，publishedAt 毫秒正整数', () => {
    expect(
      PostSchema.safeParse({ ...base, metrics: { likeCount: -5 } }).success,
    ).toBe(false);
    expect(PostSchema.safeParse({ ...base, publishedAt: 0 }).success).toBe(false);
    expect(PostSchema.parse({ ...base, publishedAt: NOW - 3600_000 })).toMatchObject({});
  });
});

describe('TaskEnvelopeSchema + 状态机', () => {
  const envelope = {
    taskId: 'tsk_1_ab12cd',
    platform: 'facebook',
    action: 'post',
    target: { url: 'https://facebook.com/permalink/1' },
    engine: 'pi',
    priority: 3,
    status: 'pending',
    retryCount: 0,
    createdAt: NOW,
    startedAt: null,
    completedAt: null,
    resultRef: null,
    error: null,
  };

  it('合法 envelope 通过；非法 status/platform 拒绝', () => {
    expect(TaskEnvelopeSchema.parse(envelope)).toMatchObject({ status: 'pending' });
    expect(
      TaskEnvelopeSchema.safeParse({ ...envelope, status: 'queued' }).success,
    ).toBe(false);
    expect(
      TaskEnvelopeSchema.safeParse({ ...envelope, platform: 'myspace' }).success,
    ).toBe(false);
  });

  it('合法转移放行', () => {
    expect(canTransition('pending', 'running')).toBe(true);
    expect(canTransition('running', 'success')).toBe(true);
    expect(canTransition('running', 'retry')).toBe(true);
    expect(canTransition('retry', 'pending')).toBe(true);
    expect(canTransition('failed', 'pending')).toBe(true); // 手工 retry
    expect(canTransition('pending', 'canceled')).toBe(true);
  });

  it('非法转移拒绝，终态不可逆', () => {
    expect(canTransition('success', 'running')).toBe(false);
    expect(canTransition('canceled', 'pending')).toBe(false);
    expect(canTransition('pending', 'success')).toBe(false);
    expect(canTransition('failed', 'success')).toBe(false);
    expect(() => assertTransition('success', 'running')).toThrow(/illegal task transition/);
    expect(isFinalStatus('success')).toBe(true);
    expect(isFinalStatus('retry')).toBe(false);
  });
});

describe('EngineResult 校验', () => {
  it('ok=true 时按 action 分派校验 data', () => {
    const result = EngineResultSchema.parse({
      ok: true,
      data: {
        url: 'https://facebook.com/permalink/1',
        author: { name: '张三', url: 'https://facebook.com/zhangsan' },
        collectedAt: NOW,
      },
      rawDir: 'data/raw/tsk_1/',
    });
    expect(validateEngineData(result, 'post').ok).toBe(true);
    expect(validateEngineData(result, 'group').ok).toBe(false); // post 数据套 group 校验必失败
  });

  it('ok=false 时不校验 data，error 必须可解析', () => {
    const result = EngineResultSchema.parse({
      ok: false,
      error: { code: 'TIMEOUT', message: 'page load timeout' },
    });
    expect(validateEngineData(result, 'post')).toMatchObject({ ok: true });
  });
});
