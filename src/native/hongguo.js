const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const appSource = require('./app-source');

const UA = "com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)";
const VIDEO_REFERER = "https://novelquickapp.com/";

// ===== 官网网页版数据源（官方 App 接口不可用时的兜底）=====
// 官网 player 页是服务端渲染的：完整分集 vid 列表与可直接下载的 MP4 直链
// 都内嵌在 HTML 里，无需任何签名。走的是官网对普通用户开放的同一层。
const SITE_ORIGIN = "https://hongguoduanju.com";
const WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const WEB_REFERER = SITE_ORIGIN + "/";

// CDN 会下发 ttwid 设备 cookie 并按设备计量限流；收集并回带可显著减少 401/404 瞬断
let siteCookie = "";
// 用户在官网登录后的 cookie（可选）：解锁「登录后观看」的付费/锁集
let userCookie = "";
function setUserCookie(c) {
  userCookie = String(c || '').trim();
}
function cookieHeader() {
  return [siteCookie, userCookie].filter(Boolean).join("; ");
}
function captureSiteCookie(res) {
  const list = res && res.headers && res.headers["set-cookie"];
  if (!list || !list.length) return;
  const jar = {};
  for (const raw of siteCookie.split("; ")) if (raw.includes("=")) jar[raw.slice(0, raw.indexOf("="))] = raw.slice(raw.indexOf("=") + 1);
  for (const c of list) {
    const kv = c.split(";")[0];
    const i = kv.indexOf("=");
    if (i > 0) jar[kv.slice(0, i)] = kv.slice(i + 1);
  }
  siteCookie = Object.entries(jar).map(([k, v]) => k + "=" + v).join("; ");
}
// 供下载器回带的会话 cookie：只给匿名 ttwid（public CDN 带登录 cookie 反而 404）
function getSiteCookie() {
  return siteCookie;
}

const DETAIL_BIZ_PARAM = {
  detail_page_version: 0,
  disable_digg_stat: false,
  image_shrink_datas_str: "W3siaW1hZ2VfdHlwZSI6MywiaW1hZ2Vfd2lkdGgiOjkwMCwic2hyaW5rX3R5cGUiOjN9LHsiaW1hZ2VfdHlwZSI6NCwiaW1hZ2Vfd2lkdGgiOjcyLCJzaHJpbmtfdHlwZSI6NH1d\n",
  need_all_video_definition: false,
  need_mp4_align: false,
  screen_width_px: "900",
  source: 7,
  use_os_player: false,
  use_server_dns: false,
};

// ===== 官网网页版数据源实现 =====

/** MP4 直链：去掉 HTML 转义并剥掉 Range 头，让 CDN 回整段 */
function normalizeVideoUrl(raw) {
  return String(raw || '')
    .replace(/\\u002F/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&')
    .replace(/([?&])Range=[^&]*/gi, '$1')
    .replace(/[?&]$/, '');
}

/** 从响应体里安全地取出某个字符串字段 */
function pickJsonString(text, key) {
  const m = text.match(new RegExp('"' + key + '"\\s*:\\s*"([^"]*)"'));
  return m ? m[1].replace(/\\u002F/g, '/').replace(/\\u0026/g, '&') : '';
}

/** 拉取官网页面 HTML */
async function fetchSiteHtml(url) {
  const headers = {
    'User-Agent': WEB_UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Referer': WEB_REFERER,
  };
  if (siteCookie || userCookie) headers['Cookie'] = cookieHeader();
  const res = await axios.get(url, {
    headers,
    timeout: 30000,
    responseType: 'text',
    maxRedirects: 5,
  });
  captureSiteCookie(res);
  return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
}

/**
 * 官网兜底：从 player 页内嵌 JSON 取完整分集列表
 * vid_list 按下标即集数顺序（下标 i → 第 i+1 集）
 */
async function fetchEpisodeListFromWeb(seriesId) {
  const html = await fetchSiteHtml(`${SITE_ORIGIN}/player/${encodeURIComponent(seriesId)}`);

  const m = html.match(/"vid_list"\s*:\s*\[([^\]]*)\]/);
  if (!m) throw new Error('官网页面未找到分集数据（vid_list）');

  const vids = m[1]
    .split(',')
    .map((s) => s.trim().replace(/^"|"$/g, ''))
    .filter((s) => /^\d+$/.test(s));
  if (!vids.length) throw new Error('官网分集列表为空');

  const seriesTitle = pickJsonString(html, 'series_name') || '未命名短剧';
  const cover = pickJsonString(html, 'series_cover');

  const episodes = vids.map((vid, i) => ({
    vid,
    vid_index: i + 1,
    title: '',
    series_id: String(seriesId),
    series_title: seriesTitle,
    cover,
  }));

  return {
    series_id: String(seriesId),
    series_title: seriesTitle,
    cover: cover || (episodes[0] && episodes[0].cover) || '',
    total: episodes.length,
    episodes,
    source: 'web', // 标记来源，便于排查
  };
}

