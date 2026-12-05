export async function recoverMessages({latest, newest, loadBefore, maxPages = 8}) {
  if (!newest || latest.length < 45 || latest[0].seq <= newest) return {messages:latest, gap:false};
  const pages = [latest];
  let edge = latest[0].seq;
  for (let count = 0; count < maxPages; count++) {
    const page = await loadBefore(edge);
    if (!page.length) return {messages:pages.reverse().flat(),gap:false};
    if (page[0].seq >= edge) break;
    pages.push(page.filter((message)=>message.seq>newest));
    edge=page[0].seq;
    if (edge<=newest || page.length<45) return {messages:pages.reverse().flat(),gap:false};
  }
  return {messages:latest,gap:true};
}
