/** 互动文本归一："1.2万"→12000、"3.4K"→3400、"12,345"→12345、"30.6 million"→30600000 */
export function normalizeCount(v: string | null | undefined): number | null {
  if (!v) return null;
  const s = v.replace(/,/g, '');
  const m = /([\d.]+)\s*(subscribers|million|billion|thousand|[KMB万千万])?/i.exec(s);
  if (!m) return null;
  let n = parseFloat(m[1] ?? '');
  if (Number.isNaN(n)) return null;
  const u = (m[2] ?? '').toLowerCase();
  if (u === 'k' || u === '千' || u === 'thousand') n *= 1e3;
  if (u === 'm' || u === '万' || u === 'million') n *= 1e6;
  if (u === 'b' || u === '亿' || u === 'billion') n *= 1e9;
  return Math.round(n) || null;
}

/** 从 aria-label 混合文本里按关键词提取互动量 */
export function extractCountsFromAria(
  aria: string,
  keys: Array<{ key: string; patterns: RegExp[] }>,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const { key, patterns } of keys) {
    let val: number | null = null;
    for (const p of patterns) {
      const m = p.exec(aria);
      if (m?.[1]) {
        val = normalizeCount(m[1]);
        break;
      }
    }
    out[key] = val;
  }
  return out;
}
