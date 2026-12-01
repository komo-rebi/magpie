import { app, BrowserWindow, Tray, Menu, shell, dialog, ipcMain, nativeImage } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { autoUpdater } from 'electron-updater';

/**
 * Electron 壳：
 * - main 进程只做壳职责：窗口/托盘/自启/升级/server 子进程托管
 * - 采集核心（Fastify + scheduler + watchdog）作为 Node 子进程跑
 *   （ELECTRON_RUN_AS_NODE=1 复用 Electron 自带 Node 运行时，原生模块用 Node ABI，免 electron-rebuild）
 * - UI 由 server 静态托管（127.0.0.1:7421），窗口加载之；同一界面也可用浏览器远程访问
 */

const isDev = !app.isPackaged;
// dev：__dirname=desktop/dist → rootDir=collector（server/、ui/、data/ 的家）；
// 打包：server 等在 resources/ 下
const rootDir = isDev ? resolve(__dirname, '..', '..') : process.resourcesPath;
let serverDir = join(rootDir, 'server'); // ensure 阶段若 rootDir 只读（Program Files）会重定向到 userData/runtime
const serverEntry = () => join(serverDir, 'dist', 'index.js'); // serverDir 可能被 ensure 重定向（只读安装回退 runtime），必须现算
const dataDir = isDev ? join(rootDir, 'data') : join(app.getPath('userData'), 'data');
const SERVER_PORT = 7421;

/** 应用图标：dev 取 desktop/build/icon.ico；打包版由 extraResources 放到 resources/icon.ico
 *  （旧代码固定拼 build/icon.ico，asar 内不存在 → 打包版托盘静默失败，右下角一直没图标） */
function appIcon() {
  const p = isDev ? join(__dirname, '..', 'build', 'icon.ico') : join(process.resourcesPath, 'icon.ico');
  return nativeImage.createFromPath(p);
}

let serverProc: ChildProcess | null = null;
let tray: Tray | null = null;
let win: BrowserWindow | null = null;
let quitting = false;
let feedUrl = '';

function serverLog(line: string): void {
  console.log(`[server] ${line}`);
  try {
    const logDir = join(app.getPath('userData'), 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'server.log'), `[${new Date().toISOString()}] ${line}\n`, { flag: 'a' });
  } catch { /* 日志失败不影响主流程 */ }
}

function loadSettings(): { updateFeedUrl?: string } {
  try {
    return JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf-8')) as { updateFeedUrl?: string };
  } catch {
    return {};
  }
}

function findNodeExe(): string {
  // 打包版优先用随包内嵌的 node.exe（与开发编译原生模块的 Node 版本一致，ABI 免 rebuild）；
  // dev 模式直接用系统 PATH 的 node
  if (isDev) return process.execPath.includes('electron') && process.env.HC_DEV_NODE ? process.env.HC_DEV_NODE : 'node';
  const bundled = join(process.resourcesPath, 'node.exe');
  return existsSync(bundled) ? bundled : 'node';
}

/**
 * 首启/升级解包：node_modules 以单档案 server.pak 随包分发（NSIS 逐文件拷上万小文件
 * 是"安装卡一半"的根因），启动前用系统 tar 解到 server/node_modules。
 * 以 pak 的 size+mtime 做版本标记，升级换 pak 后自动重解。
 */
/** 杀残留 server 进程：覆盖安装后旧 app 的 server（resources/node.exe）还锁着 node_modules，
 * 不杀则新 app 首启解包覆盖被锁文件必失败（用户实弹：『依赖解包失败』弹窗根因）。 */
async function killStaleServer(): Promise<void> {
  await new Promise<void>((r) => {
    const p = spawn('powershell', [
      '-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { $_.ExecutablePath -like '*magpie-collector-desktop*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ], { windowsHide: true, stdio: 'ignore' });
    p.on('exit', () => r());
    p.on('error', () => r());
    setTimeout(r, 8000); // 兜底：powershell 卡住也不无限等
  });
}

function serverLogPath(): string { return join(app.getPath('userData'), 'logs', 'server.log'); }

