/**
 * HTML 结构摘要器（Phase 2）：把失败快照的完整 DOM 压缩成 LLM 可消化的结构报告（~4KB）。
 * 工程化人工诊断路径：容器计数 → og/title → aria-label 特征 → 文本块 → 作者/链接候选 → 交互计数形态。
 */
import { readFileSync } from 'node:fs';

interface Summary {
  title: string;
  ogMeta: string[];
  roleCounts: Record<string, number>;
  ariaFeatures: string[];
  textBlocks: string[];
  authorCandidates: string[];
  interactionSamples: string[];
  counts: Record<string, number>;
}

/** 粗去 HTML 标签取文本 */
function textOf(s: string): string {
  return s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

export function summarizeHtml(html: string): Summary {
  const summary: Summary = {
    title: (/<title[^>]*>([^<]*)<\/title>/.exec(html)?.[1] ?? '').trim(),
    ogMeta: [],
    roleCounts: {},
    ariaFeatures: [],
    textBlocks: [],
    authorCandidates: [],
    interactionSamples: [],
    counts: {},
  };

  // og meta
  for (const m of html.matchAll(/property="(og:[\w:]+)"[^>]*content="([^"]{0,120})"/g)) {
    summary.ogMeta.push(`${m[1]}=${m[2]}`);
  }

  // role 计数
  for (const m of html.matchAll(/role="([a-z-]+)"/g)) {
    summary.roleCounts[m[1]] = (summary.roleCounts[m[1]] ?? 0) + 1;
  }

  // aria-label 特征：作者（owner profile）、互动（reactions/comments/shares）、时间
  const ariaSeen = new Set<string>();
  for (const m of html.matchAll(/aria-label="([^"]{3,120})"/g)) {
    const v = m[1];
    if (ariaSeen.has(v)) continue;
    ariaSeen.add(v);
    if (/owner profile|关注|Follow/i.test(v)) summary.authorCandidates.push(v);
    else if (/reaction|comment|share|赞|评论|分享/i.test(v) && /\d/.test(v)) summary.interactionSamples.push(v);
    else if (/(20\d\d).*(AM|PM|at|点)/i.test(v)) summary.interactionSamples.push(`[时间] ${v}`);
  }

  // dir=auto 文本块（FB 正文通用标记）
  const textSeen = new Set<string>();
  for (const m of html.matchAll(/dir="auto"[^>]*>([^<]{15,200})</g)) {
    const t = m[1].trim();
    if (t && !textSeen.has(t) && !/^[\d\s.,KMB万亿]+$/.test(t)) {
      textSeen.add(t);
      summary.textBlocks.push(t.slice(0, 120));
    }
    if (summary.textBlocks.length >= 8) break;
  }

  // 作者链接候选（href + 内文本）
  const linkSeen = new Set<string>();
  for (const m of html.matchAll(/<a[^>]+href="([^"]*(?:profile\.php|\/user\/|\/pages\/)[^"]*)"[^>]*>([\s\S]{0,120}?)<\/a>/g)) {
    const t = textOf(m[2]).slice(0, 40);
    if (t && !linkSeen.has(m[1])) {
      linkSeen.add(m[1]);
      summary.authorCandidates.push(`href=${m[1].slice(0, 60)} → "${t}"`);
    }
    if (summary.authorCandidates.length >= 10) break;
  }

  // 结构计数
  summary.counts = {
    video: (html.match(/<video/g) ?? []).length,
    scontentImg: (html.match(/scontent/g) ?? []).length,
    h2: (html.match(/<h2/g) ?? []).length,
    dialog: (html.match(/role="dialog"/g) ?? []).length,
    article: (html.match(/role="article"/g) ?? []).length,
    adPreviewMsg: (html.match(/data-ad-preview="message"/g) ?? []).length,
  };

  return summary;
}

export function renderSummary(s: Summary): string {
  const lines = [
    `# 失败页面结构摘要`,
    `title: ${s.title || '(无)'}`,
    `og meta (${s.ogMeta.length}): ${s.ogMeta.slice(0, 6).join(' | ') || '无'}`,
    `结构计数: ${JSON.stringify(s.counts)}`,
    `role 分布: ${JSON.stringify(s.roleCounts)}`,
    ``,
    `## 作者候选（aria/href）`,
    ...(s.authorCandidates.slice(0, 10).map((x) => `- ${x}`) || ['(无)']),
    ``,
    `## 互动/时间样本`,
    ...(s.interactionSamples.slice(0, 8).map((x) => `- ${x}`) || ['(无)']),
    ``,
    `## 文本块（dir=auto）`,
    ...(s.textBlocks.slice(0, 8).map((x) => `- ${x}`) || ['(无)']),
  ];
  return lines.join('\n');
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename ?? '')) {
  const html = readFileSync(process.argv[2], 'utf-8');
  const s = summarizeHtml(html);
  const out = renderSummary(s);
  console.log(out);
  console.log(`\n[摘要 ${out.length} 字节 / 原始 ${html.length} 字节，压缩 ${Math.round(html.length / out.length)}x]`);
}
import { resolve } from 'node:path';
