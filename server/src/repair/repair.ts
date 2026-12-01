/**
 * AI 自动修复核心（从 test/ai-repair.ts 移植进 server，可编译进安装包）：
 *   失败快照(HTML) → 结构摘要 → LLM 产出新提取 JS → 离线重放验证 → 双 agent 互审 → patch 落盘
 *   PASS_REVIEWED 且源码环境（存在 facebook.ts）→ 自动写回 POST_INFO（git 可回滚）
 *
 * LLM 凭证：读 pi 的 ~/.pi/agent/models.json（REPAIR_PROVIDER 可换主链）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { replayOnSnapshot, loadPostInfoJs } from './replay.js';
import { summarizeHtml, renderSummary } from './structure.js';

const PATCH_DIR_NAME = 'patches';

interface ProviderCfg { baseUrl: string; apiKey: string; model: string }
function loadProviderByName(name: string): ProviderCfg {
  const modelsPath = resolve(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.pi', 'agent', 'models.json');
  const provs = JSON.parse(readFileSync(modelsPath, 'utf-8')) as { providers: Record<string, { baseUrl?: string; apiKey?: string; models?: Array<{ id?: string }> }> };
  const p = provs.providers?.[name];
  if (!p?.baseUrl || !p.apiKey) throw new Error(`provider ${name} 无 baseUrl/apiKey`);
  return { baseUrl: p.baseUrl.replace(/\/$/, ''), apiKey: p.apiKey, model: p.models?.[0]?.id ?? name };
}

async function chatOnce(cfg: ProviderCfg, prompt: string, timeoutMs = 360_000): Promise<string> {
  // 流式 SSE：推理模型非流式首字节可能超 undici headersTimeout → 流式秒回规避
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      accept: 'text/event-stream',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) magpie-repair/1.0',
    },
    body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: prompt }], temperature: 0.2, max_tokens: 32768, stream: true }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const sse = await res.text();
  let content = '';
  for (const line of sse.split('\n')) {
    const m = /^data:\s*(.+)$/.exec(line.trim());
    if (!m || m[1] === '[DONE]') continue;
    try {
      const j = JSON.parse(m[1] as string) as { choices?: Array<{ delta?: { content?: string } }> };
      content += j.choices?.[0]?.delta?.content ?? '';
    } catch { /* 非 JSON 行忽略 */ }
  }
  return content;
}

/** 生成主链 + 备链 fallback，语法预检防截断 */
async function askLLM(prompt: string): Promise<string> {
  const providerNames: string[] = [process.env.REPAIR_PROVIDER ?? 'my-glm-5.3-flash', 'my-MiniMax-M3.1-Flash'];
  let js = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const providerName = providerNames[Math.min((attempt - 1) >> 1, providerNames.length - 1)]!;
    const cfg = loadProviderByName(providerName);
    if (attempt > 1) await new Promise((r) => setTimeout(r, 15_000));
    let raw = '';
    try {
      raw = await chatOnce(cfg, attempt === 1 ? prompt : `${prompt}\n\n## 上次输出问题\n${js}\n请重新输出完整代码，不要截断。`);
    } catch (e) {
      js = `[${providerName}] 调用失败: ${String((e as Error).message).slice(0, 120)}`;
      continue;
    }
    const m = /```(?:js|javascript)?\s*\n([\s\S]*?)(?:```|$)/.exec(raw);
    js = (m ? m[1]! : raw).replace(/^\s*```(?:js|javascript)?\s*\n/, '').replace(/```\s*$/, '').trim();
    try {
      // eslint-disable-next-line no-new-func
      new Function(`return (\n${js}\n)`);
    } catch (e) {
      js = String((e as Error).message).slice(0, 200);
      continue;
    }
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

