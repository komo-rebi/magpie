/**
 * hb 媒体回流：节点调 hb 通用上传接口（POST {hb-base}/resource/minio/upload）
 * —— 节点不直连对象存储，凭证不落节点（hb 对接清单 v2 第二节，2026-11-06）。
 *
 * 时序要求：status=success 的 results 推送前，媒体全部上传完成，media 回填返回的对象 key；
 * 个别文件上传失败（重试后仍失败）条目缺失不判任务失败，记入 failed 由 artifacts 备注。
 * 节点侧上传并发 ≤3（Q9 承诺）。
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

export interface HbUploadConfig {
  /** hb 服务基地址，空 = 未启用媒体回流（results 推 CDN 原链接，本地开发模式） */
  baseUrl: string;
}

export interface HbMediaKeys {
  images: string[];
  videos: Array<{ key: string; coverKey: string | null; duration: number | null }>;
  avatars: string[];
  covers: string[];
  /** 上传失败的本地文件名（重试后仍失败），results.extra.uploadFailed 带回 */
  failed: string[];
}

const MAX_CONCURRENCY = 3;
const RETRIES = 2;

/** 单文件上传，失败返回 null（不抛错——个别文件失败不判任务失败） */
async function uploadOne(hbBase: string, filePath: string, taskId: string, log: (m: string) => void): Promise<string | null> {
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const buf = await readFile(filePath);
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(buf)]), basename(filePath));
      fd.append('bizPath', `crawler/${taskId}`);
      const resp = await fetch(`${hbBase.replace(/\/$/, '')}/resource/minio/upload`, { method: 'POST', body: fd, signal: AbortSignal.timeout(120_000) });
      const j = (await resp.json()) as { code?: number; data?: { key?: string }; msg?: string };
      if (j.code === 200 && j.data?.key) return j.data.key;
      throw new Error(`hb code=${j.code} msg=${j.msg ?? 'unknown'}`);
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err).slice(0, 120);
      if (attempt < RETRIES) { log(`hb upload retry(${attempt + 1}) ${basename(filePath)}: ${msg}`); await new Promise((r) => setTimeout(r, 2000)); }
      else log(`hb upload failed ${basename(filePath)}: ${msg}`);
    }
  }
  return null;
}

/** 限并发执行 */
async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 上传任务的全部媒体，返回 hb key 集。
 * local 为 engine-pi downloadMedia 的落盘结果（images/videos/avatar/cover 均为本地文件路径）。
 * baseUrl 为空直接返回 null（调用方按本地模式推 CDN 链接）。
 */
export async function uploadMediaToHb(
  cfg: HbUploadConfig,
  taskId: string,
  local: { images: string[]; videos: string[]; avatar?: string; cover?: string },
  log: (m: string) => void,
): Promise<HbMediaKeys | null> {
  if (!cfg.baseUrl) return null;
  const up = (f: string) => uploadOne(cfg.baseUrl, f, taskId, log);
  const keys = await pool(local.images, MAX_CONCURRENCY, up);
  const videoKeys = await pool(local.videos, MAX_CONCURRENCY, up);
  const avatarKey = local.avatar ? await up(local.avatar) : null;
  const coverKey = local.cover ? await up(local.cover) : null;
  const result: HbMediaKeys = {
    images: keys.filter((k): k is string => Boolean(k)),
    videos: videoKeys.filter((k): k is string => Boolean(k)).map((k) => ({ key: k, coverKey: null, duration: null })),
    avatars: avatarKey ? [avatarKey] : [],
    covers: coverKey ? [coverKey] : [],
    failed: [
      ...keys.map((k, i) => (k ? null : basename(local.images[i] ?? ''))).filter((s): s is string => Boolean(s)),
      ...videoKeys.map((k, i) => (k ? null : basename(local.videos[i] ?? ''))).filter((s): s is string => Boolean(s)),
      ...(local.avatar && !avatarKey ? [basename(local.avatar)] : []),
      ...(local.cover && !coverKey ? [basename(local.cover)] : []),
    ],
  };
  return result;
}

/**
 * 组装 results.result 的 media/媒体字段（hb 口径）：
 * - post：media.images = key[]，media.videos = [{key,...}]；原 CDN 链接挪 extra.sourceMedia 溯源
 * - account：avatarUrl = avatar key，原链接挪 extra.sourceUrls
 * - group：coverUrl = cover key，同上
 */
export function applyHbKeys<T extends Record<string, unknown>>(data: T, hb: HbMediaKeys): T {
  const d = { ...data } as Record<string, unknown>;
  const extra = { ...((d.extra ?? {}) as Record<string, unknown>) };
  const media = (d.media ?? {}) as Record<string, unknown>;
  const sourceMedia: Record<string, unknown> = {};
  if (media.images) sourceMedia.images = media.images;
  if (media.videos) sourceMedia.videos = media.videos;
  if (d.avatarUrl) sourceMedia.avatarUrl = d.avatarUrl;
  if (d.coverUrl) sourceMedia.coverUrl = d.coverUrl;
  d.media = { images: hb.images.length ? hb.images : [], videos: hb.videos, links: media.links ?? null };
  if (hb.avatars.length) d.avatarUrl = hb.avatars[0];
  if (hb.covers.length) d.coverUrl = hb.covers[0];
  extra.sourceMedia = sourceMedia;
  if (hb.failed.length) extra.uploadFailed = hb.failed;
  d.extra = extra;
  return d as T;
}
