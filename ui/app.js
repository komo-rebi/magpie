/* Magpie Collector GUI —— 原生 JS + Tabler，无构建链；API: /tasks /settings /browser /system /stats */
'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let apiToken = localStorage.getItem('hc_token') ?? '';
let taskPage = 0;
const PAGE_SIZE = 20;

async function api(path, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (apiToken) headers['x-api-token'] = apiToken;
  if (opts.body && typeof opts.body === 'object') {
    headers['content-type'] = 'application/json';
    opts = { ...opts, body: JSON.stringify(opts.body) };
  }
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    const t = prompt('服务已开启鉴权，请输入 API Token：');
    if (t) { apiToken = t; localStorage.setItem('hc_token', t); return api(path, opts); }
    throw new Error('未授权');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const STATUS_BADGE = {
  pending: ['badge-outline text-warning', '排队中'],
  running: ['badge-outline text-azure', '执行中'],
  success: ['badge-outline text-success', '成功'],
  failed: ['badge-outline text-danger', '失败'],
  canceled: ['badge-outline text-secondary', '已停止'],
};

function fmtTime(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function fmtDur(ms) {
  if (!ms || ms < 0) return '-';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

/* ---------- 顶栏状态 ---------- */
async function refreshHeader() {
  try {
    const h = await api('/healthz');
    const chrome = h.chrome ?? {};
    const ok = chrome.lastOk;
    $('#chrome-badge').className = `badge badge-outline ${ok ? 'text-success' : 'text-danger'}`;
    $('#chrome-badge').innerHTML = `<span class="badge-dot status-dot-lg ${ok ? 'bg-success' : 'bg-danger'}"></span>&nbsp;${ok ? '浏览器正常' : '浏览器离线'}`;
  } catch { /* 服务未起 */ }
  try {
    const d = await api('/system/disk');
    $('#disk-info').textContent = `数据 ${d.dataDirHuman} · 可用 ${d.freeHuman}`;
  } catch { /* */ }
}

/* ---------- 任务列表 ---------- */
async function refreshTasks() {
  const status = $('#filter-status').value;
  const platform = $('#filter-platform').value;
  const qs = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(taskPage * PAGE_SIZE) });
  if (status) qs.set('status', status);
  if (platform) qs.set('platform', platform);
  const data = await api(`/tasks?${qs}`);
  const rows = data.tasks ?? [];
  const tbody = $('#task-tbody');
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center py-4 empty-note">没有任务 — 点右上角「新建任务」开始采集</td></tr>`;
  } else {
    tbody.innerHTML = rows.map((t) => {
      const [cls, label] = STATUS_BADGE[t.status] ?? ['badge-outline text-muted', t.status];
      const running = t.status === 'running' || t.status === 'pending';
      return `<tr data-task="${esc(t.taskId)}" style="cursor:pointer">
        <td class="small text-secondary">${esc(t.taskId)}</td>
        <td><span class="badge badge-outline text-muted">${esc(t.platform)}/${esc(t.action)}</span></td>
        <td><span class="badge ${cls}">${label}</span></td>
        <td class="task-url small" title="${esc(t.target?.url)}">${esc(t.target?.url)}</td>
        <td class="small text-secondary">${fmtTime(t.createdAt)}</td>
        <td class="small text-secondary">${t.completedAt && t.startedAt ? fmtDur(t.completedAt - t.startedAt) : t.startedAt ? '进行中…' : '-'}</td>
        <td>${running ? `<button class="btn btn-sm btn-outline-danger btn-cancel" data-id="${esc(t.taskId)}">停止</button>` : `<button class="btn btn-sm btn-ghost-secondary">详情</button>`}</td>
      </tr>`;
    }).join('');
  }
  $('#task-page-info').textContent = `第 ${taskPage + 1} 页（共 ${rows.length} 条本页）`;
  // 平台筛选选项
  const platforms = [...new Set(rows.map((t) => t.platform))];
  const sel = $('#filter-platform');
  for (const p of platforms) if (!sel.querySelector(`option[value="${p}"]`)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(p)}">${esc(p)}</option>`);
}

