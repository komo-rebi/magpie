import type { FastifyInstance } from 'fastify';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/index.js';
import { AccountStore, assertPlatform, type AccountInput } from '../accounts/store.js';
import { LoginEngine } from '../accounts/login-engine.js';
import { totpNow, totpRemaining } from '../accounts/totp.js';
import { chromium } from 'playwright-core';

/**
 * 账号管理路由：CRUD / 一键登录 / 登录态检测 / 导入导出。
 * 安全约定：列表与普通导出永远不返回明文凭据；含敏感导出需显式 include=secrets（返回体带 warning）。
 */

const CDP = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';

export function registerAccountRoutes(app: FastifyInstance, deps: { db: Db; config: { dataDir: string } }): void {
  const store = new AccountStore(deps.db, deps.config.dataDir);
  const engine = new LoginEngine(store);

  // ---- CRUD ----
  app.get('/accounts', async () => ({ accounts: store.list().map((r) => store.safeView(r)) }));

  app.post('/accounts', async (request, reply) => {
    const body = request.body as AccountInput & { recoveryCodes?: string };
    if (!body?.platform) return reply.code(400).send({ error: '缺少 platform' });
    try {
      const row = store.create({
        ...body,
        recoveryCodes: parseRecovery(body.recoveryCodes),
      });
      return store.safeView(row);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.put('/accounts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as Partial<AccountInput & { recoveryCodes: string | string[]; status?: string }>;
    try {
      const row = store.update(id, {
        ...body,
        recoveryCodes: body.recoveryCodes === undefined ? undefined : parseRecovery(body.recoveryCodes),
      });
      return store.safeView(row);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete('/accounts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    return store.remove(id) ? { ok: true } : reply.code(404).send({ error: '账号不存在' });
  });

  // ---- 一键登录 ----
  app.post('/accounts/:id/login', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: '账号不存在' });
    const job = engine.startLogin(id);
    return { jobId: job.id, status: job.status };
  });

  app.get('/accounts/login/:jobId', async (request, reply) => {
    const { jobId } = request.params as { jobId: string };
    const job = engine.getJob(jobId);
    return job ?? reply.code(404).send({ error: '登录任务不存在' });
  });

  // 外部保存登录态快照（人工登录完成 / 引擎外登录后均可调）
  app.post('/accounts/:id/cookies', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: '账号不存在' });
    const body = request.body as { cookies?: unknown[]; origin?: string };
    if (!Array.isArray(body?.cookies) || body.cookies.length === 0) return reply.code(400).send({ error: '需要非空 cookies 数组' });
    store.update(id, {
      cookiesJson: JSON.stringify(body.cookies),
      status: 'logged_in',
      lastLoginAt: Date.now(),
      lastError: null,
    });
    return { saved: body.cookies.length, origin: body.origin ?? null };
  });

  // ---- 凭据查看（UI「显示凭据」按钮）----
  // 按需解密单个账号的密码/TOTP 密钥，并附当前 TOTP 码与剩余秒数（前端 30s 倒计时后重拉）。
  // 默认列表仍走 safeView 脱敏，此接口仅在用户显式点击时调用。
  app.get('/accounts/:id/credentials', async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = store.get(id);
    if (!row) return reply.code(404).send({ error: '账号不存在' });
    const totpSecret = store.secretTotp(row);
    const now = Date.now();
    return {
      platform: row.platform,
      username: row.username,
      label: row.label,
      password: store.secretPassword(row),
      totpSecret,
      totpCode: totpSecret ? totpNow(totpSecret, now) : null,
      totpRemaining: totpRemaining(now),
    };
  });

  app.get('/accounts/login-jobs', async (request) => {
    const q = request.query as { accountId?: string };
    return { jobs: engine.listJobs(q.accountId) };
  });

  app.post('/accounts/login-all', async (request) => {
    const q = (request.query as { platform?: string }) ?? {};
    return { started: engine.startLoginAll(q.platform) };
  });

  // ---- 登录态检测 ----
  app.post('/accounts/:id/check', async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = store.get(id);
    if (!row) return reply.code(404).send({ error: '账号不存在' });
    try {
      const browser = await chromium.connectOverCDP(CDP, { timeout: 8_000, noDefaults: true });
      const context = browser.contexts()[0];
      if (!context) { await browser.close().catch(() => {}); return reply.code(503).send({ error: '专用 Chrome 未就绪' }); }
      const loggedIn = await engine.isLoggedIn(context, row.platform);
      await browser.close().catch(() => {});
      // 检测成功即清掉上次失败原因（2026-11-16 119 实测：google 号登录时写入了「账号已停用」，
      // 之后 cookie 检测回 logged_in，状态却带着旧 lastError → UI/巡检两边信息矛盾）
      store.update(id, { status: loggedIn ? 'logged_in' : 'logged_out', lastCheckAt: Date.now(), ...(loggedIn ? { lastError: null } : {}) });
      return { platform: row.platform, loggedIn };
    } catch {
      return reply.code(503).send({ error: 'CDP 不可达（专用 Chrome 未启动）' });
    }
  });

  app.post('/accounts/check-all', async () => {
    try {
      const browser = await chromium.connectOverCDP(CDP, { timeout: 8_000, noDefaults: true });
      const context = browser.contexts()[0];
      if (!context) { await browser.close().catch(() => {}); return { error: '专用 Chrome 未就绪' }; }
      const results: Array<{ id: string; platform: string; loggedIn: boolean }> = [];
      for (const row of store.list()) {
        if (row.status === 'disabled') continue;
        const loggedIn = await engine.isLoggedIn(context, row.platform);
        store.update(row.id, { status: loggedIn ? 'logged_in' : 'logged_out', lastCheckAt: Date.now(), ...(loggedIn ? { lastError: null } : {}) });
        results.push({ id: row.id, platform: row.platform, loggedIn });
      }
      await browser.close().catch(() => {});
      return { results };
    } catch {
      return { error: 'CDP 不可达（专用 Chrome 未启动）' };
    }
  });

  // ---- 导入导出 ----
  // 安全约定：include=secrets 返回明文凭据（含 cookies 快照），响应头带 x-export-secrets 标记；
  // oauth 依赖导出为 oauthNeeds（依赖账号的平台名，跨机可解析），同机 uuid 另存 oauthAccountId。
  app.get('/accounts/export', async (request, reply) => {
    const q = request.query as { include?: string };
    const includeSecrets = q.include === 'secrets';
    const data = {
      version: 2,
      exportedAt: new Date().toISOString(),
      accounts: store.list().map((r) => ({
        platform: r.platform,
        label: r.label,
        username: r.username,
        loginMethod: r.loginMethod,
        oauthAccountId: r.oauthAccountId,
        oauthNeeds: r.oauthAccountId ? store.get(r.oauthAccountId)?.platform ?? null : null,
        ...(includeSecrets
          ? {
              password: store.secretPassword(r),
              totpSecret: store.secretTotp(r),
              recoveryCodes: store.secretRecoveryCodes(r),
              cookies: store.secretCookies(r),
            }
          : {}),
        notes: r.notes,
      })),
    };
    if (includeSecrets) {
      // 含明文凭据的导出：响应头标记 + 请求日志可见，前端必须二次确认后才调
      reply.header('x-export-secrets', 'true');
    }
    return data;
  });

  app.post('/accounts/import', async (request, reply) => {
    const body = request.body as { accounts?: Array<Record<string, unknown>>; mode?: string };
    if (!Array.isArray(body?.accounts)) return reply.code(400).send({ error: '格式错误：需要 { accounts: [...] }' });
    const upsert = body.mode === 'upsert';
    let created = 0;
    let updated = 0;
    const skipped: string[] = [];
    const errors: string[] = [];
    const oauthWants: Array<{ id: string; needs: string }> = [];
    const extractCookies = (raw: Record<string, unknown>): unknown[] | null => {
      if (Array.isArray(raw.cookies) && raw.cookies.length > 0) return raw.cookies;
      if (typeof raw.cookiesJson === 'string' && raw.cookiesJson.trim()) {
        const parsed = JSON.parse(raw.cookiesJson);
        if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('cookiesJson 需为非空数组');
        return parsed;
      }
      return null;
    };
    for (const raw of body.accounts) {
      const tag = `${raw.platform ?? '?'}/${raw.username ?? '?'}`;
      try {
        const platform = String(raw.platform ?? '');
        assertPlatform(platform);
        const username = raw.username ? String(raw.username) : null;
        const cookies = extractCookies(raw); // 解析失败会 throw → 计入 errors
        // 去重：同平台同用户名；mode=upsert 时改为覆盖更新（跨机迁移/备份恢复场景）
        const dup = store.list().find((r) => r.platform === platform && username && r.username === username);
        if (dup && !upsert) { skipped.push(`${platform}/${username}`); continue; }
        const fields = {
          platform,
          label: raw.label ? String(raw.label) : null,
          username,
          password: raw.password ? String(raw.password) : null,
          loginMethod: raw.loginMethod ? String(raw.loginMethod) : 'password',
          oauthAccountId: null as string | null,
          totpSecret: raw.totpSecret ? String(raw.totpSecret) : null,
          recoveryCodes: Array.isArray(raw.recoveryCodes) ? raw.recoveryCodes.map(String) : null,
          proxy: raw.proxy ? String(raw.proxy) : null,
          notes: raw.notes ? String(raw.notes) : null,
        };
        // create 契约不含 cookies（坑：会被静默忽略）——统一 create/update 后走 update 补登录态
        const cookiePatch = cookies
          ? { cookiesJson: JSON.stringify(cookies), status: 'logged_in' as const, lastLoginAt: Date.now(), lastError: null }
          : null;
        let rowId: string;
        if (dup) {
          rowId = store.update(dup.id, cookiePatch ? { ...fields, ...cookiePatch } : fields).id;
          updated++;
        } else {
          rowId = store.create(fields).id;
          if (cookiePatch) store.update(rowId, cookiePatch);
          created++;
        }
        // oauth 依赖：优先平台名（跨机），其次直传 uuid（同机恢复）；二遍绑定，保证依赖账号已入库
        if (raw.oauthNeeds) oauthWants.push({ id: rowId, needs: String(raw.oauthNeeds) });
        else if (raw.oauthAccountId) store.update(rowId, { oauthAccountId: String(raw.oauthAccountId) });
      } catch (e) {
        errors.push(`${tag}: ${e instanceof Error ? e.message : e}`);
      }
    }
    for (const w of oauthWants) {
      try {
        assertPlatform(w.needs);
        const dep = store.list().find((r) => r.platform === w.needs);
        if (dep) store.update(w.id, { oauthAccountId: dep.id });
        else errors.push(`${w.id}: oauth 依赖平台 ${w.needs} 不存在，未绑定`);
      } catch {
        errors.push(`${w.id}: oauthNeeds 非法平台名 ${w.needs}`);
      }
    }
    return { created, updated, skipped, errors };
  });

  // ---- 备份文件路径提示（前端设置页展示用） ----
  app.get('/accounts/keyfile', async () => ({
    path: join(deps.config.dataDir, 'secret.key'),
    exists: existsSync(join(deps.config.dataDir, 'secret.key')),
    note: 'master key。丢失后已存密码/TOTP/cookie 快照无法解密，请勿删除',
  }));
}

function parseRecovery(v: string | string[] | undefined): string[] | null | undefined {
  if (v === undefined) return undefined;
  if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
  return null;
}

export function writeBackupFile(dataDir: string, name: string, json: string): string {
  const p = join(dataDir, name);
  writeFileSync(p, json);
  return p;
}
