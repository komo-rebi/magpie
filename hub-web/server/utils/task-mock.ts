/**
 * 任务产物/日志 mock 生成器（2026-11-25）
 *
 * 背景：M2（tasks.script_version + task_artifacts 表 + artifacts/log 接口）未就绪，
 * 按 M3 契约先在 hub-web 代理层兜底 mock；M2 上线后 hub 返回 200/带真值时自动让路，零改动切换。
 *
 * 确定性：所有 mock 值从 task_id 派生（同任务多次请求结果一致），不是每次随机。
 */

/** 字符串 → 32bit hash（FNV-1a） */
function fnv1a(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** 确定性伪随机序列（mulberry32） */
function rng(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hex(n: number, len: number): string {
  return n.toString(16).padStart(len, '0').slice(-len)
}

/** mock 脚本版本：40 位 hex（形如 git full commit），前 8 位即短哈希 */
export function mockScriptVersion(taskId: string): string {
  return (hex(fnv1a(taskId), 8) + hex(fnv1a(taskId + '::v'), 8) + hex(fnv1a(taskId + '::x'), 8) + hex(fnv1a(taskId + '::y'), 8) + hex(fnv1a(taskId + '::z'), 8))
}

/** mock 产物摘要（列表行图标用） */
export function mockArtifactsHint(taskId: string, status?: string): { log: boolean; screenshot: boolean; result: boolean } {
  const r = rng(fnv1a(taskId + '::hint'))
  const isFailed = status === 'failed' || status === 'timeout'
  return {
    log: true, // 节点每次执行都留日志
    screenshot: isFailed ? r() > 0.15 : r() > 0.35, // 失败任务大概率有现场截图
    result: !isFailed
  }
}

export interface MockArtifact {
  id: string
  kind: 'result' | 'log' | 'screenshot' | 'media'
  url: string
  size: number
  created_at: number
}

const SHOT_COLORS = [
  { bar: '#3b5998', accent: '#1877f2', label: 'facebook.com/groups/1402…/posts' },
  { bar: '#15202b', accent: '#1d9bf0', label: 'x.com/search?q=%23trend' },
  { bar: '#0f0b0e', accent: '#e1306c', label: 'instagram.com/explore/tags' }
]

/** mock 截图 url（本地静态 SVG，按任务确定性选色） */
function shotUrl(taskId: string, idx: number): string {
  const c = SHOT_COLORS[fnv1a(taskId + idx) % SHOT_COLORS.length]
  return `/mock-shots/shot-${c.bar.slice(1)}.svg`
}

/** mock artifacts 数组 */
export function mockArtifacts(taskId: string, opts: { status?: string; completedAt?: number | null; submittedAt?: number } = {}): MockArtifact[] {
  const hint = mockArtifactsHint(taskId, opts.status)
  const base = opts.completedAt ?? opts.submittedAt ?? Date.now()
  const r = rng(fnv1a(taskId + '::arts'))
  const arts: MockArtifact[] = []
  if (hint.screenshot) {
    const shots = 1 + Math.floor(r() * 3) // 1~3 张
    for (let i = 0; i < shots; i++) {
      arts.push({
        id: `${taskId}-shot-${i}`,
        kind: 'screenshot',
        url: shotUrl(taskId, i),
        size: 120_000 + Math.floor(r() * 800_000),
        created_at: base + i * 7000
      })
    }
  }
  arts.push({ id: `${taskId}-log`, kind: 'log', url: `/api/tasks/${taskId}/log`, size: 4000 + Math.floor(r() * 60_000), created_at: base + 3000 })
  if (hint.result) {
    arts.push({ id: `${taskId}-result`, kind: 'result', url: '#', size: 2000 + Math.floor(r() * 40_000), created_at: base + 5000 })
  }
  return arts
}

const pad = (n: number) => String(n).padStart(2, '0')
function ts(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

/**
 * mock 执行日志。失败任务带 ERROR + stack trace，成功任务为进度日志。
 * total_lines 为全量行数；tail 参数截尾时 truncated=true。
 */
export function mockLog(taskId: string, opts: { status?: string; platform?: string; targetUrl?: string; errorCode?: string; errorMessage?: string; completedAt?: number | null; submittedAt?: number } = {}, tail = 500): { text: string; truncated: boolean; total_lines: number } {
  const platform = opts.platform ?? 'facebook'
  const target = opts.targetUrl ?? 'https://example.com'
  const start = new Date(opts.submittedAt ?? Date.now())
  const t = (offsetSec: number) => ts(new Date(start.getTime() + offsetSec * 1000))
  const isFailed = opts.status === 'failed' || opts.status === 'timeout'
  const r = rng(fnv1a(taskId + '::log'))

  const lines: string[] = []
  const push = (s: string) => lines.push(s)

  push(`[MOCK] 本任务节点尚未上报日志，以下为演示数据（节点上报链路就绪后自动显示真实日志）`)
  push(`[INFO] ${t(0)} [task:${taskId}] ===== 任务开始 =====`)
  push(`[INFO] ${t(0)} [task] platform=${platform} action=post target=${target}`)
  push(`[INFO] ${t(0)} [task] script_version=${mockScriptVersion(taskId).slice(0, 8)} engine=chrome-cdp`)
  push(`[INFO] ${t(1)} [browser] 启动浏览器 CDP 端口 9222 … ok (pid ${1000 + Math.floor(r() * 9000)})`)
  push(`[DEBUG] ${t(1)} [browser] launch args: --headless=new --disable-blink-features=AutomationControlled --window-size=1280,800`)
  push(`[INFO] ${t(2)} [browser] 复用已登录 profile（cookies ${3 + Math.floor(r() * 12)} 条）`)
  push(`[DEBUG] ${t(2)} [browser] storage state: localStorage ${20 + Math.floor(r() * 60)} keys / sessionStorage ${2 + Math.floor(r() * 8)} keys`)
  push(`[INFO] ${t(3)} [page] navigate → ${target}`)
  push(`[DEBUG] ${t(3)} [page] HTTP 200 · server=${platform === 'x' ? 'tsa_b' : 'proxy'} · ttfb ${180 + Math.floor(r() * 600)}ms`)
  push(`[INFO] ${t(4 + Math.floor(r() * 3))} [page] domContentLoaded, readyState=complete`)
  push(`[INFO] ${t(6)} [page] 页面高度 ${4000 + Math.floor(r() * 6000)}px，开始滚动加载`)
  const scrolls = 6 + Math.floor(r() * 5)
  for (let i = 0; i < scrolls; i++) {
    push(`[DEBUG] ${t(7 + i)} [page] scroll round=${i + 1} items=${8 * (i + 1) + Math.floor(r() * 5)} height=${4000 + i * 800 + Math.floor(r() * 400)}px`)
    if (i === 2) push(`[WARN] ${t(7 + i)} [page] 懒加载图片占位 ${2 + Math.floor(r() * 6)} 个，等待 1.2s`)
  }
  if (isFailed) {
    const code = opts.errorCode ?? 'EXTRACT_ERROR'
    push(`[WARN] ${t(9)} [page] 检测到弹窗/遮罩，尝试关闭 … 已处理`)
    push(`[INFO] ${t(10)} [extract] 注入提取脚本 …`)
    push(`[ERROR] ${t(11)} [extract] ${code}: ${opts.errorMessage ?? 'extract failed: root node not found (selector .feed post-list empty after 4 retries)'}`)
    push(`[ERROR] ${t(11)} [extract] stack:`)
    push('    at extractPosts (chrome-extension://magpie/extractors/reddit.js:142:19)')
    push('    at async HTMLDocument.<anonymous> (chrome-extension://magpie/inject.js:88:24)')
    push('    at async runExtractor (chrome-extension://magpie/inject.js:61:12)')
    push('    at async CDP.eval (node:internal/clients/cdp:204:9)')
    push('Caused by: TimeoutError: waiting for selector "[data-testid=post-container]" failed: 8000ms exceeded')
    push('    at Frame.waitForSelector (node:internal/frames/frame.ts:812:15)')
    push(`[ERROR] ${t(11)} [task] 任务失败，错误码=${code}`)
    push(`[WARN] ${t(12)} [shot] 保存现场截图 screenshot://tasks/${taskId}/shot-0 (1280x800 jpeg)`)
    push(`[INFO] ${t(12)} [task] ===== 任务结束（FAILED，耗时 ${30 + Math.floor(r() * 90)}s） =====`)
  } else {
    push(`[INFO] ${t(9)} [extract] 注入提取脚本 …`)
    push(`[INFO] ${t(10)} [extract] 解析帖子 ${20 + Math.floor(r() * 60)} 条（含媒体 ${4 + Math.floor(r() * 20)} 个）`)
    for (let i = 0; i < 5; i++) {
      push(`[DEBUG] ${t(11)} [extract] sample: id=mppost_${1000 + Math.floor(r() * 9000)} author=user_${i} metrics=(likes:${5 + Math.floor(r() * 400)})`)
    }
    push(`[INFO] ${t(12)} [ingest] 上报结果 → hub /ingest (bytes ${3000 + Math.floor(r() * 30000)}) … 200 OK`)
    push(`[INFO] ${t(13)} [shot] 保存页面截图 screenshot://tasks/${taskId}/shot-0 (1280x800 jpeg)`)
    push(`[INFO] ${t(13)} [task] ===== 任务结束（SUCCEEDED，耗时 ${20 + Math.floor(r() * 60)}s） =====`)
  }

  const total = lines.length
  if (tail > 0 && total > tail) {
    return { text: lines.slice(total - tail).join('\n'), truncated: true, total_lines: total }
  }
  return { text: lines.join('\n'), truncated: false, total_lines: total }
}
