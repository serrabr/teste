(() => {
  "use strict";

  const MAP_URL = "./epg-map.json?v=20261225-epgbr-1";
  const CACHE_DB = "filmy-epg-cache";
  const CACHE_STORE = "feeds";
  const CACHE_KEY = "epg-lite-gzip-v1";
  const CACHE_TTL = 4 * 60 * 60 * 1000;
  const FEED_FALLBACK_URL = "https://raw.githubusercontent.com/vinnyoliveira/epg-br/main/epg-lite.xml.gz";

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
        transaction.objectStore(CACHE_STORE).put({
          key: CACHE_KEY,
          savedAt: Date.now(),
          bytes
        });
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
      const response = await fetch(FEED_FALLBACK_URL, {
        mode: "cors",
        credentials: "omit",
        cache: "no-cache"
      });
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
      .replace(/<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>/g, "$1")
      .replace(/&(#x[0-9a-f]+|#\\d+|amp|lt|gt|quot|apos);/gi, (full, entity) => {
        const lower = entity.toLowerCase();
        if (lower === "amp") return "&";
        if (lower === "lt") return "<";
        if (lower === "gt") return ">";
        if (lower === "quot") return '"';
        if (lower === "apos") return "'";
        try {
          const code = lower.startsWith("#x")
            ? parseInt(lower.slice(2), 16)
            : parseInt(lower.slice(1), 10);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : full;
        } catch {
          return full;
        }
      });
  }

  function xmlText(block, tag) {
    const match = String(block || "").match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"));
    return match ? decodeXml(match[1].replace(/<[^>]+>/g, " ").replace(/\\s+/g, " ").trim()) : "";
  }

  function parseXmltvDate(value) {
    const match = String(value || "").trim().match(/^(\\d{4})(\\d{2})(\\d{2})(\\d{2})(\\d{2})(\\d{2})(?:\\s*([+-])(\\d{2})(\\d{2}))?/);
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
    const expression = /<programme\\b([^>]*)>([\\s\\S]*?)<\\/programme>/gi;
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
    return new Intl.DateTimeFormat("pt-BR", {
      hour: "2-digit", minute: "2-digit"
    }).format(new Date(timestamp));
  }

  function dayKey(timestamp) {
    const date = new Date(timestamp);
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0")
    ].join("-");
  }

  function dayLabel(key, todayKey) {
    const date = new Date(key + "T12:00:00");
    const today = new Date(todayKey + "T12:00:00");
    const difference = Math.round((date - today) / 86400000);
    if (difference === 0) return "Hoje";
    if (difference === 1) return "Amanhã";
    return new Intl.DateTimeFormat("pt-BR", {
      weekday: "short", day: "2-digit", month: "2-digit"
    }).format(date);
  }

  function formatRange(program) {
    return formatTime(program.start) + "–" + formatTime(program.stop);
  }

  function renderMessage(status, title, description) {
    if (!guideContainer || !guideContainer.isConnected) return;
    guideContainer.innerHTML =
      '<div class="live-guide-header"><div><span class="live-guide-kicker">GUIA DE PROGRAMAÇÃO</span>' +
      '<strong>' + escapeHtml(activeChannel?.title || "Programação do canal") + '</strong></div>' +
      '<span class="live-guide-badge">' + escapeHtml(status) + '</span></div>' +
      '<div class="live-guide-message"><strong>' + escapeHtml(title) + '</strong><p>' +
      escapeHtml(description) + '</p></div>';
  }

  function renderGuide() {
    if (!guideContainer || !guideContainer.isConnected) return;
    if (!activeChannel) {
      guideContainer.innerHTML =
        '<div class="live-guide-header"><div><span class="live-guide-kicker">GUIA DE PROGRAMAÇÃO</span>' +
        '<strong>Consulte a programação do canal</strong></div><span class="live-guide-badge">EPG</span></div>' +
        '<div class="live-guide-message"><strong>Escolha um canal</strong><p>A programação atual e os próximos horários aparecerão aqui, sem interferir no player.</p></div>';
      return;
    }
    if (!activeMapping) {
      const pending = mapData?.unavailable?.[activeChannel.id];
      const notApplicable = pending?.status === "not-applicable";
      renderMessage(
        notApplicable ? "SEM GRADE LINEAR" : pending ? "EM VALIDAÇÃO" : "SEM EPG",
        notApplicable ? "Este canal não possui grade linear" : pending ? "Associação ainda não aprovada" : "Programação não disponível",
        pending?.reason || "Ainda não existe uma correspondência confiável para este canal. A transmissão continua funcionando normalmente."
      );
      return;
    }
    if (loading) {
      renderMessage("CARREGANDO", "Consultando a programação", "A grade será armazenada em cache para reduzir os próximos carregamentos.");
      return;
    }
    if (loadError) {
      renderMessage("INDISPONÍVEL", "Não foi possível consultar o EPG", loadError);
      return;
    }
    if (!activePrograms.length) {
      renderMessage("EPG DISPONÍVEL", "Grade ainda não publicada", "A fonte reconhece o canal, mas não publicou programas na janela consultada.");
      return;
    }

    const now = Date.now();
    const current = activePrograms.find(item => item.start <= now && item.stop > now) || null;
    const next = activePrograms.find(item => item.start > now) || null;
    const progress = current
      ? Math.max(0, Math.min(100, ((now - current.start) / (current.stop - current.start)) * 100))
      : 0;
    const todayKey = dayKey(now);
    const days = [...new Set(activePrograms.map(item => dayKey(item.start)))].sort();
    if (!days.includes(selectedDay)) selectedDay = days.includes(todayKey) ? todayKey : days[0];
    const dayPrograms = activePrograms.filter(item => dayKey(item.start) === selectedDay);
    const nowMarkup = current
      ? '<div class="live-guide-now"><div class="live-guide-program-heading"><span class="live-guide-onair">AGORA</span>' +
        '<time>' + escapeHtml(formatRange(current)) + '</time></div><h4>' + escapeHtml(current.title) + '</h4>' +
        (current.description ? '<p>' + escapeHtml(current.description) + '</p>' : '') +
        '<div class="live-guide-progress"><span style="width:' + progress.toFixed(2) + '%"></span></div></div>'
      : '<div class="live-guide-now live-guide-no-current"><span class="live-guide-onair">AGORA</span>' +
        '<h4>Sem programa previsto neste horário</h4><p>A fonte não informa uma atração em exibição neste momento.</p></div>';
    const nextMarkup = next
      ? '<div class="live-guide-next"><span>PRÓXIMO</span><strong>' + escapeHtml(next.title) +
        '</strong><time>' + escapeHtml(formatRange(next)) + '</time></div>'
      : '<div class="live-guide-next"><span>PRÓXIMO</span><strong>Não informado na grade disponível</strong></div>';
    const dayButtons = days.map(key =>
      '<button type="button" class="live-guide-day' + (key === selectedDay ? ' active' : '') +
      '" data-epg-day="' + key + '">' + escapeHtml(dayLabel(key, todayKey)) + '</button>'
    ).join("");
    const schedule = dayPrograms.map(item => {
      const isCurrent = item.start <= now && item.stop > now;
      return '<div class="live-guide-row' + (isCurrent ? ' current' : '') + '">' +
        '<time>' + escapeHtml(formatTime(item.start)) + '</time><div class="live-guide-row-copy">' +
        '<strong>' + escapeHtml(item.title) + '</strong>' +
        (item.subtitle ? '<small>' + escapeHtml(item.subtitle) + '</small>' : '') +
        '</div><span class="live-guide-row-state">' + (isCurrent ? "Agora" : escapeHtml(formatTime(item.stop))) + '</span></div>';
    }).join("");

    guideContainer.innerHTML =
      '<div class="live-guide-header"><div><span class="live-guide-kicker">GUIA DE PROGRAMAÇÃO</span>' +
      '<strong>' + escapeHtml(activeMapping.name || activeChannel.title) + '</strong></div>' +
      '<span class="live-guide-badge available">EPG DISPONÍVEL</span></div>' +
      '<div class="live-guide-highlights">' + nowMarkup + nextMarkup + '</div>' +
      '<div class="live-guide-schedule-head"><strong>Programação</strong><span>' + dayPrograms.length + ' programas</span></div>' +
      '<div class="live-guide-days">' + dayButtons + '</div>' +
      '<div class="live-guide-schedule">' + (schedule || '<p class="live-guide-empty-day">Nenhum programa publicado para esta data.</p>') + '</div>' +
      '<p class="live-guide-source">Fonte: EPG Brasil · horários no fuso local do navegador.</p>';

    guideContainer.querySelectorAll("[data-epg-day]").forEach(button => {
      button.addEventListener("click", () => {
        selectedDay = button.dataset.epgDay;
        renderGuide();
      });
    });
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
