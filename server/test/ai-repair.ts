/**
 * AI 修复工作流（Phase 2 核心，docs/roadmap-2026-11.md）：
 *   失败快照(HTML) → 结构摘要 → LLM 产出新提取 JS → 离线重放验证 → patch 落盘待人审
 *
 * LLM 通道：pi CLI 非交互模式（--no-tools --no-session），key 由 pi 管理。
 *
 * 用法：
 *   npx tsx test/ai-repair.ts <快照目录>              # 修复单个失败案例
 *   npx tsx test/ai-repair.ts --list                  # 列出可修复的失败（有 page.html 的 open 记录）
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import Database from 'better-sqlite3';
import { replayOnSnapshot, loadPostInfoJs } from './replay.js';
import { summarizeHtml, renderSummary } from './structure.js';

const ROOT = resolve(import.meta.dirname ?? '.', '..', '..');
const DB_PATH = resolve(ROOT, 'data', 'db', 'collector.db');
const PATCH_DIR = resolve(ROOT, 'data', 'patches');

/** 直连 OpenAI 兼容 API（凭证读 pi 的 models.json，避开 pi CLI 抖动与 cmd 包装） */
interface ProviderCfg { baseUrl: string; apiKey: string; model: string }
function loadProvider(): ProviderCfg {
  const name = process.env.REPAIR_PROVIDER ?? 'my-glm-5.3-flash';
  const modelsPath = resolve(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.pi', 'agent', 'models.json');
  const provs = JSON.parse(readFileSync(modelsPath, 'utf-8')).providers as Record<string, { baseUrl?: string; apiKey?: string; models?: Array<{ id?: string }> }>;
  const p = provs[name];
  if (!p?.baseUrl || !p.apiKey) throw new Error(`provider ${name} 无 baseUrl/apiKey`);
  const model = process.env.REPAIR_MODEL ?? p.models?.[0]?.id ?? 'glm-5.3-flash';
  return { baseUrl: p.baseUrl.replace(/\/$/, ''), apiKey: p.apiKey, model };
}

async function chatOnce(cfg: ProviderCfg, prompt: string, timeoutMs = 360_000): Promise<string> {
  // 流式 SSE：推理模型非流式时首字节可能超过 undici headersTimeout(5min) → UND_ERR_HEADERS_TIMEOUT；
  // 流式首字节秒回，边生成边收，无此问题
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      accept: 'text/event-stream',
      // 部分 WAF 对无 UA 的 HTTP/2 连接间歇性重置（表现为 fetch failed / ECONNRESET），带浏览器 UA 稳定
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) magpie-repair/1.0',
    },
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
      max_tokens: 32768,
      stream: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const sse = await res.text();
  let content = '';
  for (const line of sse.split('\n')) {
    const m = /^data:\s*(.+)$/.exec(line.trim());
    if (!m || m[1] === '[DONE]') continue;
    try {
      const j = JSON.parse(m[1]) as { choices?: Array<{ delta?: { content?: string } }> };
      content += j.choices?.[0]?.delta?.content ?? '';
    } catch {
      // 非 JSON 行（如注释/空行）忽略
    }
  }
  if (!content && process.env.REPAIR_DEBUG) console.log(`      [SSE 无 content，原始 ${sse.length}B 头]: ${sse.slice(0, 200)}`);
  return content;
}

