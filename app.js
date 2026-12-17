(() => {
  const ROOT = "https://raw.githubusercontent.com/serrabr/teste/main/";
  const movieFiles = ["FILMES/filmes_part01.m3u","FILMES/filmes_part02.m3u","FILMES/filmes_part03.m3u"];
  const seriesFiles = Array.from({length:25},(_,i)=>"Series/series_unified_part"+String(i+1).padStart(2,"0")+".m3u");
  const $ = s => document.querySelector(s);
  const state = {view:"home",movieIndex:0,seriesIndex:0,movies:[],episodes:[],movieMeta:new Map(),seriesMeta:new Map(),movieMetaLoaded:false,seriesMetaLoaded:false,active:null,hero:null,query:"",sort:"default",page:1,pageSize:24,loading:false,searchLoading:false};
  const norm = s => (s||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  const attr = (s,k) => {const m=s.match(new RegExp(k+'="([^"]*)"'));return m?m[1]:"";};
  function parseM3U(text){
    const lines=text.split(/\r?\n/);const out=[];
    for(let i=0;i<lines.length;i++){
      if(!lines[i].startsWith("#EXTINF"))continue;
      const info=lines[i],url=(lines[i+1]||"").trim();if(!url||url.startsWith("#"))continue;
      const comma=info.lastIndexOf(",");const title=(comma>=0?info.slice(comma+1):attr(info,"tvg-name")).trim();
      out.push({title:title||attr(info,"tvg-name")||"Sem título",logo:attr(info,"tvg-logo"),group:attr(info,"group-title")||"Outros",id:attr(info,"tvg-id"),url});
    }return out;
  }
  async function loadFile(path){const r=await fetch(ROOT+path);if(!r.ok)throw new Error("Falha ao carregar "+path);return parseM3U(await r.text());}
  async function loadMeta(path,map){
    try{const r=await fetch(ROOT+path);if(!r.ok)return;const txt=await r.text();for(const line of txt.split(/\r?\n/)){const title=(line.match(/Titulo:\s*(.*?)\s*\|/)||[])[1];if(!title)continue;const entry=(line.match(/Entrada:\s*(.*)$/)||[])[1]||title;const year=(title.match(/\((\d{4})\)/)||[])[1]||"";const rating=(line.match(/Nota TMDB:\s*([\d.]+)/)||[])[1]||"";const genres=(line.match(/Gêneros:\s*(.*?)\s*\|/)||[])[1]||"";const synopsis=(line.match(/Sinopse:\s*(.*?)\s*\|\s*Entrada:/)||[])[1]||"";map.set(norm(entry),{year,rating,genres,synopsis,title});map.set(norm(title.replace(/\s*\(\d{4}\)$/,"")),{year,rating,genres,synopsis,title});}}catch(e){console.warn("Metadados indisponíveis",e);}
  }
  function metadata(item,isSeries=false){const map=isSeries?state.seriesMeta:state.movieMeta;return map.get(norm(item.title))||map.get(norm(item.base||""))||{};}
  function poster(item){return item.logo||"https://image.tmdb.org/t/p/w500/8Gxv8gSFCU0XGDykEGv7zR1n2ua.jpg";}
  function esc(s){return String(s||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
  function yearOf(item,isSeries){return metadata(item,isSeries).year||((item.title.match(/\((\d{4})\)/)||[])[1]||"");}
  function ratingOf(item,isSeries){return metadata(item,isSeries).rating||"";}
  function makeCard(item,isSeries=false){
    const meta=metadata(item,isSeries),year=yearOf(item,isSeries),rating=ratingOf(item,isSeries);
    return `<article class="media-card" data-key="${esc(item.key||item.url)}"><div class="poster-wrap"><img loading="lazy" src="${esc(poster(item))}" alt="${esc(item.title)}" onerror="this.src='https://placehold.co/400x600/393130/eee?text=FILMY'"><span class="card-play">▶</span></div><div class="card-title" title="${esc(item.title)}">${esc(item.title)}</div><div class="card-sub">${year?'<span>'+esc(year)+'</span>':''}${rating?'<span class="rating">★ '+esc(rating)+'</span>':''}</div></article>`;
  }
  function seriesGroups(){
    const map=new Map();
    for(const ep of state.episodes){
      const m=ep.title.match(/^(.*?)\s+S(\d{1,2})E(\d{1,3})\b/i);const base=(m?m[1]:ep.title).trim();
      const key=norm(base);if(!map.has(key))map.set(key,{key,title:base,logo:ep.logo,episodes:[],group:ep.group});
      map.get(key).episodes.push({...ep,season:m?+m[2]:1,number:m?+m[3]:map.get(key).episodes.length+1});
    }
    return [...map.values()].map(s=>{s.episodes.sort((a,b)=>a.season-b.season||a.number-b.number);return s;});
  }
  function setHero(item,isSeries=false){
    if(!item)return;state.hero={item,isSeries};const meta=metadata(item,isSeries);const image=poster(item);
    $("#hero-poster").style.backgroundImage=`url("${image}")`;
    $("#hero-kicker").textContent=isSeries?"SÉRIE EM DESTAQUE":"FILME EM DESTAQUE";
    $("#hero-title").textContent=item.title;
    const y=yearOf(item,isSeries),r=ratingOf(item,isSeries);
    $("#hero-meta").innerHTML=[y,r?'<span class="rating">★ '+esc(r)+'</span>':""].filter(Boolean).join("<span>•</span>");
    $("#hero-description").textContent=meta.synopsis||"Explore o catálogo e descubra seu próximo título favorito.";
    $("#hero-play").onclick=()=>openItem(item,isSeries,!isSeries);$("#hero-info").onclick=()=>openItem(item,isSeries,false);
  }
  function shelvesFor(items,isSeries=false){
    const root=$("#shelves");root.innerHTML="";
    if(!items.length){root.innerHTML='<div class="empty-state">Nenhum título encontrado nesta seleção.</div>';return;}
    if(state.view==="home"&&!state.query){
      const buckets=new Map();
      for(const item of items){const group=(item.group||"Outros").replace(/^Filmes\\s*\\|\\s*/i,"");if(!buckets.has(group))buckets.set(group,[]);buckets.get(group).push(item);}
      for(const [name,list] of buckets){
        const shelf=document.createElement("section");shelf.className="shelf";
        shelf.innerHTML='<h3 class="shelf-title">'+esc(name)+' <span class="shelf-count">'+list.length+'</span></h3><div class="card-row carousel-row">'+list.slice(0,30).map(x=>makeCard(x,false)).join("")+'</div>';
        root.appendChild(shelf);
      }
      root.querySelectorAll(".media-card").forEach(card=>card.addEventListener("click",()=>{const item=items.find(x=>(x.key||x.url)===card.dataset.key);if(item)openItem(item,false,false);}));
      return;
    }
    const pages=Math.max(1,Math.ceil(items.length/state.pageSize));state.page=Math.min(state.page,pages);
    const shown=items.slice((state.page-1)*state.pageSize,state.page*state.pageSize);
    const grid=document.createElement("section");grid.className="shelf";
    grid.innerHTML='<div class="card-row catalog-grid">'+shown.map(x=>makeCard(x,isSeries)).join("")+'</div>';
    root.appendChild(grid);
    root.querySelectorAll(".media-card").forEach(card=>card.addEventListener("click",()=>{const item=shown.find(x=>(x.key||x.url)===card.dataset.key);if(item)openItem(item,isSeries,false);}));
    if(pages>1){const nav=document.createElement("div");nav.className="pagination";nav.innerHTML='<button '+(state.page===1?'disabled':'')+' data-page="prev">Anterior</button><span>Página '+state.page+' de '+pages+'</span><button '+(state.page===pages?'disabled':'')+' data-page="next">Próxima</button>';root.appendChild(nav);nav.querySelectorAll("button").forEach(b=>b.onclick=()=>{state.page+=b.dataset.page==="next"?1:-1;update();document.querySelector(".content-area").scrollIntoView({behavior:"smooth"});});}
  }
  function update(){
    const isSeries=state.view==="series";
    let items=isSeries?seriesGroups():state.movies;
    if(state.query){const q=norm(state.query);items=items.filter(x=>norm(x.title).includes(q)||norm(metadata(x,isSeries).synopsis||"").includes(q));}
    if(state.sort==="az")items.sort((a,b)=>a.title.localeCompare(b.title,"pt-BR"));
    if(state.sort==="year")items.sort((a,b)=>(+yearOf(b,isSeries)||0)-(+yearOf(a,isSeries)||0));
    if(state.sort==="rating")items.sort((a,b)=>(+ratingOf(b,isSeries)||0)-(+ratingOf(a,isSeries)||0));
    $("#section-title").textContent=state.query?"Resultados":state.view==="movies"?"Filmes":state.view==="series"?"Séries":"Em destaque";
    $("#section-kicker").textContent=state.query?"BUSCA NO CATÁLOGO":"SELEÇÃO PARA VOCÊ";
    $("#result-count").textContent=items.length+" títulos";
    shelvesFor(state.view==="home"&&!state.query?items:items,isSeries);
    $("#load-more").style.display=(state.view==="home"||state.query)?"none":"inline-block";
    $("#load-status").textContent="";
  }
  async function loadNextFor(type){const old=state.view;state.view=type;await loadNext();state.view=old;}\n  async function loadNext(){
    if(state.loading)return;state.loading=true;$("#load-more").disabled=true;$("#load-status").textContent="Carregando catálogo…";
    try{
      if(state.view==="series"){
        if(state.seriesIndex>=seriesFiles.length){$("#load-status").textContent="Todas as listas de séries foram carregadas.";return;}
        const part=await loadFile(seriesFiles[state.seriesIndex++]);state.episodes.push(...part);
      }else{
        if(state.movieIndex>=movieFiles.length){$("#load-status").textContent="Todas as listas de filmes foram carregadas.";return;}
        const part=await loadFile(movieFiles[state.movieIndex++]);state.movies.push(...part);
      }
      update();$("#load-status").textContent="";if((state.view==="series"?state.seriesIndex>=seriesFiles.length:state.movieIndex>=movieFiles.length))$("#load-more").style.display="none";
    }catch(e){$("#load-status").textContent="Não foi possível carregar a lista. Tente novamente.";console.error(e);}
    finally{state.loading=false;$("#load-more").disabled=false;}
  }
  function openItem(item,isSeries,playNow){
    state.active={item,isSeries};
    const meta=metadata(item,isSeries);$("#detail-title").textContent=item.title;$("#detail-type").textContent=isSeries?"SÉRIE":"FILME";
    $("#detail-cover").style.backgroundImage=`linear-gradient(0deg,#292322 0%,transparent 80%),url("${poster(item)}")`;
    const y=yearOf(item,isSeries),r=ratingOf(item,isSeries);$("#detail-meta").innerHTML=[y,r?'<span class="rating">★ '+esc(r)+'/10</span>':"",meta.genres||""].filter(Boolean).map(esc).join("<span>•</span>");
    $("#detail-synopsis").textContent=meta.synopsis||"Sinopse não disponível.";
    const area=$("#episode-area");area.innerHTML="";
    if(isSeries){const eps=item.episodes||[];area.innerHTML='<div class="episode-list"><h3>Episódios disponíveis ('+eps.length+')</h3>'+eps.slice(0,80).map(ep=>'<div class="episode-row"><span>'+esc(ep.title)+'</span><button data-url="'+esc(ep.url)+'" data-title="'+esc(ep.title)+'">▶ Assistir</button></div>').join("")+'</div>';area.querySelectorAll("button").forEach(b=>b.onclick=()=>play(b.dataset.url,b.dataset.title));}
    $("#detail-play").style.display=isSeries?"none":"inline-block";$("#detail-play").onclick=()=>play(item.url,item.title);
    $("#detail-modal").classList.add("open");$("#detail-modal").setAttribute("aria-hidden","false");
    if(playNow){$("#detail-modal").classList.remove("open");play(item.url,item.title);}
  }
  function play(url,title){$("#detail-modal").classList.remove("open");$("#player-title").textContent=title||"Reproduzindo";$("#player-modal").classList.add("open");$("#player-modal").setAttribute("aria-hidden","false");const v=$("#video-player");v.src=url;v.load();v.play().catch(()=>{});}
  function closePlayer(){const v=$("#video-player");v.pause();v.removeAttribute("src");v.load();$("#player-modal").classList.remove("open");$("#player-modal").setAttribute("aria-hidden","true");}
  async function changeView(view){state.view=view;state.query="";state.page=1;$("#search").value="";document.querySelectorAll("[data-view]").forEach(b=>b.classList.toggle("active",b.dataset.view===view));document.querySelectorAll(".side-button").forEach(b=>b.classList.toggle("selected",b.dataset.view===view));if(view==="series"&&!state.seriesMetaLoaded){await loadMeta("detalhes_series.txt",state.seriesMeta);state.seriesMetaLoaded=true;}if(view==="movies"&&!state.movies.length)await loadNext();else if(view==="series"&&!state.episodes.length)await loadNext();else update();if(view==="home"&&state.movies.length)setHero(state.movies[0]);if(view==="series"&&state.episodes.length){const first=seriesGroups()[0];if(first)setHero(first,true);}}
  document.querySelectorAll("[data-view]").forEach(b=>b.addEventListener("click",()=>changeView(b.dataset.view)));
  $("#load-more").onclick=loadNext;$("#sort").onchange=e=>{state.sort=e.target.value;state.page=1;update();};
  $("#search").oninput=async e=>{state.query=e.target.value.trim();state.page=1;if(state.query){const type=state.view==="series"?"series":"movies";if(type==="movies"){while(state.movieIndex<movieFiles.length)await loadNextFor("movies");}else{if(!state.seriesMetaLoaded){await loadMeta("detalhes_series.txt",state.seriesMeta);state.seriesMetaLoaded=true;}while(state.seriesIndex<seriesFiles.length)await loadNextFor("series");}}update();};
  $("#search-toggle").onclick=()=>{$(".searchbox").style.display="flex";$("#search").focus();};
  $("#continue-shortcut").onclick=()=>{alert("O histórico de reprodução será adicionado em uma próxima etapa.");};
  $("#close-detail").onclick=()=>{$("#detail-modal").classList.remove("open");$("#detail-modal").setAttribute("aria-hidden","true");};
  $("#close-player").onclick=closePlayer;
  $("#detail-modal").onclick=e=>{if(e.target.id==="detail-modal")$("#close-detail").click();};
  $("#player-modal").onclick=e=>{if(e.target.id==="player-modal")closePlayer();};
  document.addEventListener("keydown",e=>{if(e.key==="Escape"){closePlayer();$("#close-detail").click();}});
  async function init(){
    $("#load-status").textContent="Preparando catálogo…";
    await loadMeta("detalhes.txt",state.movieMeta);state.movieMetaLoaded=true;
    await loadNext();if(state.movies.length){setHero(state.movies[0]);update();}
    $("#load-status").textContent="";
  }
  init().catch(e=>{console.error(e);$("#load-status").textContent="Não foi possível iniciar o catálogo.";});
})();