export interface ReviewResult { reviewer: string; verdict: 'APPROVE' | 'REJECT'; issues: string[] }
export interface PatchVerdict {
  taskId: string;
  url: string;
  originalError: string;
  oldReplay: { pass: boolean; authorName: string; msg: string };
  newReplay: { pass: boolean; authorName: string; msg: string; durationMs: number };
  reviews: ReviewResult[];
  verdict: 'PASS' | 'FAIL' | 'PASS_REVIEWED' | 'REVIEW_FAILED';
  patchPath: string;
  applied?: { at: number; backup: string; note: string };
}

const JUNK_VALUES = /^(facebook|log in|sign up|join|learn more|see more|ok|sure|同意|登录|注册)$/i;
const norm = (s: string): string => s.replace(/[\s\u00a0]+/g, '').toLowerCase().replace(/[.,!?。，！？]+$/, '');

function judge(r: Record<string, unknown> | undefined): { pass: boolean; authorName: string; msg: string } {
  const d = r ?? {};
  const authorName = String(d.authorName ?? '').trim();
  const rawMsg = String(d.msg ?? '').trim();
  const postTitle = String(d.postTitle ?? '').trim();
  const meaningfulOrEmpty = (v: string) => v === '' || (!JUNK_VALUES.test(v) && norm(v) !== norm(authorName));
  const secondary = [d.authorHref, d.authorAvatar, d.utime, d.timeAria, d.aria, d.postImgs].some((v) => {
    const s = String(Array.isArray(v) ? (v as unknown[]).join('') : (v ?? '')).trim();
    return Boolean(s) && s !== 'null';
  });
  const pass = Boolean(authorName) && !JUNK_VALUES.test(authorName) && meaningfulOrEmpty(rawMsg) && meaningfulOrEmpty(postTitle) && secondary;
  return { pass, authorName, msg: rawMsg || postTitle };
}