async function ensureServerExtracted(): Promise<void> {
  if (isDev) return;
  await killStaleServer();
  const pak = join(rootDir, 'server.pak');
  if (!existsSync(pak)) return;
  const st = statSync(pak);
  const stamp = `${st.size}:${st.mtimeMs}`;
  // rootDir 只读（引导式安装可落 Program Files，写入需管理员）→ 运行时解包到 userData/runtime（每用户可写）
  let cwd = rootDir;
  let pakArg = 'server.pak'; // bsdtar：正斜杠绝对路径盘符会被当远程主机；相对/反斜杠才安全
  try {
    // 目录存在时 mkdirSync(recursive) 是 no-op 不报错——必须真实写探针才能测出只读
    const probe = join(rootDir, 'server', '.write-probe');
    writeFileSync(probe, 'x');
    rmSync(probe, { force: true });
  } catch {
    cwd = join(app.getPath('userData'), 'runtime');
    pakArg = pak; // cwd 换到 runtime 后，pak 用绝对路径（Windows 反斜杠形态实测可解；正斜杠盘符会被 bsdtar 当远程主机）
    serverDir = join(cwd, 'server');
    mkdirSync(serverDir, { recursive: true });
    serverLog(`安装目录只读（${rootDir}），运行时解包到 ${cwd}`);
  }
  const marker = join(serverDir, '.pak-stamp');
  const installed = existsSync(marker) ? readFileSync(marker, 'utf-8').trim() : '';
  if (installed === stamp && existsSync(join(serverDir, 'node_modules', 'better-sqlite3', 'package.json'))) return;
  serverLog(`解包 server.pak（${(st.size / 1024 / 1024).toFixed(0)} MB）…`);
  const t0 = Date.now();
  const extractOnce = (): Promise<void> =>
    new Promise<void>((resolvePak, rejectPak) => {
      // 显式用 System32 的 bsdtar：spawn('tar') 走 PATH 会撞上 Git 的 GNU tar（对 C:\ 输入报
      // "Cannot connect to C: resolve failed"，用户机器实弹）；bsdtar 两种形态都实测可解
      const tarExe = join(process.env.SystemRoot ?? 'C:\Windows', 'System32', 'tar.exe');
      const p = spawn(existsSync(tarExe) ? tarExe : 'tar', ['-xzf', pakArg, '-C', 'server'], { cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, shell: false });
      let stderr = '';
      p.stderr?.on('data', (d) => { stderr += String(d); });
      p.on('exit', (code) => {
        if (code === 0) return resolvePak();
        serverLog(`解包失败 tar exit ${code}: ${stderr.slice(0, 300)}`);
        rejectPak(new Error(`tar exit ${code}${stderr ? `: ${stderr.slice(0, 160)}` : ''}`));
      });
      p.on('error', (err) => {
        serverLog(`解包 spawn 失败: ${err.message}`);
        rejectPak(err);
      });
    });
  try {
    await extractOnce();
  } catch (firstErr) {
    // 瞬时失败（杀毒实时扫描新文件/文件占用）自动重试一次
    serverLog(`首次解包失败，3s 后重试…`);
    await new Promise((r) => setTimeout(r, 3000));
    await extractOnce();
    serverLog(`重试解包成功（首次失败: ${firstErr instanceof Error ? firstErr.message : String(firstErr).slice(0, 120)}）`);
  }
  writeFileSync(join(serverDir, '.pak-stamp'), stamp);
  serverLog(`解包完成，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

function startServer(): void {
  try {
  // dev：server 由外部 dev.bat（tsx watch src）提供，electron 只做壳；
  // 之前无条件 spawn server/dist/index.js，新 clone 无 dist 时弹「采集服务缺失」直接退出（2026-11-05 实弹）
  if (isDev) {
    serverLog('dev 模式：server 由外部 dev.bat 提供，跳过 spawn');
    return;
  }
  if (!existsSync(serverEntry())) {
    dialog.showErrorBox('Magpie Collector', `采集服务缺失：${serverEntry()}`);
    app.quit();
    return;
  }
  const nodeExe = findNodeExe();
  serverProc = spawn(nodeExe, [serverEntry()], {
    env: { ...process.env, COLLECTOR_DATA_DIR: dataDir, COLLECTOR_UI_DIR: join(rootDir, 'ui') },
    cwd: serverDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverProc.on('error', (err) => {
    serverLog(`spawn error: ${err.message}`);
    dialog.showErrorBox('Magpie Collector', `采集服务启动失败: ${err.message}`);
  });
  serverProc.stdout?.on('data', (d) => String(d).split('\n').filter(Boolean).forEach(serverLog));
  serverProc.stderr?.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => serverLog(`stderr: ${l}`)));
  serverProc.on('exit', (code) => {
    serverLog(`server exited code=${code}`);
    serverProc = null;
    if (!quitting) {
      serverLog('5s 后自动重启 server…');
      setTimeout(() => {
        if (!quitting) if (!isDev) startServer();      }, 5000);
    }
  });
  // 安全软件行为拦截检测：spawn 后进程很快消失且非本 app 退出 → 大概率被杀（用户实弹：火绒内核杀毒终止 node.exe）
  const pid = serverProc.pid;
  const alive = () => new Promise<boolean>((r) => {
    const q = spawn('powershell', ['-NoProfile', '-Command',
      `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'Y' } else { 'N' }`], { windowsHide: true, stdio: 'pipe' });
    let o = '';
    q.stdout?.on('data', (d) => { o += String(d); });
    q.on('exit', () => r(o.trim() === 'Y'));
    q.on('error', () => r(true));
  });
  const checkAt = [8_000, 25_000];
  for (const delay of checkAt) {
    setTimeout(async () => {
      if (quitting || serverProc?.pid !== pid) return; // 已退出或已重启（正常生命周期）
      if (!(await alive())) {
        serverLog(`server 进程 ${pid} 在启动后消失（非本应用退出）——疑似被安全软件行为拦截`);
        try {
          const { Notification } = await import('electron');
          if (Notification.isSupported()) {
            new Notification({
              title: '采集服务被外部终止',
              body: '可能是杀毒软件拦截。请把安装目录加入信任/白名单后重启应用。',
              icon: appIcon(),
            }).show();
          }
        } catch { /* 通知失败不影响 */ }
      }
    }, delay);
  }
  serverLog(`spawned server via ${nodeExe}`);
  } catch (e) {
    serverLog(`startServer THREW: ${String(e instanceof Error ? e.stack : e)}`);
  }
}

async function waitServerReady(timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 800));
  }
  return false;
}

let splash: BrowserWindow | null = null;

/** 启动反馈窗：安装后首启要解包 36MB + 等 server 就绪（10~30s），白屏=用户以为死了 */
function createSplash(step: string): void {
  if (splash && !splash.isDestroyed()) {
    splash.webContents.executeJavaScript(`document.getElementById('step').textContent = ${JSON.stringify(step)}`).catch(() => {});
    return;
  }
  splash = new BrowserWindow({
    width: 420, height: 180, frame: false, resizable: false, alwaysOnTop: true, show: false,
    backgroundColor: '#1d2733',
  });
  splash.once('ready-to-show', () => splash?.show());
  splash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><meta charset="utf-8">
<body style="margin:0;font-family:'Segoe UI',system-ui;display:flex;flex-direction:column;justify-content:center;align-items:center;height:100vh;color:#e8e0d0;background:#1d2733">
<div style="font-size:17px;font-weight:600;letter-spacing:.5px">Magpie Collector</div>
<div id="step" style="margin-top:14px;font-size:12.5px;color:#9aa5b1">${step}</div>
<div style="margin-top:12px;width:180px;height:3px;border-radius:2px;background:#2c3a4d;overflow:hidden">
<div style="width:40%;height:100%;background:#4a9eff;border-radius:2px;animation:sl 1.2s infinite"></div></div>
<style>@keyframes sl{0%{transform:translateX(-100%)}100%{transform:translateX(350%)}}</style>`));
}

