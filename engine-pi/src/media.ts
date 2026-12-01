import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CdpBrowser } from './browser.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

/** 下载结果记录（写入 data.extra.localMedia；路径相对 data/） */
export interface LocalMediaResult {
  images: string[];
  videos: string[];
  /** 账号/群组的头像、封面（account/group 动作用，固定文件名） */
  avatar?: string;
  cover?: string;
  failed: Array<{ url: string; reason: string }>;
}

function extFromType(ct: string | null, fallback: string): string {
  if (!ct) return fallback;
  if (ct.includes('jpeg')) return 'jpg';
  if (ct.includes('png')) return 'png';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('mp4')) return 'mp4';
  return fallback;
}

/** scontent/fbcdn 的直链判定：相册页路由（photo/?fbid=）等页面地址不可下载 */
function isDirectFileUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /fbcdn\.net$/.test(u.hostname) || u.hostname.startsWith('scontent') || /twimg\.com$/.test(u.hostname);
  } catch {
    return false;
  }
}

interface SavedFile {
  path: string;
  size: number;
}

async function saveBuf(
  buf: Buffer,
  mediaDir: string,
  baseName: string,
  kind: 'image' | 'video',
  ct: string | null,
): Promise<SavedFile> {
  const ext = extFromType(ct, kind === 'video' ? 'mp4' : 'jpg');
  const path = join(mediaDir, `${baseName}.${ext}`);
  await writeFile(path, buf);
  return { path, size: buf.length };
}

/** 渠道一：Node 直连下载（快）。
 * 有 HTTPS_PROXY/HTTP_PROXY 环境变量且 undici 可用时，整条用 undici 自己的 fetch + ProxyAgent
 * （不走内置 fetch——跨版本 dispatcher 兼容性不可靠）；否则裸 fetch（TUN 环境直连可达）。 */
