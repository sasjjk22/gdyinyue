const axios = require("axios");
const CryptoJS = require("crypto-js");

// ================= 基础配置区 =================
const ROUTE_ORDER = ["org", "xyz"];
const SOURCE = "netease";

const ORG_HOST = "music.gdstudio.org";
const DEFAULT_ORG_VERSION = "2026.09.25";

const QUALITY_MAP = {
  low: "128",
  standard: "320",
  high: "740",
  super: "999",
};

const TIMEOUT = 8000;
const PLAYLIST_CACHE_TTL = 180 * 1000;
// ============================================

const NCM_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  Referer: "https://music.163.com/",
  Origin: "https://music.163.com",
};

const NON_ORIGINAL_RE =
  /(翻唱|\bcover\b|dj版?|remix|伴奏|instrumental|消音|卡拉ok|karaoke|变速|0\.8x|0\.9x|1\.2x|加速版|降速版|片段|铃声|高潮版|戏腔版|女声版|男声版|吉他版|钢琴版|唢呐版|二胡版|古筝版)/i;
const LIVE_RE = /(\blive\b|现场版?|演唱会)/i;

let orgTimeOffset = null;
let cachedOrgVersion = null;
let cachedOrgVersionTs = 0;
const playlistCache = new Map();

function getUserVars() {
  try {
    if (typeof env !== "undefined" && typeof env.getUserVariables === "function") {
      return env.getUserVariables() || {};
    }
  } catch (_) {}
  return {};
}