/** 提取代码块 + 剥围栏 + 语法预检；跨 provider fallback（生成主链 my-glm，备 MiniMax），每次重试冷却 15s 避开抖动窗口 */
async function askLLM(prompt: string): Promise<string> {
  const providerNames = [process.env.REPAIR_PROVIDER ?? 'my-glm-5.3-flash', 'my-MiniMax-M3.1-Flash'];
  let js = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const providerName = providerNames[Math.min((attempt - 1) >> 1, providerNames.length - 1)]; // 每 provider 2 次
    const cfg = loadProviderByName(providerName);
    if (attempt > 1) await new Promise((r) => setTimeout(r, 15_000));
    let raw = '';
    try {
      raw = await chatOnce(cfg, attempt === 1 ? prompt : `${prompt}\n\n## 上次输出问题\n${js}\n请重新输出完整代码，不要截断。`);
    } catch (e) {
      const err = e as Error & { cause?: Error & { code?: string } };
      js = `[${providerName}] 网络/接口失败: ${String(err.message).slice(0, 120)}${err.cause ? ` | cause: ${err.cause.code ?? ''} ${String(err.cause.message).slice(0, 100)}` : ''}`;
      console.log(`      [第 ${attempt} 次 ${providerName} 调用失败: ${js.slice(0, 140)}]`);
      continue;
    }
    const m = /```(?:js|javascript)?\s*\n([\s\S]*?)(?:```|$)/.exec(raw);
    js = (m ? m[1] : raw).replace(/^\s*```(?:js|javascript)?\s*\n/, '').replace(/```\s*$/, '').trim();
    if (process.env.REPAIR_DEBUG) console.log(`      [raw ${raw.length}B 头]: ${JSON.stringify(raw.slice(0, 120))}\n      [raw 尾]: ${JSON.stringify(raw.slice(-120))}\n      [js 尾]: ${JSON.stringify(js.slice(-100))}`);
    // 语法预检：IIFE 必须闭合（防截断）
    try {
      // eslint-disable-next-line no-new-func
      new Function(`return (\n${js}\n)`);
    } catch (e) {
      js = String(e instanceof Error ? e.message : e).slice(0, 200);
      console.log(`      [第 ${attempt} 次输出语法 ✗: ${js.slice(0, 80)}]`);
      continue;
    }
    console.log(`      [第 ${attempt} 次输出语法 ✓（${providerName}），${js.length} 字节]`);
    return js;
  }
  return js;
}

function buildPrompt(failInfo: { url: string; error: string }, oldJs: string, structureReport: string): string {
  return `你是网页提取专家。直接给出最终代码，不要分析过程。以下是一个 Facebook post/reel 提取脚本在线上失败的真实案例。

## 失败信息
URL: ${failInfo.url}
错误: ${failInfo.error}

## 失败页面结构摘要（来自失败时的完整 DOM 快照）
${structureReport}

## 当前提取脚本（在快照页面上重放确认 authorName/postTitle/msg 全空，即容器定位对此页面形态完全失效）
${oldJs}

## 任务
产出新的提取 JS（替换整个 IIFE），要求：
1. 兼容原 post 页形态（保留原有 dialog/article 容器定位逻辑作为首选路径）
2. 新增对当前失败页面形态的覆盖（按结构摘要里的 aria-label/链接特征提取作者名、作者链接、互动数）
3. 输出字段名保持不变：og, pid, authorHref, authorName, authorAvatar, postTitle, msg, aria, timeAria, utime, video, docTitle, postImgs
4. 字段真实性：页面无正文文本时（纯视频/纯图），msg 和 postTitle 必须返回 null —— 严禁用作者名、页面标题、互动数、推荐位文案等非正文本填充；authorName 同理必须来自真实的作者元素
5. 不要用模板字符串（反引号），正则里的反斜杠用 String.fromCharCode(92) 生成（与原脚本一致）
6. 只输出最终的 IIFE 代码，用 js 代码块包裹，不要解释文字`;
}

interface ReviewResult { reviewer: string; verdict: 'APPROVE' | 'REJECT'; issues: string[] }

interface PatchVerdict {
  taskId: string;
  url: string;
  originalError: string;
  oldReplay: { pass: boolean; authorName: string; msg: string };
  newReplay: { pass: boolean; authorName: string; msg: string; durationMs: number };
  reviews: ReviewResult[];
  verdict: 'PASS' | 'FAIL' | 'PASS_REVIEWED' | 'REVIEW_FAILED';
  patchPath: string;
}

/** 垃圾值黑名单：提取到这些 = 选择器打到了 UI 骨架而非内容 */
const JUNK_VALUES = /^(facebook|log in|sign up|join|learn more|see more|ok|sure|同意|登录|注册)$/i;