async function nodeFetch(url: string, kind: 'image' | 'video'): Promise<{ buf: Buffer; ct: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  const headers = { 'User-Agent': UA, Referer: 'https://www.facebook.com/' };
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  try {
    if (proxy) {
      try {
        const modName = 'undici'; // 变量路径绕过 TS 静态解析；undici 缺失则降级裸 fetch
        const undici = (await import(modName)) as { ProxyAgent: new (u: string) => unknown; fetch: typeof fetch };
        const agent = new undici.ProxyAgent(proxy);
        const res = await undici.fetch(url, { headers, signal: controller.signal, redirect: 'follow', dispatcher: agent } as never);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ct = res.headers.get('content-type');
        if (kind === 'image' && ct && !ct.startsWith('image/')) throw new Error(`not an image (content-type=${ct.split(';')[0]})`);
        return { buf: Buffer.from(await res.arrayBuffer()), ct };
      } catch (proxyErr) {
        if (proxyErr instanceof Error && proxyErr.name === 'AbortError') throw proxyErr;
        throw new Error(`proxy fetch: ${String(proxyErr instanceof Error ? proxyErr.message : proxyErr).slice(0, 60)}`);
      }
    }
    const res = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = res.headers.get('content-type');
    if (kind === 'image' && ct && !ct.startsWith('image/')) {
      throw new Error(`not an image (content-type=${ct.split(';')[0]})`);
    }
    return { buf: Buffer.from(await res.arrayBuffer()), ct };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 媒体本地化（尽力而为，不阻塞任务成功）：
 * 1. Node 直连下载；2. 失败且浏览器在线 → 页面内 fetch 兜底（走 Chrome 代理/cookie，解直连不可达）。
 * 非直链（相册页路由）/m3u8 流 → failed 不编造。路径相对 data/。
 */
export async function downloadMedia(
  data: unknown,
  workDir: string,
  dataRoot: string,
  browser: CdpBrowser | null,
  log: (msg: string) => void,
): Promise<LocalMediaResult> {
  const result: LocalMediaResult = { images: [], videos: [], failed: [] };
  const d = data as {
    media?: { images?: unknown; videos?: unknown };
    avatarUrl?: unknown;
    coverUrl?: unknown;
  };
  const media = d?.media;
  // account/group 动作：头像/封面在顶层字段；post 动作在 media 里
  if (!media && d?.avatarUrl == null && d?.coverUrl == null) return result;

  const mediaDir = join(workDir, 'media');
  await mkdir(mediaDir, { recursive: true });
  const toRel = (abs: string) => `data/${abs.slice(dataRoot.length + 1).replace(/\\/g, '/')}`;

  const saveWithFallback = async (
    url: string,
    index: number,
    kind: 'image' | 'video',
    fixedName?: string,
  ): Promise<SavedFile> => {
    try {
      const { buf, ct } = await nodeFetch(url, kind);
      if (buf.length < 1024) throw new Error(`file too small: ${buf.length}B`);
      return await saveBuf(buf, mediaDir, fixedName ?? `${kind}_${index}`, kind, ct);
    } catch (nodeErr) {
      // 兜底①：页面内 fetch（走 Chrome cookie）——受 CORS 限制
      // 兜底②：导航式取响应体（走 Chrome 网络栈/代理，无 CORS 限制；破坏当前页面，仅采集完成后可用）
      if (!browser?.connected) throw nodeErr;
      log(`media: node fetch failed (${String(nodeErr instanceof Error ? nodeErr.message : nodeErr).slice(0, 60)})，走浏览器通道`);
      let buf: Buffer;
      let ct: string | null;
      try {
        const r = await browser.fetchAsBase64(url);
        buf = Buffer.from(r.base64, 'base64');
        ct = r.contentType;
      } catch {
        const r = await browser.fetchBufferViaNavigation(url);
        buf = r.buf;
        ct = r.contentType;
      }
      if (buf.length < 1024) throw new Error(`file too small: ${buf.length}B`);
      return await saveBuf(buf, mediaDir, fixedName ?? `${kind}_${index}`, kind, ct);
    }
  };

  // 头像/封面（account/group 动作）：固定文件名 avatar.jpg / cover.jpg 便于回填
  const saveProfileMedia = async (url: unknown, kind: 'avatar' | 'cover'): Promise<void> => {
    if (typeof url !== 'string' || !url) return;
    if (!isDirectFileUrl(url)) {
      result.failed.push({ url, reason: `${kind}: not-a-direct-file-url` });
      return;
    }
    try {
      const { path } = await saveWithFallback(url, 0, 'image', kind);
      result[kind] = toRel(path);
      log(`media: ${kind} ✓`);
    } catch (err) {
      result.failed.push({ url, reason: `${kind}: ${String(err instanceof Error ? err.message : err).slice(0, 120)}` });
    }
  };
  await saveProfileMedia(d?.avatarUrl, 'avatar');
  await saveProfileMedia(d?.coverUrl, 'cover');

  const images = Array.isArray(media?.images) ? (media.images as string[]) : [];
  for (let i = 0; i < images.length; i++) {
    const url = images[i];
    if (typeof url !== 'string' || !url) continue;
    if (!isDirectFileUrl(url)) {
      result.failed.push({ url, reason: 'not-a-direct-file-url' });
      continue;
    }
    try {
      const { path } = await saveWithFallback(url, i, 'image');
      result.images.push(toRel(path));
      log(`media: image_${i} ✓`);
    } catch (err) {
      const reason = String(err instanceof Error ? err.message : err).slice(0, 120);
      log(`media: image_${i} FAILED: ${reason}`);
      result.failed.push({ url, reason });
    }
  }

  const videos = Array.isArray(media?.videos) ? (media.videos as unknown[]) : [];
  for (let i = 0; i < videos.length; i++) {
    const v = videos[i];
    const url = typeof v === 'string' ? v : (v as { url?: string })?.url;
    if (typeof url !== 'string' || !url) continue;
    if (!isDirectFileUrl(url) || /\.m3u8($|\?)/.test(url)) {
      result.failed.push({ url, reason: 'stream-manifest-or-not-direct' });
      continue;
    }
    try {
      const { path } = await saveWithFallback(url, i, 'video');
      result.videos.push(toRel(path));
      log(`media: video_${i} ✓`);
    } catch (err) {
      result.failed.push({ url, reason: String(err instanceof Error ? err.message : err).slice(0, 120) });
    }
  }

  return result;
}
