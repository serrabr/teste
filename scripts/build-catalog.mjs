import { readFile, writeFile, mkdir, rm, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const ROOT=process.cwd(), OUT=join(ROOT,"public","catalog");
const BUILD_VERSION="filmy-shards-v1";
const MOVIES=["FILMES/filmes_part01.m3u","FILMES/filmes_part02.m3u","FILMES/filmes_part03.m3u"];
const SERIES=Array.from({length:25},(_,i)=>"Series/series_unified_part"+String(i+1).padStart(2,"0")+".m3u");
const digest=createHash("sha256");
const enc=v=>encodeURIComponent(String(v??""));
const norm=v=>String(v??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
const yearOf=v=>{const m=String(v??"").match(/(?:^|[\s(\[\-–])((?:19|20)\d{2})(?:[)\]])?\s*$/);return m?m[1]:"";};
const attr=(s,k)=>{const m=s.match(new RegExp(k+'="([^"]*)"'));return m?m[1]:"";};
const titleOf=s=>{const m=s.match(/^(.*")\s*,(.*)$/);if(m)return m[2].trim();const c=s.indexOf(",");return (c>=0?s.slice(c+1):attr(s,"tvg-name")).trim();};
const addAttr=(s,k,v)=>{const m=s.match(/^(.*")\s*,(.*)$/);if(m)return m[1]+" "+k+'="'+v+'",'+m[2];const c=s.indexOf(",");return c>=0?s.slice(0,c)+" "+k+'="'+v+'"'+s.slice(c):s+" "+k+'="'+v+'"';};
const movieKey=s=>norm(String(s??"").replace(/\.(mp4|mkv|avi|mov)$/i,"").replace(/\b(19|20)\d{2}\b/g," ").replace(/\b(2160p|1080p|720p|480p|4k|uhd|web.?dl|bluray|brrip|hdtv)\b/gi," ").replace(/\b(dublado|legendado|dual.?audio|nacional|completo)\b/gi," "));
const seriesCategoryName=group=>String(group??"").replace(/^(?:Filmes|Séries)\s*\|\s*/i,"").trim();
const isNonTurkishNovelGroup=group=>{
 const category=norm(seriesCategoryName(group));
 return category.startsWith("novel")&&!category.includes("turc");
};
const preferSeriesGroup=(current,candidate)=>
 isNonTurkishNovelGroup(candidate)&&!isNonTurkishNovelGroup(current)?candidate:current;

async function source(path){const value=await readFile(join(ROOT,path),"utf8");digest.update(path).update("\0").update(value);return value;}
async function plain(path,value){const target=join(OUT,path);await mkdir(dirname(target),{recursive:true});await writeFile(target,value,"utf8");}
async function gzip(path,value){const target=join(OUT,path);await mkdir(dirname(target),{recursive:true});await writeFile(target,gzipSync(value,{level:6}));}
function entries(text){
 const lines=text.split(/\r?\n/),out=[];
 for(let i=0;i<lines.length;i++){if(!lines[i].startsWith("#EXTINF"))continue;const url=(lines[i+1]||"").trim();if(!url||url.startsWith("#"))continue;out.push({info:lines[i],url,title:titleOf(lines[i])});}
 return out;
}
function metaItem(line){
 const title=(line.match(/Titulo:\s*(.*?)\s*\|/)||[])[1];if(!title)return null;
 return {line,title,entry:(line.match(/Entrada:\s*(.*)$/)||[])[1]||title,year:(title.match(/\((\d{4})\)/)||[])[1]||"",rating:(line.match(/Nota TMDB:\s*([\d.]+)/)||[])[1]||"",genres:(line.match(/Gêneros:\s*(.*?)\s*\|/)||[])[1]||"",synopsis:(line.match(/Sinopse:\s*(.*?)\s*\|\s*Entrada:/)||[])[1]||""};
}
function metaMap(text){const map=new Map();for(const line of text.split(/\r?\n/)){const x=metaItem(line);if(!x)continue;map.set(norm(x.entry),x);map.set(norm(x.title.replace(/\s*\(\d{4}\)$/,"")),x);}return map;}
function getMeta(map,title){return map.get(norm(title))||map.get(norm(String(title).replace(/\s*\(\d{4}\)$/,"")))||{};}
function row(values){return values.map(enc).join("\t")+"\n";}
const MOVIE_CATEGORY_ORDER=["Lançamentos 2026","Mais Pedidos","Ação","Aventura","Ficção científica","Suspense","Terror","Comédia","Drama","Animação","Fantasia","Romance","Família","Nacionais","Documentário","Crime","Mistério","Guerra","Faroeste","Clássicos","Infantis","DC","Marvel","Harry Potter","ReelShort","Doramas Curtos","Cinema TV","Religiosos","Música","História","Coletâneas","Legendados","4K","Natal","Outros"];
function cleanMovieCategory(group){
 let name=String(group||"Outros").replace(/^(Filmes|Séries)\s*\|\s*/i,"").trim()||"Outros";
 const aliases=new Map([
  ["nacional","Nacionais"],["especial de natal","Natal"],["natalino","Natal"],
  ["fantasia e ficcao","Fantasia"],["ficcao","Ficção científica"],
  ["thriller","Suspense"],["mais buscados","Mais Pedidos"],["lancamentos","Mais Pedidos"]
 ]);
 return aliases.get(norm(name))||name;
}
function similarMovieTitle(a,b){
 const x=movieKey(a),y=movieKey(b);
 if(!x||!y)return false;
 if(x===y)return true;
 const A=new Set(x.split(" ").filter(Boolean)),B=new Set(y.split(" ").filter(Boolean));
 const overlap=[...A].filter(token=>B.has(token)).length/Math.max(A.size,B.size);
 const shorter=Math.min(x.length,y.length),longer=Math.max(x.length,y.length);
 return overlap>=.82||(shorter>=8&&longer/shorter<=1.18&&overlap>=.7);
}
function similarLaunchMovieTitle(a,b){
 const x=movieKey(a),y=movieKey(b);
 if(!x||!y)return false;
 if(x===y)return true;
 const numsA=x.match(/\d+/g)||[],numsB=y.match(/\d+/g)||[];
 if(numsA.join("|")!==numsB.join("|"))return false;
 const ignored=new Set(["o","a","as","os","de","da","do","das","dos","e","na","no","nas","nos","um","uma"]);
 const A=new Set(x.split(" ").filter(token=>token&&!ignored.has(token)));
 const B=new Set(y.split(" ").filter(token=>token&&!ignored.has(token)));
 if(!A.size||!B.size)return false;
 return [...A].filter(token=>B.has(token)).length/Math.max(A.size,B.size)>=.8;
}
function buildMovieHomeIndex(movies,rankingText,launchText,heroText,heroAssetFiles,movieMeta){
 const ranking=new Map();
 const pattern=/^\s*(\d+)\.\s*\[([\d.]+)\]\s*(.*?)\s*\|\s*TMDB:\s*(.*?)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*⭐([\d.]+)\s*\((\d+)\s+votos\)\s*\|\s*cat:\s*(.+?)\s*$/;
 for(const line of rankingText.split(/\r?\n/)){
  const match=line.match(pattern);if(!match)continue;
  const year=match[5].slice(0,4),entry={year,rating:match[6]};
  for(const title of [match[3],match[4]]){
   const key=movieKey(title);if(!key)continue;
   let versions=ranking.get(key);if(!versions){versions=new Map();ranking.set(key,versions);}
   if(!versions.has(year))versions.set(year,entry);
  }
 }
 const prepared=movies.map((item,index)=>{
  const versions=ranking.get(movieKey(item.title));
  const sourceYear=String(item.year||"");
  const tmdb=(sourceYear&&versions?.get(sourceYear))||(versions?.size===1?[...versions.values()][0]:null);
  return {item,catalogOrder:index,year:String(tmdb?.year||item.year||""),rating:String(tmdb?.rating||item.rating||"")};
 });
 const launches=[];
 for(const line of launchText.split(/\r?\n/)){
  const match=line.match(/^\s*\d+\.\s*(.+),\s*(20\d{2}),\s*(\d{2})\/(\d{2})\/(\d{4})\s*$/);
  if(match)launches.push({title:match[1].trim(),year:match[2],key:movieKey(match[1])});
 }
 const usedLaunches=new Set();
 for(const entry of launches){
  const candidates=prepared.filter(row=>{
   const item=row.item,year=String(row.year||"");
   return !usedLaunches.has(item.id)&&(!year||year===entry.year)&&similarLaunchMovieTitle(item.title,entry.title);
  });
  candidates.sort((a,b)=>Number(movieKey(b.item.title)===entry.key)-Number(movieKey(a.item.title)===entry.key));
  const selected=candidates[0];
  if(selected){
   selected.item.group="Filmes | Lançamentos 2026";
   if(!selected.year)selected.year=entry.year;
   usedLaunches.add(selected.item.id);
  }
 }
 for(const row of prepared){
  if(cleanMovieCategory(row.item.group)==="Mais Pedidos")row.item.group="Filmes | Mais Pedidos";
 }
 const buckets=new Map(),years=new Set();
 for(const row of prepared){
  const category=cleanMovieCategory(row.item.group);
  if(!buckets.has(category))buckets.set(category,[]);
  buckets.get(category).push(row);
  if(row.year)years.add(row.year);
 }
 const rank=new Map(MOVIE_CATEGORY_ORDER.map((name,index)=>[norm(name),index]));
 const categories=[...buckets.entries()].map(([name,items],position)=>({name,count:items.length,position,rank:rank.get(norm(name))??Number.MAX_SAFE_INTEGER}));
 categories.sort((a,b)=>a.rank-b.rank||a.position-b.position);
 const usedFiles=new Set();
 for(const category of categories){
  const base=norm(category.name).replace(/\\s+/g,"-")||"outros";
  let file=base,suffix=2;
  while(usedFiles.has(file))file=base+"-"+suffix++;
  usedFiles.add(file);category.file=file;
 }
 const record=(row,withSynopsis=false)=>({
  id:row.item.id,title:row.item.title,logo:row.item.logo||"",
  group:row.item.group,m3uYear:row.year,rating:row.rating,
  genres:row.item.genres||"",shard:row.item.shard,catalogOrder:row.catalogOrder,
  ...(withSynopsis?{synopsis:getMeta(movieMeta,row.item.title).synopsis||""}:{})
 });
 const categoryData=categories.map(category=>{
  const ordered=buckets.get(category.name).slice().sort((a,b)=>
   (Number(b.year)||0)-(Number(a.year)||0)||
   (Number(b.rating)||0)-(Number(a.rating)||0)||
   a.catalogOrder-b.catalogOrder
  );
  return {name:category.name,count:category.count,file:category.file,items:ordered.map(record)};
 });
 const shelves=categoryData.map(category=>({
  name:category.name,count:category.count,items:category.items.slice(0,8)
 }));
 const slugs=new Set(heroAssetFiles.filter(name=>/^.+_2026_3x1\.jpg$/i.test(name)).map(name=>name.replace(/_2026_3x1\.jpg$/i,"")));
 const heroEntries=[];
 for(const line of heroText.split(/\r?\n/)){
  const match=line.match(/^\s*(?:\d+\.\s*)?(.+?),\s*(\d{4})\s*$/);
  if(!match||Number(match[2])!==2026)continue;
  const title=match[1].trim();
  const slug=title.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");
  if(slugs.has(slug))heroEntries.push({title,year:"2026"});
 }
 const heroItems=[],usedHero=new Set();
 for(const entry of heroEntries){
  const candidates=prepared.filter(row=>row.year==="2026"&&!usedHero.has(row.item.id)&&similarMovieTitle(row.item.title,entry.title));
  candidates.sort((a,b)=>Number(movieKey(b.item.title)===movieKey(entry.title))-Number(movieKey(a.item.title)===movieKey(entry.title))||a.catalogOrder-b.catalogOrder);
  if(candidates.length){heroItems.push(record(candidates[0],true));usedHero.add(candidates[0].item.id);}
 }
 return {total:movies.length,categories:categoryData.map(({name,count,file})=>({name,count,file})),years:[...years].sort((a,b)=>Number(b)-Number(a)),shelves,heroItems,categoryData};
}
function buildMovieRanking(text){
 const output=[];
 const pattern=/^\s*(\d+)\.\s*\[([\d.]+)\]\s*(.*?)\s*\|\s*TMDB:\s*(.*?)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*⭐([\d.]+)\s*\((\d+)\s+votos\)\s*\|\s*cat:\s*(.+?)\s*$/;
 for(const line of text.split(/\r?\n/)){
  const match=line.match(pattern);if(!match)continue;
  // Só mantemos títulos, ano e nota TMDB: categoria e pontuação combinada
  // não participam mais do carregamento nem da ordenação dos cards.
  output.push(row([match[3].trim(),match[4].trim(),match[5],match[6],match[7]]).trimEnd());
 }
 return output.join("\n")+"\n";
}
async function buildMeta(raw,folder,compressedIndex=false){
 const lines=raw.split(/\r?\n/).filter(x=>/Titulo:\s*/.test(x)),index=[];
 for(let start=0;start<lines.length;start+=250){
  const shard=String(Math.floor(start/250)+1).padStart(4,"0"),page=lines.slice(start,start+250);
  await gzip(folder+"/details-"+shard+".txt.gz",page.join("\n")+"\n");
  for(const line of page){
   const light=line.replace(/\s*\|\s*Sinopse:\s*.*?(?=\s*\|\s*Entrada:)/,"").replace(/\s*\|\s*Entrada:/," | Shard: "+shard+" | Entrada:");
   index.push(light);
  }
 }
 const indexText=index.join("\n")+"\n";
 if(compressedIndex)await gzip(folder+"/index.txt.gz",indexText);
 else await plain(folder+"/index.txt",indexText);
}

await rm(OUT,{recursive:true,force:true});
await mkdir(OUT,{recursive:true});
const movieMetaText=await source("detalhes.txt"),seriesMetaText=await source("detalhes_series.txt"),movieRankingText=await source("filmes_ordenados.txt");
const movieHeroText=await source("Avaliação.txt"),movieLaunchText=await source("filmes_2026_lancamentos.txt");
const movieMeta=metaMap(movieMetaText),seriesMeta=metaMap(seriesMetaText);
await buildMeta(movieMetaText,"metadata/movies",true);
await buildMeta(seriesMetaText,"metadata/series");
await gzip("detalhes.txt.gz",movieMetaText);
await gzip("detalhes_series.txt.gz",seriesMetaText);

const movieGroups=new Map();
for(const path of MOVIES){
 for(const e of entries(await source(path))){
  const tvg=attr(e.info,"tvg-name"),group=attr(e.info,"group-title")||"Outros",m=getMeta(movieMeta,e.title);
  const year=m.year||yearOf(tvg)||yearOf(e.title)||yearOf(group.split("|").pop());
  const key=movieKey(e.title)+"|"+year;
  if(!movieGroups.has(key))movieGroups.set(key,{key,id:"m"+createHash("sha1").update(key).digest("hex").slice(0,14),title:e.title,logo:attr(e.info,"tvg-logo"),group,year,rating:m.rating||"",genres:m.genres||"",entries:[]});
  const item=movieGroups.get(key);item.group=group;if(!item.logo)item.logo=attr(e.info,"tvg-logo");item.entries.push(e);
 }
}
const movies=[...movieGroups.values()],movieIndex=["#FILMY-MOVIES-V1"];
for(let start=0;start<movies.length;start+=240){
 const shard=String(Math.floor(start/240)+1).padStart(4,"0"),page=movies.slice(start,start+240);let data="#EXTM3U\n";
 for(const item of page){
  item.shard=shard;
  movieIndex.push(row([item.id,item.title,item.logo,item.group,item.year,item.rating,item.genres,shard]).trimEnd());
  for(const e of item.entries)data+=addAttr(e.info,"filmy-id",item.id)+"\n"+e.url+"\n";
 }
 await gzip("movies/details-"+shard+".m3u.gz",data);
}
await gzip("movies/index.txt.gz",movieIndex.join("\n")+"\n");
await gzip("movies/ranking.txt.gz",buildMovieRanking(movieRankingText));
const movieHeroAssetFiles=await readdir(join(ROOT,"Logo Filmes 2026"));
const movieHomeIndex=buildMovieHomeIndex(movies,movieRankingText,movieLaunchText,movieHeroText,movieHeroAssetFiles,movieMeta);
const {categoryData:movieCategoryData,...movieHomeManifest}=movieHomeIndex;
await gzip("movies/home.json.gz",JSON.stringify(movieHomeManifest));
for(const category of movieCategoryData){
 await gzip("movies/categories/"+category.file+".json.gz",JSON.stringify(category.items));
}

const logoText=await source("series_logos.txt"),logos=new Map();
for(const line of logoText.split(/\r?\n/)){const p=line.indexOf("\t");if(p<0)continue;const raw=line.slice(0,p).replace(/^#+/,"").trim(),url=line.slice(p+1).trim();if(!raw||!/^https?:\/\//i.test(url))continue;const base=raw.replace(/\s+S\d{1,2}E\d{1,3}\b.*$/i,"").trim(),key=norm(base);if(key&&!logos.has(key))logos.set(key,url);}
const seriesMap=new Map();
for(const path of SERIES){
 for(const e of entries(await source(path))){
  const m=e.title.match(/^(.*?)\s+S(\d{1,2})E(\d{1,3})\b/i),base=(m?m[1]:e.title).trim(),key=norm(base);
  if(!seriesMap.has(key))seriesMap.set(key,{key,id:"s"+createHash("sha1").update(key).digest("hex").slice(0,14),title:base,logo:logos.get(key)||attr(e.info,"tvg-logo"),group:attr(e.info,"group-title")||"Séries | Outros",entries:[],episodeKeys:new Set()});
  const item=seriesMap.get(key),logo=logos.get(key)||attr(e.info,"tvg-logo"),entryGroup=attr(e.info,"group-title")||"Séries | Outros";item.group=preferSeriesGroup(item.group,entryGroup);if(!item.logo||logos.has(key))item.logo=logo;
  item.entries.push(e);item.episodeKeys.add((m?m[2]:"1")+":"+(m?m[3]:item.entries.length));
 }
}
const series=[...seriesMap.values()],seriesIndex=["#FILMY-SERIES-V1"],shards=[];
let shardNo=1,count=0,groupList=[];
for(const item of series){
 if(count&&count+item.entries.length>1800){shards.push({id:String(shardNo).padStart(4,"0"),groups:groupList});shardNo++;count=0;groupList=[];}
 item.shard=String(shardNo).padStart(4,"0");groupList.push(item);count+=item.entries.length;
}
if(groupList.length)shards.push({id:String(shardNo).padStart(4,"0"),groups:groupList});
for(const shard of shards){
 let data="#EXTM3U\n";
 for(const item of shard.groups){
  const m=getMeta(seriesMeta,item.title);
  seriesIndex.push(row([item.id,item.title,item.logo,item.group,m.year||"",m.rating||"",item.shard,item.episodeKeys.size]).trimEnd());
  for(const e of item.entries)data+=addAttr(e.info,"filmy-series",item.id)+"\n"+e.url+"\n";
 }
 await gzip("series/details-"+shard.id+".m3u.gz",data);
}
await plain("series/index.txt",seriesIndex.join("\n")+"\n");

await plain("Avaliação.txt",movieHeroText);
for(const path of ["avaliação series.txt","novelas_mais_bem_avaliadas.txt","CanaisOn.m3u"])await plain(path,await source(path));
await plain("filmes_2026_lancamentos.txt",movieLaunchText);
digest.update("scripts/build-catalog.mjs").update(await readFile(join(ROOT,"scripts/build-catalog.mjs")));
const version=BUILD_VERSION+"-"+digest.digest("hex").slice(0,20);
await plain("version.txt",version+"\n");
console.log("FILMY catalog built",{
 version,movies:movies.length,movieShards:Math.ceil(movies.length/240),
 series:series.length,seriesShards:shards.length,
 movieEntries:movies.reduce((n,x)=>n+x.entries.length,0),
 episodeEntries:series.reduce((n,x)=>n+x.entries.length,0)
});
