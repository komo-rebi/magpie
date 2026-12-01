// TikTok Google 登录预检 + 一键 OAuth 流程（到选账号为止，不输入任何密码）
// 用法: cd engine-pi && node ../scripts/tiktok-login-helper.mjs [--full]
//   默认: 只做网络预检 + 检查登录态
//   --full: 自动打开 TikTok 登录页并点「使用 Google 登录」，弹窗留给人工完成
import { chromium } from 'playwright-core';
const CDP = process.env.COLLECTOR_CDP_URL ?? 'http://127.0.0.1:9222';
const FULL = process.argv.includes('--full');
const ROOT = process.cwd();

const browser = await chromium.connectOverCDP(CDP);
const ctx = browser.contexts()[0];

// 1) 登录态检查
const cookies = await ctx.cookies('https://www.tiktok.com');
const sid = cookies.find((c) => c.name === 'sessionid');
console.log('TikTok 登录态:', sid ? '已登录 ✅' : '未登录');

// 2) 网络预检：google 域连通性（代理抖动检测）
const page = await ctx.newPage();
let gOk = 0, gFail = 0;
for (let i = 0; i < 3; i++) {
  try {
    await page.goto('https://accounts.google.com/generate_204', { waitUntil: 'commit', timeout: 10000 });
    gOk++;
  } catch { gFail++; }
  await page.waitForTimeout(500);
}
console.log(`Google 连通性: ${gOk}/3 成功${gFail > 0 ? `，${gFail} 次失败 ⚠️ 代理节点不稳，建议先在 Ninja 里换节点再登录` : ' ✅'}`);

// 3) --full: 打开登录页点 Google 按钮，人工接管弹窗
if (FULL && !sid) {
  if (gOk === 0) {
    console.log('Google 完全不可达，先修代理再试');
  } else {
    for (let i = 1; i <= 6; i++) {
      try { await page.goto('https://www.tiktok.com/login', { waitUntil: 'domcontentloaded', timeout: 25000 }); break; }
      catch { await page.waitForTimeout(1500); }
    }
    await page.waitForTimeout(3000);
    await page.locator('text=使用 Google 登录').first().click({ timeout: 10000 }).catch((e) => console.log('点击失败:', e.message.split('\n')[0]));
    console.log('已点击「使用 Google 登录」，请在弹出的 Google 窗口里人工完成（选账号→授权）');
    console.log('⚠️ 若跳到注册页（填生日/手机号）说明该 Google 账号未绑定 TikTok，属正常');
    await page.waitForTimeout(60000); // 给人工 60s 操作窗口
    const after = await ctx.cookies('https://www.tiktok.com');
    console.log('登录结果:', after.find((c) => c.name === 'sessionid') ? '成功 ✅' : '仍未登录（可重跑本脚本再试）');
  }
}
await page.close().catch(() => {});
await browser.close();