function norm(s: string): string {
  return s.replace(/[\s\u00a0]+/g, '').toLowerCase().replace(/[.,!?。，！？]+$/, '');
}

function judge(r: Record<string, unknown> | undefined): { pass: boolean; authorName: string; msg: string } {
  const d = r ?? {};
  const authorName = String(d.authorName ?? '').trim();
  const rawMsg = String(d.msg ?? '').trim();
  const postTitle = String(d.postTitle ?? '').trim();
  // 正文有效性：非空 → 必须是真正文（非 authorName 复读、非 UI 垃圾值）；空 = 合法（纯视频/图无正文）
  const meaningfulOrEmpty = (v: string) => v === '' || (!JUNK_VALUES.test(v) && norm(v) !== norm(authorName));
  // 核心指标与线上 schema 一致：authorName 必须有且非垃圾；另要求至少一个次要字段非空（防「只提作者名」的退化 patch）
  const secondary = [d.authorHref, d.authorAvatar, d.utime, d.timeAria, d.aria, d.postImgs].some((v) => {
    const s = String(Array.isArray(v) ? (v as unknown[]).join('') : v ?? '').trim();
    return Boolean(s) && s !== 'null';
  });
  const pass = Boolean(authorName) && !JUNK_VALUES.test(authorName) && meaningfulOrEmpty(rawMsg) && meaningfulOrEmpty(postTitle) && secondary;
  return { pass, authorName, msg: rawMsg || postTitle };
}

