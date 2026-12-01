// 验证各平台登录态：按 login-engine.ts 的 isLoggedIn 判定逻辑，实测专用 Chrome 里的真实 cookie
// 用法: node scripts/check-login-state.mjs
import { chromium } from 'playwright-core';
const CDP = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';

const CHECKS = {
  facebook: (has) => has('c_user') && has('xs'),
  x: (has) => has('auth_token'),
  instagram: (has) => has('ds_user_id') || has('sessionid'),
  reddit: (has) => has('token_v2') || has('reddit_session'),
  youtube: (has) => has('SID') && (has('SAPISID') || has('__Secure-1PSID')),
  tiktok: (has) => has('sessionid'),
  threads: (has) => has('ds_user_id'),
  google: (has) => has('SID') && (has('SAPISID') || has('__Secure-1PSID')), // 引擎里缺失的 case，按同等逻辑补测
};

const browser = await chromium.connectOverCDP(CDP, { timeout: 10_000 });
const ctx = browser.contexts()[0];
if (!ctx) { console.log('CDP 无 context'); process.exit(1); }
const cookies = await ctx.cookies();
const has = (name) => cookies.some((c) => c.name === name && c.value);
console.log('cookie 总数:', cookies.length);
for (const [p, fn] of Object.entries(CHECKS)) {
  console.log(`${p.padEnd(10)}: ${fn(has) ? '已登录 ✅' : '未登录 ❌'}`);
}
await browser.close();
