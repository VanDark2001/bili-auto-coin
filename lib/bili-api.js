/**
 * B 站接口封装：WBI 签名、Cookie 读取、视频列表、投币。
 * 运行环境：扩展的 offscreen 文档（需要 cookies / tabs / scripting 权限）。
 */

import { md5 } from './md5.js';
import { HttpTransport } from './transport.js';

const API_HOST = 'https://api.bilibili.com';
const SPACE_HOST = 'https://space.bilibili.com';

/** WBI mixin key 的重排表（官方前端固定值） */
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

// 空间接口的风控指纹参数：社区广泛使用的固定值，缺失容易触发 -352
const DM_IMG_STR = 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ';
const DM_COVER_IMG_STR =
  'QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwICgweDAwMDAzRTlCKSBEaXJlY3QzRDExIHZzXzVfMCBwc181XzApLCBvciBzaW1pbGFy';
const DM_IMG_INTER = '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}';

export class BiliApiError extends Error {
  constructor(code, message, raw) {
    super(message || `B 站接口返回错误码 ${code}`);
    this.name = 'BiliApiError';
    this.code = code;
    this.raw = raw;
  }
}

/**
 * 生成 WBI 签名后的 query string（含 wts / w_rid）。
 * @param {Record<string, string|number>} params
 * @param {string} imgKey
 * @param {string} subKey
 */
