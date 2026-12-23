// ===== API 封装 =====
const API = {
  base: '.',
  async req(method, url, data = null) {
    const opts = { method, headers: { 'X-PanPilot': '1' } };
    if (data && method !== 'GET') {
      if (data instanceof FormData) {
        opts.body = data;
      } else {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(data);
      }
    }
    const res = await fetch(this.base + url, opts);
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && json.error === 'unauthorized') {
      showPage('auth');
      throw new Error('unauthorized');
    }
    if (res.status === 401 && json.error === 'admin_required') {
      location.reload();
      throw new Error('请重新登录控制台');
    }
    if (!res.ok) {
      throw new Error(json.error || json.message || `HTTP ${res.status}`);
    }
    if (json.success === false) {
      const failures = json.errors || [];
      throw new Error(json.error || json.detail || (failures.length
        ? `有 ${failures.length} 项操作失败：${failures.slice(0, 3).join('、')}` : '操作失败'));
    }
    return json;
  },
  get(url) { return this.req('GET', url); },
  post(url, data) { return this.req('POST', url, data); },

  authStatus() { return this.get('/api/auth/status'); },
  quota() { return this.get('/api/quota'); },
  list(path = '/') { return this.get('/api/list?path=' + encodeURIComponent(path)); },
  mkdir(path) { return this.post('/api/mkdir', { path }); },
  delete(paths) { return this.post('/api/delete', { paths }); },
  rename(from, to) { return this.post('/api/rename', { from, to }); },
  move(paths, dest) { return this.post('/api/move', { paths, dest }); },
  copy(paths, dest) { return this.post('/api/copy', { paths, dest }); },
  search(keyword, path = '/') { return this.get('/api/search?keyword=' + encodeURIComponent(keyword) + '&path=' + encodeURIComponent(path)); },
  meta(path) { return this.get('/api/meta?path=' + encodeURIComponent(path)); },
  recycle() { return this.get('/api/recycle'); },
  restore(fs_id) { return this.post('/api/restore', { fs_id }); },
  downloadToServer(paths, localDir) { return this.post('/api/download-to-server', { paths, local_dir: localDir }); },
  upload(file, path) {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('path', path);
    return this.req('POST', '/api/upload', fd);
  },
  uploadServer(localPaths, path) { return this.post('/api/upload-server', { local_paths: localPaths, path }); },
  download(path) { window.open(this.base + '/api/download?path=' + encodeURIComponent(path), '_blank'); },
  preview(path) { return this.get('/api/preview?path=' + encodeURIComponent(path)); },
  previewUrl(path) { return this.base + '/api/preview?path=' + encodeURIComponent(path); },
  thumbnailUrl(path) { return this.base + '/api/thumbnail?path=' + encodeURIComponent(path); },
  offlineAdd(url, path) { return this.post('/api/offline/add', { url, path }); },
  offlineList() { return this.get('/api/offline/list'); },
  offlineCancel(taskId) { return this.post('/api/offline/cancel', { task_id: taskId }); },
  serverFiles(path) { return this.get('/api/server-files?path=' + encodeURIComponent(path)); },
  task(tid) { return this.get('/api/tasks/' + tid); },
  tasks() { return this.get('/api/tasks'); },
  cancelTask(tid) { return this.post('/api/tasks/' + tid + '/cancel'); },
  pauseTask(tid) { return this.post('/api/tasks/' + tid + '/pause'); },
  resumeTask(tid) { return this.post('/api/tasks/' + tid + '/resume'); },
  downloadLink(path) { return this.get('/api/download-link?path=' + encodeURIComponent(path)); },
  shareLink(url, pwd) { return this.post('/api/share-link', { url, pwd }); },
  shareDownloadToServer(url, pwd, local_dir) { return this.post('/api/share-download-to-server', { url, pwd, local_dir }); },
  backupJobs() { return this.get('/api/backup/jobs'); },
  backupCreate(data) { return this.post('/api/backup/jobs', data); },
  backupDelete(id) { return this.req('DELETE', '/api/backup/jobs/' + id); },
  backupToggle(id) { return this.post('/api/backup/jobs/' + id + '/toggle'); },
  backupRun(id) { return this.post('/api/backup/jobs/' + id + '/run'); },
  backupLogs(id) { return this.get('/api/backup/jobs/' + id + '/logs'); },
  cacheStatus() { return this.get('/api/cache/status'); },
  cacheClear(target) { return this.post('/api/cache/clear', { target }); }
};

// ===== 状态 =====
const State = {
  currentPath: '/',
  viewMode: localStorage.getItem('viewMode') || 'list',
  selectedItems: new Set(),
  fileList: [],
  page: 'files',
  quota: null,
  tasks: {},
  taskTimer: null,
  contextItem: null,
  listRequest: 0,
  searchKeyword: ''
};

const ServerBrowser = {
  currentPath: '/files/downloads',
  items: [],
  selected: new Set()
};

const DownloadDirBrowser = {
  requestId: 0,
  busy: false,
  canManage: false,
  currentPath: '/files/downloads',
  selectedPath: '/files/downloads',
  items: []
};

// ===== 工具函数 =====
function fmtSize(bytes) {
  if (bytes === 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(2) + ' ' + units[i];
}
function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts * 1000);
  return d.toLocaleString('zh-CN');
}
function getIcon(item) {
  if (item.isdir) return '📁';
  const ext = item.name.split('.').pop().toLowerCase();
  const map = {
    jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', bmp: '🖼️', webp: '🖼️',
    mp4: '🎬', mkv: '🎬', avi: '🎬', mov: '🎬', webm: '🎬',
    mp3: '🎵', wav: '🎵', flac: '🎵', ogg: '🎵', m4a: '🎵',
    pdf: '📄', doc: '📄', docx: '📄', txt: '📄', md: '📄',
    zip: '📦', rar: '📦', '7z': '📦', tar: '📦', gz: '📦',
    exe: '⚙️', dmg: '⚙️', pkg: '⚙️', deb: '⚙️', rpm: '⚙️'
  };
  return map[ext] || '📄';
}

function isImage(name) {
  const ext = name.split('.').pop().toLowerCase();
  return ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(ext);
}

function renderIcon(item) {
  if (State.page !== 'recycle' && !item.isdir && isImage(item.name)) {
    return `<img src="${escapeHtml(API.thumbnailUrl(item.path))}" class="thumb-img" onerror="this.style.display='none'">`;
  }
  return getIcon(item);
}
function toast(msg, type = 'success') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}
function joinPath(a, b) {
  if (!a || a === '/') return '/' + b;
  return a.replace(/\/+$/, '') + '/' + b;
}
function basename(p) {
  return p.split('/').pop();
}

// ===== 服务器文件浏览器 =====
async function loadServerFiles(path) {
  try {
    const res = await API.serverFiles(path);
    ServerBrowser.currentPath = res.path;
    ServerBrowser.items = res.items || [];
    ServerBrowser.selected.clear();
    renderServerFiles();
    renderServerBreadcrumb();
    updateServerStatus();
    document.getElementById('server-check-all').checked = false;
  } catch (e) {
    toast(e.message, 'error');
  }
}

function renderServerBreadcrumb() {
  const parts = ServerBrowser.currentPath.slice(State.downloadRoot.lastIndexOf('/')).split('/').filter(Boolean);
  let html = `<a data-path="/">/</a>`;
  let acc = State.downloadRoot.slice(0, State.downloadRoot.lastIndexOf('/'));
  for (const part of parts) {
    acc += '/' + part;
    html += `<span class="sep">/</span><a data-path="${escapeHtml(acc)}">${escapeHtml(part)}</a>`;
  }
  const el = document.getElementById('server-breadcrumb');
  el.innerHTML = html;
  el.querySelectorAll('a').forEach(a => {
    a.addEventListener('click', () => loadServerFiles(a.dataset.path));
  });
}

