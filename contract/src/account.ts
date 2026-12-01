import { z } from 'zod';

/**
 * 账号资料（docs/02 §2）。
 * 契约原则：null/缺省 = 未采集到，回填不覆盖；平台特有字段进 extra。
 */
export const AccountSchema = z.object({
  platformUserId: z.string().nullish(),
  url: z.url(),
  name: z.string().min(1),
  username: z.string().nullish(),
  avatarUrl: z.string().nullish(),
  /** 主页背景封面图（横幅），非头像 */
  coverUrl: z.string().nullish(),
  bio: z.string().nullish(),
  followerCount: z.number().int().nonnegative().nullish(),
  followingCount: z.number().int().nonnegative().nullish(),
  postCount: z.number().int().nonnegative().nullish(),
  verified: z.boolean().nullish(),
  extra: z.record(z.string(), z.unknown()).nullish(),
});
export type Account = z.infer<typeof AccountSchema>;

/** PostSchema.author 引用的账号简版：至少 name/url，头像与 username 尽量带回 */
export const AuthorSchema = z.object({
  platformUserId: z.string().nullish(),
  // 作者行尽力字段：og:url 缺失等场景拿不到时允许 null，不得因此废整个帖子（2026-11-06 threads 实测）
  url: z.url().nullish(),
  name: z.string().min(1).nullish(),
  username: z.string().nullish(),
  avatarUrl: z.string().nullish(),
  // 诊断字段：头像未命中时回传作者区 DOM 片段（hb 不映射，仅排查用）
  debugAuthor: z.string().nullish(),
});
export type Author = z.infer<typeof AuthorSchema>;
