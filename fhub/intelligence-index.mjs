import { clean, safeContextPath } from './intelligence-domain.mjs';

export const indexable=(entry)=>safeContextPath(entry.path)&&Number.isSafeInteger(entry.size)&&entry.size<=64000
  && /\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|rb|php|sql|css|scss|md|html|vue|svelte|ya?ml)$/i.test(entry.path)
  && !/\.(?:min|bundle)\.[cm]?js$/i.test(entry.path);

export function indexFile(entry,text) {
  const safe=clean(text);
  // Exclude the whole file when the scanner identifies sensitive content.
  if(safe!==text||text.includes('\0'))return null;
  const symbols=[...text.matchAll(/^\s*(?:(?:export|default|async|public|private|static)\s+)*(?:function|class|interface|def|struct|enum|type|fn)\s+([\w$]+)/gm)]
    .slice(0,200).map((token)=>token[1]);
  return {...entry,text,symbols};
}

export function searchIndex(entries,query) {
  const words=[...new Set(query.toLowerCase().match(/[\p{L}\p{N}_$-]{2,}/gu))].slice(0,16);
  if(!words.length)return [];
  return [...entries].map((item)=>{
    const source=item.text.toLowerCase(), path=item.path.toLowerCase(), symbols=item.symbols.join(' ').toLowerCase();
    const score=words.reduce((sum,word)=>sum+(path.includes(word)?8:0)+(symbols.includes(word)?5:0)+(source.includes(word)?2:0),0);
    const lines=item.text.split('\n'), at=lines.findIndex((line)=>words.some((word)=>line.toLowerCase().includes(word)));
    return {path:item.path, score,line:at<0?1:at+1,excerpt:lines.slice(Math.max(0,at-2), Math.max(at,0)+9).join('\n').slice(0,3000)};
  }).filter((item)=>item.score>0).sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)).slice(0,12);
}
