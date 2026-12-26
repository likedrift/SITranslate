import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {VideoStatus} from '../src/core/types.ts';

test('an in-flight YouTube timeline cannot attach or translate after an SPA or media change',async t=>{
  const page={href:'https://www.youtube.com/watch?v=one'};
  const video={
    currentSrc:'blob:https://www.youtube.com/source-one',isConnected:true,textTracks:[],
    closest:()=>({}),getBoundingClientRect:()=>({width:640,height:360})
  };
  let receive:Function;
  const calls:string[]=[];
  const chrome={runtime:{
    id:'ext',
    onMessage:{addListener:(listener:Function)=>{receive=listener;},removeListener:()=>{}},
    sendMessage:async({type}:{type:string})=>{
      calls.push(type);
      const tracks=[{baseUrl:'https://www.youtube.com/api/timedtext?v=one',languageCode:'en'}];
      return {ok:true,data:type==='video:youtube-tracks'?{videoId:'one',tracks}:undefined};
    }
  }};
  const document=Object.assign(new EventTarget(),{querySelectorAll:()=>[video]});
  Object.assign(globalThis,{window:new EventTarget(),location:page,document,chrome});
  t.after(()=>{
    document.dispatchEvent(new Event('si-translate:teardown-video'));
    for(const key of ['window','location','document','chrome','__siVideoTranslate'])Reflect.deleteProperty(globalThis,key);
  });
  await import('../src/video.ts');
  const send=<T>(message:object)=>new Promise<T>(resolve=>receive(message,{id:'ext'},resolve));
  for(const change of ['route','media']){
    page.href='https://www.youtube.com/watch?v=one';
    let finish!:()=>void;
    const fetched=new Promise<void>(resolve=>{
      t.mock.method(globalThis,'fetch',()=>new Promise<Response>(reply=>{
        finish=()=>reply(Response.json({events:[{tStartMs:0,segs:[{utf8:'First video.'}]}]}));
        resolve();
      }));
    });
    const start=send<VideoStatus>({type:'video:start',config:{target:'zh-Hans',profileId:'test'}});
    await fetched;
    if(change==='route')page.href='https://www.youtube.com/watch?v=two';
    else video.currentSrc='blob:https://www.youtube.com/source-two';
    finish();
    const status=await start;
    assert.equal(status.state,'stopped');
    assert.match(status.message,/视频已切换/);
    assert.equal(await send({type:'video:seek',timeSec:2}),false);
    assert.ok(!calls.includes('translate'));
    assert.ok(!calls.includes('transcript:record'));
    t.mock.restoreAll();
  }
});