async function refreshStats() {
  try {
    const s = await api('/stats');
    $('#stats-mini').innerHTML = Object.entries(s.byStatus ?? s).slice(0, 5)
      .map(([k, v]) => `<div class="d-flex justify-content-between"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
  } catch { /* */ }
}

/* ---------- 任务详情 ---------- */
const fmtNum = (n) => (n == null ? '—' : n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + '万' : n.toLocaleString('zh-CN'));
const platformName = { facebook: 'Facebook', x: 'X', reddit: 'Reddit', instagram: 'Instagram', youtube: 'YouTube', tiktok: 'TikTok', threads: 'Threads' };

function renderStructured(data, t) {
  if (!data) return '<div class="empty-note small">暂无结果数据</div>';
  const av = (u, cls) => u ? `<img src="${esc(u)}" class="${cls}" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>` : '';
  const cover = data.coverUrl ? `<img src="${esc(data.coverUrl)}" class="card-cover" referrerpolicy="no-referrer" onerror="this.remove()"/>` : '';
  const verified = data.verified ? '<span class="badge bg-blue-lt">认证</span>' : '';
  const authorRow = (a) => a ? `
    <div class="d-flex align-items-center mb-2">
      ${av(a.avatarUrl, 'avatar avatar-md')}
      <div class="ms-2 flex-fill">
        <div class="font-weight-medium">${esc(a.name || '')} ${verified}</div>
        <div class="text-secondary small">${a.username ? '@' + esc(a.username) + ' · ' : ''}<a href="${esc(a.url)}" target="_blank" rel="noopener">主页</a></div>
      </div>
      <div class="text-secondary small">🕐 ${fmtTime(data.publishedAt)}</div>
    </div>` : '';
  const metricsRow = (m) => {
    if (!m) return '';
    const items = [['👍 赞', m.likeCount], ['💬 评论', m.commentCount], ['🔁 转发', m.repostCount], ['↗️ 分享', m.shareCount], ['👁 浏览', m.viewCount]]
      .filter(([, v]) => v != null).map(([l, v]) => `<span class="metric">${l} <b>${fmtNum(v)}</b></span>`);
    return items.length ? `<div class="metric-bar">${items.join('')}</div><div class="text-secondary tiny">采集时刻：${fmtTime(data.collectedAt)}</div>` : '';
  };
  const mediaGrid = (m) => {
    const imgs = (m && m.images || []).filter(Boolean);
    const vids = (m && m.videos || []).filter((v) => v && v.url);
    const links = (m && m.links || []).filter(Boolean);
    let h = '';
    if (imgs.length) h += imgs.map((u) => `<img src="${esc(u)}" referrerpolicy="no-referrer" loading="lazy"/>`).join('');
    if (vids.length) h += vids.map((v) => `<video src="${esc(v.url)}" controls preload="metadata" ${v.coverUrl ? `poster="${esc(v.coverUrl)}"` : ''}></video>`).join('');
    if (links.length) h += `<div class="small">${links.map((l) => `<a href="${esc(l)}" target="_blank" rel="noopener">${esc(l.slice(0, 60))}</a>`).join('<br/>')}</div>`;
    return h ? `<div class="post-media">${h}</div>` : '';
  };
  const statGrid = (items) => {
    const cells = items.filter(([, v]) => v != null).map(([l, v]) => `<div class="stat-cell"><div class="stat-v">${typeof v === 'number' ? fmtNum(v) : esc(String(v))}</div><div class="text-secondary tiny">${l}</div></div>`);
    return cells.length ? `<div class="stat-grid">${cells.join('')}</div>` : '';
  };
  const extraFold = (extra) => extra && Object.keys(extra).length ? `
    <details class="mt-2"><summary class="text-secondary small">扩展字段（${Object.keys(extra).length}）</summary>
      <div class="p-2">${Object.entries(extra).map(([k, v]) => `<div class="d-flex justify-content-between border-bottom py-1 small"><span class="text-secondary">${esc(k)}</span><span>${esc(typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 80)}</span></div>`).join('')}</div>
    </details>` : '';

  if (t.action === 'account') {
    return `${cover}
      <div class="d-flex align-items-center mb-2">${av(data.avatarUrl, 'avatar avatar-lg')}
        <div class="ms-3">
          <div class="h4 mb-0">${esc(data.name || '')} ${verified}</div>
          <div class="text-secondary">${data.username ? '@' + esc(data.username) : ''} · <a href="${esc(data.url)}" target="_blank" rel="noopener">${esc(data.url || '')}</a></div>
        </div></div>
      ${data.bio ? `<div class="post-text">${esc(data.bio)}</div>` : ''}
      ${statGrid([['粉丝', data.followerCount], ['关注', data.followingCount], ['帖子数', data.postCount]])}
      ${extraFold(data.extra)}`;
  }
  if (t.action === 'group') {
    return `${cover}
      <div class="h4 mb-1">${esc(data.name || '')}</div>
      <div class="text-secondary small mb-2"><a href="${esc(data.url)}" target="_blank" rel="noopener">${esc(data.url || '')}</a></div>
      ${data.description ? `<div class="post-text">${esc(data.description)}</div>` : ''}
      ${statGrid([['成员数', data.memberCount], ['隐私', data.privacy === 'private' ? '私密' : data.privacy === 'public' ? '公开' : null], ['语言', data.language], ['地区', data.region]])}
      ${extraFold(data.extra)}`;
  }
  // post（默认）
  return `${authorRow(data.author)}
    ${data.title ? `<div class="h5 mb-1">${esc(data.title)}</div>` : ''}
    ${data.text ? `<div class="post-text">${esc(data.text)}</div>` : ''}
    ${mediaGrid(data.media)}
    ${metricsRow(data.metrics)}
    ${extraFold(data.extra)}`;
}

async function openTask(id) {
  const [raw, arts, result] = await Promise.all([api(`/tasks/${id}`), api(`/tasks/${id}/artifacts`).catch(() => ({ artifacts: [] })), api(`/tasks/${id}/result`).catch(() => null)]);
  const t = raw.task ?? raw;
  const [cls, label] = STATUS_BADGE[t.status] ?? ['badge-outline text-muted', t.status];
  $('#task-title').textContent = `${platformName[t.platform] ?? t.platform} ${t.action === 'account' ? '账号' : t.action === 'group' ? '群组' : '帖子'} · ${label}`;
  const data = result && result.data ? result.data : null;
  window.__taskJson = data;
  const media = (arts.artifacts || []).filter((a) => a.kind === 'media');
  const shots = (arts.artifacts || []).filter((a) => a.kind === 'screenshot');
  const tokenQ = apiToken ? `?token=${encodeURIComponent(apiToken)}` : '';
  const jsonStr = data ? JSON.stringify(data, null, 2) : '';
  $('#task-detail-body').innerHTML = `
    <div class="d-flex align-items-center justify-content-between mb-2">
      <div class="small text-secondary text-truncate me-2">目标：${esc(t.target && t.target.url)}</div>
      ${data ? `<button class="btn btn-sm btn-outline-primary text-nowrap" onclick="copyTaskJson(this)">📋 复制 JSON</button>` : ''}
    </div>
    ${t.error ? `<div class="alert alert-danger small mb-3">${esc(t.error.code)}：${esc(t.error.message)}</div>` : ''}
    <div class="card card-sm mb-3"><div class="card-body structured-card">${renderStructured(data, t)}</div></div>
    ${media.length ? `<details class="mb-2"><summary class="text-secondary small">媒体文件（${media.length}）</summary><div class="media-preview mt-1">${media.map((a) => String(a.path).match(/\.(mp4|webm)$/i)
      ? `<video src="/${esc(a.path)}${tokenQ}" controls preload="metadata"></video>`
      : `<img src="/${esc(a.path)}${tokenQ}" loading="lazy"/>`).join('')}</div></details>` : ''}
    ${shots.length ? `<details class="mb-2"><summary class="text-secondary small">过程截图（${shots.length}，采集证据）</summary><div class="media-preview mt-1">${shots.map((a) => `<img src="/${esc(a.path)}${tokenQ}" loading="lazy"/>`).join('')}</div></details>` : ''}
    ${data ? `<details><summary class="text-secondary small">原始 JSON</summary><pre class="json-view p-2 rounded border mt-1">${esc(jsonStr)}</pre></details>` : ''}`;
  // Tabler 的 min.js 不暴露全局 bootstrap，手写极简 modal 控制（纯 CSS class）
  showModal($('#modal-task'));
}

function copyTaskJson(btn) {
  const data = window.__taskJson;
  navigator.clipboard.writeText(JSON.stringify(data, null, 2)).then(() => {
    const old = btn.textContent;
    btn.textContent = '✓ 已复制';
    setTimeout(() => { btn.textContent = old; }, 1500);
  }).catch(() => {});
}

function showModal(m) {
  m.classList.add('show');
  m.style.display = 'block';
  document.body.classList.add('modal-open');
  if (!document.querySelector('.modal-backdrop')) {
    const bd = document.createElement('div');
    bd.className = 'modal-backdrop fade show';
    bd.addEventListener('click', () => hideModal(m));
    document.body.appendChild(bd);
  }
}

function hideModal(m) {
  m.classList.remove('show');
  m.style.display = 'none';
  document.body.classList.remove('modal-open');
  document.querySelectorAll('.modal-backdrop').forEach((b) => b.remove());
}

/* ---------- 登录管理 ---------- */
const LOGIN_PLATFORMS = [
  { id: 'facebook', name: 'Facebook', url: 'https://www.facebook.com/' },
  { id: 'x', name: 'X (Twitter)', url: 'https://x.com/login' },
  { id: 'reddit', name: 'Reddit', url: 'https://www.reddit.com/login' },
  { id: 'instagram', name: 'Instagram', url: 'https://www.instagram.com/accounts/login/' },
  { id: 'youtube', name: 'YouTube', url: 'https://www.youtube.com/' },
  { id: 'tiktok', name: 'TikTok', url: 'https://www.tiktok.com/login' },
  { id: 'threads', name: 'Threads', url: 'https://www.threads.net/login' },
  { id: 'google', name: 'Google', url: 'https://accounts.google.com/' },
];
function renderLoginPlatforms(browserOk, loginStatus) {
  const badge = (id) => {
    const s = loginStatus?.[id];
    if (s === 'yes') return '<span class="badge bg-success-lt">已登录</span>';
    if (s === 'no') return '<span class="badge bg-secondary-lt">未登录</span>';
    return '<span class="badge bg-warning-lt">检测中</span>';
  };
  $('#login-platforms').innerHTML = LOGIN_PLATFORMS.map((p) => `
    <div class="col-md-6">
      <div class="card card-sm">
        <div class="card-body py-2 d-flex align-items-center">
          <div class="me-3"><span class="avatar avatar-sm rounded">${esc(p.name[0])}</span></div>
          <div class="flex-fill"><div class="font-weight-medium">${esc(p.name)}</div><div>${badge(p.id)}</div></div>
          <button class="btn btn-sm btn-primary btn-login" data-url="${esc(p.url)}" ${browserOk ? '' : 'disabled'}>打开并登录</button>
        </div>
      </div>
    </div>`).join('');
}
async function refreshLogin() {
  const st = await api('/browser/status');
  const ok = st.lastOk;
  renderBrowserDot(ok);
  renderLoginPlatforms(ok, null);
  api('/browser/logins').then((r) => renderLoginPlatforms(ok, r)).catch(() => {});
  $('#browser-detail').textContent = ok
    ? `运行中 · 重启过 ${st.restarts} 次 · ${st.lastAction} · profile: ${st.profileDir}`
    : `离线 · ${st.lastAction}`;
}

/* ---------- 采集浏览器状态灯（10s 轮询 lastOk）+ 打开浏览器按钮（B·补交） ---------- */
function renderBrowserDot(ok) {
  const dot = $('#browser-dot');
  if (!dot) return;
  dot.style.background = ok ? '#2fb344' : '#adb5bd';
  dot.style.boxShadow = ok ? '0 0 0 3px rgba(47,179,68,.18)' : '0 0 0 3px rgba(173,181,189,.18)';
  dot.title = ok ? '采集浏览器在线（CDP 就绪）' : '采集浏览器离线（点「打开浏览器」拉起）';
}
// 独立于页面 tab 切换的常驻轮询：每 10s 刷一次状态灯（GET /browser/status 的 lastOk）
setInterval(async () => {
  try { renderBrowserDot((await api('/browser/status')).lastOk); } catch { renderBrowserDot(false); }
}, 10_000);
void (async () => { try { renderBrowserDot((await api('/browser/status')).lastOk); } catch { /* 服务未起 */ } })();
$('#btn-browser-open')?.addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  const orig = b.textContent;
  b.textContent = '拉起中…';
  try {
    await api('/browser/open', { method: 'POST', body: { url: 'https://www.google.com/' } });
    // 等 watchdog 拉起 + CDP 就绪（首次拉起约 3-8s）
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const st = await api('/browser/status');
      renderBrowserDot(st.lastOk);
      if (st.lastOk) break;
    }
    toast('浏览器已就绪');
  } catch (ex) { toast('拉起失败: ' + ex.message); }
  b.disabled = false;
  b.textContent = orig;
});

/* ---------- 设置 ---------- */
async function loadSettings() {
  const s = await api('/settings');
  $('#set-proxy').value = s.proxy ?? '';
  $('#set-chromepath').value = s.chromePath ?? '';
  $('#set-autoclean').value = s.autoCleanDays ?? 0;
  $('#set-updatefeed').value = s.updateFeedUrl ?? '';
  $('#set-token').value = s.apiToken === '********' ? '********' : (s.apiToken ?? '');
  $('#set-kafka-enabled').checked = !!s.kafkaEnabled;
  $('#set-kafka-brokers').value = s.kafkaBrokers ?? '';
  $('#set-kafka-prefix').value = s.kafkaTopicPrefix || 'magpie';
  $('#set-kafka-nodeid').value = s.kafkaNodeId ?? '';
  $('#set-agent-fallback').checked = !!s.agentFallback;
  void refreshKafkaStatus();
}

async function refreshKafkaStatus() {
  try {
    const h = await api('/api/v1/health');
    const k = h.kafka ?? {};
    const st = !k.enabled ? '未启用' : k.connected ? '✓ 已连接 broker' : `✗ 未连接${k.lastError ? '（' + k.lastError.slice(0, 80) + '）' : '（连接中/重试中）'}`;
    const hb = k.lastHeartbeatAt ? ` · 最近心跳 ${new Date(k.lastHeartbeatAt).toLocaleTimeString()}` : '';
    const el = document.getElementById('kafka-status');
    if (el) el.textContent = `状态：${st}${hb} · 已消费命令 ${k.commandsConsumed ?? 0} · 已推送结果 ${k.resultsPublished ?? 0}`;
  } catch { /* 服务离线时忽略 */ }
}
async function saveSettings() {
  await api('/settings', {
    method: 'PUT',
    body: {
      proxy: $('#set-proxy').value.trim(),
      chromePath: $('#set-chromepath').value.trim(),
      autoCleanDays: Number($('#set-autoclean').value || 0),
      updateFeedUrl: $('#set-updatefeed').value.trim(),
      apiToken: $('#set-token').value,
    },
  });
  $('#settings-saved').classList.remove('d-none');
  setTimeout(() => $('#settings-saved').classList.add('d-none'), 2000);
}

async function saveKafkaSettings() {
  await api('/settings', {
    method: 'PUT',
    body: {
      kafkaEnabled: $('#set-kafka-enabled').checked,
      kafkaBrokers: $('#set-kafka-brokers').value.trim(),
      kafkaTopicPrefix: $('#set-kafka-prefix').value.trim() || 'magpie',
      kafkaNodeId: $('#set-kafka-nodeid').value.trim(),
      agentFallback: $('#set-agent-fallback').checked,
    },
  });
  $('#kafka-saved').classList.remove('d-none');
  setTimeout(() => $('#kafka-saved').classList.add('d-none'), 2000);
  setTimeout(() => void refreshKafkaStatus(), 1500);
}

/* ---------- 更新检查（desktop 壳注入 window.mpDesktop 时走 IPC；纯浏览器模式提示） ---------- */
async function checkUpdate() {
  const msg = $('#update-msg');
  if (window.mpDesktop?.checkUpdate) {
    msg.textContent = '正在检查更新…';
    const r = await window.mpDesktop.checkUpdate();
    msg.innerHTML = r.available
      ? `发现新版本 <b>${esc(r.version)}</b>，将在后台下载，完成后提示重启。`
      : r.error ? `检查失败：${esc(r.error)}` : `已是最新版本（v${esc(r.version)}）`;
  } else {
    const feed = $('#set-updatefeed').value.trim();
    msg.innerHTML = feed
      ? '浏览器模式下需在桌面应用内完成自动升级。<br/>桌面版：打开 exe → 右上角菜单 → 检查更新。'
      : '未配置升级源。到「设置」填写远程升级源 URL 后，在桌面应用内检查更新。';
  }
  showModal($('#modal-update'));
}

/* ---------- 事件绑定 ---------- */
document.addEventListener('click', async (e) => {
  const cancelBtn = e.target.closest('.btn-cancel');
  if (cancelBtn) {
    e.stopPropagation();
    if (!confirm('确认停止该任务？')) return;
    await api(`/tasks/${cancelBtn.dataset.id}/cancel`, { method: 'POST' });
    void refreshTasks();
    return;
  }
  const loginBtn = e.target.closest('.btn-login');
  if (loginBtn) {
    await api('/browser/open', { method: 'POST', body: { url: loginBtn.dataset.url } });
    setTimeout(() => void refreshLogin(), 3000);
    return;
  }
  const row = e.target.closest('tr[data-task]');
  if (row) void openTask(row.dataset.task).catch((err) => alert(`加载失败: ${err.message}`));

  const dismissBtn = e.target.closest('[data-bs-dismiss="modal"]');
  if (dismissBtn) {
    const m = dismissBtn.closest('.modal');
    if (m) hideModal(m);
    return;
  }

  const nav = e.target.closest('[data-nav]');
  if (nav) {
    e.preventDefault();
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a === nav));
    for (const p of ['workbench', 'tasks', 'login', 'settings', 'repair', 'skills', 'api']) $(`#page-${p}`).classList.toggle('d-none', p !== nav.dataset.nav);
    if (nav.dataset.nav === 'workbench') void refreshWorkbench(true).catch(() => {});
    if (nav.dataset.nav === 'login') void refreshLogin().catch(() => {});
    if (nav.dataset.nav === 'settings') { void loadSettings().catch(() => {}); void refreshChromeStatus().catch(() => {}); }
    if (nav.dataset.nav === 'repair') void refreshRepair().catch(() => {});
    if (nav.dataset.nav === 'skills') void refreshSkills().catch(() => {});
  }
  const wbNav = e.target.closest('[data-wb-nav]');
  if (wbNav) {
    const target = document.querySelector(`[data-nav="${wbNav.dataset.wbNav}"]`);
    if (target) target.click();
    // 便捷动作：工作台引导里点『新建任务』直接弹提交框
    if (wbNav.dataset.wbNav === 'tasks' && wbNav.textContent?.includes('新建')) {
      const modal = $('#modal-new-task');
      if (modal) showModal(modal);
    }
  }
});
$('#btn-repair-refresh').addEventListener('click', () => void refreshRepair().catch(() => {}));
$('#btn-prev-page').addEventListener('click', () => { if (taskPage > 0) { taskPage--; void refreshTasks(); } });
$('#btn-next-page').addEventListener('click', () => { taskPage++; void refreshTasks().catch(() => { taskPage--; }); });
$('#filter-status').addEventListener('change', () => { taskPage = 0; void refreshTasks(); });
$('#filter-platform').addEventListener('change', () => { taskPage = 0; void refreshTasks(); });
$('#btn-submit-task').addEventListener('click', async () => {
  const err = $('#new-task-error');
  err.classList.add('d-none');
  try {
    const batchText = $('#batch-text').value.trim();
    if (batchText) {
      const tasks = batchText.split('\n').map((l) => l.split(',').map((x) => x.trim())).filter((p) => p.length >= 3);
      if (!tasks.length) throw new Error('批量格式：平台,动作,URL');
      await api('/tasks/batch', { method: 'POST', body: { tasks: tasks.map(([platform, action, url]) => ({ platform, action, target: { url } })) } });
    } else {
      const platform = $('#new-platform').value;
      const action = $('#new-action').value;
      const targetUrl = $('#new-url').value.trim();
      if (!targetUrl) throw new Error('请填写目标 URL');
      await api('/tasks', { method: 'POST', body: { platform, action, target: { url: targetUrl } } });
    }
    hideModal($('#modal-new-task'));
    $('#new-url').value = '';
    $('#batch-text').value = '';
    taskPage = 0;
    document.querySelector('[data-nav="tasks"]').click();
    void refreshTasks();
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('d-none');
  }
});
$('#btn-save-settings').addEventListener('click', () => void saveSettings().catch((e) => alert(`保存失败: ${e.message}`)));
$('#btn-save-settings-kafka').addEventListener('click', () => void saveKafkaSettings().catch((e) => alert(`保存失败: ${e.message}`)));
$('#btn-check-update').addEventListener('click', (e) => { e.preventDefault(); void checkUpdate(); });
$('#btn-browser-restart').addEventListener('click', async (e) => {
  e.preventDefault();
  await api('/browser/restart', { method: 'POST' });
  setTimeout(() => void refreshHeader(), 5000);
});
$('#btn-refresh-login').addEventListener('click', () => void refreshLogin().catch(() => {}));

