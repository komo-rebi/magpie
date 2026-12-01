import { randomBytes } from 'node:crypto';
import { ACTION_ABBR, PLATFORM_ABBR, type Action, type Platform } from '@magpie-collector/contract';

/**
 * 任务 ID（可读化）：`<plat>-<act>-<yyyyMMdd>-<HHmmss>-p<priority>-<rand4>`
 * 例：fb-post-20261029-201530-p3-7k2x
 * 时间用本地时区（可读性优先）；rand4 base36 保证同秒批量唯一。
 */
export function genTaskId(platform: Platform, action: Action, priority = 3, now = Date.now()): string {
  const d = new Date(now);
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const hms = `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  const rand = randomBytes(2).toString('hex'); // 4 位 hex，65536 组合/秒
  return `${PLATFORM_ABBR[platform]}-${ACTION_ABBR[action]}-${ymd}-${hms}-p${priority}-${rand}`;
}

export function genArtifactId(now = Date.now()): string {
  return `raw_${now}_${randomBytes(3).toString('hex')}`;
}
