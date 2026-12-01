import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { resolve } from 'node:path';
import type { CdpBrowser } from './browser.js';

/**
 * 引擎自定义工具：browser_*（agent 唯一的浏览器操作面）。
 * 通过 createAgentSession({ customTools }) 注入，随引擎进程内实现（playwright CDP）。
 * 截图等过程留档统一落 workDir。
 */
export function createBrowserTools(
  browser: CdpBrowser,
  workDir: string,
  log: (msg: string) => void,
): ToolDefinition<any>[] {
  const NavigateParams = Type.Object({
    url: Type.String({ description: '完整 URL，含 https://' }),
  });
  const FilenameParams = Type.Object({
    filename: Type.Optional(
      Type.String({ description: '文件名（存于任务 raw 目录），默认 page.png' }),
    ),
  });
  const JsParams = Type.Object({
    js: Type.String({ description: '函数字符串 "()" => {...}' }),
  });

  const navigate: ToolDefinition<typeof NavigateParams> = {
    name: 'browser_navigate',
    label: '打开页面',
    description:
      '在专用 Chrome 中打开 URL（新标签页），等待页面加载完成。返回 {title, url}。采集任务必须先调用本工具。',
    parameters: NavigateParams,
    execute: async (_id, params, signal) => {
      log(`navigate: ${params.url}`);
      const result = await browser.navigate(params.url, signal);
      return {
        content: [{ type: 'text', text: `已打开: ${result.title}\n最终URL: ${result.url}` }],
        details: result,
      };
    },
  };

  const SnapshotParams = Type.Object({});

  const snapshot: ToolDefinition<typeof SnapshotParams> = {
    name: 'browser_snapshot',
    label: '页面结构快照',
    description:
      '获取当前页面的无障碍结构快照（文本树，含可交互元素与文本）。用于了解页面结构与定位数据区域。输出可能被截断，优先用 browser_evaluate 精确提取。',
    parameters: SnapshotParams,
    execute: async () => {
      const text = await browser.snapshot();
      log(`snapshot: ${text.length} chars`);
      return { content: [{ type: 'text', text }], details: { length: text.length } };
    },
  };

  const evaluate: ToolDefinition<typeof JsParams> = {
    name: 'browser_evaluate',
    label: '执行页面 JS',
    description:
      '在当前页面执行 JavaScript 并返回 JSON 结果。传一个函数字符串，如 "() => document.title" 或 "() => Array.from(document.querySelectorAll(...)).map(...)"。结果超过 50KB 会被截断，建议提取精简字段。',
    parameters: JsParams,
    execute: async (_id, params, signal) => {
      log(`evaluate: ${params.js.slice(0, 80)}`);
      try {
        const result = await browser.evaluate(params.js, signal);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 1) ?? 'undefined' }],
          details: { error: false },
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `执行失败: ${String(err).slice(0, 500)}` }],
          details: { error: true },
        };
      }
    },
  };

  const screenshot: ToolDefinition<typeof FilenameParams> = {
    name: 'browser_screenshot',
    label: '页面截图',
    description: '对当前页面截图并保存到任务留档目录。每个采集任务至少截一张。',
    parameters: FilenameParams,
    execute: async (_id, params) => {
      const name = params.filename && params.filename.length > 0 ? params.filename : 'page.png';
      const safe = name.replace(/[^\w.-]/g, '_');
      const path = resolve(workDir, safe);
      await browser.screenshot(path);
      log(`screenshot: ${safe}`);
      return {
        content: [{ type: 'text', text: `截图已保存: ${path}` }],
        details: { path },
      };
    },
  };

  return [navigate, snapshot, evaluate, screenshot] as ToolDefinition<any>[];
}
