/**
 * 57短剧 内容源（HGhub HPP 1.0 插件）
 *
 * 站点 https://57duanju.net 是服务端渲染的静态 HTML，没有公开 JSON API，
 * 因此本插件的全部数据都按页面结构解析：
 * - 列表卡片：`<a href="/dramas/{id}/">` 与 `<a href="/events/{id}/">`
 *   （网格竖版卡与 16:7 宽卡两种，统一按 <a> 内 h2/img/简介解析）
 * - 作品详情 `/dramas/{id}/`：h1 标题 + 简介 + 每集按钮上 `data-play-event` / `data-play-title` / `data-play` 数组
 * - 单集 `/events/{id}/`：若存在「所属短剧」`/dramas/{id}/` 链接则加载完整剧集，否则展开全部 `<video data-hls-src data-fallback-src>`
 * - 搜索 `/search/?q=`；首页 `/aichengduanju/`；榜单 `/ongoing/` `/hot-dramas/` `/popular/` `/top/`
 *
 * 媒体（封面 / m3u8 / mp4 / 分片）需要 Referer: https://57duanju.net/，用 meta.defaultHeaders 声明。
 */

export const meta = {
  id: 'hghub.57duanju',
  name: '57短剧',
  version: '1.0.2',
  protocol: 1,
  kind: 'source',
  mature: true,
  linkDomains: ['57duanju.net', 'www.57duanju.net'],
  defaultHeaders: {
    Referer: 'https://57duanju.net/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  description: '57短剧：AI 成人短剧 / 吃瓜频道，连载、榜单、搜索与 HLS/MP4 播放。',
};

const MAIN = 'https://57duanju.net';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const LIST_CACHE_SEC = 120;

export default hg => {
  /* ───────── 文本工具 ───────── */

  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  const decode = s => String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, k) => (ENT[k.toLowerCase()] !== undefined ? ENT[k.toLowerCase()] : m));

  const text = s => decode(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  const str = v => (typeof v === 'string' && v.trim() ? v.trim() : null);

  const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);

  const cursorPage = params => {
    if (!params || !params.cursor) return 1;
    try {
      const parsed = JSON.parse(params.cursor);
      const page = Number(parsed && parsed.page);
      return Number.isInteger(page) && page > 0 ? page : 1;
    } catch {
      return 1;
    }
  };

  /* ───────── 网络 ───────── */

  const base = () => {
    const current = hg.endpoint && hg.endpoint.current && hg.endpoint.current.url;
    return (str(current) || MAIN).replace(/\/+$/, '');
  };

  const absUrl = v => {
    const s = str(v);
    if (!s) return null;
    if (/^https:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return base() + s;
    return null;
  };

  const isControlError = error => error && (error.code === 'CANCELLED' || error.code === 'TIMEOUT');

  const httpError = status => {
    if (status === 401) return new hg.PluginError('AUTH_REQUIRED', '需要登录');
    if (status === 404) return new hg.PluginError('NOT_FOUND', '页面不存在');
    if (status === 429) return new hg.PluginError('RATE_LIMITED', '请求过于频繁');
    return new hg.PluginError('UPSTREAM_ERROR', `上游返回 HTTP ${status}`);
  };

  async function getPage(path, ctx, options = {}) {
    const request = {
      url: base() + path,
      responseType: 'text',
      maxBytes: PAGE_MAX_BYTES,
      timeoutMs: 15000,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      retry: 1,
    };
    if (options.query) request.query = options.query;
    if (options.cache) request.cache = { ttlSec: options.cache, staleIfErrorSec: 600 };
    if (ctx && ctx.signal) request.signal = ctx.signal;
    const response = await hg.http.fetch(request);
    if (!response.ok) throw httpError(response.status);
    return String(response.data || '');
  }

  /* ───────── 卡片解析 ───────── */

  const CARD_RE = /<a href="\/(dramas|events)\/(\d+)\/"[^>]*>([\s\S]*?)<\/a>/g;
  const IMG_RE = /<img[^>]+src="([^"]+)"/i;
  const H2_RE = /<h2[^>]*>([\s\S]*?)<\/h2>/i;
  const SUB_RE = /<p class="mt-0\.5[^"]*"[^>]*>([\s\S]*?)<\/p>/i;
  const DESC_RE = /<span class="absolute inset-x-0 bottom-0[^"]*"[^>]*>([\s\S]*?)<\/span>/i;
  const EP_EXPLICIT_RE = /(?:第\s*)?(\d{1,4})(?:\s*[-–—~～]\s*(\d{1,4}))?\s*集/;
  const EP_EN_RE = /\bEP\s*(\d{1,4})(?:\s*[-–—~～]\s*(\d{1,4}))?\b/i;
  const EP_RANGE_LOOSE_RE = /(?:^|\s)(\d{1,4})\s*[-–—~～]\s*(\d{1,4})(?=\s|$|合集|[\u4e00-\u9fa5])/;

  function parseRangeNums(m) {
    if (!m) return null;
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : start;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > 999) return null;
    return { start, end };
  }

  function extractRange(raw) {
    const s = String(raw || '');
    return parseRangeNums(EP_EXPLICIT_RE.exec(s))
      || parseRangeNums(EP_EN_RE.exec(s))
      || parseRangeNums(EP_RANGE_LOOSE_RE.exec(s));
  }

  const epLabel = range => (range ? (range.end > range.start ? `第${range.start}-${range.end}集` : `第${range.start}集`) : '');

  /** 拆标题：去掉 "AI成人短剧" 前缀或中缀，留下作品名与描述尾巴；集号单独取。 */
  function splitTitle(raw) {
    let t = String(raw || '').replace(/\s+/g, ' ').trim();
    let tail = '';
    const mid = t.search(/AI成人短剧/);
    if (mid > 0) {
      tail = t.slice(mid).replace(/^AI成人短剧\s*/, '').trim();
      t = t.slice(0, mid).trim();
    } else if (mid === 0) {
      t = t.replace(/^AI成人短剧\s*/, '').trim();
    }
    const explicit = EP_EXPLICIT_RE.exec(t);
    const en = explicit ? null : EP_EN_RE.exec(t);
    const loose = (explicit || en) ? null : /\s(\d{1,4}(?:\s*[-–—~～]\s*\d{1,4})?)(?=\s*合集|\s+[\u4e00-\u9fa5])/.exec(t);
    const cut = (explicit && explicit.index > 0) ? explicit
      : (en && en.index > 0) ? en
      : (loose && loose.index > 0) ? loose
      : null;
    if (cut) {
      tail = [t.slice(cut.index).trim(), tail].filter(Boolean).join(' ');
      t = t.slice(0, cut.index).trim();
    }
    return { work: t, tail };
  }

  function makeItem(kind, num, inner) {
    const h2 = H2_RE.exec(inner);
    if (!h2) return null;
    const full = text(h2[1]);
    if (!full) return null;

    const img = IMG_RE.exec(inner);
    const sub = (SUB_RE.exec(inner) || [])[1];
    const desc = (DESC_RE.exec(inner) || [])[1];

    const { work, tail } = splitTitle(full);
    const range = extractRange(sub ? text(sub) : '') || extractRange(full);
    const badge = epLabel(range);

    const item = {
      id: (kind === 'dramas' ? 'd' : 'e') + num,
      title: clip(work || full, 200),
      type: 'short',
    };
    if (img) item.cover = { url: decode(img[1]) };
    const description = desc ? text(desc) : tail;
    if (description) item.description = clip(description, 1000);
    if (badge && badge.length <= 8) item.badge = badge;
    if (kind === 'dramas' && range) item.episodeCount = range.end;
    return item;
  }

  function parseCards(html) {
    const out = [];
    const seen = new Set();
    CARD_RE.lastIndex = 0;
    let m;
    while ((m = CARD_RE.exec(html))) {
      const item = makeItem(m[1], m[2], m[3]);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      if (out.length >= 100) break;
    }
    return out;
  }

  /* ───────── 分集与详情 ───────── */

  const h1Of = html => {
    const m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
    return m ? text(m[1]) : '';
  };

  const mainSlice = html => {
    const at = html.indexOf('<main');
    return at >= 0 ? html.slice(at) : html;
  };

  const firstImg = html => {
    const m = IMG_RE.exec(mainSlice(html));
    return m ? decode(m[1]) : null;
  };

  const descOf = html => {
    const m = /<p class="text-sm text-zinc-400 leading-relaxed[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(html);
    return m ? text(m[1]) : '';
  };

  const attr = (html, name) => {
    const m = new RegExp(`${name}="([^"]*)"`).exec(html);
    return m ? decode(m[1]) : null;
  };

  function normalizeStreamItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const hls = absUrl(raw.hls);
    const mp4 = absUrl(raw.mp4);
    if (!hls && !mp4) return null;
    return { hls, mp4 };
  }

  function parseDataPlay(tag) {
    const raw = /data-play="([^"]*)"/.exec(tag);
    if (!raw) return [];
    try {
      const list = JSON.parse(decode(raw[1]));
      if (!Array.isArray(list)) return [];
      return list.map(normalizeStreamItem).filter(Boolean);
    } catch {
      return [];
    }
  }

  function videosFromEventPage(html) {
    const out = [];
    const re = /<video\b[^>]*>/gi;
    const main = mainSlice(html);
    let m;
    while ((m = re.exec(main))) {
      const tag = m[0];
      const hls = absUrl(attr(tag, 'data-hls-src'));
      const mp4 = absUrl(attr(tag, 'data-fallback-src'));
      if (hls || mp4) out.push({ hls, mp4 });
    }
    return out;
  }

  function belongDramaOf(html) {
    const main = mainSlice(html);
    const re = /<a\b[^>]*href="\/dramas\/(\d+)\/"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(main))) {
      if (m[2].includes('所属短剧')) return m[1];
    }
    return null;
  }

  function expandEventEpisodes(eventId, rawTitle, videoCount, startIndex, locked) {
    const range = extractRange(rawTitle);
    const work = splitTitle(rawTitle).work;
    const out = [];

    if (locked || videoCount <= 0) {
      const episode = { id: String(eventId), index: startIndex, locked: true, lockReason: '上游暂无视频' };
      if (range) {
        if (range.start === range.end) episode.episodeNumber = range.start;
        episode.label = epLabel(range);
      }
      if (work) episode.title = clip(work, 200);
      out.push(episode);
      return out;
    }

    if (videoCount === 1) {
      const episode = { id: String(eventId), index: startIndex };
      if (range) {
        if (range.start === range.end) episode.episodeNumber = range.start;
        episode.label = epLabel(range);
      } else {
        episode.label = `第${startIndex}集`;
      }
      const epTitle = work ? (episode.label ? `${work} · ${episode.label}` : work) : (rawTitle || episode.label);
      if (epTitle) episode.title = clip(epTitle, 200);
      out.push(episode);
      return out;
    }

    const exactRange = range && (range.end - range.start + 1 === videoCount);
    for (let i = 0; i < videoCount; i++) {
      const idx = startIndex + i;
      const episode = { id: `${eventId}:${i + 1}`, index: idx };
      if (exactRange) {
        const num = range.start + i;
        episode.episodeNumber = num;
        episode.label = `第${num}集`;
      } else if (range) {
        episode.label = `${epLabel(range)} (${i + 1}/${videoCount})`;
      } else {
        episode.label = `第${idx}集`;
      }
      const epTitle = work ? `${work} · ${episode.label}` : episode.label;
      if (epTitle) episode.title = clip(epTitle, 200);
      out.push(episode);
    }
    return out;
  }

  /**
   * 分集：以正文里的 event 链接顺序为准，展开每个按钮 data-play 数组中的全部视频；
   * 没有按钮或视频数组为空的集标 locked。
   * 属性顺序不敏感：先抓 <button> 整标签，再在标签里找 data-play-title / data-play。
   */
  function episodesOf(html) {
    const buttons = new Map();
    const btnRe = /<button[^>]*data-play-event="(\d+)"[^>]*>/g;
    let m;
    while ((m = btnRe.exec(html))) {
      const tag = m[0];
      const t = /data-play-title="([^"]*)"/.exec(tag);
      if (!buttons.has(m[1])) {
        buttons.set(m[1], {
          title: t ? text(decode(t[1])) : '',
          videos: parseDataPlay(tag),
        });
      }
    }

    /* JSON-LD 的 ItemList（TVSeries.containsSeason / mainEntity / 顶层）带每一集的完整标题，
       用来补没有播放按钮的集，判集号比正文按钮更全。 */
    const ldNames = new Map();
    for (const block of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      try {
        const json = JSON.parse(block[1]);
        const lists = [];
        const push = value => {
          if (!value) return;
          if (Array.isArray(value)) {
            for (const item of value) if (item && Array.isArray(item.itemListElement)) lists.push(item.itemListElement);
          } else if (Array.isArray(value.itemListElement)) lists.push(value.itemListElement);
        };
        push(json.containsSeason);
        push(json.mainEntity);
        push(json);
        for (const list of lists) {
          for (const entry of list) {
            const hit = /\/events\/(\d+)\//.exec(String((entry && entry.url) || ''));
            if (hit && entry.name && !ldNames.has(hit[1])) ldNames.set(hit[1], text(entry.name));
          }
        }
      } catch {
        /* JSON-LD 只是补充信息，解析失败不影响正文解析。 */
      }
    }

    const order = [];
    const seen = new Set();
    const linkRe = /href="\/events\/(\d+)\/"/g;
    const main = mainSlice(html);
    while ((m = linkRe.exec(main))) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      order.push(m[1]);
    }
    for (const id of buttons.keys()) {
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(id);
    }

    const out = [];
    for (const eventId of order) {
      const btn = buttons.get(eventId);
      const rawTitle = (btn && btn.title) || ldNames.get(eventId) || '';
      const videos = (btn && btn.videos) || [];
      const locked = !btn || videos.length === 0;
      const expanded = expandEventEpisodes(eventId, rawTitle, videos.length, out.length + 1, locked);
      for (const episode of expanded) {
        out.push(episode);
        if (out.length >= 5000) break;
      }
      if (out.length >= 5000) break;
    }
    return out;
  }

  const parseRef = id => {
    const m = /^([de])(\d+)$/.exec(String(id || ''));
    if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '无效的作品 ID');
    return { kind: m[1] === 'd' ? 'dramas' : 'events', num: m[2] };
  };

  async function dramaDetail(id, num, ctx) {
    const html = await getPage(`/dramas/${num}/`, ctx);
    const title = h1Of(html);
    if (!title) throw new hg.PluginError('UPSTREAM_CHANGED', '作品页结构已变化');
    const episodes = episodesOf(html);
    if (!episodes.length) throw new hg.PluginError('CONTENT_LOCKED', '该作品暂无可播放分集');
    const detail = {
      id,
      title: clip(title, 200),
      type: 'short',
      playlists: [{ id: 'main', kind: 'main', label: '正片', episodes }],
      episodeCount: episodes.length,
    };
    const cover = firstImg(html);
    if (cover) detail.cover = { url: cover };
    const description = descOf(html);
    if (description) detail.description = clip(description, 2000);
    return detail;
  }

  function eventDetail(id, num, html) {
    const raw = h1Of(html);
    const parsed = splitTitle(raw);
    const videos = videosFromEventPage(html);
    const episodes = expandEventEpisodes(num, raw, videos.length, 1, videos.length === 0);
    const detail = {
      id,
      title: clip(parsed.work || raw || `第${num}集`, 200),
      type: 'short',
      episodeCount: episodes.length,
      playlists: [{
        id: 'main',
        kind: 'main',
        label: '正片',
        episodes,
      }],
    };
    const cover = firstImg(html);
    if (cover) detail.cover = { url: cover };
    const description = descOf(html) || parsed.tail;
    if (description) detail.description = clip(description, 2000);
    return detail;
  }

  async function getDetail({ id }, ctx) {
    const ref = parseRef(id);
    if (ref.kind === 'dramas') return dramaDetail(id, ref.num, ctx);
    const eventHtml = await getPage(`/events/${ref.num}/`, ctx);
    const dramaNum = belongDramaOf(eventHtml);
    if (dramaNum) {
      try {
        const detail = await dramaDetail(id, dramaNum, ctx);
        const eps = detail.playlists[0].episodes;
        const hasEvent = eps.some(ep => ep.id === ref.num || ep.id.startsWith(`${ref.num}:`));
        if (!hasEvent) {
          const eventVideos = videosFromEventPage(eventHtml);
          if (eventVideos.length > 0 && eps.length < 5000) {
            const extra = expandEventEpisodes(ref.num, h1Of(eventHtml), eventVideos.length, eps.length + 1, false);
            for (const episode of extra) {
              eps.push(episode);
              if (eps.length >= 5000) break;
            }
            detail.episodeCount = eps.length;
          }
        }
        return detail;
      } catch (error) {
        if (isControlError(error)) throw error;
      }
    }
    return eventDetail(id, ref.num, eventHtml);
  }

  /* ───────── 播放地址 ───────── */

  function parseEpisodeRef(raw) {
    const m = /^(\d+)(?::(\d+))?$/.exec(String(raw || ''));
    if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '无效的分集 ID');
    const part = m[2] ? Number(m[2]) : 1;
    if (!Number.isInteger(part) || part < 1) throw new hg.PluginError('INVALID_ARGUMENT', '无效的分集 ID');
    return { eventId: m[1], videoIndex: part - 1 };
  }

  function playFromEventPage(html, videoIndex) {
    return videosFromEventPage(html)[videoIndex] || { hls: null, mp4: null };
  }

  function playFromDramaPage(html, eventId, videoIndex) {
    /* 属性顺序不敏感：先抓整个 button 标签，再在标签里取 data-play。 */
    const tagRe = new RegExp(`<button[^>]*data-play-event="${eventId}"[^>]*>`);
    const tag = tagRe.exec(html);
    if (!tag) return { hls: null, mp4: null };
    const list = parseDataPlay(tag[0]);
    return list[videoIndex] || { hls: null, mp4: null };
  }

  function buildPlayback({ hls, mp4 }) {
    const streams = [];
    if (hls) streams.push({ url: hls, kind: 'media', format: 'hls', codec: 'h264', label: 'HLS' });
    if (mp4) streams.push({ url: mp4, kind: 'media', format: 'progressive', codec: 'h264', label: 'MP4' });
    return streams;
  }

  async function resolvePlayback(params, ctx) {
    const { eventId, videoIndex } = parseEpisodeRef(params.episodeId);
    const mediaId = String(params.mediaId || '');
    const cache = params.reason === 'refresh' ? undefined : 60;

    let play = { hls: null, mp4: null };
    let missing = false;

    // 1) 单集页直接带 <video data-hls-src data-fallback-src>，按索引取对应视频。
    try {
      play = playFromEventPage(await getPage(`/events/${eventId}/`, ctx, { cache }), videoIndex);
    } catch (error) {
      if (isControlError(error)) throw error;
      if (error.code === 'NOT_FOUND') missing = true;
    }

    // 2) 兜底：作品页的 data-play JSON 数组（分集按钮上）。
    if (!play.hls && !play.mp4 && /^d\d+$/.test(mediaId)) {
      try {
        play = playFromDramaPage(await getPage(`/dramas/${mediaId.slice(1)}/`, ctx, { cache }), eventId, videoIndex);
      } catch (error) {
        if (isControlError(error)) throw error;
      }
    }

    const streams = buildPlayback(play);
    if (!streams.length) {
      throw missing
        ? new hg.PluginError('NOT_FOUND', '分集不存在')
        : new hg.PluginError('CONTENT_LOCKED', '该集上游暂无视频');
    }
    return { streams };
  }

  /* ───────── 分区与列表 ───────── */

  const SECTIONS = [
    { id: 'latest', title: '每日更新', path: '/aichengduanju/', paged: true },
    { id: 'ongoing', title: '连载中', path: '/ongoing/' },
    { id: 'hot', title: '热播榜', path: '/hot-dramas/' },
    { id: 'popular', title: '人气榜', path: '/popular/' },
    { id: 'top', title: '高分榜', path: '/top/' },
  ];

  const pagePath = (section, page) => (section.paged && page > 1 ? `${section.path}${page}/` : section.path);

  /** 页面分页组件里的最大页码；取不到返回 0。 */
  const maxPageOf = html => {
    let max = 0;
    const re = /href="\/aichengduanju\/(\d+)\/"/g;
    let m;
    while ((m = re.exec(html))) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > max) max = n;
    }
    return max;
  };

  /** 越界页码上游也回 200 空页，所以 0 条就必须收口，不能继续给 next。 */
  function pageResult(html, section, page) {
    const items = parseCards(html);
    if (!section.paged || !items.length) return { items, next: null };
    const max = maxPageOf(html);
    return { items, next: max && page >= max ? null : JSON.stringify({ page: page + 1 }) };
  }

  async function getSections(params, ctx) {
    const results = await Promise.allSettled(SECTIONS.map(async section => {
      const html = await getPage(section.path, ctx, { cache: LIST_CACHE_SEC });
      const items = parseCards(html).slice(0, 24);
      return { id: section.id, title: section.title, layout: 'row', items, more: !!section.paged };
    }));

    const sections = [];
    let firstError = null;
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.items.length) sections.push(result.value);
      else if (result.status === 'rejected' && !firstError) firstError = result.reason;
    }
    if (!sections.length) throw firstError || new hg.PluginError('UPSTREAM_CHANGED', '首页不可用');
    return { items: sections, next: null };
  }

  async function listSection(params, ctx) {
    const section = SECTIONS.find(s => s.id === params.sectionId);
    if (!section) throw new hg.PluginError('NOT_FOUND', '未知分区');
    const page = cursorPage(params);
    const html = await getPage(pagePath(section, page), ctx, { cache: LIST_CACHE_SEC });
    return pageResult(html, section, page);
  }

  const home = { getSections, listSection };

  /* ───────── 分类 ───────── */

  async function catalogList(params, ctx) {
    const section = SECTIONS.find(s => s.id === params.categoryId);
    if (!section) throw new hg.PluginError('NOT_FOUND', '未知分类');
    const page = cursorPage(params);
    const html = await getPage(pagePath(section, page), ctx, { cache: LIST_CACHE_SEC });
    return pageResult(html, section, page);
  }

  const catalog = {
    getCategories() {
      return SECTIONS.map(section => ({
        id: section.id,
        label: section.title,
        sorts: [{ id: 'default', label: '默认' }],
      }));
    },
    list: catalogList,
  };

  /* ───────── 搜索 ───────── */

  async function search(params, ctx) {
    const query = str(params.query);
    if (!query) return { items: [], next: null };
    const html = await getPage('/search/', ctx, { query: { q: query } });
    return { items: parseCards(html), next: null };
  }

  /* ───────── 链接识别 ───────── */

  function matchUrl({ url }) {
    const m = /^https?:\/\/(?:www\.)?57duanju\.net\/(dramas|events)\/(\d+)/i.exec(String(url || ''));
    if (!m) return null;
    return { mediaId: (m[1].toLowerCase() === 'dramas' ? 'd' : 'e') + m[2] };
  }

  /* ───────── 能力注册 ───────── */

  return {
    endpoints: { list: () => [{ id: 'main', label: '57短剧', url: MAIN }] },
    home,
    catalog,
    search: { search },
    media: { getDetail, resolvePlayback, matchUrl },
  };
};
