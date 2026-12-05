const slots = ['microphone','camera','screen','system'];
const types = ['audio','video','video','audio'];
export const screenModes = { '720p30':[1280,720,30,1600000], '1080p30':[1920,1080,30,2600000], '1080p60':[1920,1080,60,4200000] };
export const initiates = (subject,other) => subject.localeCompare(other)<0;

export function stopStream(stream) {
  for (const track of stream?.getTracks() || []) track.stop();
}

export class CallMesh {
  constructor({ me, configuration, emit, onStream, onConnection, onError, create = (config) => new RTCPeerConnection(config) }) {
    Object.assign(this,{me,configuration,emit,onStream,onConnection,onError,create});
    this.members=new Map();
    this.tracks=new Map();
    this.mode='1080p30';
  }

  update(roster) {
    for (const [id,peer] of this.members) {
      if (!roster.some((person)=>person.member_id===id && person.device===peer.device)) this.remove(id);
    }
    for (const person of roster) {
      const id=person.member_id;
      if (id===this.me || this.members.has(id)) continue;
      const pc=this.create(this.configuration);
      const peer={id,device:person.device,pc,lead:initiates(this.me,id),ice:[],queue:Promise.resolve(),started:Date.now(),restarted:0};
      this.members.set(id,peer);
      pc.onicecandidate=({candidate})=>{
        if (candidate) this.send(peer,{kind:'candidate',candidate:candidate.toJSON()});
      };
      pc.ontrack=({track,transceiver})=>{
        const index=Number(transceiver.mid);
        if (this.members.get(id)!==peer || !slots[index] || track.kind!==types[index]) return;
        this.onStream(id,slots[index],new MediaStream([track]));
      };
      const state=()=>this.onConnection(id,pc.connectionState);
      pc.onconnectionstatechange=state;
      pc.oniceconnectionstatechange=state;
      if (peer.lead) this.work(peer,()=>this.offer(peer,false));
    }
  }

  send(peer,payload) {
    if (this.members.get(peer.id)!==peer) return Promise.resolve();
    return Promise.resolve(this.emit(peer,payload)).catch((error)=>this.onError(error));
  }

  work(peer,operation) {
    peer.queue=peer.queue.then(async()=>{
      if (this.members.get(peer.id)===peer && peer.pc.signalingState!=='closed') await operation();
    }).catch((error)=>{if(this.members.get(peer.id)===peer)this.onError(error);});
    return peer.queue;
  }

  async offer(peer,restart) {
    const {pc}=peer;
    if (!pc.getTransceivers().length) {
      for (const type of types) pc.addTransceiver(type,{direction:'sendrecv'});
    }
    await this.loadTracks(peer);
    const offer=await pc.createOffer({iceRestart:restart});
    await pc.setLocalDescription(offer);
    await this.send(peer,{kind:'offer',sdp:pc.localDescription.sdp});
  }

  receive(signal) {
    const peer=this.members.get(signal.sender);
    if (!peer || peer.device!==signal.device) return Promise.resolve();
    const {pc}=peer;
    const packet=signal.payload;
    return this.work(peer,async()=>{
      if (packet.kind==='candidate') {
        if (!packet.candidate || typeof packet.candidate.candidate!=='string') return;
        if (pc.remoteDescription) await pc.addIceCandidate(packet.candidate).catch(()=>{});
        else if (peer.ice.length<128) peer.ice.push(packet.candidate);
        return;
      }
      if (typeof packet.sdp!=='string' || packet.sdp.length>22000) return;
      if (packet.kind==='offer' && !peer.lead) {
        await pc.setRemoteDescription({type:'offer',sdp:packet.sdp});
        for (const trx of pc.getTransceivers()) trx.direction='sendrecv';
        await this.loadTracks(peer);
        const answer=await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await this.send(peer,{kind:'answer',sdp:pc.localDescription.sdp});
      } else if (packet.kind==='answer' && peer.lead && pc.signalingState==='have-local-offer') {
        await pc.setRemoteDescription({type:'answer',sdp:packet.sdp});
      } else return;
      for (const candidate of peer.ice.splice(0)) await pc.addIceCandidate(candidate).catch(()=>{});
    });
  }

  async loadTracks(peer) {
    const senders=peer.pc.getTransceivers().map((item)=>item.sender);
    for (const [index,sender] of senders.entries()) {
      if (!slots[index]) continue;
      const track=this.tracks.get(slots[index]) || null;
      if (sender.track!==track) await sender.replaceTrack(track);
    }
    await this.tuneScreen(peer,false);
  }

  setTrack(slot,track) {
    if (!slots.includes(slot)) throw new Error('Неизвестный медиапоток');
    if (track) this.tracks.set(slot,track);
    else this.tracks.delete(slot);
    return Promise.all([...this.members.values()].map((peer)=>this.work(peer,()=>this.loadTracks(peer))));
  }

  async tuneScreen(peer,adapt) {
    const sender=peer.pc.getTransceivers()[2]?.sender;
    if (!sender?.track) return;
    const parameters=sender.getParameters();
    if (!parameters.encodings?.length) return;
    const [, , fps, bitrate]=screenModes[this.mode];
    const encoding=parameters.encodings[0];
    const scale=adapt?1.5:1;
    const cap=Math.min(fps,adapt?24:60);
    const target=adapt?Math.floor(bitrate*0.55):bitrate;
    if (encoding.maxBitrate===target && encoding.maxFramerate===cap && encoding.scaleResolutionDownBy===scale) return;
    encoding.maxBitrate=target;
    encoding.maxFramerate=cap;
    encoding.scaleResolutionDownBy=scale;
    parameters.degradationPreference='maintain-resolution';
    await sender.setParameters(parameters).catch(()=>{});
  }

  supervise(now = Date.now()) {
    for (const peer of this.members.values()) {
      const state=peer.pc.connectionState;
      if (peer.lead && (state==='failed' || (state==='disconnected' && now-peer.started>6000)) && now-peer.restarted>8000) {
        peer.restarted=now;
        this.work(peer,()=>this.offer(peer,true));
      }
      if (this.tracks.has('screen') && state==='connected' && now-(peer.adaptedAt||0)>5000) {
        peer.adaptedAt=now;
        this.work(peer,async()=>{
          const reports=await peer.pc.getTransceivers()[2]?.sender.getStats();
          if (!reports) return;
          const constrained=[...reports.values()].some((report)=>report.type==='outbound-rtp' && report.qualityLimitationReason==='bandwidth');
          await this.tuneScreen(peer,constrained);
        });
      }
    }
  }

  remove(id) {
    const peer=this.members.get(id);
    if (!peer) return;
    this.members.delete(id);
    peer.pc.ontrack=null;
    peer.pc.onicecandidate=null;
    peer.pc.close();
    for (const slot of slots) this.onStream(id,slot,null);
  }

  close() {
    for (const id of this.members.keys()) this.remove(id);
    this.tracks.clear();
  }
}