async function reviewPatch(reviewerName: string, persona: string, ctx: { patch: string; report: string; replay: Record<string, unknown> }): Promise<ReviewResult> {
  const cfg = loadProviderByName(reviewerName);
  const prompt = `你是${persona}。审查一个网页提取 JS 补丁（AI 生成，未上线）。

## 补丁源码\n${ctx.patch}\n
## 目标页面结构摘要\n${ctx.report}\n
## 补丁在快照页上的实际提取输出\n${JSON.stringify(ctx.replay, null, 1).slice(0, 1500)}\n
## 审查清单
1. 提取输出合理性：authorName 是否像真实作者名；msg/postTitle 是否为正文而非 UI 文案、非 authorName 复读、非数字计数
2. 代码健壮性：空值兜底、不会抛异常、querySelectorAll 结果为空时不崩溃
3. 兼容性：原 post 页（dialog/article 形态）逻辑是否被破坏（回归风险）
4. 误提取风险：选择器是否过宽（如取到页面导航/推荐位内容）

## 输出格式（严格遵守）
第一行只写 APPROVE 或 REJECT；之后每行一个问题（无问题则不写）。不要输出其他内容。`;
  const raw = await chatOnce(cfg, prompt, 360_000);
  const verdict = /^\s*(APPROVE|REJECT)/im.exec(raw)?.[1] === 'APPROVE' ? 'APPROVE' : 'REJECT';
  const issues = raw.split('\n').slice(1).map((l) => l.trim()).filter((l) => l && !/^```/.test(l)).slice(0, 8);
  return { reviewer: reviewerName.replace(/^my-/, ''), verdict, issues };
}

/** 修复单条失败（快照目录含 page.html + snapshot.json）。onLog 供 server 日志透传 */
export async function repairOne(dataDir: string, snapDir: string, onLog?: (line: string) => void): Promise<PatchVerdict> {
  const log = onLog ?? (() => {});
  const meta = JSON.parse(readFileSync(resolve(snapDir, 'snapshot.json'), 'utf-8')) as { url: string; error: string };
  const html = readFileSync(resolve(snapDir, 'page.html'), 'utf-8');
  const oldJs = loadPostInfoJs();
  const taskId = basename(snapDir);
  const patchDir = resolve(dataDir, PATCH_DIR_NAME);

  log(`[1/6] 基线重放（旧 JS）…`);
  const oldOut = await replayOnSnapshot(resolve(snapDir, 'page.html'), meta.url, oldJs);
  const oldJudge = judge(oldOut.result);
  log(`      旧 JS 复现失败: authorName=${oldJudge.authorName || '(空)'} → ${oldJudge.pass ? '竟然通过?!' : '确认失败 ✓'}`);

  log(`[2/6] 结构摘要…`);
  const report = renderSummary(summarizeHtml(html));

  const basePrompt = buildPrompt(meta, oldJs, report);
  let newJs = '';
  type ReplayOut = Awaited<ReturnType<typeof replayOnSnapshot>>;
  let newOut: ReplayOut | null = null;
  let newJudge = { pass: false, authorName: '', msg: '' };
  let reviews: ReviewResult[] = [];
  let allApproved = false;
  const MAX_ROUNDS = 2;
  let bestScore = -1;
  let best: { newJs: string; newOut: ReplayOut | null; newJudge: typeof newJudge; reviews: ReviewResult[]; allApproved: boolean; round: number; feedback: string } = { newJs: '', newOut: null, newJudge, reviews, allApproved, round: 0, feedback: '' };
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const prompt = round === 1 ? basePrompt : `${basePrompt}\n\n## 上一版补丁的审核意见（逐条修复后再输出完整 IIFE）\n${best.feedback}`;
    log(`[3/6] LLM 生成新提取 JS${round > 1 ? `（第 ${round} 轮）` : ''}…`);
    newJs = await askLLM(prompt);
    if (!newJs || newJs.length < 200) { log(`      生成失败（${newJs.length} 字节）`); break; }
    log(`      新 JS ${newJs.length} 字节`);

    log(`[4/6] 重放验证（新 JS）…`);
    newOut = await replayOnSnapshot(resolve(snapDir, 'page.html'), meta.url, newJs);
    newJudge = judge(newOut.result);
    log(`      新 JS: authorName="${newJudge.authorName.slice(0, 40)}" → ${newJudge.pass ? 'PASS ✓' : 'FAIL ✗'}`);
    if (!newJudge.pass) break;

    log(`[5/6] 双 agent 互审…`);
    reviews = [];
    const replayForReview = { authorName: newJudge.authorName, msg: newJudge.msg, postTitle: String(newOut.result?.postTitle ?? ''), docTitle: String(newOut.result?.docTitle ?? ''), pid: String(newOut.result?.pid ?? '') };
    for (const [name, persona] of [
      [process.env.REVIEWER_A ?? 'my-MiniMax-M3.1-Flash', '对抗审查员，专门找提取结果的漏洞：垃圾值、误提取、UI 文案混入'],
      [process.env.REVIEWER_B ?? 'my-glm-5.3-flash', '工程质量审查员，独立会话，专注代码健壮性与对原 post 形态的回归风险'],
    ] as const) {
      try {
        const rv = await reviewPatch(name, persona, { patch: newJs, report, replay: replayForReview });
        reviews.push(rv);
        log(`      [${rv.reviewer}] ${rv.verdict}${rv.issues.length ? `：${String(rv.issues[0]).slice(0, 60)}` : ''}`);
      } catch (e) {
        reviews.push({ reviewer: name.replace(/^my-/, ''), verdict: 'REJECT', issues: [`审核调用失败: ${String((e as Error).message).slice(0, 100)}`] });
      }
    }
    allApproved = reviews.length > 0 && reviews.every((r) => r.verdict === 'APPROVE');
    const score = !newJudge.pass ? 0 : allApproved ? 3 : reviews.some((r) => r.verdict === 'APPROVE') ? 2 : 1;
    const feedback = reviews.flatMap((r) => (r.verdict === 'REJECT' && !/^审核调用失败/.test(String(r.issues[0] ?? '')) ? r.issues : []));
    if (score > bestScore) {
      bestScore = score;
      best = { newJs, newOut, newJudge, reviews, allApproved, round, feedback: feedback.slice(0, 3).map((i, n) => `${n + 1}. ${i}`).join('\n') };
    }
    if (allApproved) break;
  }
  if (best.newJs) {
    newJs = best.newJs;
    newOut = best.newOut;
    newJudge = best.newJudge;
    reviews = best.reviews;
    allApproved = best.allApproved;
  }
  const finalVerdict: PatchVerdict['verdict'] = !newJudge.pass ? 'FAIL' : allApproved ? 'PASS_REVIEWED' : 'REVIEW_FAILED';

  log(`[6/6] 落盘 patch…`);
  const outDir = resolve(patchDir, taskId);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, 'repair.js'), newJs);
  const verdict: PatchVerdict = {
    taskId, url: meta.url, originalError: meta.error, oldReplay: oldJudge,
    newReplay: { ...newJudge, durationMs: newOut?.durationMs ?? 0 },
    reviews, verdict: finalVerdict, patchPath: `${PATCH_DIR_NAME}/${taskId}/repair.js`,
  };
  writeFileSync(resolve(outDir, 'verdict.json'), JSON.stringify(verdict, null, 1));
  return verdict;
}

