const attr=(line,key)=>{const m=line.match(new RegExp(key+'="([^"]*)"'));return m?m[1]:"";};
const extractYear=value=>{const m=String(value||"").match(/(?:^|[\s(\[\-–])((?:19|20)\d{2})(?:[)\]])?\s*$/);return m?m[1]:"";};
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
 try{self.postMessage({id,result:task==="parseMeta"?parseMeta(text||""):parseM3U(text||"")});}
 catch(error){self.postMessage({id,error:String(error?.message||error)});}
};
