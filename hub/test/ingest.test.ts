import { describe, expect, it } from 'vitest';
import { buildJobTerminalEvent, JOB_TERMINAL_MSG_LIMIT } from '../src/ingest.js';

/** data.jobs 任务终态消息组装（采集链路 hub 化设计 §3.2） */
describe('buildJobTerminalEvent', () => {
  const base = {
    consumer: 'hb-dev',
    externalId: '1762900000000_mppost_a1b2',
    taskId: 'fb-post-20261112-101500-h1-x9y8',
    status: 'success',
    errorCode: null,
    errorMessage: null,
    result: { url: 'https://www.facebook.com/x', media: { images: ['http://minio/m/1.jpg'] }, collectedAt: 1 },
    ts: 1762900000000,
  };

  it('消息契约 8 字段齐备（consumer/externalId/taskId/status/errorCode/errorMessage/result/ts）', () => {
    const { event, truncated } = buildJobTerminalEvent({ ...base });
    expect(truncated).toBe(false);
    expect(Object.keys(event).sort()).toEqual(
      ['consumer', 'errorCode', 'errorMessage', 'externalId', 'result', 'status', 'taskId', 'ts'].sort(),
    );
    expect(event.consumer).toBe('hb-dev');
    expect(event.externalId).toBe('1762900000000_mppost_a1b2');
    expect(event.status).toBe('success');
    expect(event.result).toEqual(base.result);
  });

  it('失败终态：error 字段透传（result 置 null 是调用方 publishJobTerminal 的职责，纯函数透传原值）', () => {
    const { event } = buildJobTerminalEvent({
      ...base,
      status: 'failed',
      errorCode: 'NOT_SCRIPTED',
      errorMessage: '尚无采集脚本',
      result: null,
    });
    expect(event.result).toBeNull();
    expect(event.errorCode).toBe('NOT_SCRIPTED');
    expect(event.errorMessage).toBe('尚无采集脚本');
  });

  it('消息体 >900KB → 丢 result 保 errorMessage（超限保护）', () => {
    const big = { ...base, result: { blob: 'x'.repeat(JOB_TERMINAL_MSG_LIMIT + 1024) } };
    const { event, truncated } = buildJobTerminalEvent({ ...big });
    expect(truncated).toBe(true);
    expect(event.result).toBeNull();
    expect(event.errorMessage).toContain('result truncated');
    expect(Buffer.byteLength(JSON.stringify(event), 'utf-8')).toBeLessThan(JOB_TERMINAL_MSG_LIMIT);
  });

  it('临界内不截断', () => {
    const near = { ...base, result: { blob: 'x'.repeat(1024) } };
    const { truncated } = buildJobTerminalEvent({ ...near });
    expect(truncated).toBe(false);
  });
});