/**
 * 应用 patch：把 repair.js 写回 facebook.ts 的 POST_INFO 模板（源码环境专属；
 * 安装版无源码，返回 ok:false + reason）。写回前备份原模板到 patch 目录。
 */
export function applyPatch(dataDir: string, taskId: string): { ok: boolean; reason?: string; backup?: string } {
  const fbPath = resolve(import.meta.dirname ?? '.', '..', '..', 'src', 'extractors', 'facebook.ts');
  // dev 编译产物在 server/dist/repair/repair.js → ../../.. = magpie-collector；tsx 直跑 src 时 = server → 再上一级
  const candidates = [fbPath, resolve(import.meta.dirname ?? '.', '..', '..', '..', 'src', 'extractors', 'facebook.ts')];
  const srcPath = candidates.find((p) => existsSync(p));
  if (!srcPath) return { ok: false, reason: '源码环境不可用（无 facebook.ts），请在开发机合入' };
  const patchFile = resolve(dataDir, PATCH_DIR_NAME, taskId, 'repair.js');
  if (!existsSync(patchFile)) return { ok: false, reason: 'patch 文件不存在' };
  const newJs = readFileSync(patchFile, 'utf-8').trim();
  const src = readFileSync(srcPath, 'utf-8');
  const start = src.indexOf('const POST_INFO = `');
  if (start < 0) return { ok: false, reason: 'facebook.ts 未找到 POST_INFO 锚点' };
  const bodyStart = start + 'const POST_INFO = `'.length;
  const lines = src.slice(bodyStart).split('\n');
  const endLine = lines.findIndex((l) => l.trim() === '})()`;');
  if (endLine < 0) return { ok: false, reason: 'POST_INFO 结束锚点未找到' };
  // 还原为源码形态：${ 转回 \${（repair.js 是还原态），并保留尾部结构行
  const escapedJs = newJs.replace(/\$\{/g, '\\${');
  const before = lines.slice(0, endLine).join('\n');
  const after = lines.slice(endLine).join('\n');
  const backup = resolve(dataDir, PATCH_DIR_NAME, taskId, 'post-info.backup.js');
  writeFileSync(backup, before);
  const next = src.slice(0, bodyStart) + escapedJs + '\n' + after;
  writeFileSync(srcPath, next);
  writeFileSync(resolve(dataDir, PATCH_DIR_NAME, taskId, 'applied.json'), JSON.stringify({ at: Date.now(), backup: `${PATCH_DIR_NAME}/${taskId}/post-info.backup.js`, source: srcPath }, null, 1));
  return { ok: true, backup: `${PATCH_DIR_NAME}/${taskId}/post-info.backup.js` };
}
