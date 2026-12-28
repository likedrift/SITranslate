import {clipSpeechContextForModel,pcm16,type SpeechSettings,type SpeechUsage} from './core/speech';
import {speechProtocol,type SpeechProtocol} from './core/speech-protocol';
import {AudioClock} from './core/audio-clock';
import {AudioPreroll,PREROLL_SAMPLE_RATE} from './core/audio-preroll';
let stream:MediaStream|undefined,audio:AudioContext|undefined,monitor:AudioContext|undefined,socket:WebSocket|undefined,processor:AudioWorkletNode|undefined;
let sessionId='',generation=0,timer:ReturnType<typeof setInterval>|undefined,connectTimer:ReturnType<typeof setTimeout>|undefined;
let bytes=0,capturedSamples=0,lastSound=0,ready=false,retries=0,settings:SpeechSettings,testing=false;
let retryTimer:ReturnType<typeof setTimeout>|undefined;
let connectedAt=0,recognitionId='',suspended=false;
let protocol:SpeechProtocol|undefined,asrUsage:SpeechUsage|undefined;
const audioClock=new AudioClock(),preroll=new AudioPreroll();
const notify=(type:string,data:Record<string,unknown>={})=>chrome.runtime.sendMessage({type,sessionId,recognitionId,...data}).catch(()=>{});
function sendSamples(samples:Float32Array,at=Date.now()){
  if(!socket||socket.readyState!==WebSocket.OPEN||!protocol)return false;
  if(socket.bufferedAmount>256000){void fail('网络发送积压超过上限，已停止音频上传。请检查网络后重启。');return false;}
  const data=pcm16(samples),frame=protocol.audio(data);
  try{socket.send(frame instanceof Uint8Array?frame as Uint8Array<ArrayBuffer>:JSON.stringify(frame));}
  catch{void fail('语音上传中断，请检查网络后重新开启。');return false;}
  audioClock.upload(samples.length,at);bytes+=data.length;return true;
}
function flushPreroll(){
  // The ASR clock starts at the first uploaded sample, after any discarded or suspended audio.
  let firstSample=capturedSamples;
  for(const frame of preroll.drain()){
    if(!sendSamples(frame.samples,frame.at))return;
    firstSample-=frame.samples.length;
  }
  return Math.round(firstSample*1000/PREROLL_SAMPLE_RATE);
}
function disconnectRecognition(){
  ready=false;preroll.clear();audioClock.reset();if(connectTimer)clearTimeout(connectTimer);connectTimer=undefined;
  if(retryTimer)clearTimeout(retryTimer);retryTimer=undefined;
  const old=socket;socket=undefined;
  if(old){
    old.onopen=null;old.onclose=null;old.onerror=null;old.onmessage=null;
    try{if(old.readyState===WebSocket.OPEN&&protocol)old.send(JSON.stringify(protocol.finish));}catch{ /* Connection already lost. */ }
    old.close();
  }
  protocol=undefined;
  processor?.port.postMessage({reset:true});
}
async function cleanup(){generation++;suspended=true;disconnectRecognition();if(timer)clearInterval(timer);timer=undefined;
  if(processor){processor.port.onmessage=null;processor.disconnect();processor=undefined;}
  stream?.getTracks().forEach(t=>t.stop());stream=undefined;
  const previousAudio=audio,previousMonitor=monitor;
  audio=undefined;monitor=undefined;
  await Promise.all([previousAudio?.close().catch(()=>{}),previousMonitor?.close().catch(()=>{})]);
}
async function fail(message:string){void notify('speech:failed',{message});await cleanup();}
function connect(run:number){
  if(run!==generation||suspended)return false;
  let adapter:SpeechProtocol,ws:WebSocket;
  try{adapter=speechProtocol(settings);ws=new WebSocket(adapter.url);}
  catch{void fail('无法建立语音连接，请检查接口地址和网络后重新开启。');return false;}
  const usageBase={inputTokens:asrUsage?.inputTokens??0,outputTokens:asrUsage?.outputTokens??0};
  protocol=adapter;audioClock.reset();socket=ws;ready=false;
  connectTimer=setTimeout(()=>{if(run===generation&&socket===ws)void fail('语音服务连接超时，请检查网络、地域、Key 和模型权限。');},12000);
  ws.onopen=()=>{
    if(run!==generation||socket!==ws)return;
    try{ws.send(JSON.stringify(adapter.start));}
    catch{void fail('语音连接初始化失败，请检查网络后重新开启。');}
  };
  ws.onmessage=event=>{
    if(run!==generation||socket!==ws||typeof event.data!=='string')return;
    // Bound UTF-8 bytes, including word timings. Small messages need no extra allocation.
    if(event.data.length>262144||(event.data.length>87381&&new TextEncoder().encode(event.data).byteLength>262144)){void fail('语音服务返回数据过大，已停止。');return;}
    let data:any;try{data=JSON.parse(event.data);}catch{void fail('语音服务返回了无效响应。');return;}
    for(const result of adapter.parse(data)){
      if(result.kind==='ready'&&!ready){
        if(connectTimer)clearTimeout(connectTimer);connectTimer=undefined;
        const captureOffsetMs=flushPreroll();
        if(captureOffsetMs===undefined||run!==generation)return;
        ready=true;connectedAt=Date.now();void notify('speech:ready',{testing,captureOffsetMs});
      }
      if(result.kind==='failed'){void fail('百炼拒绝了语音请求。请检查 Key 所属地域、业务空间、余额、模型开通和识别参数。');return;}
      if(result.kind==='finished'){void fail('语音服务任务已结束，请点击开始重新连接。');return;}
      if(result.kind==='warning')void notify('speech:warning',{message:'一段语音识别失败，继续识别后续内容。'});
      if(result.kind==='usage'){const inputTokens=Math.max(asrUsage?.inputTokens??0,usageBase.inputTokens+result.usage.inputTokens),outputTokens=Math.max(asrUsage?.outputTokens??0,usageBase.outputTokens+result.usage.outputTokens);asrUsage={inputTokens,outputTokens,totalTokens:inputTokens+outputTokens};}
      if(result.kind==='transcript'&&ready){const receivedAt=Date.now(),sourceEndAt=result.audioEndMs===undefined?undefined:audioClock.endAt(result.audioEndMs);void notify('speech:transcript',{...result,receivedAt,sourceEndAt});}
    }
  };
  ws.onerror=()=>{};
  ws.onclose=event=>{
    if(run!==generation||socket!==ws)return;if(connectTimer)clearTimeout(connectTimer);connectTimer=undefined;
    const wasReady=ready;ready=false;preroll.clear(); // Drop the dead socket's audio. Later frames refill at most ~2s and flush on the next ready.
    if(wasReady&&Date.now()-connectedAt>30000)retries=0;
    const fatalCode=event.code===1008||event.code===4001||event.code===4003;
    const maxRetries=4;
    if(!fatalCode&&(wasReady||retries>0)&&retries<maxRetries&&!testing){
      retries++;
      const delayMs=Math.min(8000,1000*2**(retries-1));
      void notify('speech:warning',{reconnecting:true,message:`语音连接中断，正在重连（${retries}/${maxRetries}）；就绪后只补最近约 2 秒。`});
      retryTimer=setTimeout(()=>{retryTimer=undefined;if(socket===ws)connect(run);},delayMs);
    }else void fail('语音连接失败或已断开。请检查百炼地域、Key、余额或网络，再点击开始。');
  };
  return true;
}
async function start(m:any){
  const run=generation+1;
  await cleanup();
  if(run!==generation)return;
  sessionId=m.sessionId;recognitionId=m.recognitionId??'';suspended=false;settings=m.settings;testing=!!m.testing;bytes=0;capturedSamples=0;lastSound=0;retries=0;asrUsage=undefined;
  if(!testing){
    try{
      const captured=await navigator.mediaDevices.getUserMedia({audio:{mandatory:{chromeMediaSource:'tab',chromeMediaSourceId:m.streamId}} as MediaTrackConstraints,video:false});
      if(run!==generation){captured.getTracks().forEach(t=>t.stop());return;}
      stream=captured;
      audio=new AudioContext({sampleRate:PREROLL_SAMPLE_RATE});await audio.resume();if(run!==generation)return;
      monitor=new AudioContext();await monitor.resume();if(run!==generation)return;
      monitor.createMediaStreamSource(stream).connect(monitor.destination); // Preserve original playback at the device sample rate.
      const source=audio.createMediaStreamSource(stream);
      await audio.audioWorklet.addModule(chrome.runtime.getURL('audio-worklet.js'));if(run!==generation)return;
      processor=new AudioWorkletNode(audio,'si-pcm');const silent=audio.createGain();silent.gain.value=0;source.connect(processor);processor.connect(silent);silent.connect(audio.destination);
      processor.port.onmessage=event=>{if(run!==generation)return;const samples=event.data as Float32Array;capturedSamples+=samples.length;
        if(samples.some(v=>Math.abs(v)>0.002))lastSound=capturedSamples;
        if(suspended)return;
        if(ready&&socket?.readyState===WebSocket.OPEN){sendSamples(samples);return;}
        if(!ready)preroll.push(samples);
      };
      for(const track of stream.getTracks())track.onended=()=>{if(run===generation)void fail('标签页音频采集已结束，请重新开启。');};
    }catch{if(run===generation)await fail('无法采集标签页声音。请重新加载扩展、刷新直播页，播放视频后从工具栏点击开始。');return false;}
  }
  if(!connect(run))return false;
  timer=setInterval(()=>{
    if(run!==generation)return;
    const seconds=Math.floor(capturedSamples/PREROLL_SAMPLE_RATE);
    const elapsed=Math.floor((capturedSamples-lastSound)/PREROLL_SAMPLE_RATE);
    const hasAudio=elapsed<5&&lastSound>0;
    void notify('speech:health',{seconds,sentBytes:bytes,hasAudio,silentSeconds:hasAudio?0:elapsed,asrUsage});
  },1000);
  return true;
}
chrome.runtime.onMessage.addListener((m,sender,respond)=>{
  if(m?.target!=='speech-offscreen'||sender.id!==chrome.runtime.id)return;
  if(m.action==='context'&&m.sessionId===sessionId&&typeof m.context==='string'&&settings){
    settings={...settings,context:clipSpeechContextForModel(m.context,settings.model)};
    respond({ok:true});return;
  }
  if(m.action==='suspend'&&m.sessionId===sessionId){suspended=true;recognitionId=m.recognitionId;disconnectRecognition();respond({ok:true});return;}
  if(m.action==='resume'&&m.sessionId===sessionId&&m.recognitionId===recognitionId){
    if(!suspended){respond({ok:true});return;}
    processor?.port.postMessage({reset:true});suspended=false;retries=0;
    respond({ok:connect(generation)});return;
  }
  if(m.action==='stop'){void cleanup().then(()=>respond({ok:true}));return true;}
  if(m.action==='start'){void start(m).then(ok=>respond({ok:ok===true}),()=>fail('无法启动音频服务。').then(()=>respond({ok:false})));return true;}
});
