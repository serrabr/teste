(() => {
  const ROOT = new URL("./catalog/", document.baseURI).href;
  const liveFile = "CanaisOn.m3u";
  let movieCatalogPromise = null;
  let movieHomePromise = null;
  let movieSortCache = new WeakMap();
  let seriesCatalogPromise = null;
  let movieMetaIndexPromise = null;
  let seriesMetaIndexPromise = null;

  const $ = s => document.querySelector(s);

  const HLS_SCRIPT_URL = "https://cdn.jsdelivr.net/npm/hls.js@1.7.5/dist/hls.min.js";
  let hlsLoadPromise = null;
  function ensureHls(){
    if(window.Hls)return Promise.resolve(window.Hls);
    if(!hlsLoadPromise){
      hlsLoadPromise=new Promise((resolve,reject)=>{
        const script=document.createElement("script");
        script.src=HLS_SCRIPT_URL;
        script.async=true;
        script.onload=()=>{
          if(window.Hls)resolve(window.Hls);
          else{hlsLoadPromise=null;reject(new Error("HLS.js não ficou disponível após o carregamento."));}
        };
        script.onerror=()=>{
          hlsLoadPromise=null;
          reject(new Error("Não foi possível carregar HLS.js."));
        };
        document.head.appendChild(script);
      });
    }
    return hlsLoadPromise;
  }

  const CACHE_DB_NAME = "filmy-catalog-cache";
  const CACHE_STORE = "assets";
  const CACHE_META_STORE = "assetMeta";
  const CACHE_MAX_BYTES = 32 * 1024 * 1024;
  let cacheVersion = "development";
  let cacheInitPromise = null;
  let cacheDbPromise = null;
  let cacheEvictionScheduled = false;
  let catalogWorker = null;
  let workerSequence = 0;
  const workerRequests = new Map();

  function openCatalogDB() {
    if (cacheDbPromise) return cacheDbPromise;
    cacheDbPromise = new Promise(resolve => {
      if (!("indexedDB" in window)) return resolve(null);
      const request = indexedDB.open(CACHE_DB_NAME, 2);
      request.onupgradeneeded = event => {
        const db = request.result;
        if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE, { keyPath: "key" });
        if (!db.objectStoreNames.contains(CACHE_META_STORE)) db.createObjectStore(CACHE_META_STORE, { keyPath: "key" });
        if (event.oldVersion === 1) request.transaction.objectStore(CACHE_STORE).clear();
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
    return cacheDbPromise;
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Falha no cache local."));
    });
  }

  async function initCatalogCache() {
    if (cacheInitPromise) return cacheInitPromise;
    cacheInitPromise = (async () => {
      const dbPromise = openCatalogDB();
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1500);
        try {
          const response = await fetch(ROOT + "version.txt", { cache: "no-store", signal: controller.signal });
          if (!response.ok) throw new Error("Versão do catálogo indisponível.");
          cacheVersion = (await response.text()).trim() || "development";
        } finally {
          clearTimeout(timeout);
        }
      } catch (error) {
        cacheVersion = "uncached-" + Date.now();
        console.warn("Versão do catálogo indisponível; evitando reutilizar cache local antigo.", error);
      }
      // A limpeza percorre somente metadados pequenos, nunca os textos dos arquivos.
      void dbPromise.then(db => {
        if (!db) return;
        setTimeout(() => {
          try {
            const cleanup = db.transaction([CACHE_STORE, CACHE_META_STORE], "readwrite");
            const assets = cleanup.objectStore(CACHE_STORE);
            const metadata = cleanup.objectStore(CACHE_META_STORE);
            const request = metadata.openCursor();
            request.onsuccess = () => {
              const cursor = request.result;
              if (!cursor) return;
              if (cursor.value.version !== cacheVersion) {
                assets.delete(cursor.primaryKey);
                cursor.delete();
              }
              cursor.continue();
            };
            request.onerror = () => console.warn("Não foi possível limpar versões antigas do cache.");
          } catch (error) {
            console.warn("Limpeza do cache local adiada.", error);
          }
        }, 5000);
      }).catch(error => console.warn("Cache local indisponível.", error));
    })();
    return cacheInitPromise;
  }

  function scheduleCatalogCacheEviction(db) {
    if (cacheEvictionScheduled) return;
    cacheEvictionScheduled = true;
    setTimeout(async () => {
      try {
        const read = db.transaction(CACHE_META_STORE, "readonly");
        const all = await requestResult(read.objectStore(CACHE_META_STORE).getAll());
        const current = all.filter(entry => entry.version === cacheVersion);
        let total = current.reduce((sum, entry) => sum + (entry.bytes || 0), 0);
        if (total <= CACHE_MAX_BYTES) return;
        const oldest = current.sort((a, b) => a.usedAt - b.usedAt);
        const cleanup = db.transaction([CACHE_STORE, CACHE_META_STORE], "readwrite");
        const assets = cleanup.objectStore(CACHE_STORE);
        const metadata = cleanup.objectStore(CACHE_META_STORE);
        for (const entry of oldest) {
          if (total <= CACHE_MAX_BYTES) break;
          assets.delete(entry.key);
          metadata.delete(entry.key);
          total -= entry.bytes || 0;
        }
      } catch (error) {
        console.warn("Não foi possível limitar o cache local.", error);
      } finally {
        cacheEvictionScheduled = false;
      }
    }, 1200);
  }

  async function saveCatalogCache(db, path, text) {
    try {
      const bytes = text.length * 2;
      if (!db || bytes > CACHE_MAX_BYTES) return;
      const key = cacheVersion + "|" + path;
      const tx = db.transaction([CACHE_STORE, CACHE_META_STORE], "readwrite");
      tx.objectStore(CACHE_STORE).put({ key, path, version: cacheVersion, text, bytes });
      tx.objectStore(CACHE_META_STORE).put({ key, path, version: cacheVersion, bytes, usedAt: Date.now() });
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      scheduleCatalogCacheEviction(db);
    } catch (error) {
      console.warn("Cache local indisponível; o catálogo continuará funcionando.", error);
    }
  }

  async function fetchCatalogNetworkText(path, options = {}, versioned = true) {
    const requestUrl = new URL(path, ROOT);
    if (versioned) requestUrl.searchParams.set("v", cacheVersion);
    const cacheMode = options.fresh ? "no-store" : versioned ? "force-cache" : "no-cache";
    const response = await fetch(requestUrl.href, { cache: cacheMode });
    if (!response.ok) throw new Error("Falha ao carregar " + path + " (" + response.status + ")");
    if (path.endsWith(".gz")) {
      if (typeof DecompressionStream === "undefined") throw new Error("Este navegador não oferece suporte à descompressão dos dados do catálogo.");
      return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).text();
    }
    return response.text();
  }

  async function fetchCatalogText(path, options = {}) {
    const initPromise = initCatalogCache();
    // A versão do cache pode ser consultada em paralelo com o primeiro arquivo.
    // Se demorar, faz a primeira leitura com revalidação HTTP e segue sem esperar.
    const versionReady = await Promise.race([
      initPromise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 120))
    ]);
    if (!versionReady) {
      const text = await fetchCatalogNetworkText(path, options, false);
      void initPromise.then(async () => {
        const lateDb = await openCatalogDB();
        if (lateDb) void saveCatalogCache(lateDb, path, text);
      });
      return text;
    }

    const dbPromise = openCatalogDB();
    const db = await Promise.race([
      dbPromise,
      new Promise(resolve => setTimeout(() => resolve(null), 300))
    ]);
    const key = cacheVersion + "|" + path;
    if (!options.fresh && db) {
      try {
        const tx = db.transaction(CACHE_STORE, "readonly");
        const record = await requestResult(tx.objectStore(CACHE_STORE).get(key));
        if (record && record.version === cacheVersion) {
          const touch = db.transaction(CACHE_META_STORE, "readwrite");
          touch.objectStore(CACHE_META_STORE).put({
            key, path, version: cacheVersion,
            bytes: record.bytes || record.text.length * 2,
            usedAt: Date.now()
          });
          return record.text;
        }
      } catch (error) {
        console.warn("Falha ao consultar cache; buscando o arquivo na rede.", error);
      }
    }
    const text = await fetchCatalogNetworkText(path, options, true);
    if (db) void saveCatalogCache(db, path, text);
    else void dbPromise.then(lateDb => { if (lateDb) void saveCatalogCache(lateDb, path, text); });
    return text;
  }

  function getCatalogWorker() {
    if (catalogWorker) return catalogWorker;
    try {
      catalogWorker = new Worker(new URL("./catalog-worker.js?v=20261227-movie-search1", document.baseURI));
      catalogWorker.onmessage = event => {
        const pending = workerRequests.get(event.data?.id);
        if (!pending) return;
        workerRequests.delete(event.data.id);
        if (event.data.error) pending.reject(new Error(event.data.error));
        else pending.resolve(event.data.result);
      };
      catalogWorker.onerror = () => {
        for (const pending of workerRequests.values()) pending.reject(new Error("Worker de catálogo indisponível."));
        workerRequests.clear();
        catalogWorker = null;
      };
    } catch (error) {
      console.warn("Worker indisponível; usando processamento alternativo.", error);
      catalogWorker = null;
    }
    return catalogWorker;
  }

  function runCatalogWorker(task, text, fallback) {
    const worker = getCatalogWorker();
    if (!worker) return Promise.resolve().then(fallback);
    const id = ++workerSequence;
    return new Promise((resolve, reject) => {
      workerRequests.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, task, text });
      } catch (error) {
        workerRequests.delete(id);
        Promise.resolve().then(fallback).then(resolve, reject);
      }
    });
  }

  function decodeCatalogField(value) {
    try { return decodeURIComponent(value || ""); }
    catch { return value || ""; }
  }

  function parseCatalogIndex(text, isSeries) {
    const items = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      const fields = line.split("\t").map(decodeCatalogField);
      if (isSeries) {
        const [id, title, logo, group, year, rating, shard, episodeCount] = fields;
        if (!id || !title) continue;
        items.push({ id, key:id, title, logo, group, m3uYear:year || "", rating, shard,
          episodeCount:Number(episodeCount) || 0, episodes:[], episodesLoaded:false });
      } else {
        const [id, title, logo, group, year, rating, genres, shard] = fields;
        if (!id || !title) continue;
        items.push({ id, key:id, title, logo, group, m3uYear:year || "", rating, genres,
          shard, detailsLoaded:false, alternatives:[] });
      }
    }
    return items;
  }

  function parseM3UAsync(text) {
    return runCatalogWorker("parseM3U", text, () => parseM3U(text));
  }

  function parseMetaAsync(text) {
    return runCatalogWorker("parseMeta", text, () => {
      const out = [];
      for (const line of text.split(/\r?\n/)) {
        const title = (line.match(/Titulo:\s*(.*?)\s*\|/) || [])[1];
        if (!title) continue;
        out.push({ title, entry:(line.match(/Entrada:\s*(.*)$/)||[])[1]||title,
          year:(title.match(/\((\d{4})\)/)||[])[1]||"",
          rating:(line.match(/Nota TMDB:\s*([\d.]+)/)||[])[1]||"",
          genres:(line.match(/Gêneros:\s*(.*?)\s*\|/)||[])[1]||"",
          synopsis:(line.match(/Sinopse:\s*(.*?)\s*\|\s*Entrada:/)||[])[1]||"",
          shard:(line.match(/Shard:\s*(\d+)/)||[])[1]||"" });
      }
      return out;
    });
  }

  const state = {view:"movies",liveCategory:"",liveUrl:"",liveTitle:"",movies:[],live:[],liveLoaded:false,episodes:[],seriesIndex:null,seriesIndexLoaded:false,seriesById:new Map(),seriesShardPromises:new Map(),seriesMetaLoaded:false,seriesLogos:new Map(),seriesLogosLoaded:false,sortedCache:{movies:null,series:null,live:null},movieMeta:new Map(),seriesMeta:new Map(),movieById:new Map(),movieShardPromises:new Map(),movieShardEntries:new Map(),metaShardPromises:new Map(),searchMetaPromises:new Map(),searchMetaLoaded:{movies:false,series:false},movieEvaluation:new Map(),seriesEvaluation:new Map(),seriesEvaluationLoaded:false,novelEvaluation:new Map(),novelEvaluationLoaded:false,movieTmdbMeta:{byTitle:new Map()},movieHome:null,movieCatalogLoaded:false,movieActiveItems:null,movieCategoryCache:new Map(),movieCategoryPromises:new Map(),movieSearchResults:null,movieSearchResultQuery:"",movieLaunches:[],movieLaunchesLoaded:false,active:null,query:"",sort:"az",page:1,pageSize:24,category:"",year:"",categoryView:"",loading:false};
  let searchTimer=null,movieSearchRequest=0;
  let heroItems=[];
  let heroIndex=0;
  let heroTimer=null;
  let heroView="";
  let heroPaused=false;
  let movieHeroTitles=[];
  let seriesHeroTitles=[];
  let novelHeroTitles=[];
  const norm = s => (s||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  const titleCollator = new Intl.Collator("pt-BR");
  function titleEditDistance(a,b){
    if(Math.abs(a.length-b.length)>2)return 3;
    let prev=Array.from({length:b.length+1},(_,i)=>i);
    for(let i=1;i<=a.length;i++){
      const row=[i];let min=i;
      for(let j=1;j<=b.length;j++){
        row[j]=Math.min(row[j-1]+1,prev[j]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1));
        min=Math.min(min,row[j]);
      }
      if(min>2)return 3;
      prev=row;
    }
    return prev[b.length];
  }
  function titleSearchScore(title,query){
    const q=norm(query),name=norm(title);
    if(!q)return 0;
    if(!name)return null;
    if(name===q)return 0;
    if(name.startsWith(q+" "))return 1;
    if(name.startsWith(q))return 2;
    const queryWords=q.split(" ").filter(Boolean),titleWords=name.split(" ").filter(Boolean);
    if(!queryWords.length||!titleWords.length)return null;
    let total=0;
    for(const word of queryWords){
      if(titleWords.includes(word)){total+=3;continue;}
      if(word.length<=3)return null;
      if(titleWords.some(candidate=>candidate.startsWith(word))){total+=4;continue;}
      if(name.includes(word)){total+=5;continue;}
      const limit=word.length>=8?2:1;
      if(titleWords.some(candidate=>titleEditDistance(word,candidate)<=limit)){total+=6;continue;}
      return null;
    }
    return total+10;
  }
  function titleMatchesSearch(title,query){
    return titleSearchScore(title,query)!==null;
  }
  const isSeriesView = (view=state.view) => view==="series" || view==="novelas";
  const isNovelCategory = item => {
    const category=norm(cleanCategory(item.group,true));
    return category.startsWith("novel") || ["mexicanas","indianas","portuguesas"].includes(category);
  };
  const seriesCategoryOrder = ["Netflix","Prime Video","Disney+","Max","Apple TV+","Globoplay","Paramount+","Discovery+","Animes","Universal+","Lionsgate+","AMC+","Claro Video","Pluto TV","DirecTV","SBT","Brasil Paralelo","Doramas","Infantil","Legendadas","Documentário","Outras Plataformas","Gerais","Séries","Especiais"];
  const seriesCategoryRank = new Map(seriesCategoryOrder.map((name,index)=>[norm(name),index]));
  const movieCategoryOrder = ["Lançamentos 2026","Mais Pedidos","Ação","Aventura","Ficção científica","Suspense","Terror","Comédia","Drama","Animação","Fantasia","Romance","Família","Nacionais","Documentário","Crime","Mistério","Guerra","Faroeste","Clássicos","Infantis","DC","Marvel","Harry Potter","ReelShort","Doramas Curtos","Cinema TV","Religiosos","Música","História","Coletâneas","Legendados","4K","Natal","Outros"];
  const movieCategoryRank = new Map(movieCategoryOrder.map((name,index)=>[norm(name),index]));
  const isSeriesNovel = item => isNovelCategory(item);
  const isTurkishCategory = item => norm(cleanCategory(item.group,true)).includes("turc");
  const visibleSeriesItems = items => state.view==="novelas"
    ? items.filter(item=>isNovelCategory(item)&&!isTurkishCategory(item))
    : items.filter(item=>!isTurkishCategory(item));
  const attr = (s,k) => {const m=s.match(new RegExp(k+'="([^"]*)"'));return m?m[1]:"";};
  const esc = s => String(s||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  function extractM3UYear(value){
    const match=String(value||"").match(/(?:^|[\s(\[\-–])((?:19|20)\d{2})(?:[)\]])?\s*$/);
    return match?match[1]:"";
  }
  function parseM3U(text){
    const lines=text.split(/\r?\n/),out=[];
    for(let i=0;i<lines.length;i++){
      if(!lines[i].startsWith("#EXTINF"))continue;
      const info=lines[i],url=(lines[i+1]||"").trim();if(!url||url.startsWith("#"))continue;
      const boundary=info.match(/^(.*")\s*,(.*)$/),comma=info.indexOf(","),tvgName=attr(info,"tvg-name"),group=attr(info,"group-title")||"Outros";
      const title=(boundary?boundary[2]:comma>=0?info.slice(comma+1):tvgName).trim();
      const m3uYear=extractM3UYear(tvgName)||extractM3UYear(title)||extractM3UYear(group.split("|").pop());
      out.push({title:title||tvgName||"Sem título",logo:attr(info,"tvg-logo"),group,id:attr(info,"tvg-id"),url,m3uYear,filmyId:attr(info,"filmy-id"),seriesKey:attr(info,"filmy-series")});
    }return out;
  }
  async function loadFile(path,signal){if(signal?.aborted)throw new DOMException("Abortado","AbortError");const text=await fetchCatalogText(path);if(signal?.aborted)throw new DOMException("Abortado","AbortError");return parseM3UAsync(text);}
  async function loadAllFiles(files,concurrency=3){
    const results=new Array(files.length);let next=0;
    async function worker(){while(true){const i=next++;if(i>=files.length)return;results[i]=await loadFile(files[i]);}}
    await Promise.all(Array.from({length:Math.min(concurrency,files.length)},worker));
    return results.flat();
  }
  async function loadMeta(path,map){
    try{
      const txt=await fetchCatalogText(path);
      const entries=await parseMetaAsync(txt);
      for(const entry of entries){
        const value={year:entry.year,rating:entry.rating,genres:entry.genres,synopsis:entry.synopsis,title:entry.title,entry:entry.entry,shard:entry.shard};
        map.set(norm(entry.entry),value);
        map.set(norm(entry.title.replace(/\s*\(\d{4}\)$/,"")),value);
      }
      return entries.length;
    }catch(e){console.warn("Metadados indisponíveis",e);return 0;}
  }
  function metadata(item,isSeries){const map=isSeries?state.seriesMeta:state.movieMeta;return map.get(norm(item.title))||map.get(norm(item.base||""))||{};}
  function attachMovieShardEntries(shard,entries){
    for(const entry of entries){
      const target=state.movieById.get(entry.filmyId);
      if(!target)continue;
      if(!target.url)target.url=entry.url;
      else if(entry.url&&entry.url!==target.url&&!target.alternatives.some(source=>source.url===entry.url)){
        target.alternatives.push({title:entry.title,url:entry.url,logo:entry.logo||"",group:entry.group||""});
      }
      target.detailsLoaded=!!target.url;
    }
    for(const movie of state.movieById.values()){
      if(String(movie.shard||"").padStart(4,"0")===shard)movie.detailsLoaded=!!movie.url;
    }
  }
  async function ensureMovieDetails(item){
    if(item.detailsLoaded&&item.url)return item;
    const shard=String(item.shard||"").padStart(4,"0");
    if(!shard)throw new Error("Lote de reprodução do filme não identificado.");
    if(!state.movieShardPromises.has(shard)){
      const promise=(async()=>{
        const text=await fetchCatalogText("movies/details-"+shard+".m3u.gz");
        const entries=await parseM3UAsync(text);
        state.movieShardEntries.set(shard,entries);
        attachMovieShardEntries(shard,entries);
      })();
      state.movieShardPromises.set(shard,promise);
    }
    try{
      await state.movieShardPromises.get(shard);
    }catch(error){
      state.movieShardPromises.delete(shard);
      throw error;
    }
    // A shard may have been fetched before this category was loaded. Reapply its
    // parsed entries so the newly indexed movie receives its URL and alternatives.
    const entries=state.movieShardEntries.get(shard);
    if(entries)attachMovieShardEntries(shard,entries);
    if(!item.url)throw new Error("Não foi possível localizar o link de reprodução deste filme.");
    return item;
  }

  async function ensureSeriesEpisodes(item){
    if(item.episodesLoaded)return item;
    const shard=String(item.shard||"").padStart(4,"0");
    if(!shard)throw new Error("Lote de episódios não identificado.");
    if(!state.seriesShardPromises.has(shard)){
      const promise=(async()=>{
        const text=await fetchCatalogText("series/details-"+shard+".m3u.gz");
        const entries=await parseM3UAsync(text);
        const loaded=new Set(),sequences=new Map();
        for(const entry of entries){
          const target=state.seriesById.get(entry.seriesKey);
          if(!target)continue;
          const match=entry.title.match(/^(.*?)\s+S(\d{1,2})E(\d{1,3})\b/i);
          const sequence=(sequences.get(entry.seriesKey)||0)+1;
          sequences.set(entry.seriesKey,sequence);
          const candidate={
            title:entry.title,url:entry.url,
            season:match?+match[2]:1,
            number:match?+match[3]:sequence,
            alternatives:[]
          };
          mergeSeriesEpisodes(target.episodes,[candidate]);
          loaded.add(entry.seriesKey);
        }
        loaded.forEach(id=>{
          const target=state.seriesById.get(id);
          if(target){target.episodesLoaded=true;target.episodes.sort((a,b)=>a.season-b.season||a.number-b.number);}
        });
      })();
      state.seriesShardPromises.set(shard,promise);
    }
    await state.seriesShardPromises.get(shard);
    if(!item.episodesLoaded)throw new Error("Não foi possível localizar os episódios desta série.");
    return item;
  }

  async function ensureSynopsis(item,isSeries){
    if(isSeries){
      if(seriesMetaIndexPromise)await seriesMetaIndexPromise;
    }else{
      if(!movieMetaIndexPromise)movieMetaIndexPromise=loadMeta("metadata/movies/index.txt.gz",state.movieMeta);
      await movieMetaIndexPromise;
    }
    let meta=metadata(item,isSeries);
    if(meta.synopsis||!meta.shard)return meta;
    const kind=isSeries?"series":"movies",key=kind+"|"+meta.shard;
    if(!state.metaShardPromises.has(key)){
      const promise=loadMeta("metadata/"+kind+"/details-"+String(meta.shard).padStart(4,"0")+".txt.gz",isSeries?state.seriesMeta:state.movieMeta);
      state.metaShardPromises.set(key,promise);
    }
    await state.metaShardPromises.get(key);
    return metadata(item,isSeries);
  }

  function ensureSearchMetadata(){
    if(!state.query||state.view==="live")return Promise.resolve();
    const isSeries=isSeriesView(),kind=isSeries?"series":"movies";
    if(state.searchMetaLoaded[kind])return Promise.resolve();
    if(!state.searchMetaPromises.has(kind)){
      const path=isSeries?"detalhes_series.txt.gz":"detalhes.txt.gz";
      const promise=loadMeta(path,isSeries?state.seriesMeta:state.movieMeta).then(()=>{
        state.searchMetaLoaded[kind]=true;
        if(state.query&&isSeriesView()===isSeries)render(true);
      });
      state.searchMetaPromises.set(kind,promise);
    }
    return state.searchMetaPromises.get(kind);
  }

  function evaluationKey(title){
    return norm(String(title||"").replace(/\s*\(\d{4}\)\s*$/,"").replace(/\s*,?\s*\d{4}\s*$/,""));
  }
  function movieEvaluationKey(title){
    return movieMatchKey(String(title||""));
  }
  async function loadMovieEvaluation(){
    try{
      const response=await fetch(ROOT+"Avalia%C3%A7%C3%A3o.txt",{cache:"no-store"});
      if(!response.ok)throw new Error("Arquivo Avaliação.txt indisponível");
      const text=(await response.text()).replace(/^\uFEFF/,"");
      const rank=new Map();
      let order=0;
      for(const rawLine of text.split(/\r?\n/)){
        const line=rawLine.trim();
        if(!line||/^ano\s+\d{4}\s*:/i.test(line))continue;
        const match=line.match(/^(.+?),\s*(\d{4})\s*$/);
        if(!match)continue;
        const title=match[1].trim();
        const year=Number(match[2]);
        const key=movieEvaluationKey(title);
        if(!key||!Number.isInteger(year)||rank.has(key))continue;
        rank.set(key,{order:++order,title,year});
      }
      if(!rank.size||![...rank.values()].some(entry=>entry.year===2026)){
        throw new Error("Nenhum título de 2026 foi reconhecido em Avaliação.txt");
      }
      state.movieEvaluation=rank;
      state.sortedCache.movies=null;
    }catch(error){
      console.warn("Lista de destaques dos filmes indisponível; mantendo o catálogo atual.",error);
      state.movieEvaluation=new Map();
    }
  }
  function parseMovieRankingText(text){
    const byTitle=new Map();
    for(const rawLine of text.split(/\r?\n/)){
      if(!rawLine)continue;
      const fields=rawLine.split("\t").map(decodeCatalogField);
      const [catalogTitle,tmdbTitle,releaseDate,rating]=fields;
      const year=String(releaseDate||"").slice(0,4);
      if(!/^\d{4}$/.test(year)||!rating)continue;
      const tmdb={year,rating};
      for(const title of new Set([catalogTitle,tmdbTitle])){
        const key=movieEvaluationKey(title);
        if(!key)continue;
        let years=byTitle.get(key);
        if(!years){years=new Map();byTitle.set(key,years);}
        if(!years.has(year))years.set(year,tmdb);
      }
    }
    if(!byTitle.size)throw new Error("Índice TMDB dos filmes indisponível ou vazio");
    return {byTitle};
  }
  async function loadMovieRanking(){
    try{
      const text=await fetchCatalogText("movies/ranking.txt.gz");
      const parsed=await runCatalogWorker("parseMovieRanking",text,()=>parseMovieRankingText(text));
      if(!parsed?.byTitle?.size)throw new Error("Índice TMDB dos filmes indisponível ou vazio");
      state.movieTmdbMeta=parsed;
    }catch(error){
      console.warn("Índice TMDB dos filmes indisponível; usando os metadados do catálogo.",error);
      state.movieTmdbMeta={byTitle:new Map()};
    }
    movieSortCache=new WeakMap();
  }
  function movieTmdbMetadata(item){
    const index=state.movieTmdbMeta?.byTitle;
    if(!index)return null;
    const year=String(item.m3uYear||extractM3UYear(item.title)||"");
    for(const title of [item.title,item.base]){
      const key=movieEvaluationKey(title);
      if(!key)continue;
      const versions=index.get(key);
      if(!versions)continue;
      if(year&&versions.has(year))return versions.get(year);
      if(versions.size===1)return versions.values().next().value;
    }
    return null;
  }
  async function loadMovieLaunches(){
    if(state.movieLaunchesLoaded)return;
    try{
      const response=await fetch(ROOT+"filmes_2026_lancamentos.txt");
      if(!response.ok)throw new Error("Arquivo filmes_2026_lancamentos.txt indisponível");
      const text=await response.text(),entries=[];
      for(const line of text.split(/\r?\n/)){
        const match=line.match(/^\s*\d+\.\s*(.+),\s*(20\d{2}),\s*(\d{2})\/(\d{2})\/(\d{4})\s*$/);
        if(!match)continue;
        const title=match[1].trim(),year=match[2];
        const date=match[5]+"-"+match[4]+"-"+match[3];
        entries.push({title,year,date,key:movieMatchKey(title)});
      }
      state.movieLaunches=entries;
    }catch(error){
      console.warn("Lista de lançamentos 2026 indisponível.",error);
      state.movieLaunches=[];
    }
    state.movieLaunchesLoaded=true;
  }
  function similarLaunchMovieTitle(a,b){
    const x=movieMatchKey(a),y=movieMatchKey(b);
    if(!x||!y)return false;
    if(x===y)return true;
    const numbers=value=>value.match(/\\d+/g)||[];
    const numsA=numbers(x),numsB=numbers(y);
    if(numsA.join("|")!==numsB.join("|"))return false;
    const ignored=new Set(["o","a","as","os","de","da","do","das","dos","e","na","no","nas","nos","um","uma"]);
    const A=new Set(x.split(" ").filter(token=>token&&!ignored.has(token)));
    const B=new Set(y.split(" ").filter(token=>token&&!ignored.has(token)));
    if(!A.size||!B.size)return false;
    const overlap=[...A].filter(token=>B.has(token)).length/Math.max(A.size,B.size);
    return overlap>=.8;
  }
  function applyMovieLaunches(items){
    if(!state.movieLaunches.length)return;
    const used=new Set();
    for(const entry of state.movieLaunches){
      const candidates=items.filter(item=>{
        const identity=item.id||item.key||item.title;
        if(used.has(identity))return false;
        const year=String(yearOf(item,false)||"");
        return (!year||year===entry.year)&&similarLaunchMovieTitle(item.title,entry.title);
      });
      if(!candidates.length)continue;
      candidates.sort((a,b)=>{
        const exactA=movieMatchKey(a.title)===entry.key?1:0;
        const exactB=movieMatchKey(b.title)===entry.key?1:0;
        return exactB-exactA;
      });
      const item=candidates[0];
      used.add(item.id||item.key||item.title);
      item.launch2026Date=entry.date;
      if(!yearOf(item,false))item.m3uYear=entry.year;
      item.group="Filmes | Lançamentos 2026";
    }
    for(const item of items){
      if(cleanCategory(item.group,false)==="Lançamentos")item.group="Filmes | Mais Pedidos";
    }
    state.sortedCache.movies=null;
    if(state.view==="movies")refreshHeroCarousel(true);
  }
  function movieEvaluationOf(item){
    const meta=metadata(item,false);
    const candidates=[item.title,item.base,meta.entry,meta.title];
    for(const title of candidates){
      const rank=state.movieEvaluation.get(movieEvaluationKey(title));
      if(rank)return rank;
    }
    return null;
  }
  async function loadSeriesEvaluation(){
    if(state.seriesEvaluationLoaded)return;
    try{
      const response=await fetch(ROOT+"avaliação%20series.txt");
      if(!response.ok)throw new Error("Arquivo avaliação series.txt indisponível");
      const text=await response.text(),rank=new Map();
      for(const line of text.split(/\r?\n/)){
        const match=line.match(/^\s*(\d+)\.\s*(.+),\s*(\d{4})\s*$/);
        if(!match)continue;
        const order=Number(match[1]),title=match[2].trim(),year=Number(match[3]);
        const key=evaluationKey(title);
        if(!key)continue;
        if(!rank.has(key))rank.set(key,[]);
        rank.get(key).push({year,order});
      }
      state.seriesEvaluation=rank;
    }catch(error){
      console.warn("Lista de avaliação das séries indisponível; mantendo ordenação atual.",error);
      state.seriesEvaluation=new Map();
    }
    state.seriesEvaluationLoaded=true;
  }
  async function loadNovelEvaluation(){
    if(state.novelEvaluationLoaded)return;
    try{
      const response=await fetch(ROOT+"novelas_mais_bem_avaliadas.txt");
      if(!response.ok)throw new Error("Arquivo novelas_mais_bem_avaliadas.txt indisponível");
      const text=await response.text(),rank=new Map();
      for(const line of text.split(/\r?\n/)){
        const match=line.match(/^\s*(\d+)\.\s*(.+?)(?:,\s*\d{4})?\s*$/);
        if(!match)continue;
        const order=Number(match[1]),title=match[2].trim();
        const key=evaluationKey(title);
        if(key&&!rank.has(key))rank.set(key,order);
      }
      state.novelEvaluation=rank;
    }catch(error){
      console.warn("Lista de novelas mais bem avaliadas indisponível; mantendo a ordenação atual.",error);
      state.novelEvaluation=new Map();
    }
    state.novelEvaluationLoaded=true;
    state.sortedCache.series=null;
  }
  function novelEvaluationOf(item){
    const meta=metadata(item,true);
    const candidates=[item.title,item.base,meta.entry,meta.title];
    for(const title of candidates){
      const order=state.novelEvaluation.get(evaluationKey(title));
      if(order!==undefined)return order;
    }
    return null;
  }
  function seriesEvaluationOf(item){
    const meta=metadata(item,true);
    const candidates=[item.title,item.base,meta.entry,meta.title];
    const year=Number(yearOf(item,true))||0;
    for(const title of candidates){
      const entries=state.seriesEvaluation.get(evaluationKey(title));
      if(entries&&entries.length){
        return entries.find(entry=>!year||entry.year===year)||entries[0];
      }
    }
    return null;
  }
  function poster(item){
    if(norm(cleanCategory(item.group,false))==="doramas curtos")return new URL("../dorama.png",ROOT).href;
    return item.logo||"https://image.tmdb.org/t/p/w500/8Gxv8gSFCU0XGDykEGv7zR1n2ua.jpg";
  }
  function yearOf(item,isSeries){
    if(!isSeries){const tmdb=movieTmdbMetadata(item);if(tmdb?.year)return tmdb.year;}
    return metadata(item,isSeries).year||item.m3uYear||extractM3UYear(item.title)||"";
  }
  function ratingOf(item,isSeries){
    if(!isSeries){const tmdb=movieTmdbMetadata(item);if(tmdb?.rating)return tmdb.rating;}
    return metadata(item,isSeries).rating||item.rating||"";
  }
  function cleanCategory(group,isSeries){
    const name=(group||"Outros").replace(/^(Filmes|Séries)\s*\|\s*/i,"").trim()||"Outros";
    const key=norm(name);
    if(isSeries){
      const seriesAliases=new Map([
        ["hbo max","Max"],
        ["amazon prime","Prime Video"],
        ["star+","Disney+"],
        ["hulu","Disney+"],
        ["funimation","Animes"],
        ["crunchyroll","Animes"],
        ["animes | a-z","Animes"],
        ["legendados","Gerais"],
        ["outras produtoras","Gerais"],
        ["outros","Gerais"],
        ["outras plataformas","Gerais"],
        ["infantil | bebes","Infantil"],
        ["infantil | 2 a 6 anos","Infantil"],
        ["infantil | 7 a 15 anos","Infantil"],
        ["desenhos | retro","Infantil"],
        ["especiais | futebol retro","Gerais"],
        ["especiais | karaoke","Gerais"],
        ["amc","Gerais"],
        ["documentario","Gerais"],
        ["pluto tv","Gerais"],
        ["universal","Gerais"],
        ["lionsgate","Gerais"],
        ["legendadas","Gerais"]
      ].map(([alias,category])=>[norm(alias),category]));
      return seriesAliases.get(key)||name;
    }
    const aliases=new Map([
      ["nacional","Nacionais"],
      ["especial de natal","Natal"],
      ["natalino","Natal"],
      ["fantasia e ficcao","Fantasia"],
      ["ficcao","Ficção científica"],
      ["thriller","Suspense"],
      ["mais buscados","Mais Pedidos"]
    ]);
    return aliases.get(key)||name;
  }
  let seriesLoadPromise=null;
  async function loadSeriesLogos(){
    if(state.seriesLogosLoaded)return;
    try{
      const response=await fetch(ROOT+"series_logos.txt");
      if(!response.ok)throw new Error("Arquivo series_logos.txt indisponível");
      const text=await response.text();
      for(const line of text.split(/\r?\n/)){
        const split=line.indexOf("\t");
        if(split<0)continue;
        const rawTitle=line.slice(0,split).replace(/^#+/,"").trim();
        const url=line.slice(split+1).trim();
        if(!rawTitle||!/^https?:\/\//i.test(url))continue;
        const base=rawTitle.replace(/\s+S\d{1,2}E\d{1,3}\b.*$/i,"").trim();
        const key=norm(base);
        if(key&&!state.seriesLogos.has(key))state.seriesLogos.set(key,url);
      }
    }catch(error){console.warn("Logos adicionais de séries indisponíveis; mantendo os logos atuais.",error);}
    state.seriesLogosLoaded=true;
  }
  function seriesLogoFor(title){return state.seriesLogos.get(norm(title))||"";}
  function mergeSeriesEpisodes(target,incoming){
    if(!target._episodeIndex)target._episodeIndex=new Map(target.map(existing=>[existing.season+":"+existing.number,existing]));
    for(const candidate of incoming){
      const key=candidate.season+":"+candidate.number,match=target._episodeIndex.get(key);
      if(!match){const episode={...candidate,alternatives:[]};target.push(episode);target._episodeIndex.set(key,episode);continue;}
      if(candidate.url===match.url)continue;
      if(!match.alternatives)match.alternatives=[];
      if(!match.alternatives.some(source=>source.url===candidate.url))match.alternatives.push({title:candidate.title,url:candidate.url});
      if(match.alternatives.length>19)match.alternatives.length=19;
    }
  }
  async function loadSeriesCatalog(token){
    if(state.seriesIndexLoaded)return state.seriesIndex;
    if(seriesCatalogPromise)return seriesCatalogPromise;
    seriesCatalogPromise=(async()=>{
      const text=await fetchCatalogText("series/index.txt");
      state.seriesIndex=parseCatalogIndex(text,true);
      state.seriesById=new Map(state.seriesIndex.map(item=>[item.id,item]));
      state.seriesIndexLoaded=true;
      state.sortedCache.series=null;
      if(isSeriesView()){
        populateFilters(visibleSeriesItems(state.seriesIndex),true);
        render();
        if(state.seriesIndex.length)refreshHeroCarousel(true);
      }

      // Metadados e listas auxiliares são carregados em paralelo.
      // A primeira tela já pode aparecer com o índice; após a conclusão,
      // fazemos apenas uma atualização consolidada, evitando reordenar e
      // remontar todo o catálogo separadamente para cada arquivo.
      seriesMetaIndexPromise=loadMeta("metadata/series/index.txt",state.seriesMeta).then(()=>{
        state.seriesMetaLoaded=true;
      });
      const evaluations=Promise.all([
        loadSeriesEvaluation(),
        loadNovelEvaluation(),
        loadSeriesHeroTitles(),
        loadNovelHeroTitles()
      ]);

      await Promise.all([seriesMetaIndexPromise,evaluations]);
      if(isSeriesView()){
        populateFilters(visibleSeriesItems(state.seriesIndex),true);
        state.sortedCache.series=null;
        render();
        refreshHeroCarousel(true);
      }
      return state.seriesIndex;
    })();
    try{return await seriesCatalogPromise;}
    finally{seriesCatalogPromise=null;}
  }
  function setHero(item,isSeries){
    if(!item)return;const meta=metadata(item,isSeries);
    const heroSynopsis=!isSeries&&item.synopsis?item.synopsis:meta.synopsis;
    $("#hero-poster").style.backgroundImage='url("'+(item.heroImage||poster(item))+'")';
    $("#hero-kicker").textContent=state.view==="novelas"?"NOVELA EM DESTAQUE":isSeries?"SÉRIE EM DESTAQUE":"FILME EM DESTAQUE";
    $("#hero-title").textContent=item.title;
    const y=yearOf(item,isSeries),r=ratingOf(item,isSeries);
    $("#hero-meta").innerHTML=[y,r?'<span class="rating">★ '+esc(r)+'</span>':""].filter(Boolean).join("<span>•</span>");
    $("#hero-description").textContent=heroSynopsis||"Explore o catálogo e descubra seu próximo título favorito.";
    if(!heroSynopsis&&!(item.homeOnly&&!isSeries))ensureSynopsis(item,isSeries).then(updated=>{if(heroItems[heroIndex]?.key===item.key)$("#hero-description").textContent=updated.synopsis||"Explore o catálogo e descubra seu próximo título favorito.";}).catch(()=>{});
    const heroPlay=$("#hero-play");
    heroPlay.hidden=false;
    heroPlay.removeAttribute("hidden");
    heroPlay.disabled=false;
    heroPlay.style.setProperty("display","inline-flex","important");
    heroPlay.style.setProperty("visibility","visible","important");
    heroPlay.style.setProperty("opacity","1","important");
    heroPlay.style.setProperty("background-color","#e9b84b","important");
    heroPlay.style.setProperty("color","#211d1d","important");
    heroPlay.style.setProperty("-webkit-text-fill-color","#211d1d","important");
    heroPlay.style.setProperty("border","1px solid #f6d47a","important");
    heroPlay.style.setProperty("box-shadow","0 4px 16px rgba(0,0,0,.32)","important");
    heroPlay.style.setProperty("filter","none","important");
    heroPlay.style.setProperty("pointer-events","auto","important");
    $("#hero-info").style.setProperty("display","inline-flex","important");
    $("#hero-play").onclick=()=>openItem(item,isSeries,!isSeries);$("#hero-info").onclick=()=>openItem(item,isSeries,false);
  }
  const movieHero2026Assets = new Set([
    "a-odisseia","all-wishes-come-true","backrooms","blades-of-the-guardians",
    "cara-de-um-focinho-de-outro","devoradores-de-estrelas","disclosure-day","goat",
    "heart-of-the-beast","homem-aranha-um-novo-dia","jogos-vorazes-amanhecer-na-colheita",
    "kung-fu-soccer","michael","minions-monsters","moana-live-action",
    "o-diabo-veste-prada-2","o-morro-dos-ventos-uivantes","obsession",
    "once-upon-a-time-in-the-middle-east","panico-7","pegasus-3","ramayana",
    "resident-evil","scare-out","star-wars-the-mandalorian-and-grogu",
    "super-mario-galaxy-o-filme","todo-mundo-em-panico-6","toy-story-5","verity"
  ]);
  function heroAssetSlug(title){
    return String(title||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");
  }
  async function loadHeroTitleList(path){
    const response=await fetch(new URL("./"+path,document.baseURI),{cache:"no-store"});
    if(!response.ok)throw new Error("Lista de destaque indisponível: "+path);
    const text=await response.text(),entries=[];
    for(const line of text.split(/\r?\n/)){
      const match=line.match(/^\s*(?:\d+\.\s*)?(.+?),\s*(\d{4})\s*$/);
      if(!match)continue;
      const title=match[1].trim(),year=Number(match[2]);
      if(title&&year)entries.push({title,year});
    }
    return entries;
  }
  async function loadSeriesHeroTitles(){
    try{seriesHeroTitles=await loadHeroTitleList("Logo%20Series%202026/Lista%20series.txt");}
    catch(error){seriesHeroTitles=[];console.warn("Lista de destaques de séries indisponível.",error);}
  }
  async function loadNovelHeroTitles(){
    try{novelHeroTitles=await loadHeroTitleList("Logo%20Novelas/Lista%20novelas.txt");}
    catch(error){novelHeroTitles=[];console.warn("Lista de destaques de novelas indisponível.",error);}
  }
  async function loadMovieHeroTitles(){
    try{
      const entries=await loadHeroTitleList("catalog/Avalia%C3%A7%C3%A3o.txt");
      movieHeroTitles=entries.filter(entry=>
        entry.year===2026&&movieHero2026Assets.has(heroAssetSlug(entry.title))
      );
    }catch(error){
      movieHeroTitles=[];
      console.warn("Lista de destaques de filmes indisponível.",error);
    }
  }
  function heroItemsFromTitleList(entries,items,folder,isSeries=true){
    const selected=[],used=new Set();
    const itemYear=item=>{
      const meta=metadata(item,isSeries);
      return Number(isSeries
        ?yearOf(item,true)
        :(meta.year||item.m3uYear||extractM3UYear(item.title)))||0;
    };
    for(const entry of entries){
      const expected=evaluationKey(entry.title);
      const candidates=items.filter(item=>{
        const identity=item.id||item.key||item.title;
        if(used.has(identity))return false;
        const meta=metadata(item,isSeries);
        const names=[item.title,item.base,meta.entry,meta.title].filter(Boolean);
        const titleMatches=names.some(name=>{
          const key=evaluationKey(name);
          return key===expected||similarMovieTitle(name,entry.title);
        });
        const catalogYear=itemYear(item);
        return titleMatches&&(isSeries||!catalogYear||catalogYear===entry.year);
      });
      if(!candidates.length)continue;
      candidates.sort((a,b)=>{
        const yearA=itemYear(a)===entry.year?1:0;
        const yearB=itemYear(b)===entry.year?1:0;
        const exactA=[a.title,a.base].some(name=>name&&evaluationKey(name)===expected)?1:0;
        const exactB=[b.title,b.base].some(name=>name&&evaluationKey(name)===expected)?1:0;
        return (exactB-exactA)||(yearB-yearA);
      });
      const item=candidates[0],identity=item.id||item.key||item.title;
      const slug=heroAssetSlug(entry.title);
      item.heroImage=new URL("./"+folder+"/"+slug+"_"+entry.year+"_3x1.jpg",document.baseURI).href;
      used.add(identity);
      selected.push(item);
    }
    return selected;
  }
  function heroItemsForView(){
    if(state.view==="movies"){
      const items=state.movieHome?.heroItems?.length
        ?state.movieHome.heroItems
        :(state.movieCatalogLoaded?state.movies:[]);
      return heroItemsFromTitleList(movieHeroTitles,items,"Logo%20Filmes%202026",false);
    }
    if(isSeriesView()){
      let items=visibleSeriesItems(state.seriesIndex||[]);
      items=state.view==="novelas"?items.filter(isNovelCategory):items.filter(item=>!isSeriesNovel(item));
      return state.view==="novelas"
        ?heroItemsFromTitleList(novelHeroTitles,items,"Logo%20Novelas")
        :heroItemsFromTitleList(seriesHeroTitles,items,"Logo%20Series%202026");
    }
    return [];
  }
  function renderHeroControls(){
    const root=$("#hero-carousel-controls");
    if(!root)return;
    if(heroItems.length<2){root.hidden=true;root.innerHTML="";return;}
    root.hidden=false;
    root.innerHTML='<button type="button" class="hero-carousel-arrow" data-hero-step="-1" aria-label="Destaque anterior">‹</button><div class="hero-carousel-dots" aria-label="Escolher destaque">'+heroItems.map((item,index)=>'<button type="button" class="hero-carousel-dot '+(index===heroIndex?"active":"")+'" data-hero-index="'+index+'" aria-label="Destaque '+(index+1)+'" aria-current="'+(index===heroIndex?"true":"false")+'"></button>').join("")+'</div><button type="button" class="hero-carousel-arrow" data-hero-step="1" aria-label="Próximo destaque">›</button>';
    root.querySelectorAll("[data-hero-step]").forEach(button=>button.addEventListener("click",()=>moveHero(Number(button.dataset.heroStep))));
    root.querySelectorAll("[data-hero-index]").forEach(button=>button.addEventListener("click",()=>showHero(Number(button.dataset.heroIndex))));
  }
  function showHero(index){
    if(!heroItems.length)return;
    heroIndex=(index+heroItems.length)%heroItems.length;
    setHero(heroItems[heroIndex],isSeriesView());
    renderHeroControls();
  }
  function moveHero(step){showHero(heroIndex+step);}
  function refreshHeroCarousel(reset=true){
    if(heroTimer){clearInterval(heroTimer);heroTimer=null;}
    if(state.view==="live")return;
    const next=heroItemsForView();
    if(reset||heroView!==state.view)heroIndex=0;
    heroView=state.view;
    heroItems=next;
    if(heroIndex>=heroItems.length)heroIndex=0;
    if(heroItems.length)showHero(heroIndex);
    else{
      $("#hero-poster").style.backgroundImage="none";
      $("#hero-kicker").textContent=state.view==="novelas"?"NOVELAS EM DESTAQUE":state.view==="series"?"SÉRIES EM DESTAQUE":"";
      $("#hero-title").textContent=state.view==="novelas"?"Novelas em destaque":state.view==="series"?"Séries em destaque":"";
      $("#hero-meta").textContent="";
      $("#hero-description").textContent="Os títulos em destaque desta página não foram encontrados no catálogo.";
      $("#hero-play").hidden=true;
      $("#hero-info").hidden=true;
      renderHeroControls();
    }
    if(heroItems.length>1){
      heroTimer=setInterval(()=>{if(!heroPaused&&!document.hidden)moveHero(1);},8000);
    }
  }
  function bindHeroCarousel(){
    const hero=$("#hero"),controls=$("#hero-carousel-controls");
    hero.addEventListener("mouseenter",()=>{heroPaused=true;});
    hero.addEventListener("mouseleave",()=>{heroPaused=false;});
    if(controls)controls.addEventListener("keydown",event=>{if(event.key==="ArrowLeft")moveHero(-1);if(event.key==="ArrowRight")moveHero(1);});
  }
  function makeCard(item,isSeries){
    const year=yearOf(item,isSeries),rating=ratingOf(item,isSeries),url=poster(item);
    const srcset=/image\.tmdb\.org\/t\/p\//i.test(url)
      ?url.replace(/\/t\/p\/[^/]+\//,"/t/p/w185/")+" 185w, "+url.replace(/\/t\/p\/[^/]+\//,"/t/p/w342/")+" 342w":"";
    return '<article class="media-card" data-key="'+esc(item.key||item.url)+'"><div class="poster-wrap"><img loading="lazy" decoding="async" fetchpriority="low" width="150" height="225" sizes="(max-width:600px) 32vw, (max-width:900px) 22vw, 160px" '+(srcset?'srcset="'+esc(srcset)+'" ':'')+'src="'+esc(url)+'" alt="'+esc(item.title)+'" onerror="this.onerror=null;this.removeAttribute(&quot;srcset&quot;);this.src=&quot;https://placehold.co/400x600/393130/eee?text=FILMY&quot;"></div><div class="card-title" title="'+esc(item.title)+'">'+esc(item.title)+'</div><div class="card-sub">'+(year?'<span>'+esc(year)+'</span>':"")+(rating?'<span class="rating">★ '+esc(rating)+'</span>':"")+'</div></article>';
  }
  function allItems(){return isSeriesView()?(state.seriesIndex||[]):state.view==="live"?state.live:state.movies;}
  function sortedItems(items,isSeries){
    const slot=state.view==="live"?"live":isSeries?"series":"movies",cached=state.sortedCache[slot];
    if(cached&&cached.source===items&&cached.sort===state.sort&&cached.view===state.view)return cached.items;

    if(isSeries){
      const novelMode=state.view==="novelas";
      const seriesMode=state.view==="series";
      const decorated=items.map(item=>{
        const meta=metadata(item,true);
        const itemYear=Number(meta.year||item.m3uYear||extractM3UYear(item.title))||0;
        let priority=null;

        if(novelMode&&state.novelEvaluation.size){
          for(const title of [item.title,item.base,meta.entry,meta.title]){
            const order=state.novelEvaluation.get(evaluationKey(title));
            if(order!==undefined){priority={order};break;}
          }
        }else if(seriesMode&&state.seriesEvaluation.size){
          for(const title of [item.title,item.base,meta.entry,meta.title]){
            const entries=state.seriesEvaluation.get(evaluationKey(title));
            if(entries&&entries.length){
              priority=entries.find(entry=>!itemYear||entry.year===itemYear)||entries[0];
              break;
            }
          }
        }

        return {
          item,
          priority,
          year:itemYear,
          rating:Number(meta.rating||item.rating)||0
        };
      });

      decorated.sort((a,b)=>{
        if(novelMode){
          if(a.priority&&b.priority)return a.priority.order-b.priority.order;
          if(a.priority)return -1;
          if(b.priority)return 1;
        }
        if(seriesMode){
          if(a.priority&&b.priority)return (b.priority.year-a.priority.year)||(a.priority.order-b.priority.order);
          if(a.priority)return -1;
          if(b.priority)return 1;
        }
        if(state.sort==="az")return titleCollator.compare(a.item.title,b.item.title);
        if(state.sort==="rating")return b.rating-a.rating;
        return (b.year-a.year)||titleCollator.compare(a.item.title,b.item.title);
      });

      const ordered=decorated.map(entry=>entry.item);
      state.sortedCache[slot]={source:items,sort:state.sort,view:state.view,items:ordered};
      return ordered;
    }

    const copy=items.slice();
    copy.sort((a,b)=>{
      if(state.sort==="az")return a.title.localeCompare(b.title,"pt-BR");
      if(state.sort==="rating")return (+ratingOf(b,isSeries)||0)-(+ratingOf(a,isSeries)||0);
      const diff=(+yearOf(b,isSeries)||0)-(+yearOf(a,isSeries)||0);
      return diff||a.title.localeCompare(b.title,"pt-BR");
    });
    state.sortedCache[slot]={source:items,sort:state.sort,view:state.view,items:copy};
    return copy;
  }
  function populateFilters(items,isSeries){
    if(state.view==="live"){state.category="";state.year="";return;}
    const categoryItems=state.view==="series"?items.filter(x=>!isSeriesNovel(x)&&!isTurkishCategory(x)):items.filter(x=>!isTurkishCategory(x));
    const categories=[...new Set(categoryItems.map(x=>cleanCategory(x.group,isSeries)))];
    const years=[...new Set(items.map(x=>yearOf(x,isSeries)).filter(Boolean))].sort((a,b)=>+b-+a);
    const cat=$("#category-filter"),yr=$("#year-filter");
    const oldCat=state.category,oldYear=state.year;
    cat.innerHTML='<option value="">Todas as categorias</option>'+categories.map(x=>'<option value="'+esc(x)+'">'+esc(x)+'</option>').join("");
    yr.innerHTML='<option value="">Todos os anos</option>'+years.map(x=>'<option value="'+esc(x)+'">'+esc(x)+'</option>').join("");
    cat.value=categories.includes(oldCat)?oldCat:"";yr.value=years.includes(oldYear)?oldYear:"";
    state.category=cat.value;state.year=yr.value;
  }
  function bindCards(root,items,isSeries){
    root.querySelectorAll(".media-card").forEach(card=>card.addEventListener("click",async()=>{
      try{
        let item=items.find(x=>(x.key||x.url)===card.dataset.key);
        if(!item)return;
        const viewAtClick=state.view;
        if(!isSeries&&item.homeOnly){
          $("#load-status").textContent="Preparando filme…";
          await loadMovieCategory(item.group);
          if(state.view!==viewAtClick)return;
          item=state.movieById.get(item.id);
          if(!item)throw new Error("Filme não encontrado no índice da categoria.");
        }
        if(state.view==="live")play(item.url,item.title);
        else await openItem(item,isSeries,false);
      }catch(error){
        $("#load-status").textContent="Não foi possível abrir este título. Tente novamente.";
        console.error(error);
      }
    }));
  }
  function numericPagination(totalPages){
    if(totalPages<=1)return "";
    const pages=[];
    if(totalPages<=9){for(let n=1;n<=totalPages;n++)pages.push(n);}
    else {
      const keep=new Set([1,2,totalPages-1,totalPages,state.page-2,state.page-1,state.page,state.page+1,state.page+2]);
      let previous=0;
      [...keep].filter(n=>n>=1&&n<=totalPages).sort((a,b)=>a-b).forEach(n=>{if(previous&&n-previous>1)pages.push("…");pages.push(n);previous=n;});
    }
    return '<nav class="pagination" aria-label="Paginação">'+pages.map(n=>n==="…"?'<span class="page-ellipsis">…</span>':'<button class="page-number '+(n===state.page?'active':'')+'" data-page="'+n+'" aria-current="'+(n===state.page?'page':'false')+'">'+n+'</button>').join("")+'</nav>';
  }
  function showGrid(items,isSeries){
    const root=$("#shelves"),pages=Math.max(1,Math.ceil(items.length/state.pageSize));
    state.page=Math.min(state.page,pages);
    const shown=items.slice((state.page-1)*state.pageSize,state.page*state.pageSize);
    root.innerHTML='<section class="shelf"><div class="card-row catalog-grid">'+shown.map(x=>makeCard(x,isSeries)).join("")+'</div></section>'+numericPagination(pages);
    bindCards(root,shown,isSeries);
    root.querySelectorAll("[data-page]").forEach(b=>b.addEventListener("click",()=>{
      state.page=+b.dataset.page;render();$(".content-area").scrollIntoView({behavior:"smooth",block:"start"});
    }));
  }
  let shelfRenderToken=0;
  function categoryShelfItems(items,category){
    // Nas prateleiras de filmes, exiba sempre o primeiro bloco já ordenado
    // por ano e nota TMDB. A rotação diária escondia os títulos prioritários.
    if(state.view!=="movies")return items.slice(0,8);
    if(category==="Lançamentos 2026")return items.slice(0,8);
    const batchSize=window.matchMedia("(max-width: 600px)").matches?6:8;
    return items.slice(0,batchSize);
  }
  function movieSortValues(item){
    let values=movieSortCache.get(item);
    if(values)return values;
    values={
      year:Number(yearOf(item,false))||0,
      rating:Number(ratingOf(item,false))||0,
      order:Number.isFinite(Number(item.catalogOrder))?Number(item.catalogOrder):Number.MAX_SAFE_INTEGER
    };
    movieSortCache.set(item,values);
    return values;
  }
  function sortMovieShelfItems(items){
    if(state.view!=="movies")return items;
    return items.map((item,index)=>({item,index,values:movieSortValues(item)}))
      .sort((a,b)=>
        (b.values.year-a.values.year)||
        (b.values.rating-a.values.rating)||
        (a.values.order-b.values.order)||
        (a.index-b.index)
      )
      .map(entry=>entry.item);
  }
  function showShelves(items,isSeries){
    const root=$("#shelves"),buckets=new Map(),token=++shelfRenderToken;
    if(isSeries&&state.view==="series")items=items.filter(x=>!isSeriesNovel(x));
    items.forEach(item=>{const name=cleanCategory(item.group,isSeries);if(!buckets.has(name))buckets.set(name,[]);buckets.get(name).push(item);});
    const categoryRank=state.view==="movies"?movieCategoryRank:(isSeries?seriesCategoryRank:null);
    const shelves=[...buckets.entries()].map((entry,position)=>({...{entry,position},rank:categoryRank?.get(norm(entry[0]))??Number.MAX_SAFE_INTEGER}));
    if(categoryRank)shelves.sort((a,b)=>a.rank-b.rank||a.position-b.position);
    const orderedShelves=shelves.map(item=>item.entry);let index=0;
    root.innerHTML="";
    function appendBatch(){
      if(token!==shelfRenderToken)return;
      const fragment=document.createDocumentFragment(),end=Math.min(index+3,orderedShelves.length);
      for(;index<end;index++){
        const [name,list]=orderedShelves[index];
        const orderedList=state.view==="movies"?sortMovieShelfItems(list):list;
        const visible=categoryShelfItems(orderedList,name),shelf=document.createElement("section");
        shelf.className="shelf category-shelf"+(state.view==="live"?" live-shelf":"");
        shelf.innerHTML='<div class="shelf-head"><div><h3 class="shelf-title">'+esc(name)+'</h3><span class="shelf-count">'+list.length+' títulos</span></div><button class="see-all" data-category="'+esc(name)+'">Ver todos <span>→</span></button></div><div class="card-row category-cards">'+visible.map(x=>makeCard(x,isSeries)).join("")+'</div>';
        fragment.appendChild(shelf);bindCards(shelf,visible,isSeries);
        shelf.querySelector(".see-all").addEventListener("click",()=>{
          state.category=name;state.categoryView=name;state.page=1;$("#category-filter").value=name;render(true);
        });
      }
      root.appendChild(fragment);
      if(index<orderedShelves.length)requestAnimationFrame(appendBatch);
    }
    appendBatch();
  }
  async function loadMovieHomeCatalog(){
    if(state.movieHome)return state.movieHome;
    if(movieHomePromise)return movieHomePromise;
    movieHomePromise=(async()=>{
      const text=await fetchCatalogText("movies/home.json.gz");
      const data=JSON.parse(text);
      const homeItems=new Map();
      const materialize=item=>{
        if(homeItems.has(item.id)){
          const existing=homeItems.get(item.id);
          if(item.synopsis&&!existing.synopsis)existing.synopsis=item.synopsis;
          return existing;
        }
        const value={...item,key:item.id,homeOnly:true,detailsLoaded:false,alternatives:[]};
        homeItems.set(item.id,value);
        return value;
      };
      state.movieHome={
        total:Number(data.total)||0,
        categories:Array.isArray(data.categories)?data.categories.map(category=>({
          name:category.name,count:Number(category.count)||0,file:category.file||""
        })):[],
        years:Array.isArray(data.years)?data.years:[],
        shelves:(data.shelves||[]).map(shelf=>({
          name:shelf.name,count:Number(shelf.count)||0,
          items:(shelf.items||[]).map(materialize)
        })),
        heroItems:(data.heroItems||[]).map(materialize)
      };
      return state.movieHome;
    })();
    try{return await movieHomePromise;}
    finally{movieHomePromise=null;}
  }
  async function loadMovieCategory(category){
    const categoryName=cleanCategory(category,false);
    const key=norm(categoryName);
    if(state.movieCatalogLoaded){
      return state.movies.filter(item=>norm(cleanCategory(item.group,false))===key);
    }
    const cached=state.movieCategoryCache.get(categoryName);
    if(cached)return cached;
    const pending=state.movieCategoryPromises.get(categoryName);
    if(pending)return pending;
    const definition=state.movieHome?.categories.find(item=>norm(item.name)===key);
    if(!definition?.file)throw new Error("Índice da categoria não encontrado: "+categoryName);
    const promise=(async()=>{
      const text=await fetchCatalogText("movies/categories/"+definition.file+".json.gz");
      const parsed=await runCatalogWorker("parseMovieCategory",text,()=>JSON.parse(text));
      if(!Array.isArray(parsed))throw new Error("Índice inválido para a categoria "+categoryName);
      const items=parsed.map((item,index)=>({
        ...item,key:item.id,homeOnly:false,detailsLoaded:false,
        alternatives:[],catalogOrder:Number.isFinite(Number(item.catalogOrder))?Number(item.catalogOrder):index
      }));
      for(const item of items)state.movieById.set(item.id,item);
      state.movieCategoryCache.set(categoryName,items);
      return items;
    })();
    state.movieCategoryPromises.set(categoryName,promise);
    try{return await promise;}
    finally{state.movieCategoryPromises.delete(categoryName);}
  }
  function populateMovieHomeFilters(){
    const home=state.movieHome;
    if(!home)return;
    const cat=$("#category-filter"),yr=$("#year-filter");
    const oldCat=state.category,oldYear=state.year;
    cat.innerHTML='<option value="">Todas as categorias</option>'+home.categories.map(item=>'<option value="'+esc(item.name)+'">'+esc(item.name)+'</option>').join("");
    yr.innerHTML='<option value="">Todos os anos</option>'+home.years.map(year=>'<option value="'+esc(year)+'">'+esc(year)+'</option>').join("");
    cat.value=home.categories.some(item=>item.name===oldCat)?oldCat:"";
    yr.value=home.years.includes(oldYear)?oldYear:"";
    state.category=cat.value;state.year=yr.value;
  }
  function showMovieHomeShelves(){
    const home=state.movieHome,root=$("#shelves"),token=++shelfRenderToken;
    if(!home){root.innerHTML="";return;}
    let index=0;
    root.innerHTML="";
    function appendBatch(){
      if(token!==shelfRenderToken)return;
      const fragment=document.createDocumentFragment(),end=Math.min(index+4,home.shelves.length);
      for(;index<end;index++){
        const shelfData=home.shelves[index],visible=categoryShelfItems(shelfData.items,shelfData.name);
        const shelf=document.createElement("section");
        shelf.className="shelf category-shelf";
        shelf.innerHTML='<div class="shelf-head"><div><h3 class="shelf-title">'+esc(shelfData.name)+'</h3><span class="shelf-count">'+shelfData.count+' títulos</span></div><button class="see-all" data-category="'+esc(shelfData.name)+'">Ver todos <span>→</span></button></div><div class="card-row category-cards">'+visible.map(item=>makeCard(item,false)).join("")+'</div>';
        fragment.appendChild(shelf);
        bindCards(shelf,visible,false);
        shelf.querySelector(".see-all").addEventListener("click",async()=>{
          state.category=shelfData.name;state.categoryView=shelfData.name;state.page=1;
          $("#category-filter").value=shelfData.name;
          $("#load-status").textContent="Carregando "+shelfData.name+"…";
          try{
            const items=await loadMovieCategory(shelfData.name);
            if(state.view!=="movies")return;
            state.movieActiveItems=items;
            populateMovieHomeFilters();
            render(true);
          }catch(error){
            $("#load-status").textContent="Não foi possível abrir esta categoria. Tente novamente.";
            console.error(error);
          }
        });
      }
      root.appendChild(fragment);
      if(index<home.shelves.length)requestAnimationFrame(appendBatch);
    }
    appendBatch();
  }
  async function loadMoviesCatalog(){
    if(state.movieCatalogLoaded)return state.movies;
    if(movieCatalogPromise)return movieCatalogPromise;
    movieCatalogPromise=(async()=>{
      const [text]=await Promise.all([
        fetchCatalogText("movies/index.txt.gz"),
        loadMovieRanking(),
        loadMovieLaunches()
      ]);
      state.movies=await runCatalogWorker("parseMovieIndex",text,()=>parseCatalogIndex(text,false));
      state.movies.forEach((item,index)=>{item.catalogOrder=index;});
      state.movieById=new Map(state.movies.map(item=>[item.id,item]));
      state.movieCatalogLoaded=true;
      state.movieActiveItems=null;
      state.movieCategoryCache.clear();
      applyMovieLaunches(state.movies);
      state.sortedCache.movies=null;
      return state.movies;
    })();
    try{return await movieCatalogPromise;}
    finally{movieCatalogPromise=null;}
  }

  async function findMovieSearchResults(query){
    const fallback=async()=>{
      const matches=[];
      for(let start=0;start<state.movies.length;start+=1200){
        const end=Math.min(start+1200,state.movies.length);
        for(let index=start;index<end;index++){
          const score=titleSearchScore(state.movies[index].title,query);
          if(score!==null)matches.push({index,score});
        }
        if(end<state.movies.length)await new Promise(resolve=>setTimeout(resolve,0));
      }
      matches.sort((a,b)=>a.score-b.score||a.index-b.index);
      return matches.map(entry=>entry.index);
    };
    let indices;
    try{
      indices=await runCatalogWorker("searchMovieTitles",query,fallback);
      if(!Array.isArray(indices))throw new Error("O índice de busca do Worker não está disponível.");
    }catch(error){
      console.warn("Busca em Worker indisponível; usando processamento em blocos.",error);
      indices=await fallback();
    }
    return indices.map(index=>state.movies[Number(index)]).filter(Boolean);
  }
  let liveHls=null,liveCheckTimer=null,liveAttempted=new Set(),liveQueue=[],liveIndex=-1,livePlaybackToken=0;
  function stopLiveSource(){
    clearTimeout(liveCheckTimer);liveCheckTimer=null;
    const video=$("#live-video");
    if(video){video.pause();video.removeAttribute("src");video.load();}
    if(liveHls){liveHls.destroy();liveHls=null;}
  }
  function liveStatus(message){const el=$("#live-player-title");if(el)el.textContent=message;}
  function liveTry(index,reset=false){
    if(!liveQueue.length)return;
    if(reset)liveAttempted.clear();
    if(index<0||index>=liveQueue.length||liveAttempted.size>=liveQueue.length){
      liveStatus("Não foi encontrado um canal disponível nesta lista.");
      $("#live-channel-position").textContent="Nenhum canal disponível";
      return;
    }
    liveIndex=index;
    const channel=liveQueue[index],video=$("#live-video"),token=++livePlaybackToken;
    const programOverlay=$("#live-video-program-overlay"),programName=$("#live-video-program-name");
    if(programName)programName.textContent="";
    if(programOverlay)programOverlay.hidden=true;
    let liveStarted=false;
    liveAttempted.add(index);state.liveUrl=channel.url;state.liveTitle=channel.title;
    window.FilmyEPG?.setChannel(channel);
    stopLiveSource();
    liveStatus(channel.title+" — conectando…");
    $("#live-channel-position").textContent=(index+1)+" de "+liveQueue.length;
    $("#live-previous").disabled=index<=0;
    $("#live-next").disabled=index>=liveQueue.length-1;
    const failed=()=>{
      if(token!==livePlaybackToken)return;
      clearTimeout(liveCheckTimer);
      liveStatus(channel.title+" indisponível. Tentando o próximo canal…");
      if(liveAttempted.size<liveQueue.length){
        let next=index+1;
        while(next<liveQueue.length&&liveAttempted.has(next))next++;
        if(next>=liveQueue.length)next=liveQueue.findIndex((_,i)=>!liveAttempted.has(i));
        if(next>=0)liveTry(next);
      }else liveStatus("Não foi encontrado um canal disponível nesta lista.");
    };
    video.onplaying=()=>{if(token!==livePlaybackToken)return;liveStarted=true;clearTimeout(liveCheckTimer);liveStatus(channel.title);};
    video.onerror=failed;
    const playNatively=()=>{
      if(token!==livePlaybackToken)return;
      video.src=proxiedMediaUrl(channel.url);video.load();video.play().catch(()=>{});
    };
    if(/\.m3u8(?:$|\?)/i.test(channel.url)){
      ensureHls().then(Hls=>{
        if(token!==livePlaybackToken)return;
        if(!Hls.isSupported()){playNatively();return;}
        liveHls=new Hls({manifestLoadingTimeOut:10000,levelLoadingTimeOut:10000});
        liveHls.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal)failed();});
        liveHls.loadSource(proxiedMediaUrl(channel.url));liveHls.attachMedia(video);
        liveHls.on(Hls.Events.MANIFEST_PARSED,()=>video.play().catch(()=>{}));
      }).catch(error=>{
        if(token!==livePlaybackToken)return;
        console.warn("HLS.js indisponível; tentando reprodução nativa.",error);
        playNatively();
      });
    }else{
      playNatively();
    }
    liveCheckTimer=setTimeout(()=>{if(token===livePlaybackToken&&!liveStarted)failed();},15000);
  }
  function liveMove(step){
    if(!liveQueue.length)return;
    const next=Math.max(0,Math.min(liveQueue.length-1,liveIndex+step));
    liveTry(next,true);
  }
  function renderLive(){
    const root=$("#shelves");
    const categories=[...new Set(state.live.map(x=>cleanCategory(x.group,false)))].sort((a,b)=>a.localeCompare(b,"pt-BR"));
    if(!state.liveCategory||!categories.includes(state.liveCategory))state.liveCategory=categories[0]||"";
    const channels=state.live.filter(x=>cleanCategory(x.group,false)===state.liveCategory);
    root.innerHTML='<div class="live-category-bar">'+categories.map(name=>'<button type="button" class="live-category '+(name===state.liveCategory?'active':'')+'" data-live-category="'+esc(name)+'">'+esc(name)+'</button>').join("")+'</div><section class="live-player-inline"><div class="live-player-heading"><span id="live-player-title">Escolha um canal para assistir</span><span class="live-channel-position" id="live-channel-position">Selecione um canal</span><span class="live-indicator">AO VIVO</span></div><div class="live-video-frame"><video id="live-video" controls playsinline></video><div class="live-video-program-overlay" id="live-video-program-overlay" hidden><span id="live-video-program-name"></span></div></div><div class="live-navigation"><button type="button" id="live-previous" class="episode-nav" disabled>‹ Canal anterior</button><div class="live-guide" id="live-guide" aria-live="polite"></div><button type="button" id="live-next" class="episode-nav" disabled>Próximo canal ›</button></div></section><div class="live-channel-grid">'+channels.map(x=>'<article class="media-card live-channel-card" data-live-url="'+esc(x.url)+'" data-live-title="'+esc(x.title)+'"><div class="poster-wrap"><img loading="lazy" decoding="async" src="'+esc(poster(x))+'" alt="'+esc(x.title)+'" onerror="this.style.visibility=\'hidden\'"></div><div class="card-title">'+esc(x.title)+'</div></article>').join("")+'</div>';
    window.FilmyEPG?.mount($("#live-guide"));
    if(state.liveUrl&&state.liveTitle){
      const idx=state.live.findIndex(x=>x.url===state.liveUrl);
      if(idx>=0){liveQueue=state.live;liveTry(idx,true);}
    }else{liveQueue=state.live;liveIndex=-1;}
    root.querySelectorAll("[data-live-category]").forEach(b=>b.addEventListener("click",()=>{state.liveCategory=b.dataset.liveCategory;renderLive();}));
    root.querySelectorAll("[data-live-url]").forEach(card=>card.addEventListener("click",()=>{
      liveQueue=state.live;const idx=liveQueue.findIndex(x=>x.url===card.dataset.liveUrl);liveTry(idx,true);
    }));
    $("#live-previous").onclick=()=>liveMove(-1);
    $("#live-next").onclick=()=>liveMove(1);

  }
  function render(resetPage){
    if(resetPage)state.page=1;
    renderContinueWatching();
    shelfRenderToken++;
    const isSeries=isSeriesView();
    if(state.view==="live"){renderLive();$("#section-title").textContent="Ao Vivo";$("#section-kicker").textContent="CANAIS DISPONÍVEIS";$("#result-count").textContent=state.live.length+" canais";$("#load-status").textContent="";return;}
    // A página inicial usa apenas o manifesto compacto com as primeiras
    // posições já ordenadas. O índice completo entra somente em buscas,
    // filtros, abertura de categoria ou reprodução.
    if(state.view==="movies"&&!state.movieCatalogLoaded&&!state.query&&!state.category&&!state.year&&!state.categoryView){
      $("#section-title").textContent="Filmes";
      $("#section-kicker").textContent="";
      $("#result-count").textContent=(state.movieHome?.total||0)+" títulos";
      $("#load-status").textContent="";
      $("#load-more")?.remove();
      showMovieHomeShelves();
      return;
    }
    let items=state.view==="movies"?(state.movieCatalogLoaded?state.movies.slice():(state.movieActiveItems||[]).slice()):sortedItems(allItems(),isSeries);
    if(state.view==="novelas")items=items.filter(x=>isNovelCategory(x)&&!isTurkishCategory(x));
    else if(isSeries&&state.view==="series")items=items.filter(x=>!isSeriesNovel(x)&&!isTurkishCategory(x));
    if(state.query){
      if(state.view==="movies"){
        items=state.movieSearchResultQuery===state.query&&Array.isArray(state.movieSearchResults)
          ?state.movieSearchResults.slice():[];
      }else{
        const query=state.query;
        items=items.map((item,index)=>({item,index,score:titleSearchScore(item.title,query)}))
          .filter(entry=>entry.score!==null)
          .sort((a,b)=>a.score-b.score||a.index-b.index)
          .map(entry=>entry.item);
      }
    }
    if(state.category)items=items.filter(x=>cleanCategory(x.group,isSeries)===state.category);
    if(state.year)items=items.filter(x=>yearOf(x,isSeries)===state.year);
    if(state.view==="movies"&&(state.category||state.categoryView||state.year)&&!state.query&&state.movieCatalogLoaded)items=sortMovieShelfItems(items);
    $("#section-title").textContent=state.categoryView?state.categoryView:state.query?"Resultados":state.view==="novelas"?"Novelas":state.view==="live"?"Ao Vivo":isSeries?"Séries":"Filmes";
    $("#section-kicker").textContent=state.categoryView?"CATÁLOGO DA CATEGORIA":state.query?"BUSCA NO CATÁLOGO":state.view==="live"?"CANAIS DISPONÍVEIS":"";
    $("#result-count").textContent=items.length+" títulos";
    $("#load-status").textContent="";
    $("#load-more")?.remove();
    if(state.view==="novelas"||state.categoryView||state.query||state.category||state.year)showGrid(items,isSeries);
    else showShelves(items,isSeries);
  }
  async function openItem(item,isSeries,playNow){
    const viewAtOpen=state.view;
    try{
      $("#load-status").textContent="Preparando detalhes…";
      if(!isSeries&&item.homeOnly){
        await loadMovieCategory(item.group);
        item=state.movieById.get(item.id);
        if(!item)throw new Error("Filme não encontrado no índice da categoria.");
      }
      if(isSeries)await ensureSeriesEpisodes(item);else await ensureMovieDetails(item);
      await ensureSynopsis(item,isSeries);
    }catch(error){
      $("#load-status").textContent="Não foi possível carregar os detalhes deste título. Tente novamente.";
      console.error(error);return;
    }
    if(state.view!==viewAtOpen)return;
    $("#load-status").textContent="";
    const meta=metadata(item,isSeries);
    const y=yearOf(item,isSeries),r=ratingOf(item,isSeries),detailParts=[];
    if(y)detailParts.push(esc(y));
    if(r)detailParts.push('<span class="rating">★ '+esc(r)+'/10</span>');
    if(meta.genres)detailParts.push(esc(meta.genres));
    if(isSeries){
      $("#series-page-title").textContent=item.title;
      $("#series-page-type").textContent=state.view==="novelas"?"FILMY • NOVELAS":"FILMY • SÉRIES";
      $("#series-page-poster").style.backgroundImage='url("'+poster(item)+'")';
      $("#series-page-meta").innerHTML=detailParts.join("<span>•</span>");
      $("#series-page-synopsis").textContent=meta.synopsis||"Sinopse não disponível.";
      const area=$("#series-page-episode-area");area.innerHTML="";
      const eps=item.episodes||[];
      if(!item.episodesSorted){eps.sort((a,b)=>a.season-b.season||a.number-b.number);item.episodesSorted=true;}
      const seasons=new Map();
      eps.forEach((ep,index)=>{ep._queueIndex=index;if(!seasons.has(ep.season))seasons.set(ep.season,[]);seasons.get(ep.season).push(ep);});
      const seasonEntries=[...seasons.entries()].sort((a,b)=>a[0]-b[0]);
      area.innerHTML='<section class="series-guide"><div class="series-guide-heading"><div><span class="guide-kicker">GUIA DE EPISÓDIOS</span><h3>Temporadas e episódios</h3></div><span class="guide-total">'+eps.length+' episódios</span></div><div class="series-guide-layout"><aside class="season-sidebar"><h4>Temporadas</h4><div class="series-season-list">'+seasonEntries.map(([season,list])=>'<button type="button" class="series-season-button" data-season="'+season+'">Temporada '+String(season).padStart(2,"0")+'<small>'+list.length+' episódios</small></button>').join("")+'</div></aside><div class="episodes-area"><div class="episodes-area-heading"><h4 id="series-episodes-heading">Episódios</h4><span id="series-episode-count"></span></div><div id="series-episode-list" class="series-episode-list"></div></div></div></section>';
      const renderSeason=season=>{
        const list=seasons.get(season)||[];
        $("#series-episodes-heading").textContent="Temporada "+String(season).padStart(2,"0");
        $("#series-episode-count").textContent=list.length+" episódios";
        area.querySelectorAll(".series-season-button").forEach(button=>button.classList.toggle("active",+button.dataset.season===season));
        const episodeList=$("#series-episode-list");
        episodeList.innerHTML=list.map(ep=>'<button type="button" class="series-episode" data-episode="'+ep._queueIndex+'"><span class="series-episode-info"><strong>'+esc(ep.title)+'</strong><small>Selecionar para assistir'+(ep.alternatives&&ep.alternatives.length?' · +'+ep.alternatives.length+' fontes':'')+'</small></span><span class="series-episode-number">E'+String(ep.number).padStart(2,"0")+'　▶</span></button>').join("");
        episodeList.querySelectorAll("[data-episode]").forEach(button=>button.addEventListener("click",()=>{const index=+button.dataset.episode;play(eps[index].url,eps[index].title,eps,index,eps[index].alternatives||[],episodeProgressContext(item,eps[index]));}));
      };
      area.querySelectorAll("[data-season]").forEach(button=>button.addEventListener("click",()=>renderSeason(+button.dataset.season)));
      if(seasonEntries.length)renderSeason(seasonEntries[0][0]);
      $("#detail-modal").classList.remove("open");
      $("#series-detail-view").hidden=false;
      $("#app-shell").classList.add("series-page-open");
      window.scrollTo({top:0,behavior:"auto"});
      if(playNow&&eps.length)play(eps[0].url,eps[0].title,eps,0,eps[0].alternatives||[],episodeProgressContext(item,eps[0]));
      return;
    }
    $("#detail-title").textContent=item.title;
    $("#detail-type").textContent="FILME";
    $("#detail-cover").style.backgroundImage='url("'+poster(item)+'")';
    $("#detail-meta").innerHTML=detailParts.join("<span>•</span>");
    $("#detail-synopsis").textContent=meta.synopsis||"Sinopse não disponível.";
    const watchButton=$("#detail-play");
    watchButton.hidden=false;
    watchButton.removeAttribute("hidden");
    watchButton.style.setProperty("display","inline-flex","important");
    watchButton.style.setProperty("visibility","visible","important");
    watchButton.style.setProperty("opacity","1","important");
    watchButton.style.setProperty("background-color","#e9b84b","important");
    watchButton.style.setProperty("color","#211d1d","important");
    watchButton.style.setProperty("border","1px solid #f6d47a","important");
    watchButton.style.setProperty("box-shadow","0 4px 16px rgba(0,0,0,.32)","important");
    watchButton.style.setProperty("filter","none","important");
    watchButton.style.setProperty("pointer-events","auto","important");
    watchButton.onclick=()=>play(item.url,item.title,null,-1,findMovieAlternatives(item),movieProgressContext(item,item.url));
    $("#detail-modal").classList.add("open");
    $("#detail-modal").setAttribute("aria-hidden","false");
    if(playNow){$("#detail-modal").classList.remove("open");play(item.url,item.title,null,-1,findMovieAlternatives(item),movieProgressContext(item,item.url));}
  }
  const RESUME_PROGRESS_KEY="filmy.continue-watching.v1";
  let activeProgress=null,resumeProgressItems=[],suppressResumeProgress=false;
  function readResumeProgress(){
    try{
      const value=JSON.parse(localStorage.getItem(RESUME_PROGRESS_KEY)||"[]");
      if(!Array.isArray(value))return [];
      const unique=[];
      for(const item of value){
        if(!item||typeof item!=="object"||!item.url)continue;
        const existingIndex=unique.findIndex(saved=>sameResumeGroup(saved,item));
        if(existingIndex<0)unique.push(item);
        else if((Number(item.updated)||0)>(Number(unique[existingIndex].updated)||0))unique[existingIndex]=item;
      }
      unique.sort((a,b)=>(Number(b.updated)||0)-(Number(a.updated)||0));
      if(unique.length!==value.length){
        try{localStorage.setItem(RESUME_PROGRESS_KEY,JSON.stringify(unique.slice(0,40)));}catch{}
      }
      return unique;
    }catch{return [];}
  }
  function writeResumeProgress(items){try{localStorage.setItem(RESUME_PROGRESS_KEY,JSON.stringify(items.slice(0,40)));}catch(error){console.warn("Não foi possível salvar o progresso:",error);}}
  function movieProgressContext(item,url){
    const title=String(item.title||"");
    const year=String(yearOf(item,false)||"");
    return {kind:"movies",title,movieTitle:title,movieKey:movieMatchKey(title)+"|"+year,url,logo:poster(item),year,seriesKey:"",season:0,episode:0};
  }
  function episodeProgressContext(series,ep){return {kind:state.view==="novelas"?"novelas":"series",title:ep.title,seriesTitle:series.title,seriesKey:norm(series.title),url:ep.url,logo:poster(series),season:ep.season,episode:ep.number};}
  function progressIdentity(item){
    if(item.kind==="movies"){
      const key=item.movieKey||movieMatchKey(item.movieTitle||item.title)+"|"+String(item.year||"");
      return "movies|"+(key||item.url);
    }
    return item.kind+"|"+item.seriesKey+"|"+item.season+"|"+item.episode;
  }
  function sameResumeGroup(a,b){
    if(!a||!b||a.kind!==b.kind)return false;
    if(a.kind==="movies"){
      const titleA=movieMatchKey(a.movieTitle||a.title),titleB=movieMatchKey(b.movieTitle||b.title);
      if(!titleA||!titleB)return a.url===b.url;
      const yearA=String(a.year||""),yearB=String(b.year||"");
      return titleA===titleB&&(!yearA||!yearB||yearA===yearB);
    }
    return !!a.seriesKey&&a.seriesKey===b.seriesKey;
  }
  function saveResumeProgress(force=false){
    const video=$("#video-player"),active=activeProgress;
    if(!active||suppressResumeProgress||!Number.isFinite(video.currentTime)||video.currentTime<3)return;
    const now=Date.now();if(!force&&now-(active.lastSaved||0)<6000)return;active.lastSaved=now;
    const items=readResumeProgress().filter(item=>!sameResumeGroup(item,active));
    if(Number.isFinite(video.duration)&&video.duration>0&&video.currentTime>=video.duration-20)writeResumeProgress(items);
    else{
      const historyEntry={...active,title:active.kind==="movies"?(active.movieTitle||active.title):active.title,
        position:video.currentTime,duration:Number.isFinite(video.duration)?video.duration:0,updated:now};
      items.unshift(historyEntry);writeResumeProgress(items);
    }
    renderContinueWatching();
  }
  function removeResumeProgress(active){
    if(!active)return;
    writeResumeProgress(readResumeProgress().filter(item=>!sameResumeGroup(item,active)));
    renderContinueWatching();
  }
  function clearResumeHistory(){
    if(!readResumeProgress().length)return;
    writeResumeProgress([]);
    suppressResumeProgress=!!activeProgress;
    renderContinueWatching();
  }
  function renderContinueWatching(){
    const section=$("#continue-section"),grid=$("#continue-grid");if(!section||!grid)return;
    if(state.view==="live"){section.hidden=true;return;}
    const items=readResumeProgress().filter(item=>item&&item.url&&item.position>0);
    grid.innerHTML="";section.hidden=items.length===0;
    const displayLimit=window.matchMedia("(max-width: 600px)").matches?3:8;
    items.slice(0,displayLimit).forEach(item=>{
      const wrapper=document.createElement("div");wrapper.className="continue-item";
      const card=document.createElement("button");card.type="button";card.className="continue-card";
      const img=document.createElement("img");img.loading="lazy";img.alt="Capa de "+(item.seriesTitle||item.title);img.src=item.logo||"https://image.tmdb.org/t/p/w500/8Gxv8gSFCU0XGDykEGv7zR1n2ua.jpg";
      const info=document.createElement("span");info.className="continue-info";
      const title=document.createElement("strong");title.textContent=item.seriesTitle||item.title;
      const meta=document.createElement("small");
      meta.textContent=item.kind==="movies"?"Filme · "+(item.duration>0?Math.ceil(Math.max(0,item.duration-item.position)/60)+" min restantes":"Continuar de onde parou"):(item.kind==="novelas"?"Novela":"Série")+" · Temporada "+item.season+" · Episódio "+item.episode;
      const track=document.createElement("span");track.className="continue-progress";
      const fill=document.createElement("i");fill.style.width=(item.duration>0?Math.min(100,item.position/item.duration*100):0)+"%";
      track.append(fill);info.append(title,meta,track);card.append(img,info);card.addEventListener("click",()=>resumeSavedItem(item));
      const remove=document.createElement("button");remove.type="button";remove.className="continue-remove";remove.textContent="×";remove.title="Remover da lista";remove.setAttribute("aria-label","Remover "+(item.seriesTitle||item.title)+" de Continuar assistindo");
      remove.addEventListener("click",event=>{event.stopPropagation();removeResumeProgress(item);});
      wrapper.append(card,remove);grid.append(wrapper);
    });
  }
  async function resumeSavedItem(record){
    const view=record.kind==="movies"?"movies":record.kind==="novelas"?"novelas":"series";
    await changeView(view);
    if(view!=="movies"&&!state.seriesIndexLoaded)await loadSeriesCatalog();
    if(record.kind==="movies"){
      await loadMoviesCatalog();
      const item=state.movies.find(candidate=>candidate.url===record.url)||state.movies.find(candidate=>norm(candidate.title)===norm(record.title));
      if(!item)return;
      await openItem(item,false,false);
      play(record.url,record.title,null,-1,findMovieAlternatives(item).filter(source=>source.url!==record.url),{...movieProgressContext(item,record.url)});
      return;
    }
    const item=(state.seriesIndex||[]).find(candidate=>norm(candidate.title)===record.seriesKey);
    if(!item)return;
    await openItem(item,true,false);
    const eps=item.episodes||[];
    if(!item.episodesSorted){eps.sort((a,b)=>a.season-b.season||a.number-b.number);item.episodesSorted=true;}
    const index=eps.findIndex(ep=>ep.season===record.season&&ep.number===record.episode);
    if(index<0)return;
    const episode=eps[index],sources=[{title:episode.title,url:episode.url},...(episode.alternatives||[])];
    const selected=sources.find(source=>source.url===record.url)||sources[0];
    play(selected.url,selected.title,eps,index,sources.filter(source=>source.url!==selected.url),episodeProgressContext(item,{...episode,title:selected.title,url:selected.url}));
  }
  let episodeQueue=null,episodeIndex=-1;
  let nextEpisodeTimer=null,nextEpisodeInterval=null,nextEpisodeRemaining=0;
  const AUTO_NEXT_KEY="filmy.player.auto-next.v1";
  let autoNextEnabled=true;
  try{autoNextEnabled=localStorage.getItem(AUTO_NEXT_KEY)!=="false";}catch{}
  const PLAYER_SPEED_KEY="filmy.player.speed.v1";
  let playerPlaybackRate=1;
  try{
    const savedRate=Number(localStorage.getItem(PLAYER_SPEED_KEY));
    if([0.5,0.75,1,1.25,1.5,1.75,2].includes(savedRate))playerPlaybackRate=savedRate;
  }catch{}
  function clearNextEpisodeCountdown(){
    if(nextEpisodeTimer!==null){clearTimeout(nextEpisodeTimer);nextEpisodeTimer=null;}
    if(nextEpisodeInterval!==null){clearInterval(nextEpisodeInterval);nextEpisodeInterval=null;}
    nextEpisodeRemaining=0;
    const overlay=$("#player-next-overlay");
    if(overlay)overlay.hidden=true;
  }
  function syncEpisodeNavigationControls(enabled){
    const cluster=$("#player-control-cluster");
    if(!cluster)return;
    let navigation=$("#player-episode-navigation");
    if(!enabled){
      navigation?.remove();
      return;
    }
    if(navigation)return;
    navigation=document.createElement("div");
    navigation.className="player-episode-navigation";
    navigation.id="player-episode-navigation";
    navigation.setAttribute("aria-label","Navegação de episódios");
    navigation.innerHTML='<button class="custom-control-button player-episode-skip" id="player-episode-previous" type="button" aria-label="Episódio anterior" title="Episódio anterior"><svg class="player-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 20 9 12l10-8v16Z" fill="currentColor" stroke="none"/><path d="M5 19V5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button><button class="custom-control-button player-episode-skip" id="player-episode-next" type="button" aria-label="Próximo episódio" title="Próximo episódio"><svg class="player-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 4 10 8-10 8V4Z" fill="currentColor" stroke="none"/><path d="M19 5v14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button>';
    const sources=$("#player-sources-toggle");
    if(sources?.parentElement===cluster)sources.insertAdjacentElement("afterend",navigation);
    else cluster.appendChild(navigation);
    $("#player-episode-previous").addEventListener("click",()=>{if(episodeIndex>0)moveEpisode(-1);revealControls(true);});
    $("#player-episode-next").addEventListener("click",()=>{if(Array.isArray(episodeQueue)&&episodeIndex<episodeQueue.length-1)moveEpisode(1);revealControls(true);});
  }
  function renderPlayerEpisodePanel(){
    const panel=$("#player-episode-panel"),toggle=$("#player-episodes-toggle");
    const seasonSelect=$("#player-episode-season"),list=$("#player-episode-list");
    if(!panel||!toggle||!seasonSelect||!list)return;
    const enabled=(activeProgress?.kind==="series"||activeProgress?.kind==="novelas")&&Array.isArray(episodeQueue)&&episodeQueue.length>0;
    // Os botões de episódio só são criados no DOM durante a reprodução de séries/novelas.
    $("#player-video-shell")?.classList.toggle("episode-content",enabled);
    syncEpisodeNavigationControls(enabled);
    const bottomPrevious=$("#player-episode-previous"),bottomNext=$("#player-episode-next");
    const playerEpisodeTitle=$("#player-video-top-title");
    const current=enabled?episodeQueue[episodeIndex]:null;
    toggle.hidden=!enabled;
    if(bottomPrevious){bottomPrevious.hidden=!enabled;bottomPrevious.disabled=!enabled||episodeIndex<=0;}
    if(bottomNext){bottomNext.hidden=!enabled;bottomNext.disabled=!enabled||episodeIndex>=episodeQueue.length-1;}
    if(playerEpisodeTitle){
      playerEpisodeTitle.hidden=!enabled;
      playerEpisodeTitle.textContent=enabled?(current?.title||activeProgress?.title||("Episódio "+(episodeIndex+1))):"";
    }
    if(!enabled){panel.hidden=true;return;}
    const seasons=[...new Set(episodeQueue.map(ep=>Number(ep.season)||1))].sort((a,b)=>a-b);
    const selectedSeason=Number(seasonSelect.value)||Number(current?.season)||seasons[0];
    seasonSelect.innerHTML=seasons.map(season=>'<option value="'+season+'">Temporada '+String(season).padStart(2,"0")+'</option>').join("");
    seasonSelect.value=String(seasons.includes(selectedSeason)?selectedSeason:(current?.season||seasons[0]));
    $("#player-episode-series-title").textContent=activeProgress?.seriesTitle||"Episódios";
    const seasonEpisodes=episodeQueue.map((ep,index)=>({...ep,_index:index})).filter(ep=>(Number(ep.season)||1)===Number(seasonSelect.value));
    list.innerHTML=seasonEpisodes.map(ep=>'<button type="button" class="player-episode-item'+(ep._index===episodeIndex?' active':'')+'" data-episode-index="'+ep._index+'"><span class="player-episode-item-number">E'+String(ep.number||ep._index+1).padStart(2,"0")+'</span><span class="player-episode-item-copy"><strong>'+esc(ep.title||("Episódio "+(ep._index+1)))+'</strong><small>'+(ep.alternatives?.length?ep.alternatives.length+" fontes disponíveis":"Episódio")+'</small></span><span class="player-episode-item-state">'+(ep._index===episodeIndex?"▶":"")+'</span></button>').join("");
    list.querySelectorAll("[data-episode-index]").forEach(button=>button.addEventListener("click",()=>{
      const index=Number(button.dataset.episodeIndex);
      if(Number.isInteger(index)&&index!==episodeIndex)moveEpisode(index,true);
      panel.hidden=true;
    }));
    const previous=$("#player-panel-previous"),next=$("#player-panel-next");
    if(previous)previous.disabled=episodeIndex<=0;
    if(next)next.disabled=episodeIndex>=episodeQueue.length-1;
    const autoToggle=$("#player-autonext-toggle");
    if(autoToggle)autoToggle.checked=autoNextEnabled;
    if(current)list.querySelector('.player-episode-item.active')?.scrollIntoView({block:"nearest"});
  }
  function updateEpisodeControls(){
    // A navegação anterior/próximo fica exclusivamente nos controles inferiores do player.
    renderPlayerEpisodePanel();
  }
  function offerNextEpisode(){
    if(!Array.isArray(episodeQueue)||episodeIndex<0||episodeIndex>=episodeQueue.length-1)return;
    const nextEpisode=episodeQueue[episodeIndex+1];
    const overlay=$("#player-next-overlay"),title=$("#player-next-title"),countdown=$("#player-next-countdown");
    if(!overlay||!title||!countdown)return;
    clearNextEpisodeCountdown();
    title.textContent=nextEpisode.title||"Próximo episódio";
    overlay.hidden=false;
    if(!autoNextEnabled){countdown.textContent="A reprodução automática está desativada.";return;}
    nextEpisodeRemaining=8;
    const update=()=>{countdown.textContent="Começando em "+nextEpisodeRemaining+" segundos";};
    update();
    nextEpisodeInterval=setInterval(()=>{
      nextEpisodeRemaining--;
      update();
      if(nextEpisodeRemaining<=0){
        clearNextEpisodeCountdown();
        moveEpisode(1);
      }
    },1000);
  }
  const DBONLINE_PLAYER_PROXY="https://dbonline-player.serrabrkalli.workers.dev";
  const ENCONTREAQUIX_PLAYER_PROXY="https://encontreaquix-player.serrabrkalli.workers.dev";
  const ZNEWLIVE_PLAYER_PROXY="https://znewlive-player.serrabrkalli.workers.dev";
  function proxiedMediaUrl(original){
    try{
      const source=new URL(original);
      if(source.protocol!=="http:")return original;
      if(source.hostname==="dbonline.tech-cdn.top"&&/^\/(?:movie|series)\//.test(source.pathname)){
        return DBONLINE_PLAYER_PROXY+source.pathname+source.search;
      }
      if(source.hostname==="feliznatalxp.live"){
        const isVod=/^\/(?:movie|series)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.(?:mp4|mkv)$/i.test(source.pathname);
        const isChannel=/^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[0-9]+\.ts$/i.test(source.pathname);
        if(isVod||isChannel)return ENCONTREAQUIX_PLAYER_PROXY+source.pathname+source.search;
      }
      if(source.hostname==="z.newlive.cfd"&&/^\/movie\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.(?:mp4|mkv|avi)$/i.test(source.pathname)){
        return ZNEWLIVE_PLAYER_PROXY+source.pathname+source.search;
      }
    }catch{}
    return original;
  }
  let hlsInstance=null,sourceAlternatives=[],sourceIndex=-1,sourceAttempted=new Set(),sourceTimer=null,sourceToken=0;
  let externalPlaybackTarget=null;
  let playerQualityLevels=[],playerQualitySelection=-1;

  function playerQualityInfo(level,index){
    if(!level)return null;
    let height=Math.round(Number(level.height)||0);
    if(height<=0){
      const named=String(level.name||"").match(/(\d{3,4})\s*p/i);
      if(named)height=Number(named[1]);
    }
    if(height<=0)return null;
    const bitrate=Math.max(0,Number(level.bitrate)||Number(level.averageBitrate)||0);
    return {index,height,label:height+"p",bitrate};
  }
  function collectPlayerQualityLevels(levels){
    const byHeight=new Map();
    (Array.isArray(levels)?levels:[]).forEach((level,index)=>{
      const info=playerQualityInfo(level,index);
      if(!info)return;
      const current=byHeight.get(info.height);
      if(!current||info.bitrate>current.bitrate)byHeight.set(info.height,info);
    });
    return [...byHeight.values()].sort((a,b)=>b.height-a.height||b.bitrate-a.bitrate);
  }
  function closePlayerQualityMenu(restoreFocus=false){
    const menu=$("#player-quality-menu"),toggle=$("#player-quality-toggle");
    if(menu)menu.hidden=true;
    if(toggle)toggle.setAttribute("aria-expanded","false");
    if(restoreFocus&&toggle&&!toggle.hidden)toggle.focus();
  }
  function clearPlayerQuality(){
    playerQualityLevels=[];
    playerQualitySelection=-1;
    const wrap=$("#player-quality-wrap"),toggle=$("#player-quality-toggle"),label=$("#player-quality-label"),menu=$("#player-quality-menu");
    if(wrap)wrap.hidden=true;
    if(toggle)toggle.setAttribute("aria-expanded","false");
    if(label)label.textContent="AUTO";
    if(menu){menu.hidden=true;menu.replaceChildren();}
  }
  function updatePlayerQualityBadge(levelIndex=null){
    const label=$("#player-quality-label");
    if(!label)return;
    if(playerQualitySelection>=0){
      const selected=playerQualityLevels.find(item=>item.index===playerQualitySelection);
      label.textContent=selected?selected.label.toUpperCase():"AUTO";
      return;
    }
    if(Number.isInteger(levelIndex)&&levelIndex>=0&&hlsInstance){
      const info=playerQualityInfo(hlsInstance.levels?.[levelIndex],levelIndex);
      label.textContent=info?info.label.toUpperCase():"AUTO";
    }else{
      label.textContent="AUTO";
    }
  }
  function renderPlayerQualityMenu(){
    const menu=$("#player-quality-menu");
    if(!menu)return;
    menu.replaceChildren();
    const choices=[{index:-1,label:"Automática",detail:"Ajuste adaptativo"},...playerQualityLevels.map(item=>({
      index:item.index,label:item.label,detail:item.bitrate?((item.bitrate/1000000).toFixed(1)+" Mbps"):""
    }))];
    choices.forEach(choice=>{
      const option=document.createElement("button");
      option.type="button";
      option.className="player-quality-option";
      option.setAttribute("role","menuitemradio");
      option.setAttribute("aria-checked",String(playerQualitySelection===choice.index));
      const name=document.createElement("span");
      name.className="player-quality-option-name";
      name.textContent=choice.label;
      const detail=document.createElement("span");
      detail.className="player-quality-option-detail";
      detail.textContent=choice.detail;
      const check=document.createElement("span");
      check.className="player-quality-option-check";
      check.setAttribute("aria-hidden","true");
      check.innerHTML='<svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      option.append(name,detail,check);
      option.addEventListener("click",()=>selectPlayerQuality(choice.index));
      menu.appendChild(option);
    });
  }
  function setPlayerQualityLevels(levels){
    playerQualityLevels=collectPlayerQualityLevels(levels);
    if(!playerQualityLevels.length){
      clearPlayerQuality();
      return;
    }
    playerQualitySelection=-1;
    const wrap=$("#player-quality-wrap");
    if(wrap)wrap.hidden=false;
    updatePlayerQualityBadge();
    renderPlayerQualityMenu();
  }
  function selectPlayerQuality(levelIndex){
    if(!hlsInstance)return;
    if(levelIndex!==-1&&!playerQualityLevels.some(item=>item.index===levelIndex))return;
    try{
      hlsInstance.currentLevel=levelIndex;
      playerQualitySelection=levelIndex;
      updatePlayerQualityBadge();
      renderPlayerQualityMenu();
      closePlayerQualityMenu(true);
    }catch(error){
      console.warn("Não foi possível alterar a qualidade do vídeo.",error);
      sourceStatus("Não foi possível alterar a qualidade desta transmissão.");
    }
  }

  function movieMatchKey(title){
    return norm(String(title||"")
      .replace(/\.(mp4|mkv|avi|mov)$/i,"")
      .replace(/\b(19|20)\d{2}\b/g," ")
      .replace(/\b(2160p|1080p|720p|480p|4k|uhd|web.?dl|bluray|brrip|hdtv)\b/gi," ")
      .replace(/\b(dublado|legendado|dual.?audio|nacional|completo)\b/gi," "));
  }
  function similarMovieTitle(a,b){
    const x=movieMatchKey(a),y=movieMatchKey(b);
    if(!x||!y)return false;
    if(x===y)return true;
    const A=new Set(x.split(" ").filter(Boolean)),B=new Set(y.split(" ").filter(Boolean));
    const intersection=[...A].filter(t=>B.has(t)).length;
    const overlap=intersection/Math.max(A.size,B.size);
    const shorter=Math.min(x.length,y.length),longer=Math.max(x.length,y.length);
    return overlap>=.82||(shorter>=8&&longer/shorter<=1.18&&overlap>=.7);
  }
  function deduplicateMovies(items){
    const unique=[],byKey=new Map();
    for(const movie of items){
      const titleKey=movieMatchKey(movie.title);
      if(!titleKey){unique.push({...movie,alternatives:[]});continue;}
      const year=String(yearOf(movie,false)||"");
      const key=titleKey+"|"+year;
      const existing=byKey.get(key);
      if(!existing){
        const primary={...movie,alternatives:[]};
        byKey.set(key,primary);unique.push(primary);continue;
      }
      if(movie.url&&movie.url!==existing.url&&!existing.alternatives.some(source=>source.url===movie.url)){
        existing.alternatives.push({title:movie.title,url:movie.url,logo:movie.logo||"",group:movie.group||""});
      }
      if(!existing.logo&&movie.logo)existing.logo=movie.logo;
    }
    return unique;
  }
  function findMovieAlternatives(item){
    if(!item)return [];
    // O índice compacto inicializa alternatives como []; só usar a lista local
    // quando ela realmente contém fontes carregadas do shard.
    if(Array.isArray(item.alternatives)&&item.alternatives.length)return item.alternatives;
    const knownMovies=[...state.movieById.values()];
    if(!knownMovies.length)return [];
    const yearA=yearOf(item,false);
    return knownMovies.filter(candidate=>{
      if(candidate===item||!candidate.url||candidate.url===item.url)return false;
      const yearB=yearOf(candidate,false);
      if(yearA&&yearB&&yearA!==yearB)return false;
      return similarMovieTitle(item.title,candidate.title);
    }).reduce((list,candidate)=>{
      if(!list.some(source=>source.url===candidate.url))list.push({
        title:candidate.title,url:candidate.url,logo:candidate.logo||"",group:candidate.group||""
      });
      return list;
    },[]);
  }
  function sourceStatus(message){
    const isEpisode=activeProgress?.kind==="series"||activeProgress?.kind==="novelas";
    const usesPanel=activeProgress?.kind==="movies"||(isEpisode&&sourceAlternatives.length>1);
    const target=usesPanel?$("#movie-source-status"):$("#source-status");
    if(target)target.textContent=message||"";
  }
  function renderMovieSourcePanel(){
    const panel=$("#movie-source-panel"),list=$("#movie-source-list"),button=$("#player-sources-toggle");
    if(!panel||!list||!button)return;
    const total=sourceAlternatives.length,isMovie=activeProgress?.kind==="movies",isEpisode=activeProgress?.kind==="series"||activeProgress?.kind==="novelas";
    const enabled=isMovie||isEpisode;
    button.hidden=!enabled||total<2;
    if(!enabled||total<2){panel.hidden=true;return;}
    const heading=panel.querySelector(".movie-source-panel-head strong");
    if(heading)heading.textContent=isEpisode?"Fontes deste episódio":"Fontes de reprodução";
    list.innerHTML=sourceAlternatives.map((item,index)=>{
      const active=index===sourceIndex,label=index===0?"Fonte principal":"Alternativa "+index;
      return '<button type="button" class="movie-source-option'+(active?' active':'')+'" data-source-index="'+index+'"'+(active?' aria-current="true"':'')+'><span class="movie-source-option-copy"><strong>'+label+'</strong><small>'+esc(item.title||"Versão disponível")+'</small></span><span class="movie-source-option-state">'+(active?'<span class="movie-source-active-dot"></span>Reproduzindo':'Escolher')+'</span></button>';
    }).join("");
    list.querySelectorAll("[data-source-index]").forEach(option=>option.addEventListener("click",()=>{
      const index=Number(option.dataset.sourceIndex);
      if(Number.isInteger(index)&&index!==sourceIndex){sourceAttempted.clear();tryMovieSource(index,false);}
    }));
  }
  function toggleMovieSourcePanel(force){
    const panel=$("#movie-source-panel"),button=$("#player-sources-toggle");
    if(!panel||!button||button.hidden)return;
    panel.hidden=typeof force==="boolean"?!force:!panel.hidden;
    button.setAttribute("aria-expanded",String(!panel.hidden));
    if(!panel.hidden)renderMovieSourcePanel();
  }
  function hideExternalPlayback(){
    const wrap=$("#external-play-wrap"),button=$("#external-play"),note=$("#external-play-note");
    if(wrap)wrap.hidden=true;
    if(button){button.hidden=true;button.onclick=null;}
    if(note)note.hidden=true;
  }
  function canOfferExternalEpisode(url,queue,index){
    const kind=activeProgress?.kind;
    const episode=Array.isArray(queue)&&index>=0&&index<queue.length?queue[index]:null;
    if(!/z\.newlive/i.test(String(url||""))||(kind!=="series"&&kind!=="novelas")||!episode)return false;
    const availableUrls=[String(episode.url||""),...(Array.isArray(episode.alternatives)?episode.alternatives.map(source=>String(source?.url||"")):[])];
    return availableUrls.includes(String(url||""));
  }
  function offerFailedEpisodeSource(queue,index){
    if(activeProgress?.kind!=="series"&&activeProgress?.kind!=="novelas")return false;
    const eligible=sourceAlternatives.filter(source=>canOfferExternalEpisode(source?.url,queue,index));
    if(!eligible.length)return false;
    const currentUrl=String(activeProgress?.url||"");
    const selected=eligible.find(source=>String(source.url||"")===currentUrl)||eligible[eligible.length-1];
    sourceStatus("O player interno não conseguiu iniciar as fontes deste episódio. Você pode tentar abrir a fonte Z.NEWLive diretamente.");
    offerExternalPlayback(selected.url,queue,index);
    return true;
  }
  function canOfferExternalMovie(url){
    if(activeProgress?.kind!=="movies"||state.view!=="movies"||sourceAlternatives.length!==0||!/z\.newlive/i.test(String(url||"")))return false;
    const movie=[...state.movieById.values()].find(item=>item.url===url);
    return !!movie&&findMovieAlternatives(movie).length===0;
  }
  function offerExternalPlayback(url,queue,index){
    const button=$("#external-play"),note=$("#external-play-note");
    if(!button)return;
    const isEpisode=canOfferExternalEpisode(url,queue,index);
    const isMovie=canOfferExternalMovie(url);
    if(!isEpisode&&!isMovie){hideExternalPlayback();return;}
    const wrap=$("#external-play-wrap"),message=$(".external-play-title");
    if(wrap)wrap.hidden=false;
    button.hidden=false;if(note)note.hidden=false;
    if(message)message.textContent=isMovie
      ?"O player não conseguiu reproduzir este filme internamente."
      :"O player não conseguiu reproduzir este episódio internamente.";
    button.onclick=()=>{
      const opened=window.open(url,"_blank");
      if(!opened)sourceStatus("O navegador bloqueou a janela. Permita pop-ups para este site nas configurações do navegador e clique novamente em “Assistir externamente”.");
      else{opened.opener=null;sourceStatus("O link original foi aberto em outra aba. Se não abrir, verifique o bloqueador de pop-ups.");}
    };
  }
  function playSingleEpisodeSource(url,queue,index){
    clearTimeout(sourceTimer);
    sourceToken++;
    const token=sourceToken,video=$("#video-player");
    hideExternalPlayback();
    video.onerror=()=>{
      if(token!==sourceToken)return;
      clearTimeout(sourceTimer);
      if(canOfferExternalEpisode(url,queue,index)){
        sourceStatus("Este episódio não iniciou no reprodutor interno. Você pode tentar abrir diretamente em outra aba.");
        offerExternalPlayback(url,queue,index);
      }
    };
    video.onplaying=()=>{
      if(token!==sourceToken)return;
      clearTimeout(sourceTimer);
      hideExternalPlayback();
    };
    if(canOfferExternalEpisode(url,queue,index)){
      sourceTimer=setTimeout(()=>{
        if(token!==sourceToken||!video.paused&&!video.error)return;
        sourceStatus("O episódio está demorando ou foi bloqueado. Tente assistir externamente em outra aba.");
        offerExternalPlayback(url,queue,index);
      },10000);
    }
    setVideoSource(url);
  }
  function playSingleMovieSource(url){
    clearTimeout(sourceTimer);
    sourceToken++;
    const token=sourceToken,video=$("#video-player");
    hideExternalPlayback();
    video.onerror=()=>{
      if(token!==sourceToken)return;
      clearTimeout(sourceTimer);
      if(canOfferExternalMovie(url)){
        sourceStatus("Este filme não iniciou no reprodutor interno. Você pode tentar abrir diretamente em outra aba.");
        offerExternalPlayback(url);
      }
    };
    video.onplaying=()=>{
      if(token!==sourceToken)return;
      clearTimeout(sourceTimer);
      hideExternalPlayback();
    };
    if(canOfferExternalMovie(url)){
      sourceTimer=setTimeout(()=>{
        if(token!==sourceToken||!video.paused&&!video.error)return;
        sourceStatus("O filme está demorando ou foi bloqueado. Tente assistir externamente em outra aba.");
        offerExternalPlayback(url);
      },10000);
    }
    setVideoSource(url);
  }
  function downloadExternalM3U(){
    if(!externalPlaybackTarget)return;
    const title=activeProgress?.title||$("#player-title")?.textContent||"Conteúdo";
    const available=Array.isArray(sourceAlternatives)&&sourceAlternatives.length
      ?sourceAlternatives
      :[{title,url:activeProgress?.url||""}];
    const preferred=sourceIndex>=0&&sourceIndex<available.length?sourceIndex:-1;
    const ordered=preferred>=0
      ?[available[preferred],...available.filter((_,index)=>index!==preferred)]
      :available;
    const seen=new Set(),sources=[];
    for(const source of ordered){
      const url=String(source?.url||"").trim();
      if(!url||seen.has(url))continue;
      try{
        const parsed=new URL(url);
        if(parsed.protocol!=="http:"&&parsed.protocol!=="https:")continue;
      }catch{continue;}
      seen.add(url);
      sources.push({title:String(source?.title||title).replace(/[\r\n]+/g," ").trim(),url});
    }
    if(!sources.length){
      const status=$("#external-playback-status");
      if(status)status.textContent="Não há endereço original válido para gerar a lista M3U.";
      return;
    }
    const cleanLabel=value=>String(value||"Conteúdo").replace(/[\r\n]+/g," ").replace(/,/g," ").trim();
    const lines=["#EXTM3U"];
    sources.forEach((source,index)=>{
      const label=cleanLabel(source.title||title);
      lines.push("#EXTINF:-1,"+(label||("Fonte "+(index+1))),source.url);
    });
    const blob=new Blob([lines.join("\r\n")+"\r\n"],{type:"audio/x-mpegurl;charset=utf-8"});
    const objectUrl=URL.createObjectURL(blob);
    const link=document.createElement("a");
    const filename=String(title).normalize("NFD").replace(/[\u0300-\u036f]/g,"")
      .toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,72)||"filmy";
    link.href=objectUrl;
    link.download=filename+".m3u";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(()=>URL.revokeObjectURL(objectUrl),1500);
    const status=$("#external-playback-status");
    if(status)status.textContent="Lista M3U gerada com "+sources.length+" fonte(s) original(is). Abra o arquivo no VLC.";
  }
  function updateExternalOpenControl(){
    const button=$("#player-external-open");
    if(!button)return;
    const kind=activeProgress?.kind;
    const supported=kind==="movies"||kind==="series"||kind==="novelas";
    const selected=sourceAlternatives[sourceIndex]||null;
    const originalUrl=String(activeProgress?.url||selected?.url||"").trim();
    externalPlaybackTarget=supported&&/^https?:\/\//i.test(originalUrl)?{
      kind,url:proxiedMediaUrl(originalUrl),title:activeProgress?.title||selected?.title||$("#player-title")?.textContent||"Conteúdo"
    }:null;
    button.hidden=!externalPlaybackTarget;
    button.setAttribute("aria-disabled",String(!externalPlaybackTarget));
    const panel=$("#external-playback-panel"),urlField=$("#external-playback-url");
    button.onclick=()=>{
      if(!externalPlaybackTarget)return;
      if(!panel||!urlField)return;
      urlField.value=externalPlaybackTarget.url;
      $("#external-playback-status").textContent="";
      panel.hidden=false;
      $("#external-playback-launch")?.focus();
    };
    const close=()=>{if(panel)panel.hidden=true;};
    const closeButton=$("#external-playback-close");
    if(closeButton)closeButton.onclick=close;
    const m3uButton=$("#external-playback-m3u");
    if(m3uButton)m3uButton.onclick=downloadExternalM3U;
    const launch=$("#external-playback-launch");
    if(launch)launch.onclick=()=>{
      if(!externalPlaybackTarget)return;
      const streamUrl=externalPlaybackTarget.url;
      const isIOS=/iPad|iPhone|iPod/.test(navigator.userAgent)||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1);
      const launchUrl=isIOS
        ?"vlc-x-callback://x-callback-url/stream?url="+encodeURIComponent(streamUrl)
        :"vlc://"+streamUrl;
      $("#external-playback-status").textContent="Solicitando abertura do VLC…";
      window.location.href=launchUrl;
      window.setTimeout(()=>{
        if(panel&&!panel.hidden){
          $("#external-playback-status").textContent="Se o VLC não abriu, use Copiar endereço e cole o link em Abrir fluxo de rede.";
        }
      },1200);
    };
    const copy=$("#external-playback-copy");
    if(copy)copy.onclick=async()=>{
      if(!externalPlaybackTarget)return;
      const value=externalPlaybackTarget.url;
      const status=$("#external-playback-status");
      try{
        if(navigator.clipboard&&window.isSecureContext){
          await navigator.clipboard.writeText(value);
        }else{
          const field=$("#external-playback-url");
          field.focus();field.select();field.setSelectionRange(0,value.length);
          if(!document.execCommand("copy"))throw new Error("copy failed");
        }
        if(status)status.textContent="Endereço copiado. Cole no aplicativo externo.";
      }catch{
        const field=$("#external-playback-url");
        if(field){field.focus();field.select();field.setSelectionRange(0,value.length);}
        if(status)status.textContent="Selecione e copie o endereço acima.";
      }
    };
  }
  function renderSourceControls(){
    updateExternalOpenControl();
    const box=$("#source-switcher");
    if(!box)return;
    const total=sourceAlternatives.length;
    if(activeProgress?.kind==="movies"||activeProgress?.kind==="series"||activeProgress?.kind==="novelas"){box.hidden=true;renderMovieSourcePanel();return;}
    const button=$("#player-sources-toggle"),panel=$("#movie-source-panel");
    if(button)button.hidden=true;if(panel)panel.hidden=true;
    box.hidden=total<2;
    if(total<2){sourceStatus("");return;}
    $("#source-position").textContent="Link "+(sourceIndex+1)+" de "+total;
    $("#source-previous").disabled=sourceIndex<=0;
    $("#source-next").disabled=sourceIndex>=total-1;
  }
  function nextForwardUntriedSource(){
    for(let index=sourceIndex+1;index<sourceAlternatives.length;index++){
      if(!sourceAttempted.has(index))return index;
    }
    return -1;
  }
  function tryMovieSource(index,automatic=false){
    if(index<0||index>=sourceAlternatives.length)return;
    clearTimeout(sourceTimer);
    hideExternalPlayback();
    sourceIndex=index;sourceAttempted.add(index);
    const item=sourceAlternatives[index],token=++sourceToken,video=$("#video-player");
    if(activeProgress){activeProgress.url=item.url;if(activeProgress.kind==="movies")activeProgress.title=item.title;}
    $("#player-title").textContent=(activeProgress?.kind==="series"||activeProgress?.kind==="novelas")?(activeProgress.title||item.title):item.title;
    renderSourceControls();
    sourceStatus(automatic?"Reconectando…":"Trocando fonte…");
    video.onerror=()=>{
      if(token!==sourceToken)return;
      clearTimeout(sourceTimer);
      const next=nextForwardUntriedSource();
      if(next>=0)tryMovieSource(next,true);
      else{
        if(!offerFailedEpisodeSource(episodeQueue,episodeIndex)){
          sourceStatus("Não foi possível reproduzir esta versão. Escolha outra fonte.");
          if(activeProgress?.kind==="movies"||activeProgress?.kind==="series"||activeProgress?.kind==="novelas")toggleMovieSourcePanel(true);
        }
      }
    };
    video.onplaying=()=>{
      if(token!==sourceToken)return;
      clearTimeout(sourceTimer);
      sourceStatus("");
      hideExternalPlayback();
    };
    sourceTimer=setTimeout(()=>{
      if(token!==sourceToken||!video.paused&&!video.error)return;
      const next=nextForwardUntriedSource();
      if(next>=0)tryMovieSource(next,true);
      else{
        if(!offerFailedEpisodeSource(episodeQueue,episodeIndex)){
          sourceStatus("Não foi possível iniciar esta versão. Escolha outra fonte.");
          if(activeProgress?.kind==="movies"||activeProgress?.kind==="series"||activeProgress?.kind==="novelas")toggleMovieSourcePanel(true);
        }
      }
    },12000);
    setVideoSource(item.url);
  }
  function setVideoSource(url,video=$("#video-player"),token=sourceToken){
    const v=video;
    if(hlsInstance){hlsInstance.destroy();hlsInstance=null;}
    clearPlayerQuality();
    const playNatively=()=>{
      if(token!==sourceToken)return;
      v.src=proxiedMediaUrl(url);v.load();v.play().catch(()=>{});
    };
    if(!/\.m3u8(?:$|\?)/i.test(url)){playNatively();return;}
    ensureHls().then(Hls=>{
      if(token!==sourceToken||v!==$("#video-player"))return;
      if(!Hls.isSupported()){playNatively();return;}
      const instance=new Hls();
      hlsInstance=instance;
      instance.on(Hls.Events.MANIFEST_PARSED,()=>{
        if(token!==sourceToken||hlsInstance!==instance)return;
        setPlayerQualityLevels(instance.levels);
        v.play().catch(()=>{});
      });
      instance.on(Hls.Events.LEVEL_SWITCHED,(_,data)=>{
        if(token!==sourceToken||hlsInstance!==instance||playerQualitySelection!==-1)return;
        updatePlayerQualityBadge(data?.level);
      });
      instance.loadSource(proxiedMediaUrl(url));
      instance.attachMedia(v);
    }).catch(error=>{
      if(token!==sourceToken)return;
      console.warn("HLS.js indisponível; tentando reprodução nativa.",error);
      clearPlayerQuality();
      playNatively();
    });
  }
  function play(url,title,queue=null,index=-1,alternatives=null,progressContext=null){
    clearNextEpisodeCountdown();
    const episodePanel=$("#player-episode-panel");
    if(episodePanel)episodePanel.hidden=true;
    suppressResumeProgress=false;
    clearTimeout(sourceTimer);sourceAlternatives=[];sourceAttempted.clear();sourceIndex=-1;sourceToken++;
    const episodePlayback=Array.isArray(queue)&&index>=0&&(progressContext?.kind==="series"||progressContext?.kind==="novelas"||state.view==="series"||state.view==="novelas");
    if(episodePlayback){episodeQueue=queue;episodeIndex=index;}
    else{episodeQueue=null;episodeIndex=-1;queue=null;index=-1;}
    $("#source-switcher").classList.toggle("episode-sources",episodePlayback);
    $("#movie-source-panel").hidden=true;$("#player-sources-toggle").hidden=true;
    $("#player-sources-toggle").setAttribute("aria-expanded","false");$("#movie-source-status").textContent="";
    activeProgress=progressContext?{...progressContext,url}:episodePlayback?{kind:state.view==="novelas"?"novelas":"series",title,url,seriesTitle:"",seriesKey:"",season:queue[index]?.season||0,episode:queue[index]?.number||0,logo:""}:{kind:"movies",title,url,logo:"",seriesKey:"",season:0,episode:0};
    $("#player-video-shell").classList.toggle("episode-content",episodePlayback&&
      (activeProgress.kind==="series"||activeProgress.kind==="novelas"));
    const video=$("#video-player");
    video.onloadedmetadata=()=>{
      const saved=readResumeProgress().find(item=>progressIdentity(item)===progressIdentity(activeProgress));
      if(saved&&saved.position>0&&saved.position<video.duration-20){video.currentTime=saved.position;sourceStatus("Retomando de "+Math.floor(saved.position/60)+" min.");}
    };
    video.ontimeupdate=()=>saveResumeProgress(false);
    video.onpause=()=>saveResumeProgress(true);
    video.onended=()=>{
      removeResumeProgress(activeProgress);
      offerNextEpisode();
    };
    $("#detail-modal").classList.remove("open");$("#player-title").textContent=title||"Reproduzindo";
    updateEpisodeControls();
    $("#player-modal").classList.add("open");$("#player-modal").setAttribute("aria-hidden","false");
    hideExternalPlayback();
    if(Array.isArray(alternatives)&&alternatives.length){
      sourceAlternatives=[{title,url},...alternatives];
      renderSourceControls();tryMovieSource(0,false);
    }else if(episodePlayback){
      renderSourceControls();sourceStatus("");
      playSingleEpisodeSource(url,queue,index);
    }else if(activeProgress?.kind==="movies"){
      renderSourceControls();sourceStatus("");
      playSingleMovieSource(url);
    }else{
      renderSourceControls();sourceStatus("");
      video.onerror=null;video.onplaying=null;
      setVideoSource(url);
    }
  }
  function moveEpisode(step,absolute=false){
    if(!episodeQueue)return;
    const nextIndex=absolute?Number(step):episodeIndex+step;
    if(!Number.isInteger(nextIndex)||nextIndex<0||nextIndex>=episodeQueue.length)return;
    clearNextEpisodeCountdown();
    suppressResumeProgress=false;
    const episode=episodeQueue[nextIndex];
    if(activeProgress&&activeProgress.kind!=="movies"){
      writeResumeProgress(readResumeProgress().filter(item=>!sameResumeGroup(item,activeProgress)));
      renderContinueWatching();
    }
    episodeIndex=nextIndex;
    if(activeProgress){const kind=activeProgress.kind,seriesTitle=activeProgress.seriesTitle;activeProgress={...activeProgress,title:episode.title,url:episode.url,season:episode.season,episode:episode.number,kind,seriesTitle,seriesKey:activeProgress.seriesKey,lastSaved:0};}
    $("#player-title").textContent=episode.title;
    const episodePanel=$("#player-episode-panel");
    const episodeSeason=$("#player-episode-season");
    if(episodeSeason)episodeSeason.value=String(Number(episode.season)||1);
    if(episodePanel&&!episodePanel.hidden)renderPlayerEpisodePanel();
    updateEpisodeControls();
    sourceAlternatives=[{title:episode.title,url:episode.url},...(episode.alternatives||[])];
    sourceAttempted.clear();sourceIndex=-1;
    if(sourceAlternatives.length>1){renderSourceControls();tryMovieSource(0,false);}
    else{sourceAlternatives=[];renderSourceControls();playSingleEpisodeSource(episode.url,episodeQueue,episodeIndex);}
  }
  function closePlayer(){
    clearTimeout(sourceTimer);sourceToken++;sourceAlternatives=[];sourceAttempted.clear();sourceIndex=-1;externalPlaybackTarget=null;
    const externalButton=$("#player-external-open");if(externalButton){externalButton.hidden=true;externalButton.onclick=null;}
    const externalPanel=$("#external-playback-panel");if(externalPanel)externalPanel.hidden=true;
    $("#movie-source-panel").hidden=true;$("#player-sources-toggle").hidden=true;$("#player-sources-toggle").setAttribute("aria-expanded","false");
    const v=$("#video-player"),modal=$("#player-modal"),shell=$("#player-video-shell"),fullscreenButton=$("#player-fullscreen");
    saveResumeProgress(true);
    clearNextEpisodeCountdown();
    const volumePopover=$("#player-volume-popover"),volumeToggle=$("#player-mute");
    if(volumePopover)volumePopover.hidden=true;
    if(volumeToggle)volumeToggle.setAttribute("aria-expanded","false");
    modal.classList.remove("is-mobile-expanded","player-ui-hidden");
    const episodePanel=$("#player-episode-panel");
    if(episodePanel)episodePanel.hidden=true;
    if(document.fullscreenElement===shell&&document.exitFullscreen)document.exitFullscreen().catch(()=>{});
    else if(document.webkitFullscreenElement===shell)document.webkitExitFullscreen?.();
    if(fullscreenButton){
      fullscreenButton.classList.remove("is-active");
      fullscreenButton.setAttribute("aria-label","Tela cheia");
      fullscreenButton.title="Tela cheia";
    }
    if(document.pictureInPictureElement===v&&document.exitPictureInPicture)document.exitPictureInPicture().catch(()=>{});
    v.pause();if(hlsInstance){hlsInstance.destroy();hlsInstance=null;}clearPlayerQuality();v.removeAttribute("src");v.load();
    v.onerror=null;v.onplaying=null;hideExternalPlayback();sourceStatus("");
    episodeQueue=null;episodeIndex=-1;activeProgress=null;$("#player-video-shell").classList.remove("episode-content");updateEpisodeControls();renderSourceControls();
    $("#player-modal").classList.remove("open");$("#player-modal").setAttribute("aria-hidden","true");
  }
  function formatPlayerTime(value){
    if(!Number.isFinite(value)||value<0)return "0:00";
    const total=Math.floor(value),seconds=String(total%60).padStart(2,"0");
    const minutes=Math.floor(total/60);
    return minutes>=60
      ?Math.floor(minutes/60)+":"+String(minutes%60).padStart(2,"0")+":"+seconds
      :minutes+":"+seconds;
  }
  function bindCustomPlayerControls(){
    const video=$("#video-player");
    const playButton=$("#player-play-pause");
    const progress=$("#player-progress");
    const currentTime=$("#player-current-time");
    const duration=$("#player-duration");
    const muteButton=$("#player-mute");
    const volume=$("#player-volume");
    const volumePopover=$("#player-volume-popover");
    const volumeMuteAction=$("#player-volume-mute");
    const volumeWrap=$("#player-volume-wrap");
    const qualityToggle=$("#player-quality-toggle");
    const qualityMenu=$("#player-quality-menu");
    const speedToggle=$("#player-speed-toggle");
    const speedMenu=$("#player-speed-menu");
    const episodeToggle=$("#player-episodes-toggle");
    const episodePanel=$("#player-episode-panel");
    const episodeSeason=$("#player-episode-season");
    const pipButton=$("#player-pip");
    const fullscreenButton=$("#player-fullscreen");
    const videoShell=$("#player-video-shell");
    if(!video||!playButton||!progress||!currentTime||!duration||!muteButton||!volume)return;

    video.controls=false;
    if(!videoShell)return;
    const playerModal=$("#player-modal");
    const isNativeFullscreen=()=>document.fullscreenElement===videoShell||
      document.webkitFullscreenElement===videoShell;
    const isFullscreen=()=>isNativeFullscreen()||playerModal.classList.contains("is-mobile-expanded");
    let controlsHideTimer=null;
    const clearControlsHide=()=>{
      if(controlsHideTimer!==null){
        clearTimeout(controlsHideTimer);
        controlsHideTimer=null;
      }
    };
    const revealControls=(autoHide=false)=>{
      videoShell.classList.remove("controls-hidden");
      playerModal.classList.remove("player-ui-hidden");
      clearControlsHide();
      if(autoHide&&!video.paused&&!video.ended){
        controlsHideTimer=setTimeout(()=>{
          controlsHideTimer=null;
          if(video.paused||video.ended)return;
          if((qualityMenu&&!qualityMenu.hidden)||(speedMenu&&!speedMenu.hidden)||(episodePanel&&!episodePanel.hidden)||(volumePopover&&!volumePopover.hidden))return;
          if(isFullscreen())playerModal.classList.add("player-ui-hidden");
          else videoShell.classList.add("controls-hidden");
        },2800);
      }
    };
    videoShell.addEventListener("pointermove",()=>revealControls(true),{passive:true});
    videoShell.addEventListener("pointerdown",()=>revealControls(false),{passive:true});
    videoShell.addEventListener("focusin",()=>revealControls(false));
    playerModal.addEventListener("pointermove",()=>{
      if(isFullscreen())revealControls(true);
    },{passive:true});
    playerModal.addEventListener("pointerdown",()=>{
      if(isFullscreen())revealControls(true);
    },{passive:true});
    playerModal.addEventListener("touchstart",()=>{
      if(isFullscreen())revealControls(true);
    },{passive:true});
    playerModal.addEventListener("touchmove",()=>{
      if(isFullscreen())revealControls(true);
    },{passive:true});
    video.addEventListener("play",()=>revealControls(true));
    video.addEventListener("pause",()=>revealControls(false));
    video.addEventListener("ended",()=>revealControls(false));
    video.addEventListener("click",()=>{
      if(video.paused){
        video.play().catch(error=>{
          console.warn("Não foi possível iniciar a reprodução pelo vídeo.",error);
          sourceStatus("Não foi possível iniciar a reprodução. Tente novamente.");
        });
      }else video.pause();
    });
    let seeking=false;
    const updateControls=()=>{
      const total=Number.isFinite(video.duration)&&video.duration>0?video.duration:0;
      const current=Number.isFinite(video.currentTime)&&video.currentTime>0?video.currentTime:0;
      currentTime.textContent=formatPlayerTime(current);
      duration.textContent=total?formatPlayerTime(total):"0:00";
      progress.disabled=!total;
      progress.max=total||100;
      if(!seeking)progress.value=total?Math.min(current,total):0;
      const percentage=total?Math.min(100,current/total*100):0;
      progress.style.setProperty("--progress",percentage+"%");
      playButton.classList.toggle("is-playing",!video.paused);
      playButton.setAttribute("aria-label",video.paused?"Reproduzir":"Pausar");
      playButton.title=video.paused?"Reproduzir":"Pausar";
      const muted=video.muted||video.volume===0;
      muteButton.classList.toggle("is-muted",muted);
      muteButton.setAttribute("aria-label","Opções de volume");
      muteButton.title="Opções de volume";
      if(volumeMuteAction)volumeMuteAction.textContent=muted?"Ativar som":"Silenciar";
      if(document.activeElement!==volume)volume.value=String(video.muted?0:video.volume);
    };
    const closeVolumePopover=()=>{
      if(volumePopover)volumePopover.hidden=true;
      if(muteButton)muteButton.setAttribute("aria-expanded","false");
    };
    const openVolumePopover=()=>{
      if(!volumePopover||!muteButton)return;
      const opening=volumePopover.hidden;
      if(opening){
        closePlayerQualityMenu();
        closeSpeedMenu();
        if(episodePanel)episodePanel.hidden=true;
      }
      volumePopover.hidden=!opening;
      muteButton.setAttribute("aria-expanded",String(opening));
      if(opening)revealControls(false);
      else revealControls(true);
    };
    const seekBy=seconds=>{
      if(!Number.isFinite(video.duration)||video.duration<=0)return;
      video.currentTime=Math.max(0,Math.min(video.duration,(video.currentTime||0)+seconds));
      updateControls();
    };

    playButton.addEventListener("click",()=>{
      if(video.paused)video.play().catch(error=>{
        console.warn("Não foi possível iniciar a reprodução pelo controle personalizado.",error);
        sourceStatus("Não foi possível iniciar a reprodução. Tente novamente.");
      });
      else video.pause();
    });
    $("#player-seek-back").addEventListener("click",()=>seekBy(-10));
    $("#player-seek-forward").addEventListener("click",()=>seekBy(10));
    progress.addEventListener("input",()=>{
      seeking=true;
      const total=Number.isFinite(video.duration)&&video.duration>0?video.duration:0;
      if(total){
        currentTime.textContent=formatPlayerTime(Number(progress.value));
        const percentage=Math.min(100,Number(progress.value)/total*100);
        progress.style.setProperty("--progress",percentage+"%");
      }
    });
    progress.addEventListener("change",()=>{
      const total=Number.isFinite(video.duration)&&video.duration>0?video.duration:0;
      if(total)video.currentTime=Math.max(0,Math.min(total,Number(progress.value)||0));
      seeking=false;
      updateControls();
    });
    muteButton.addEventListener("click",openVolumePopover);
    if(volumeMuteAction){
      volumeMuteAction.addEventListener("click",()=>{
        if(video.muted||video.volume===0){
          video.muted=false;
          if(video.volume===0)video.volume=Number(volume.value)>0?Number(volume.value):1;
        }else video.muted=true;
        updateControls();
      });
    }
    document.addEventListener("pointerdown",event=>{
      if(!volumePopover||volumePopover.hidden||volumeWrap?.contains(event.target))return;
      closeVolumePopover();
    });
    volume.addEventListener("input",()=>{
      const next=Math.max(0,Math.min(1,Number(volume.value)));
      video.volume=next;
      video.muted=next===0;
      updateControls();
    });
    const speedRates=[0.5,0.75,1,1.25,1.5,1.75,2];
    const updateSpeedLabel=()=>{
      if(speedToggle)speedToggle.textContent=playerPlaybackRate+"x";
    };
    const closeSpeedMenu=()=>{
      if(speedMenu)speedMenu.hidden=true;
      if(speedToggle)speedToggle.setAttribute("aria-expanded","false");
    };
    const renderSpeedMenu=()=>{
      if(!speedMenu)return;
      speedMenu.innerHTML=speedRates.map(rate=>'<button type="button" class="player-speed-option'+(rate===playerPlaybackRate?' active':'')+'" role="menuitemradio" aria-checked="'+(rate===playerPlaybackRate)+'" data-speed="'+rate+'">'+(rate===1?'Normal':rate+"x")+(rate===playerPlaybackRate?'<span>✓</span>':'')+'</button>').join("");
      speedMenu.querySelectorAll("[data-speed]").forEach(button=>button.addEventListener("click",()=>{
        const rate=Number(button.dataset.speed);
        if(!speedRates.includes(rate))return;
        playerPlaybackRate=rate;
        try{video.playbackRate=rate;}catch(error){console.warn("Velocidade não suportada por esta fonte.",error);}
        try{localStorage.setItem(PLAYER_SPEED_KEY,String(rate));}catch{}
        updateSpeedLabel();
        renderSpeedMenu();
        closeSpeedMenu();
        revealControls(true);
      }));
    };
    if(speedToggle&&speedMenu){
      updateSpeedLabel();
      renderSpeedMenu();
      speedToggle.addEventListener("click",()=>{
        const opening=speedMenu.hidden;
        closeVolumePopover();
        closePlayerQualityMenu();
        if(episodePanel)episodePanel.hidden=true;
        speedMenu.hidden=!opening;
        speedToggle.setAttribute("aria-expanded",String(opening));
        if(opening){renderSpeedMenu();revealControls(false);}
        else revealControls(true);
      });
      document.addEventListener("pointerdown",event=>{
        if(speedMenu.hidden||speedToggle.contains(event.target)||speedMenu.contains(event.target))return;
        closeSpeedMenu();
        revealControls(true);
      });
    }
    video.addEventListener("loadedmetadata",()=>{
      try{video.playbackRate=playerPlaybackRate;}catch(error){console.warn("Não foi possível aplicar a velocidade selecionada.",error);}
    });
    if(episodeToggle&&episodePanel){
      episodeToggle.addEventListener("click",()=>{
        if(!Array.isArray(episodeQueue)||!episodeQueue.length)return;
        const opening=episodePanel.hidden;
        episodePanel.hidden=!opening;
        closeVolumePopover();
        closePlayerQualityMenu();
        closeSpeedMenu();
        if(opening){renderPlayerEpisodePanel();revealControls(false);}
        else revealControls(true);
      });
      $("#player-episode-close").addEventListener("click",()=>{
        episodePanel.hidden=true;revealControls(true);
      });
      episodeSeason.addEventListener("change",renderPlayerEpisodePanel);
      $("#player-panel-previous").addEventListener("click",()=>moveEpisode(-1));
      $("#player-panel-next").addEventListener("click",()=>moveEpisode(1));
      $("#player-autonext-toggle").addEventListener("change",event=>{
        autoNextEnabled=event.target.checked;
        try{localStorage.setItem(AUTO_NEXT_KEY,String(autoNextEnabled));}catch{}
        if(!autoNextEnabled&&nextEpisodeInterval!==null){
          clearInterval(nextEpisodeInterval);nextEpisodeInterval=null;nextEpisodeRemaining=0;
          const countdown=$("#player-next-countdown");
          if(countdown)countdown.textContent="A reprodução automática está desativada.";
        }else if(autoNextEnabled&&$("#video-player").ended){
          offerNextEpisode();
        }
      });
    }
    $("#player-next-play").addEventListener("click",()=>{
      clearNextEpisodeCountdown();moveEpisode(1);
    });
    $("#player-next-cancel").addEventListener("click",clearNextEpisodeCountdown);
    if(qualityToggle&&qualityMenu){
      qualityToggle.addEventListener("click",()=>{
        if(qualityToggle.hidden)return;
        const opening=qualityMenu.hidden;
        closeVolumePopover();
        closeSpeedMenu();
        if(episodePanel)episodePanel.hidden=true;
        qualityMenu.hidden=!opening;
        qualityToggle.setAttribute("aria-expanded",String(opening));
        if(opening){
          renderPlayerQualityMenu();
          const selected=qualityMenu.querySelector('[aria-checked="true"]')||qualityMenu.querySelector("button");
          selected?.focus();
        }
      });
      document.addEventListener("pointerdown",event=>{
        if(qualityMenu.hidden)return;
        if(qualityToggle.contains(event.target)||qualityMenu.contains(event.target))return;
        closePlayerQualityMenu();
      });
    }
    ["loadedmetadata","durationchange","timeupdate","play","pause","volumechange","emptied","ended"].forEach(eventName=>{
      video.addEventListener(eventName,updateControls);
    });

    const isIOSDevice=()=>/(iPad|iPhone|iPod)/i.test(navigator.userAgent)||
      (navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1);
    // O modo expandido por CSS também garante tela cheia quando a API nativa não existe.
    const supportsFullscreen=()=>Boolean(videoShell);
    const supportsPictureInPicture=()=>Boolean(
      (document.pictureInPictureEnabled&&typeof video.requestPictureInPicture==="function")||
      (typeof video.webkitSetPresentationMode==="function"&&video.webkitSupportsPresentationMode?.("picture-in-picture"))
    );
    const updateViewModeButtons=()=>{
      if(fullscreenButton){
        const available=supportsFullscreen();
        fullscreenButton.hidden=!available;
        const active=isFullscreen();
        fullscreenButton.classList.toggle("is-active",active);
        fullscreenButton.setAttribute("aria-label",active?"Sair da tela cheia":"Tela cheia");
        fullscreenButton.title=active?"Sair da tela cheia":"Tela cheia";
      }
      if(pipButton){
        const available=supportsPictureInPicture();
        pipButton.hidden=!available;
        const active=document.pictureInPictureElement===video||
          video.webkitPresentationMode==="picture-in-picture";
        pipButton.classList.toggle("is-active",active);
        pipButton.setAttribute("aria-label",active?"Sair do Picture-in-Picture":"Picture-in-Picture");
        pipButton.title=active?"Sair do Picture-in-Picture":"Picture-in-Picture";
      }
    };
    const toggleFullscreen=async()=>{
      closeVolumePopover();
      closeSpeedMenu();
      closePlayerQualityMenu();
      if(episodePanel)episodePanel.hidden=true;
      try{
        if(playerModal.classList.contains("is-mobile-expanded")){
          playerModal.classList.remove("is-mobile-expanded");
          playerModal.classList.remove("player-ui-hidden");
          revealControls(false);
        }else if(isNativeFullscreen()){
          if(document.fullscreenElement===videoShell&&document.exitFullscreen)await document.exitFullscreen();
          else if(document.webkitFullscreenElement===videoShell&&document.webkitExitFullscreen)document.webkitExitFullscreen();
        }else if(isIOSDevice()){
          // No iPhone, não usar o fullscreen nativo do elemento <video>:
          // ele substitui a camada HTML e oculta os controles personalizados.
          playerModal.classList.add("is-mobile-expanded");
          revealControls(true);
        }else if(videoShell.requestFullscreen){
          await videoShell.requestFullscreen();
        }else if(videoShell.webkitRequestFullscreen){
          videoShell.webkitRequestFullscreen();
        }else{
          playerModal.classList.add("is-mobile-expanded");
          revealControls(true);
        }
      }catch(error){
        console.warn("Fullscreen nativo indisponível; usando expansão do player.",error);
        playerModal.classList.add("is-mobile-expanded");
        revealControls(true);
      }
      updateViewModeButtons();
    };
    const togglePictureInPicture=async()=>{
      try{
        if(document.pictureInPictureElement===video){
          await document.exitPictureInPicture();
        }else if(document.pictureInPictureEnabled&&typeof video.requestPictureInPicture==="function"){
          await video.requestPictureInPicture();
        }else if(typeof video.webkitSetPresentationMode==="function"){
          const mode=video.webkitPresentationMode==="picture-in-picture"?"inline":"picture-in-picture";
          video.webkitSetPresentationMode(mode);
        }
      }catch(error){
        console.warn("Picture-in-Picture indisponível para esta fonte ou navegador.",error);
        sourceStatus("Picture-in-Picture não está disponível para este vídeo.");
      }
      updateViewModeButtons();
    };
    if(fullscreenButton){
      fullscreenButton.addEventListener("click",toggleFullscreen);
      const onFullscreenChange=()=>{
        if(isFullscreen())revealControls(true);
        else{
          revealControls(false);
        }
        updateViewModeButtons();
      };
      document.addEventListener("fullscreenchange",onFullscreenChange);
      document.addEventListener("webkitfullscreenchange",onFullscreenChange);
    }
    if(pipButton){
      pipButton.addEventListener("click",togglePictureInPicture);
      video.addEventListener("enterpictureinpicture",updateViewModeButtons);
      video.addEventListener("leavepictureinpicture",updateViewModeButtons);
      video.addEventListener("webkitpresentationmodechanged",updateViewModeButtons);
    }
    updateControls();
    updateViewModeButtons();
  }

  const viewMemory=Object.create(null);
  function saveViewState(view=state.view){
    viewMemory[view]={query:state.query,sort:state.sort,page:state.page,category:state.category,
      year:state.year,categoryView:state.categoryView,liveCategory:state.liveCategory};
  }
  function restoreViewState(view){
    const saved=viewMemory[view]||{query:"",sort:"az",page:1,category:"",year:"",categoryView:"",liveCategory:""};
    state.query=saved.query||"";state.sort=saved.sort||"az";state.page=saved.page||1;
    state.category=saved.category||"";state.year=saved.year||"";
    state.categoryView=saved.categoryView||"";state.liveCategory=saved.liveCategory||"";
    $("#search").value=state.query;
  }
  let viewSwitchToken=0,liveLoadPromise=null;
  async function changeView(view,source="top"){
    if(state.view!==view){saveViewState(state.view);$(".topbar").classList.remove("search-open");$("#search-toggle").setAttribute("aria-expanded","false");}
    if(view!=="live")window.FilmyEPG?.setChannel(null);
    if(state.view!==view&&$("#player-modal").classList.contains("open"))closePlayer();
    const token=++viewSwitchToken;
    if(!$("#series-detail-view").hidden){$("#series-detail-view").hidden=true;$("#app-shell").classList.remove("series-page-open");}
    window.scrollTo({top:0,behavior:source==="sidebar"?"auto":"smooth"});
    if($("#live-video")){++livePlaybackToken;stopLiveSource();liveQueue=[];liveIndex=-1;liveAttempted.clear();}
    if(view!=="live"){state.liveUrl="";state.liveTitle="";}
    if(view==="live"&&heroTimer){clearInterval(heroTimer);heroTimer=null;}
    state.view=view;restoreViewState(view);
    if(state.query&&view!=="movies")ensureSearchMetadata().catch(error=>console.warn("Busca por sinopses indisponível.",error));
    $("#category-filter").value=state.category;$("#year-filter").value=state.year;
    const viewTools=document.querySelector(".view-tools");viewTools.hidden=view==="live";viewTools.style.display=view==="live"?"none":"";
    $("#hero").hidden=view==="live";
    document.querySelectorAll("[data-view]").forEach(b=>b.classList.toggle("active",b.dataset.view===view));
    document.querySelectorAll(".side-button").forEach(b=>b.classList.toggle("selected",b.dataset.view===view));
    $(".content-area").classList.add("view-changing");
    requestAnimationFrame(()=>requestAnimationFrame(()=>$(".content-area").classList.remove("view-changing")));
    try{
      if(isSeriesView()){
        if(state.seriesIndexLoaded){
          populateFilters(visibleSeriesItems(state.seriesIndex),true);
          render();refreshHeroCarousel(true);
        }else{
          $("#load-status").textContent="Preparando catálogo de "+(view==="novelas"?"novelas":"séries")+"…";
          render();
        }
        if(!state.seriesIndexLoaded){
          loadSeriesCatalog(token).catch(error=>{
            if(isSeriesView()){
              $("#load-status").textContent="Falha ao carregar o índice de séries. Tente novamente.";
              console.error(error);
            }
          });
        }
        return;
      }
      if(view==="live"){
        if(!state.liveLoaded){
          $("#load-status").textContent="Carregando canais ao vivo…";
          if(!liveLoadPromise)liveLoadPromise=loadFile(liveFile).then(items=>{state.live=items;state.liveLoaded=true;state.sortedCache.live=null;return items;}).finally(()=>{liveLoadPromise=null;});
          await liveLoadPromise;
        }
        if(token!==viewSwitchToken)return;
        populateFilters(state.live,false);render();$("#load-status").textContent="";
        return;
      }
      if(view==="movies"){
        if(state.query||(state.year&&!state.category)){
          $("#load-status").textContent="Carregando catálogo para a busca e os filtros…";
          await loadMoviesCatalog();
        }else if(state.category){
          $("#load-status").textContent="Carregando categoria…";
          state.movieActiveItems=await loadMovieCategory(state.category);
        }else{
          state.movieActiveItems=null;
          await loadMovieHomeCatalog();
        }
        if(token!==viewSwitchToken)return;
        if(!state.movieHome)await loadMovieHomeCatalog();
        populateMovieHomeFilters();
        if(state.query){
          if(state.movieSearchResultQuery!==state.query){
            state.movieSearchResults=await findMovieSearchResults(state.query);
            if(token!==viewSwitchToken)return;
            state.movieSearchResultQuery=state.query;
          }
        }else{
          state.movieSearchResults=null;
          state.movieSearchResultQuery="";
        }
        if(token!==viewSwitchToken)return;
        render();refreshHeroCarousel(true);
        $("#load-status").textContent="";
        return;
      }
    }catch(error){
      if(token===viewSwitchToken){
        $("#load-status").textContent="Falha ao carregar "+(view==="live"?"os canais":"os filmes")+". Tente novamente.";
        console.error(error);
      }
    }
  }
  $(".brand").addEventListener("click",event=>{event.preventDefault();changeView("movies","top");});
  document.querySelectorAll(".topnav [data-view]").forEach(b=>b.addEventListener("click",()=>changeView(b.dataset.view,"top")));
  document.querySelectorAll(".sidebar [data-view]").forEach(b=>b.addEventListener("click",()=>changeView(b.dataset.view,"sidebar")));
  $("#category-filter").onchange=async e=>{
    state.category=e.target.value;state.categoryView="";state.page=1;
    try{
      if(state.view==="movies"&&!state.movieCatalogLoaded){
        if(state.category){
          $("#load-status").textContent="Carregando categoria…";
          state.movieActiveItems=await loadMovieCategory(state.category);
          populateMovieHomeFilters();
        }else if(state.year){
          $("#load-status").textContent="Carregando filmes do ano selecionado…";
          await loadMoviesCatalog();
          if(!state.movieHome)await loadMovieHomeCatalog();
          populateMovieHomeFilters();
        }else{
          state.movieActiveItems=null;
          populateMovieHomeFilters();
        }
      }
      render(true);
    }catch(error){
      $("#load-status").textContent="Não foi possível aplicar o filtro. Tente novamente.";
      console.error(error);
    }
  };
  $("#year-filter").onchange=async e=>{
    state.year=e.target.value;state.categoryView="";state.page=1;
    try{
      if(state.view==="movies"&&!state.movieCatalogLoaded){
        if(state.category){
          $("#load-status").textContent="Filtrando categoria por ano…";
          state.movieActiveItems=await loadMovieCategory(state.category);
        }else if(state.year){
          $("#load-status").textContent="Carregando filmes do ano selecionado…";
          await loadMoviesCatalog();
          if(!state.movieHome)await loadMovieHomeCatalog();
          populateMovieHomeFilters();
        }else{
          state.movieActiveItems=null;
          populateMovieHomeFilters();
        }
      }
      render(true);
    }catch(error){
      $("#load-status").textContent="Não foi possível aplicar o filtro. Tente novamente.";
      console.error(error);
    }
  };
  $("#search").oninput=e=>{
    const value=e.target.value.trim();clearTimeout(searchTimer);
    const request=++movieSearchRequest;
    searchTimer=setTimeout(async()=>{
      if(request!==movieSearchRequest)return;
      state.query=value;state.page=1;state.categoryView="";
      if(state.view==="movies"){
        state.movieSearchResults=null;
        state.movieSearchResultQuery="";
      }
      try{
        if(value&&state.view==="movies"){
          if(!state.movieCatalogLoaded){
            $("#load-status").textContent="Carregando catálogo para a busca…";
            await loadMoviesCatalog();
          }
          if(request!==movieSearchRequest||state.view!=="movies"||state.query!==value)return;
          if(!state.movieHome)await loadMovieHomeCatalog();
          populateMovieHomeFilters();
          state.movieSearchResults=await findMovieSearchResults(value);
          if(request!==movieSearchRequest||state.view!=="movies"||state.query!==value)return;
          state.movieSearchResultQuery=value;
        }else if(value){
          ensureSearchMetadata().catch(error=>console.warn("Busca por sinopses indisponível.",error));
        }
        if(request!==movieSearchRequest||state.query!==value)return;
        render(true);
      }catch(error){
        if(request!==movieSearchRequest)return;
        $("#load-status").textContent="Não foi possível preparar a busca. Tente novamente.";
        console.error(error);
      }
    },260);
  };
  const closeSearch=()=>{$(".topbar").classList.remove("search-open");$("#search-toggle").setAttribute("aria-expanded","false");};
  $("#search-toggle").setAttribute("aria-expanded","false");
  $("#search-toggle").onclick=()=>{
    const opening=!$(".topbar").classList.contains("search-open");
    $(".topbar").classList.toggle("search-open",opening);
    $("#search-toggle").setAttribute("aria-expanded",String(opening));
    if(opening)requestAnimationFrame(()=>$("#search").focus());
  };
  const PIX_KEY="96aa16a2-9507-4d56-b74f-d77fbaf3a929";
  function closePixModal(){
    $("#pix-modal").classList.remove("open");
    $("#pix-modal").setAttribute("aria-hidden","true");
    $("#pix-open").setAttribute("aria-expanded","false");
    $("#hero-pix-open").setAttribute("aria-expanded","false");
  }
  async function copyPixKey(){
    const status=$("#pix-copy-status"),button=$("#pix-copy");
    try{
      if(navigator.clipboard&&window.isSecureContext){
        await navigator.clipboard.writeText(PIX_KEY);
      }else{
        const field=$("#pix-key-value");
        field.focus();field.select();field.setSelectionRange(0,field.value.length);
        if(!document.execCommand("copy"))throw new Error("Cópia não autorizada");
      }
      status.textContent="Chave PIX copiada. Obrigado pela contribuição!";
      button.textContent="Copiada!";
    }catch(error){
      status.textContent="Não foi possível copiar automaticamente. Selecione a chave acima e copie manualmente.";
      $("#pix-key-value").focus();$("#pix-key-value").select();
      button.textContent="Tentar copiar novamente";
    }
  }
  function openPixModal(trigger=$("#pix-open")){
    $("#pix-modal").classList.add("open");
    $("#pix-modal").setAttribute("aria-hidden","false");
    $("#pix-open").setAttribute("aria-expanded","true");
    $("#hero-pix-open").setAttribute("aria-expanded","true");
    $("#pix-copy-status").textContent="";
    $("#pix-copy").textContent="Copiar chave";
    requestAnimationFrame(()=>$("#pix-copy").focus());
  }
  $("#pix-open").onclick=()=>openPixModal();
  $("#hero-pix-open").onclick=()=>openPixModal($("#hero-pix-open"));
  $("#pix-close").onclick=closePixModal;
  $("#pix-modal").onclick=event=>{if(event.target.id==="pix-modal")closePixModal();};
  $("#pix-copy").onclick=copyPixKey;
  $("#continue-shortcut").onclick=()=>{$("#continue-section").scrollIntoView({behavior:"smooth",block:"start"});};
  $("#clear-resume-history").onclick=clearResumeHistory;
  $("#close-detail").onclick=()=>{$("#detail-modal").classList.remove("open");$("#detail-modal").setAttribute("aria-hidden","true");};
  $("#series-detail-back").onclick=()=>{
    $("#series-detail-view").hidden=true;
    $("#app-shell").classList.remove("series-page-open");
    window.scrollTo({top:0,behavior:"smooth"});
  };
  $("#close-player").onclick=closePlayer;
  bindCustomPlayerControls();
  $("#source-previous").onclick=()=>tryMovieSource(sourceIndex-1,false);
  $("#source-next").onclick=()=>tryMovieSource(sourceIndex+1,false);
  $("#player-sources-toggle").onclick=()=>toggleMovieSourcePanel();
  $("#movie-source-close").onclick=()=>toggleMovieSourcePanel(false);
  $("#movie-source-report").onclick=async()=>{
    const current=sourceAlternatives[sourceIndex]||sourceAlternatives[0];
    const isEpisode=activeProgress?.kind==="series"||activeProgress?.kind==="novelas";
    const episodeLabel=activeProgress?.kind==="novelas"?"Novela":"Série";
    const report="FILMY — conteúdo incorreto\n"+(isEpisode?episodeLabel+": "+(activeProgress.seriesTitle||"Não identificada")+"\nEpisódio: "+(activeProgress.title||"Não identificado")+"\nTemporada: "+(activeProgress.season||"—")+"\nNúmero: "+(activeProgress.episode||"—"):"Título exibido: "+(activeProgress?.title||$("#player-title").textContent))+"\nVersão selecionada: "+(current?.title||"Não identificada");
    try{await navigator.clipboard.writeText(report);$("#movie-source-status").textContent="Dados copiados. Você pode enviá-los para informar o erro.";}
    catch{$("#movie-source-status").textContent="Não foi possível copiar automaticamente. Anote o título para informar o erro.";}
  };
  $("#detail-modal").onclick=e=>{if(e.target.id==="detail-modal")$("#close-detail").click();};
  $("#player-modal").onclick=e=>{if(e.target.id==="player-modal")closePlayer();};
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape"&&!$("#movie-source-panel").hidden){e.preventDefault();e.stopImmediatePropagation();toggleMovieSourcePanel(false);return;}
    if(e.key==="Escape"&&!$("#player-quality-menu").hidden){
      e.preventDefault();e.stopImmediatePropagation();closePlayerQualityMenu(true);return;
    }
    if(e.key==="Escape"){
      closeSearch();closePlayer();closePixModal();$("#close-detail").click();
      if(!$("#series-detail-view").hidden)$("#series-detail-back").click();
    }
  });
  async function init(){
    const initialViewTools=document.querySelector(".view-tools");initialViewTools.hidden=false;initialViewTools.style.display="";
    $("#load-status").textContent="Preparando catálogo…";
    $("#hero").hidden=false;
    bindHeroCarousel();
    void initCatalogCache();
    const movieHeroPromise=loadMovieHeroTitles();
    await loadMovieHomeCatalog();
    await movieHeroPromise;
    populateMovieHomeFilters();
    render();refreshHeroCarousel(true);
    $("#load-status").textContent="";
  }
  init().catch(e=>{console.error("Falha ao carregar catálogo:",e);$("#load-status").textContent="Não foi possível iniciar o catálogo.";});
})();