/* ---------- 工作台 ---------- */
const WB_PLATFORM_NAME = { facebook: 'Facebook', x: 'X', reddit: 'Reddit', instagram: 'Instagram', youtube: 'YouTube', tiktok: 'TikTok', threads: 'Threads', google: 'Google' };
let wbLoaded = false;

function wbCard(label, value, cls = '') {
  return `<div class="col-6 col-md-3">
    <div class="card card-sm"><div class="card-body py-2">
      <div class="subheader">${esc(label)}</div>
      <div class="h2 mb-0 ${cls}">${esc(String(value))}</div>
    </div></div>
  </div>`;
}

async function refreshWorkbench(force = false) {
  const shown = !$('#page-workbench').classList.contains('d-none');
  if (!shown && !force) return; // 只在页面可见时刷新
  const wb = await api('/workbench').catch(() => null);
  if (!wb) return;
  const t = wb.today ?? {};
  $('#wb-today-cards').innerHTML =
    wbCard('今日成功', t.success ?? 0, 'text-success') +
    wbCard('今日失败', t.failed ?? 0, (t.failed ?? 0) > 0 ? 'text-danger' : '') +
    wbCard('排队中', wb.counts?.pending ?? 0, 'text-warning') +
    wbCard('待修复', wb.openFailures ?? 0, (wb.openFailures ?? 0) > 0 ? 'text-orange' : '');

  // 运行状态
  const lastOk = wb.chrome?.ok;
  $('#wb-health').innerHTML = `
    <div class="d-flex justify-content-between border-bottom py-2"><span>采集浏览器</span>
      <span><span class="badge badge-outline ${lastOk ? 'text-success' : 'text-danger'}">${lastOk ? '正常' : '离线'}</span></span></div>
    <div class="d-flex justify-content-between border-bottom py-2"><span>最近动作</span><span class="text-secondary small text-truncate ms-2" style="max-width:60%">${esc(wb.chrome?.lastAction ?? '-')}</span></div>
    <div class="d-flex justify-content-between border-bottom py-2"><span>平均耗时（成功任务）</span><span class="text-secondary">${wb.avgDurationMs ? fmtDur(wb.avgDurationMs) : '-'}</span></div>
    <div class="d-flex justify-content-between py-2"><span>最近成功采集</span><span class="text-secondary">${wb.lastSuccessAt ? fmtTime(wb.lastSuccessAt) : '还没有'}</span></div>`;

  // 引导清单
  const guides = [];
  if (!lastOk) guides.push({ level: 'danger', icon: '⚠️', title: '采集浏览器离线', desc: '没有浏览器就无法采集。去设置页检查 Chrome，或点下方「重启采集浏览器」。', nav: 'settings', navLabel: '去设置' });
  try {
    const lg = await api('/browser/logins');
    const missing = Object.entries(lg ?? {}).filter(([, v]) => v === 'no').map(([k]) => WB_PLATFORM_NAME[k] ?? k);
    const unknown = Object.entries(lg ?? {}).filter(([, v]) => v === 'unknown').length;
    if (missing.length) guides.push({ level: 'warn', icon: '🔑', title: `${missing.length} 个平台未登录`, desc: `${missing.join('、')} 的登录态缺失，采集会失败。去登录管理页逐个「打开并登录」。`, nav: 'login', navLabel: '去登录' });
    else if (unknown > 0) guides.push({ level: 'info', icon: '🔑', title: '登录态未知', desc: '浏览器离线导致无法检测登录态，先启动浏览器。', nav: 'login', navLabel: '查看' });
    $('#wb-logins').innerHTML = Object.entries(lg ?? {}).map(([k, v]) => {
      const b = v === 'yes' ? '<span class="badge bg-success-lt">已登录</span>' : v === 'no' ? '<span class="badge bg-secondary-lt">未登录</span>' : '<span class="badge bg-warning-lt">未知</span>';
      return `<div class="d-flex justify-content-between border-bottom py-1"><span>${esc(WB_PLATFORM_NAME[k] ?? k)}</span>${b}</div>`;
    }).join('') || '<span class="text-secondary">-</span>';
  } catch { $('#wb-logins').innerHTML = '<span class="text-secondary">浏览器离线，无法检测</span>'; }
  if ((wb.today?.failed ?? 0) > 0) guides.push({ level: 'warn', icon: '🔧', title: `今日 ${wb.today.failed} 个任务失败`, desc: '查看失败原因，可重试或交给 AI 修复队列。', nav: 'tasks', navLabel: '查看任务' });
  if ((wb.openFailures ?? 0) > 0) guides.push({ level: 'warn', icon: '🤖', title: `${wb.openFailures} 个提取失败待修复`, desc: 'AI 修复队列里有待处理的提取失败，可一键尝试自动修复。', nav: 'repair', navLabel: '去修复' });
  if ((wb.counts?.pending ?? 0) > 0) guides.push({ level: 'info', icon: '⏳', title: `${wb.counts.pending} 个任务排队中`, desc: '调度器会自动派发，无需操作，也可去任务列表查看进度。', nav: 'tasks', navLabel: '查看进度' });
  if (!guides.length) guides.push({ level: 'done', icon: '✅', title: '一切正常', desc: `浏览器在线、登录态完整、无失败待处理。最近一次成功采集：${wb.lastSuccessAt ? fmtTime(wb.lastSuccessAt) : '还没有'}。可以新建任务了。`, nav: 'tasks', navLabel: '新建任务' });
  const levelCls = { danger: 'bg-red-lt', warn: 'bg-orange-lt', info: 'bg-blue-lt', done: 'bg-green-lt' };
  $('#wb-guides').innerHTML = guides.map((g) => `
    <div class="list-group-item d-flex align-items-start py-3">
      <span class="badge ${levelCls[g.level]} me-3 mt-1">${g.icon}</span>
      <div class="flex-fill">
        <div class="font-weight-medium">${esc(g.title)}</div>
        <div class="text-secondary small mt-1">${esc(g.desc)}</div>
      </div>
      ${g.nav ? `<button class="btn btn-sm btn-outline-primary text-nowrap" data-wb-nav="${esc(g.nav)}">${esc(g.navLabel ?? '前往')}</button>` : ''}
    </div>`).join('');
}

