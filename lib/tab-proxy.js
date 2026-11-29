/**
 * 需要特权 chrome API（tabs / scripting / cookies）的操作统一放这里，
 * 由 background Service Worker 调用。
 *
 * 原因：投币引擎跑在 offscreen 文档里，那个上下文拿不到 chrome.cookies / chrome.tabs，
 * 直接调用会抛 “Cannot read properties of undefined”。
 */

const TAB_QUERY = ['https://*.bilibili.com/*'];

/** 给标签页打分，越小越优先 */
function scoreTab(tab) {
  const url = tab.url || '';
  if (/^https:\/\/space\.bilibili\.com\/\d+/.test(url)) return tab.active ? 0 : 1;
  if (/^https:\/\/www\.bilibili\.com\/video\//.test(url)) return tab.active ? 2 : 3;
  if (/^https:\/\/www\.bilibili\.com\//.test(url)) return 4;
  if (/^https:\/\/(t|space)\.bilibili\.com\//.test(url)) return 5;
  return 6;
}

export async function listBiliTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: TAB_QUERY });
    return tabs
      .filter((t) => typeof t.id === 'number' && !t.discarded)
      .sort((a, b) => scoreTab(a) - scoreTab(b));
  } catch {
    return [];
  }
}

async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch {
    return false;
  }
}

/**
 * 让已打开的 B 站页面替扩展发请求（同站请求，带完整登录态）。
 * @returns {Promise<{ok:boolean,status?:number,text?:string,noTab?:boolean,error?:string}>}
 */
export async function fetchViaBiliTab(url, init = {}) {
  const tabs = await listBiliTabs();
  if (!tabs.length) return { ok: false, noTab: true };

  const payload = {
    type: 'OC_PROXY_FETCH',
    url,
    method: init.method || 'GET',
    body: init.body || null,
    headers: init.headers || null,
  };

  // 最多试两个标签页，遇到 CORS 之类的问题就换下一个
  for (const tab of tabs.slice(0, 2)) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await chrome.tabs.sendMessage(tab.id, payload);
        if (res && res.ok) return res;
        if (res && res.error) break; // 这个页面发不出去，换下一个
      } catch {
        /* 页面里还没有 content script */
      }
      if (!(await ensureContentScript(tab.id))) break;
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  return { ok: false, error: '页面转发失败' };
}

/**
 * 取登录校验 Cookie（bili_jct）。
 * 先查 Cookie 存储，拿不到再从已打开的 B 站页面 document.cookie 里读。
 */
export async function getBiliCsrf() {
  try {
    const cookie = await chrome.cookies.get({
      url: 'https://www.bilibili.com',
      name: 'bili_jct',
    });
    if (cookie && cookie.value) return cookie.value;
  } catch {
    /* 没有 cookies 权限或查询失败，继续走兜底 */
  }

  const tabs = await listBiliTabs();
  for (const tab of tabs.slice(0, 2)) {
    try {
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'OC_GET_COOKIE' });
      if (res && res.csrf) return res.csrf;
    } catch {
      const injected = await ensureContentScript(tab.id);
      if (!injected) continue;
      try {
        const res = await chrome.tabs.sendMessage(tab.id, { type: 'OC_GET_COOKIE' });
        if (res && res.csrf) return res.csrf;
      } catch {
        /* 下一个 */
      }
    }
  }

  return '';
}
