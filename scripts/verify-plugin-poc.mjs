// POC 验收脚本（tmwvvmf7a）：同一 x/post 任务，内置实现 vs 插件实现 双通道对比。
// 在采集节点（119）上跑，连本机 Chrome CDP；独立进程，不碰生产 server。
// 用法（119，cmd）：
//   set MAGPIE_PLUGIN_LOADER=1&& node verify-plugin-poc.mjs "<serverRoot>" "<xUrl>" "<outDir>"
//   set MAGPIE_PLUGIN_LOADER=0&& node verify-plugin-poc.mjs --switch-off "<serverRoot>" "<xUrl>" "<outDir>"
//     ↑ 开关关闭形态独立进程验证（与主流程分开跑，避免进程内改 env 的模块常量问题）
// 输出：outDir/poc-result.json 与 outDir/poc-switchoff.json（结构化对比 + 两通道 task.log）
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const switchOffMode = args[0] === '--switch-off';
const serverRoot = resolve(switchOffMode ? args[1] : args[0]);
const xUrl = switchOffMode ? args[2] : args[1];
const outDir = resolve(switchOffMode ? args[3] : args[2]);

const dist = (m) => pathToFileURL(join(serverRoot, 'dist', 'extractors', m)).href;
const contract = pathToFileURL(join(serverRoot, 'node_modules', '@magpie-collector', 'contract', 'dist', 'index.js')).href;

const { xPost } = await import(dist('x.js'));
const { renderAndEval } = await import(dist('cdp.js'));
const { normalizeCount } = await import(dist('normalize.js'));
const { ExtractFailure } = await import(dist('types.js'));
const { validateEngineData } = await import(contract);
const pl = await import(dist('plugin-loader.js'));

const DATA_DIR = join(serverRoot, 'data'); // 插件目录 = data/scripts/

async function runChannel(name, extractor, logFile) {
  const workDir = join(outDir, name);
  mkdirSync(workDir, { recursive: true });
  const log = [];
  const t0 = Date.now();
  let result = null;
  let threw = null;
  try {
    result = await extractor.extract({
      taskId: `poc-${name}-${Date.now()}`,
      targetUrl: xUrl,
      workDir,
      dataDir: DATA_DIR,
      scriptVersion: `poc-${name}`,
      logger: (e) => log.push({ step: e.step, msg: e.msg }),
    });
  } catch (err) {
    threw = String(err instanceof Error ? err.message : err).slice(0, 200);
  }
  const durMs = Date.now() - t0;
  const schema = result && result.ok ? validateEngineData({ ok: true, data: result.data }, 'post') : null;
  const d = (result && result.ok && result.data) || {};
  return {
    channel: name,
    durMs,
    threw,
    extractOk: Boolean(result && result.ok),
    schemaValid: schema ? schema.ok : false,
    schemaIssues: schema && !schema.ok ? schema.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}:${i.message}`) : [],
    fields: {
      platformPostId: d.platformPostId ?? null,
      url: d.url ?? null,
      textHead: typeof d.text === 'string' ? d.text.slice(0, 60) : null,
      authorUsername: d.author?.username ?? null,
      likeCount: d.metrics?.likeCount ?? null,
      commentCount: d.metrics?.commentCount ?? null,
      repostCount: d.metrics?.repostCount ?? null,
      viewCount: d.metrics?.viewCount ?? null,
      publishedAt: d.publishedAt ?? null,
      images: d.media?.images?.length ?? null,
    },
    log,
    workDir,
  };
}

function diffFields(a, b) {
  const keys = Object.keys(a.fields);
  const diffs = [];
  for (const k of keys) {
    const av = JSON.stringify(a.fields[k]);
    const bv = JSON.stringify(b.fields[k]);
    if (av !== bv) diffs.push({ field: k, builtin: a.fields[k], plugin: b.fields[k] });
  }
  return diffs;
}

mkdirSync(outDir, { recursive: true });

if (switchOffMode) {
  // 开关关闭（无 MAGPIE_PLUGIN_LOADER env）→ 加载器必须返回 null（= 全量内置，生产默认形态）
  const r = await pl.loadPluginExtractor(DATA_DIR, 'x', 'post', undefined, 'poc-switchoff');
  const out = { mode: 'switch-off', pluginLoaderEnabled: pl.PLUGIN_LOADER_ENABLED, pluginResolved: r !== null, expected: 'pluginResolved=false（内置兜底生效）' };
  writeFileSync(join(outDir, 'poc-switchoff.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
  process.exit(0);
}

console.log(`[poc] serverRoot=${serverRoot}`);
console.log(`[poc] url=${xUrl}`);
console.log(`[poc] pluginLoaderEnabled=${pl.PLUGIN_LOADER_ENABLED}`);

// 通道 A：内置实现
const a = await runChannel('builtin', xPost);
console.log(`[poc] builtin: ok=${a.extractOk} schema=${a.schemaValid} ${a.durMs}ms threw=${a.threw ?? '-'}`);

// 通道 B：插件实现（经真实加载器：hash 校验 + 缓存 + 工厂注入）
pl.clearPluginCache();
const t0 = Date.now();
const plugin = await pl.loadPluginExtractor(DATA_DIR, 'x', 'post', (e) => console.log(`[poc][loader] ${e.step}: ${e.msg}`), 'poc-plugin-channel');
const loadMs = Date.now() - t0;
if (!plugin) {
  writeFileSync(join(outDir, 'poc-result.json'), JSON.stringify({ ok: false, reason: '插件未解析（检查 MAGPIE_PLUGIN_LOADER / registry hash）' }, null, 2));
  console.error('[poc] FAIL: plugin did not resolve');
  process.exit(1);
}
console.log(`[poc] plugin loaded in ${loadMs}ms platform=${plugin.platform} action=${plugin.action} kind=${plugin.kind}`);
const b = await runChannel('plugin', plugin);
console.log(`[poc] plugin: ok=${b.extractOk} schema=${b.schemaValid} ${b.durMs}ms threw=${b.threw ?? '-'}`);

// 对比
const diffs = a.extractOk && b.extractOk ? diffFields(a, b) : [];
// collectedAt 是采集时刻，两侧必然不同，不参与一致性判定（fields 里未收集）
const verdict = {
  ok: a.extractOk && b.extractOk && a.schemaValid && b.schemaValid && diffs.length === 0,
  builtin: a,
  plugin: b,
  diffs,
  conclusion: diffs.length === 0 ? '双通道核心字段完全一致' : `存在 ${diffs.length} 处字段差异（计数类字段因采集时刻不同可能有自然波动，见 diffs 明细）`,
};
writeFileSync(join(outDir, 'poc-result.json'), JSON.stringify(verdict, null, 2));
console.log(`[poc] VERDICT ok=${verdict.ok} diffs=${diffs.length}`);
console.log(`[poc] 下一步：开关关闭形态验证（独立进程）：
  set MAGPIE_PLUGIN_LOADER=0&& node ${process.argv[1]} --switch-off "${serverRoot}" "${xUrl}" "${outDir}"`);

process.exit(verdict.ok ? 0 : 2);
