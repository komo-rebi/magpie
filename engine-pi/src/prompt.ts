import { jsonSchemaForAction, type Task } from '@magpie-collector/contract';

/**
 * 任务 prompt：任务参数 + 产出契约（JSON Schema）+ 硬性要求。
 * 提取细节在 SKILL.md 里（可热更），这里只写协议。
 */
export function buildTaskPrompt(task: Task, workDir: string, resultFile: string): string {
  const schema = JSON.stringify(jsonSchemaForAction(task.action), null, 1);
  return `你是采集引擎的执行代理。完成以下采集任务：

## 任务
- 平台: ${task.platform}
- 动作: ${task.action}（${actionLabel(task.action)}）
- 目标 URL: ${task.target.url}

## 执行要求
1. 先用 browser_navigate 打开目标 URL。
2. 按 collect-${task.platform}-${task.action} skill 的提取规则采集数据（browser_snapshot 了解结构，browser_evaluate 提取字段）。
3. 至少用 browser_screenshot 截图 1 张（截图自动存入 ${workDir}）。
4. 将**纯数据对象**（不含 ok/error 包装）用 write 工具写入：${resultFile}
   - 必须符合下方 JSON Schema；未采集到的字段省略或 null，不要编造。
   - 相对时间（如 "3h"、"45 分钟"）按当前时间换算为毫秒时间戳；"1.2K" 类计数归一为整数。
   - **若页面包含视频（reel/watch/live/任何 video），必须在 extra 里写 "needsVideoDownload": true**，并把视频封面图 URL 写入 extra.videoCoverUrl（引擎会自动下载视频源文件）。
5. 写完文件后结束回复，不需要输出 JSON 正文。

## 失败时的输出（也写 ${resultFile}）
- 登录墙/跳转登录页: {"error":{"code":"LOGIN_REQUIRED","message":"..."}}
- 页面不存在/删除: {"error":{"code":"NOT_FOUND","message":"..."}}
- 页面结构与 skill 描述差异过大无法提取: {"error":{"code":"PLATFORM_CHANGED","platformChanged":true,"message":"..."}}
- 其他: {"error":{"code":"EXTRACT_FAILED","message":"..."}}

## 产出 JSON Schema（目标 URL 数据需符合）
\`\`\`
${schema}
\`\`\`
`;
}

function actionLabel(action: Task['action']): string {
  switch (action) {
    case 'account':
      return '账号/主页资料';
    case 'group':
      return '群组信息';
    case 'post':
      return '帖子内容';
  }
}
