/**
 * 引擎场景测试（不需要联网、不需要登录）：
 * 用假的 chrome.* 和 fetch 模拟 B 站接口，验证三连决策、上限处理、收藏夹、
 * 本地进度记忆（断点续跑）、失败熔断等。
 *
 * 运行：node dev/engine.test.mjs
 */
import { CoinEngine } from "../lib/engine.js";

const videos = [
  { aid: 101, bvid: "BV101", title: "视频一", pubdate: 1 },
  { aid: 102, bvid: "BV102", title: "视频二", pubdate: 2 },
  { aid: 103, bvid: "BV103", title: "视频三", pubdate: 3 },
  { aid: 104, bvid: "BV104", title: "视频四", pubdate: 4 },
  { aid: 105, bvid: "BV105", title: "视频五", pubdate: 5 },
  { aid: 106, bvid: "BV106", title: "视频六", pubdate: 6 },
];

const json = (obj) => ({ status: 200, ok: true, text: async () => JSON.stringify(obj) });

/* ---------------- chrome.* 假实现 ---------------- */

const store = {};
const calls = [];

const clone = (v) => JSON.parse(JSON.stringify(v));

function resetStore() {
  for (const k of Object.keys(store)) delete store[k];
}

globalThis.chrome = {
  cookies: { get: async () => ({ value: "csrf-token" }) },
  runtime: { sendMessage: async () => ({ ok: false }) },
  storage: {
    local: {
      get: async (key) => {
        if (key == null) return clone(store);
        if (typeof key === "string") return { [key]: clone(store[key]) };
        if (Array.isArray(key)) {
          const out = {};
          for (const k of key) if (k in store) out[k] = clone(store[k]);
          return out;
        }
        const out = { ...key };
        for (const k of Object.keys(key)) if (k in store) out[k] = clone(store[k]);
        return out;
      },
      set: async (obj) => {
        for (const [k, v] of Object.entries(obj)) store[k] = clone(v);
      },
      remove: async (key) => {
        for (const k of Array.isArray(key) ? key : [key]) delete store[k];
      },
    },
  },
  tabs: {
    query: async () => [],
    get: async () => {
      throw new Error("no tab");
    },
    sendMessage: async () => {
      throw new Error("no content script");
    },
  },
  scripting: {
    executeScript: async () => {
      throw new Error("blocked");
    },
  },
};

/* ---------------- B 站接口假实现 ---------------- */

function makeFetch(overrides) {
  return async (url, init) => {
    const u = new URL(url);
    const p = u.pathname;
    calls.push(p);

    if (p === "/x/web-interface/nav") {
      return json({
        code: 0,
        data: {
          isLogin: true,
          mid: 1,
          uname: "我",
          level_info: { current_level: 6 },
          money: 99,
          wbi_img: {
            img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
            sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
          },
        },
      });
    }
    if (p === "/x/web-interface/card") return json({ code: 0, data: { card: { mid: 2, name: "测试UP" } } });

    if (p === "/x/space/wbi/arc/search") {
      const pn = Number(u.searchParams.get("pn"));
      const slice = pn === 1 ? videos.slice(0, 3) : pn === 2 ? videos.slice(3) : [];
      return json({ code: 0, data: { list: { vlist: slice }, page: { count: 6, pn, ps: 30 } } });
    }

    if (p === "/x/web-interface/archive/coins") {
      if (overrides.zeroOwned) return json({ code: 0, data: { multiply: 0 } });
      const bv = u.searchParams.get("bvid");
      if (bv === "BV102") return json({ code: 0, data: { multiply: 2 } });
      if (bv === "BV103") return json({ code: 0, data: { multiply: 1 } });
      return json({ code: 0, data: { multiply: 0 } });
    }

    if (p === "/x/web-interface/coin/add") {
      const body = new URLSearchParams(init.body);
      const aid = body.get("aid");
      if (overrides.coin && overrides.coin[aid]) return json(overrides.coin[aid]);
      if (overrides.allCoins) return json(overrides.allCoins);
      if (overrides.likedCoins) return json({ code: 0, message: "0", data: { like: true } });
      return json({ code: 0, message: "0" });
    }

    if (p === "/x/web-interface/archive/like") {
      if (overrides.like) return json(overrides.like);
      return json({ code: 0, message: "0" });
    }

    if (p === "/medialist/gateway/coll/resource/deal") {
      if (overrides.fav) return json(overrides.fav);
      return json({ code: 0, message: "success" });
    }

    if (p === "/x/v3/fav/folder/created/list-all") {
      if (overrides.folderListError) return json({ code: -403, message: "访问权限不足" });
      return json({ code: 0, data: { count: 0, list: overrides.folders || [] } });
    }

    if (p === "/x/v3/fav/folder/add") {
      const body = new URLSearchParams(init.body);
      return json({ code: 0, data: { id: overrides.createdFolderId || 999, title: body.get("title") } });
    }

    return json({ code: -404, message: "not mocked" });
  };
}

