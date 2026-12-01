import { and, desc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { account, type AccountRow } from '../db/schema.js';
import { decrypt, encrypt, isEncrypted } from './crypto.js';

/**
 * 账号存储：CRUD + 加密字段读写 + 导入导出。
 * 列表/导出默认脱敏（敏感字段只出 hasXxx 布尔）；明文仅登录引擎内部解密使用。
 */

export interface AccountInput {
  platform: string;
  label?: string | null;
  username?: string | null;
  password?: string | null;
  loginMethod?: string;
  oauthAccountId?: string | null;
  totpSecret?: string | null;
  recoveryCodes?: string[] | null;
  proxy?: string | null;
  notes?: string | null;
}

const PLATFORMS = new Set(['facebook', 'x', 'instagram', 'reddit', 'youtube', 'tiktok', 'threads', 'google']);

export function assertPlatform(p: string): void {
  if (!PLATFORMS.has(p)) throw new Error(`不支持的平台: ${p}（可选: ${[...PLATFORMS].join('/')}）`);
}

export class AccountStore {
  constructor(
    private db: Db,
    private dataDir: string,
  ) {}

  private now(): number {
    return Date.now();
  }

  list(): AccountRow[] {
    return this.db.select().from(account).orderBy(desc(account.updatedAt)).all();
  }

  get(id: string): AccountRow | undefined {
    return this.db.select().from(account).where(eq(account.id, id)).get();
  }

  byPlatform(platform: string): AccountRow[] {
    return this.db.select().from(account).where(and(eq(account.platform, platform))).all();
  }

  create(input: AccountInput): AccountRow {
    assertPlatform(input.platform);
    const now = this.now();
    const row: AccountRow = {
      id: randomUUID(),
      platform: input.platform,
      label: input.label ?? null,
      username: input.username ?? null,
      passwordEnc: input.password ? encrypt(this.dataDir, input.password) : null,
      loginMethod: input.loginMethod ?? 'password',
      oauthAccountId: input.oauthAccountId ?? null,
      totpSecretEnc: input.totpSecret ? encrypt(this.dataDir, input.totpSecret) : null,
      recoveryCodesEnc: input.recoveryCodes?.length ? encrypt(this.dataDir, JSON.stringify(input.recoveryCodes)) : null,
      cookiesEnc: null,
      status: 'unknown',
      lastLoginAt: null,
      lastCheckAt: null,
      lastError: null,
      proxy: input.proxy ?? null,
      notes: input.notes ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(account).values(row).run();
    return row;
  }

  /** 更新：只动传入字段；敏感字段传 null 显式清除，undefined 不动 */
  update(id: string, patch: Partial<AccountInput> & { status?: string; lastError?: string | null; cookiesJson?: string | null; lastLoginAt?: number; lastCheckAt?: number }): AccountRow {
    const cur = this.get(id);
    if (!cur) throw new Error(`账号不存在: ${id}`);
    const now = this.now();
    const sets: Partial<AccountRow> = { updatedAt: now };
    if (patch.platform !== undefined) { assertPlatform(patch.platform); sets.platform = patch.platform; }
    if (patch.label !== undefined) sets.label = patch.label;
    if (patch.username !== undefined) sets.username = patch.username;
    if (patch.password !== undefined) sets.passwordEnc = patch.password ? encrypt(this.dataDir, patch.password) : null;
    if (patch.loginMethod !== undefined) sets.loginMethod = patch.loginMethod;
    if (patch.oauthAccountId !== undefined) sets.oauthAccountId = patch.oauthAccountId;
    if (patch.totpSecret !== undefined) sets.totpSecretEnc = patch.totpSecret ? encrypt(this.dataDir, patch.totpSecret) : null;
    if (patch.recoveryCodes !== undefined) sets.recoveryCodesEnc = patch.recoveryCodes?.length ? encrypt(this.dataDir, JSON.stringify(patch.recoveryCodes)) : null;
    if (patch.proxy !== undefined) sets.proxy = patch.proxy;
    if (patch.notes !== undefined) sets.notes = patch.notes;
    if (patch.status !== undefined) sets.status = patch.status;
    if (patch.lastError !== undefined) sets.lastError = patch.lastError;
    if (patch.lastLoginAt !== undefined) sets.lastLoginAt = patch.lastLoginAt;
    if (patch.lastCheckAt !== undefined) sets.lastCheckAt = patch.lastCheckAt;
    if (patch.cookiesJson !== undefined) sets.cookiesEnc = patch.cookiesJson ? encrypt(this.dataDir, patch.cookiesJson) : null;
    this.db.update(account).set(sets).where(eq(account.id, id)).run();
    return this.get(id)!;
  }

  remove(id: string): boolean {
    const r = this.db.delete(account).where(eq(account.id, id)).run();
    return r.changes > 0;
  }

  /** 解密读取（仅登录引擎/导出含敏感项时用） */
  secretPassword(row: AccountRow): string | null {
    return isEncrypted(row.passwordEnc) ? decrypt(this.dataDir, row.passwordEnc!) : null;
  }
  secretTotp(row: AccountRow): string | null {
    return isEncrypted(row.totpSecretEnc) ? decrypt(this.dataDir, row.totpSecretEnc!) : null;
  }
  secretRecoveryCodes(row: AccountRow): string[] {
    if (!isEncrypted(row.recoveryCodesEnc)) return [];
    try { return JSON.parse(decrypt(this.dataDir, row.recoveryCodesEnc!)) as string[]; } catch { return []; }
  }
  secretCookies(row: AccountRow): Array<{ name: string; domain: string; value: string; path?: string; expires?: number; httpOnly?: boolean; secure?: boolean }> | null {
    if (!isEncrypted(row.cookiesEnc)) return null;
    try { return JSON.parse(decrypt(this.dataDir, row.cookiesEnc!)) as Array<{ name: string; domain: string; value: string; path?: string; expires?: number; httpOnly?: boolean; secure?: boolean }>; } catch { return null; }
  }

  /** 列表脱敏视图（绝不返回明文凭据） */
  safeView(row: AccountRow) {
    return {
      id: row.id,
      platform: row.platform,
      label: row.label,
      username: row.username,
      loginMethod: row.loginMethod,
      oauthAccountId: row.oauthAccountId,
      hasPassword: isEncrypted(row.passwordEnc),
      hasTotp: isEncrypted(row.totpSecretEnc),
      recoveryCodesLeft: (() => { try { return isEncrypted(row.recoveryCodesEnc) ? (JSON.parse(decrypt(this.dataDir, row.recoveryCodesEnc!)) as string[]).length : 0; } catch { return 0; } })(),
      hasCookies: isEncrypted(row.cookiesEnc),
      status: row.status,
      lastLoginAt: row.lastLoginAt,
      lastCheckAt: row.lastCheckAt,
      lastError: row.lastError,
      proxy: row.proxy,
      notes: row.notes,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