/**
 * 官网兜底：取单集可直接下载的 MP4 直链
 * 官网 player.js 对任意合法 vid 都构造 /video/public/{vid}/360p.mp4，实测全集匿名可取
 * （登录墙只锁播放器页面 UI，不锁这条 CDN 路径），因此优先直接构造并用 Range 探测验证。
 * 页面内嵌 main_url/contentUrl 作为兜底，但必须属于本 vid，防止兜底页返回别的集。
 */
async function fetchPlayUrlFromWeb(vid, sid) {
  const direct = `${SITE_ORIGIN}/video/public/${encodeURIComponent(vid)}/360p.mp4`;
  // CDN 偶发 401/403/404/429 限流瞬断，退避重试两次再落页面兜底。
  // 注意：public 路径只认匿名(ttwid)；实测带登录 cookie 反而 404，故此处不回传 userCookie。
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const headers = { 'User-Agent': WEB_UA, Referer: WEB_REFERER, Range: 'bytes=0-255' };
      if (siteCookie) headers['Cookie'] = siteCookie;
      const probe = await axios.get(direct, { headers, timeout: 15000, responseType: 'arraybuffer', validateStatus: () => true });
      captureSiteCookie(probe);
      const ct = probe.headers?.['content-type'] || '';
      if ((probe.status === 200 || probe.status === 206) && /video\//i.test(ct)) {
        return { url: direct, spadeA: null, codec: '', source: 'web' };
      }
      if (probe.status !== 401 && probe.status !== 403 && probe.status !== 404 && probe.status !== 429) break;
    } catch (_) {
      break;
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }

  const candidates = [];
  if (sid) candidates.push(`${SITE_ORIGIN}/player/${encodeURIComponent(sid)}/${encodeURIComponent(vid)}`);
  candidates.push(`${SITE_ORIGIN}/player/_/${encodeURIComponent(vid)}`);

  let lastErr = null;
  for (const url of candidates) {
    try {
      const html = await fetchSiteHtml(url);
      let m = html.match(/"main_url"\s*:\s*"([^"]+)"/);
      if (!m) m = html.match(/"contentUrl"\s*:\s*"([^"]+)"/);
      if (!m) continue;

      const videoUrl = normalizeVideoUrl(m[1]);
      if (!/^https?:\/\//i.test(videoUrl)) continue;
      if (!videoUrl.includes(String(vid))) continue; // 兜底页可能内嵌默认集的地址，串集不如报错
      return { url: videoUrl, spadeA: null, codec: '', source: 'web' };
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) console.warn('[Web] 取播放直链失败:', lastErr.message);
  return null;
}

/**
 * 分享链接 -> series_id
 */
async function resolveSeriesId(shareUrl) {
  const trimmed = String(shareUrl || '').trim();
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  const res = await axios.get(trimmed, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Linux; Android 9; SM-N9860) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/88.0.4324.152 Mobile Safari/537.36",
    },
    timeout: 25000,
    maxRedirects: 10,
  });

  const finalUrl = res.request?.res?.responseUrl || res.config?.url || trimmed;
  let m = finalUrl.match(/video_series_id=(\d+)/);
  if (m) return m[1];

  m = finalUrl.match(/schemeParams[^&]*/);
  if (m) {
    const raw = decodeURIComponent(decodeURIComponent(m[0]));
    const jm = raw.match(/"video_id"\s*:\s*"(\d+)"/);
    if (jm) return jm[1];
  }

  const bodyText = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
  m = bodyText.match(/video_series_id=(\d+)/) || bodyText.match(/"video_id"\s*:\s*"(\d+)"/) || bodyText.match(/"series_id"\s*:\s*"(\d+)"/);
  if (m) return m[1];

  throw new Error("无法从链接解析 series_id: " + finalUrl);
}

