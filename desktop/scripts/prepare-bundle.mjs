#!/usr/bin/env node
// 组装 server-bundle（NSIS 兼容的实体化依赖树）
//
// 背景：NSIS File /r 会丢弃 .pnpm dot 目录、深层 symlink dereference 不完整，
// 导致 pnpm deploy 产物安装后 ERR_MODULE_NOT_FOUND。改为：
//   1) pnpm deploy --legacy 只取 dist/drizzle/package.json
//   2) workspace 包（contract/engine-pi）以 file:vendor 引用实体拷贝
//   3) bundle 内 npm install --omit=dev 产 flat node_modules（无 symlink 无 dot 目录）
//   4) better-sqlite3 二进制从源 node_modules 拷贝兜底（postinstall 可能被忽略/网络失败）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DESKTOP = path.resolve(import.meta.dirname, '..');
const ROOT = path.resolve(DESKTOP, '..');
const B = path.join(DESKTOP, 'build', 'server-bundle');
const ok = (m) => console.log('✓ ' + m);

// 1) pnpm deploy 产出 dist / drizzle / package.json
fs.rmSync(B, { recursive: true, force: true });
const r1 = spawnSync('pnpm', ['--filter', '@magpie-collector/server', 'deploy', '--prod', '--legacy', B], {
  cwd: ROOT, stdio: 'inherit', shell: true,
});
if (!fs.existsSync(path.join(B, 'dist', 'index.js'))) {
  console.error('✗ deploy 未产出 dist');
  process.exit(1);
}
ok('deploy 产物就绪');

// 2) workspace 包实体拷贝为 vendor + 改写 package.json
const vendor = path.join(B, 'vendor', '@magpie-collector');
fs.rmSync(path.join(B, 'node_modules'), { recursive: true, force: true });
fs.mkdirSync(vendor, { recursive: true });
for (const name of ['contract', 'engine-pi']) {
  const src = path.join(ROOT, name);
  const dst = path.join(vendor, name);
  fs.cpSync(path.join(src, 'package.json'), path.join(dst, 'package.json'));
  fs.cpSync(path.join(src, 'dist'), path.join(dst, 'dist'), { recursive: true });
}
const pkg = JSON.parse(fs.readFileSync(path.join(B, 'package.json'), 'utf8'));
pkg.dependencies['@magpie-collector/contract'] = 'file:vendor/@magpie-collector/contract';
pkg.dependencies['@magpie-collector/engine-pi'] = 'file:vendor/@magpie-collector/engine-pi';
fs.writeFileSync(path.join(B, 'package.json'), JSON.stringify(pkg, null, 2));
// engine-pi 自身也依赖 contract（workspace 协议）→ 同步改写为包内相对 file:
const epPkgPath = path.join(vendor, 'engine-pi', 'package.json');
const epPkg = JSON.parse(fs.readFileSync(epPkgPath, 'utf8'));
if (epPkg.dependencies?.['@magpie-collector/contract']?.startsWith('workspace:')) {
  epPkg.dependencies['@magpie-collector/contract'] = 'file:../contract';
  fs.writeFileSync(epPkgPath, JSON.stringify(epPkg, null, 2));
}
ok('vendor 实体化 + workspace 协议改写');

// 3) npm 实体安装（flat 布局）
const r2 = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], {
  cwd: B, stdio: 'inherit', shell: true,
});
if (r2.status !== 0) {
  console.error('✗ npm install 失败');
  process.exit(1);
}
if (!fs.existsSync(path.join(B, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'))) {
  console.error('✗ pi-coding-agent 缺失（依赖树不完整）');
  process.exit(1);
}
ok('npm flat 安装完成（含 pi-coding-agent 全依赖树）');

// 4) better-sqlite3 原生二进制兜底（与系统 Node 同 ABI）
const src = path.join(ROOT, 'server', 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
const dst = path.join(B, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.copyFileSync(src, dst);
ok('better-sqlite3 二进制就位');

// 4.5) file: 依赖的 symlink → 实体拷贝（NSIS 兼容性归零）
const hcDir = path.join(B, 'node_modules', '@magpie-collector');
if (fs.existsSync(hcDir)) {
  for (const name of fs.readdirSync(hcDir)) {
    const p = path.join(hcDir, name);
    if (fs.lstatSync(p).isSymbolicLink()) {
      const target = fs.realpathSync(p);
      fs.rmSync(p, { recursive: true, force: true });
      fs.cpSync(target, p, { recursive: true });
    }
  }
  ok('file: symlink 已替换为实体目录');
}

// 5) 终检：无 .pnpm、无 symlink
const nm = path.join(B, 'node_modules');
let symlinks = 0;
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) { symlinks++; continue; }
    if (e.isDirectory()) walk(p);
  }
};
walk(nm);
if (symlinks > 0) {
  console.error(`✗ 仍有 ${symlinks} 个 symlink（NSIS 兼容性风险）`);
  process.exit(1);
}
ok('bundle 纯实体（无 .pnpm / 无 symlink），NSIS 兼容 ✓');

// 5.5) 瘦身：剔除测试/fixture 目录（用户实弹踩坑：@fastify/send/test/fixtures 含
//      空格+日文文件名（snow き），Windows bsdtar 解包报 Invalid empty pathname；
//      生产运行不需要这些目录，还能瘦 pak）
{
  const PRUNE = new Set(['test', 'tests', 'fixtures', '__tests__']);
  let pruned = 0;
  const prune = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (PRUNE.has(e.name)) { fs.rmSync(p, { recursive: true, force: true }); pruned++; continue; }
        prune(p);
      }
    }
  };
  prune(path.join(B, 'node_modules'));
  ok(`已剔除 ${pruned} 个测试/fixture 目录`);
}

// 6) 打成单档案（NSIS 只拷 1 个文件 = 秒装；首次启动由 Electron 主进程解包）
//    NSIS 逐文件拷贝 1.7 万+ 小文件要数分钟（卡"安装一半"的根因），单档案绕开它
const pak = path.join(DESKTOP, 'build', 'server.pak');
fs.rmSync(pak, { force: true });
// 相对路径 + cwd（避免盘符被解析成远程主机）；不走 shell，防参数转义差异
// 打全 dist/drizzle/package.json：只读安装（Program Files）回退 runtime 时解包目录自包含，
// dist 的 ESM 从自身位置向上解析 node_modules 才能命中
const r3 = spawnSync('tar', ['-czf', '../server.pak', 'node_modules', 'dist', 'drizzle', 'package.json'], { cwd: B, stdio: 'inherit', shell: false });
if (r3.status !== 0 || !fs.existsSync(pak)) {
  console.error('✗ tar 打包失败:', JSON.stringify({ status: r3.status, err: r3.error && String(r3.error), stderr: r3.stderr && r3.stderr.toString().slice(0, 300) }));
  process.exit(1);
}
ok(`server.pak 就绪（${(fs.statSync(pak).size / 1024 / 1024).toFixed(0)} MB 单档案）`);