/** 审团：生成者与审核者必须异构（不同模型/不同 prompt 视角），避免同源盲区 */
function loadProviderByName(name: string) {
  const modelsPath = resolve(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.pi', 'agent', 'models.json');
  const provs = JSON.parse(readFileSync(modelsPath, 'utf-8')).providers as Record<string, { baseUrl?: string; apiKey?: string; models?: Array<{ id?: string }> }>;
  const p = provs[name];
  if (!p?.baseUrl || !p.apiKey) throw new Error(`provider ${name} 无 baseUrl/apiKey`);
  return { baseUrl: p.baseUrl.replace(/\/$/, ''), apiKey: p.apiKey, model: p.models?.[0]?.id ?? name };
}

async function reviewPatch(
  reviewerName: string,
  persona: string,
  ctx: { patch: string; report: string; replay: Record<string, unknown> },
): Promise<ReviewResult> {
  const cfg = loadProviderByName(reviewerName);
  const prompt = `你是${persona}。审查一个网页提取 JS 补丁（AI 生成，未上线）。

## 补丁源码\n${ctx.patch}\n
## 目标页面结构摘要\n${ctx.report}\n
## 补丁在快照页上的实际提取输出\n${JSON.stringify(ctx.replay, null, 1).slice(0, 1500)}\n
## 审查清单
1. 提取输出合理性：authorName 是否像真实作者名；msg/postTitle 是否为正文而非 UI 文案、非 authorName 复读、非数字计数
2. 代码健壮性：空值兑底、不会抛异常、querySelectorAll 结果为空时不崩溃
3. 兼容性：原 post 页（dialog/article 形态）逻辑是否被破坏（回归风险）
4. 误提取风险：选择器是否过宽（如取到页面导航/推荐位内容）

## 输出格式（严格遵守）
第一行只写 APPROVE 或 REJECT；之后每行一个问题（无问题则不写）。不要输出其他内容。`;
  const raw = await chatOnce(cfg, prompt, 360_000);
  const verdict = /^\s*(APPROVE|REJECT)/im.exec(raw)?.[1] === 'APPROVE' ? 'APPROVE' : 'REJECT';
  const issues = raw
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && !/^```/.test(l))
    .slice(0, 6);
  return { reviewer: `${reviewerName}(${persona})`, verdict, issues };
}

async function repairOne(snapDir: string): Promise<PatchVerdict> {
  const meta = JSON.parse(readFileSync(resolve(snapDir, 'snapshot.json'), 'utf-8')) as { url: string; error: string };
  const html = readFileSync(resolve(snapDir, 'page.html'), 'utf-8');
  const oldJs = loadPostInfoJs();
  const taskId = basename(snapDir);

  console.log(`[1/7] 基线重放（旧 JS）…`);
  const oldOut = await replayOnSnapshot(resolve(snapDir, 'page.html'), meta.url, oldJs);
  const oldJudge = judge(oldOut.result);
  console.log(`      旧 JS 复现失败: authorName=${oldJudge.authorName || '(空)'} → ${oldJudge.pass ? '竟然通过?!' : '确认失败 ✓'}`);

  console.log(`[2/7] 结构摘要…`);
  const report = renderSummary(summarizeHtml(html));

  // 生成→重放→互审循环：审核不过时带审核意见重新生成（最多 2 轮）；每轮评分，最终取最优轮（防后轮难产吞掉前轮成果）
  const basePrompt = buildPrompt(meta, oldJs, report);
  let newJs = '';
  let newOut: Awaited<ReturnType<typeof replayOnSnapshot>> | null = null;
  let newJudge = { pass: false, authorName: '', msg: '' };
  let reviews: ReviewResult[] = [];
  let allApproved = false;
  const MAX_ROUNDS = 2;
  let bestScore = -1;
  let best = { newJs: '', newOut: null as typeof newOut, newJudge, reviews, allApproved, round: 0, feedback: '' };
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const prompt = round === 1 ? basePrompt : best.newJs ? `${basePrompt}\n\n## 上一版补丁的审核意见（逐条修复后再输出完整 IIFE）\n${best.feedback}` : basePrompt;
    console.log(`[3/7] LLM 生成新提取 JS${round > 1 ? `（第 ${round} 轮：带审核意见修复）` : ''}…`);
    newJs = await askLLM(prompt);
    if (!newJs || newJs.length < 200) {
      console.log(`      生成失败（${newJs.length} 字节）${best.newJs ? '，沿用上一轮最优 patch' : '，终止'}`);
      break;
 }
    console.log(`      新 JS ${newJs.length} 字节`);

    console.log(`[4/7] 重放验证（新 JS）…`);
    newOut = await replayOnSnapshot(resolve(snapDir, 'page.html'), meta.url, newJs);
    newJudge = judge(newOut.result);
    console.log(`      新 JS: authorName="${newJudge.authorName.slice(0, 40)}" msg="${newJudge.msg.slice(0, 40)}" → ${newJudge.pass ? 'PASS ✓' : 'FAIL ✗'}`);
    if (!newJudge.pass) break; // 重放不过无审核意义，直接失败

    console.log(`[5/7] 双 agent 互审（对抗审 + 工程审）…`);
    reviews = [];
    const replayForReview = { authorName: newJudge.authorName, msg: newJudge.msg, postTitle: String(newOut.result?.postTitle ?? ''), docTitle: String(newOut.result?.docTitle ?? ''), pid: String(newOut.result?.pid ?? '') };
    // 审 A：异构模型对抗审（找误提取/垃圾值）；审 B：同栈不同视角工程审（健壮性/回归风险）
    const reviewerA = process.env.REVIEWER_A ?? 'my-MiniMax-M3.1-Flash';
    const reviewerB = process.env.REVIEWER_B ?? 'my-glm-5.3-flash';
    for (const [name, persona] of [
      [reviewerA, '对抗审查员，专门找提取结果的漏洞：垃圾值、误提取、UI 文案混入'],
      [reviewerB, '工程质量审查员，独立会话，专注代码健壮性与对原 post 形态的回归风险'],
    ] as const) {
      try {
        const rv = await reviewPatch(name, persona, { patch: newJs, report, replay: replayForReview });
        reviews.push(rv);
        console.log(`      [${rv.reviewer}] ${rv.verdict}${rv.issues.length ? `：${rv.issues[0].slice(0, 60)}` : ''}`);
      } catch (e) {
        reviews.push({ reviewer: name, verdict: 'REJECT', issues: [`审核调用失败: ${String(e instanceof Error ? e.message : e).slice(0, 100)}`] });
        console.log(`      [${name}] 审核调用失败`);
      }
    }
    allApproved = reviews.length > 0 && reviews.every((r) => r.verdict === 'APPROVE');
    // 评分：PASS_REVIEWED=3 > 有 APPROVE 的 REVIEW_FAILED=2 > 未审 PASS=1 > FAIL=0
    const score = !newJudge.pass ? 0 : allApproved ? 3 : reviews.some((r) => r.verdict === 'APPROVE') ? 2 : 1;
    const feedback = reviews.flatMap((r) => (r.verdict === 'REJECT' && !/^审核调用失败/.test(r.issues[0] ?? '') ? r.issues : []));
    if (score > bestScore) {
      bestScore = score;
      best = { newJs, newOut, newJudge, reviews, allApproved, round, feedback: feedback.slice(0, 3).map((i, n) => `${n + 1}. ${i}`).join('\n') };
    }
    if (allApproved) break;
  }
  // 采用最优轮产物
  if (best.newJs) {
    newJs = best.newJs;
    newOut = best.newOut;
    newJudge = best.newJudge;
    reviews = best.reviews;
    allApproved = best.allApproved;
    if (best.round > 1 || bestScore === 3) console.log(`      采用第 ${best.round} 轮产物（评分 ${bestScore}/3）`);
  }
  const finalVerdict = !newJudge.pass ? 'FAIL' : allApproved ? 'PASS_REVIEWED' : 'REVIEW_FAILED';

  console.log(`[6/7] 落盘 patch…`);
  const outDir = resolve(PATCH_DIR, taskId);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, 'repair.js'), newJs);
  const verdict: PatchVerdict = {
    taskId,
    url: meta.url,
    originalError: meta.error,
    oldReplay: oldJudge,
    newReplay: { ...newJudge, durationMs: newOut?.durationMs ?? 0 },
    reviews,
    verdict: finalVerdict,
    patchPath: `data/patches/${taskId}/repair.js`,
  };
  writeFileSync(resolve(outDir, 'verdict.json'), JSON.stringify(verdict, null, 1));
  // 失败队列状态流转：patched=重放过+AI 双审过，待人审合入；review_failed=重放过但审核不通过（意见在 verdict.json）
  try {
    const db = new Database(DB_PATH);
    db.prepare(`UPDATE extract_failure SET status = ?, replayed_at = ?, replay_of = ? WHERE target_url = ? AND status = 'open'`)
      .run(finalVerdict === 'PASS_REVIEWED' ? 'patched' : 'review_failed', Date.now(), taskId, meta.url);
    db.close();
  } catch (e) {
    console.log(`      (失败队列状态更新跳过: ${String(e).slice(0, 60)})`);
  }
  return verdict;
}

// CLI
const argv = process.argv.slice(2);
if (argv[0] === '--list') {
  const fails = readdirSync(resolve(ROOT, 'data', 'failures')).filter((d) =>
    existsSync(resolve(ROOT, 'data', 'failures', d, 'page.html')),
  );
  console.log(`可修复失败（有 page.html）: ${fails.length}`);
  for (const f of fails) {
    const meta = JSON.parse(readFileSync(resolve(ROOT, 'data', 'failures', f, 'snapshot.json'), 'utf-8')) as { error: string };
    console.log(`  ${f}  ${meta.error.slice(0, 60)}`);
  }
} else if (argv[0]) {
  const snapDir = resolve(argv[0]);
  const v = await repairOne(snapDir);
  console.log(`\n结论: ${v.verdict} → ${v.patchPath}`);
  process.exit(v.verdict === 'PASS_REVIEWED' ? 0 : 2);
} else {
  console.error('用法: npx tsx test/ai-repair.ts <快照目录> | --list');
  process.exit(1);
}
