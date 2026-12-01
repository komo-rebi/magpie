import type { Action, Platform } from '@magpie-collector/contract';

/** 提取结果：ok=false 时 error 必填；失败现场（HTML/截图）由框架统一捕获 */
export interface ExtractResult {
  ok: boolean;
  /** 提取的原始数据（经 action schema 校验后入 result.json） */
  data?: unknown;
  error?: { code: string; message: string };
  /** 供失败分析的数据源标记（如 reddit .json / og meta） */
  source?: string;
}

export interface ExtractContext {
  taskId: string;
  targetUrl: string;
  workDir: string;
  /** data 目录（cookie 导出/快照落盘用） */
  dataDir: string;
  /** 提取器版本（manifest），失败记录关联 */
  scriptVersion: string;
  signal?: AbortSignal;
}

export type ExtractKind = 'http' | 'cdp';

export interface DeterministicExtractor {
  platform: Platform;
  action: Action;
  kind: ExtractKind;
  extract(ctx: ExtractContext): Promise<ExtractResult>;
}

export class ExtractFailure extends Error {
  /** 失败现场 HTML/响应体（AI 修复闭环的数据源，随快照落盘） */
  html?: string;
  constructor(
    public code: string,
    message: string,
    html?: string,
  ) {
    super(message);
    this.html = html;
  }
}
