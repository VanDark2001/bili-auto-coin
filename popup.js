/**
 * Popup 界面逻辑：配置 → 启动引擎 → 实时渲染进度。
 */

const $ = (id) => document.getElementById(id);

const els = {
  target: $('target'),
  maxVideos: $('maxVideos'),
  topUp: $('topUp'),
  coinSeg: $('coinSeg'),
  actionChips: $('actionChips'),
  speedChips: $('speedChips'),
  favField: $('favField'),
  favFolder: $('favFolder'),
  startBtn: $('startBtn'),
  stopBtn: $('stopBtn'),
  badge: $('badge'),
  statusText: $('statusText'),
  pct: $('pct'),
  barFill: $('barFill'),
  sTotal: $('sTotal'),
  sSuccess: $('sSuccess'),
  sSkip: $('sSkip'),
  sFail: $('sFail'),
  sCoins: $('sCoins'),
  sLikes: $('sLikes'),
  sFavs: $('sFavs'),
  folderInfo: $('folderInfo'),
  cacheInfo: $('cacheInfo'),
  clearCache: $('clearCache'),
  logs: $('logs'),
  logMeta: $('logMeta'),
  hint: $('hint'),
};

const STATUS_LABEL = {
  idle: '空闲',
  preparing: '准备中',
  running: '三连中',
  stopping: '停止中',
  done: '已完成',
  stopped: '已停止',
  error: '出错',
};

const BUSY_STATUS = new Set(['preparing', 'running', 'stopping']);

// 与 lib/engine.js 里的 progressKey 保持一致
const PROGRESS_PREFIX = 'oc_progress_';

function uidFromInput(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/space\.bilibili\.com\/(\d+)/i);
  return m ? m[1] : '';
}

function progressKeyOf(uid) {
  return `${PROGRESS_PREFIX}${uid}`;
}

const DEFAULT_ACTIONS = { coin: true, like: true, fav: true };

let local = {
  multiply: 1,
  maxVideos: 0,
  topUp: false,
  lastTarget: '',
  actions: { ...DEFAULT_ACTIONS },
  favFolder: '',
  speed: 'normal',
};
let lastLogSignature = '';

/* ---------------- 初始化 ---------------- */

async function init() {
  const stored = await chrome.storage.local.get({
    multiply: 1,
    maxVideos: 0,
    topUp: false,
    lastTarget: '',
    actions: DEFAULT_ACTIONS,
    favFolder: '',
    speed: 'normal',
  });
  local = { ...local, ...stored };
  local.actions = { ...DEFAULT_ACTIONS, ...(stored.actions || {}) };

  els.target.value = local.lastTarget || '';
  els.maxVideos.value = String(local.maxVideos || 0);
  els.topUp.checked = Boolean(local.topUp);
  els.favFolder.value = local.favFolder || '';
  setMultiply(local.multiply === 2 ? 2 : 1);
  setActions(local.actions);
  setSpeed(local.speed);
  refreshCacheInfo();

  // 拿引擎的实时状态（offscreen 文档存在时）
  let live = null;
  let engineRunning = false;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'OC_GET_STATE' });
    if (res && res.state) {
      live = res.state;
      engineRunning = Boolean(res.running);
    }
  } catch {
    /* 引擎还没起来，正常 */
  }

  if (live) {
    if (BUSY_STATUS.has(live.status) && !engineRunning) {
      render({ ...live, status: 'idle', message: '上次任务已中断，可以重新开始' });
    } else {
      render(live);
    }
    return;
  }

  // 引擎不在时，回退到上次保存的状态；残留的「运行中」要修正，否则按钮会一直锁死
  try {
    const saved = await chrome.storage.session.get('oc_state');
    const state = saved && saved.oc_state;
    if (state) {
      if (BUSY_STATUS.has(state.status)) {
        render({ ...state, status: 'idle', message: '上次任务已中断，可以重新开始' });
      } else {
        render(state);
      }
    }
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 控件事件 ---------------- */

function setMultiply(value) {
  local.multiply = value === 2 ? 2 : 1;
  for (const btn of els.coinSeg.querySelectorAll('button')) {
    btn.classList.toggle('active', Number(btn.dataset.coin) === local.multiply);
  }
}

function setActions(actions) {
  local.actions = { ...DEFAULT_ACTIONS, ...actions };
  for (const chip of els.actionChips.querySelectorAll('.chip')) {
    chip.classList.toggle('active', Boolean(local.actions[chip.dataset.act]));
  }
  els.favField.classList.toggle('hidden', !local.actions.fav);
}

function setSpeed(speed) {
  local.speed = ['safe', 'normal', 'fast'].includes(speed) ? speed : 'normal';
  for (const chip of els.speedChips.querySelectorAll('.chip')) {
    chip.classList.toggle('active', chip.dataset.speed === local.speed);
  }
}

els.speedChips.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip || chip.disabled) return;
  setSpeed(chip.dataset.speed);
  saveConfig();
});