export function encWbi(params, imgKey, subKey) {
  const raw = imgKey + subKey;
  const mixinKey = MIXIN_KEY_ENC_TAB.map((n) => raw[n] || '').join('').slice(0, 32);
  const wts = Math.floor(Date.now() / 1000);

  const merged = { ...params, wts: String(wts) };
  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const value = String(merged[key]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');

  const wRid = md5(query + mixinKey);
  return `${query}&w_rid=${wRid}`;
}

function parseWbiKey(url) {
  if (!url) return '';
  return String(url).split('/').pop().split('.')[0];
}

export class BiliApi {
  constructor({ log } = {}) {
    this.imgKey = '';
    this.subKey = '';
    this.keysAt = 0;
    this.csrf = '';
    this.webId = '';
    this.user = null;
    this.http = new HttpTransport(log);
  }

  /**
   * 底层请求：自动签名、自动在「页面转发」和「直连」之间切换。
   * 网络层异常抛 BiliApiError，业务错误码原样返回给调用方判断。
   */
  async request(path, { method = 'GET', query, form, wbi = false } = {}) {
    let url = API_HOST + path;

    if (query) {
      if (wbi) {
        await this.ensureWbiKeys();
        url += '?' + encWbi(query, this.imgKey, this.subKey);
      } else {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(query)) qs.append(k, String(v));
        url += '?' + qs.toString();
      }
    }

    const init = { method };
    if (method !== 'GET' && form) {
      init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
      init.body = new URLSearchParams(
        Object.fromEntries(Object.entries(form).map(([k, v]) => [k, String(v)])),
      ).toString();
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res;
      try {
        res = await this.http.send(url, init);
      } catch (err) {
        if (err && err.name === 'TimeoutError') {
          throw new BiliApiError(-1, '请求超时，请检查网络后重试');
        }
        throw new BiliApiError(-1, `网络请求失败：${err && err.message ? err.message : err}`);
      }

      if (res.status === 412) {
        throw new BiliApiError(412, '被 B 站风控拦截（HTTP 412），请稍后再试');
      }
      if (res.status < 200 || res.status >= 400) {
        throw new BiliApiError(res.status, `B 站返回 HTTP ${res.status}`);
      }

      let json;
      try {
        json = JSON.parse(res.text);
      } catch {
        throw new BiliApiError(-2, 'B 站返回了非 JSON 内容，可能被风控，请稍后再试');
      }

      // 未登录 / 风控：如果是直连模式，切到页面转发再试一次
      const suspicious = json.code === -101 || json.code === -352 || json.code === 412;
      if (attempt === 0 && suspicious && (await this.http.tryTabMode())) {
        continue;
      }

      return json;
    }

    return { code: -1, message: '请求失败' };
  }

  /** 拉取 nav 接口，缓存 WBI 密钥（有效期 30 分钟），同时校验登录状态。 */
  async ensureWbiKeys(force = false) {
    if (!force && this.imgKey && this.subKey && Date.now() - this.keysAt < 30 * 60 * 1000) {
      return;
    }

    const nav = await this.request('/x/web-interface/nav');
    const data = nav && nav.data ? nav.data : {};
    const imgUrl = data.wbi_img && data.wbi_img.img_url;
    const subUrl = data.wbi_img && data.wbi_img.sub_url;

    if (!imgUrl || !subUrl) {
      throw new BiliApiError(nav && nav.code, '无法获取 WBI 签名密钥，请稍后重试');
    }

    this.imgKey = parseWbiKey(imgUrl);
    this.subKey = parseWbiKey(subUrl);
    this.keysAt = Date.now();

    if (data.isLogin) {
      this.user = {
        mid: data.mid,
        uname: data.uname,
        level: (data.level_info && data.level_info.current_level) || 0,
        money: typeof data.money === 'number' ? data.money : null,
      };
    } else {
      this.user = null;
    }
  }

  /** 读取登录校验用 Cookie（bili_jct）。offscreen 里拿不到 chrome.cookies，统一找 background 要。 */
  async getCsrf(force = false) {
    if (this.csrf && !force) return this.csrf;

    let value = '';
    try {
      if (chrome.cookies && typeof chrome.cookies.get === 'function') {
        const cookie = await chrome.cookies.get({
          url: 'https://www.bilibili.com',
          name: 'bili_jct',
        });
        value = (cookie && cookie.value) || '';
      }
    } catch {
      /* 当前上下文没有这个 API，走消息兜底 */
    }

    if (!value) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'OC_GET_CSRF' });
        value = (res && res.value) || '';
      } catch {
        /* 继续报错 */
      }
    }

    if (!value) {
      throw new BiliApiError(
        -101,
        '拿不到登录校验 Cookie（bili_jct）。请打开一个 B 站页面并确认已登录，再重试',
      );
    }

    this.csrf = value;
    return this.csrf;
  }

  /** 当前登录用户信息（未登录抛错）。 */
  async getLoginUser() {
    if (!this.user) {
      // 上一次可能是未登录状态，强制重拉 nav，避免一直吃旧缓存
      this.keysAt = 0;
      await this.ensureWbiKeys(true);
    } else {
      await this.ensureWbiKeys();
    }
    if (!this.user) {
      throw new BiliApiError(-101, '未登录 B 站，请先在浏览器里登录（或先打开一个 B 站页面）');
    }
    return this.user;
  }

  /** 从空间页 HTML 里兜底解析 UP 主昵称 */
  async fetchSpaceTitle(mid) {
    try {
      const res = await this.http.send(`${SPACE_HOST}/${mid}/video`, { method: 'GET' });
      if (!res || res.status !== 200) return '';
      const m = res.text.match(/<title>([^<]*)<\/title>/i);
      if (!m) return '';
      return m[1].replace(/的个人空间.*$/, '').trim();
    } catch {
      return '';
    }
  }

  /** UP 主基本信息（用于展示昵称）。失败返回 null，不阻塞主流程。 */
  async getUserCard(mid) {
    try {
      const json = await this.request('/x/web-interface/card', {
        query: { mid: String(mid), photo: 'false' },
      });
      if (json.code === 0 && json.data && json.data.card) {
        return { mid: json.data.card.mid, name: json.data.card.name, face: json.data.card.face };
      }
    } catch {
      /* 继续走兜底 */
    }

    const name = await this.fetchSpaceTitle(mid);
    return name ? { mid, name, face: '' } : null;
  }

  /**
   * 从任意输入解析 UP 主 mid。
   * 支持：纯 UID、space 链接、带 BV 号的视频链接。
   */
  async resolveMid(input) {
    const raw = String(input || '').trim();
    if (!raw) throw new BiliApiError(-3, '请输入 UP 主主页链接或 UID');

    if (/^\d+$/.test(raw)) return Number(raw);

    const spaceMatch = raw.match(/space\.bilibili\.com\/(\d+)/i);
    if (spaceMatch) return Number(spaceMatch[1]);

    const bvMatch = raw.match(/(BV[0-9A-Za-z]{8,12})/);
    if (bvMatch) {
      const json = await this.request('/x/web-interface/view', { query: { bvid: bvMatch[1] } });
      if (json.code === 0 && json.data && json.data.owner && json.data.owner.mid) {
        return Number(json.data.owner.mid);
      }
      throw new BiliApiError(json.code, `无法解析这个视频链接：${json.message || ''}`);
    }

    const loose = raw.match(/(\d+)/);
    if (loose) return Number(loose[1]);

    throw new BiliApiError(
      -3,
      '没能从链接里找到 UID，请粘贴 UP 主主页链接（space.bilibili.com/xxx）或纯数字 UID',
    );
  }

  /** 空间页里的 w_webid（新版风控参数），拿不到就返回空串。 */
  async fetchSpaceWebId(mid) {
    try {
      const res = await this.http.send(`${SPACE_HOST}/${mid}/video`, { method: 'GET' });
      if (!res || res.status !== 200) return '';
      const m = res.text.match(/"w_webid"\s*:\s*"([^"]+)"/) || res.text.match(/w_webid=([^&"'\\]+)/);
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  /**
   * 获取 UP 主投稿视频列表（一页）。
   * @returns {Promise<{videos: Array<{aid:number,bvid:string,title:string,pubdate:number}>, total:number}>}
   */
  async getSpaceVideos(mid, pn, ps = 30) {
    const params = {
      mid: String(mid),
      pn: String(pn),
      ps: String(ps),
      tid: '0',
      keyword: '',
      order: 'pubdate',
      platform: 'web',
      web_location: '1550101',
      order_avoided: 'true',
      dm_img_list: '[]',
      dm_img_str: DM_IMG_STR,
      dm_cover_img_str: DM_COVER_IMG_STR,
      dm_img_inter: DM_IMG_INTER,
    };

    let fetchedWebId = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const query = { ...params };
      if (this.webId) query.w_webid = this.webId;

      const json = await this.request('/x/space/wbi/arc/search', { query, wbi: true });

      if (json.code === 0) {
        const list = (json.data && json.data.list) || {};
        const vlist = Array.isArray(list.vlist) ? list.vlist : [];
        const total = (json.data && json.data.page && json.data.page.count) || vlist.length;
        return {
          videos: vlist.map((v) => ({ aid: v.aid, bvid: v.bvid, title: v.title, pubdate: v.pubdate })),
          total,
        };
      }

      if (json.code === -352 && !fetchedWebId) {
        fetchedWebId = true;
        this.webId = (await this.fetchSpaceWebId(mid)) || '';
        if (this.webId) continue;
      }

      if (json.code === -352) {
        throw new BiliApiError(
          -352,
          '被 B 站风控拦截（-352）。请先把该 UP 主的主页在浏览器里打开一次、确认能正常看到视频，再重试',
        );
      }
      if (json.code === -101) {
        throw new BiliApiError(-101, '登录状态失效，请刷新 B 站页面重新登录');
      }
      if (json.code === -404 || json.code === -626) {
        throw new BiliApiError(json.code, '这个 UP 主不存在或已被封禁');
      }

      throw new BiliApiError(json.code, `获取视频列表失败：${json.message || '未知错误'}`);
    }

    return { videos: [], total: 0 };
  }

  /** 查询某个稿件当前已投币数量。 */
  async getArchiveCoins(bvid) {
    const json = await this.request('/x/web-interface/archive/coins', { query: { bvid } });
    if (json.code === 0 && json.data && typeof json.data.multiply === 'number') {
      return json.data.multiply;
    }
    // 部分稿件不允许查询，按 0 处理，让投币接口自己去判断
    return 0;
  }

  /**
   * 投币。返回原始 JSON，由上层判断业务错误码。
   * @param {boolean} selectLike 投币时顺带点赞（省一次请求）
   */
  async addCoin({ aid, bvid, multiply, selectLike = false }) {
    const csrf = await this.getCsrf();
    const form = { multiply: String(multiply), cross_domain: 'true', csrf };
    if (selectLike) form.select_like = '1';
    if (aid) form.aid = String(aid);
    if (bvid) form.bvid = bvid;

    return this.request('/x/web-interface/coin/add', { method: 'POST', form });
  }

  /** 点赞（like=1）。返回原始 JSON。 */
  async likeArchive({ aid, bvid }) {
    const csrf = await this.getCsrf();
    const form = { like: '1', csrf };
    if (aid) form.aid = String(aid);
    if (bvid) form.bvid = bvid;

    return this.request('/x/web-interface/archive/like', { method: 'POST', form });
  }

  /**
   * 列出某个用户创建的全部收藏夹。
   * @returns {Promise<Array<{id:number,title:string,media_count:number}>>}
   */
  async listFavFolders(mid) {
    const json = await this.request('/x/v3/fav/folder/created/list-all', {
      query: { up_mid: String(mid) },
    });
    if (json.code !== 0) {
      throw new BiliApiError(
        json.code,
        `获取收藏夹列表失败：${json.message || '未知错误'}（code ${json.code}）`,
      );
    }
    const data = json.data || {};
    const list = Array.isArray(data.list) ? data.list : Array.isArray(data) ? data : [];
    return list.map((f) => ({
      id: Number(f.id),
      title: String(f.title || ''),
      media_count: Number(f.media_count || 0),
    }));
  }

  /**
   * 新建收藏夹。
   * @param {string} title
   * @param {0|1} privacy 0 公开 / 1 私密
   * @returns {Promise<{id:number,title:string}>}
   */
  async createFavFolder(title, privacy = 1) {
    const csrf = await this.getCsrf();
    const json = await this.request('/x/v3/fav/folder/add', {
      method: 'POST',
      form: { title, intro: '', privacy: String(privacy), csrf },
    });

    if (json.code !== 0) {
      const msg = json.message || '未知错误';
      if (json.code === -101 || json.code === -111 || json.code === -102) {
        throw new BiliApiError(json.code, `创建收藏夹失败：${msg}`);
      }
      throw new BiliApiError(json.code, `创建收藏夹失败：${msg}（code ${json.code}）`);
    }

    const data = json.data || {};
    const id = Number(data.id || data.fid || 0);
    if (!id) throw new BiliApiError(-1, '收藏夹创建成功但没拿到 id，请稍后重试');

    return { id, title: data.title || title };
  }

  /** 把稿件加入收藏夹。返回原始 JSON。 */
  async addToFavFolder({ aid, folderId }) {
    const csrf = await this.getCsrf();
    return this.request('/medialist/gateway/coll/resource/deal', {
      method: 'POST',
      form: {
        rid: String(aid),
        type: '2',
        add_media_ids: String(folderId),
        del_media_ids: '',
        csrf,
      },
    });
  }
}

export default BiliApi;
