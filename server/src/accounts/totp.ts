import { createHmac } from 'node:crypto';

/**
 * RFC 6238 TOTP 生成（零依赖自实现，兼容 Google Authenticator 的默认参数）。
 * base32 解码含 padding 容错（用户粘贴的密钥常带空格/小写/无 padding）。
 */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error(`base32 非法字符: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 当前时间步的 6 位验证码（period 30s，SHA1，6 位——GA 默认） */
export function totpNow(secretB32: string, atMs: number = Date.now(), digits = 6, period = 30): string {
  const key = base32Decode(secretB32);
  const counter = Math.floor(atMs / 1000 / period);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', key).update(buf).digest();
  const o = hmac[hmac.length - 1]! & 0x0f;
  const code =
    ((((hmac[o] ?? 0) & 0x7f) << 24) | ((hmac[o + 1] ?? 0) << 16) | ((hmac[o + 2] ?? 0) << 8) | (hmac[o + 3] ?? 0)) %
    10 ** digits;
  return String(code).padStart(digits, '0');
}

/** 当前码剩余秒数（前端提示"验证码 X 秒后刷新"） */
export function totpRemaining(atMs: number = Date.now(), period = 30): number {
  return period - Math.floor(atMs / 1000) % period;
}
