import { z } from 'zod';

/** 平台清单（扩平台 = 改这里 + skill 目录 + web types，schema 不变） */
export const PLATFORMS = [
  'facebook',
  'x',
  'instagram',
  'threads',
  'youtube',
  'tiktok',
  'reddit',
] as const;
export const PlatformSchema = z.enum(PLATFORMS);
export type Platform = z.infer<typeof PlatformSchema>;

/** 采集动作：账号 / 群组 / 帖子 */
export const ACTIONS = ['account', 'group', 'post'] as const;
export const ActionSchema = z.enum(ACTIONS);
export type Action = z.infer<typeof ActionSchema>;