function closeSplash(): void {
  if (splash && !splash.isDestroyed()) splash.destroy();
  splash = null;
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'Magpie Collector',
    icon: appIcon(),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // 大屏请求：开一个专属大窗口（不随主窗口关闭），方便投屏/常挂
  win!.webContents.setWindowOpenHandler(({ url }) => {
    if (url.includes('/bigscreen.html')) {
      const bs = new BrowserWindow({
        width: 1600,
        height: 900,
        title: 'Magpie 数据大屏',
        autoHideMenuBar: true,
        backgroundColor: '#0b1220',
        webPreferences: { contextIsolation: true, nodeIntegration: false },
      });
      bs.loadURL(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  // dev 模式 server 由外部（dev.bat tsx watch）提供，轮询等就绪再加载，避免白屏
  const load = () => win!.loadURL(`http://127.0.0.1:${SERVER_PORT}/`).catch(() => {});
  if (isDev) {
    const wait = async () => {
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/healthz`);
          if (r.ok) break;
        } catch {}
        await new Promise((r2) => setTimeout(r2, 1000));
      }
      load();
    };
    void wait();
  } else {
    load();
  }
  // F12 切换 DevTools（打包版也可用，方便用户自查前端报错）
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      win?.webContents.toggleDevTools();
    }
  });
  let trayHintShown = false; // 首次隐藏到托盘时提醒一次：关窗≠停采集
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win?.hide();
      if (!trayHintShown) {
        trayHintShown = true;
        void import('electron').then(({ Notification }) => {
          if (Notification.isSupported()) {
            new Notification({
              title: 'Magpie Collector 已在后台运行',
              body: '关闭窗口不会停止采集。右下角托盘图标可查看状态、重新打开或退出。',
              icon: appIcon(),
            }).show();
          }
        });
      }
    }
  });
}

function createTray(): void {
  try {
    const icon = appIcon();
    if (icon.isEmpty()) throw new Error('icon.ico 缺失: ' + (isDev ? 'desktop/build' : process.resourcesPath));
    tray = new Tray(icon);
  } catch (e) {
    serverLog(`托盘创建失败（继续运行，仅无右下角图标）: ${e instanceof Error ? e.message : e}`);
    return; // 无图标时跳过托盘
  }
  tray.setToolTip('Magpie Collector');
  tray.on('click', () => { win?.show(); win?.focus(); }); // 单击托盘呼出主窗（Windows 习惯）
  tray.on('double-click', () => win?.show());
  void refreshTrayStatus();
  trayStatusTimer = setInterval(() => void refreshTrayStatus(), 30_000);
}

let trayStatusTimer: ReturnType<typeof setInterval> | null = null;
let lastStats: { byStatus?: Record<string, number> } = {};

function buildTrayMenu() {
  const s = lastStats.byStatus ?? {};
  const n = (k: string) => s[k] ?? 0;
  return Menu.buildFromTemplate([
    { label: `采集状态：运行 ${n('running')} · 队列 ${n('pending')} · 重试 ${n('retry')}`, enabled: false },
    { label: `累计：成功 ${n('success')} · 失败 ${n('failed')} · 取消 ${n('canceled')}`, enabled: false },
    { type: 'separator' },
    { label: '打开主界面', click: () => { win?.show(); win?.focus(); } },
    { label: '打开数据大屏', click: () => { void shell.openExternal(`http://127.0.0.1:${SERVER_PORT}/bigscreen.html`); } },
    { label: '打开数据目录', click: () => void shell.openPath(dataDir) },
    { type: 'separator' },
    { label: '退出（停止采集）', click: () => { quitting = true; app.quit(); } },
  ]);
}

/** 30s 轮询 /stats：托盘 tooltip + 菜单状态行实时反映采集情况（服务不可达时也如实显示） */
async function refreshTrayStatus(): Promise<void> {
  if (!tray) return;
  try {
    const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/stats`, { signal: AbortSignal.timeout(2500) });
    lastStats = (await r.json()) as { byStatus?: Record<string, number> };
    tray.setToolTip(`Magpie Collector — 采集中（运行 ${lastStats.byStatus?.running ?? 0} · 队列 ${lastStats.byStatus?.pending ?? 0}）`);
  } catch {
    lastStats = {};
    tray.setToolTip('Magpie Collector — 服务未就绪');
  }
  tray.setContextMenu(buildTrayMenu());
}

function applyFeedUrl(): boolean {
  const url = feedUrl || loadSettings().updateFeedUrl || '';
  if (!url) return false;
  feedUrl = url;
  autoUpdater.setFeedURL({ provider: 'generic', url });
  autoUpdater.autoDownload = true;
  return true;
}

function setupUpdater(): void {
  if (applyFeedUrl()) {
    setInterval(() => void autoUpdater.checkForUpdates().catch(() => {}), 4 * 60 * 60 * 1000);
  }
  autoUpdater.on('update-downloaded', () => {
    void dialog
      .showMessageBox(win!, {
        type: 'info',
        title: '更新就绪',
        message: '新版本已下载完成，是否立即重启安装？（建议等采集任务队列清空后再升级）',
        buttons: ['立即重启安装', '稍后'],
        defaultId: 0,
      })
      .then((r) => {
        if (r.response === 0) autoUpdater.quitAndInstall();
      });
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    win?.show();
    win?.focus();
  });

  void app.whenReady().then(async () => {
    // 开发模式互斥（2026-11-09）：dev-node.ps1 on 在 userData 写 .dev-mode 标记并占 7421；
    // desktop 启动时见标记 → 弹窗拒启。兜底防脏锁：标记在但 7421 无 dev server（dev 崩溃未清理）→ 清标记正常启动
    try {
      const devFlag = join(app.getPath('userData'), '.dev-mode');
      if (existsSync(devFlag)) {
        let devAlive = false;
        try {
          const res = await fetch('http://127.0.0.1:7421/healthz', { signal: AbortSignal.timeout(1500) });
          await res.json();
          devAlive = true;
        } catch { /* 7421 无响应 */ }
        if (devAlive) {
          const { dialog } = await import('electron');
          dialog.showMessageBoxSync({
            type: 'warning',
            title: 'Magpie Collector',
            message: '目前正在开发阶段，请先关闭 dev',
            detail: '开发模式正在运行（dev server 占用 7421）。\n双击桌面「Magpie-采集节点」图标即可切回正常模式。',
            buttons: ['知道了'],
          });
          app.exit(0);
          return;
        }
        // 脏标记：dev 已不在 → 清除后正常启动
        unlinkSync(devFlag);
        serverLog('[dev-mutex] 发现过期 .dev-mode 标记（7421 无 dev server），已清除');
      }
    } catch (err) {
      serverLog(`[dev-mutex] 检测异常（不阻塞启动）: ${err instanceof Error ? err.message : err}`);
    }

    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] }); // 开机自启（可在系统设置关闭）

    // 检测『上次启动 server 监听后 0~5 秒被外部终止』= 火绒/杀软行为拦截画像 → 模态框引导加信任区
    // （气泡没用：app 被杀时发不出通知，只能在下次启动时提示）
    // 去重：10 分钟内已提示过（或 relaunch 后）不再弹，否则弹框→relaunch→再弹 死循环
    try {
      const flagFile = join(app.getPath('userData'), '.intercept-flagged');
      if (existsSync(flagFile) && Date.now() - statSync(flagFile).mtimeMs < 30 * 60_000) {
        serverLog('拦截提示 30 分钟内已弹过，跳过检测');
      } else {
      const logTail = existsSync(serverLogPath()) ? readFileSync(serverLogPath(), 'utf-8').slice(-3000) : '';
      const m = logTail.match(/\[([^\]]+)\] \[collector-server\] listening[\s\S]*?server exited code=null/);
      if (m) {
        const diedAt = new Date(m[1]).getTime();
        const listenedAt = new Date(logTail.slice(logTail.indexOf(m[0])).match(/\[([^\]]+)\] \[collector-server\] listening/)?.[1] ?? m[1]).getTime();
        if (Number.isFinite(diedAt) && diedAt - listenedAt >= 0 && diedAt - listenedAt < 8000 && Date.now() - diedAt < 10 * 60_000) {
          const { response } = await dialog.showMessageBox({
            type: 'warning', buttons: ['已加信任区，重新启动服务', '忽略'],
            title: '检测到安全软件拦截',
            message: '采集服务刚启动就被安全软件终止了（Lenovo 杀毒/火绒/Defender 行为拦截）。\n\n请把安装目录加入杀毒软件的信任区/白名单后重启本应用：\n' + rootDir,
          });
          if (response === 0) {
            writeFileSync(flagFile, String(Date.now()));
            app.relaunch(); app.exit(0); return;
          }
          writeFileSync(flagFile, String(Date.now()));
        }
      }
    }
  } catch { /* 检测失败不影响启动 */ }

    if (!process.argv.includes('--hidden')) createSplash('正在准备采集引擎（首次启动杀毒软件扫描较慢，请稍候）…');

    try {
      await ensureServerExtracted();
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      const logPath = join(app.getPath('userData'), 'logs', 'server.log');
      dialog.showErrorBox('Magpie Collector', `依赖解包失败: ${msg}

详细日志: ${logPath}
可重装或把日志发给维护人`);
      app.quit();
      return;
    }
    createSplash('正在启动采集服务…');
    startServer();
    const ready = await waitServerReady(60_000); // 首启 Defender 逐文件冷扫描新解包的 node_modules，可能拖到分钟级
    if (!ready) {
      // 不弹模态框阻塞（server 仍在启动/5s 重启循环中，晚点自然就绪）——气泡提示 + 打开窗口让用户看状态
      serverLog('60s 内服务未就绪（首启杀毒冷扫描可能拖慢），窗口仍会打开并自动重试连接');
      try {
        const { Notification } = await import('electron');
        if (Notification.isSupported()) new Notification({ title: '服务正在初始化', body: '首次启动较慢（杀毒扫描），窗口打开后稍等片刻即可使用' }).show();
      } catch { /* */ }
    }
    if (!process.argv.includes('--hidden')) createWindow();
    closeSplash();
    createTray();
    setupUpdater();

    ipcMain.handle('mp:check-update', async () => {
      try {
        if (!applyFeedUrl() && !feedUrl) return { available: false, error: '未配置升级源（设置页填远程升级源 URL 后保存）' };
        const r = await autoUpdater.checkForUpdates();
        const latest = r?.updateInfo?.version ?? app.getVersion();
        return { available: latest !== app.getVersion(), version: latest };
      } catch (e) {
        return { available: false, error: String(e instanceof Error ? e.message : e).slice(0, 120) };
      }
    });
  });

  // 黑匣子：全生命周期事件落日志——外部杀进程取证（reason=killed 即 TerminateProcess）
  process.on('uncaughtException', (e) => { try { serverLog(`[blackbox] uncaughtException: ${String(e.stack ?? e).slice(0, 400)}`); } catch {} });
  process.on('unhandledRejection', (r) => { try { serverLog(`[blackbox] unhandledRejection: ${String(r).slice(0, 300)}`); } catch {} });
  app.on('child-process-gone', (_e, d) => { try { serverLog(`[blackbox] child-process-gone type=${d.type} reason=${d.reason} exitCode=${d.exitCode} name=${d.name ?? ''}`); } catch {} });
    // 【生死攸关】splash destroy 与主窗创建的间隙，所有窗口数会短暂归零，
  // Electron 默认 all-closed → app.quit()（黑匣子实锤：before-quit 触发栈来自 browser_init 自动退出）
  app.on('window-all-closed', () => { /* 托盘常驻应用：不随窗口关闭退出 */ });

  app.on('before-quit', (e) => {
    try { serverLog(`[blackbox] before-quit（触发栈：${new Error().stack?.split('\n').slice(2, 5).join(' <- ')}）`); } catch {}
    quitting = true;
    if (trayStatusTimer) { clearInterval(trayStatusTimer); trayStatusTimer = null; }
    tray?.destroy(); tray = null;
    serverProc?.kill();
  });
  app.on('will-quit', () => { try { serverLog('[blackbox] will-quit'); } catch {} });
  app.on('quit', (_e, codes) => { try { serverLog(`[blackbox] quit exitCodes=${JSON.stringify(codes)}`); } catch {} });
}