/**
 * 获取全集剧集列表
 */
async function fetchEpisodeList(seriesId) {
  let j;
  try {
    j = await appSource.fetchAppEpisodeDetail(seriesId, DETAIL_BIZ_PARAM);
  } catch (e) {
    // App 签名接口不可用时，自动降级到官网网页版数据源
    console.warn('[Hongguo] App detail 接口不可用，改用官网数据源:', e.message);
    try {
      const webData = await fetchEpisodeListFromWeb(seriesId);
      console.log(`[Hongguo] 官网数据源成功:《${webData.series_title}》共 ${webData.total} 集`);
      return webData;
    } catch (webErr) {
      throw new Error(
        `获取分集失败：App 接口不可用（${e.message}），官网兜底也失败（${webErr.message}）`
      );
    }
  }
  const d = j.data || {};
  const sid = Object.keys(d)[0];
  if (!sid) {
    throw new Error("未获取到剧集数据");
  }
  const vd = d[sid]?.video_data || {};
  const vl = vd.video_list || [];
  const eps = vl.map((item) => ({
    vid: String(item.vid),
    vid_index: item.vid_index || 0,
    title: item.title || '',
    series_id: String(item.series_id || sid),
    series_title: vd.series_title || '',
    cover: vd.series_cover || vd.cover_url || item.cover_url || '',
  }));
  eps.sort((a, b) => a.vid_index - b.vid_index);
  return {
    series_id: String(sid),
    series_title: vd.series_title || '未命名短剧',
    cover: vd.series_cover || vd.cover_url || (eps[0] && eps[0].cover) || '',
    total: eps.length,
    episodes: eps,
  };
}

// 直链缓存：App 源直链约 6h 过期，缓存 5h；重试/续传命中缓存则不重新签名（降签名频率=降风控）
const playInfoCache = new Map();
const playInfoInflight = new Map();
const PLAYINFO_TTL_MS = 5 * 3600 * 1000;

function cacheGetPlayInfo(vid) {
  const e = playInfoCache.get(String(vid));
  if (!e) return null;
  if (Date.now() - e.ts > PLAYINFO_TTL_MS) { playInfoCache.delete(String(vid)); return null; }
  return e.info;
}

function cacheSetPlayInfo(vid, info) {
  if (info && info.url) playInfoCache.set(String(vid), { info, ts: Date.now() });
}

function invalidatePlayInfo(vid) {
  playInfoCache.delete(String(vid));
}

function appInfoToPlayInfo(app) {
  return {
    url: app.url, spadeA: null, contentKey: app.contentKey || null,
    codec: app.codec || '', source: 'app', userAgent: app.userAgent || UA,
    variants: app.variants || [],
  };
}

// 官网网页源兜底（App 签名接口不可用时）
async function fetchPlayUrlFallback(vid, sid) {
  try {
    const web = await fetchPlayUrlFromWeb(vid, sid);
    if (web && web.url) return web;
  } catch (_) {}
  return null;
}

// 批量取链：App 签名接口一次带 5 个 vid（贴近 App 真实批量），失败 vid 逐个走兜底。
// 返回 { vid: playInfo }；进行中的请求共享，避免预取消与任务派发重复签名。
async function fetchPlayUrlsBatch(vids, sid, { force } = {}) {
  const out = {};
  const todo = [];
  const waiters = [];
  for (const v of vids) {
    const key = String(v);
    if (!force) {
      const c = cacheGetPlayInfo(key);
      if (c) { out[key] = c; continue; }
      const p = playInfoInflight.get(key);
      if (p) { waiters.push([key, p]); continue; }
    }
    if (!todo.includes(key)) todo.push(key);
  }
  const runChunk = async (chunk) => {
    let map = {};
    try {
      map = await appSource.fetchAppPlayUrls(chunk, { quality: 'auto' });
    } catch (e) {
      // 整批签名失败：下面逐 vid 兜底
    }
    const res = {};
    for (const v of chunk) {
      let info = map[v] && map[v].url ? appInfoToPlayInfo(map[v]) : null;
      if (!info) info = await fetchPlayUrlFallback(v, sid);
      if (info && info.url) { cacheSetPlayInfo(v, info); res[v] = info; }
    }
    return res;
  };
  // 先把所有分片的 in-flight 占好位再执行：预取消与任务派发共享同一请求，不重复签名。
  // 分片间 3 路并行（每请求都是独立合成设备身份，互不限流），吞吐跟上下载并发
  const chunks = [];
  for (let i = 0; i < todo.length; i += 5) chunks.push(todo.slice(i, i + 5));
  const pending = chunks.map((chunk) => {
    let settle;
    const p = new Promise((resolve) => { settle = resolve; });
    for (const v of chunk) playInfoInflight.set(v, p);
    return { chunk, p, settle };
  });
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const { chunk, p, settle } = pending[next++];
      let res = {};
      try { res = await runChunk(chunk); } catch (_) {}
      for (const v of chunk) if (playInfoInflight.get(v) === p) playInfoInflight.delete(v);
      settle(res);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
  for (const { p } of pending) {
    try { const r = await p; Object.assign(out, r); } catch (_) {}
  }
  for (const [key, p] of waiters) {
    try { const r = await p; if (r && r[key]) out[key] = r[key]; } catch (_) {}
  }
  return out;
}

