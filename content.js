/**
 * 内容脚本：跑在 bilibili.com 页面里，替扩展发同站请求。
 * 这样请求天然带页面的登录 Cookie、Origin、Referer，不会被跨站 Cookie 策略拦截。
 *
 * 同一页面可能被自动注入 + 手动补注入两次，用标志位避免重复注册监听器。
 */

if (!globalThis.__OC_PROXY_INSTALLED__) {
  globalThis.__OC_PROXY_INSTALLED__ = true;

  const TIMEOUT = 25000;

  async function proxyFetch({ url, method = 'GET', body = null, headers = null }) {
    if (typeof url !== 'string' || !/^https:\/\/api\.bilibili\.com\//.test(url)) {
      return { ok: false, error: '不支持的请求地址' };
    }

    const init = {
      method,
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT),
    };
    if (headers) init.headers = headers;
    if (body && method !== 'GET') init.body = body;

    try {
      const res = await fetch(url, init);
      const text = await res.text();
      return { ok: true, status: res.status, text };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;

    if (msg.type === 'OC_PROXY_FETCH') {
      proxyFetch(msg).then(sendResponse);
      return true;
    }

    // 兜底：Cookie 存储拿不到 bili_jct 时，从页面 document.cookie 里读（bili_jct 不是 HttpOnly）
    if (msg.type === 'OC_GET_COOKIE') {
      const match = document.cookie.match(/(?:^|;\s*)bili_jct=([^;]+)/);
      let csrf = '';
      if (match) {
        try {
          csrf = decodeURIComponent(match[1]);
        } catch {
          csrf = match[1];
        }
      }
      sendResponse({ ok: Boolean(csrf), csrf });
      return false;
    }

    return false;
  });
}