/* ---------- 启动 ---------- */
function boot() {
  void refreshWorkbench(true).catch(() => {});
  void refreshTasks().catch((e) => { $('#task-tbody').innerHTML = `<tr><td class="text-center py-4 text-danger">服务连接失败: ${esc(e.message)}（请确认采集服务已启动）</td></tr>`; });
  void refreshStats().catch(() => {});
  void refreshHeader();
  void api('/system/version').then((v) => { $('#app-version').textContent = `v${v.version}`; }).catch(() => {});
  setInterval(() => { void refreshHeader(); }, 15_000);
  setInterval(() => { void refreshTasks().catch(() => {}); void refreshStats().catch(() => {}); }, 10_000);
  setInterval(() => { void refreshWorkbench().catch(() => {}); }, 20_000);

  // 工作台快捷操作
  $('#wb-btn-login')?.addEventListener('click', () => document.querySelector('[data-nav="login"]')?.click());
  $('#wb-btn-repair')?.addEventListener('click', () => document.querySelector('[data-nav="repair"]')?.click());
  $('#wb-btn-restart-browser')?.addEventListener('click', async () => {
    const btn = $('#wb-btn-restart-browser');
    btn.disabled = true; btn.textContent = '重启中…';
    try { await api('/browser/restart', { method: 'POST' }); } catch {}
    setTimeout(() => { btn.disabled = false; btn.textContent = '🔄 重启采集浏览器'; void refreshWorkbench(true).catch(() => {}); }, 6000);
  });
  $('#wb-btn-refresh-login')?.addEventListener('click', () => void refreshWorkbench(true).catch(() => {}));
}
boot();