function toHttps(url) {
  if (!url || typeof url !== "string") return "";
  if (url.startsWith("//")) return "https:" + url;
  return url.replace(/^http:\/\//i, "https://");
}

function safeParseJson(data) {
  if (typeof data === "object" && data !== null) return data;
  if (typeof data === "string") {
    const trimmed = data.trim();
    const jsonp = trimmed.match(/^\w+\(([\s\S]+)\);?$/);
    const body = jsonp ? jsonp[1] : trimmed;
    try {
      return JSON.parse(body);
    } catch (_) {
      return null;
    }
  }
  return null;
}

function normalizeVersion(ver) {
  return String(ver || DEFAULT_ORG_VERSION)
    .trim()
    .split(".")
    .map((p) => (p.length === 1 ? "0" + p : p))
    .join("");
}

function formEncode(obj) {
  return Object.keys(obj)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(obj[k])}`)
    .join("&");
}

// ---------------- 自动提取国内版最新前端版本号 ----------------
async function resolveOrgVersion(userConfigVer) {
  if (userConfigVer && userConfigVer !== DEFAULT_ORG_VERSION) {
    return userConfigVer;
  }
  if (cachedOrgVersion && Date.now() - cachedOrgVersionTs < 3600 * 1000) {
    return cachedOrgVersion;
  }
  try {
    const res = await axios.get(`https://${ORG_HOST}/`, {
      timeout: 5000,
      headers: { "User-Agent": NCM_HEADERS["User-Agent"] },
    });
    const html = typeof res.data === "string" ? res.data : "";
    let m =
      html.match(/version["'\s:=]+(20\d{2}\.\d{1,2}\.\d{1,2})/i) ||
      html.match(/[?&]v=(20\d{2}\.\d{1,2}\.\d{1,2})/i) ||
      html.match(/\b(20\d{2}\.\d{2}\.\d{2})\b/);

    // 若版本号写在引用的本地 JS 文件里，再抓一次主 JS
    if (!m) {
      const jsRef = html.match(/src=["']([^"']*?(?:music|app|main|index)[^"']*\.js[^"']*)["']/i);
      if (jsRef && jsRef[1]) {
        const jsUrl = jsRef[1].startsWith("http")
          ? jsRef[1]
          : `https://${ORG_HOST}/${jsRef[1].replace(/^\/+/, "")}`;
        const jsRes = await axios.get(jsUrl, {
          timeout: 5000,
          headers: { "User-Agent": NCM_HEADERS["User-Agent"] },
        });
        const jsText = typeof jsRes.data === "string" ? jsRes.data : "";
        m =
          jsText.match(/version["'\s:=]+(20\d{2}\.\d{1,2}\.\d{1,2})/i) ||
          jsText.match(/\b(20\d{2}\.\d{2}\.\d{2})\b/);
      }
    }

    if (m && m[1]) {
      cachedOrgVersion = m[1];
      cachedOrgVersionTs = Date.now();
      return cachedOrgVersion;
    }
  } catch (_) {}
  return userConfigVer || DEFAULT_ORG_VERSION;
}

// ---------------- GD 双线签名与请求 ----------------
async function syncOrgTimeOffset() {
  const res = await axios.get(`https://${ORG_HOST}/time`, {
    timeout: TIMEOUT,
    headers: {
      "User-Agent": NCM_HEADERS["User-Agent"],
      Origin: `https://${ORG_HOST}`,
      Referer: `https://${ORG_HOST}/`,
    },
  });
  const serverTs = parseInt(String(res.data).trim(), 10);
  if (Number.isNaN(serverTs)) {
    throw new Error(`/time 返回异常: ${String(res.data).slice(0, 60)}`);
  }
  orgTimeOffset = serverTs - Math.floor(Date.now() / 1000);
  return serverTs;
}

async function makeOrgSign(payload, orgVersion) {
  const ts =
    orgTimeOffset !== null
      ? Math.floor(Date.now() / 1000) + orgTimeOffset
      : await syncOrgTimeOffset();

  const timePrefix = String(ts).slice(0, 9);
  const versionText = normalizeVersion(orgVersion);
  const raw = `${timePrefix}|${ORG_HOST}|${versionText}|${encodeURIComponent(
    String(payload)
  )}`;
  return CryptoJS.MD5(raw).toString().slice(-8).toUpperCase();
}

async function callOrgRoute(params, signPayload, orgVersion) {
  const s = await makeOrgSign(signPayload, orgVersion);
  const fullParams = { ...params, s };
  const headers = {
    "User-Agent": NCM_HEADERS["User-Agent"],
    Origin: `https://${ORG_HOST}`,
    Referer: `https://${ORG_HOST}/`,
  };

  try {
    const res = await axios.post(
      `https://${ORG_HOST}/api.php`,
      formEncode(fullParams),
      {
        timeout: TIMEOUT,
        headers: {
          ...headers,
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        },
      }
    );
    const parsed = safeParseJson(res.data);
    if (parsed) return parsed;
  } catch (_) {}

  const res = await axios.get(`https://${ORG_HOST}/api.php`, {
    params: fullParams,
    timeout: TIMEOUT,
    headers,
  });
  const parsed = safeParseJson(res.data);
  if (!parsed) {
    throw new Error(`org响应非JSON: ${String(res.data).slice(0, 80)}`);
  }
  return parsed;
}

async function callXyzRoute(params) {
  const res = await axios.get("https://music-api.gdstudio.xyz/api.php", {
    params,
    timeout: TIMEOUT,
    headers: {
      "User-Agent": NCM_HEADERS["User-Agent"],
    },
  });
  const parsed = safeParseJson(res.data);
  if (!parsed) {
    throw new Error(`xyz响应非JSON: ${String(res.data).slice(0, 80)}`);
  }
  return parsed;
}

// ---------------- 30秒试听检测 ----------------
async function isTrialAudio(url, br, gdSize, standardDuration) {
  if (!url) return true;
  if (/(\/trial\/|audition)/i.test(url)) return true;
  if (!standardDuration || standardDuration < 70) return false;

  let contentBytes = 0;
  try {
    const headRes = await axios.head(url, {
      timeout: 3500,
      headers: { "User-Agent": NCM_HEADERS["User-Agent"] },
    });
    const len = parseInt(headRes.headers["content-length"] || "0", 10);
    if (len > 0) contentBytes = len;
  } catch (_) {
    const rawSize = Number(gdSize) || 0;
    if (rawSize > 100000) contentBytes = rawSize;
    else if (rawSize > 0 && rawSize < 50000) contentBytes = rawSize * 1024;
  }

  if (contentBytes <= 0) return false;

  const bitrate = Number(br) > 0 ? Number(br) : 320;
  if (bitrate > 320) {
    return contentBytes < 1.2 * 1024 * 1024;
  }

  const estimatedDuration = (contentBytes * 8) / (bitrate * 1000);
  return estimatedDuration < 45 && estimatedDuration < standardDuration * 0.45;
}

// ---------------- 网易云官方数据适配 ----------------
function mapNcmSong(song) {
  const artists = song.ar || song.artists || [];
  const album = song.al || song.album || {};
  const dtMs = song.dt || song.duration || 0;

  return {
    id: String(song.id),
    title: song.name || "未知歌曲",
    artist:
      artists.map((a) => a.name).filter(Boolean).join(" / ") || "未知歌手",
    album: album.name || "",
    artwork: toHttps(album.picUrl || ""),
    duration: dtMs > 0 ? Math.round(dtMs / 1000) : undefined,
    gdSource: SOURCE,
    lyricId: String(song.id),
    _originCoverType: song.originCoverType ?? 0,
    _subTitle: [...(song.alia || []), ...(song.tns || [])].join(" "),
  };
}

function classifyAndFilterSongs(songs, query = "") {
  const vars = getUserVars();
  const mode = String(vars.nonOriginalMode || "1").trim();
  const hideLive = String(vars.hideLive || "0").trim() === "1";

  if (mode === "0" && !hideLive) return songs;

  const qLower = String(query || "").toLowerCase();
  const userWantsLive = LIVE_RE.test(qLower);
  const userWantsVariant = NON_ORIGINAL_RE.test(qLower);

  const scored = [];
  for (const item of songs) {
    const fullText = `${item.title} ${item._subTitle || ""}`;
    const isCoverByMeta = item._originCoverType === 2;
    const isVariantByTitle = !userWantsVariant && NON_ORIGINAL_RE.test(fullText);
    const isLiveByTitle = !userWantsLive && LIVE_RE.test(fullText);
    const isNonOriginal = isCoverByMeta || isVariantByTitle;

    if (hideLive && isLiveByTitle) continue;
    if (mode === "2" && isNonOriginal) continue;

    let score = 0;
    if (item._originCoverType === 1) score += 2;
    if (!isNonOriginal) score += 1;
    if (isLiveByTitle) score -= 1;
    if (isNonOriginal) score -= 3;

    scored.push({ item, score });
  }

  if (mode === "1") {
    scored.sort((a, b) => b.score - a.score);
  }
  return scored.map((s) => s.item);
}

async function fetchNcmSongsByIds(ids) {
  if (!ids || ids.length === 0) return [];
  const batchSize = 100;
  const allSongs = [];

  for (let i = 0; i < ids.length; i += batchSize) {
    const chunk = ids.slice(i, i + batchSize);
    const cParam = JSON.stringify(chunk.map((id) => ({ id: Number(id) })));
    const res = await axios.post(
      "https://music.163.com/api/v3/song/detail",
      formEncode({ c: cParam }),
      {
        timeout: 12000,
        headers: {
          ...NCM_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );
    if (res.data && Array.isArray(res.data.songs)) {
      allSongs.push(...res.data.songs.map(mapNcmSong));
    }
  }
  return allSongs;
}

async function fetchPlaylistDetailAll(playlistId) {
  const cached = playlistCache.get(String(playlistId));
  if (cached && Date.now() - cached.ts < PLAYLIST_CACHE_TTL) {
    return cached.data;
  }

  let playlist = null;
  try {
    const res = await axios.post(
      "https://music.163.com/api/v6/playlist/detail",
      formEncode({ id: String(playlistId), n: "100000", s: "8" }),
      {
        timeout: 12000,
        headers: {
          ...NCM_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );
    if (res.data && res.data.code === 200 && res.data.playlist) {
      playlist = res.data.playlist;
    }
  } catch (_) {}

  if (!playlist) {
    const res = await axios.get(
      `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(
        playlistId
      )}&n=100000`,
      { timeout: 12000, headers: NCM_HEADERS }
    );
    if (res.data && res.data.code === 200 && res.data.playlist) {
      playlist = res.data.playlist;
    }
  }

  if (!playlist) throw new Error("未获取到歌单或榜单详情");

  const trackIds = Array.isArray(playlist.trackIds)
    ? playlist.trackIds.map((t) => t.id)
    : [];
  const rawTracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];

  const musicList =
    trackIds.length > rawTracks.length
      ? await fetchNcmSongsByIds(trackIds)
      : rawTracks.map(mapNcmSong);

  const result = {
    sheetItem: {
      id: String(playlist.id),
      title: playlist.name || "",
      artwork: toHttps(playlist.coverImgUrl || ""),
      artist: playlist.creator ? playlist.creator.nickname : "",
      description: playlist.description || "",
      worksNum: musicList.length,
    },
    musicList,
  };

  playlistCache.set(String(playlistId), { ts: Date.now(), data: result });
  return result;
}

async function resolvePlaylistId(urlLike) {
  const input = String(urlLike || "").trim();
  if (!input) return null;
  if (/^\d+$/.test(input)) return input;

  let m = input.match(/[?&#]id=(\d+)/) || input.match(/playlist\/(\d+)/);
  if (m) return m[1];

  const urlMatch = input.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    try {
      const res = await axios.get(urlMatch[0], {
        timeout: TIMEOUT,
        maxRedirects: 5,
        headers: { "User-Agent": NCM_HEADERS["User-Agent"] },
      });
      const finalUrl =
        (res.request &&
          (res.request.responseURL ||
            (res.request.res && res.request.res.responseUrl))) ||
        (res.headers && res.headers.location) ||
        "";
      m = finalUrl.match(/[?&#]id=(\d+)/) || finalUrl.match(/playlist\/(\d+)/);
      if (m) return m[1];
    } catch (err) {
      const loc =
        err.response && err.response.headers && err.response.headers.location;
      if (loc) {
        m = loc.match(/[?&#]id=(\d+)/) || loc.match(/playlist\/(\d+)/);
        if (m) return m[1];
      }
    }
  }
  return null;
}

// ---------------- 插件主体导出 ----------------
module.exports = {
  platform: "GD-网易云双线Pro",
  author: "自用",
  version: "1.0.2",
  srcUrl: "https://fastly.jsdelivr.net/gh/sasjjk22/gdyinyue@main/gd-netease-v2.js",
  primaryKey: ["id"],
  supportedSearchType: ["music", "album", "sheet", "lyric"],
  userVariables: [
    {
      key: "nonOriginalMode",
      name: "非原唱过滤模式",
      hint: "1=原唱置顶(默认), 2=直接隐藏翻唱/DJ/伴奏, 0=关闭",
    },
    {
      key: "hideLive",
      name: "是否隐藏Live现场版",
      hint: "0=保留(默认), 1=隐藏Live版",
    },
    {
      key: "blockTrial",
      name: "是否拦截30秒试听",
      hint: "1=拦截并自动换线(默认), 0=不拦截",
    },
    {
      key: "orgVersion",
      name: "GD国内版版本号",
      hint: "留空自动抓取最新版本号，失效时可手动填写如 2026.09.25",
    },
  ],
  hints: {
    importMusicSheet: [
      "支持直接粘贴网易云音乐 App 歌单分享全文（含 163cn.tv 短链）",
      "支持网页版链接，如 https://music.163.com/playlist?id=3778678",
      "支持直接输入纯数字歌单 ID",
    ],
  },

  async search(query, page, type) {
    const limit = 20;
    const offset = (page - 1) * limit;
    const typeMap = { music: 1, lyric: 1, album: 10, sheet: 1000 };
    const ncmType = typeMap[type];
    if (!ncmType) return { isEnd: true, data: [] };

    const res = await axios.post(
      "https://music.163.com/api/cloudsearch/pc",
      formEncode({ s: query, type: ncmType, limit, offset, total: "true" }),
      {
        timeout: TIMEOUT,
        headers: {
          ...NCM_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );

    const result = (res.data && res.data.result) || {};

    if (type === "music" || type === "lyric") {
      const rawSongs = Array.isArray(result.songs) ? result.songs : [];
      const mapped = rawSongs.map(mapNcmSong);
      const data =
        type === "music" ? classifyAndFilterSongs(mapped, query) : mapped;
      return { isEnd: rawSongs.length < limit, data };
    }

    if (type === "album") {
      const rawAlbums = Array.isArray(result.albums) ? result.albums : [];
      return {
        isEnd: rawAlbums.length < limit,
        data: rawAlbums.map((al) => ({
          id: String(al.id),
          title: al.name || "",
          artist: al.artist ? al.artist.name : "",
          artwork: toHttps(al.picUrl || ""),
          description: al.company || "",
        })),
      };
    }

    if (type === "sheet") {
      const rawSheets = Array.isArray(result.playlists) ? result.playlists : [];
      return {
        isEnd: rawSheets.length < limit,
        data: rawSheets.map((pl) => ({
          id: String(pl.id),
          title: pl.name || "",
          artist: pl.creator ? pl.creator.nickname : "",
          artwork: toHttps(pl.coverImgUrl || ""),
          playCount: pl.playCount || 0,
          worksNum: pl.trackCount || 0,
          description: pl.description || "",
        })),
      };
    }

    return { isEnd: true, data: [] };
  },

  async getMediaSource(musicItem, quality) {
    const vars = getUserVars();
    const orgVersion = await resolveOrgVersion(
      String(vars.orgVersion || "").trim()
    );
    const blockTrial = String(vars.blockTrial || "1").trim() !== "0";
    const targetBr = QUALITY_MAP[quality] || "320";
    const brCandidates =
      targetBr === "999" || targetBr === "740" ? [targetBr, "320"] : [targetBr];

    let standardDuration = musicItem.duration;
    if (!standardDuration && blockTrial) {
      try {
        const songs = await fetchNcmSongsByIds([musicItem.id]);
        if (songs[0] && songs[0].duration) {
          standardDuration = songs[0].duration;
        }
      } catch (_) {}
    }

    const errors = [];
    for (const br of brCandidates) {
      const params = {
        types: "url",
        source: musicItem.gdSource || SOURCE,
        id: musicItem.id,
        br,
      };

      for (const route of ROUTE_ORDER) {
        try {
          const data =
            route === "org"
              ? await callOrgRoute(params, musicItem.id, orgVersion)
              : await callXyzRoute(params);

          if (!data || !data.url || Number(data.br) === -1) {
            throw new Error(`返回空URL(br=${data && data.br})`);
          }

          const audioUrl = String(data.url).startsWith("//")
            ? "https:" + data.url
            : String(data.url);

          if (blockTrial) {
            const trial = await isTrialAudio(
              audioUrl,
              data.br,
              data.size,
              standardDuration
            );
            if (trial) {
              throw new Error("检测到30秒试听片段");
            }
          }

          return { url: audioUrl };
        } catch (err) {
          errors.push(`[${route}/${br}] ${err.message || err}`);
          if (route === "org") orgTimeOffset = null;
        }
      }
    }

    throw new Error(`播放解析失败: ${errors.join(" ; ")}`);
  },

  async getLyric(musicItem) {
    const lyricId = musicItem.lyricId || musicItem.id;
    try {
      const res = await axios.get("https://music.163.com/api/song/lyric", {
        params: { id: lyricId, lv: -1, kv: -1, tv: -1 },
        timeout: TIMEOUT,
        headers: NCM_HEADERS,
      });
      const d = res.data || {};
      const rawLrc = (d.lrc && d.lrc.lyric) || "";
      const translation = (d.tlyric && d.tlyric.lyric) || "";
      if (rawLrc) return { rawLrc, translation };
    } catch (_) {}

    const vars = getUserVars();
    const orgVersion = await resolveOrgVersion(
      String(vars.orgVersion || "").trim()
    );
    const params = {
      types: "lyric",
      source: musicItem.gdSource || SOURCE,
      id: lyricId,
    };

    for (const route of ROUTE_ORDER) {
      try {
        const data =
          route === "org"
            ? await callOrgRoute(params, lyricId, orgVersion)
            : await callXyzRoute(params);
        if (data && (data.lyric || data.tlyric)) {
          return {
            rawLrc: data.lyric || "",
            translation: data.tlyric || "",
          };
        }
      } catch (_) {}
    }

    return null;
  },

  async getTopLists() {
    const res = await axios.get("https://music.163.com/api/toplist", {
      timeout: TIMEOUT,
      headers: NCM_HEADERS,
    });
    const list = (res.data && res.data.list) || [];

    const official = [];
    const globalAndGenre = [];

    for (const item of list) {
      const mapped = {
        id: String(item.id),
        title: item.name || "",
        coverImg: toHttps(item.coverImgUrl || ""),
        description: item.updateFrequency
          ? `【${item.updateFrequency}】${item.description || ""}`
          : item.description || "",
      };
      if (item.ToplistType) official.push(mapped);
      else globalAndGenre.push(mapped);
    }

    const groups = [];
    if (official.length) groups.push({ title: "云音乐官方榜", data: official });
    if (globalAndGenre.length) {
      groups.push({ title: "分类与全球榜", data: globalAndGenre });
    }
    return groups;
  },

  async getTopListDetail(topListItem, page = 1) {
    const pageSize = 50;
    const detail = await fetchPlaylistDetailAll(topListItem.id);
    const start = (page - 1) * pageSize;
    return {
      isEnd: start + pageSize >= detail.musicList.length,
      topListItem: detail.sheetItem,
      musicList: detail.musicList.slice(start, start + pageSize),
    };
  },

  async getMusicSheetInfo(sheetItem, page = 1) {
    const pageSize = 50;
    const detail = await fetchPlaylistDetailAll(sheetItem.id);
    const start = (page - 1) * pageSize;
    return {
      isEnd: start + pageSize >= detail.musicList.length,
      sheetItem: detail.sheetItem,
      musicList: detail.musicList.slice(start, start + pageSize),
    };
  },

  async getAlbumInfo(albumItem) {
    const res = await axios.get(
      `https://music.163.com/api/v1/album/${encodeURIComponent(albumItem.id)}`,
      { timeout: TIMEOUT, headers: NCM_HEADERS }
    );
    const songs = (res.data && res.data.songs) || [];
    const al = (res.data && res.data.album) || {};
    return {
      isEnd: true,
      albumItem: {
        id: String(al.id || albumItem.id),
        title: al.name || albumItem.title,
        artwork: toHttps(al.picUrl || albumItem.artwork || ""),
        description: al.description || "",
      },
      musicList: songs.map(mapNcmSong),
    };
  },

  async importMusicSheet(urlLike) {
    const playlistId = await resolvePlaylistId(urlLike);
    if (!playlistId) {
      throw new Error("无法从输入中识别出网易云歌单 ID，请检查链接格式");
    }
    const detail = await fetchPlaylistDetailAll(playlistId);
    return detail.musicList;
  },
};
