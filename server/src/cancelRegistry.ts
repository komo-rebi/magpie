/**
 * running 任务取消通道：scheduler 派发时注册 AbortController，cancel API 触发 abort。
 * 进程内单例（server 与 scheduler 同进程）；任务结束（无论成败）自动注销。
 * 取消后：cancel 路由先 CAS running→canceled 再 abort，applyResult 里所有 CAS
 * 因状态已非 running 而失败 → 引擎返回不会覆盖终态。
 */
const registry = new Map<string, AbortController>();

export function registerAbort(taskId: string, controller: AbortController): void {
  registry.set(taskId, controller);
}

export function unregisterAbort(taskId: string): void {
  registry.delete(taskId);
}

/** 取消 running 任务：返回是否成功发出 abort 信号 */
export function abortRunning(taskId: string): boolean {
  const c = registry.get(taskId);
  if (!c) return false;
  try {
    c.abort(new Error('cancelled by user'));
  } catch {
    /* 已 abort 过 */
  }
  registry.delete(taskId);
  return true;
}

export function runningTaskIds(): string[] {
  return [...registry.keys()];
}