/* ---------- Chrome 状态卡 ---------- */
async function refreshChromeStatus() {
  const st = await api('/chrome/status');
  const el = $('#chrome-status-body');
  if (st.found) {
    const srcLabel = st.source === 'cft' ? '<span class="badge bg-info-lt">Chrome for Testing</span>' : '<span class="badge bg-success-lt">系统 Chrome</span>';
    el.innerHTML = `${srcLabel} <code class="ms-1">${st.found}</code> <span class="text-success">✓ 可用</span>`;
    return;
  }
  const s = st.setup || {};
  const inProgress = ['checking', 'downloading', 'extracting'].includes(s.status);
  const pct = s.pct != null ? s.pct : 0;
  el.innerHTML = inProgress
    ? `<div class="mb-1"><span class="badge bg-blue-lt">${{ checking: '查询版本', downloading: `下载中 ${pct}%`, extracting: '解压中' }[s.status] || s.status}</span> ${s.version || ''}</div>
       <div class="progress mb-2" style="height: 6px"><div class="progress-bar" style="width: ${pct}%"></div></div>
       <span class="text-secondary tiny">下载完成后自动就绪，无需重启</span>`
    : s.status === 'error'
      ? `<span class="badge bg-danger-lt">未检测到 Chrome</span> <span class="text-danger small">${esc(s.error || '')}</span>
         <button class="btn btn-sm btn-primary ms-2" id="btn-chrome-dl">重试下载 Chrome for Testing</button>`
      : `<span class="badge bg-warning-lt">未检测到 Chrome</span> <span class="text-secondary small">采集需要 Chrome（120+），可一键下载官方便携版</span>
         <button class="btn btn-sm btn-primary ms-2" id="btn-chrome-dl">下载 Chrome for Testing</button>`;
  const btn = $('#btn-chrome-dl');
  if (btn) btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = '⏳ 已启动';
    void api('/chrome/download', { method: 'POST' }).then(() => setTimeout(() => void refreshChromeStatus().catch(() => {}), 3000));
    const poll = setInterval(() => {
      void refreshChromeStatus().then(() => { if (!$('#btn-chrome-dl')) clearInterval(poll); }).catch(() => {});
    }, 5000);
    setTimeout(() => clearInterval(poll), 10 * 60_000);
  });
}