async function fetchPlayUrlSingle(vid, sid, { force } = {}) {
  const key = String(vid);
  if (!force) {
    const c = cacheGetPlayInfo(key);
    if (c) return c;
    const p = playInfoInflight.get(key);
    if (p) {
      try { const r = await p; if (r && r[key]) return r[key]; } catch (_) {}
    }
  }
  const r = await fetchPlayUrlsBatch([vid], sid, { force });
  return r[key] || { url: null, spadeA: null, codec: null };
}

/**
 * 取解密用 AES Key：App 源直接给 contentKey(hex)，preload 源给 spade_a 需派生
 */
function resolveMediaKey(playInfo) {
  if (!playInfo) return null;
  if (playInfo.contentKey) return Buffer.from(String(playInfo.contentKey), 'hex');
  if (playInfo.spadeA) return deriveKey(playInfo.spadeA);
  return null;
}

/**
 * FFmpeg 兼容 Base64 解码
 */
function avBase64Decode(s) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const table = {};
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
  const dst = [];
  let i = 0;
  while (i + 4 <= s.length) {
    const vals = [];
    let ok = true;
    for (let j = 0; j < 4; j++) {
      const c = s.charCodeAt(i + j);
      if (c in table) {
        vals.push(table[c]);
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) {
      let v = 0;
      for (let j2 = 0; j2 < vals.length; j2++) {
        v = (v << 6) | vals[j2];
      }
      if (vals.length === 3) {
        dst.push((v >> 10) & 0xff);
        dst.push((v >> 2) & 0xff);
      } else if (vals.length === 2) {
        dst.push((v >> 4) & 0xff);
      }
      break;
    }
    const v = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];
    dst.push((v >> 16) & 0xff);
    dst.push((v >> 8) & 0xff);
    dst.push(v & 0xff);
    i += 4;
  }
  return Buffer.from(dst);
}

/**
 * spade_a -> 16 字节 AES Key
 */
function deriveKey(spadeA) {
  if (!spadeA) return null;
  const buf = avBase64Decode(spadeA);
  const L = buf.length;
  if (L < 3) return null;

  const key0 = buf[0] ^ buf[1] ^ buf[2];
  const x27 = key0 - 0x30;
  const w22 = L - key0 + 0x2f;
  if (x27 < 2 || w22 < 2 || w22 > L - 1) return null;

  const x21 = Buffer.from(buf.subarray(1, 1 + w22));
  let w11 = 0x55, w12 = 0xfa, w10 = 0xeb;
  for (let i = 0; i < x21.length; i++) {
    const w13 = x21[i];
    const pc = i.toString(2).split('1').length - 1;
    const w14 = (i & 1) === 0 ? w12 : w11;
    if ((i & 1) === 1) {
      w11 = w13;
    } else {
      w12 = w13;
    }
    const w13_xor = w14 ^ x21[i];
    const w14_sub = w10 - pc;
    x21[i] = (w14_sub + w13_xor) & 0xff;
  }

  const c0 = x21[0];
  let hval = 0;
  if (0x30 <= c0 && c0 <= 0x39) {
    hval = c0 - 0x30;
  } else if (0x61 <= c0 && c0 <= 0x7a) {
    hval = c0 - 0x57;
  } else {
    return null;
  }

  const w9 = w22 - hval;
  if (w9 < 2) return null;

  const strA = x21.subarray(1, 1 + w9 - 1).toString('ascii');
  if (strA.length !== 32) return null;

  try {
    return Buffer.from(strA, 'hex');
  } catch (e) {
    return null;
  }
}

