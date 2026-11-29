/**
 * 任务引擎：拉取 UP 主全部视频 → 逐个做「三连」（投币 / 点赞 / 收藏）。
 *
 * 进度会记在本地（chrome.storage.local），每个视频做完什么都会存下来：
 * 下次再跑同一个 UP 时，做过的视频直接跳过、一个请求都不发，从没做完的地方接着来。
 *
 * - 只做没做过的：投币查已投数，点赞/收藏靠接口返回码判断
 * - 收藏统一进同一个收藏夹（可指定名字，默认自动创建「三连 · UP名」）
 * - 投币撞到每日上限时，后续视频只做点赞和收藏，不会整个任务停在半路
 */

import { BiliApi, BiliApiError } from './bili-api.js';

const LOG_LIMIT = 200;
const PAGE_SIZE = 30;
const PAGE_DELAY = 900;
const EMIT_THROTTLE = 100;
const PROGRESS_PREFIX = 'oc_progress_';
const COIN_PREFETCH = 4;

/**
 * 节奏档位：动作之间 / 视频之间的随机等待（毫秒）。
 * 写操作永远串行 —— B 站对投币有服务端强制间隔（34004），并发只会被拒后重试，更慢也更危险。
 */
const SPEED_PROFILES = {
  safe: { gap: [500, 1100], item: [2600, 4200], label: '稳妥' },
  normal: { gap: [320, 760], item: [1600, 3200], label: '标准' },
  fast: { gap: [120, 320], item: [450, 1000], label: '快速' },
};

export function normalizeSpeed(input) {
  return SPEED_PROFILES[input] ? input : 'normal';
}

export function speedLabel(input) {
  return (SPEED_PROFILES[normalizeSpeed(input)] || SPEED_PROFILES.normal).label;
}

export function progressKey(mid) {
  return `${PROGRESS_PREFIX}${String(mid)}`;
}

export function normalizeActions(input) {
  const source = input && typeof input === 'object' ? input : {};
  const actions = {
    coin: source.coin !== false,
    like: source.like !== false,
    fav: source.fav !== false,
  };
  // 三个都关掉就没意义了，兜底只投币
  if (!actions.coin && !actions.like && !actions.fav) actions.coin = true;
  return actions;
}

