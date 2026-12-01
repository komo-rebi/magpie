/**
 * MinIO / S3 直传模块（零依赖，手写 SigV4）
 * ==============================================
 * 媒体回流方案 v2（2026-11-06 用户拍板）：采集节点直传 MinIO，
 * 回传给 hb 的 media/avatarUrl 是**公共可访问 URL**（bucket 公共读策略），
 * hb 拿到即可展示/下载，无需再对接对象存储。
 *
 * settings:
 *   minioEndpoint   如 http://127.0.0.1:9000
 *   minioBucket     如 magpie-media
 *   minioAccessKey / minioSecretKey
 *   minioPublicBase 公共访问前缀，如 http://127.0.0.1:9000/magpie-media
 *                   （不配则默认 {endpoint}/{bucket}）
 */
'use strict';

import { createHash, createHmac } from 'node:crypto';
import { basename } from 'node:path';

const sha256hex = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
const hmac = (key: Buffer|string, s: string): Buffer => createHmac('sha256', key).update(s).digest();

/** AWS Signature V4（PUT Object，真实 payload hash） */
function sigV4Headers({ accessKey, secretKey, host, region = 'us-east-1', path, now = new Date(), payloadHash }: { accessKey: string; secretKey: string; host: string; region?: string; path: string; now?: Date; payloadHash: string }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // yyyyMMddTHHmmssZ
  const dateStamp = amzDate.slice(0, 8);
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = `PUT\n${path}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256hex(canonicalRequest)}`;
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, dateStamp), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
  };
}

export interface MinioConfig {
  endpoint: string; // http://127.0.0.1:9000
  bucket: string;
  accessKey: string;
  secretKey: string;
  publicBase?: string; // 公共访问前缀（默认 endpoint/bucket）
}

export interface MinioUploadResult {
  key: string; // 对象 key（bizPath/文件名）
  url: string; // 公共访问 URL
  bytes: number;
}

const RETRY_DELAYS_MS = [0, 2_000, 6_000];

/** 上传单个文件到 MinIO，返回公共 URL；失败抛错（调用方决定容忍策略） */
export async function uploadFileToMinio(
  cfg: MinioConfig,
  localPath: string,
  objectKey: string,
  contentType: string,
  log?: (m: string) => void,
): Promise<MinioUploadResult> {
  const { readFile } = await import('node:fs/promises');
  const buf = await readFile(localPath);
  const u = new URL(cfg.endpoint);
  const host = u.host;
  const path = `/${cfg.bucket}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt++) {
    if (RETRY_DELAYS_MS[attempt]) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    try {
      // MinIO 拒 UNSIGNED-PAYLOAD（实测 400）→ 用真实 body hash 签名（媒体文件均已在内存）
      const h = sigV4Headers({ accessKey: cfg.accessKey, secretKey: cfg.secretKey, host, path, payloadHash: sha256hex(buf) });
      const resp = await fetch(u.origin + path, {
        method: 'PUT',
        headers: { ...h, 'content-type': contentType }, // content-length 由 undici 计算（手动设被拒：invalid content-length header）
        body: new Uint8Array(buf),
        signal: AbortSignal.timeout(120_000),
      });
      if (resp.ok) {
        const pub = (cfg.publicBase ?? `${cfg.endpoint}/${cfg.bucket}`).replace(/\/$/, '');
        return { key: objectKey, url: `${pub}/${objectKey}`, bytes: buf.length };
      }
      const t = await resp.text();
      throw new Error(`http ${resp.status}: ${t.slice(0, 150)}`);
    } catch (err) {
      lastErr = err;
      const cause = (err as { cause?: unknown })?.cause;
      log?.(`minio upload retry ${attempt + 1}/${RETRY_DELAYS_MS.length}: ${String(err instanceof Error ? err.message : err).slice(0, 100)} | cause: ${String(cause).slice(0, 120)}`);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

const EXT_CONTENT_TYPE: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m3u8: 'application/vnd.apple.mpegurl', ts: 'video/mp2t',
};

export function contentTypeOf(name: string): string {
  const ext = basename(name).split('.').pop()?.toLowerCase() ?? '';
  return EXT_CONTENT_TYPE[ext] ?? 'application/octet-stream';
}

/** 批量上传：images/videos/avatar/cover（≤3 并发），全部成功返回 url 映射；失败条目进 failed */
export async function uploadMediaToMinio(
  cfg: MinioConfig,
  taskId: string,
  local: { images?: string[]; videos?: string[]; avatar?: string; cover?: string },
  log?: (m: string) => void,
): Promise<{ urls: { images: string[]; videos: string[]; avatar?: string; cover?: string }; failed: string[] }> {
  const jobs: Array<{ slot: 'image' | 'video' | 'avatar' | 'cover'; idx: number; path: string }> = [];
  (local.images ?? []).forEach((p, i) => jobs.push({ slot: 'image', idx: i, path: p }));
  (local.videos ?? []).forEach((p, i) => jobs.push({ slot: 'video', idx: i, path: p }));
  if (local.avatar) jobs.push({ slot: 'avatar', idx: 0, path: local.avatar });
  if (local.cover) jobs.push({ slot: 'cover', idx: 0, path: local.cover });

  const urls: { images: string[]; videos: string[]; avatar?: string; cover?: string } = {
    images: new Array((local.images ?? []).length).fill(''),
    videos: new Array((local.videos ?? []).length).fill(''),
  };
  const failed: string[] = [];

  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const j = jobs[cursor++]!;
      const key = `crawler/${taskId}/${basename(j.path)}`;
      try {
        const r = await uploadFileToMinio(cfg, j.path, key, contentTypeOf(j.path), log);
        if (j.slot === 'image') urls.images[j.idx] = r.url;
        else if (j.slot === 'video') urls.videos[j.idx] = r.url;
        else if (j.slot === 'avatar') urls.avatar = r.url;
        else urls.cover = r.url;
      } catch (err) {
        log?.(`minio upload failed ${j.path}: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`);
        failed.push(basename(j.path));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
  urls.images = urls.images.filter(Boolean);
  urls.videos = urls.videos.filter(Boolean);
  return { urls, failed };
}
