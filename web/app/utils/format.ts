const timeFmt = new Intl.DateTimeFormat('zh-CN', {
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

/** 任务耗时：completedAt - startedAt（未开始/未完成返回 —） */
export function fmtDuration(startedAt: number | null | undefined, completedAt: number | null | undefined): string {
  if (!startedAt || !completedAt) return '—'
  const s = Math.round((completedAt - startedAt) / 1000)
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m${s % 60}s`
}

export function shortId(taskId: string): string {
  // tsk_<ms>_<rand6> → 取后缀便于辨识
  const idx = taskId.lastIndexOf('_')
  return idx > 0 ? taskId.slice(idx + 1) : taskId
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
