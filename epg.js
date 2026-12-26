(() => {
  "use strict";

  const MAP_URL = "./epg-map.json?v=20261225-epgbr-1";
  const CACHE_DB = "filmy-epg-cache";
  const CACHE_STORE = "feeds";
  const CACHE_KEY = "epg-lite-gzip-v1";
  const CACHE_TTL = 4 * 60 * 60 * 1000;
  const FEED_URL = "https://raw.githubusercontent.com/vinnyoliveira/epg-br/main/epg-lite.xml.gz";

  let mapPromise = null;
  let mapData = null;
  let dbPromise = null;
  let feedPromise = null;
  let programmesById = null;
  let guideContainer = null;
  let refreshTimer = null;
  let activeChannel = null;
  let activeMapping = null;
  let activePrograms = [];
  let activeToken = 0;
  let selectedDay = "";
  let loading = false;
  let loadError = "";

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[char]));
  }

  function openCacheDb() {
    if (dbPromise) return dbPromise;
    if (!("indexedDB" in window)) return Promise.resolve(null);
    dbPromise = new Promise(resolve => {
      try {
        const request = indexedDB.open(CACHE_DB, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(CACHE_STORE)) {
            db.createObjectStore(CACHE_STORE, { keyPath: "key" });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function readCachedFeed() {
    const db = await openCacheDb();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const request = db.transaction(CACHE_STORE, "readonly").objectStore(CACHE_STORE).get(CACHE_KEY);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function writeCachedFeed(bytes) {
    const db = await openCacheDb();
    if (!db) return;
    await new Promise(resolve => {
      try {
        const transaction = db.transaction(CACHE_STORE, "readwrite");
        transaction.oncomplete = resolve;
        transaction.onerror = resolve;
        transaction.onabort = resolve;
        transaction.objectStore(CACHE_STORE).put({ key: CACHE_KEY, savedAt: Date.now(), bytes });
      } catch {
        resolve();
      }
    });
  }

  async function getCompressedFeed() {
    const cached = await readCachedFeed();
    if (cached?.bytes && Date.now() - Number(cached.savedAt || 0) < CACHE_TTL) {
      return cached.bytes;
    }
    try {
      const response = await fetch(FEED_URL, { mode: "cors", credentials: "omit", cache: "no-cache" });
      if (!response.ok) throw new Error("O servidor do EPG respondeu com HTTP " + response.status + ".");
      const bytes = await response.arrayBuffer();
      if (!bytes.byteLength) throw new Error("O arquivo XMLTV recebido está vazio.");
      await writeCachedFeed(bytes);
      return bytes;
    } catch (error) {
      if (cached?.bytes) return cached.bytes;
      throw error;
    }
  }

  async function readFeedText(bytes) {
    const header = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
    const isGzip = header.length === 2 && header[0] === 0x1f && header[1] === 0x8b;
    if (!isGzip) return new TextDecoder("utf-8").decode(bytes);
    if (typeof DecompressionStream !== "function") {
      throw new Error("Este navegador não oferece suporte à leitura do XMLTV compactado.");
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).text();
  }

  function loadMap() {
    if (mapData) return Promise.resolve(mapData);
    if (!mapPromise) {
      mapPromise = fetch(MAP_URL, { cache: "no-cache" })
        .then(response => {
          if (!response.ok) throw new Error("Não foi possível carregar a tabela de canais do EPG.");
          return response.json();
        })
        .then(data => {
          if (!data || !data.channels) throw new Error("A tabela de canais do EPG está inválida.");
          mapData = data;
          return data;
        })
        .catch(error => {
          mapPromise = null;
          throw error;
        });
    }
    return mapPromise;
  }

  function xmlAttribute(attributes, name) {
    const match = String(attributes || "").match(new RegExp("\\b" + name + '="([^"]*)"'));
    return match ? decodeXml(match[1]) : "";
  }

  function decodeXml(value) {
    return String(value || "")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (full, entity) => {
        const lower = entity.toLowerCase();
        if (lower === "amp") return "&";
        if (lower === "lt") return "<";
        if (lower === "gt") return ">";
        if (lower === "quot") return '"';
        if (lower === "apos") return "'";
        try {
          const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        } catch {
          return full;
        }
      });
  }

  function xmlText(block, tag) {
    const match = String(block || "").match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"));
    return match ? decodeXml(match[1]).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";
  }

  function parseXmltvDate(value) {
    const match = String(value || "").trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?/);
    if (!match) return NaN;
    const utc = Date.UTC(
      Number(match[1]), Number(match[2]) - 1, Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6])
    );
    if (!match[7]) return utc;
    const offset = (Number(match[8]) * 60 + Number(match[9])) * (match[7] === "+" ? 1 : -1);
    return utc - offset * 60 * 1000;
  }

  function parseFeed(xml) {
    const wantedIds = new Set(Object.values(mapData.channels).map(item => item.xmltvId));
    const output = new Map();
    const expression = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/gi;
    let match;
    while ((match = expression.exec(xml))) {
      const attributes = match[1];
      const id = xmlAttribute(attributes, "channel");
      if (!wantedIds.has(id)) continue;
      const start = parseXmltvDate(xmlAttribute(attributes, "start"));
      const stop = parseXmltvDate(xmlAttribute(attributes, "stop"));
      if (!Number.isFinite(start) || !Number.isFinite(stop) || stop <= start) continue;
      const body = match[2];
      const title = xmlText(body, "title");
      if (!title) continue;
      const item = {
        start,
        stop,
        title,
        subtitle: xmlText(body, "sub-title"),
        description: xmlText(body, "desc"),
        category: xmlText(body, "category")
      };
      if (!output.has(id)) output.set(id, []);
      output.get(id).push(item);
    }
    for (const list of output.values()) list.sort((a, b) => a.start - b.start);
    return output;
  }

  async function ensureProgrammes() {
    if (programmesById) return programmesById;
    if (!feedPromise) {
      feedPromise = (async () => {
        const bytes = await getCompressedFeed();
        const xml = await readFeedText(bytes);
        return parseFeed(xml);
      })();
    }
    try {
      programmesById = await feedPromise;
      return programmesById;
    } catch (error) {
      feedPromise = null;
      throw error;
    }
  }

  function formatTime(timestamp) {
    return new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(new Date(timestamp));
  }

  function dayKey(timestamp) {
    const date = new Date(timestamp);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  }

  function dayLabel(key, todayKey) {
    const date = new Date(key + "T12:00:00");
    const today = new Date(todayKey + "T12:00:00");
    const difference = Math.round((date - today) / 86400000);
    if (difference === 0) return "Hoje";
    if (difference === 1) return "Amanhã";
    return new Intl.DateTimeFormat("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit" }).format(date);
  }

  function formatRange(program) {
    return formatTime(program.start) + "–" + formatTime(program.stop);
  }

  function renderMessage(message) {
    if (!guideContainer || !guideContainer.isConnected) return;
    guideContainer.innerHTML =
      '<div class="live-epg-bar live-epg-status">' +
      '<span class="live-epg-label">AGORA</span>' +
      '<strong class="live-epg-status-text">' + escapeHtml(message) + '</strong>' +
      '</div>';
  }

  function renderGuide() {
    if (!guideContainer || !guideContainer.isConnected) return;
    if (!activeChannel) {
      renderMessage("Selecione um canal");
      return;
    }
    if (!activeMapping) {
      const pending = mapData?.unavailable?.[activeChannel.id];
      const notApplicable = pending?.status === "not-applicable";
      renderMessage(notApplicable ? "Sem grade linear" : pending ? "Em validação" : "Sem EPG");
      return;
    }
    if (loading) {
      renderMessage("Carregando programação…");
      return;
    }
    if (loadError) {
      renderMessage("EPG indisponível");
      return;
    }
    if (!activePrograms.length) {
      renderMessage("Grade não publicada");
      return;
    }

    const now = Date.now();
    const current = activePrograms.find(item => item.start <= now && item.stop > now) || null;
    if (!current) {
      renderMessage("Sem programa neste horário");
      return;
    }

    const progress = Math.max(0, Math.min(100, ((now - current.start) / (current.stop - current.start)) * 100));
    guideContainer.innerHTML =
      '<div class="live-epg-bar">' +
      '<span class="live-epg-label">AGORA</span>' +
      '<div class="live-epg-main">' +
      '<strong class="live-epg-title" title="' + escapeHtml(current.title) + '">' + escapeHtml(current.title) + '</strong>' +
      '<div class="live-epg-track" aria-label="Progresso do programa"><span style="width:' + progress.toFixed(2) + '%"></span></div>' +
      '</div>' +
      '<time class="live-epg-times">' + escapeHtml(formatTime(current.start)) + '–' + escapeHtml(formatTime(current.stop)) + '</time>' +
      '</div>';
  }

  function mount(container) {
    guideContainer = container || null;
    if (refreshTimer) clearInterval(refreshTimer);
    renderGuide();
    if (guideContainer) {
      refreshTimer = setInterval(() => {
        if (!guideContainer || !guideContainer.isConnected) {
          clearInterval(refreshTimer);
          refreshTimer = null;
          guideContainer = null;
          return;
        }
        renderGuide();
      }, 30000);
    }
  }

  async function setChannel(channel) {
    activeChannel = channel || null;
    activeMapping = null;
    activePrograms = [];
    selectedDay = "";
    loading = !!channel;
    loadError = "";
    const token = ++activeToken;
    renderGuide();
    if (!channel) {
      loading = false;
      renderGuide();
      return;
    }

    try {
      const data = await loadMap();
      if (token !== activeToken) return;
      activeMapping = data.channels[String(channel.id || "").trim().toLowerCase()] || null;
      if (!activeMapping) {
        loading = false;
        renderGuide();
        return;
      }
      renderGuide();
      const feed = await ensureProgrammes();
      if (token !== activeToken) return;
      activePrograms = feed.get(activeMapping.xmltvId) || [];
      loading = false;
      renderGuide();
    } catch (error) {
      if (token !== activeToken) return;
      loading = false;
      loadError = error?.message || "Falha ao carregar a programação.";
      renderGuide();
      console.warn("EPG do FILMY indisponível:", error);
    }
  }

  window.FilmyEPG = { mount, setChannel };
})();
