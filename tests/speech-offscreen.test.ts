import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_SPEECH} from '../src/core/speech.ts';

test('offscreen capture timestamps exclude discarded samples, preserve seek gaps and release all mocked resources',async t=>{
  // No real audio or network APIs are used. Each message represents 100 ms of digital silence.
  const events:any[]=[],sockets:MockSocket[]=[],tracks:{stopped:boolean;stop:()=>void}[]=[];
  let receive!:(m:any,sender:any,respond:(reply:any)=>void)=>unknown;
  let port:any,closed=0;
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
    onopen?:()=>void;
    onmessage?:(event:{data:string})=>void;
    constructor(){sockets.push(this);}
    send(raw:string){
      const packet=JSON.parse(raw);
      if(packet.type==='session.update')this.context=packet.session.input_audio_transcription.corpus?.text;
      if(packet.type==='input_audio_buffer.append')this.frames++;
    }
    ready(){this.onmessage?.({data:JSON.stringify({type:'session.updated'})});}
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
  const command=(action:string,recognitionId='one')=>new Promise(resolve=>receive({
    action,recognitionId,sessionId:'session',target:'speech-offscreen',settings:{...DEFAULT_SPEECH,context:'原术语'},context:''
  },{id:'ext'},resolve));
  const capture=(count:number)=>{
    for(let i=0;i<count;i++)port.onmessage({data:new Float32Array(1600)});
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
});
