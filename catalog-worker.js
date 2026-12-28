const attr=(line,key)=>{const m=line.match(new RegExp(key+'="([^"]*)"'));return m?m[1]:"";};
const decode=value=>{try{return decodeURIComponent(value||"");}catch{return value||"";}};
const normalize=value=>String(value||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
const movieKey=value=>normalize(String(value||"").replace(/\.(mp4|mkv|avi|mov)$/i,"").replace(/\b(19|20)\d{2}\b/g," ").replace(/\b(2160p|1080p|720p|480p|4k|uhd|web.?dl|bluray|brrip|hdtv)\b/gi," ").replace(/\b(dublado|legendado|dual.?audio|nacional|completo)\b/gi," "));
const extractYear=value=>{const m=String(value||"").match(/(?:^|[\s(\[\-–])((?:19|20)\d{2})(?:[)\]])?\s*$/);return m?m[1]:"";};
let movieSearchItems=null;
function parseM3U(text){
 const lines=text.split(/\r?\n/),out=[];
 for(let i=0;i<lines.length;i++){
  if(!lines[i].startsWith("#EXTINF"))continue;
  const info=lines[i],url=(lines[i+1]||"").trim();if(!url||url.startsWith("#"))continue;
  const boundary=info.match(/^(.*")\s*,(.*)$/),comma=info.indexOf(","),tvgName=attr(info,"tvg-name"),group=attr(info,"group-title")||"Outros";
  const title=(boundary?boundary[2]:comma>=0?info.slice(comma+1):tvgName).trim();
  out.push({title:title||tvgName||"Sem título",logo:attr(info,"tvg-logo"),group,id:attr(info,"tvg-id"),url,m3uYear:extractYear(tvgName)||extractYear(title)||extractYear(group.split("|").pop()),filmyId:attr(info,"filmy-id"),seriesKey:attr(info,"filmy-series")});
 }
 return out;
}
function parseMovieCategory(text){
 const parsed=JSON.parse(text||"[]");
 if(!Array.isArray(parsed))throw new Error("Índice de categoria inválido.");
 return parsed.map((item,index)=>({
  ...item,key:item.id,homeOnly:false,detailsLoaded:false,alternatives:[],
  catalogOrder:Number.isFinite(Number(item.catalogOrder))?Number(item.catalogOrder):index
 }));
}
function titleEditDistance(a,b){
 if(Math.abs(a.length-b.length)>2)return 3;
 let previous=Array.from({length:b.length+1},(_,index)=>index);
 for(let i=1;i<=a.length;i++){
  const row=[i];let minimum=i;
  for(let j=1;j<=b.length;j++){
   row[j]=Math.min(row[j-1]+1,previous[j]+1,previous[j-1]+(a[i-1]===b[j-1]?0:1));
   minimum=Math.min(minimum,row[j]);
  }
  if(minimum>2)return 3;
  previous=row;
 }
 return previous[b.length];
}
function movieTitleScore(candidate,query,queryWords){
 const name=candidate.name;
 if(!name)return null;
 if(name===query)return 0;
 if(name.startsWith(query+" "))return 1;
 if(name.startsWith(query))return 2;
 const titleWords=candidate.words;
 if(!queryWords.length||!titleWords.length)return null;
 let total=0;
 for(const word of queryWords){
  if(titleWords.includes(word)){total+=3;continue;}
  if(word.length<=3)return null;
  if(titleWords.some(titleWord=>titleWord.startsWith(word))){total+=4;continue;}
  if(name.includes(word)){total+=5;continue;}
  const limit=word.length>=8?2:1;
  if(titleWords.some(titleWord=>titleEditDistance(word,titleWord)<=limit)){total+=6;continue;}
  return null;
 }
 return total+10;
}
function searchMovieTitles(queryText){
 if(!Array.isArray(movieSearchItems))throw new Error("Índice de títulos não inicializado.");
 const query=normalize(queryText),queryWords=query.split(" ").filter(Boolean);
 if(!query)return [];
 const matches=[];
 for(const candidate of movieSearchItems){
  const score=movieTitleScore(candidate,query,queryWords);
  if(score!==null)matches.push({index:candidate.index,score});
 }
 matches.sort((a,b)=>a.score-b.score||a.index-b.index);
 return matches.map(match=>match.index);
}
function parseMovieIndex(text){
 const items=[];
 for(const line of text.split(/\r?\n/)){
  if(!line||line.startsWith("#"))continue;
  const fields=line.split("\t").map(decode);
  const [id,title,logo,group,year,rating,genres,shard]=fields;
  if(!id||!title)continue;
  items.push({id,key:id,title,logo,group,m3uYear:year||"",rating,genres,shard,detailsLoaded:false,alternatives:[]});
 }
 movieSearchItems=items.map((item,index)=>{
  const name=normalize(item.title);
  return {index,name,words:name.split(" ").filter(Boolean)};
 });
 return items;
}
function parseMovieRanking(text){
 const byTitle=new Map();
 for(const line of text.split(/\r?\n/)){
  if(!line)continue;
  const fields=line.split("\t").map(decode);
  const [catalogTitle,tmdbTitle,releaseDate,rating]=fields;
  const year=String(releaseDate||"").slice(0,4);
  if(!/^\d{4}$/.test(year)||!rating)continue;
  const tmdb={year,rating};
  const aliases=new Set([movieKey(catalogTitle),movieKey(tmdbTitle)]);
  for(const key of aliases){
   if(!key)continue;
   let years=byTitle.get(key);
   if(!years){years=new Map();byTitle.set(key,years);}
   if(!years.has(year))years.set(year,tmdb);
  }
 }
 return {byTitle};
}
function parseMeta(text){
 const out=[];
 for(const line of text.split(/\r?\n/)){
  const title=(line.match(/Titulo:\s*(.*?)\s*\|/)||[])[1];if(!title)continue;
  out.push({title,entry:(line.match(/Entrada:\s*(.*)$/)||[])[1]||title,year:(title.match(/\((\d{4})\)/)||[])[1]||"",rating:(line.match(/Nota TMDB:\s*([\d.]+)/)||[])[1]||"",genres:(line.match(/Gêneros:\s*(.*?)\s*\|/)||[])[1]||"",synopsis:(line.match(/Sinopse:\s*(.*?)\s*\|\s*Entrada:/)||[])[1]||"",shard:(line.match(/Shard:\s*(\d+)/)||[])[1]||""});
 }
 return out;
}
self.onmessage=event=>{
 const {id,task,text}=event.data||{};
 try{
  let result;
  if(task==="parseMeta")result=parseMeta(text||"");
  else if(task==="parseMovieIndex")result=parseMovieIndex(text||"");
  else if(task==="searchMovieTitles")result=searchMovieTitles(text||"");
  else if(task==="parseMovieCategory")result=parseMovieCategory(text||"[]");
  else if(task==="parseMovieRanking")result=parseMovieRanking(text||"");
  else result=parseM3U(text||"");
  self.postMessage({id,result});
 }
 catch(error){self.postMessage({id,error:String(error?.message||error)});}
};
