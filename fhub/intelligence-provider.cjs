'use strict';

const providers = ['ollama', 'lmstudio', 'compatible'];
const maxResponse = 2 * 1024 * 1024;

function origin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Укажите локальный HTTP-адрес с портом'); }
  if (url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) ||
      !url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Разрешён только локальный HTTP-адрес с портом, например http://127.0.0.1:11434');
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.origin;
}

async function request(profile, path, body, signal) {
  if (!providers.includes(profile.provider)) throw new Error('Неизвестный провайдер');
  const headers = { Accept: 'application/json, text/event-stream' };
  if (body) headers['Content-Type'] = 'application/json';
  if (profile.key) headers.Authorization = `Bearer ${profile.key}`;
  let response;
  try {
    response = await fetch(origin(profile.endpoint) + path, { method:body?'POST':'GET',
      headers, body:body?JSON.stringify(body):undefined, redirect:'error', signal });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('Локальный сервер недоступен. Проверьте адрес и запустите сервер модели');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new Error('Сервер отклонил ключ доступа');
    if (response.status === 404) throw new Error('Модель или API не найдены. Проверьте имя и совместимость сервера');
    if (response.status === 429) throw new Error('Локальный сервер ограничил частоту запросов. Повторите позже');
    throw new Error(`Локальный сервер вернул HTTP ${response.status}. Проверьте его журнал`);
  }
  return response;
}

async function* lines(response) {
  if (!response.body) throw new Error('Сервер не вернул ответ');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxResponse) throw new Error('Ответ превышает лимит');
      pending += decoder.decode(value, {stream:true});
      const parts = pending.split(/\r?\n/);
      pending = parts.pop();
      yield* parts;
    }
    pending += decoder.decode();
    if (pending) yield pending;
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}

function json(raw) {
  try { return JSON.parse(raw); } catch { throw new Error('Локальный сервер вернул данные в неизвестном формате'); }
}

async function models(profile, signal = AbortSignal.timeout(8000)) {
  const ollama = profile.provider === 'ollama';
  const response = await request(profile,ollama?'/api/tags':'/v1/models',null,signal);
  let raw = '';
  for await (const line of lines(response)) raw += line;
  const parsed = json(raw);
  const items = ollama ? parsed.models : parsed.data;
  if (!Array.isArray(items)) throw new Error('Сервер не вернул список моделей');
  return items.filter((item)=>item && typeof (ollama?item.name:item.id)==='string').slice(0,200).map((item)=>({
    id: String(ollama?item.name:item.id).slice(0,200),
    version: typeof item.digest==='string'?item.digest.slice(0,80):null,
    family: typeof item.details?.family==='string'?item.details.family.slice(0,80):null,
  }));
}

async function generate(profile, messages, {signal,onDelta}) {
  const ollama=profile.provider==='ollama';
  const body={model:profile.model,messages,stream:true};
  if (ollama) body.options={num_predict:4096};
  else body.max_tokens=4096;
  const response=await request(profile,ollama?'/api/chat':'/v1/chat/completions',body,signal);
  let output='', usage=null, final=false, event=[], plain='';
  const append=(data)=>{
    if (data.error) throw new Error('Провайдер прервал генерацию. Проверьте его журнал');
    const delta=ollama?data.message?.content:data.choices?.[0]?.delta?.content ?? data.choices?.[0]?.message?.content;
    if (typeof delta==='string' && delta) {
      output+=delta;
      if(output.length>100000) throw new Error('Ответ превышает лимит');
      onDelta(delta);
    }
    const input=ollama?data.prompt_eval_count:data.usage?.prompt_tokens;
    const completion=ollama?data.eval_count:data.usage?.completion_tokens;
    if(Number.isSafeInteger(input)&&Number.isSafeInteger(completion)&&input>=0&&completion>=0) usage={input,output:completion};
    final ||= ollama ? data.done===true : Boolean(data.choices?.[0]?.finish_reason);
  };
  const sse=response.headers.get('content-type')?.includes('text/event-stream');
  for await(const line of lines(response)) {
    if (ollama && line.trim()) append(json(line));
    else if (sse) {
      if (line.startsWith('data:')) event.push(line.slice(5).trimStart());
      if (!line && event.length) {
        const payload=event.join('\n');
        event=[];
        if(payload==='[DONE]') { final=true; break; }
        append(json(payload));
      }
    } else plain+=line;
  }
  if(event.length) {
    const payload=event.join('\n');
    if(payload==='[DONE]') final=true;
    else append(json(payload));
  }
  if(plain) append(json(plain));
  if(!final || !output.trim()) throw new Error('Сервер прервал ответ или вернул пустой текст');
  return {output,usage};
}

module.exports={generate,models,origin,providers};