/**
 * AES-128-ECB 加密
 */
function aes128EcbEncrypt(key16, data) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key16, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/**
 * CENC-AES-CTR 解密 sample
 */
function decryptSample(key, nonce, cipher) {
  if (!cipher || cipher.length === 0) return Buffer.alloc(0);
  const nblocks = Math.ceil(cipher.length / 16);
  const full = Buffer.alloc(nblocks * 16);
  for (let k = 0; k < nblocks; k++) {
    nonce.copy(full, k * 16, 0, 8);
    full.writeBigUInt64BE(BigInt(k), k * 16 + 8);
  }
  const ks = aes128EcbEncrypt(key, full);
  const plain = Buffer.alloc(cipher.length);
  for (let i = 0; i < cipher.length; i++) {
    plain[i] = cipher[i] ^ ks[i];
  }
  return plain;
}

/**
 * MP4 Box 结构解析
 */
function parseBoxes(data, start, end) {
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = data.readUInt32BE(off);
    const typ = data.subarray(off + 4, off + 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      size = Number(data.readBigUInt64BE(off + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < hdr || off + size > end) break;
    let children = null;
    if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta', 'meta'].includes(typ)) {
      children = parseBoxes(data, off + hdr, off + size);
    }
    boxes.push({ typ, off, size, hdr, children });
    off += size;
  }
  return boxes;
}

/**
 * 重建 moov box
 */
function rebuildMoov(data, moovOff, moovSize, top) {
  const moovBox = top.find(b => b.typ === 'moov');
  if (!moovBox) throw new Error('no moov box');

  function clone(box) {
    return {
      typ: box.typ,
      off: box.off,
      size: box.size,
      hdr: box.hdr,
      children: box.children ? box.children.map(clone) : null
    };
  }

  function prune(box) {
    if (!box.children) return box;
    const keep = [];
    for (const c of box.children) {
      if (['senc', 'saio', 'saiz', 'sgpd', 'sbgp'].includes(c.typ)) continue;
      keep.push(prune(c));
    }
    box.children = keep;
    return box;
  }

  const tree = prune(clone(moovBox));

  function* walkChildren(box) {
    for (const c of (box.children || [])) {
      yield c;
      for (const x of walkChildren(c)) yield x;
    }
  }

  const patches = {};
  for (const b of walkChildren(tree)) {
    if (b.typ === 'stsd') {
      const content = b.off + 8;
      const count = data.readUInt32BE(content + 4);
      let p = content + 8;
      const entries = [];
      for (let i = 0; i < count; i++) {
        let esize = data.readUInt32BE(p);
        const etyp = data.subarray(p + 4, p + 8).toString('latin1');
        if (etyp === 'encv' || etyp === 'enca') {
          const newType = etyp === 'encv' ? 'hvc1' : 'mp4a';
          const hdrSize = etyp === 'encv' ? 78 : 28;
          const entry = Buffer.alloc(8 + hdrSize);
          entry.writeUInt32BE(0, 0);
          entry.write(newType, 4, 4, 'latin1');
          data.copy(entry, 8, p + 8, p + 8 + hdrSize);

          let entryExtra = Buffer.alloc(0);
          let q = p + 8 + hdrSize;
          while (q + 8 <= p + esize) {
            let s2 = data.readUInt32BE(q);
            const t2 = data.subarray(q + 4, q + 8).toString('latin1');
            if (s2 === 1) {
              s2 = Number(data.readBigUInt64BE(q + 8));
            } else if (s2 === 0) {
              s2 = p + esize - q;
            }
            if (t2 !== 'sinf') {
              entryExtra = Buffer.concat([entryExtra, data.subarray(q, q + s2)]);
            }
            q += s2;
          }
          const fullEntry = Buffer.concat([entry, entryExtra]);
          fullEntry.writeUInt32BE(fullEntry.length, 0);
          entries.push(fullEntry);
        } else {
          entries.push(data.subarray(p, p + esize));
        }
        p += esize;
      }
      const stsdHdr = Buffer.alloc(16);
      data.copy(stsdHdr, 0, b.off, content + 8);
      stsdHdr.writeUInt32BE(entries.length, 12);
      const fullStsd = Buffer.concat([stsdHdr, ...entries]);
      fullStsd.writeUInt32BE(fullStsd.length, 0);
      patches[b.off] = fullStsd;
    }
  }

  function serialize(box) {
    if (!box.children) {
      return patches[box.off] || data.subarray(box.off, box.off + box.size);
    }
    const body = Buffer.concat(box.children.map(serialize));
    const hdrb = Buffer.alloc(box.hdr);
    data.copy(hdrb, 0, box.off, box.off + box.hdr);
    if (box.hdr === 8) {
      hdrb.writeUInt32BE(8 + body.length, 0);
    } else {
      hdrb.writeUInt32BE(1, 0);
      hdrb.writeBigUInt64BE(BigInt(16 + body.length), 8);
    }
    return Buffer.concat([hdrb, body]);
  }

  const first = serialize(tree);
  const delta = moovSize - first.length;

  for (const b of walkChildren(tree)) {
    if (b.typ === 'stco') {
      const nc = data.readUInt32BE(b.off + 12);
      for (let i = 0; i < nc; i++) {
        const v = data.readUInt32BE(b.off + 16 + i * 4);
        if (v >= delta) {
          data.writeUInt32BE(v - delta, b.off + 16 + i * 4);
        }
      }
    }
  }

  return serialize(tree);
}

