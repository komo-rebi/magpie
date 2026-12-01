import { z } from 'zod';
import { AuthorSchema } from './account.js';

export const PostMediaSchema = z.object({
  images: z.array(z.string()).nullish(),
  videos: z
    .array(
      z.object({
        url: z.string(),
        coverUrl: z.string().nullish(),
      }),
    )
    .nullish(),
  links: z.array(z.string()).nullish(),
});
export type PostMedia = z.infer<typeof PostMediaSchema>;

export const PostMetricsSchema = z.object({
  likeCount: z.number().int().nonnegative().nullish(),
  commentCount: z.number().int().nonnegative().nullish(),
  shareCount: z.number().int().nonnegative().nullish(),
  repostCount: z.number().int().nonnegative().nullish(),
  viewCount: z.number().int().nonnegative().nullish(),
});
export type PostMetrics = z.infer<typeof PostMetricsSchema>;

/**
 * 帖子信息（docs/02 §4）。
 * - text：纯文字帖必填；纯媒体帖可空（校验放 skill/引擎侧，schema 只定结构）
 * - publishedAt：毫秒时间戳；相对时间（"3h"）由引擎换算后产出
 * - collectedAt：采集时刻（快照口径，互动量跟踪 V1.1 靠它）
 */
export const PostSchema = z.object({
  platformPostId: z.string().nullish(),
  url: z.url(),
  title: z.string().nullish(),
  text: z.string().nullish(),
  author: AuthorSchema,
  media: PostMediaSchema.nullish(),
  metrics: PostMetricsSchema.nullish(),
  publishedAt: z.number().int().positive().nullish(),
  collectedAt: z.number().int().positive(),
  extra: z.record(z.string(), z.unknown()).nullish(),
});
export type Post = z.infer<typeof PostSchema>;
