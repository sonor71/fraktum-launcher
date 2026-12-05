import { CallMesh, stopStream } from '../../fhub/comms-rtc.mjs';
let mesh;
let myself;
const streams=new Map(), incoming=new Map(), roster=new Map();
const callContext={room:'a0000000-0000-4000-8000-000000000001',call:'a0000000-0000-4000-8000-000000000002',device:'a0000000-0000-4000-8000-000000000003'};
const command=(op,args={})=>window.fixture.command({op,...callContext,...args});

window.fixture.onSignal((packet)=>{void mesh?.receive(packet);});
window.ready=true;
window.join=(me,others)=>{
  myself=me;
  mesh=new CallMesh({me,configuration:{iceServers:[]},emit:(peer,payload)=>window.fixture.signal({to:peer.id,payload}),
    onConnection:(id,state)=>roster.set(id,state),onError:(error)=>console.error(String(error)),
    onStream:(id,slot,stream)=>{
      const key=id+':'+slot;
      const previous=incoming.get(key);
      if(!stream){if(previous){previous.srcObject=null;previous.remove();incoming.delete(key);}return;}
      const video=document.createElement(slot==='screen'||slot==='camera'?'video':'audio');
      video.srcObject=stream;video.autoplay=true;video.muted=true;
      document.body.append(video);incoming.set(key,video);
    }});
  mesh.update(others);
};
window.joinMesh=(subjects)=>mesh.update(subjects);
window.mic=async()=>{
  await command('mediaGrant',{kind:'microphone'});
  const stream=await navigator.mediaDevices.getUserMedia({video:false,audio:true});
  streams.set('microphone',stream);
  await mesh.setTrack('microphone',stream.getAudioTracks()[0]);
};
window.camera=async()=>{
  await command('mediaGrant',{kind:'camera'});
  const stream=await navigator.mediaDevices.getUserMedia({video:true,audio:false});
  streams.set('camera',stream);
  await mesh.setTrack('camera',stream.getVideoTracks()[0]);
};
window.remoteFullscreen=()=>[...incoming].find(([name,video])=>name.endsWith(':screen')&&video.videoWidth)?.[1].requestFullscreen();
window.mute=()=>{streams.get('microphone').getAudioTracks()[0].enabled=false;};
window.muted=()=>streams.get('microphone').getAudioTracks()[0].enabled===false;
window.unauthorizedMic=async()=>navigator.mediaDevices.getUserMedia({audio:true}).then((stream)=>{stopStream(stream);return false;},()=>true);
window.sources=()=>command('displaySources');
window.prepare=(catalog,item)=>command('displayGrant',{token:catalog.token,source:item.id,audio:false});
window.share=()=>navigator.mediaDevices.getDisplayMedia({video:{frameRate:15}}).then(async(stream)=>{
  stopStream(streams.get('screen'));streams.set('screen',stream);
  await mesh.setTrack('screen',stream.getVideoTracks()[0]);
  return stream.getVideoTracks()[0].getSettings();
}).catch((error)=>{throw new Error(error.name+': '+error.message);});
window.captureButton=()=>{
  document.getElementById('fixture-capture')?.remove();
  const button=document.createElement('button');
  button.id='fixture-capture';
  button.textContent='Start fixture capture';
  button.style='position:fixed;left:8px;top:8px;z-index:90';
  button.onclick=()=>{
    window.captureResult=window.share().then((settings)=>({settings}),error=>({error:error.message}));
  };
  document.body.append(button);
  const rect=button.getBoundingClientRect();
  return {x:Math.round(rect.left+rect.width/2),y:Math.round(rect.top+rect.height/2)};
};
window.video=()=>[...incoming].filter(([key,video])=>key.endsWith(':screen')&&video.videoWidth>0).map(([key,video])=>[key,video.videoWidth,video.videoHeight]);
window.metrics=async()=>{
  const results={};
  for(const [id,peer] of mesh.members) {
    const stats=await peer.pc.getStats();
    results[id]={state:peer.pc.connectionState, audio:[...stats.values()].some((report)=>report.type==='inbound-rtp'&&(report.kind||report.mediaType)==='audio'&&report.bytesReceived>0),
      video:[...stats.values()].some((report)=>report.type==='inbound-rtp'&&(report.kind||report.mediaType)==='video'&&report.framesDecoded>0)};
  }
  return results;
};
window.stopAll=()=>{
  const tracks=[...streams.values()].flatMap((stream)=>stream.getTracks());
  for(const stream of streams.values())stopStream(stream);
  mesh.close();
  return {me:myself,tracks:tracks.map((track)=>track.readyState),peers:mesh.members.size};
};