/**
 * 解密 CENC-AES-CTR 加密的 MP4（内存版）
 * 输入一个完整的加密 MP4 Buffer，返回解密并重建过 moov 的 Buffer。
 * 注意：会就地修改传入的 Buffer（调用方应独占它）。
 */
function decryptMp4Buffer(data, key) {
  const total = data.length;
  const top = parseBoxes(data, 0, total);
  const moov = top.find(b => b.typ === 'moov');
  if (!moov) throw new Error('no moov box found in MP4');

  function getBox(boxes, typ) {
    return (boxes || []).find(b => b.typ === typ);
  }

  function* walkBoxes(boxes) {
    for (const b of boxes) {
      if (b.children) {
        for (const x of walkBoxes(b.children)) yield x;
      }
      yield b;
    }
  }

  const stbls = Array.from(walkBoxes(top)).filter(b => b.typ === 'stbl');
  const trackInfo = [];
  for (const stbl of stbls) {
    const stsz = getBox(stbl.children, 'stsz');
    const stco = getBox(stbl.children, 'stco');
    const stsc = getBox(stbl.children, 'stsc');
    const senc = getBox(stbl.children, 'senc');
    if (!stsz || !stco || !stsc) continue;

    const ss = data.readUInt32BE(stsz.off + 12);
    const n = data.readUInt32BE(stsz.off + 16);
    let sizes = [];
    if (ss === 0) {
      for (let i = 0; i < n; i++) {
        sizes.push(data.readUInt32BE(stsz.off + 20 + i * 4));
      }
    } else {
      sizes = new Array(n).fill(ss);
    }

    const nc = data.readUInt32BE(stco.off + 12);
    const chunkOffs = [];
    for (let i = 0; i < nc; i++) {
      chunkOffs.push(data.readUInt32BE(stco.off + 16 + i * 4));
    }

    const ns = data.readUInt32BE(stsc.off + 12);
    const stscTab = [];
    for (let i = 0; i < ns; i++) {
      stscTab.push([
        data.readUInt32BE(stsc.off + 16 + i * 12),
        data.readUInt32BE(stsc.off + 20 + i * 12),
        data.readUInt32BE(stsc.off + 24 + i * 12),
      ]);
    }

    const ivs = [];
    if (senc) {
      const sc = data.readUInt32BE(senc.off + 12);
      for (let i = 0; i < sc; i++) {
        ivs.push(data.subarray(senc.off + 16 + i * 8, senc.off + 24 + i * 8));
      }
    }

    const chunkSpc = {};
    for (let i = 0; i < stscTab.length; i++) {
      const fc = stscTab[i][0];
      const spc = stscTab[i][1];
      const nxt = (i + 1 < stscTab.length) ? stscTab[i + 1][0] : (nc + 1);
      for (let ci = fc - 1; ci < nxt - 1; ci++) {
        chunkSpc[ci] = spc;
      }
    }

    const sampleOffs = [];
    let si = 0;
    for (let ci = 0; ci < nc; ci++) {
      let off = chunkOffs[ci];
      const spc = chunkSpc[ci] || 1;
      for (let s = 0; s < spc; s++) {
        if (si >= n) break;
        sampleOffs.push(off);
        off += sizes[si];
        si++;
      }
    }

    trackInfo.push({ sizes, offs: sampleOffs, ivs, stco });
  }

  for (const ti of trackInfo) {
    for (let i = 0; i < ti.offs.length; i++) {
      const off = ti.offs[i];
      const sz = ti.sizes[i];
      if (off + sz > total) continue;
      if (i < ti.ivs.length) {
        const nonce = ti.ivs[i].subarray(0, 8);
        const cipher = data.subarray(off, off + sz);
        const plain = decryptSample(key, nonce, cipher);
        plain.copy(data, off);
      }
    }
  }

  verifyFirstVideoSample(data, top);

  const newMoov = rebuildMoov(data, moov.off, moov.size, top);
  const out = [];
  let off = 0;
  while (off < total) {
    let size = data.readUInt32BE(off);
    const typ = data.subarray(off + 4, off + 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      size = Number(data.readBigUInt64BE(off + 8));
      hdr = 16;
    } else if (size === 0) {
      size = total - off;
    }
    if (typ === 'moov') {
      out.push(newMoov);
    } else {
      out.push(data.subarray(off, off + size));
    }
    off += size;
  }

  return Buffer.concat(out);
}

