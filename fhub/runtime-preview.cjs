'use strict';

const http=require('node:http');
const {Duplex}=require('node:stream');
const {randomUUID}=require('node:crypto');

const bridge=`const net=require('node:net');const s=net.connect(Number(process.argv[1]),'127.0.0.1');
s.on('error',()=>process.exitCode=1);s.on('close',()=>process.stdin.destroy());process.stdin.pipe(s);s.pipe(process.stdout);`;
const forbidden=new Set(['authorization','proxy-authorization','x-fhub-preview','forwarded','x-forwarded-for','x-forwarded-host',
  'x-forwarded-proto','proxy-connection','transfer-encoding','connection','upgrade','te','trailer']);
const bodyLimit=4*1024*1024;
const pathOnly=(value)=>String(value||'').split(/[?#]/)[0].slice(0,320);
const clientMethods=new Set(['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']);

function tunnel(container,port,onClosed){
  const child=container.process(['node','-e',bridge,String(port)],'');
  child.stderr.resume();
  let activeTimer;
  const stream=new Duplex({
    read(){child.stdout.resume();},
    write(chunk,_encoding,done){child.stdin.write(chunk,done);},
    final(done){child.stdin.end(done);},
    destroy(error,done){clearTimeout(activeTimer);child.kill();done(error);},
  });
  child.stdout.on('data',(chunk)=>{if(!stream.push(chunk))child.stdout.pause();});
  child.stdout.once('end',()=>stream.push(null));
  child.once('error',(error)=>stream.destroy(error));
  child.once('close',(code)=>{if(code)stream.destroy(new Error('Контейнер не отвечает'));else stream.destroy();});
  child.stdin.on('error',(error)=>stream.destroy(error));
  stream.once('close',onClosed);
  stream.setKeepAlive=()=>stream;
  stream.setNoDelay=()=>stream;
  stream.setTimeout=(ms,callback)=>{
    clearTimeout(activeTimer);
    if(ms>0){activeTimer=setTimeout(()=>stream.emit('timeout'),ms);activeTimer.unref();}
    if(callback)stream.once('timeout',callback);
    return stream;
  };
  stream.remoteAddress='127.0.0.1';
  return stream;
}

function allowedRequest(request,authority,key){
  return request.headers.host===authority && request.headers['x-fhub-preview']===key &&
    typeof request.url==='string' && request.url.startsWith('/') && !request.url.startsWith('//') && !/[\r\n]/.test(request.url);
}
function filterHeaders(input,authority){
  const result={};
  for(const [name,value] of Object.entries(input))if(!forbidden.has(name.toLowerCase()))result[name]=value;
  result.host=authority;
  return result;
}

class PreviewProxy{
  constructor(container,port,network){this.container=container;this.port=port;this.network=network;this.key=randomUUID();this.sockets=new Set();}
  start(){
    this.authority='127.0.0.1:'+this.port;
    this.origin='http://'+this.authority;
    this.server=http.createServer((request,response)=>this.http(request,response));
    this.server.maxConnections=36;
    this.server.requestTimeout=30000;
    this.server.headersTimeout=8000;
    this.server.on('upgrade',(req,socket,head)=>this.upgrade(req,socket,head));
    this.server.on('connection',(socket)=>{this.sockets.add(socket);socket.once('close',()=>this.sockets.delete(socket));});
    return new Promise((resolve,reject)=>{
      const fail=(error)=>reject(new Error(error.code==='EADDRINUSE'?'Порт занят. Выберите другой порт, затем повторите запуск.':
        'Не удалось открыть локальный порт предпросмотра'));
      this.server.once('error',fail);
      this.server.listen(this.port,'127.0.0.1',()=>{this.server.removeListener('error',fail);this.server.on('error',()=>{});resolve();});
    });
  }
  socket(){
    const socket=tunnel(this.container,this.port,()=>this.sockets.delete(socket));
    this.sockets.add(socket);
    return socket;
  }
  http(request,response){
    if(!allowedRequest(request,this.authority,this.key)){response.writeHead(403).end();return;}
    if(!clientMethods.has(request.method)||Number(request.headers['content-length']||0)>bodyLimit){response.writeHead(413).end();return;}
    const since=Date.now();
    const bridgeAgent=new http.Agent({keepAlive:false,maxSockets:1});
    bridgeAgent.createConnection=()=>this.socket();
    let upstream;
    try{upstream=http.request({hostname:'127.0.0.1',port:this.port,path:request.url,
      method:request.method,agent:bridgeAgent,headers:filterHeaders(request.headers,this.authority)});}
    catch{response.writeHead(502).end();return;}
    let count=0,sent=0,ended=false;
    const note=(status,error)=>{
      if(ended)return;ended=true;
      this.network({method:request.method,path:pathOnly(request.url),status,ms:Date.now()-since,bytes:sent,error});
    };
    upstream.on('response',(answer)=>{
      const headers={...answer.headers,'x-content-type-options':'nosniff'};
      for(const name of ['connection','upgrade','x-fhub-preview','clear-site-data'])delete headers[name];
      response.writeHead(answer.statusCode,headers);
      answer.on('data',(chunk)=>{sent+=chunk.length;});
      answer.on('error',()=>{note(answer.statusCode,'Приложение оборвало ответ');response.destroy();});
      answer.on('end',()=>note(answer.statusCode,''));
      answer.pipe(response);
    });
    upstream.on('error',()=>{
      note(502,'Сервис Runtime недоступен');
      if(!response.headersSent)response.writeHead(502,{'Content-Type':'text/plain; charset=utf-8'}).end('Приложение ещё недоступно');
      else response.destroy();
    });
    upstream.setTimeout(30000,()=>upstream.destroy());
    request.on('data',(chunk)=>{count+=chunk.length;if(count>bodyLimit){note(413,'Тело запроса слишком большое');upstream.destroy();request.destroy();}});
    request.on('aborted',()=>upstream.destroy());
    response.on('close',()=>{upstream.destroy();bridgeAgent.destroy();});
    request.pipe(upstream);
  }
  upgrade(request,socket,head){
    if(!allowedRequest(request,this.authority,this.key)||request.headers.upgrade?.toLowerCase()!=='websocket'||
      request.headers.origin!==this.origin){socket.destroy();return;}
    let relay;
    try{relay=this.socket();}catch{socket.destroy();return;}
    const headers=filterHeaders(request.headers,this.authority);
    const raw=['GET '+request.url+' HTTP/1.1','Connection: Upgrade','Upgrade: websocket'];
    for(const [name,value] of Object.entries(headers))raw.push(name+': '+value);
    relay.write(raw.join('\r\n')+'\r\n\r\n');
    if(head.length)relay.write(head);
    socket.on('error',()=>relay.destroy());relay.on('error',()=>socket.destroy());
    socket.on('close',()=>relay.destroy());relay.on('close',()=>socket.destroy());
    socket.pipe(relay).pipe(socket);
  }
  async ready(){
    try{
      return await new Promise((resolve)=>{
        const request=http.get(this.origin+'/',{headers:{'x-fhub-preview':this.key},timeout:600,agent:false},(response)=>{
          response.resume();resolve(response.statusCode>=200&&response.statusCode<400);
        });
        request.on('error',()=>resolve(false));request.on('timeout',()=>request.destroy());
      });
    }catch{return false;}
  }
  stop(){
    for(const socket of this.sockets)socket.destroy();
    this.sockets.clear();
    this.server?.close();
  }
}

function sameOrigin(raw,origin){
  try{
    const url=new URL(raw);
    return !url.username&&!url.password&&(url.origin===origin||url.origin==='ws'+origin.slice(4));
  }catch{return false;}
}

function createPreview({BrowserView,session,window,proxy,emit}){
  const profile=session.fromPartition('fhub-preview-'+randomUUID());
  profile.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  profile.setPermissionCheckHandler(()=>false);
  profile.on('will-download',(event)=>event.preventDefault());
  profile.webRequest.onBeforeRequest((request,callback)=>callback({cancel:!sameOrigin(request.url,proxy.origin)}));
  profile.webRequest.onBeforeSendHeaders((request,callback)=>{
    const headers=Object.fromEntries(Object.entries(request.requestHeaders).filter(([name])=>name.toLowerCase()!=='x-fhub-preview'));
    if(sameOrigin(request.url,proxy.origin)) headers['X-FHub-Preview']=proxy.key;
    callback({requestHeaders:headers});
  });
  const view=new BrowserView({webPreferences:{session:profile,sandbox:true,contextIsolation:true,nodeIntegration:false,
    nodeIntegrationInSubFrames:false,webviewTag:false,webSecurity:true,devTools:false,spellcheck:false}});
  const contents=view.webContents;
  let attached=false;
  contents.setWindowOpenHandler(()=>({action:'deny'}));
  const allow=(event,url)=>{if(!sameOrigin(url,proxy.origin)||!url.startsWith('http:'))event.preventDefault();};
  contents.on('will-navigate',allow);
  contents.on('will-redirect',allow);
  contents.on('will-attach-webview',(event)=>event.preventDefault());
  contents.on('console-message',(_event,level,message,line,source)=>{
    emit({type:'log',source:'browser',level:['debug','info','warn','error'][level]||'info',
      text:String(message).slice(0,4000),path:source&&sameOrigin(source,proxy.origin)?pathOnly(new URL(source).pathname):'',line:Number.isInteger(line)&&line>0?line:undefined});
  });
  contents.on('did-fail-load',(_event,code,description,raw,main)=>{
    if(code!==-3)emit({type:'log',source:'browser',level:'error',text:description,path:sameOrigin(raw,proxy.origin)?pathOnly(new URL(raw).pathname):'',main});
  });
  const current=()=>{const result=contents.getURL();return sameOrigin(result,proxy.origin)?pathOnly(new URL(result).pathname):'/';};
  for(const name of ['did-navigate','did-navigate-in-page']){
    contents.on(name,()=>emit({type:'path',path:current(),back:contents.canGoBack(),forward:contents.canGoForward()}));
  }
  void (async()=>{
    try {
      await profile.setProxy({mode:'fixed_servers',proxyRules:'http=127.0.0.1:1;https=127.0.0.1:1',
        proxyBypassRules:'<-loopback>;127.0.0.1:'+proxy.port});
      await contents.loadURL('about:blank');
      contents.debugger.attach('1.3');
      await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument',{source:
        `for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','WebTransport']) {
          Object.defineProperty(globalThis,name,{value:undefined,writable:false,configurable:false});
        }`});
      await contents.loadURL(proxy.origin);
    } catch (error) {
      if(!contents.isDestroyed()) emit({type:'log',source:'browser',level:'error',text:'Не удалось запустить изолированный предпросмотр · '+String(error.message).slice(0,200)});
    }
  })();
  return {
    bounds(value){
      if(window.isDestroyed()||contents.isDestroyed())return;
      if(!value){if(attached){window.removeBrowserView(view);attached=false;}return;}
      const {width,height}=window.getContentBounds();
      const bounds={x:Math.min(width,Math.max(0,value.x)),y:Math.min(height,Math.max(0,value.y)),width:0,height:0};
      bounds.width=Math.max(0,Math.min(width-bounds.x,value.width));bounds.height=Math.max(0,Math.min(height-bounds.y,value.height));
      if(bounds.width<20||bounds.height<20){if(attached){window.removeBrowserView(view);attached=false;}return;}
      view.setBounds(bounds);
      if(!attached){window.addBrowserView(view);attached=true;}
    },
    go(action,value){
      if(action==='reload')contents.reload();
      if(action==='back'&&contents.canGoBack())contents.goBack();
      if(action==='forward'&&contents.canGoForward())contents.goForward();
      if(action==='zoom')contents.setZoomFactor(value);
      if(action==='open')contents.loadURL(proxy.origin+value).catch(()=>{});
    },
    destroy(){
      if(attached&&!window.isDestroyed())window.removeBrowserView(view);
      if(!contents.isDestroyed()){if(contents.debugger.isAttached())contents.debugger.detach();contents.destroy();}
      profile.webRequest.onBeforeRequest(null);
      profile.webRequest.onBeforeSendHeaders(null);
      void profile.clearStorageData().catch(()=>{});
    },
  };
}

module.exports={PreviewProxy,allowedRequest,createPreview,filterHeaders,sameOrigin,tunnel};