els.coinSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-coin]');
  if (!btn || btn.disabled) return;
  setMultiply(Number(btn.dataset.coin));
  saveConfig();
});

els.actionChips.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip || chip.disabled) return;

  const next = { ...local.actions, [chip.dataset.act]: !local.actions[chip.dataset.act] };
  if (!next.coin && !next.like && !next.fav) {
    setHint('至少保留一个动作', 'warn');
    return;
  }
  setActions(next);
  saveConfig();
});

els.maxVideos.addEventListener('change', () => {
  const n = Math.max(0, Math.floor(Number(els.maxVideos.value) || 0));
  els.maxVideos.value = String(n);
  saveConfig();
});

els.topUp.addEventListener('change', saveConfig);
els.favFolder.addEventListener('change', saveConfig);

els.target.addEventListener('input', () => {
  setHint('请先确保当前浏览器已登录 B 站。');
  scheduleCacheInfo();
});

els.target.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !els.startBtn.disabled) start();
});

els.startBtn.addEventListener('click', start);
els.stopBtn.addEventListener('click', stop);
els.clearCache.addEventListener('click', clearProgress);

/* ---------------- 本地进度 ---------------- */

let cacheTimer = 0;

function scheduleCacheInfo() {
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(refreshCacheInfo, 250);
}

function renderCacheCount(n) {
  els.cacheInfo.textContent = n > 0 ? `本地进度：已记录 ${n} 个视频` : '本地进度：无记录';
}

async function refreshCacheInfo() {
  const uid = uidFromInput(els.target.value);
  if (!uid) {
    renderCacheCount(0);
    return;
  }
  try {
    const key = progressKeyOf(uid);
    const data = await chrome.storage.local.get(key);
    const rec = data && data[key];
    renderCacheCount(rec && rec.videos ? Object.keys(rec.videos).length : 0);
  } catch {
    renderCacheCount(0);
  }
}

async function clearProgress() {
  const uid = uidFromInput(els.target.value);
  try {
    if (uid) {
      await chrome.storage.local.remove(progressKeyOf(uid));
    } else {
      // 没填 UID 就清掉所有 UP 的进度
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all).filter((k) => k.startsWith(PROGRESS_PREFIX));
      if (keys.length) await chrome.storage.local.remove(keys);
    }
    renderCacheCount(0);
    setHint('已清除本地进度，下次开始会从头重新检查一遍');
  } catch (err) {
    setHint(`清除失败：${err && err.message ? err.message : err}`, 'error');
  }
}

async function saveConfig() {
  local.maxVideos = Math.max(0, Math.floor(Number(els.maxVideos.value) || 0));
  local.topUp = els.topUp.checked;
  local.lastTarget = els.target.value.trim();
  local.favFolder = els.favFolder.value.trim();
  try {
    await chrome.storage.local.set(local);
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 启动 / 停止 ---------------- */

async function start() {
  const target = els.target.value.trim();
  if (!target) {
    setHint('请先填写 UP 主主页链接或 UID', 'warn');
    els.target.focus();
    return;
  }

  await saveConfig();
  setBusy(true);
  setHint('正在启动引擎…');

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'OC_START',
      config: {
        target,
        multiply: local.multiply,
        maxVideos: Math.max(0, Math.floor(Number(els.maxVideos.value) || 0)),
        topUp: els.topUp.checked,
        actions: { ...local.actions },
        favFolder: local.favFolder,
        speed: local.speed,
      },
    });

    if (!res || !res.ok) {
      setBusy(false);
      setHint((res && res.error) || '启动失败，请重试', 'error');
      return;
    }
    setHint('任务已启动，可以关闭这个窗口，三连会在后台继续。');
  } catch (err) {
    setBusy(false);
    setHint(`启动失败：${err && err.message ? err.message : err}`, 'error');
  }
}