function renderServerFiles() {
  const container = document.getElementById('server-file-list');
  if (!ServerBrowser.items.length) {
    container.innerHTML = '<div style="padding:40px;text-align:center;color:#999;">空目录</div>';
    return;
  }
  container.innerHTML = ServerBrowser.items.map(item => {
    const checked = ServerBrowser.selected.has(item.path) ? 'checked' : '';
    const selectedClass = checked ? 'selected' : '';
    return `
      <div class="server-file-item ${selectedClass}" data-path="${escapeHtml(item.path)}" data-isdir="${item.isdir}">
        <label class="srv-check" onclick="event.stopPropagation()">
          <input type="checkbox" ${checked} data-path="${escapeHtml(item.path)}">
        </label>
        <span class="srv-icon">${item.isdir ? '📁' : getIcon(item)}</span>
        <span class="srv-name">${escapeHtml(item.name)}</span>
        <span class="srv-size">${item.isdir ? '-' : fmtSize(item.size)}</span>
        <span class="srv-time">${fmtTime(item.mtime)}</span>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.server-file-item').forEach(row => {
    const path = row.dataset.path;
    const isdir = row.dataset.isdir === 'true';

    row.addEventListener('click', (e) => {
      if (e.target.closest('.srv-check')) return;
      if (isdir) {
        loadServerFiles(path);
      }
    });

    row.addEventListener('dblclick', (e) => {
      if (e.target.closest('.srv-check')) return;
      if (isdir) {
        loadServerFiles(path);
      }
    });
  });

  container.querySelectorAll('.srv-check input').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const path = e.target.dataset.path;
      if (e.target.checked) ServerBrowser.selected.add(path);
      else ServerBrowser.selected.delete(path);
      renderServerFiles();
      updateServerStatus();
      const all = ServerBrowser.items.every(i => ServerBrowser.selected.has(i.path));
      document.getElementById('server-check-all').checked = all;
    });
  });
}

function updateServerStatus() {
  const n = ServerBrowser.selected.size;
  document.getElementById('server-status').textContent = `已选择 ${n} 项`;
}

// ===== 下载目录浏览器 =====
const folderEditor = document.getElementById('folder-editor');
const folderName = document.getElementById('folder-name');
const folderError = document.getElementById('folder-error');

function editFolder(mode) {
  const browser = DownloadDirBrowser;
  const selected = browser.items.find(item => item.path === browser.selectedPath);
  if (mode === 'rename' && !selected) return;
  browser.editing = mode;
  browser.oldName = mode === 'rename' ? selected.name : undefined;
  folderName.value = browser.oldName || '';
  folderError.textContent = '';
  document.getElementById('folder-tools').classList.toggle('hidden', !!mode);
  folderEditor.classList.toggle('hidden', !mode);
  document.getElementById('folder-save').textContent = mode === 'rename' ? '保存' : '创建';
  updateDownloadServerSelectedDir();
  if (mode) {
    folderName.focus();
    folderName.select();
  }
}

async function loadDownloadServerDirs(path, selectedPath) {
  const browser = DownloadDirBrowser;
  const requestId = ++browser.requestId;
  browser.busy = true;
  browser.selectedPath = '';
  editFolder(null);
  try {
    const res = await API.serverFiles(path);
    if (requestId !== browser.requestId) return;
    browser.currentPath = res.path;
    browser.items = (res.items || []).filter(i => i.isdir && i.path !== State.backupRoot);
    browser.canManage = res.can_manage;
    browser.selectedPath = selectedPath || (res.path === '/' ? '' : res.path);
    renderDownloadServerDirs();
    renderDownloadServerBreadcrumb();
    document.querySelector('#download-server-dir-list .selected')?.scrollIntoView({block: 'nearest'});
  } catch (e) {
    if (requestId === browser.requestId) folderError.textContent = e.message;
  } finally {
    if (requestId === browser.requestId) {
      browser.busy = false;
      updateDownloadServerSelectedDir();
    }
  }
}

async function saveFolder(event) {
  event.preventDefault();
  const browser = DownloadDirBrowser;
  if (!browser.editing || browser.busy) return;
  const name = folderName.value.trim();
  if (!name) {
    folderError.textContent = '请输入文件夹名称';
    return;
  }
  const parent = browser.currentPath;
  const oldName = browser.oldName;
  const requestId = browser.requestId;
  browser.busy = true;
  folderError.textContent = '';
  updateDownloadServerSelectedDir();
  try {
    const result = await API.post('/api/server-folders', {parent, name, old_name: oldName});
    if (browser.requestId !== requestId) return;
    await loadDownloadServerDirs(parent, result.path);
  } catch (e) {
    if (browser.requestId !== requestId) return;
    browser.busy = false;
    updateDownloadServerSelectedDir();
    folderError.textContent = e.message;
    folderName.focus();
  }
}

function renderDownloadServerBreadcrumb() {
  const parts = DownloadDirBrowser.currentPath.slice(State.downloadRoot.length).split('/').filter(Boolean);
  let acc = State.downloadRoot;
  let html = `<a data-path="${escapeHtml(acc)}">downloads</a>`;
  for (const part of parts) {
    acc += '/' + part;
    html += `<span class="sep">/</span><a data-path="${escapeHtml(acc)}">${escapeHtml(part)}</a>`;
  }
  const el = document.getElementById('download-server-breadcrumb');
  el.innerHTML = html;
  el.querySelectorAll('a').forEach(a => {
    a.addEventListener('click', () => loadDownloadServerDirs(a.dataset.path));
  });
}

function renderDownloadServerDirs() {
  const container = document.getElementById('download-server-dir-list');
  if (!DownloadDirBrowser.items.length) {
    container.innerHTML = '<div style="padding:40px;text-align:center;color:#999;">空目录</div>';
    return;
  }
  container.innerHTML = DownloadDirBrowser.items.map(item => {
    const selectedClass = item.path === DownloadDirBrowser.selectedPath ? 'selected' : '';
    return `
      <div class="server-file-item ${selectedClass}" data-path="${escapeHtml(item.path)}"
           style="cursor:pointer;">
        <span class="srv-icon">📁</span>
        <span class="srv-name">${escapeHtml(item.name)}</span>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.server-file-item').forEach(row => {
    const path = row.dataset.path;
    row.addEventListener('click', () => {
      DownloadDirBrowser.selectedPath = path;
      container.querySelector('.selected')?.classList.remove('selected');
      row.classList.add('selected');
      updateDownloadServerSelectedDir();
    });
    row.addEventListener('dblclick', () => {
      loadDownloadServerDirs(path);
    });
  });
}

function updateDownloadServerSelectedDir() {
  const {busy, editing, canManage, selectedPath, currentPath} = DownloadDirBrowser;
  const blocked = busy || !!editing;
  document.getElementById('download-server-breadcrumb').inert = blocked;
  document.getElementById('download-server-dir-list').inert = blocked;
  document.getElementById('folder-create').disabled = blocked || !canManage;
  document.getElementById('folder-rename').disabled = blocked || !canManage || !selectedPath || selectedPath === currentPath;
  document.getElementById('btn-download-server-confirm').disabled = blocked || !selectedPath;
  for (const control of folderEditor.elements) control.disabled = busy;
  document.getElementById('download-server-selected-dir').textContent =
    selectedPath ? `保存到：${selectedPath}` : (busy ? '正在加载…' : '请选择保存目录');
}

// ===== 页面切换 =====
function showPage(name) {
  document.getElementById('auth-page').classList.toggle('hidden', name !== 'auth');
  document.getElementById('main-page').classList.toggle('hidden', name !== 'main');
}

// ===== 主题切换 =====
function initTheme() {
  const saved = localStorage.getItem('theme') || 'light';
  document.documentElement.setAttribute('data-theme', saved);
  updateThemeIcon(saved);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'light';
  const next = current === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('theme', next);
  updateThemeIcon(next);
}

function updateThemeIcon(theme) {
  const btn = document.getElementById('btn-theme-toggle');
  if (btn) btn.textContent = theme === 'light' ? '🌙' : '☀️';
}

// ===== 授权 =====
async function initAuth() {
  const admin = await API.get('/api/session');
  document.getElementById('admin-login').classList.toggle('hidden', admin.authenticated);
  document.getElementById('drive-login').classList.toggle('hidden', !admin.authenticated);
  showPage('auth');
  if (!admin.authenticated) return;
  const status = await API.authStatus();
  ServerBrowser.currentPath = status.downloads;
  DownloadDirBrowser.currentPath = status.downloads;
  DownloadDirBrowser.selectedPath = status.downloads;
  State.sdLastDir = status.downloads;
  State.downloadRoot = status.downloads;
  State.backupRoot = status.backup;
  document.getElementById('backup-source').placeholder = status.backup;
  if (status.authorized) {
    showPage('main');
    await initMain();
  }
}