function snapshot(state) {
  return {
    status: state.status,
    total: state.totalVideos,
    planned: state.plannedVideos,
    processed: state.processed,
    succeeded: state.succeeded,
    skipped: state.skipped,
    failed: state.failed,
    coins: state.coins,
    likes: state.likes,
    favorites: state.favorites,
    favFolderId: state.favFolderId,
  };
}

function check(name, state, expected) {
  const got = snapshot(state);
  let bad = 0;
  for (const [k, v] of Object.entries(expected)) {
    if (k === "messageIncludes") {
      if (!String(state.message).includes(v)) {
        bad += 1;
        console.log(`  MISMATCH message: ${state.message}`);
      }
      continue;
    }
    if (got[k] !== v) {
      bad += 1;
      console.log(`  MISMATCH ${k}: got ${got[k]} want ${v}`);
    }
  }
  console.log(`${bad ? "FAIL" : "PASS"} ${name} -> ${JSON.stringify(got)}`);
  if (bad) console.log("  logs:", state.logs.map((l) => l.text).join(" | "));
  return bad;
}

async function run(name, config, overrides, expected) {
  resetStore();
  calls.length = 0;
  globalThis.fetch = makeFetch(overrides);
  const engine = new CoinEngine(() => {});
  await engine.start({
    target: "https://space.bilibili.com/2",
    multiply: 2,
    maxVideos: 0,
    speed: "fast",
    ...config,
  });
  return check(name, engine.getState(), expected);
}

/* ---------------- 用例 ---------------- */

let fails = 0;

fails += await run(
  "默认三连（跳过已投）",
  { topUp: false },
  { coin: { 104: { code: 34003, message: "非法的投币数量" } } },
  { status: "done", total: 6, planned: 6, processed: 6, succeeded: 6, skipped: 0, failed: 0,
    coins: 6, likes: 6, favorites: 6, favFolderId: 999 },
);

fails += await run(
  "补齐模式",
  { topUp: true },
  { coin: { 104: { code: 34003, message: "非法的投币数量" } } },
  { status: "done", processed: 6, succeeded: 6, skipped: 0, coins: 7, likes: 6, favorites: 6 },
);

fails += await run(
  "投币上限后继续点赞收藏",
  { topUp: false },
  { coin: { 104: { code: 34005, message: "超过投币上限" } } },
  { status: "done", processed: 6, succeeded: 6, skipped: 0, failed: 0,
    coins: 2, likes: 6, favorites: 6, messageIncludes: "上限" },
);

fails += await run(
  "单视频 1 币",
  { multiply: 1, topUp: false },
  { coin: { 104: { code: 34003, message: "非法的投币数量" } } },
  { status: "done", succeeded: 6, skipped: 0, coins: 3, likes: 6, favorites: 6 },
);

fails += await run(
  "最多处理 2 个",
  { maxVideos: 2, topUp: false },
  {},
  { status: "done", planned: 2, total: 6, succeeded: 2, skipped: 0, coins: 2, likes: 2, favorites: 2 },
);

fails += await run(
  "已点赞/已收藏不重复计数",
  { topUp: false },
  { like: { code: 65006, message: "重复点赞" }, fav: { code: 11201, message: "已经收藏过了" } },
  { status: "done", succeeded: 4, skipped: 2, coins: 8, likes: 0, favorites: 0 },
);

fails += await run(
  "复用同名收藏夹",
  { topUp: false, favFolder: "我的三连夹" },
  { folders: [{ id: 888, title: "我的三连夹", media_count: 12 }] },
  { status: "done", favorites: 6, favFolderId: 888 },
);

fails += await run(
  "只点赞不投币不收藏",
  { topUp: false, actions: { coin: false, like: true, fav: false } },
  {},
  { status: "done", processed: 6, succeeded: 6, skipped: 0, coins: 0, likes: 6, favorites: 0, favFolderId: 0 },
);

fails += await run(
  "连续失败熔断",
  { topUp: false },
  {
    zeroOwned: true,
    allCoins: { code: 999, message: "服务器错误" },
    like: { code: 999, message: "服务器错误" },
    fav: { code: 999, message: "服务器错误" },
  },
  { status: "error", processed: 5, failed: 5, succeeded: 0, likes: 0, favorites: 0, messageIncludes: "连续 5 次" },
);

fails += await run(
  "给自己三连应报错",
  { topUp: false, target: "https://space.bilibili.com/1" },
  {},
  { status: "error", messageIncludes: "自己" },
);

/* ---------------- 投币顺带点赞 ---------------- */

fails += await run(
  "投币顺带点赞（select_like）",
  { topUp: false },
  { likedCoins: true },
  { status: "done", succeeded: 6, coins: 8, likes: 6, favorites: 6 },
);

