/**
 * HTTP 传输层（跑在 offscreen 文档里，所以不直接碰 chrome.tabs / chrome.cookies）。
 *
 * - tab 模式：请 background 找已打开的 B 站页面代发请求，天然带登录 Cookie，成功率最高；
 * - direct 模式：扩展自己直连 api.bilibili.com（有 host 权限），不依赖标签页。
 * 默认先试 tab，不可用就自动降到 direct。
 */

export class HttpTransport {
  constructor(log) {
    this.log = typeof log === 'function' ? log : () => {};
    this.mode = null; // 'tab' | 'direct'
    this.announced = false;
  }

  /** 尝试切到 tab 模式（改由 background 处理，这里只是重置状态） */
  async tryTabMode() {
    if (this.mode === 'tab') return false;
    this.mode = 'tab';
    this.announced = false;
    return true;
  }

  async proxyViaTab(url, init) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'OC_TAB_FETCH', url, init });
      return res && typeof res === 'object' ? res : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async directFetch(url, init) {
    const fetchInit = {
      method: init.method || 'GET',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
    };
    if (init.headers) fetchInit.headers = init.headers;
    if (init.body) fetchInit.body = init.body;

    const res = await fetch(url, fetchInit);
    const text = await res.text();
    return { status: res.status, text };
  }

  async send(url, init = {}) {
    if (this.mode === null) this.mode = 'tab';

    if (this.mode === 'tab') {
      const res = await this.proxyViaTab(url, init);
      if (res.ok) {
        if (!this.announced) {
          this.log('使用已打开的 B 站页面发送请求（可携带完整登录状态）');
          this.announced = true;
        }
        return { status: res.status, text: res.text };
      }
      if (res.noTab) this.log('没有找到已打开的 B 站页面，改用扩展直连请求');
      else this.log('B 站页面转发失败，改用扩展直连请求');
      this.mode = 'direct';
    }

    return this.directFetch(url, init);
  }
}

export default HttpTransport;
