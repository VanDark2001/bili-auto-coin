/**
 * offscreen 文档：承载真正的任务引擎。
 * 为什么不放 Service Worker？MV3 的 SW 空闲 30 秒会被回收，
 * 而 offscreen 文档可以长期存活，投币任务（可能十几分钟）才不会中断。
 */

import { CoinEngine } from './lib/engine.js';

const STATE_KEY = 'oc_state';

const engine = new CoinEngine(async (state) => {
  try {
    await chrome.storage.session.set({ [STATE_KEY]: state });
  } catch {
    /* storage 失败不影响任务 */
  }
  try {
    await chrome.runtime.sendMessage({ type: 'OC_STATE', state });
  } catch {
    /* popup 没打开时没有接收者，正常 */
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  switch (msg.type) {
    case 'OC_RUN': {
      if (engine.running) {
        sendResponse({ ok: false, error: '已有任务在运行中' });
        return false;
      }
      // 不 await：任务在后台继续跑，进度通过 OC_STATE 推送
      engine.start(msg.config || {});
      sendResponse({ ok: true });
      return false;
    }
    case 'OC_STOP': {
      engine.stop();
      sendResponse({ ok: true });
      return false;
    }
    case 'OC_GET_STATE': {
      sendResponse({ ok: true, state: engine.getState(), running: engine.running });
      return false;
    }
    case 'OC_PING': {
      sendResponse({ ok: true, running: engine.running });
      return false;
    }
    default:
      return false;
  }
});

// 告诉 background：引擎已就绪（用于启动握手）
chrome.runtime.sendMessage({ type: 'OC_READY' }).catch(() => {});
