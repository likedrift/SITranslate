import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_SPEECH,STREAMING_MODEL} from '../src/core/speech.ts';

test('offscreen capture timestamps exclude discarded samples, preserve seek gaps and release all mocked resources',async t=>{
  // No real audio or network APIs are used. Each message represents 100 ms of digital silence.
  const events:any[]=[],sockets:MockSocket[]=[],tracks:{stopped:boolean;stop:()=>void}[]=[];
  const epoch=1_700_000_000_000;
  let now=epoch;
  t.mock.method(Date,'now',()=>now);
  let receive!:(m:any,sender:any,respond:(reply:any)=>void)=>unknown;
  let port:any,closed=0,refuseSocket=false,refuseSend=false;
  const replace=(key:string,value:unknown)=>{
    const prior=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(prior)Object.defineProperty(globalThis,key,prior);else Reflect.deleteProperty(globalThis,key);});
  };
  class MockAudio {
    audioWorklet={addModule:async()=>{}};
    async resume(){}
    async close(){closed++;}
    createGain(){return {gain:{value:1},connect(){}};}
    createMediaStreamSource(){return {connect(){}};}
  }
  class MockProcessor {
    port=port={postMessage(){}};
    connect(){}
    disconnect(){}
  }
  class MockSocket {
    static OPEN=1;
    readyState=1;bufferedAmount=0;frames=0;
    context?:string;
    taskId?:string;
    onopen?:()=>void;
    onmessage?:(event:{data:string})=>void;
    constructor(){
      if(refuseSocket)throw new Error('mock refusal');
      sockets.push(this);
    }
    send(raw:string|Uint8Array){
      if(refuseSend)throw new Error('mock upload failed');
      if(raw instanceof Uint8Array){this.frames++;return;}
      const packet=JSON.parse(raw);
      if(packet.header?.action==='run-task')this.taskId=packet.header.task_id;
      if(packet.type==='session.update')this.context=packet.session.input_audio_transcription.corpus?.text;
      if(packet.type==='input_audio_buffer.append')this.frames++;
    }
    emit(packet:object){this.onmessage?.({data:JSON.stringify(packet)});}
    ready(){this.emit(this.taskId?{header:{task_id:this.taskId,event:'task-started'}}:{type:'session.updated'});}
    close(){this.readyState=3;}
  }
  replace('chrome',{runtime:{id:'ext',getURL:(path:string)=>path,sendMessage:async(event:any)=>events.push(event),
    onMessage:{addListener:(handler:typeof receive)=>{receive=handler;}}}});
  replace('navigator',{mediaDevices:{getUserMedia:async()=>{
    const track={stopped:false,stop(){this.stopped=true;}};
    tracks.push(track);return {getTracks:()=>[track]};
  }}});
  replace('AudioContext',MockAudio);
  replace('AudioWorkletNode',MockProcessor);
  replace('WebSocket',MockSocket);
  await import('../src/offscreen.ts');
  const command=(action:string,recognitionId='one',model=DEFAULT_SPEECH.model)=>new Promise(resolve=>receive({
    action,recognitionId,sessionId:'session',target:'speech-offscreen',settings:{...DEFAULT_SPEECH,model,context:'原术语'},context:''
  },{id:'ext'},resolve));
  const capture=(count:number)=>{
    for(let i=0;i<count;i++){now+=100;port.onmessage({data:new Float32Array(1600)});}
  };
  try{
    await command('start');
    sockets[0].onopen?.();
    assert.equal(sockets[0].context,'原术语');
    capture(37);
    assert.equal(sockets[0].frames,0);
    sockets[0].ready();
    sockets[0].ready();
    assert.equal(sockets[0].frames,20);
    sockets[0].emit({type:'input_audio_buffer.speech_stopped',item_id:'one',audio_end_ms:150});
    sockets[0].emit({type:'conversation.item.input_audio_transcription.text',item_id:'one',text:'皆さん、',stash:'こんにちは。'});
    assert.equal(events.at(-1).sourceEndAt,epoch+1850);
    assert.equal(events.at(-1).receivedAt,epoch+3700);
    await command('context');
    assert.equal(sockets.length,1);
    await command('suspend','two');
    capture(53);
    await command('resume','two');
    sockets[1].onopen?.();
    assert.equal(sockets[1].context,undefined);
    capture(7);
    sockets[1].ready();
    assert.equal(sockets[1].frames,7);
    assert.deepEqual(events.filter(e=>e.type==='speech:ready').map(e=>e.captureOffsetMs),[1700,9000]);
  }finally{await command('stop');}
  assert.ok(sockets.every(ws=>ws.readyState===3));
  assert.ok(tracks[0].stopped);
  assert.equal(port.onmessage,null);
  assert.equal(closed,2);
  try{
    const started=now;
    assert.deepEqual(await command('start','streaming',STREAMING_MODEL),{ok:true});
    const ws=sockets.at(-1)!;
    ws.onopen?.();ws.ready();capture(8);
    const sentence={sentence_id:1,begin_time:0,end_time:770,sentence_end:false,text:'皆さん、こんにちは。',
      words:[{text:'皆さん、',fixed:true,end_time:350},{text:'こんにちは。',fixed:false,end_time:770}]};
    ws.emit({header:{task_id:ws.taskId,event:'result-generated'},payload:{output:{sentence}}});
    const event=events.at(-1);
    assert.equal(event.sourceEndAt,started+350);
    assert.equal(event.receivedAt,started+800);
    assert.deepEqual(event.wordEnds,[['皆さん、'.length,350]]);
    const words=Array.from({length:900},(_,i)=>({text:'語',fixed:true,begin_time:i*100,end_time:i*100+100,punctuation:''}));
    const large={header:{task_id:ws.taskId,event:'result-generated'},payload:{output:{sentence:{sentence_id:2,text:'語'.repeat(900),sentence_end:true,words}}}};
    assert.ok(JSON.stringify(large).length>64000);
    ws.emit(large);
    assert.equal(events.at(-1).text,'語'.repeat(900));
    ws.emit({padding:'語'.repeat(90000)});
    assert.equal(events.at(-1).type,'speech:failed');assert.match(events.at(-1).message,/过大/);
    assert.equal(event.text,'皆さん、');assert.equal(event.preview,'こんにちは。');
  }finally{await command('stop');}
  try{
    assert.deepEqual(await command('start'),{ok:true});
    await command('suspend','resuming');
    refuseSocket=true;
    assert.deepEqual(await command('resume','resuming'),{ok:false});
    assert.equal(events.at(-1).type,'speech:failed');
    assert.ok(tracks.at(-1)?.stopped);
    assert.equal(port.onmessage,null);
    refuseSocket=false;
    assert.deepEqual(await command('start'),{ok:true});
    sockets.at(-1)!.ready();
    refuseSend=true;
    capture(1);
    assert.equal(events.at(-1).type,'speech:failed');
    assert.ok(tracks.at(-1)?.stopped);
    assert.equal(port.onmessage,null);
    assert.equal(closed,8);
  }finally{await command('stop');}
});