/* ---------- AI 修复队列 ---------- */
const REPAIR_BADGE = {
  open: ['bg-warning-lt', '待修复'],
  patched: ['bg-info-lt', '补丁已生成·待合入'],
  applied: ['bg-success-lt', '已自动应用'],
  review_failed: ['bg-orange-lt', '互审未通过'],
  repair_failed: ['bg-danger-lt', '修复失败'],
  repair_timeout: ['bg-secondary-lt', '修复超时'],
};
async function refreshRepair() {
  const [fails, last] = await Promise.all([api('/repair/failures'), api('/repair/last').catch(() => null)]);
  const list = fails.failures || [];
  $('#repair-tbody').innerHTML = list.map((f) => {
    const [cls, label] = REPAIR_BADGE[f.status] ?? ['bg-secondary-lt', f.status];
    const ts = f.createdAt ? new Date(f.createdAt).toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '-') : '';
    const canRun = f.status === 'open';
    return `<tr>
      <td class="small text-secondary">${ts}</td>
      <td class="small">${esc(f.platform)}/${esc(f.action)}</td>
      <td class="small"><span class="badge bg-red-lt me-1">${esc(f.errorCode)}</span><span class="text-secondary">${esc((f.errorMessage || '').slice(0, 60))}</span></td>
      <td><span class="badge ${cls}">${label}</span></td>
      <td class="text-nowrap">${canRun ? `<button class="btn btn-sm btn-primary btn-repair-run" data-id="${esc(f.id)}">🤖 AI 修复</button>` : ''}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="5" class="text-secondary">队列为空</td></tr>';
  const card = $('#repair-last-card');
  if (last && last.taskId) {
    card.classList.remove('d-none');
    const rv = (last.reviews || []).map((r) => `<div class="small">· <b>${esc(r.reviewer)}</b>：${esc(r.verdict)}${(r.issues || []).length ? ' — ' + esc(r.issues.join('；').slice(0, 120)) : ''}</div>`).join('');
    $('#repair-last-body').innerHTML = `
      <div class="mb-1">任务 <code>${esc(last.taskId)}</code> · <span class="badge ${last.verdict === 'PASS_REVIEWED' ? 'bg-success-lt' : last.verdict === 'FAIL' ? 'bg-danger-lt' : 'bg-orange-lt'}">${esc(last.verdict)}</span></div>
      <div class="small text-secondary mb-1">${esc(last.url)}</div>
      <div class="small">重放验证：作者名 <b>${esc(last.newReplay?.authorName || '(空)')}</b> · 正文 <b>${esc((last.newReplay?.msg || '').slice(0, 40))}</b>（${last.newReplay?.durationMs ?? 0}ms）</div>
      ${rv}`;
  } else {
    card.classList.add('d-none');
  }
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.btn-repair-run');
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = '⏳ 已入队';
  api('/repair/run', { method: 'POST', body: { failId: btn.dataset.id } }).catch(() => {});
  // 轮询最近结论（LLM 修复 3~15 分钟）
  const t = setInterval(() => {
    void api('/repair/last').then((last) => {
      if (last && last.failId === btn.dataset.id) { clearInterval(t); void refreshRepair().catch(() => {}); }
    }).catch(() => {});
  }, 20_000);
  setTimeout(() => clearInterval(t), 20 * 60_000);
});

/* ---------- 采集脚本页 ---------- */
async function refreshSkills() {
  // ① 采集脚本矩阵（scrapers 注册表实况）
  const sc = await api('/scrapers');
  const rows = {};
  for (const s of sc.scrapers || []) {
    rows[s.platform] = rows[s.platform] || {};
    rows[s.platform][s.action] = s;
  }
  const cell = (s) => !s || !s.supported
    ? '<span class="text-secondary">➖ 不支持</span>'
    : s.scripted
      ? '<span class="badge bg-green-lt">✅ 脚本</span>'
      : '<span class="badge bg-yellow-lt">🚧 待开发</span>';
  $('#scrapers-matrix').innerHTML = Object.entries(rows).map(([p, acts]) =>
    `<tr><td class="font-weight-medium">${esc(p)}</td><td>${cell(acts.post)}</td><td>${cell(acts.group)}</td><td>${cell(acts.account)}</td></tr>`).join('')
    || '<tr><td colspan="4" class="text-secondary small">无数据</td></tr>';

  // ② AI 模块文件（剧本 + llm/mcp 配置）
  const ai = await api('/ai/files');
  const list = ai.files || [];
  $('#ai-files-list').innerHTML = list.map((f) => `
    <div class="col-md-3">
      <div class="card card-sm">
        <div class="card-body py-2">
          <div class="font-weight-medium text-truncate" title="${esc(f.file)}">${esc(f.file)}</div>
          <div class="text-secondary tiny">${(f.size / 1024).toFixed(1)}KB · 更新 ${esc(f.updatedAt)}</div>
          <button class="btn btn-sm btn-outline-secondary mt-1 btn-skill-view" data-file="${esc(f.file)}">查看内容</button>
        </div>
      </div>
    </div>`).join('') || '<div class="text-secondary small">无文件</div>';
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.btn-skill-view');
  if (!btn) return;
  void api(`/skills/content?file=${encodeURIComponent(btn.dataset.file)}`).then((r) => {
    $('#skill-content').textContent = r.content || '(空)';
    const det = $('#skill-content').closest('details');
    if (det) det.open = true;
  }).catch((ex) => { $('#skill-content').textContent = '加载失败: ' + ex.message; });
});

/* ---------- 图片放大（事件委托：详情/媒体区所有图点击全屏） ---------- */
document.addEventListener('click', (e) => {
  const t = e.target;
  if (t instanceof HTMLElement && t.tagName === 'IMG' && (t.closest('.post-media') || t.closest('.media-preview'))) {
    const lb = document.getElementById('lightbox');
    if (lb) { lb.querySelector('img').src = t.src; lb.style.display = 'flex'; }
  } else if (t instanceof HTMLElement && t.id === 'lightbox') {
    t.style.display = 'none';
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { const lb = document.getElementById('lightbox'); if (lb) lb.style.display = 'none'; } });

/* ---------- 账号管理（增删改查 / 导入导出 / 一键自动登录含 2FA） ---------- */
function toast(msg) {
  let el = document.getElementById('acc-toast');
  if (!el) { el = document.createElement('div'); el.id = 'acc-toast';
    el.style.cssText = 'position:fixed;top:16px;right:16px;z-index:9999;background:#1d2733;color:#fff;padding:10px 16px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25);font-size:14px';
    document.body.appendChild(el);
  }
  el.textContent = msg; el.style.opacity = '1';
  clearTimeout(el._t); el._t = setTimeout(() => { el.style.opacity = '0'; }, 3000);
}
const ACC_METHOD_LABEL = { password: '密码', oauth_google: 'Google OAuth', manual: '人工' };
const ACC_STATUS = {
  logged_in: ['bg-success-lt', '已登录'], logged_out: ['bg-secondary-lt', '未登录'],
  needs_2fa: ['bg-warning-lt', '待 2FA'], needs_manual: ['bg-warning-lt', '需人工'],
  login_failed: ['bg-danger-lt', '登录失败'], disabled: ['bg-secondary-lt', '已禁用'], unknown: ['bg-secondary-lt', '未检测'],
};
let accountsCache = [];
let editAccountId = null; // null=新增
let accPollTimer = null;

async function refreshAccounts() {
  try {
    const r = await api('/accounts');
    accountsCache = r.accounts ?? [];
    renderAccounts();
  } catch (ex) { $('#acc-tbody').innerHTML = `<tr><td colspan="7" class="text-danger">加载失败: ${esc(ex.message)}</td></tr>`; }
}

function renderAccounts() {
  const tb = $('#acc-tbody');
  if (!accountsCache.length) { tb.innerHTML = '<tr><td colspan="7" class="text-secondary">还没有账号。点右上角「添加账号」录入登录信息，即可一键自动登录。</td></tr>'; return; }
  tb.innerHTML = accountsCache.map((a) => {
    const [cls, lbl] = ACC_STATUS[a.status] ?? ACC_STATUS.unknown;
    const flags = [a.hasPassword ? '密码' : null, a.hasCookies ? 'cookie 快照' : null].filter(Boolean).join(' + ') || '无凭据';
    const oauthBusy = accLoginBusy(a.id);
    return `<tr>
      <td class="font-weight-medium">${esc(a.platform)}</td>
      <td><div>${esc(a.username ?? a.label ?? '—')}</div>${a.label ? `<div class="small text-secondary">${esc(a.label)}</div>` : ''}<div class="small text-secondary">${esc(flags)}</div></td>
      <td class="small">${ACC_METHOD_LABEL[a.loginMethod] ?? esc(a.loginMethod)}</td>
      <td class="small">${a.hasTotp ? 'TOTP ✓' : '—'}${a.recoveryCodesLeft ? `<div class="text-secondary small">备用码×${a.recoveryCodesLeft}</div>` : ''}</td>
      <td><span class="badge ${cls}">${lbl}</span>${a.lastError ? `<div class="small text-danger" title="${esc(a.lastError)}">${esc(a.lastError.slice(0, 24))}…</div>` : ''}</td>
      <td class="small text-secondary">${a.lastLoginAt ? fmtTime(a.lastLoginAt) : '—'}</td>
      <td class="text-nowrap">
        <button class="btn btn-sm btn-outline-primary btn-acc-login" data-id="${a.id}" ${oauthBusy ? 'disabled' : ''}>${oauthBusy ? '登录中…' : '登录'}</button>
        <button class="btn btn-sm btn-ghost-secondary btn-acc-cred" data-id="${a.id}" title="查看密码/TOTP 凭据">凭据</button>
        <button class="btn btn-sm btn-ghost-secondary btn-acc-check" data-id="${a.id}" title="检测登录态">检测</button>
        <button class="btn btn-sm btn-ghost-secondary btn-acc-edit" data-id="${a.id}" title="编辑">✎</button>
        <button class="btn btn-sm btn-ghost-danger btn-acc-del" data-id="${a.id}" title="删除">✕</button>
      </td>
    </tr>`;
  }).join('');
}

const accLoginBusy = (id) => Boolean(accActiveJobs[id]);
const accActiveJobs = {}; // accountId -> jobId

function openAccountModal(a = null) {
  editAccountId = a?.id ?? null;
  $('#acc-edit-title').textContent = a ? '编辑账号' : '添加账号';
  $('#acc-platform').value = a?.platform ?? 'facebook';
  $('#acc-label').value = a?.label ?? '';
  $('#acc-username').value = a?.username ?? '';
  $('#acc-password').value = '';
  $('#acc-method').value = a?.loginMethod ?? 'password';
  $('#acc-totp').value = '';
  $('#acc-recovery').value = '';
  $('#acc-notes').value = a?.notes ?? '';
  $('#acc-pass-hint').textContent = a?.hasPassword ? '（已保存，留空不修改）' : '';
  $('#acc-totp-hint').textContent = a?.hasTotp ? '（已保存，留空不修改）' : '';
  // Google 依赖账号选项（oauth_google 的依赖账号选 google 平台；2026-11-15 google 一等公民）
  const sel = $('#acc-oauth');
  sel.innerHTML = '<option value="">选择 Google 依赖账号…</option>' +
    accountsCache.filter((x) => x.platform === 'google').map((x) => `<option value="${x.id}">${esc(x.username ?? x.label ?? x.id.slice(0, 8))}</option>`).join('');
  sel.value = a?.oauthAccountId ?? '';
  sel.closest('.col-6').style.display = $('#acc-method').value === 'oauth_google' ? '' : 'none';
  showModal($('#modal-account-edit'));
}

async function saveAccount() {
  const body = {
    platform: $('#acc-platform').value,
    label: $('#acc-label').value || null,
    username: $('#acc-username').value || null,
    loginMethod: $('#acc-method').value,
    oauthAccountId: $('#acc-oauth').value || null,
    notes: $('#acc-notes').value || null,
  };
  const pwd = $('#acc-password').value;
  const totp = $('#acc-totp').value.trim();
  const rec = $('#acc-recovery').value.trim();
  if (pwd || !editAccountId) body.password = pwd || null;
  if (totp || !editAccountId) body.totpSecret = totp || null;
  if (rec) body.recoveryCodes = rec;
  try {
    if (editAccountId) await api(`/accounts/${editAccountId}`, { method: 'PUT', body });
    else await api('/accounts', { method: 'POST', body });
    hideModal($('#modal-account-edit'));
    await refreshAccounts();
  } catch (ex) { alert('保存失败: ' + ex.message); }
}

// 凭据展开行：同屏最多展开一行；再次点击收起（默认脱敏，点击才拉明文）
async function toggleAccCred(btn, a) {
  const old = document.querySelector('.acc-cred-row');
  const wasOpen = old && old.dataset.id === a.id;
  if (old) { clearInterval(old._credTimer); old.remove(); }
  document.querySelectorAll('.btn-acc-cred').forEach((b) => { b.textContent = '凭据'; });
  if (wasOpen) return;
  btn.textContent = '收起';
  const tr = document.createElement('tr');
  tr.className = 'acc-cred-row bg-light';
  tr.dataset.id = a.id;
  tr.innerHTML = '<td colspan="7"><div class="py-2 small acc-cred-body text-secondary">加载凭据中…</div></td>';
  btn.closest('tr').after(tr);
  try {
    const c = await api(`/accounts/${a.id}/credentials`);
    const body = tr.querySelector('.acc-cred-body');
    const rows = [
      ['密码', c.password == null ? '<span class="text-secondary">未保存</span>' : `<code class="cred-pwd" style="font-size:15px">${esc(c.password)}</code> <button class="btn btn-sm btn-ghost-secondary cred-copy" data-copy="${esc(c.password)}" title="复制">⧉复制</button>`],
      ['TOTP 密钥', c.totpSecret == null ? '<span class="text-secondary">未保存</span>' : `<code class="cred-totp-secret">${esc(c.totpSecret)}</code> <button class="btn btn-sm btn-ghost-secondary cred-copy" data-copy="${esc(c.totpSecret)}" title="复制">⧉复制</button>`],
    ];
    body.innerHTML = rows.map(([k, v]) => `<div class="mb-1"><span class="text-secondary" style="display:inline-block;width:88px">${k}：</span>${v}</div>`).join('')
      + (c.totpCode == null ? '' : `<div><span class="text-secondary" style="display:inline-block;width:88px">TOTP 码：</span><code class="cred-totp-code font-weight-bold" style="font-size:22px;letter-spacing:4px">${esc(c.totpCode)}</code> <span class="text-secondary">（<span class="cred-totp-remain">${c.totpRemaining}s</span> 后刷新）</span></div>`);
    const remainEl = tr.querySelector('.cred-totp-remain');
    const codeEl = tr.querySelector('.cred-totp-code');
    if (remainEl && codeEl) {
      let remain = c.totpRemaining ?? 30;
      const tick = async () => {
        remain -= 1;
        if (remain <= 0) {
          try { const c2 = await api(`/accounts/${a.id}/credentials`); if (c2.totpCode) codeEl.textContent = c2.totpCode; remain = c2.totpRemaining ?? 30; } catch { /* 保持旧码 */ }
        }
        remainEl.textContent = `${remain}s`;
      };
      tr._credTimer = setInterval(tick, 1000);
    }
    body.querySelectorAll('.cred-copy').forEach((cp) => cp.addEventListener('click', () => {
      navigator.clipboard?.writeText(cp.dataset.copy ?? '').then(() => { cp.textContent = '✓已复制'; setTimeout(() => (cp.textContent = '⧉复制'), 1500); });
    }));
  } catch (ex) {
    tr.querySelector('.acc-cred-body').innerHTML = `<span class="text-danger">加载失败: ${esc(ex.message)}</span>`;
  }
}

async function startLoginFlow(a) {
  try {
    const r = await api(`/accounts/${a.id}/login`, { method: 'POST' });
    accActiveJobs[a.id] = r.jobId;
    renderAccounts();
    openLoginModal(r.jobId, a);
    startAccPoll();
  } catch (ex) { alert('启动失败: ' + ex.message); }
}

function openLoginModal(jobId, a) {
  $('#modal-account-login').dataset.jobId = jobId;
  $('#acc-login-status').innerHTML = `<span class="badge bg-azure-lt">${esc(a.platform)}/${esc(a.username ?? a.label ?? '')} · 启动中…</span>`;
  $('#acc-login-steps').innerHTML = '';
  showModal($('#modal-account-login'));
}

function startAccPoll() {
  if (accPollTimer) return;
  accPollTimer = setInterval(async () => {
    for (const [accId, jobId] of Object.entries(accActiveJobs)) {
      try {
        const j = await api(`/accounts/login/${jobId}`);
        const steps = $('#acc-login-steps');
        if (steps && $('#modal-account-login').dataset.jobId === jobId) {
          $('#acc-login-status').innerHTML = j.status === 'success' ? '<span class="badge bg-success-lt">登录成功 ✓</span>'
            : j.status === 'needs_manual' ? '<span class="badge bg-warning-lt">需要人工接管（去 Chrome 窗口完成挑战）</span>'
            : j.status === 'failed' ? `<span class="badge bg-danger-lt">失败: ${esc(j.error ?? '')}</span>`
            : '<span class="badge bg-azure-lt">进行中…</span>';
          steps.innerHTML = j.steps.map((s) => `<div class="${s.kind === 'warn' ? 'text-warning' : s.kind === 'error' ? 'text-danger' : s.kind === 'ok' ? 'text-success' : ''}">[${new Date(s.at).toLocaleTimeString()}] ${esc(s.msg)}</div>`).join('');
          steps.scrollTop = steps.scrollHeight;
        }
        if (j.status !== 'running' && j.status !== 'needs_manual') {
          delete accActiveJobs[accId];
          await refreshAccounts();
        }
      } catch { /* 轮询容错 */ }
    }
    if (!Object.keys(accActiveJobs).length && accPollTimer) { clearInterval(accPollTimer); accPollTimer = null; }
  }, 2000);
}

// 事件委托：列表按钮
$('#acc-tbody')?.closest('.card')?.addEventListener?.('click', () => {});
document.addEventListener('click', async (e) => {
  const t = e.target;
  if (!(t instanceof HTMLElement)) return;
  const loginBtn = t.closest('.btn-acc-login');
  if (loginBtn) { const a = accountsCache.find((x) => x.id === loginBtn.dataset.id); if (a) startLoginFlow(a); return; }
  const checkBtn = t.closest('.btn-acc-check');
  if (checkBtn) {
    const a = accountsCache.find((x) => x.id === checkBtn.dataset.id);
    if (!a) return;
    try { const r = await api(`/accounts/${a.id}/check`, { method: 'POST' }); await refreshAccounts();
      t.textContent = r.loggedIn ? '✓已登录' : '✗未登录'; setTimeout(() => (t.textContent = '检测'), 2000);
    } catch (ex) { alert('检测失败: ' + ex.message); }
    return;
  }
  const credBtn = t.closest('.btn-acc-cred');
  if (credBtn) { const a = accountsCache.find((x) => x.id === credBtn.dataset.id); if (a) void toggleAccCred(credBtn, a); return; }
  const editBtn = t.closest('.btn-acc-edit');
  if (editBtn) { openAccountModal(accountsCache.find((x) => x.id === editBtn.dataset.id)); return; }
  const delBtn = t.closest('.btn-acc-del');
  if (delBtn) {
    const a = accountsCache.find((x) => x.id === delBtn.dataset.id);
    if (a && confirm(`删除账号 ${a.platform}/${a.username ?? a.label}？已存登录凭据一并删除。`)) {
      await api(`/accounts/${a.id}`, { method: 'DELETE' }); await refreshAccounts();
    }
  }
});

$('#btn-acc-add')?.addEventListener('click', () => openAccountModal());
$('#btn-acc-save')?.addEventListener('click', () => void saveAccount());
$('#acc-method')?.addEventListener('change', () => { $('#acc-oauth').closest('.col-6').style.display = $('#acc-method').value === 'oauth_google' ? '' : 'none'; });
$('#btn-acc-login-all')?.addEventListener('click', async () => {
  if (!confirm('对所有账号串行执行自动登录（同平台依次进行，避免并发风控）？')) return;
  try { await api('/accounts/login-all', { method: 'POST' }); toast('批量登录已启动'); }
  catch (ex) { alert('启动失败: ' + ex.message); }
});
$('#btn-acc-check-all')?.addEventListener('click', async () => {
  try { await api('/accounts/check-all', { method: 'POST' }); await refreshAccounts(); } catch (ex) { alert('检测失败: ' + ex.message); }
});
$('#btn-acc-export')?.addEventListener('click', () => {
  const withSecrets = confirm('是否包含明文密码 / TOTP 密钥 / 备用码？\n「确定」= 含凭据导出（文件请妥善保管）\n「取消」= 脱敏导出（推荐）');
  if (withSecrets && !confirm('再次确认：导出文件将包含全部账号的明文登录凭据，确定继续？')) return;
  api(`/accounts/export${withSecrets ? '?include=secrets' : ''}`).then((r) => {
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `magpie-accounts-${new Date().toISOString().slice(0, 10)}${withSecrets ? '-SECRETS' : ''}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  }).catch((ex) => alert('导出失败: ' + ex.message));
});
$('#btn-acc-import')?.addEventListener('click', () => { $('#acc-import-text').value = ''; showModal($('#modal-account-import')); });
$('#btn-acc-import-go')?.addEventListener('click', async () => {
  try {
    const parsed = JSON.parse($('#acc-import-text').value);
    const body = Array.isArray(parsed) ? { accounts: parsed } : parsed;
    const r = await api('/accounts/import', { method: 'POST', body });
    hideModal($('#modal-account-import'));
    await refreshAccounts();
    alert(`导入 ${r.created} 条，跳过 ${r.skipped} 条${r.errors?.length ? '\n' + r.errors.slice(0, 3).join('\n') : ''}`);
  } catch (ex) { alert('导入失败（JSON 格式错误？）: ' + ex.message); }
});
$('#btn-acc-login-close')?.addEventListener('click', () => hideModal($('#modal-account-login')));

// 切到登录页时同时刷新账号列表
const origRefreshLogin = refreshLogin;
refreshLogin = async function () { await origRefreshLogin(); await refreshAccounts(); };

// API 文档页：点击示例代码复制
document.addEventListener('click', (e) => {
  const pre = e.target.closest('.api-sample');
  if (!pre) return;
  navigator.clipboard.writeText(pre.textContent || '').then(() => {
    const orig = pre.title;
    pre.title = '已复制 ✓';
    setTimeout(() => { pre.title = orig; }, 1200);
  });
});

// API 文档页：Base URL 显示当前站点地址
try { const el = document.getElementById('api-base-url'); if (el) el.value = location.origin; } catch {}
