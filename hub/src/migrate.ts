/**
 * magpie_hub 库建表（幂等：CREATE TABLE IF NOT EXISTS）
 * 域模型（共识 2026-11-06）：
 *   nodes        节点注册与心跳台账
 *   targets      采集目标（7平台×account/group/post）
 *   plans        采集计划（interval 轮询）
 *   tasks        任务流水（计划触发 + 消费者即时任务）
 *   posts        帖子（(platform,post_id) 幂等 + 互动数滚动 history）
 *   profiles     账号资料快照（(platform,account_ref) 滚动）
 *   data_events  分发审计（发往 magpie.data.* 的事件留痕，幂等键）
 *   accounts     账号主库（凭据+cookie 快照+节点绑定）
 *   consumers    消费者登记（一期无鉴权，仅来源标记）
 */
import { q, exec, closeDb } from './db.js';

const DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS nodes (
    node_id VARCHAR(64) PRIMARY KEY,
    hostname VARCHAR(128) NULL,
    version VARCHAR(32) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'offline',
    queue_depth INT NOT NULL DEFAULT 0,
    last_heartbeat_at BIGINT NULL,
    meta JSON NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS targets (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    platform VARCHAR(24) NOT NULL,
    action VARCHAR(16) NOT NULL,
    target_url VARCHAR(512) NOT NULL,
    target_ref VARCHAR(256) NULL COMMENT '平台内 id（postId/accountId/groupRef）',
    name VARCHAR(256) NULL,
    account_id BIGINT NULL COMMENT '引用 accounts.id：用该账号登录态采集',
    bound_node VARCHAR(64) NULL COMMENT '亲和节点（账号绑定节点冗余，便于直查）',
    enabled TINYINT NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    UNIQUE KEY uk_target (platform, action, target_ref(200))
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS plans (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    target_id BIGINT NOT NULL,
    interval_ms BIGINT NOT NULL,
    priority INT NOT NULL DEFAULT 5,
    enabled TINYINT NOT NULL DEFAULT 1,
    last_run_at BIGINT NULL,
    next_run_at BIGINT NULL,
    last_status VARCHAR(16) NULL,
    last_task_id VARCHAR(64) NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    KEY idx_next_run (enabled, next_run_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS tasks (
    task_id VARCHAR(64) PRIMARY KEY,
    source VARCHAR(16) NOT NULL COMMENT 'plan|job|manual',
    plan_id BIGINT NULL,
    target_id BIGINT NULL,
    consumer VARCHAR(64) NULL COMMENT '提交方（即时任务）',
    external_id VARCHAR(128) NULL COMMENT '消费者侧业务任务号（原样回传，幂等查询锚点）',
    node_id VARCHAR(64) NULL COMMENT '实际执行节点（results 回填）',
    platform VARCHAR(24) NOT NULL,
    action VARCHAR(16) NOT NULL,
    target_url VARCHAR(512) NOT NULL,
    affinity_node VARCHAR(64) NULL,
    status VARCHAR(16) NOT NULL COMMENT 'queued|dispatched|succeeded|failed|timeout|canceled',
    real_task_id VARCHAR(64) NULL COMMENT '节点侧真实 taskId（节点持有唯一事实，结果回填）',
    error_code VARCHAR(64) NULL,
    error_message VARCHAR(512) NULL,
    submitted_at BIGINT NOT NULL,
    dispatched_at BIGINT NULL,
    completed_at BIGINT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS posts (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    platform VARCHAR(24) NOT NULL,
    post_id VARCHAR(160) NOT NULL,
    group_ref VARCHAR(256) NULL,
    url VARCHAR(512) NULL,
    title VARCHAR(512) NULL,
    content_text MEDIUMTEXT NULL,
    author_name VARCHAR(256) NULL,
    author_url VARCHAR(512) NULL,
    published_at BIGINT NULL,
    media JSON NULL,
    metrics JSON NULL COMMENT '最新互动数 {like,comment,share,repost,view}',
    metrics_history JSON NULL COMMENT '[{ts,metrics}] 滚动追加（上限裁剪）',
    detail JSON NULL COMMENT 'results.result 原始全量',
    target_id BIGINT NULL COMMENT '哪个采集目标采到的',
    first_seen_at BIGINT NOT NULL,
    last_updated_at BIGINT NOT NULL,
    UNIQUE KEY uk_post (platform, post_id),
    KEY idx_group (platform, group_ref(200)),
    KEY idx_seen (first_seen_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS profiles (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    platform VARCHAR(24) NOT NULL,
    account_ref VARCHAR(160) NOT NULL,
    name VARCHAR(256) NULL,
    username VARCHAR(160) NULL,
    avatar_url VARCHAR(512) NULL,
    stats JSON NULL COMMENT '{followers,following,posts}',
    stats_history JSON NULL,
    detail JSON NULL,
    target_id BIGINT NULL,
    first_seen_at BIGINT NOT NULL,
    last_updated_at BIGINT NOT NULL,
    UNIQUE KEY uk_profile (platform, account_ref)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS data_events (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    event_type VARCHAR(32) NOT NULL COMMENT 'post.new|post.metrics|profile.new|profile.stats|task.terminal',
    ref_platform VARCHAR(24) NOT NULL,
    ref_id VARCHAR(160) NOT NULL,
    task_id VARCHAR(64) NULL,
    payload JSON NOT NULL,
    topic VARCHAR(64) NOT NULL,
    dispatched_at BIGINT NOT NULL,
    UNIQUE KEY uk_event (event_type, ref_platform, ref_id, task_id(60))
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS groups_info (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    platform VARCHAR(24) NOT NULL,
    group_ref VARCHAR(160) NOT NULL,
    name VARCHAR(256) NULL,
    member_count INT NULL,
    member_history JSON NULL,
    description TEXT NULL,
    cover_url VARCHAR(512) NULL,
    detail JSON NULL,
    target_id BIGINT NULL,
    first_seen_at BIGINT NOT NULL,
    last_updated_at BIGINT NOT NULL,
    UNIQUE KEY uk_group (platform, group_ref)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS accounts (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    platform VARCHAR(24) NOT NULL,
    username VARCHAR(160) NOT NULL,
    display_name VARCHAR(256) NULL,
    password VARCHAR(256) NULL,
    totp_secret VARCHAR(160) NULL,
    cookies JSON NULL COMMENT '最新 cookie 快照（迁移用）',
    cookies_updated_at BIGINT NULL,
    bound_node VARCHAR(64) NULL,
    login_status VARCHAR(16) NULL COMMENT 'ok|expired|unknown',
    last_login_at BIGINT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    UNIQUE KEY uk_account (platform, username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS consumers (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(64) NOT NULL UNIQUE,
    enabled TINYINT NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

export async function migrate(): Promise<void> {
  for (const ddl of DDL) {
    await exec(ddl);
  }
  // 幂等补列（老库升级）：external_id = 消费者侧业务任务号
  const cols = await q<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='tasks' AND column_name='external_id'`,
  );
  if (!cols[0]?.cnt) {
    await exec(
      `ALTER TABLE tasks ADD COLUMN external_id VARCHAR(128) NULL COMMENT '消费者侧业务任务号（原样回传，幂等查询锚点）' AFTER consumer`,
    );
    console.log('✓ tasks 补列 external_id');
  }
  const tables = await q<{ table_name: string }>(
    `SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema = DATABASE()`,
  );
  console.log(`✓ migrate 完成，magpie_hub 表：${tables.map((t) => t.table_name).join(', ')}`);
}

// 直接运行：npx tsx src/migrate.ts
if (process.argv[1] && process.argv[1].endsWith('migrate.ts')) {
  migrate()
    .then(() => closeDb())
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('✗ migrate 失败:', err);
      process.exit(1);
    });
}
