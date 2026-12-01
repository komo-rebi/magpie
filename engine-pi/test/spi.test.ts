import { describe, expect, it } from 'vitest';
import type { CollectorEngine, EngineContext } from '../src/index.js';
import { EngineResultSchema } from '@magpie-collector/contract';

/** M0：SPI 类型可被实现类满足（编译期契约验证） */
class DummyEngine implements CollectorEngine {
  readonly name = 'pi';
  readonly supportedActions = ['post', 'account', 'group'] as const;

  async run(_task: Parameters<CollectorEngine['run']>[0], ctx: EngineContext) {
    ctx.signal.throwIfAborted();
    return EngineResultSchema.parse({ ok: false, error: { code: 'NOT_IMPLEMENTED', message: 'M1 实现' } });
  }

  async health() {
    return { ok: false, detail: 'M1 接入 CDP 探活' };
  }
}

describe('engine-pi SPI 占位', () => {
  it('CollectorEngine 实现类可产出合法 EngineResult', async () => {
    const engine = new DummyEngine();
    const controller = new AbortController();
    const result = await engine.run({} as Parameters<CollectorEngine['run']>[0], {
      workDir: '.tmp',
      signal: controller.signal,
      timeoutMs: 90_000,
    });
    expect(result.ok).toBe(false);
    expect(engine.health()).resolves.toMatchObject({ ok: false });
  });
});
