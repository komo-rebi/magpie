const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
})

const timeFmtFull = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
})

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '—'
  return timeFmt.format(new Date(ms))
}

export function fmtTimeFull(ms: number | null | undefined): string {
  if (!ms) return '—'
  return timeFmtFull.format(new Date(ms))
}

/** 距今多久（心跳/最近更新用） */
export function timeAgo(ms: number | null | undefined): string {
  if (!ms) return '—'
  const s = Math.round((Date.now() - ms) / 1000)
  if (s < 0) return '刚刚'
  if (s < 60) return `${s} 秒前`
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`
  return `${Math.floor(s / 86400)} 天前`
}

/** 倒计时/剩余（下次执行用） */
export function timeUntil(ms: number | null | undefined): string {
  if (!ms) return '—'
  const s = Math.round((ms - Date.now()) / 1000)
  if (s <= 0) return '到点待扫'
  if (s < 3600) return `${Math.ceil(s / 60)} 分钟后`
  if (s < 86400) return `${Math.floor(s / 3600)} 小时后`
  return `${Math.floor(s / 86400)} 天后`
}

export function fmtInterval(ms: number): string {
  const m = ms / 60_000
  if (m < 60) return `${m} 分钟`
  const h = m / 60
  if (h < 24) return `${h % 1 === 0 ? h : h.toFixed(1)} 小时`
  return `${ms / 86_400_000 % 1 === 0 ? ms / 86_400_000 : (ms / 86_400_000).toFixed(1)} 天`
}

export function fmtDuration(from: number | null | undefined, to: number | null | undefined): string {
  if (!from || !to) return '—'
  const s = Math.round((to - from) / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
}

/** hub 任务 id 形如 fb-post-20261109-142521-h1-3s67 → 尾段 3s67 太短，取日期段+尾段 */
export function shortTaskId(id: string): string {
  const parts = id.split('-')
  if (parts.length >= 6) return `${parts[2]}-${parts[parts.length - 1]}`
  return id.length > 24 ? `${id.slice(0, 24)}…` : id
}

/** 产物时间兼容：>1e12 视为毫秒，否则秒 → 毫秒（M2 契约未定单位） */
export function toMs(v: number | null | undefined): number | null {
  if (!v) return null
  return v > 1e12 ? v : v * 1000
}

/** 字节 → 人类可读（产物大小） */
export function fmtSize(bytes: number | null | undefined): string {
  if (!bytes && bytes !== 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
