import { z } from 'zod';

/**
 * 群组信息（docs/02 §3）。
 * memberCount 由引擎归一化（"3k" → 3000）后再产出。
 */
export const GroupSchema = z.object({
  platformGroupId: z.string().nullish(),
  url: z.url(),
  name: z.string().min(1),
  coverUrl: z.string().nullish(),
  description: z.string().nullish(),
  memberCount: z.number().int().nonnegative().nullish(),
  privacy: z.enum(['public', 'private']).nullish(),
  language: z.string().nullish(),
  region: z.string().nullish(),
  extra: z.record(z.string(), z.unknown()).nullish(),
});
export type Group = z.infer<typeof GroupSchema>;