const likeCalls = calls.filter((p) => p === "/x/web-interface/archive/like").length;
if (likeCalls !== 2) {
  fails += 1;
  console.log(`  MISMATCH 点赞接口调用次数: got ${likeCalls} want 2（其余 4 个由投币接口顺带完成）`);
} else {
  console.log("PASS select_like 省掉 4 次点赞请求（只剩投币跳过的 2 个视频单独点赞）");
}

/* ---------------- 断点续跑 ---------------- */

resetStore();
calls.length = 0;
globalThis.fetch = makeFetch({});
let engine = new CoinEngine(() => {});
await engine.start({ target: "https://space.bilibili.com/2", multiply: 2, maxVideos: 0 });
const firstRun = engine.getState();
fails += check("第一遍跑完", firstRun, { status: "done", succeeded: 6, skipped: 0, coins: 8, likes: 6, favorites: 6 });

const progress = store["oc_progress_2"];
if (!progress || Object.keys(progress.videos || {}).length !== 6) {
  fails += 1;
  console.log("  MISMATCH 进度没有写进 storage");
}

calls.length = 0;
globalThis.fetch = makeFetch({});
engine = new CoinEngine(() => {});
await engine.start({ target: "https://space.bilibili.com/2", multiply: 2, maxVideos: 0 });
const secondRun = engine.getState();
fails += check("第二遍全部命中缓存", secondRun, {
  status: "done",
  processed: 6,
  skipped: 6,
  succeeded: 0,
  coins: 0,
  likes: 0,
  favorites: 0,
  messageIncludes: "都已完成",
});

// 只允许列表类请求，任何投币/点赞/收藏/查已投的请求都说明缓存没生效
const allowed = new Set([
  "/x/web-interface/nav",
  "/x/web-interface/card",
  "/x/space/wbi/arc/search",
  "/x/v3/fav/folder/created/list-all",
  "/x/v3/fav/folder/add",
]);
const unexpected = calls.filter((p) => !allowed.has(p));
if (unexpected.length) {
  fails += 1;
  console.log(`  FAIL 第二遍还有 ${unexpected.length} 个多余请求: ${[...new Set(unexpected)].join(", ")}`);
} else {
  console.log(`PASS 第二遍零业务请求（共 ${calls.length} 个请求，全是列表类）`);
}

// 改了倍数后，已投 1 币的视频应该被补投
resetStore();
globalThis.fetch = makeFetch({});
engine = new CoinEngine(() => {});
await engine.start({ target: "https://space.bilibili.com/2", multiply: 1, maxVideos: 0 });
calls.length = 0;
globalThis.fetch = makeFetch({});
engine = new CoinEngine(() => {});
await engine.start({ target: "https://space.bilibili.com/2", multiply: 2, maxVideos: 0, topUp: true });
const upgradeRun = engine.getState();
fails += check("改成 2 币 + 补齐后会补投", upgradeRun, {
  status: "done",
  succeeded: 5,
  skipped: 1,
  coins: 5,
  likes: 0,
  favorites: 0,
});

// 收藏夹列表接口挂掉 / 返回空，不应该导致「重新收藏一遍」
resetStore();
globalThis.fetch = makeFetch({});
engine = new CoinEngine(() => {});
await engine.start({
  target: "https://space.bilibili.com/2",
  multiply: 2,
  maxVideos: 0,
  speed: "fast",
  favFolder: "学习",
});

calls.length = 0;
globalThis.fetch = makeFetch({ folderListError: true, createdFolderId: 777 });
engine = new CoinEngine(() => {});
await engine.start({
  target: "https://space.bilibili.com/2",
  multiply: 2,
  maxVideos: 0,
  speed: "fast",
  favFolder: "学习",
});
fails += check("收藏夹列表挂了也不重新收藏", engine.getState(), {
  status: "done",
  processed: 6,
  skipped: 6,
  succeeded: 0,
  favorites: 0,
  favFolderId: 999,
});
const folderAdds = calls.filter((p) => p === "/x/v3/fav/folder/add").length;
if (folderAdds !== 0) {
  fails += 1;
  console.log(`  MISMATCH 不该再建收藏夹，却建了 ${folderAdds} 个`);
} else {
  console.log("PASS 没有重复创建同名收藏夹");
}

// 换了收藏夹名字，才应该重新收藏
calls.length = 0;
globalThis.fetch = makeFetch({});
engine = new CoinEngine(() => {});
await engine.start({
  target: "https://space.bilibili.com/2",
  multiply: 2,
  maxVideos: 0,
  speed: "fast",
  favFolder: "新夹子",
});
fails += check("换收藏夹名字会重新收藏", engine.getState(), {
  status: "done",
  processed: 6,
  skipped: 0,
  succeeded: 6,
  favorites: 6,
  likes: 0,
  coins: 0,
});

console.log(fails ? `\n${fails} 项失败` : "\n全部通过");
process.exit(fails ? 1 : 0);