async function stop() {
  els.stopBtn.disabled = true;
  setHint('正在停止…');
  try {
    await chrome.runtime.sendMessage({ type: 'OC_STOP' });
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 渲染 ---------------- */

function setHint(text, type) {
  els.hint.textContent = text;
  els.hint.className = `hint${type ? ` ${type}` : ''}`;
}

function setBusy(busy) {
  els.startBtn.disabled = busy;
  els.stopBtn.disabled = !busy;
  els.target.disabled = busy;
  els.maxVideos.disabled = busy;
  els.topUp.disabled = busy;
  els.favFolder.disabled = busy;
  if (els.clearCache) els.clearCache.disabled = busy;
  for (const btn of els.coinSeg.querySelectorAll('button')) btn.disabled = busy;
  for (const chip of els.actionChips.querySelectorAll('.chip')) chip.disabled = busy;
  for (const chip of els.speedChips.querySelectorAll('.chip')) chip.disabled = busy;
}

function render(state) {
  if (!state) return;

  const status = state.status || 'idle';
  const busy = BUSY_STATUS.has(status);

  els.badge.textContent = STATUS_LABEL[status] || status;
  els.badge.className = `badge ${status}`;

  if (status !== 'idle') setBusy(busy);

  const planned = state.plannedVideos || state.totalVideos || 0;
  const processed = state.processed || 0;
  const pct =
    planned > 0
      ? Math.min(100, Math.round((processed / planned) * 100))
      : status === 'done' || status === 'stopped' || status === 'error'
        ? 100
        : 0;

  els.statusText.textContent = state.message || '等待开始';
  els.pct.textContent = `${pct}%${formatEta(state, planned, processed)}`;
  els.barFill.style.width = `${pct}%`;

  els.sTotal.textContent = String(state.totalVideos || 0);
  els.sSuccess.textContent = String(state.succeeded || 0);
  els.sSkip.textContent = String(state.skipped || 0);
  els.sFail.textContent = String(state.failed || 0);
  els.sCoins.textContent = String(state.coins || 0);
  els.sLikes.textContent = String(state.likes || 0);
  els.sFavs.textContent = String(state.favorites || 0);

  if (state.actions && state.actions.fav === false) {
    els.folderInfo.textContent = '收藏已停用';
    els.folderInfo.title = '';
  } else if (state.favFolderName) {
    els.folderInfo.textContent = `收藏夹：${state.favFolderName}`;
    els.folderInfo.title = state.favFolderName;
  } else {
    els.folderInfo.textContent = '收藏夹：未创建';
    els.folderInfo.title = '';
  }

  if (state.upName) {
    els.logMeta.textContent = `${state.upName} · ${(state.logs || []).length} 条`;
  } else {
    els.logMeta.textContent = `${(state.logs || []).length} 条`;
  }

  if (status !== 'idle' && typeof state.cached === 'number') {
    renderCacheCount(state.cached);
  }

  renderLogs(state.logs || []);

  if (status === 'done') {
    setHint(state.message || '已完成', 'warn');
  } else if (status === 'error') {
    setHint(state.message || '出错了', 'error');
  } else if (status === 'stopped') {
    setHint('已停止。再次开始时，已做过的动作会自动跳过。');
  } else if (busy) {
    setHint('任务运行中，可以关闭此窗口，三连会在后台继续。');
  }
}

function formatEta(state, planned, processed) {
  if (!BUSY_STATUS.has(state.status)) return '';
  if (!state.startedAt || planned <= processed) return '';

  // 命中缓存的视频几乎不耗时，算平均速度时要剔掉
  const done = processed - (state.cacheSkipped || 0);
  if (done < 3) return '';

  const elapsed = Date.now() - state.startedAt;
  const left = (elapsed / done) * (planned - processed);
  if (!Number.isFinite(left) || left <= 0) return '';

  if (left < 60000) return ' · 剩不到 1 分钟';
  const minutes = Math.ceil(left / 60000);
  if (minutes < 60) return ` · 剩 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return ` · 剩 ${hours} 小时${rest ? ` ${rest} 分` : ''}`;
}

function renderLogs(logs) {
  const signature = logs.length ? `${logs.length}:${logs[logs.length - 1].id}` : '0';
  if (signature === lastLogSignature) return;
  lastLogSignature = signature;

  if (!logs.length) {
    els.logs.innerHTML = '<div class="log-empty">暂无日志，点击「开始三连」后这里会实时显示进度</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of logs) {
    const line = document.createElement('div');
    line.className = `log-line ${item.level || 'info'}`;

    const time = document.createElement('span');
    time.className = 't';
    time.textContent = item.t;

    const text = document.createElement('span');
    text.textContent = item.text;

    line.append(time, text);
    frag.append(line);
  }

  els.logs.replaceChildren(frag);
  els.logs.scrollTop = els.logs.scrollHeight;
}

/* ---------------- 消息监听 ---------------- */

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'OC_STATE' && msg.state) render(msg.state);
  return false;
});

init().catch(() => {});