export function defaultFolderTitle(upName) {
  const name = String(upName || 'UP主')
    .replace(/[\\/:*?"<>|]/g, '')
    .slice(0, 20);
  return `三连 · ${name}`;
}

export function createInitialState() {
  return {
    status: 'idle', // idle | preparing | running | stopping | done | stopped | error
    target: '',
    mid: null,
    upName: '',
    totalVideos: 0,
    plannedVideos: 0,
    processed: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    cacheSkipped: 0,
    coins: 0,
    likes: 0,
    favorites: 0,
    actions: { coin: true, like: true, fav: true },
    speed: 'normal',
    favFolderName: '',
    favFolderId: 0,
    currentTitle: '',
    currentIndex: 0,
    cached: 0,
    message: '等待开始',
    startedAt: 0,
    finishedAt: 0,
    logs: [],
  };
}

function randomBetween(min, max) {
  return Math.floor(min + Math.random() * (max - min));
}

function nowLabel() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export class CoinEngine {
  constructor(onState) {
    this.onState = onState || (() => {});
    this.state = createInitialState();
    this.api = new BiliApi({ log: (text) => this.log('info', text) });
    this.running = false;
    this.aborted = false;
    this.logSeq = 0;
    this.favFolder = null;
    this.favDisabled = false;
    this.coinLimitHit = false;
    this.progress = { videos: {} };
    this.progressKey = '';
    this.lastEmitAt = 0;
    this.speed = SPEED_PROFILES.normal;
    this.coinPending = new Map();
  }

  getState() {
    return this.state;
  }

  emit(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEmitAt < EMIT_THROTTLE) return;
    this.lastEmitAt = now;
    try {
      this.onState(this.state);
    } catch {
      /* 忽略回调异常 */
    }
  }

  log(level, text) {
    this.logSeq += 1;
    this.state.logs.push({ id: this.logSeq, t: nowLabel(), level, text });
    if (this.state.logs.length > LOG_LIMIT) {
      this.state.logs.splice(0, this.state.logs.length - LOG_LIMIT);
    }
  }

  /** 可中断的 sleep：停止后最多 100ms 就返回 */
  sleep(ms) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tick = () => {
        if (this.aborted || Date.now() - start >= ms) {
          resolve();
          return;
        }
        setTimeout(tick, Math.min(100, ms - (Date.now() - start)));
      };
      setTimeout(tick, Math.min(100, ms));
    });
  }

  gap() {
    return this.sleep(randomBetween(this.speed.gap[0], this.speed.gap[1]));
  }

  /** 已投币数：命中缓存/预取结果就直接用，否则发一次请求（并发预取会提前填好） */
  async getCoinInfo(bvid) {
    if (this.coinPending.has(bvid)) {
      const value = await this.coinPending.get(bvid);
      return typeof value === 'number' ? value : null;
    }
    const task = this.api
      .getArchiveCoins(bvid)
      .then((n) => (typeof n === 'number' ? n : null))
      .catch(() => null);
    this.coinPending.set(bvid, task);
    return task;
  }

  /** 并发预取后面几个视频的投币状态（只读请求，安全） */
  prefetchCoins(videos, from, count = COIN_PREFETCH) {
    if (!this.state.actions.coin || this.coinLimitHit) return;
    const end = Math.min(videos.length, from + count);
    for (let i = from; i < end; i += 1) {
      const bvid = videos[i].bvid;
      const rec = this.progress.videos[bvid];
      if (rec && typeof rec.c === 'number') continue;
      if (this.coinPending.has(bvid)) continue;
      this.getCoinInfo(bvid);
    }
  }

  stop() {
    if (!this.running) return;
    this.aborted = true;
    this.state.status = 'stopping';
    this.state.message = '正在停止…';
    this.log('warn', '收到停止指令，正在结束当前操作');
    this.emit(true);
  }

  /* ---------------- 本地进度 ---------------- */

  async loadProgress() {
    try {
      const key = this.progressKey;
      const data = await chrome.storage.local.get(key);
      const rec = data && data[key];
      this.progress = rec && rec.videos && typeof rec.videos === 'object' ? rec : { videos: {} };
    } catch {
      this.progress = { videos: {} };
    }

    // 注意：收藏记录是否作废，要等收藏夹解析完再判断（见 applyFolderToProgress）。
    // 这里绝不能因为「id 不一样」就清空 —— 列表接口偶发失败会新建同名收藏夹，那样每次都会重新收藏一遍。
    this.state.cached = Object.keys(this.progress.videos).length;
  }

  /**
   * 把本次使用的收藏夹写进进度记录。
   * 只有收藏夹「名字」变了（用户主动换夹子）才作废收藏记录，id 变了不算。
   */
  applyFolderToProgress() {
    const folder = this.favFolder;
    if (!folder) return;

    const prevName = this.progress.folderName;
    if (prevName && prevName !== folder.title) {
      for (const r of Object.values(this.progress.videos)) r.f = 0;
      this.log('info', `收藏夹从「${prevName}」换成「${folder.title}」，收藏记录作废，会重新收藏`);
    }

    this.progress.folderId = folder.id;
    this.progress.folderName = folder.title;
  }

  async saveProgress() {
    if (!this.progressKey) return;
    this.progress.updatedAt = Date.now();
    this.progress.mid = this.state.mid;
    this.progress.upName = this.state.upName;
    try {
      await chrome.storage.local.set({ [this.progressKey]: this.progress });
    } catch {
      /* 存不进去也不影响当前任务 */
    }
  }

  /* ---------------- 主流程 ---------------- */

  async start(config) {
    if (this.running) {
      return { ok: false, error: '已有任务在运行中' };
    }

    const target = String(config.target || '').trim();
    const multiply = config.multiply === 2 ? 2 : 1;
    const maxVideos = Math.max(0, Number(config.maxVideos) || 0);
    const topUp = Boolean(config.topUp);
    const actions = normalizeActions(config.actions);
    const speed = normalizeSpeed(config.speed);

    this.running = true;
    this.aborted = false;
    this.favFolder = null;
    this.favDisabled = false;
    this.coinLimitHit = false;
    this.progress = { videos: {} };
    this.coinPending = new Map();
    this.speed = SPEED_PROFILES[speed];
    this.state = createInitialState();
    this.state.status = 'preparing';
    this.state.target = target;
    this.state.actions = { ...actions };
    this.state.speed = speed;
    this.state.message = '正在识别 UP 主…';
    this.state.startedAt = Date.now();
    this.log('info', `任务开始（${describeActions(actions)} · ${SPEED_PROFILES[speed].label}节奏）`);
    this.emit(true);

    try {
      // 1. 校验登录
      const me = await this.api.getLoginUser();
      this.log('info', `登录账号：${me.uname}${me.level ? `（LV${me.level}）` : ''}`);

      // 2. 解析目标 UP
      const mid = await this.api.resolveMid(target);
      if (me.mid && Number(me.mid) === Number(mid)) {
        throw new BiliApiError(-4, '这个 UID 就是你自己，B 站不允许给自己投币/点赞');
      }
      this.state.mid = mid;
      this.progressKey = progressKey(mid);
      const card = await this.api.getUserCard(mid);
      this.state.upName = (card && card.name) || `UID ${mid}`;
      this.state.message = `准备给「${this.state.upName}」的视频做三连`;
      this.log('info', `目标 UP：${this.state.upName}（UID ${mid}）`);
      this.emit(true);

      // 3. 读取本地进度（要先读，收藏夹要靠它记住上次用的是哪个）
      await this.loadProgress();
      if (this.state.cached > 0) {
        this.log('info', `本地已有 ${this.state.cached} 个视频的处理记录，做过的会直接跳过`);
      }

      // 4. 收藏夹（失败不致命，降级为只投币+点赞）
      if (actions.fav) {
        try {
          await this.ensureFavFolder(config.favFolder);
          this.applyFolderToProgress();
          await this.saveProgress();
        } catch (err) {
          this.state.actions.fav = false;
          this.favDisabled = true;
          this.log('warn', `收藏夹准备失败，本次跳过收藏：${err.message}`);
        }
      }

      // 5. 拉取视频列表
      const { videos, total } = await this.collectVideos(mid, maxVideos);
      this.state.totalVideos = total;
      this.state.plannedVideos = videos.length;

      if (!videos.length) {
        this.state.status = 'done';
        this.state.message = total === 0 ? '这个 UP 主还没有投稿视频' : '没有可处理的视频';
        this.state.finishedAt = Date.now();
        this.log('warn', this.state.message);
        this.emit(true);
        return { ok: true };
      }

      this.log('info', `共找到 ${total} 个投稿，本次处理 ${videos.length} 个`);
      this.state.status = 'running';
      this.state.message = '开始三连';
      this.emit(true);

      // 6. 逐个处理
      const cacheSkipped = await this.processLoop(videos, { multiply, topUp });

      // 7. 收尾
      if (this.state.status === 'running' || this.state.status === 'stopping') {
        if (this.aborted) {
          this.state.status = 'stopped';
          this.state.message = `已停止 · 投币 ${this.state.coins} · 点赞 ${this.state.likes} · 收藏 ${this.state.favorites}`;
        } else if (this.state.succeeded === 0 && this.state.skipped > 0) {
          this.state.status = 'done';
          this.state.message = `全部 ${this.state.skipped} 个视频之前都已完成，本次没有需要补做的动作`;
        } else {
          this.state.status = 'done';
          this.state.message = this.buildSummary();
        }
      }
      this.state.finishedAt = Date.now();
      if (cacheSkipped > 0) {
        this.log('info', `跳过 ${cacheSkipped} 个之前已经处理完的视频（没有重复请求）`);
      }
      this.log(
        this.aborted ? 'warn' : 'success',
        `任务结束 · 成功 ${this.state.succeeded} · 跳过 ${this.state.skipped} · 失败 ${this.state.failed} · 投币 ${this.state.coins} · 点赞 ${this.state.likes} · 收藏 ${this.state.favorites}`,
      );
      this.emit(true);
      return { ok: true };
    } catch (err) {
      this.state.status = 'error';
      this.state.message = err && err.message ? err.message : String(err);
      this.state.finishedAt = Date.now();
      this.log('error', this.state.message);
      this.emit(true);
      return { ok: false, error: this.state.message };
    } finally {
      this.running = false;
      this.aborted = false;
    }
  }

  buildSummary() {
    const parts = [];
    if (this.state.actions.coin) parts.push(`投币 ${this.state.coins}`);
    if (this.state.actions.like) parts.push(`点赞 ${this.state.likes}`);
    if (this.state.actions.fav) parts.push(`收藏 ${this.state.favorites}`);
    const head = this.coinLimitHit ? '全部处理完成（投币已达每日上限）' : '全部完成';
    return `${head}：${parts.join(' · ') || '无动作'}`;
  }

  /** 准备收藏夹：同名就复用，否则新建（私密） */
  async ensureFavFolder(preferredTitle) {
    const me = await this.api.getLoginUser();
    const wanted = (String(preferredTitle || '').trim() || defaultFolderTitle(this.state.upName)).slice(0, 40);

    let folders = null;
    try {
      folders = await this.api.listFavFolders(me.mid);
    } catch (err) {
      folders = null;
      this.log('warn', `读取收藏夹列表失败（${err.message}），改用本地记录的收藏夹`);
    }

    const existed = folders ? folders.find((f) => f.title === wanted) || null : null;

    if (existed) {
      this.favFolder = existed;
      this.state.favFolderName = existed.title;
      this.state.favFolderId = existed.id;
      this.log('info', `复用已有收藏夹「${existed.title}」（已有 ${existed.media_count} 个内容）`);
      return;
    }

    // 列表里没有同名收藏夹时，优先沿用上次记录的那个：
    // 列表接口偶发失败/返回空都会导致「每跑一次新建一个同名夹子」，然后收藏记录作废、重复收藏。
    if (this.progress.folderName === wanted && this.progress.folderId) {
      this.favFolder = { id: this.progress.folderId, title: wanted, media_count: 0 };
      this.state.favFolderName = wanted;
      this.state.favFolderId = this.progress.folderId;
      this.log('info', `沿用上次的收藏夹「${wanted}」`);
      return;
    }

    const created = await this.api.createFavFolder(wanted, 1);
    this.favFolder = created;
    this.state.favFolderName = created.title;
    this.state.favFolderId = created.id;
    this.log('success', `已创建私密收藏夹「${created.title}」`);
  }

  async collectVideos(mid, maxVideos) {
    const collected = [];
    const seen = new Set();
    let total = 0;
    let pn = 1;

    while (true) {
      if (this.aborted) break;

      let page;
      try {
        page = await this.api.getSpaceVideos(mid, pn, PAGE_SIZE);
      } catch (err) {
        if (collected.length > 0) {
          this.log('warn', `第 ${pn} 页获取失败（${err.message}），按已获取的 ${collected.length} 个视频继续`);
          break;
        }
        throw err;
      }

      total = page.total || total;
      this.state.totalVideos = total || collected.length;
      this.state.message = `正在获取视频列表… 已获取 ${collected.length}/${total || '?'}`;
      this.emit();

      if (!page.videos.length) break;

      for (const video of page.videos) {
        if (maxVideos && collected.length >= maxVideos) break;
        if (seen.has(video.bvid)) continue;
        seen.add(video.bvid);
        collected.push(video);
      }

      if (maxVideos && collected.length >= maxVideos) break;
      if (total && collected.length >= total) break;
      if (pn >= 200) break;

      pn += 1;
      await this.sleep(PAGE_DELAY);
    }

    return { videos: collected, total: Math.max(total, collected.length) };
  }

  /**
   * @returns {Promise<number>} 因「之前已完成」而直接跳过的视频数
   */
  async processLoop(videos, { multiply, topUp }) {
    let consecutiveRisk = 0;
    let consecutiveFailures = 0;
    let lastError = '';
    let cacheSkipped = 0;

    for (let i = 0; i < videos.length; i += 1) {
      if (this.aborted) break;

      const video = videos[i];
      this.state.currentIndex = i + 1;
      this.state.currentTitle = video.title;
      this.state.message = `正在处理第 ${i + 1}/${videos.length} 个视频`;
      this.emit();
      this.prefetchCoins(videos, i + 1);

      const out = await this.processVideo(video, { multiply, topUp });
      this.state.processed += 1;

      if (out.fatal) {
        throw new BiliApiError(-101, out.fatal);
      }

      if (out.changed) {
        this.state.cached = Object.keys(this.progress.videos).length;
        await this.saveProgress();
      }

      if (out.coinLimit && !this.coinLimitHit) {
        this.coinLimitHit = true;
        this.log('warn', '今日投币额度已用完，后续视频只做点赞和收藏');
      }
      if (out.favLimit && !this.favDisabled) {
        this.favDisabled = true;
        this.state.actions.fav = false;
        this.log('warn', '收藏夹已达上限，后续视频不再收藏');
      }

      // 缓存命中：不发请求，安静跳过
      if (out.fromCache) {
        this.state.skipped += 1;
        this.state.cacheSkipped += 1;
        cacheSkipped += 1;
        continue;
      }

      const parts = [];
      if (out.coins > 0) parts.push(`+${out.coins}币`);
      if (out.liked) parts.push('赞');
      if (out.faved) parts.push('藏');

      if (out.acted === 0 && out.failures > 0) {
        this.state.failed += 1;
        consecutiveFailures += 1;
        lastError = out.errors[0] || '未知错误';
        this.log('error', `「${video.title}」失败：${out.errors.join('；')}`);
      } else if (out.acted === 0) {
        this.state.skipped += 1;
        consecutiveFailures = 0;
        this.log('skip', `跳过「${video.title}」：${out.notes.join('，') || '都已做过'}`);
      } else {
        this.state.succeeded += 1;
        consecutiveFailures = 0;
        const tail = out.errors.length ? `（部分失败：${out.errors.join('；')}）` : '';
        this.log(out.errors.length ? 'warn' : 'success', `完成「${video.title}」${parts.join(' ')}${tail}`);
      }

      if (out.risk > 0) {
        consecutiveRisk += 1;
      } else {
        consecutiveRisk = 0;
      }

      if (consecutiveRisk >= 3) {
        this.state.status = 'done';
        this.state.message = '连续触发风控，任务已暂停。请过几分钟再试（建议先手动打开一次该 UP 的主页）';
        this.state.finishedAt = Date.now();
        this.log('error', this.state.message);
        this.emit(true);
        return cacheSkipped;
      }

      if (consecutiveFailures >= 5) {
        this.state.status = 'error';
        this.state.message = `连续 ${consecutiveFailures} 次失败，任务已停止：${lastError}`;
        this.state.finishedAt = Date.now();
        this.log('error', this.state.message);
        this.emit(true);
        return cacheSkipped;
      }

      this.emit();
      if (i < videos.length - 1) {
        await this.sleep(randomBetween(this.speed.item[0], this.speed.item[1]));
      }
    }

    return cacheSkipped;
  }

  /** 三个动作是不是都已经做过（可直接跳过） */
  isFullyDone(rec, { multiply, topUp }) {
    const actions = this.state.actions;

    if (actions.coin && !this.coinLimitHit) {
      if (rec.x !== 1) {
        const c = Number(rec.c) || 0;
        const coinOk = c >= multiply || (c > 0 && !topUp);
        if (!coinOk) return false;
      }
    }
    if (actions.like && rec.l !== 1) return false;
    if (actions.fav && !this.favDisabled && this.favFolder && rec.f !== 1) return false;
    return true;
  }

  /**
   * 对单个视频做三连。
   * @returns {{acted:number,failures:number,risk:number,coins:number,liked:boolean,faved:boolean,
   *            notes:string[],errors:string[],coinLimit:boolean,favLimit:boolean,fatal:string,
   *            changed:boolean,fromCache:boolean}}
   */
  async processVideo(video, { multiply, topUp }) {
    const out = {
      acted: 0,
      failures: 0,
      risk: 0,
      coins: 0,
      liked: false,
      faved: false,
      notes: [],
      errors: [],
      coinLimit: false,
      favLimit: false,
      fatal: '',
      changed: false,
      fromCache: false,
    };
    const actions = this.state.actions;

    let rec = this.progress.videos[video.bvid];
    if (!rec) rec = {};

    if (this.isFullyDone(rec, { multiply, topUp })) {
      out.fromCache = true;
      out.notes.push('之前已完成');
      return out;
    }

    const touch = () => {
      this.progress.videos[video.bvid] = rec;
      out.changed = true;
    };

    // ---------- 投币 ----------
    if (actions.coin) {
      if (this.coinLimitHit) {
        out.notes.push('投币已达上限');
      } else {
        let owned;
        if (typeof rec.c === 'number') {
          owned = rec.c;
        } else {
          const fetched = await this.getCoinInfo(video.bvid);
          owned = typeof fetched === 'number' ? fetched : 0;
          rec.c = owned;
          touch();
        }

        let need = 0;
        if (rec.x === 1) out.notes.push('该稿件无法投币');
        else if (owned >= multiply) out.notes.push(`已投 ${owned} 币`);
        else if (owned > 0 && !topUp) out.notes.push(`已投 ${owned} 币`);
        else need = multiply - owned;

        if (need > 0) {
          // 需要点赞时让投币接口顺带点赞，省一次写请求
          const wantLike = actions.like && rec.l !== 1;
          const r = await this.doCoin(video, need, { selectLike: wantLike });
          if (r.kind === 'added') {
            out.coins = need;
            out.acted += 1;
            this.state.coins += need;
            rec.c = owned + need;
            touch();
            if (r.liked && actions.like && rec.l !== 1) {
              rec.l = 1;
              out.liked = true;
              out.acted += 1;
              this.state.likes += 1;
              touch();
            }
          } else if (r.kind === 'already') {
            out.notes.push('已投过币');
            rec.c = owned + need;
            touch();
          } else if (r.kind === 'limit') {
            out.coinLimit = true;
            out.notes.push('投币上限');
          } else if (r.kind === 'skip') {
            out.notes.push(r.message || '无法投币');
            rec.x = 1;
            touch();
          } else if (r.kind === 'fatal') {
            out.fatal = r.message;
            return out;
          } else if (r.kind === 'risk') {
            out.risk += 1;
            out.failures += 1;
            out.errors.push(r.message);
          } else {
            out.failures += 1;
            out.errors.push(r.message);
          }
        }
      }

      if (out.fatal) return out;
      await this.gap();
      if (this.aborted) return out;
    }

    // ---------- 点赞 ----------
    if (actions.like && rec.l !== 1) {
      const r = await this.doLike(video);
      if (r.kind === 'added') {
        out.liked = true;
        out.acted += 1;
        this.state.likes += 1;
        rec.l = 1;
        touch();
      } else if (r.kind === 'already') {
        out.notes.push('已点赞');
        rec.l = 1;
        touch();
      } else if (r.kind === 'fatal') {
        out.fatal = r.message;
        return out;
      } else if (r.kind === 'risk') {
        out.risk += 1;
        out.failures += 1;
        out.errors.push(r.message);
      } else if (r.kind === 'skip') {
        out.notes.push(r.message || '无法点赞');
      } else {
        out.failures += 1;
        out.errors.push(r.message);
      }

      await this.gap();
      if (this.aborted) return out;
    }

    // ---------- 收藏 ----------
    if (actions.fav && !this.favDisabled && this.favFolder && rec.f !== 1) {
      const r = await this.doFav(video);
      if (r.kind === 'added') {
        out.faved = true;
        out.acted += 1;
        this.state.favorites += 1;
        rec.f = 1;
        touch();
      } else if (r.kind === 'already') {
        out.notes.push('已收藏');
        rec.f = 1;
        touch();
      } else if (r.kind === 'limit') {
        out.favLimit = true;
        out.notes.push('收藏上限');
      } else if (r.kind === 'fatal') {
        out.fatal = r.message;
        return out;
      } else if (r.kind === 'risk') {
        out.risk += 1;
        out.failures += 1;
        out.errors.push(r.message);
      } else if (r.kind === 'skip') {
        out.notes.push(r.message || '无法收藏');
      } else {
        out.failures += 1;
        out.errors.push(r.message);
      }
    }

    return out;
  }

  async doCoin(video, multiply, { selectLike = false } = {}) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (this.aborted) return { kind: 'failed', message: '已停止' };

      let res;
      try {
        res = await this.api.addCoin({ aid: video.aid, bvid: video.bvid, multiply, selectLike });
      } catch (err) {
        if (err && (err.code === -101 || err.code === -111)) {
          return { kind: 'fatal', message: err.message };
        }
        if (attempt < 2) {
          this.log('warn', `「${video.title}」投币请求异常，正在重试：${err.message}`);
          await this.sleep(2000);
          continue;
        }
        return { kind: 'failed', message: err.message };
      }

      const code = res.code;
      const msg = res.message || '';

      if (code === 0) return { kind: 'added', liked: Boolean(res.data && res.data.like) };
      if (code === -101) return { kind: 'fatal', message: '登录状态失效，请刷新 B 站页面重新登录' };
      if (code === -111) return { kind: 'fatal', message: 'csrf 校验失败，请刷新 B 站页面后重试' };
      if (code === -102) return { kind: 'fatal', message: '账号被封停，无法继续' };
      if (code === -104 || /硬币不足/.test(msg)) return { kind: 'limit', message: '硬币不足' };
      if (code === 34005 || /上限/.test(msg)) return { kind: 'limit', message: msg || '超过投币上限' };
      if (code === 34002 || /自己/.test(msg)) return { kind: 'skip', message: '不能给自己投币' };
      if (code === 34003 || /数量/.test(msg)) return { kind: 'skip', message: msg || '投币数量不合法' };
      if (code === 34004 || /间隔/.test(msg)) {
        // 投币太频繁，等一下再试
        if (attempt < 2) {
          this.log('warn', `「${video.title}」投币太频繁，5 秒后重试`);
          await this.sleep(5000);
          continue;
        }
        return { kind: 'failed', message: msg || '投币间隔太短' };
      }
      if (code === 10003 || code === -400 || code === -403 || code === -404) {
        return { kind: 'skip', message: msg || `请求错误 ${code}` };
      }
      if (code === -352 || code === -412 || code === -509 || code === -799) {
        if (attempt < 2) {
          this.log('warn', `「${video.title}」触发风控（${code}），3 秒后重试`);
          await this.sleep(3000);
          continue;
        }
        return { kind: 'risk', message: msg || `风控错误 ${code}` };
      }

      return { kind: 'failed', message: `${msg || '未知错误'}（code ${code}）` };
    }

    return { kind: 'failed', message: '重试后仍然失败' };
  }

  async doLike(video) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (this.aborted) return { kind: 'failed', message: '已停止' };

      let res;
      try {
        res = await this.api.likeArchive({ aid: video.aid, bvid: video.bvid });
      } catch (err) {
        if (err && (err.code === -101 || err.code === -111)) {
          return { kind: 'fatal', message: err.message };
        }
        if (attempt < 2) {
          await this.sleep(1500);
          continue;
        }
        return { kind: 'failed', message: err.message };
      }

      const code = res.code;
      const msg = res.message || '';

      if (code === 0) return { kind: 'added' };
      if (code === 65006 || /重复|已点赞/.test(msg)) return { kind: 'already' };
      if (code === -101) return { kind: 'fatal', message: '登录状态失效，请刷新 B 站页面重新登录' };
      if (code === -111) return { kind: 'fatal', message: 'csrf 校验失败，请刷新 B 站页面后重试' };
      if (code === -102) return { kind: 'fatal', message: '账号被封停，无法继续' };
      if (code === 65004 || /取消点赞失败/.test(msg)) return { kind: 'skip', message: '点赞状态异常' };
      if (code === 10003 || code === -400 || code === -403 || code === -404) {
        return { kind: 'skip', message: msg || `请求错误 ${code}` };
      }
      if (code === -352 || code === -412 || code === -509) {
        if (attempt < 2) {
          await this.sleep(3000);
          continue;
        }
        return { kind: 'risk', message: msg || `风控错误 ${code}` };
      }

      return { kind: 'failed', message: `${msg || '未知错误'}（code ${code}）` };
    }

    return { kind: 'failed', message: '重试后仍然失败' };
  }

  async doFav(video) {
    const folderId = this.favFolder && this.favFolder.id;
    if (!folderId) return { kind: 'skip', message: '没有可用的收藏夹' };

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (this.aborted) return { kind: 'failed', message: '已停止' };

      let res;
      try {
        res = await this.api.addToFavFolder({ aid: video.aid, folderId });
      } catch (err) {
        if (err && (err.code === -101 || err.code === -111)) {
          return { kind: 'fatal', message: err.message };
        }
        if (attempt < 2) {
          await this.sleep(1500);
          continue;
        }
        return { kind: 'failed', message: err.message };
      }

      const code = res.code;
      const msg = res.message || '';

      if (code === 0) return { kind: 'added' };
      if (code === 11201 || /已经收藏|已收藏/.test(msg)) return { kind: 'already' };
      if (code === 11203 || /收藏上限/.test(msg)) return { kind: 'limit', message: msg || '达到收藏上限' };
      if (code === -101) return { kind: 'fatal', message: '登录状态失效，请刷新 B 站页面重新登录' };
      if (code === -111) return { kind: 'fatal', message: 'csrf 校验失败，请刷新 B 站页面后重试' };
      if (code === -102) return { kind: 'fatal', message: '账号被封停，无法继续' };
      if (code === 11010 || code === 10003 || /不存在/.test(msg)) {
        return { kind: 'skip', message: msg || '内容不存在，无法收藏' };
      }
      if (code === -400 || code === -403 || code === -404) {
        return { kind: 'skip', message: msg || `请求错误 ${code}` };
      }
      if (code === -352 || code === -412 || code === -509) {
        if (attempt < 2) {
          await this.sleep(3000);
          continue;
        }
        return { kind: 'risk', message: msg || `风控错误 ${code}` };
      }

      return { kind: 'failed', message: `${msg || '未知错误'}（code ${code}）` };
    }

    return { kind: 'failed', message: '重试后仍然失败' };
  }
}

function describeActions(actions) {
  const names = [];
  if (actions.coin) names.push('投币');
  if (actions.like) names.push('点赞');
  if (actions.fav) names.push('收藏');
  return names.join(' + ') || '无动作';
}

export default CoinEngine;
