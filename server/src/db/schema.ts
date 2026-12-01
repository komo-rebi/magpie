import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** 采集任务（docs/02 §1 Task envelope 的持久化形态） */
/** 脚本提取失败队列：LLM 离线修复工作流的数据源（known-issues P1~P3 的落地基建） */
export const extractFailure = sqliteTable(
  'extract_failure',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').notNull(),
    platform: text('platform').notNull(),
    action: text('action').notNull(),
    targetUrl: text('target_url').notNull(),
    errorCode: text('error_code').notNull(),
    errorMessage: text('error_message').notNull(),
    snapshotRef: text('snapshot_ref'),
    scriptVersion: text('script_version').notNull(),
    status: text('status').notNull().default('open'),
    replayOf: text('replay_of'),
    createdAt: integer('created_at').notNull(),
    replayedAt: integer('replayed_at'),
  },
  (t) => [index('idx_fail_status').on(t.status, t.platform)],
);

export const task = sqliteTable(
  'task',
  {
    id: text('id').primaryKey(),
    platform: text('platform').notNull(),
    action: text('action').notNull(),
    targetUrl: text('target_url').notNull(),
    engine: text('engine').notNull().default('pi'),
    priority: integer('priority').notNull().default(3),
    status: text('status').notNull().default('pending'),
    retryCount: integer('retry_count').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    completedAt: integer('completed_at'),
    /** success 时：data/raw/<taskId>/result.json（相对 data/） */
    resultRef: text('result_ref'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
  },
  (t) => [
    index('idx_task_dedupe').on(t.platform, t.action, t.targetUrl, t.status),
    index('idx_task_status').on(t.status),
  ],
);

/** raw 留档索引（结果 JSON / 截图 / 网络响应），文件本体在 data/raw/<taskId>/ */
export const rawArtifact = sqliteTable(
  'raw_artifact',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').notNull(),
    /** result | screenshot | network | log */
    kind: text('kind').notNull(),
    /** 相对 data/ 的路径 */
    path: text('path').notNull(),
    sizeBytes: integer('size_bytes'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_raw_artifact_task').on(t.taskId)],
);

export type TaskRow = typeof task.$inferSelect;
export type RawArtifactRow = typeof rawArtifact.$inferSelect;

/** 平台账号（含登录凭据；密码/TOTP/cookie 快照均 AES-256-GCM 加密落盘，master key 在 data/secret.key） */
export const account = sqliteTable(
  'account',
  {
    id: text('id').primaryKey(),
    /** facebook | x | instagram | reddit | youtube | tiktok | threads */
    platform: text('platform').notNull(),
    /** 显示名（列表识别用） */
    label: text('label'),
    /** 登录用户名/邮箱/手机号（明文，方便检索） */
    username: text('username'),
    /** 密码密文 enc:v1:<iv|tag|ct b64> */
    passwordEnc: text('password_enc'),
    /** password | oauth_google | manual */
    loginMethod: text('login_method').notNull().default('password'),
    /** oauth_google 时依赖的 Google 账号（先登录它再 OAuth 回平台） */
    oauthAccountId: text('oauth_account_id'),
    /** TOTP 密钥（base32 原文的密文） */
    totpSecretEnc: text('totp_secret_enc'),
    /** 备用恢复码 JSON 数组的密文 */
    recoveryCodesEnc: text('recovery_codes_enc'),
    /** 最近一次登录成功的 cookie 快照（JSON 密文；重登优先走恢复） */
    cookiesEnc: text('cookies_enc'),
    /** unknown | logged_in | logged_out | needs_2fa | needs_manual | login_failed | disabled */
    status: text('status').notNull().default('unknown'),
    lastLoginAt: integer('last_login_at'),
    lastCheckAt: integer('last_check_at'),
    lastError: text('last_error'),
    /** 预留：账号级代理 */
    proxy: text('proxy'),
    notes: text('notes'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_account_platform').on(t.platform, t.status)],
);

export type AccountRow = typeof account.$inferSelect;
