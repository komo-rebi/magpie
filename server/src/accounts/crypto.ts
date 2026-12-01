import { createCipheriv, createDecipheriv, randomBytes, randomFillSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 账号敏感字段加密（AES-256-GCM）。
 * master key：首次使用时随机生成 32B，存 data/secret.key（0600，data/ 在 gitignore 内）。
 * 密文格式：enc:v1:<iv b64>.<tag b64>.<ct b64>——版本前缀留升级余地。
 * 注意：secret.key 丢失 = 已存密码/TOTP/cookie 快照全部无法解密（刻意不做任何恢复后门）。
 */

let cachedKey: Buffer | null = null;

export function loadOrCreateMasterKey(dataDir: string): Buffer {
  if (cachedKey) return cachedKey;
  const file = join(dataDir, 'secret.key');
  mkdirSync(dataDir, { recursive: true });
  if (existsSync(file)) {
    const raw = readFileSync(file);
    if (raw.length === 32) {
      cachedKey = raw;
      return cachedKey;
    }
    // 长度不符视为损坏：重置（旧密文将不可解，登录引擎会报错提示）
  }
  cachedKey = randomBytes(32);
  writeFileSync(file, cachedKey, { mode: 0o600 });
  return cachedKey;
}

/** 测试用：重置缓存（换 dataDir 场景） */
export function resetKeyCache(): void {
  cachedKey = null;
}

export function encrypt(dataDir: string, plaintext: string): string {
  const key = loadOrCreateMasterKey(dataDir);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}.${tag.toString('base64')}.${ct.toString('base64')}`;
}

/** 解密；非本系统密文/密钥不匹配时抛错（调用方转为 hasPassword=false 或报错） */
export function decrypt(dataDir: string, enc: string): string {
  if (!enc.startsWith('enc:v1:')) throw new Error('非本系统加密格式');
  const [ivB64 = '', tagB64 = '', ctB64 = ''] = enc.slice('enc:v1:'.length).split('.');
  const key = loadOrCreateMasterKey(dataDir);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf-8');
}

/** 只判断是否本系统密文（不解密），供列表脱敏视图用 */
export function isEncrypted(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.startsWith('enc:v1:');
}

/** 防时序兜底：randomFillSync 引用保持 import 无未用告警 */
void randomFillSync;
