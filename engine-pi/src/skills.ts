import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  getAgentDir,
  type Skill,
} from '@earendil-works/pi-coding-agent';
import type { Action, Platform } from '@magpie-collector/contract';

/**
 * 采集 skill 加载：magpie-collector/skills/<platform>/<action>/SKILL.md
 * 每任务会话只注入当前动作对应的 skill（skillsOverride 替换全部发现结果）。
 */
export function loadSkill(skillsRoot: string, platform: Platform, action: Action): Skill {
  const skillMd = join(skillsRoot, platform, action, 'SKILL.md');
  const content = readFileSync(skillMd, 'utf-8'); // 缺文件直接抛错：任务配置错误
  const description =
    /^description:\s*(.+)$/m.exec(content)?.[1] ?? `Collect ${action} from ${platform}`;

  return {
    name: `collect-${platform}-${action}`,
    description,
    filePath: skillMd,
    baseDir: dirname(skillMd),
    sourceInfo: createSyntheticSourceInfo(skillMd, { source: 'sdk' }),
    disableModelInvocation: false,
  };
}

export function createResourceLoader(opts: {
  engineCwd: string;
  skill: Skill;
}): DefaultResourceLoader {
  const loader = new DefaultResourceLoader({
    cwd: opts.engineCwd,
    agentDir: getAgentDir(),
    // 采集 agent 完全隔离：不加载用户全局扩展/模板/主题/上下文
    // （browser_* 工具经 createAgentSession({ customTools }) 进程内注入）
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    skillsOverride: () => ({
      // 单任务会话：只注入本动作的采集 skill
      skills: [opts.skill],
      diagnostics: [],
    }),
  });
  return loader;
}

export function skillBaseName(skillMd: string): string {
  return basename(skillMd);
}
