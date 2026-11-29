/**
 * Background Service Worker：
 * 1. 负责按需创建 offscreen 文档（真正的任务引擎跑在里面，不会被 SW 回收打断）
 * 2. 把 popup 的启动/停止指令转交给引擎
 * 3. 保存用户上次的配置
 */

import { fetchViaBiliTab, getBiliCsrf } from './lib/tab-proxy.js';

const OFFSCREEN_URL = 'offscreen.html';
const STATE_KEY = 'oc_state';

const DEFAULTS = {
  multiply: 1,
  maxVideos: 0,
  topUp: false,
  lastTarget: '',
  actions: { coin: true, like: true, fav: true },
  favFolder: '',
  speed: 'normal',
};

async function hasOffscreen() {
  try {
    if (typeof chrome.offscreen.hasDocument === 'function') {
      return await chrome.offscreen.hasDocument();
    }
  } catch {
    /* 老版本回退 */
  }
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['BLOBS'],
      justification: '在后台持续执行自动投币任务，避免 Service Worker 被浏览器回收导致任务中断。',
    });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    // 并发创建时可能已经存在，忽略
    if (!/single offscreen|already exists|Only a single/i.test(message)) throw err;
  }
}

/** 等引擎的监听器就绪，最多等 4 秒 */
async function waitForEngine(timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'OC_PING' });
      if (res && res.ok) return true;
    } catch {
      /* 还没起来，继续等 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(DEFAULTS);
  await chrome.storage.local.set({ ...DEFAULTS, ...stored });
  await chrome.storage.session.remove(STATE_KEY).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  // 浏览器重启后残留的 running 状态没有意义，清掉避免 UI 误判
  chrome.storage.session.remove(STATE_KEY).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'OC_START') {
    (async () => {
      try {
        await ensureOffscreen();
        const ready = await waitForEngine();
        if (!ready) {
          sendResponse({ ok: false, error: '投币引擎启动失败，请重新加载扩展后再试' });
          return;
        }
        const config = { ...DEFAULTS, ...(msg.config || {}) };
        await chrome.storage.local.set({
          multiply: config.multiply,
          maxVideos: config.maxVideos,
          topUp: config.topUp,
          lastTarget: config.target || '',
          actions: config.actions,
          favFolder: config.favFolder || '',
          speed: config.speed || 'normal',
        });
        const res = await chrome.runtime.sendMessage({ type: 'OC_RUN', config });
        sendResponse(res && typeof res === 'object' ? res : { ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (msg.type === 'OC_STOP') {
    (async () => {
      try {
        await chrome.runtime.sendMessage({ type: 'OC_STOP' });
      } catch {
        /* 引擎可能已经退出 */
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'OC_TAB_FETCH') {
    (async () => {
      try {
        const res = await fetchViaBiliTab(msg.url, msg.init || {});
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (msg.type === 'OC_GET_CSRF') {
    (async () => {
      try {
        const value = await getBiliCsrf();
        sendResponse({ ok: Boolean(value), value });
      } catch (err) {
        sendResponse({ ok: false, value: '', error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  return false;
});
