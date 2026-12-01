import { z } from 'zod';
import type { Action } from './platform.js';
import { AccountSchema } from './account.js';
import { GroupSchema } from './group.js';
import { PostSchema } from './post.js';

export const EngineErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  /** 平台改版/反爬导致的结构性失败（触发 skill 修复通道），与临时网络失败区分 */
  platformChanged: z.boolean().nullish(),
});
export type EngineError = z.infer<typeof EngineErrorSchema>;

/**
 * 引擎回传（docs/02 §5）。data 具体结构按任务 action 校验：
 * 用 validateEngineResult(result, action) 做整体校验。
 */
export const EngineResultSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().nullish(),
  /** raw 留档目录（相对 data/，如 data/raw/tsk_xxx/） */
  rawDir: z.string().nullish(),
  error: EngineErrorSchema.nullish(),
});
export type EngineResult = z.infer<typeof EngineResultSchema>;

const SCHEMA_BY_ACTION: Record<Action, z.ZodType> = {
  account: AccountSchema,
  group: GroupSchema,
  post: PostSchema,
};

/** 按 action 导出 JSON Schema（写进引擎任务 prompt，给 agent/LLM 看的产出契约） */
export function jsonSchemaForAction(action: Action): Record<string, unknown> {
  return z.toJSONSchema(SCHEMA_BY_ACTION[action], { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
}

/** 按 action 分派 schema 校验引擎产出的 data；失败返回 zod error */
export function validateEngineData(
  result: EngineResult,
  action: Action,
): { ok: true; data: unknown } | { ok: false; error: z.ZodError } {
  if (!result.ok) return { ok: true, data: undefined };
  const parsed = SCHEMA_BY_ACTION[action].safeParse(result.data);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, error: parsed.error };
}