/**
 * 密钥自证：解密后视频轨首样本必须是合法的长度前缀 NAL。
 * 密钥与密文不匹配时样本为随机字节，长度字段几乎必然越界（P≈size/2^32），
 * 再叠加 NAL 类型校验，可在写盘前直接报错，避免产出"解完但放不了"的假成功文件。
 */
function verifyFirstVideoSample(data, top) {
  function* walkAll(boxes) {
    for (const b of boxes) {
      if (b.children) yield* walkAll(b.children);
      yield b;
    }
  }
  function child(boxes, typ) { return (boxes || []).find((b) => b.typ === typ); }

  for (const trak of walkAll(top)) {
    if (trak.typ !== 'trak') continue;
    const mdia = child(trak.children, 'mdia');
    const hdlr = mdia ? child(mdia.children, 'hdlr') : null;
    if (!hdlr || data.subarray(hdlr.off + 16, hdlr.off + 20).toString('latin1') !== 'vide') continue;
    const minf = child(mdia.children, 'minf');
    const stbl = minf ? child(minf.children, 'stbl') : null;
    if (!stbl) continue;
    const stsd = child(stbl.children, 'stsd');
    const stsz = child(stbl.children, 'stsz');
    if (!stsd || !stsz) continue;
    const stco = child(stbl.children, 'stco');
    const co64 = child(stbl.children, 'co64');
    if (!stco && !co64) continue;
    const codec = data.subarray(stsd.off + 20, stsd.off + 24).toString('latin1');
    const off0 = co64
      ? Number(data.readBigUInt64BE(co64.off + 16))
      : data.readUInt32BE(stco.off + 16);
    const uniform = data.readUInt32BE(stsz.off + 12);
    const size0 = uniform || data.readUInt32BE(stsz.off + 20);
    if (!off0 || !size0 || off0 + 5 > data.length) continue;
    const len = data.readUInt32BE(off0);
    if (!(len > 0 && len <= size0)) {
      throw new Error('密钥与密文不匹配（首样本长度校验失败）');
    }
    const b0 = data[off0 + 4];
    let ok = true;
    if (/hvc|hev|byte/.test(codec)) ok = ((b0 >> 1) & 0x3f) <= 47;
    else if (/avc/.test(codec)) ok = (b0 & 0x1f) <= 31;
    if (!ok) throw new Error('密钥与密文不匹配（首样本 NAL 类型非法）');
    return;
  }
}

/**
 * 解密 MP4 文件并保存
 */
function decryptMp4File(srcPath, dstPath, key) {
  const data = fs.readFileSync(srcPath);
  const finalBuf = decryptMp4Buffer(data, key);
  fs.writeFileSync(dstPath, finalBuf);
}

module.exports = {
  resolveSeriesId,
  fetchEpisodeList,
  fetchEpisodeListFromWeb,
  fetchPlayUrlSingle,
  fetchPlayUrlFromWeb,
  fetchPlayUrlsBatch,
  invalidatePlayInfo,
  resolveMediaKey,
  getSiteCookie,
  setUserCookie,
  deriveKey,
  decryptMp4File,
  decryptMp4Buffer,
  VIDEO_REFERER,
  UA,
};