for (const id of ['admin-login', 'drive-login']) {
  document.getElementById(id).addEventListener('submit', async e => {
    e.preventDefault();
    const msg = document.getElementById('auth-msg');
    const form = e.currentTarget;
    const button = form.querySelector('button');
    msg.textContent = '';
    button.disabled = true;
    try {
      if (id === 'admin-login') {
        await API.post('/api/session', {password: document.getElementById('admin-password').value});
      } else {
        await API.post('/api/auth', {bduss: document.getElementById('bduss').value.trim(),
                                    stoken: document.getElementById('stoken').value.trim()});
      }
      form.reset();
      await initAuth();
    } catch (error) {
      msg.className = 'auth-msg error';
      msg.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
for (const id of ['admin-exit', 'admin-logout']) {
  document.getElementById(id).addEventListener('click', async () => {
    await API.req('DELETE', '/api/session');
    location.reload();
  });
}

// ===== 主界面初始化 =====
async function initMain() {
  initTheme();
  try { await loadQuota(); } catch (e) { console.error('loadQuota:', e); }
  try { initEvents(); } catch (e) { console.error('initEvents:', e); }
  applyViewMode();
  try { await navigateTo('/', location.hash === '#/tasks' ? 'tasks' : 'files'); } catch (e) { console.error('navigateTo:', e); }
  startTaskPolling();
}

async function loadQuota() {
  try {
    State.quota = await API.quota();
    const used = fmtSize(State.quota.used);
    const total = fmtSize(State.quota.quota);
    document.getElementById('quota-text').textContent = `${used} / ${total}`;
  } catch (e) { console.error(e); }
}

// ===== 导航与文件列表 =====
async function navigateTo(path, page = 'files') {
  if (page === 'tasks' || location.hash === '#/tasks') {
    history.replaceState(null, '', page === 'tasks' ? '#/tasks' : location.pathname + location.search);
  }
  State.currentPath = path;
  State.page = page;
  State.contextItem = null;
  hideContextMenu();
  State.selectedItems.clear();
  State.searchKeyword = '';
  const clearBtn = document.getElementById('btn-clear-search');
  if (clearBtn) clearBtn.classList.add('hidden');

  updateSidebarActive();
  renderBreadcrumb();
  updateToolbar();
  await refreshList();
}

async function refreshList() {
  const container = document.getElementById('file-list');
  const requestId = ++State.listRequest;
  State.fileList = [];
  container.innerHTML = '<div class="spinner"></div>';
  updateStatus('加载中...');

  try {
    let items = [];
    if (State.page === 'recycle') {
      State.selectedItems.clear();
      updateToolbar();
      const res = await API.recycle();
      items = res.items || [];
    } else if (State.page === 'offline') {
      renderOffline();
      return;
    } else if (State.page === 'tasks') {
      renderTasksPage();
      return;
    } else if (State.page === 'backup') {
      renderBackupPage();
      return;
    } else {
      const res = await API.list(State.currentPath);
      items = res.items || [];
    }
    if (requestId !== State.listRequest) return;
    State.fileList = items;
    renderFileList();
    updateStatus(`共 ${items.length} 项`);
  } catch (e) {
    if (requestId !== State.listRequest) return;
    container.innerHTML = `<div class="empty-state"><div class="icon">⚠️</div><div>加载失败: ${escapeHtml(e.message)}</div></div>`;
    updateStatus('加载失败');
  }
}

function selectionKey(item) {
  return State.page === 'recycle' ? item.fs_id : item.path;
}

function renderFileList() {
  document.getElementById('file-list-header').style.display = '';
  const container = document.getElementById('file-list');
  const items = State.fileList;
  if (items.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="icon">📂</div><div>暂无文件</div></div>`;
    return;
  }
  container.innerHTML = items.map((it, idx) => {
    const selected = State.selectedItems.has(selectionKey(it)) ? 'selected' : '';
    const icon = renderIcon(it);
    const fsIdAttr = it.fs_id ? ` data-fs-id="${escapeHtml(it.fs_id)}"` : '';
    if (State.viewMode === 'grid') {
      return `
        <div class="file-item ${selected}" data-idx="${idx}" data-path="${escapeHtml(it.path)}" data-dir="${it.isdir}"${fsIdAttr}>
          <div class="item-check"><input type="checkbox" ${selected ? 'checked' : ''}></div>
          <div class="item-icon">${icon}</div>
          <div class="item-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</div>
        </div>`;
    }
    return `
      <div class="file-item ${selected}" data-idx="${idx}" data-path="${escapeHtml(it.path)}" data-dir="${it.isdir}"${fsIdAttr}>
        <div class="item-check"><input type="checkbox" ${selected ? 'checked' : ''}></div>
        <div class="item-icon">${icon}</div>
        <div class="item-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</div>
        <div class="item-size">${it.isdir ? '-' : fmtSize(it.size)}</div>
        <div class="item-time">${fmtTime(it.mtime)}</div>
      </div>`;
  }).join('');
}

function renderBreadcrumb() {
  const el = document.getElementById('breadcrumb');
  if (State.page === 'recycle') { el.innerHTML = '<span>回收站</span>'; return; }
  if (State.page === 'offline') { el.innerHTML = '<span>离线下载</span>'; return; }
  if (State.page === 'tasks') { el.innerHTML = '<span>传输任务</span>'; return; }
  if (State.searchKeyword) {
    el.innerHTML = `<a data-path="/">全部文件</a> <span class="sep">/</span> <span>搜索 "${escapeHtml(State.searchKeyword)}"</span>`;
    return;
  }
  const parts = State.currentPath.split('/').filter(Boolean);
  let html = `<a data-path="/">全部文件</a>`;
  let acc = '';
  parts.forEach(p => {
    acc += '/' + p;
    html += ` <span class="sep">/</span> <a data-path="${escapeHtml(acc)}">${escapeHtml(p)}</a>`;
  });
  el.innerHTML = html;
}

function updateSidebarActive() {
  document.querySelectorAll('.nav-item').forEach(el => {
    const page = el.dataset.page;
    el.classList.toggle('active', page === State.page);
  });
}

function updateStatus(text) {
  document.getElementById('status-text').textContent = text;
  const sel = State.selectedItems.size;
  document.getElementById('status-selected').textContent = sel > 0 ? `已选择 ${sel} 项` : '';
}

function updateToolbar() {
  const sel = State.selectedItems.size;
  const normal = document.getElementById('toolbar-normal');
  const selected = document.getElementById('toolbar-selected');
  if (!normal || !selected) return;
  const recycle = State.page === 'recycle';
  document.getElementById('toolbar-recycle').classList.toggle('hidden', !recycle);
  if (recycle) {
    normal.classList.add('hidden');
    selected.classList.add('hidden');
    document.getElementById('btn-restore').disabled = !sel;
    return;
  }
  if (sel > 0 && State.page !== 'offline' && State.page !== 'tasks') {
    normal.classList.add('hidden');
    selected.classList.remove('hidden');
    document.getElementById('sel-count').textContent = `已选择 ${sel} 项`;
    document.getElementById('btn-sel-rename').classList.toggle('hidden', sel !== 1);
    document.getElementById('btn-sel-link').classList.toggle('hidden', sel !== 1);
  } else {
    normal.classList.remove('hidden');
    selected.classList.add('hidden');
  }
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML.replace(/"/g, '&quot;');
}

function applyViewMode() {
  const list = document.getElementById('file-list');
  list.className = 'file-list ' + State.viewMode + '-view';
  document.getElementById('btn-view-list').classList.toggle('active', State.viewMode === 'list');
  document.getElementById('btn-view-grid').classList.toggle('active', State.viewMode === 'grid');
  localStorage.setItem('viewMode', State.viewMode);
}

// ===== 事件绑定 =====
function initEvents() {
  const $ = (id) => { const el = document.getElementById(id); if (!el) console.warn('initEvents: missing #' + id); return el; };
  const on = (el, ev, fn) => { if (el) el.addEventListener(ev, fn); };

  // 视图切换
  on($('btn-view-list'), 'click', () => { State.viewMode = 'list'; applyViewMode(); renderFileList(); });
  on($('btn-view-grid'), 'click', () => { State.viewMode = 'grid'; applyViewMode(); renderFileList(); });

  // 刷新
  on($('btn-refresh'), 'click', () => refreshList());

  // 面包屑
  document.getElementById('breadcrumb') && document.getElementById('breadcrumb').addEventListener('click', e => {
    if (e.target.tagName === 'A') {
      navigateTo(e.target.dataset.path);
    }
  });

  // 文件列表点击
  document.getElementById('file-list') && document.getElementById('file-list').addEventListener('click', e => {
    const item = e.target.closest('.file-item');
    if (!item) return;
    const idx = parseInt(item.dataset.idx);
    const it = State.fileList[idx];

    if (e.target.type === 'checkbox') {
      e.stopPropagation();
      if (e.target.checked) State.selectedItems.add(selectionKey(it));
      else State.selectedItems.delete(selectionKey(it));
      renderFileList();
      updateStatus(`共 ${State.fileList.length} 项`);
      updateToolbar();
      return;
    }

    if (it.isdir && State.page !== 'recycle') {
      navigateTo(it.path);
    } else {
      if (e.ctrlKey || e.metaKey) {
        State.selectedItems.has(selectionKey(it)) ? State.selectedItems.delete(selectionKey(it)) : State.selectedItems.add(selectionKey(it));
      } else {
        State.selectedItems.clear();
        State.selectedItems.add(selectionKey(it));
      }
      renderFileList();
      updateStatus(`共 ${State.fileList.length} 项`);
      updateToolbar();
    }
  });

  // 全选
  document.getElementById('check-all') && document.getElementById('check-all').addEventListener('change', e => {
    if (e.target.checked) {
      State.fileList.forEach(it => State.selectedItems.add(selectionKey(it)));
    } else {
      State.selectedItems.clear();
    }
    renderFileList();
    updateStatus(`共 ${State.fileList.length} 项`);
    updateToolbar();
  });

  // 右键菜单
  document.getElementById('file-list') && document.getElementById('file-list').addEventListener('contextmenu', e => {
    e.preventDefault();
    const item = e.target.closest('.file-item');
    if (item) {
      const idx = parseInt(item.dataset.idx);
      const it = State.fileList[idx];
      if (!State.selectedItems.has(selectionKey(it))) {
        State.selectedItems.clear();
        State.selectedItems.add(selectionKey(it));
        renderFileList();
        updateStatus(`共 ${State.fileList.length} 项`);
        updateToolbar();
      }
      State.contextItem = it;
    } else {
      State.contextItem = null;
    }
    showContextMenu(e.clientX, e.clientY);
  });

  // 点击空白关闭右键菜单
  document.addEventListener('click', () => hideContextMenu());

  // 右键菜单项
  document.getElementById('context-menu') && document.getElementById('context-menu').addEventListener('click', e => {
    const action = e.target.dataset.action;
    if (!action) return;
    handleContextAction(action);
  });

  document.getElementById('btn-restore').addEventListener('click', restoreSelected);
  document.getElementById('btn-recycle-refresh').addEventListener('click', refreshList);

  // 新建文件夹
  document.getElementById('btn-mkdir') && document.getElementById('btn-mkdir').addEventListener('click', () => {
    document.getElementById('modal-mkdir').classList.remove('hidden');
    document.getElementById('mkdir-name').value = '';
    document.getElementById('mkdir-name').focus();
  });
  document.getElementById('btn-mkdir-confirm') && document.getElementById('btn-mkdir-confirm').addEventListener('click', async () => {
    const name = document.getElementById('mkdir-name').value.trim();
    if (!name) return;
    try {
      await API.mkdir(joinPath(State.currentPath, name));
      toast('创建成功');
      closeModal('modal-mkdir');
      refreshList();
    } catch (e) { toast(e.message, 'error'); }
  });

  // 离线下载
  document.getElementById('btn-offline') && document.getElementById('btn-offline').addEventListener('click', () => {
    document.getElementById('modal-offline').classList.remove('hidden');
    document.getElementById('offline-url').value = '';
    document.getElementById('offline-url').focus();
  });
  document.getElementById('btn-offline-confirm') && document.getElementById('btn-offline-confirm').addEventListener('click', async () => {
    const url = document.getElementById('offline-url').value.trim();
    if (!url) return;
    try {
      await API.offlineAdd(url, State.currentPath);
      toast('添加成功');
      closeModal('modal-offline');
    } catch (e) { toast(e.message, 'error'); }
  });

  // 下载到服务器
  document.getElementById('folder-create').addEventListener('click', () => editFolder('create'));
  document.getElementById('folder-rename').addEventListener('click', () => editFolder('rename'));
  document.getElementById('folder-cancel').addEventListener('click', () => editFolder(null));
  folderEditor.addEventListener('submit', saveFolder);
  folderName.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      editFolder(null);
    }
  });
  document.getElementById('btn-download-server-confirm') && document.getElementById('btn-download-server-confirm').addEventListener('click', async () => {
    if (State.page === 'recycle') return;
    const localDir = DownloadDirBrowser.selectedPath;
    if (!localDir) { toast('请选择保存目录', 'error'); return; }
    const paths = Array.from(State.selectedItems).filter(p => {
      const it = State.fileList.find(i => i.path === p);
      return it && !it.isdir;
    });
    if (paths.length === 0) { toast('请选择文件', 'error'); return; }
    try {
      const res = await API.downloadToServer(paths, localDir);
      toast(res.message || '下载任务已创建');
      closeModal('modal-download-server');
      if (res.task_ids && res.task_ids.length) {
        res.task_ids.forEach(tid => {
          State.tasks[tid] = { id: tid, name: paths.find(p => true) || '', status: 'pending', progress: 0, message: '等待中...' };
        });
      }
      if (State.page !== 'tasks') navigateTo('/', 'tasks');
    } catch (e) { toast(e.message, 'error'); }
  });

  // 上传服务器文件
  document.getElementById('btn-upload-server') && document.getElementById('btn-upload-server').addEventListener('click', () => {
    document.getElementById('modal-upload-server').classList.remove('hidden');
    loadServerFiles(ServerBrowser.currentPath);
  });
  document.getElementById('btn-upload-server-confirm') && document.getElementById('btn-upload-server-confirm').addEventListener('click', async () => {
    const paths = Array.from(ServerBrowser.selected);
    if (!paths.length) {
      toast('请至少选择一项', 'error');
      return;
    }
    try {
      const res = await API.uploadServer(paths, State.currentPath);
      if (res.task_id) {
        State.tasks[res.task_id] = { name: paths.length > 1 ? `${basename(paths[0])} 等 ${paths.length} 项` : basename(paths[0]), status: 'pending' };
      }
      toast(res.message || '上传任务已创建');
      closeModal('modal-upload-server');
      if (State.page !== 'tasks') navigateTo('/', 'tasks');
    } catch (e) { toast(e.message, 'error'); }
  });
  document.getElementById('server-check-all') && document.getElementById('server-check-all').addEventListener('change', (e) => {
    if (e.target.checked) {
      ServerBrowser.items.forEach(i => ServerBrowser.selected.add(i.path));
    } else {
      ServerBrowser.items.forEach(i => ServerBrowser.selected.delete(i.path));
    }
    renderServerFiles();
    updateServerStatus();
  });

  // 选中工具栏操作
  document.getElementById('btn-sel-download') && document.getElementById('btn-sel-download').addEventListener('click', () => {
    if (State.page === 'recycle') return;
    const paths = Array.from(State.selectedItems);
    if (paths.length === 0) return;
    const items = State.fileList.filter(it => State.selectedItems.has(it.path));
    const files = items.filter(it => !it.isdir);
    if (files.length === 0) { toast('无法下载文件夹，请选择文件', 'error'); return; }
    files.forEach(it => API.download(it.path));
  });
  document.getElementById('btn-sel-download-server') && document.getElementById('btn-sel-download-server').addEventListener('click', () => {
    if (State.page === 'recycle') return;
    const paths = Array.from(State.selectedItems);
    if (paths.length === 0) return;
    const items = State.fileList.filter(it => State.selectedItems.has(it.path));
    const files = items.filter(it => !it.isdir);
    if (files.length === 0) { toast('无法下载文件夹，请选择文件', 'error'); return; }
    document.getElementById('modal-download-server').classList.remove('hidden');
    loadDownloadServerDirs(DownloadDirBrowser.currentPath);
  });
  document.getElementById('btn-sel-delete') && document.getElementById('btn-sel-delete').addEventListener('click', async () => {
    const paths = Array.from(State.selectedItems);
    if (paths.length === 0 || !confirm(`确定要删除选中的 ${paths.length} 项吗？`)) return;
    try {
      await API.delete(paths);
      toast('删除成功');
      State.selectedItems.clear();
      updateToolbar();
      refreshList();
    } catch (e) { toast(e.message, 'error'); }
  });
  document.getElementById('btn-sel-move') && document.getElementById('btn-sel-move').addEventListener('click', () => {
    if (State.selectedItems.size === 0) return;
    document.getElementById('move-title').textContent = '移动到';
    openMoveModal();
  });
  document.getElementById('btn-sel-copy') && document.getElementById('btn-sel-copy').addEventListener('click', () => {
    if (State.selectedItems.size === 0) return;
    document.getElementById('move-title').textContent = '复制到';
    openMoveModal();
  });
  document.getElementById('btn-sel-rename') && document.getElementById('btn-sel-rename').addEventListener('click', () => {
    const paths = Array.from(State.selectedItems);
    if (paths.length !== 1) return;
    const it = State.fileList.find(i => i.path === paths[0]);
    if (!it) return;
    State.contextItem = it;
    document.getElementById('rename-name').value = it.name;
    document.getElementById('modal-rename').classList.remove('hidden');
    document.getElementById('rename-name').focus();
  });
  document.getElementById('btn-sel-link') && document.getElementById('btn-sel-link').addEventListener('click', async () => {
    if (State.page === 'recycle') return;
    const paths = Array.from(State.selectedItems);
    if (paths.length !== 1) return;
    const it = State.fileList.find(i => i.path === paths[0]);
    if (!it || it.isdir) { toast('请选择文件获取直链', 'error'); return; }
    await showDownloadLink(it);
  });

  // 重命名确认
  document.getElementById('btn-rename-confirm') && document.getElementById('btn-rename-confirm').addEventListener('click', async () => {
    const name = document.getElementById('rename-name').value.trim();
    if (!name || !State.contextItem) return;
    const from = State.contextItem.path;
    const to = joinPath(from.slice(0, from.lastIndexOf('/')), name);
    try {
      await API.rename(from, to);
      toast('重命名成功');
      closeModal('modal-rename');
      refreshList();
    } catch (e) { toast(e.message, 'error'); }
  });

  // 移动/复制确认
  document.getElementById('btn-move-confirm') && document.getElementById('btn-move-confirm').addEventListener('click', async () => {
    const dest = document.querySelector('.tree-item.selected')?.dataset.path || '/';
    const paths = Array.from(State.selectedItems);
    const isCopy = document.getElementById('move-title').textContent === '复制到';
    try {
      if (isCopy) await API.copy(paths, dest);
      else await API.move(paths, dest);
      toast(isCopy ? '复制成功' : '移动成功');
      closeModal('modal-move');
      refreshList();
    } catch (e) { toast(e.message, 'error'); }
  });

  // 模态框关闭
  document.querySelectorAll('[data-close]').forEach(el => {
    el.addEventListener('click', () => closeModal(el.dataset.close));
  });
  document.querySelectorAll('.modal').forEach(el => {
    el.addEventListener('click', e => { if (e.target === el) el.classList.add('hidden'); });
  });

  // 主题切换
  document.getElementById('btn-theme-toggle') && document.getElementById('btn-theme-toggle').addEventListener('click', toggleTheme);

  // 分享直链
  document.getElementById('btn-share-link') && document.getElementById('btn-share-link').addEventListener('click', () => {
    document.getElementById('modal-share-link').classList.remove('hidden');
    document.getElementById('share-link-url').value = '';
    document.getElementById('share-link-pwd').value = '';
    document.getElementById('share-link-url').focus();
  });
  document.getElementById('share-link-url') && document.getElementById('share-link-url').addEventListener('input', (e) => {
    const val = e.target.value;
    const m = val.match(/[?&]pwd=([^&]+)/);
    if (m) {
      document.getElementById('share-link-pwd').value = m[1];
      e.target.value = val.replace(/[?&]pwd=[^&]+/, '').replace(/\?$/, '');
    }
  });
  document.getElementById('btn-share-link-confirm') && document.getElementById('btn-share-link-confirm').addEventListener('click', async () => {
    const url = document.getElementById('share-link-url').value.trim();
    const pwd = document.getElementById('share-link-pwd').value.trim();
    if (!url) { toast('请输入分享链接', 'error'); return; }
    closeModal('modal-share-link');
    showShareLinks(url, pwd);
  });

  // 分享下载（转存到自己的网盘后下载到服务器本地）
  document.getElementById('btn-share-download') && document.getElementById('btn-share-download').addEventListener('click', () => {
    document.getElementById('sd-url').value = '';
    document.getElementById('sd-pwd').value = '';
    document.getElementById('sd-local-dir').value = State.sdLastDir || '/files/downloads';
    document.getElementById('modal-share-download').classList.remove('hidden');
    document.getElementById('sd-url').focus();
  });
  document.getElementById('sd-url') && document.getElementById('sd-url').addEventListener('input', (e) => {
    const val = e.target.value;
    const m = val.match(/[?&]pwd=([^&]+)/);
    if (m) {
      document.getElementById('sd-pwd').value = m[1];
      e.target.value = val.replace(/[?&]pwd=[^&]+/, '').replace(/\?$/, '');
    }
  });
  document.getElementById('btn-sd-confirm') && document.getElementById('btn-sd-confirm').addEventListener('click', async () => {
    const url = document.getElementById('sd-url').value.trim();
    const pwd = document.getElementById('sd-pwd').value.trim();
    const localDir = document.getElementById('sd-local-dir').value.trim();
    if (!url) { toast('请输入分享链接', 'error'); return; }
    if (!localDir) { toast('请输入保存目录', 'error'); return; }
    if (!localDir.startsWith('/')) { toast('保存目录必须是绝对路径', 'error'); return; }
    State.sdLastDir = localDir;
    closeModal('modal-share-download');
    toast('已开始下载，请到「传输任务」查看进度');
    try {
      const r = await API.shareDownloadToServer(url, pwd, localDir);
      if (r.task_id) {
        State.tasks[r.task_id] = { id: r.task_id, name: '分享下载', status: 'pending' };
        if (State.page === 'tasks') renderTasksPage();
      }
    } catch (e) {
      toast('提交失败: ' + e.message, 'error');
    }
  });

  // 定时备份
  document.getElementById('btn-backup') && document.getElementById('btn-backup').addEventListener('click', () => {
    document.getElementById('modal-backup').classList.remove('hidden');
    document.getElementById('backup-name').value = '';
    document.getElementById('backup-source').value = '';
    document.getElementById('backup-dest').value = '';
    document.getElementById('backup-schedule-type').value = 'daily';
    document.getElementById('backup-schedule-time').value = '02:00';
    document.getElementById('backup-schedule-time').placeholder = 'HH:MM';
    document.getElementById('backup-schedule-cron').classList.add('hidden');
    document.getElementById('backup-schedule-time').classList.remove('hidden');
    document.getElementById('backup-name').focus();
  });
  document.getElementById('backup-schedule-type') && document.getElementById('backup-schedule-type').addEventListener('change', (e) => {
    const type = e.target.value;
    const timeInput = document.getElementById('backup-schedule-time');
    const cronInput = document.getElementById('backup-schedule-cron');
    const hourly = type === 'hourly';
    timeInput.placeholder = hourly ? '分钟 00-59' : 'HH:MM';
    if (hourly) timeInput.value = timeInput.value.split(':').pop();
    else if (!timeInput.value.includes(':')) timeInput.value = '02:' + timeInput.value.padStart(2, '0');
    if (type === 'cron') {
      timeInput.classList.add('hidden');
      cronInput.classList.remove('hidden');
    } else {
      timeInput.classList.remove('hidden');
      cronInput.classList.add('hidden');
    }
  });
  document.getElementById('btn-backup-confirm') && document.getElementById('btn-backup-confirm').addEventListener('click', async () => {
    const btn = document.getElementById('btn-backup-confirm');
    const name = document.getElementById('backup-name').value.trim();
    const sourceText = document.getElementById('backup-source').value.trim();
    const dest = document.getElementById('backup-dest').value.trim();
    const type = document.getElementById('backup-schedule-type').value;
    const timeVal = document.getElementById('backup-schedule-time').value.trim();
    const cronVal = document.getElementById('backup-schedule-cron').value.trim();
    const sources = sourceText.split('\n').map(s => s.trim()).filter(Boolean);
    if (!name || sources.length === 0 || !dest) { toast('请填写完整信息', 'error'); return; }
    let schedule = '';
    if (type === 'daily') schedule = `daily@${timeVal}`;
    else if (type === 'weekly') schedule = `weekly@0@${timeVal}`;
    else if (type === 'hourly') {
      if (!/^[0-5]?[0-9]$/.test(timeVal)) return toast('请输入 0 到 59 之间的分钟数', 'error');
      schedule = `hourly@${timeVal}`;
    }
    else schedule = cronVal;
    btn.disabled = true;
    btn.textContent = '创建中...';
    try {
      const r = await API.backupCreate({ name, source: sources.join('\n'), dest, schedule });
      console.log('backup created', r);
      toast('备份任务已创建');
      closeModal('modal-backup');
      if (State.page === 'backup') refreshList();
    } catch (e) {
      console.error('backup create failed', e);
      toast('创建失败: ' + e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '创建';
    }
  });

  // 备份 - 选择源路径
  const PickSource = { currentPath: '/', items: [], selected: new Set() };
  async function loadPickSource(path) {
    try {
      const res = await API.serverFiles(path);
      PickSource.currentPath = res.path;
      PickSource.items = (res.items || []).slice();
      renderPickSource();
      renderPickSourceBreadcrumb();
      renderPickSourceSelected();
      document.getElementById('pick-source-current-dir').textContent = `当前: ${PickSource.currentPath}`;
    } catch (e) { toast(e.message, 'error'); }
  }
  function renderPickSourceBreadcrumb() {
    const parts = PickSource.currentPath.slice(State.downloadRoot.lastIndexOf('/')).split('/').filter(Boolean);
    let html = `<a data-path="/">/</a>`;
    let acc = State.downloadRoot.slice(0, State.downloadRoot.lastIndexOf('/'));
    for (const part of parts) {
      acc += '/' + part;
      html += `<span class="sep">/</span><a data-path="${escapeHtml(acc)}">${escapeHtml(part)}</a>`;
    }
    const el = document.getElementById('pick-source-breadcrumb');
    el.innerHTML = html;
    el.querySelectorAll('a').forEach(a => {
      a.addEventListener('click', () => loadPickSource(a.dataset.path));
    });
  }
  function renderPickSource() {
    const container = document.getElementById('pick-source-dir-list');
    if (!PickSource.items.length) {
      container.innerHTML = '<div style="padding:40px;text-align:center;color:#999;">空目录</div>';
      document.getElementById('pick-source-check-all').checked = false;
      return;
    }
    container.innerHTML = PickSource.items.map(item => {
      const checked = PickSource.selected.has(item.path) ? 'checked' : '';
      const selectedClass = checked ? 'selected' : '';
      const icon = item.isdir ? '📁' : '📄';
      const size = item.isdir ? '-' : fmtSize(item.size);
      const isdir = item.isdir;
      return `<div class="server-file-item ${selectedClass}" data-path="${escapeHtml(item.path)}" data-isdir="${isdir}" style="cursor:${isdir ? 'default' : 'pointer'};">
        <label class="srv-check" style="cursor:pointer;"><input type="checkbox" data-path="${escapeHtml(item.path)}" ${checked}></label>
        <span class="srv-icon" style="cursor:pointer;">${icon}</span>
        <span class="srv-name" style="cursor:${isdir ? 'pointer' : 'default'};">${escapeHtml(item.name)}</span>
        <span class="srv-size">${size}</span>
      </div>`;
    }).join('');
    const allChecked = PickSource.items.every(i => PickSource.selected.has(i.path));
    document.getElementById('pick-source-check-all').checked = allChecked;
    container.querySelectorAll('.srv-check input').forEach(cb => {
      cb.addEventListener('change', e => {
        const path = e.target.dataset.path;
        if (e.target.checked) PickSource.selected.add(path);
        else PickSource.selected.delete(path);
        renderPickSource();
        renderPickSourceSelected();
      });
    });
    container.querySelectorAll('.server-file-item').forEach(row => {
      const path = row.dataset.path;
      const isdir = row.dataset.isdir === 'true';
      // 文件夹：点击行进入（除了 checkbox 区域）
      if (isdir) {
        row.addEventListener('click', e => {
          if (e.target.closest('.srv-check')) return;
          loadPickSource(path);
        });
      } else {
        // 文件：点击 checkbox 区域或行都切换选中
        row.addEventListener('click', e => {
          if (PickSource.selected.has(path)) PickSource.selected.delete(path);
          else PickSource.selected.add(path);
          renderPickSource();
          renderPickSourceSelected();
        });
      }
    });
  }
  function renderPickSourceSelected() {
    const container = document.getElementById('pick-source-selected');
    const paths = Array.from(PickSource.selected);
    document.getElementById('pick-source-count').textContent = paths.length;
    if (!paths.length) {
      container.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-tertiary);font-size:12px;">未选择任何项</div>';
      return;
    }
    // 按目录分组
    const byDir = new Map();
    for (const p of paths) {
      const dir = p.substring(0, p.lastIndexOf('/')) || '/';
      const name = p.substring(p.lastIndexOf('/') + 1);
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir).push({ name, path: p });
    }
    let html = '';
    for (const [dir, items] of byDir.entries()) {
      html += `<div style="margin-bottom:8px;">
        <div style="font-size:11px;color:var(--text-tertiary);padding:4px 6px;font-weight:500;" title="${escapeHtml(dir)}">${escapeHtml(dir)}</div>`;
      for (const it of items) {
        html += `<div data-path="${escapeHtml(it.path)}" class="pick-source-selected-item" style="display:flex;align-items:center;justify-content:space-between;padding:5px 8px;font-size:12px;background:var(--bg-tertiary);border-radius:6px;margin-bottom:3px;cursor:pointer;">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">${escapeHtml(it.name)}</span>
          <span class="pick-source-remove" data-path="${escapeHtml(it.path)}" style="color:var(--text-tertiary);padding:0 4px;cursor:pointer;font-size:14px;line-height:1;">×</span>
        </div>`;
      }
      html += '</div>';
    }
    container.innerHTML = html;
    container.querySelectorAll('.pick-source-remove').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const path = btn.dataset.path;
        PickSource.selected.delete(path);
        renderPickSource();
        renderPickSourceSelected();
      });
    });
  }
  document.getElementById('btn-pick-source') && document.getElementById('btn-pick-source').addEventListener('click', () => {
    document.getElementById('modal-pick-source').classList.remove('hidden');
    PickSource.selected.clear();
    const cur = document.getElementById('backup-source').value.trim();
    if (cur) {
      // 如果输入框已有内容，把多行路径都加入已选
      cur.split('\n').map(s => s.trim()).filter(Boolean).forEach(p => PickSource.selected.add(p));
    }
    loadPickSource(cur.split('\n')[0]?.trim() || '/');
  });
  document.getElementById('pick-source-check-all') && document.getElementById('pick-source-check-all').addEventListener('change', e => {
    if (e.target.checked) {
      PickSource.items.forEach(i => PickSource.selected.add(i.path));
    } else {
      PickSource.items.forEach(i => PickSource.selected.delete(i.path));
    }
    renderPickSource();
    renderPickSourceSelected();
  });
  document.getElementById('btn-pick-source-clear') && document.getElementById('btn-pick-source-clear').addEventListener('click', () => {
    PickSource.selected.clear();
    renderPickSource();
    renderPickSourceSelected();
  });
  document.getElementById('btn-pick-source-confirm') && document.getElementById('btn-pick-source-confirm').addEventListener('click', () => {
    const paths = Array.from(PickSource.selected);
    document.getElementById('backup-source').value = paths.join('\n');
    closeModal('modal-pick-source');
  });

  // 备份 - 选择网盘目标目录
  const PickDest = { currentPath: '/', selectedPath: '/', items: [] };
  async function loadPickDest(path) {
    try {
      const res = await API.list(path);
      PickDest.currentPath = res.path || path;
      PickDest.items = (res.items || []).filter(i => i.isdir);
      PickDest.selectedPath = PickDest.currentPath;
      renderPickDest();
      renderPickDestBreadcrumb();
      document.getElementById('pick-dest-selected-dir').textContent = `当前: ${PickDest.currentPath}`;
    } catch (e) { toast(e.message, 'error'); }
  }
  function renderPickDestBreadcrumb() {
    const parts = PickDest.currentPath.split('/').filter(Boolean);
    let html = `<a data-path="/">/</a>`;
    let acc = '';
    for (const part of parts) {
      acc += '/' + part;
      html += `<span class="sep">/</span><a data-path="${escapeHtml(acc)}">${escapeHtml(part)}</a>`;
    }
    const el = document.getElementById('pick-dest-breadcrumb');
    el.innerHTML = html;
    el.querySelectorAll('a').forEach(a => {
      a.addEventListener('click', () => loadPickDest(a.dataset.path));
    });
  }
  function renderPickDest() {
    const container = document.getElementById('pick-dest-dir-list');
    if (!PickDest.items.length) {
      container.innerHTML = '<div style="padding:40px;text-align:center;color:#999;">空目录</div>';
      return;
    }
    container.innerHTML = PickDest.items.map(item => {
      const selected = item.path === PickDest.selectedPath ? 'selected' : '';
      return `<div class="server-file-item ${selected}" data-path="${escapeHtml(item.path)}" style="cursor:pointer;">
        <span class="srv-icon">📁</span>
        <span class="srv-name">${escapeHtml(item.name)}</span>
      </div>`;
    }).join('');
    container.querySelectorAll('.server-file-item').forEach(row => {
      const path = row.dataset.path;
      row.addEventListener('click', () => {
        PickDest.selectedPath = path;
        renderPickDest();
        document.getElementById('pick-dest-selected-dir').textContent = `选中: ${path}`;
      });
      row.addEventListener('dblclick', () => loadPickDest(path));
    });
  }
  document.getElementById('btn-pick-dest') && document.getElementById('btn-pick-dest').addEventListener('click', () => {
    const cur = document.getElementById('backup-dest').value.trim() || '/';
    document.getElementById('modal-pick-dest').classList.remove('hidden');
    loadPickDest(cur);
  });
  document.getElementById('btn-pick-dest-confirm') && document.getElementById('btn-pick-dest-confirm').addEventListener('click', () => {
    document.getElementById('backup-dest').value = PickDest.selectedPath;
    closeModal('modal-pick-dest');
  });

  // 上传
  document.getElementById('btn-upload') && document.getElementById('btn-upload').addEventListener('click', () => {
    document.getElementById('file-input').click();
  });
  document.getElementById('file-input') && document.getElementById('file-input').addEventListener('change', e => {
    handleFiles(e.target.files);
    e.target.value = '';
  });

  // 拖拽上传
  const dropZone = document.getElementById('drop-zone');
  document.addEventListener('dragenter', e => {
    if (e.dataTransfer.types.includes('Files')) dropZone.classList.remove('hidden');
  });
  dropZone.addEventListener('dragover', e => { e.preventDefault(); });
  dropZone.addEventListener('dragleave', e => {
    if (!dropZone.contains(e.relatedTarget)) dropZone.classList.add('hidden');
  });
  dropZone.addEventListener('drop', e => {
    e.preventDefault();
    dropZone.classList.add('hidden');
    handleFiles(e.dataTransfer.files);
  });

  // 清理缓存
  document.getElementById('btn-cache') && document.getElementById('btn-cache').addEventListener('click', () => {
    document.getElementById('modal-cache').classList.remove('hidden');
    loadCacheStatus();
  });
  document.getElementById('btn-cache-refresh') && document.getElementById('btn-cache-refresh').addEventListener('click', loadCacheStatus);

  // 搜索
  document.getElementById('btn-search') && document.getElementById('btn-search').addEventListener('click', doSearch);
  document.getElementById('search-input') && document.getElementById('search-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') doSearch();
  });
  document.getElementById('btn-clear-search') && document.getElementById('btn-clear-search').addEventListener('click', () => {
    document.getElementById('search-input').value = '';
    State.searchKeyword = '';
    refreshList();
  });

  // 退出授权
  document.getElementById('btn-logout') && document.getElementById('btn-logout').addEventListener('click', async () => {
    if (!confirm('确定要清除本地授权吗？需要重新登录。')) return;
    try {
      await API.req('DELETE', '/api/auth');
    } catch (e) {}

    location.reload();
  });

  // 侧边栏导航
  document.querySelectorAll('.nav-item').forEach(el => {
    el.addEventListener('click', e => {
      e.preventDefault();
      const page = el.dataset.page;
      if (page === 'recycle') navigateTo('/', 'recycle');
      else if (page === 'offline') navigateTo('/', 'offline');
      else if (page === 'tasks') navigateTo('/', 'tasks');
      else if (page === 'files') navigateTo('/', 'files');
      else navigateTo('/', page);
    });
  });
}

// ===== 上下文菜单 =====
let restoring = false;
async function restoreSelected() {
  if (restoring || State.page !== 'recycle') return;
  const ids = Array.from(State.selectedItems);
  if (!ids.length || !confirm(`确定将选中的 ${ids.length} 项还原到原位置吗？`)) return;
  restoring = true;
  const failures = [];
  try {
    for (const id of ids) {
      try { await API.restore(id); } catch (e) { failures.push(e.message); }
    }
    if (failures.length) toast(`${failures.length} 项未确认还原：${failures[0]}`, 'error');
    else toast(`已还原 ${ids.length} 项`);
  } finally {
    restoring = false;
    if (State.page === 'recycle') refreshList();
  }
}

function showContextMenu(x, y) {
  const menu = document.getElementById('context-menu');
  const recycle = State.page === 'recycle';
  if (recycle && !State.contextItem) return hideContextMenu();
  menu.querySelector('.ctx-sep').classList.toggle('hidden', recycle);
  menu.querySelectorAll('[data-action]').forEach(item => {
    item.classList.toggle('hidden', recycle !== (item.dataset.action === 'restore'));
  });
  menu.style.left = Math.min(x, window.innerWidth - 160) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 200) + 'px';
  menu.classList.remove('hidden');
}
function hideContextMenu() {
  document.getElementById('context-menu').classList.add('hidden');
}

async function handleContextAction(action) {
  if (State.page === 'recycle') {
    if (action === 'restore') await restoreSelected();
    return;
  }
  const paths = Array.from(State.selectedItems);
  if (action === 'download') {
    if (State.contextItem && !State.contextItem.isdir) {
      API.download(State.contextItem.path);
    } else {
      toast('请选择文件下载', 'error');
    }
  } else if (action === 'download-server') {
    if (State.contextItem && !State.contextItem.isdir) {
      State.selectedItems = new Set([State.contextItem.path]);
      document.getElementById('modal-download-server').classList.remove('hidden');
      loadDownloadServerDirs(DownloadDirBrowser.currentPath);
    } else {
      toast('无法下载文件夹，请选择文件', 'error');
    }
  } else if (action === 'rename') {
    if (!State.contextItem) return;
    document.getElementById('rename-name').value = State.contextItem.name;
    document.getElementById('modal-rename').classList.remove('hidden');
    document.getElementById('rename-name').focus();
  } else if (action === 'move' || action === 'copy') {
    if (paths.length === 0) { toast('请先选择文件', 'error'); return; }
    document.getElementById('move-title').textContent = action === 'move' ? '移动到' : '复制到';
    document.getElementById('modal-move').classList.remove('hidden');
    await renderFolderTree();
  } else if (action === 'delete') {
    if (paths.length === 0) { toast('请先选择文件', 'error'); return; }
    if (!confirm(`确定要删除选中的 ${paths.length} 项吗？`)) return;
    try {
      await API.delete(paths);
      toast('删除成功');
      refreshList();
    } catch (e) { toast(e.message, 'error'); }
  } else if (action === 'preview') {
    if (!State.contextItem || State.contextItem.isdir) { toast('无法预览文件夹', 'error'); return; }
    await openPreview(State.contextItem);
  } else if (action === 'link') {
    if (!State.contextItem || State.contextItem.isdir) { toast('请选择文件获取直链', 'error'); return; }
    await showDownloadLink(State.contextItem);
  }
}

function openMoveModal() {
  document.getElementById('modal-move').classList.remove('hidden');
  renderFolderTree(State.currentPath);
}

async function showDownloadLink(item) {
  const modal = document.getElementById('modal-link');
  const body = document.getElementById('link-body');
  const title = document.getElementById('link-title');
  title.textContent = item.name;
  body.innerHTML = '<div class="spinner"></div>';
  modal.classList.remove('hidden');
  try {
    const res = await API.downloadLink(item.path);
    if (!res.links || res.links.length === 0) {
      body.innerHTML = '<p style="color:#999">未获取到直链</p>';
      return;
    }
    body.innerHTML = res.links.map((url, idx) => `
      <div class="link-row">
        <input type="text" class="link-input" value="${escapeHtml(url)}" readonly id="link-input-${idx}">
        <button class="btn-small" onclick="document.getElementById('link-input-${idx}').select();document.execCommand('copy');toast('链接已复制')">复制</button>
        <a class="btn-small" href="${escapeHtml(url)}" target="_blank" download>下载</a>
      </div>
    `).join('');
  } catch (e) {
    body.innerHTML = '<p style="color:#c00">获取失败: ' + escapeHtml(e.message) + '</p>';
  }
}

async function showShareLinks(url, pwd) {
  const modal = document.getElementById('modal-link');
  const body = document.getElementById('link-body');
  const title = document.getElementById('link-title');
  title.textContent = '分享直链';
  body.innerHTML = '<div class="spinner"></div>';
  modal.classList.remove('hidden');
  try {
    const res = await API.shareLink(url, pwd);
    if (!res.links || res.links.length === 0) {
      body.innerHTML = '<p style="color:#999">未获取到直链，可能转存失败或分享内容为空</p>';
      return;
    }
    body.innerHTML = res.links.map((link, idx) => `
      <div class="link-row">
        <span style="font-size:12px;color:#666;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(link.name)}</span>
        <input type="text" class="link-input" value="${escapeHtml(link.url)}" readonly id="share-link-input-${idx}">
        <button class="btn-small" onclick="document.getElementById('share-link-input-${idx}').select();document.execCommand('copy');toast('链接已复制')">复制</button>
        <a class="btn-small" href="${escapeHtml(link.url)}" target="_blank" download>下载</a>
      </div>
    `).join('');
  } catch (e) {
    body.innerHTML = '<p style="color:#c00">获取失败: ' + escapeHtml(e.message) + '</p>';
  }
}

async function loadCacheStatus() {
  const body = document.getElementById('cache-body');
  body.innerHTML = '<div class="spinner"></div>';
  try {
    const res = await API.cacheStatus();
    const items = res.items || [];
    body.innerHTML = items.map(it => `
      <div class="cache-row" data-key="${it.key}" style="display:flex;align-items:center;justify-content:space-between;padding:14px 12px;margin-bottom:8px;background:var(--bg-secondary);border:1px solid var(--glass-border);border-radius:var(--radius-sm);">
        <div style="flex:1;min-width:0;">
          <div style="font-weight:500;color:var(--text-primary);font-size:13px;">${escapeHtml(it.path)}</div>
          <div style="font-size:12px;color:var(--text-tertiary);margin-top:2px;">${escapeHtml(it.desc)}</div>
        </div>
        <div style="display:flex;align-items:center;gap:12px;">
          <span style="font-size:13px;font-weight:500;color:var(--text-primary);min-width:60px;text-align:right;">${fmtSize(it.size)}</span>
          <button class="btn-small cache-clear-btn" data-key="${it.key}">清空</button>
        </div>
      </div>
    `).join('');
    body.querySelectorAll('.cache-clear-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.key;
        const labels = { thumbnails: '缩略图缓存' };
        if (!confirm(`确定要清空「${labels[key]}」吗？此操作不可恢复。`)) return;
        btn.disabled = true;
        try {
          const r = await API.cacheClear(key);
          toast(`已清理 ${r.cleared} 项，剩余 ${fmtSize(r.remaining_size)}`);
          loadCacheStatus();
        } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
      });
    });
  } catch (e) {
    body.innerHTML = '<p style="color:#c00">加载失败: ' + escapeHtml(e.message) + '</p>';
  }
}

// ===== 文件夹树 =====
async function renderFolderTree(current = '/') {
  const container = document.getElementById('folder-tree');
  container.innerHTML = '<div class="spinner"></div>';
  try {
    const res = await API.list(current);
    const dirs = [{ name: '全部文件', path: '/' }];
    (res.items || []).forEach(it => {
      if (it.isdir) dirs.push({ name: it.name, path: it.path });
    });
    container.innerHTML = dirs.map(d => `
      <div class="tree-item ${d.path === '/' ? 'selected' : ''}" data-path="${escapeHtml(d.path)}">
        📁 ${escapeHtml(d.name)}
      </div>
    `).join('');
    container.querySelectorAll('.tree-item').forEach(el => {
      el.addEventListener('click', () => {
        container.querySelectorAll('.tree-item').forEach(i => i.classList.remove('selected'));
        el.classList.add('selected');
      });
    });
  } catch (e) {
    container.innerHTML = '<div>加载失败</div>';
  }
}

// ===== 搜索 =====
async function doSearch() {
  if (State.page === 'recycle') return toast('请在网盘目录中搜索', 'error');
  const kw = document.getElementById('search-input').value.trim();
  if (!kw) { refreshList(); return; }
  const container = document.getElementById('file-list');
  container.innerHTML = '<div class="spinner"></div>';
  document.getElementById('btn-clear-search').classList.remove('hidden');
  State.searchKeyword = kw;
  try {
    const requestId = ++State.listRequest;
    const res = await API.search(kw, State.currentPath);
    if (requestId !== State.listRequest) return;
    State.fileList = res.items || [];
    renderFileList();
    updateStatus(`搜索 "${kw}" 找到 ${State.fileList.length} 项`);
    renderBreadcrumb();
  } catch (e) {
    toast(e.message, 'error');
  }
}

// ===== 上传 =====
async function handleFiles(files) {
  if (!files.length) return;
  for (const file of files) {
    try {
      const res = await API.upload(file, State.currentPath);
      if (res.task_id) {
        State.tasks[res.task_id] = { name: file.name, status: 'pending' };
      }
      toast(`开始上传: ${file.name}`);
      if (State.page !== 'tasks') navigateTo('/', 'tasks');
    } catch (e) {
      toast(`上传失败: ${file.name} - ${e.message}`, 'error');
    }
  }
}

// ===== 预览 =====
async function openPreview(item) {
  const modal = document.getElementById('modal-preview');
  const body = document.getElementById('preview-body');
  const title = document.getElementById('preview-title');
  title.textContent = item.name;
  body.innerHTML = '<div class="spinner"></div>';
  modal.classList.remove('hidden');

  const ext = item.name.split('.').pop().toLowerCase();
  if (['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(ext)) {
    body.innerHTML = `<img src="${API.previewUrl(item.path)}" alt="${escapeHtml(item.name)}">`;
  } else if (['mp4', 'webm', 'mov'].includes(ext)) {
    body.innerHTML = `<video src="${API.previewUrl(item.path)}" controls autoplay></video>`;
  } else if (['mp3', 'wav', 'ogg', 'm4a'].includes(ext)) {
    body.innerHTML = `<audio src="${API.previewUrl(item.path)}" controls autoplay></audio>`;
  } else {
    try {
      const res = await API.preview(item.path);
      if (res.type === 'text') {
        body.innerHTML = `<pre>${escapeHtml(res.content)}</pre>`;
      } else {
        body.innerHTML = '<div class="empty-state"><div class="icon">📄</div><div>该文件类型不支持预览</div></div>';
      }
    } catch (e) {
      body.innerHTML = `<div class="empty-state"><div class="icon">⚠️</div><div>预览失败: ${e.message}</div></div>`;
    }
  }
}

// ===== 离线下载渲染 =====
async function renderOffline() {
  const container = document.getElementById('file-list');
  container.innerHTML = '<div class="spinner"></div>';
  try {
    const res = await API.offlineList();
    const list = res.tasks || [];
    if (list.length === 0) {
      container.innerHTML = '<div class="empty-state"><div class="icon">⬇️</div><div>暂无离线下载任务</div></div>';
      return;
    }
    container.innerHTML = `
      <div class="file-list list-view">
        ${list.map(t => `
          <div class="file-item">
            <div class="item-icon">⬇️</div>
            <div class="item-name">${escapeHtml(t.task_name || t.source_url)}</div>
            <div class="item-size">${t.status || '-'}</div>
            <div class="item-time">${t.create_time || '-'}</div>
          </div>
        `).join('')}
      </div>`;
    updateStatus(`共 ${list.length} 个任务`);
  } catch (e) {
    container.innerHTML = `<div class="empty-state"><div class="icon">⚠️</div><div>加载失败: ${e.message}</div></div>`;
  }
}

// ===== 任务轮询 =====
function isActiveTask(task) {
  return ['pending', 'running', 'paused'].includes(task.status);
}

function startTaskPolling() {
  if (State.taskTimer) clearInterval(State.taskTimer);
  let syncing = false;
  let initialized = false;
  async function syncTasks() {
    if (syncing) return;
    if (initialized && State.page !== 'tasks' && !Object.values(State.tasks).some(isActiveTask)) return;
    syncing = true;
    try {
      const res = await API.tasks();
      initialized = true;
      for (const task of res.tasks) {
        const previous = State.tasks[task.id];
        if (isActiveTask(task)) {
          State.tasks[task.id] = task;
        } else if (previous && isActiveTask(previous)) {
          State.tasks[task.id] = task;
          if (task.status === 'done') toast(task.message || `传输完成: ${task.name}`);
          else toast(task.message || '传输失败', 'error');
          if (State.page === 'files') refreshList();
        }
      }
      if (State.page === 'tasks') renderTasksPage();
    } catch (e) {
      if (State.page === 'tasks') updateStatus('任务同步失败，正在重试');
      console.error('syncTasks:', e);
    } finally {
      syncing = false;
    }
  }
  syncTasks();
  State.taskTimer = setInterval(syncTasks, 2000);
}

function renderTasksPage() {
  const container = document.getElementById('file-list');
  const items = Object.values(State.tasks);
  document.getElementById('file-list-header').style.display = 'none';
  if (items.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="icon">📋</div><div>暂无传输任务</div></div>`;
    updateStatus('就绪');
    return;
  }
  container.innerHTML = `
    <div class="task-page-list">
      ${items.map(t => {
        let actions = '';
        if (t.status === 'running') {
          actions = `
            <button class="btn-task-action" data-action="pause" data-tid="${escapeHtml(t.id)}" title="暂停">⏸️</button>
            <button class="btn-task-action" data-action="cancel" data-tid="${escapeHtml(t.id)}" title="取消">✕</button>`;
        } else if (t.status === 'paused') {
          actions = `
            <button class="btn-task-action" data-action="resume" data-tid="${escapeHtml(t.id)}" title="继续">▶️</button>
            <button class="btn-task-action" data-action="cancel" data-tid="${escapeHtml(t.id)}" title="取消">✕</button>`;
        } else if (t.status === 'pending') {
          actions = `<button class="btn-task-action" data-action="cancel" data-tid="${escapeHtml(t.id)}" title="取消">✕</button>`;
        } else {
          actions = `<button class="btn-task-action" data-action="remove" data-tid="${escapeHtml(t.id)}" title="移除">🗑️</button>`;
        }
        const dest = t.dest_path ? `<div class="task-dest">→ ${escapeHtml(t.dest_path)}</div>` : '';
        return `
          <div class="task-item" data-tid="${t.id}">
            <div class="task-header">
              <div class="task-info">
                <div class="task-name">${escapeHtml(t.name)}</div>
                ${dest}
                <div class="task-status">${escapeHtml(t.message || t.status)}</div>
              </div>
              <div class="task-actions">${actions}</div>
            </div>
            <div class="task-progress-bar"><div class="task-progress-fill" style="width:${t.progress || 0}%"></div></div>
          </div>
        `;
      }).join('')}
    </div>`;
  const taskList = container.querySelector('.task-page-list');
  if (taskList) {
    taskList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const tid = btn.dataset.tid;
      if (action === 'pause') pauseTask(tid);
      else if (action === 'cancel') cancelTask(tid);
      else if (action === 'resume') resumeTask(tid);
      else if (action === 'remove') removeTask(tid);
    });
  }
  updateStatus(`${items.length} 个任务`);
}

async function renderBackupPage() {
  const container = document.getElementById('file-list');
  document.getElementById('file-list-header').style.display = 'none';
  container.innerHTML = '<div class="spinner"></div>';
  updateStatus('加载中...');
  try {
    const res = await API.backupJobs();
    const jobs = res.jobs || [];
    if (jobs.length === 0) {
      container.innerHTML = `<div class="empty-state"><div class="icon">⏰</div><div>暂无定时备份任务</div></div>`;
      updateStatus('就绪');
      return;
    }
    container.innerHTML = `
      <div style="padding:16px 20px;">
        <button class="btn-primary" onclick="document.getElementById('modal-backup').classList.remove('hidden');document.getElementById('backup-name').focus();">⏰ 新建备份任务</button>
      </div>
      <div class="task-page-list">
        ${jobs.map(j => {
          const statusText = j.enabled ? '启用' : '禁用';
          const statusColor = j.enabled ? 'color:var(--accent)' : 'color:var(--text-tertiary)';
          const lastRun = j.last_run ? new Date(j.last_run * 1000).toLocaleString('zh-CN') : '从未';
          const nextRun = j.next_run ? new Date(j.next_run * 1000).toLocaleString('zh-CN') : '未知';
          return `
            <div class="task-item" data-jid="${j.id}">
              <div class="task-header">
                <div class="task-info">
                  <div class="task-name">${escapeHtml(j.name)}</div>
                  <div class="task-dest">源: ${escapeHtml(j.source).replace(/\n/g, ' · ')} → 网盘: ${escapeHtml(j.dest)}</div>
                  <div class="task-status">
                    <span style="${statusColor};font-weight:500;">${statusText}</span>
                    · 调度: ${escapeHtml(j.schedule)}
                    · 上次: ${lastRun}
                    · 下次: ${nextRun}
                  </div>
                </div>
                <div class="task-actions">
                  <button class="btn-task-action" data-bkaction="run" data-jid="${escapeHtml(j.id)}" title="立即执行">▶️</button>
                  <button class="btn-task-action" data-bkaction="toggle" data-jid="${escapeHtml(j.id)}" title="启用/禁用">${j.enabled ? '⏸️' : '▶️'}</button>
                  <button class="btn-task-action" data-bkaction="delete" data-jid="${escapeHtml(j.id)}" title="删除">🗑️</button>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>`;
  const bkList = container.querySelector('.task-page-list');
  if (bkList) {
    bkList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-bkaction]');
      if (!btn) return;
      const action = btn.dataset.bkaction;
      const jid = btn.dataset.jid;
      if (action === 'run') runBackupJob(jid);
      else if (action === 'toggle') toggleBackupJob(jid);
      else if (action === 'delete') deleteBackupJob(jid);
    });
  }
    updateStatus(`${jobs.length} 个备份任务`);
  } catch (e) {
    container.innerHTML = `<div class="empty-state"><div class="icon">⚠️</div><div>加载失败: ${e.message}</div></div>`;
    updateStatus('加载失败');
  }
}

async function runBackupJob(id) {
  try { await API.backupRun(id); toast('备份任务已启动'); refreshList(); } catch (e) { toast(e.message, 'error'); }
}
async function toggleBackupJob(id) {
  try { await API.backupToggle(id); toast('状态已切换'); refreshList(); } catch (e) { toast(e.message, 'error'); }
}
async function deleteBackupJob(id) {
  if (!confirm('确定要删除这个备份任务吗？')) return;
  try { await API.backupDelete(id); toast('已删除'); refreshList(); } catch (e) { toast(e.message, 'error'); }
}

async function pauseTask(tid) {
  try { await API.pauseTask(tid); } catch (e) { toast(e.message, 'error'); }
}
async function resumeTask(tid) {
  try {
    await API.resumeTask(tid);
    State.tasks[tid].status = 'running';
    renderTasksPage();
  } catch (e) { toast(e.message, 'error'); }
}
async function cancelTask(tid) {
  try {
    await API.cancelTask(tid);
    Object.assign(State.tasks[tid], {status: 'failed', message: '已取消'});
    renderTasksPage();
  } catch (e) { toast(e.message, 'error'); }
}
function removeTask(tid) {
  delete State.tasks[tid];
  renderTasksPage();
}

// ===== 模态框辅助 =====
function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

// ===== 键盘快捷键 =====
document.addEventListener('keydown', e => {
  const tag = document.activeElement?.tagName?.toLowerCase();
  const isInput = tag === 'input' || tag === 'textarea';
  if (e.key === 'Escape' && !isInput) {
    document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
    hideContextMenu();
  }
  if (e.key === 'a' && (e.ctrlKey || e.metaKey) && !isInput) {
    e.preventDefault();
    State.fileList.forEach(it => State.selectedItems.add(selectionKey(it)));
    renderFileList();
    updateStatus(`共 ${State.fileList.length} 项`);
    updateToolbar();
  }
  if (e.key === 'Delete' && State.selectedItems.size > 0 && !isInput) {
    handleContextAction('delete');
  }
  if (e.key === 'F5') {
    e.preventDefault();
    refreshList();
  }
});

// ===== 路由监听 =====
window.addEventListener('hashchange', () => {
  const hash = window.location.hash.replace('#', '') || '/';
  if (hash === '/recycle') navigateTo('/', 'recycle');
  else if (hash === '/offline') navigateTo('/', 'offline');
  else if (hash === '/tasks') navigateTo('/', 'tasks');
  else if (hash === '/video') navigateTo('/', 'video');
  else if (hash === '/image') navigateTo('/', 'image');
  else if (hash === '/doc') navigateTo('/', 'doc');
  else if (hash.startsWith('/')) navigateTo(hash, 'files');
});

// ===== 启动 =====
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { initAuth().catch(e => console.error('initAuth failed:', e)); });
} else {
  initAuth().catch(e => console.error('initAuth failed:', e));
}
