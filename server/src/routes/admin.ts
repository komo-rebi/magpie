import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { statSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Db } from '../db/index.js';
import { getSettings, saveSettings, type Settings } from '../settings.js';
import { chromeWatchdogStatus, forceRestartChrome, probeNow } from '../chrome-watchdog.js';
import { chromium } from 'playwright-core';
import { listPatches } from '../repair/queue.js';
import { findChrome } from '../chrome-watchdog.js';
import { readSetupStatus, download } from '../chrome-setup.js';
import type { RepairQueue } from '../repair/queue.js';
import { extractFailure } from '../db/schema.js';
import { desc } from 'drizzle-orm';

/**
 * 采集端管理面路由：设置 / 浏览器控制 / 磁盘水位 / 版本。
 * GUI（Electron 窗口或远程浏览器）全部走这组接口。
 */

const readPackageVersion = (root: string): string => {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
};

declare module 'fastify' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface FastifyInstance { repairQueue: RepairQueue }
}

export function registerAdminRoutes(app: FastifyInstance, deps: { db: Db; config: { dataDir: string; host: string }; rootDir: string }): void {
  const { config } = deps;

  // ---- 设置 ----
  app.get('/settings', async () => {
    const s = getSettings(config.dataDir);
    return { ...s, apiToken: s.apiToken ? '********' : '' }; // 脱敏
  });

  app.put('/settings', async (request, reply) => {
    const body = request.body as Partial<Settings> | undefined;
    const current = getSettings(config.dataDir);
    // token 脱敏回传值不覆盖真值
    const merged: Settings = {
      proxy: String(body?.proxy ?? current.proxy),
      chromePath: String(body?.chromePath ?? current.chromePath),
      autoCleanDays: Number(body?.autoCleanDays ?? current.autoCleanDays),
      updateFeedUrl: String(body?.updateFeedUrl ?? current.updateFeedUrl),
      apiToken: body?.apiToken && body.apiToken !== '********' ? String(body.apiToken) : current.apiToken,
      kafkaEnabled: Boolean(body?.kafkaEnabled ?? current.kafkaEnabled),
      kafkaBrokers: String(body?.kafkaBrokers ?? current.kafkaBrokers),
      kafkaTopicPrefix: String(body?.kafkaTopicPrefix ?? current.kafkaTopicPrefix) || 'magpie',
      kafkaNodeId: String(body?.kafkaNodeId ?? current.kafkaNodeId),
      kafkaWorkerGroup: String(body?.kafkaWorkerGroup ?? current.kafkaWorkerGroup) || 'magpie-workers',
      agentFallback: Boolean(body?.agentFallback ?? current.agentFallback),
      hbBaseUrl: String(body?.hbBaseUrl ?? current.hbBaseUrl),
      minioEndpoint: String(body?.minioEndpoint ?? current.minioEndpoint),
      minioBucket: String(body?.minioBucket ?? current.minioBucket) || 'magpie-media',
      minioAccessKey: String(body?.minioAccessKey ?? current.minioAccessKey),
      minioSecretKey: String(body?.minioSecretKey ?? current.minioSecretKey),
      minioPublicBase: String(body?.minioPublicBase ?? current.minioPublicBase),
      httpProxy: String(body?.httpProxy ?? current.httpProxy),
    };
    saveSettings(config.dataDir, merged);
    // kafka 配置变更 → 热重启桥（无需重启服务）
    const { restartKafkaBridgeIfChanged } = await import('../kafka.js');
    void restartKafkaBridgeIfChanged(app, config, current);
    reply.send({ ok: true, note: 'proxy/chromePath 需重启浏览器生效；httpProxy 下次 curl 提取生效；autoCleanDays 下一轮清理周期生效；kafka 配置已热生效' });
  });

  // ---- 浏览器控制 ----
  app.get('/browser/status', async () => {
    const st = chromeWatchdogStatus();
    // 实时探活（2026-11-16）：前端 10s 轮询的状态灯要跟得上「刚关掉浏览器」这种瞬时变化，
    // 不能滞后 watchdog 的 30s 周期；探活失败不触发重启（重启仍是 watchdog 职责）
    const live = await probeNow().catch(() => false);
    return { ...st, lastOk: live, lastCheckAt: Date.now(), profileDir: resolve(config.dataDir, 'chrome-profile') };
  });

  /** 打开/复用调试 Chrome 并导航到指定 URL（登录管理用） */
  app.post('/browser/open', async (request, reply) => {
    const url = String((request.body as { url?: string } | undefined)?.url ?? 'https://www.facebook.com/');
    const port = new URL(chromeWatchdogStatus().cdpUrl).port;
    // 开一个 CDP tab 到目标 URL；Chrome 未起则由 watchdog 路径拉起
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
      if (res.ok) return reply.send({ ok: true, opened: true, url });
      throw new Error(`HTTP ${res.status}`);
    } catch {
      // Chrome 未运行 → 显式拉起；拉起后等 CDP 就绪再开目标标签页（2026-11-16：
      // 旧版只拉起不导航，用户点按钮回到窗口看到的还是上次会话，目标 URL 根本没开）
      forceRestartChrome(config.dataDir, '登录管理手动拉起');
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT', signal: AbortSignal.timeout(3_000) });
          if (res.ok) return reply.send({ ok: true, opened: true, url, waitedMs: (i + 1) * 1000 });
        } catch { /* 继续等 Chrome 就绪 */ }
      }
      return reply.send({ ok: true, opened: false, note: 'Chrome 已拉起，但 CDP 20s 内未就绪（看 watchdog 日志）' });
    }
  });

  app.post('/browser/restart', async () => {
    forceRestartChrome(config.dataDir, 'GUI 手动重启');
    return { ok: true };
  });

  // ---- 登录态探测 ----
  // 原理：CDP 读共享 Chrome 的全部 Cookie（零导航、无访问痕迹、毫秒级），
  // 按平台域名 + 登录标志 Cookie 存在性判定。2026-11-03 实测 7 平台全部命中。
  const LOGIN_COOKIES: Record<string, { domains: string[]; names: string[] }> = {
    facebook: { domains: ['facebook.com'], names: ['c_user'] },
    x: { domains: ['x.com', 'twitter.com'], names: ['auth_token'] },
    reddit: { domains: ['reddit.com'], names: ['token_v2', 'reddit_session'] },
    instagram: { domains: ['instagram.com'], names: ['ds_user_id', 'sessionid'] },
    youtube: { domains: ['youtube.com', 'google.com'], names: ['SID', 'SAPISID', 'LOGIN_INFO'] },
    tiktok: { domains: ['tiktok.com'], names: ['sessionid', 'sid_tt'] },
    threads: { domains: ['threads.com', 'threads.net'], names: ['ds_user_id', 'sessionid'] },
    // 2026-11-15 google 一等公民：Google 账号（oauth 依赖账号/独立账号）登录态探测
    google: { domains: ['google.com'], names: ['SID', 'SAPISID', 'LOGIN_INFO'] },
  };
  let loginCache: { at: number; result: Record<string, string> } | null = null;

  app.get('/browser/logins', async () => {
    if (loginCache && Date.now() - loginCache.at < 30_000) return loginCache.result;
    const result: Record<string, string> = {};
    const cdpUrl = chromeWatchdogStatus().cdpUrl ?? 'http://127.0.0.1:9222';
    let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null;
    try {
      browser = await chromium.connectOverCDP(cdpUrl, { noDefaults: true });
      const cookies = await browser.contexts()[0]!.cookies();
      const now = Date.now() / 1000;
      const alive = (c: { name: string; domain: string; expires: number }) =>
        c.expires <= 0 || c.expires > now; // 会话 cookie（expires<=0）也算有效
      for (const [id, p] of Object.entries(LOGIN_COOKIES)) {
        const hit = cookies.some(
          (c) =>
            alive(c) &&
            p.names.includes(c.name) &&
            p.domains.some((d) => c.domain.replace(/^\./, '').endsWith(d)),
        );
        result[id] = hit ? 'yes' : 'no';
      }
      loginCache = { at: Date.now(), result };
    } catch {
      for (const id of Object.keys(LOGIN_COOKIES)) result[id] = 'unknown'; // Chrome 未运行
    } finally {
      await browser?.close().catch(() => {}); // 只断 CDP 连接，不关浏览器
    }
    return result;
  });

  // ---- 采集脚本（scrapers 注册表实况）----
  app.get('/scrapers', async () => {
    const { listScrapers } = await import('../extractors/index.js');
    return { scrapers: listScrapers(), note: '脚本实现于 server/src/extractors/；scrapers/README.md 为模块视图' };
  });

  // ---- AI 模块（skills 剧本 + llm/mcp 配置）----
  app.get('/ai/files', async () => {
    const files: Array<{ file: string; size: number; updatedAt: string }> = [];
    const walk = (dir: string, prefix: string) => {
      try {
        for (const name of readdirSync(dir)) {
          const p = resolve(dir, name);
          const st = statSync(p);
          if (st.isDirectory()) walk(p, `${prefix}${name}/`);
          else files.push({ file: `${prefix}${name}`, size: st.size, updatedAt: st.mtime.toLocaleDateString('zh-CN') });
        }
      } catch { /* 目录不存在忽略 */ }
    };
    walk(resolve(deps.rootDir, 'ai'), 'ai/');
    return { files };
  });

  // ---- 采集脚本（SKILL）管理 ----
  app.get('/skills', async () => {
    const root = resolve(deps.rootDir, 'ai', 'skills');
    if (!existsSync(root)) return { skills: [] };
    const skills: Array<{ platform: string; kind: string; description: string; file: string; size: number; updatedAt: string }> = [];
    for (const platform of readdirSync(root)) {
      const dir = resolve(root, platform);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch { continue; }
      for (const kind of readdirSync(dir)) {
        const f = resolve(dir, kind, 'SKILL.md');
        if (!existsSync(f)) continue;
        const st = statSync(f);
        const head = readFileSync(f, 'utf-8').slice(0, 600);
        const desc = /(?:^|[\r\n])description:\s*([^\r\n]+)/.exec(head)?.[1]?.slice(0, 120) ?? '';
        skills.push({ platform, kind, description: desc, file: `skills/${platform}/${kind}/SKILL.md`, size: st.size, updatedAt: st.mtime.toLocaleDateString('zh-CN') });
      }
    }
    return { skills };
  });

  app.get('/skills/content', async (request, reply) => {
    const file = String((request.query as { file?: string }).file ?? '');
    const root = resolve(deps.rootDir, 'ai');
    const target = resolve(deps.rootDir, file);
    // AI 模块内容读取：ai/ 前缀（剧本/llm.json/mcp.json）
    if (!target.startsWith(root) || !existsSync(target)) return reply.status(404).send({ error: 'not found' });
    return { content: readFileSync(target, 'utf-8') };
  });

  // ---- Chrome 状态与自动下载 ----
  app.get('/chrome/status', async () => {
    const found = findChrome(config.dataDir);
    const setup = readSetupStatus(config.dataDir);
    return {
      found: found ? found.split('\\').join('/') : '',
      source: found ? (found.includes('chrome-for-testing') ? 'cft' : 'system') : '',
      setup,
    };
  });

  /** 手动触发/重试 CfT 下载（仅当系统无 Chrome 时有意义；重复触发由单例保护） */
  app.post('/chrome/download', async () => {
    if (findChrome(config.dataDir)) return { ok: true, note: '已有 Chrome，无需下载' };
    void download(config.dataDir, (m) => console.log(m)).catch(() => {});
    return { ok: true, note: '下载已在后台启动' };
  });

  // ---- AI 修复队列 ----
  app.get('/repair/failures', async () => {
    const rows = deps.db.select().from(extractFailure).orderBy(desc(extractFailure.createdAt)).limit(50).all();
    return { failures: rows };
  });

  app.get('/repair/patches', async () => listPatches(config.dataDir));

  app.get('/repair/last', async () => app.repairQueue.last);

  /** 手动触发单条修复（异步执行，GUI 轮询 /repair/last 与 failures 状态） */
  app.post('/repair/run', async (request, reply) => {
    const failId = String((request.body as { failId?: string } | undefined)?.failId ?? '');
    if (!failId) return reply.status(400).send({ error: 'failId required' });
    void app.repairQueue.manualRun(failId).catch(() => {});
    return { started: true, failId };
  });

  // ---- 磁盘水位 ----
  app.get('/system/disk', async () => {
    const dataAbs = resolve(config.dataDir);
    let bytes = 0;
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p, depth + 1);
        else {
          try {
            bytes += statSync(p).size;
          } catch {
            /* 已被并发删除 */
          }
        }
      }
    };
    walk(dataAbs, 0);
    // Windows: wmic 已弃用，用 PowerShell 查盘剩余空间
    const free = await new Promise<number>((pResolve) => {
      execFile('powershell', ['-NoProfile', '-Command', `(Get-PSDrive C).Free`], { windowsHide: true, timeout: 10_000 }, (err, stdout) => {
        const n = Number(String(stdout).trim());
        pResolve(!err && Number.isFinite(n) && n > 0 ? n : 0);
      });
    });
    return { dataDirBytes: bytes, dataDirHuman: human(bytes), freeBytes: free, freeHuman: human(free) };
  });

  // ---- 版本 ----
  app.get('/system/version', async () => {
    return { version: readPackageVersion(deps.rootDir), appName: 'Magpie Collector' };
  });
}

function human(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}
