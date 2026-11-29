/**
 * 传输层测试：验证引擎在 offscreen 里通过 background 走「B 站页面转发」，
 * 以及 csrf 的兜底链路（chrome.cookies 不可用 → 消息 → background）。
 *
 * 运行：node dev/transport.test.mjs
 */
import { BiliApi } from "../lib/bili-api.js";

let directCalls = 0;
let proxyCalls = 0;
let csrfCalls = 0;

const json = (obj) => JSON.stringify(obj);

const routes = {
  "/x/web-interface/nav": {
    code: 0,
    data: {
      isLogin: true,
      mid: 1,
      uname: "我",
      level_info: { current_level: 6 },
      wbi_img: {
        img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
        sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
      },
    },
  },
  "/x/space/wbi/arc/search": {
    code: 0,
    data: { list: { vlist: [{ aid: 1, bvid: "BV1", title: "t", pubdate: 0 }] }, page: { count: 1 } },
  },
  "/x/web-interface/coin/add": { code: 0, message: "0" },
  "/x/web-interface/archive/coins": { code: 0, data: { multiply: 0 } },
};

// 模拟 background：offscreen 只能通过消息拿到特权能力
globalThis.chrome = {
  runtime: {
    sendMessage: async (msg) => {
      if (msg.type === "OC_TAB_FETCH") {
        proxyCalls += 1;
        const u = new URL(msg.url);
        const body = routes[u.pathname];
        if (!body) return { ok: true, status: 404, text: json({ code: -404 }) };
        return { ok: true, status: 200, text: json(body) };
      }
      if (msg.type === "OC_GET_CSRF") {
        csrfCalls += 1;
        return { ok: true, value: "csrf-from-background" };
      }
      return { ok: false };
    },
  },
  // offscreen 里这些 API 实际不存在，故意抛错验证兜底
  cookies: {
    get: async () => {
      throw new TypeError("chrome.cookies is not available in offscreen");
    },
  },
};

globalThis.fetch = async () => {
  directCalls += 1;
  return { status: 500, ok: false, text: async () => "should not be called" };
};

const logs = [];
const api = new BiliApi({ log: (m) => logs.push(m) });

const user = await api.getLoginUser();
const page = await api.getSpaceVideos(2, 1);
const coin = await api.addCoin({ aid: 1, bvid: "BV1", multiply: 1 });

const ok =
  user.uname === "我" &&
  page.videos.length === 1 &&
  coin.code === 0 &&
  directCalls === 0 &&
  proxyCalls === 3 &&
  csrfCalls === 1 &&
  api.http.mode === "tab";

console.log({
  user: user.uname,
  videos: page.videos.length,
  coin: coin.code,
  directCalls,
  proxyCalls,
  csrfCalls,
  mode: api.http.mode,
  logs,
});
console.log(ok ? "PASS 页面转发 + csrf 兜底" : "FAIL 页面转发 + csrf 兜底");
process.exit(ok ? 0 : 1);
