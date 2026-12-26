import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LIVE_IDLE_MS,LiveReader,livePageMs,sentenceHoldMs,type LiveCaption} from '../src/core/live-reader.ts';
import {SmoothTextPacer} from '../src/core/live-pacer.ts';

function cue(id:string,at:number,final=true,text='这场演出马上就要开始了。',version=id):LiveCaption{
  return {id,version,source:'もうすぐライブが始まります。',text,final,arrivedAt:at,traceId:version};
}

test('Japanese short turns overlap only on the previous row and preserve the full reading window',()=>{
  // The browser replay starts with a greeting. The corrected date and question arrive together.
  const turns=[
    [0,'皆さん、こんにちは。','大家好。'],[120,'音聞こえますか','能听到声音吗？'],
    [550,'今週の配信は土曜日です。','这周六直播。'],[550,'来られますか？','能来吗？'],
    [2150,'まだ決まっていません','还没定。']
  ] as const;
  const reader=new LiveReader(),shown:number[]=[];
  for(let t=0;t<=4000;t++){
    let update=t%250===0||reader.nextSwitchAt===t;
    turns.forEach(([at,source,text],i)=>{
      if(t!==at)return;
      reader.receive({...cue(String(i),t,true,text),source},t,'sentence');
      update=true;
    });
    if(!update)continue;
    reader.tick(t,'sentence');
    const active=reader.current!;
    if(shown[Number(active.id)]!==undefined)continue;
    const i=shown.length;
    assert.equal(active.id,String(i));
    assert.equal(active.source,turns[i][1]);assert.equal(active.text,turns[i][2]);
    if(i){
      assert.ok(t-shown[i-1]>=650);
      assert.equal(reader.visiblePrevious?.text,turns[i-1][2]);
      assert.ok(reader.sharingPrevious);
    }
    if(i>=2)assert.ok(t-shown[i-2]>=sentenceHoldMs(turns[i-2][2]));
    shown.push(t);
  }
  assert.equal(shown.length,turns.length);
  assert.ok(shown[3]-turns[3][0]<=1600);
  assert.equal(reader.nextSwitchAt,undefined);
  assert.deepEqual(reader.dropped,[]);
});

test('six simultaneous short Japanese finals survive draft churn and each gets a turn within 4.5 s',()=>{
  const r=new LiveReader();
  for(let i=0;i<6;i++)r.receive(cue(String(i),0,true,i%2?'好的。':'一二三四五六七八九十'),0,'sentence');
  assert.equal(r.pending,5);
  for(let i=1;i<6;i++){
    const at=i*825;
    assert.equal(r.nextSwitchAt,at);
    r.tick(at-1,'sentence');
    assert.equal(r.current?.id,String(i-1));
    r.tick(at,'sentence');
    for(let j=0;j<4;j++)r.receive(cue('draft'+j,at,false,'预览'),at,'sentence');
    assert.equal(r.current?.id,String(i));
    assert.equal(r.visiblePrevious?.id,String(i-1));
    assert.ok(r.items.length<=8);
  }
  assert.equal(r.nextSwitchAt,undefined);
  assert.deepEqual(r.dropped.filter(c=>c.final),[]);
});

test('a long follow-up arriving just as a short turn advances does not evict another turn',()=>{
  for(const offset of [0,1]){
    const r=new LiveReader();
    for(let i=0;i<6;i++)r.receive(cue(String(i),0,true,'真的吗？'),0,'sentence');
    if(offset)r.tick(650,'sentence');
    r.receive(cue('long',650+offset,true,'长'.repeat(40)),650+offset,'sentence');
    const shown=[r.currentId];
    while(r.nextSwitchAt!==undefined&&shown.length<=6){
      r.tick(r.nextSwitchAt,'sentence');
      shown.push(r.currentId);
    }
    assert.deepEqual(shown,['1','2','3','4','5','long']);
    assert.deepEqual(r.dropped,[]);
  }
});

test('pure-Kanji Japanese short replies keep burst capacity and dual-row overlap',()=>{
  const turns=[
    ['大丈夫？','没事吧？'],['了解。','收到。'],['本当？','真的吗？'],
    ['土曜日！','周六！'],['10時！','10点！'],['最高！','太棒了！']
  ] as const;
  const r=new LiveReader();
  turns.forEach(([source,text],i)=>r.receive({...cue(String(i),0,true,text),source},0,'sentence'));
  assert.equal(r.pending,5);
  const shown=[r.currentId];
  while(r.nextSwitchAt!==undefined&&shown.length<turns.length){
    const at=r.nextSwitchAt;
    r.tick(at,'sentence');
    assert.ok(r.sharingPrevious);
    shown.push(r.currentId);
  }
  assert.deepEqual(shown,turns.map((_,i)=>String(i)));
  assert.deepEqual(r.dropped,[]);
});

test('overlap excludes drafts, long or multiline captions, other languages and manual review',()=>{
  const short=cue('one',0,true,'好了。');
  for(const other of [
    {...short,text:'这是超过十个字的完整句。'}, {...short,text:'分\n行'},
    {...short,source:'今週の週末の配信は皆さんの都合を見て決めたいです。'},
    {...short,source:'Are you ready?'},{...short,text:'Ready?'}
  ]){
    const r=new LiveReader();
    r.receive(other,0,'sentence');
    r.receive(cue('two',100,true,'到了。'),100,'sentence');
    assert.equal(r.nextSwitchAt,sentenceHoldMs(other.text));
  }
  const r=new LiveReader();
  r.receive(short,0,'sentence');
  r.receive(cue('two',100,false,'到'),100,'sentence');
  assert.equal(r.nextSwitchAt,undefined);
  r.receive(cue('two',200,true,'到了。'),200,'sentence');
  assert.equal(r.nextSwitchAt,650);
  r.receive({...short,version:'fixed',text:'还没好。',arrivedAt:600},600,'sentence');
  assert.equal(r.nextSwitchAt,1250);
  r.paused=true;r.tick(1300,'sentence');
  assert.equal(r.current?.text,'还没好。');assert.equal(r.nextSwitchAt,undefined);
  r.forward(1400);assert.equal(r.current?.id,'two');assert.equal(r.sharingPrevious,false);
  r.back(1500);r.paused=false;
  r.tick(1600,'balanced');assert.equal(r.nextSwitchAt,undefined);
  r.tick(1700,'live');assert.equal(r.current?.id,'two');
  r.reset();assert.equal(r.nextSwitchAt,undefined);
});

test('Japanese live talk replay keeps paired finals in order through quick interjections, a slow response and silence',()=>{
  // Fixed simulated provider arrivals and page ticks, with no audio or network.
  const utterances=[
    [1000,1400,1800,'皆さん、こんばんは。','大家晚上好。'],
    [1800,2000,2450,'聞こえてますか？','能听见吗？'],
    [2250,2500,2750,'あ、よかった。','啊，太好了。'],
    [3300,3600,4150,'ちょっと待ってね。','稍等一下。'],
    [5150,5600,5900,'右のイヤホンだけ音が出てないみたい。','好像只有右耳机没声音。'],
    [6650,7000,12100,'あれ、左じゃなくて右だよ。','咦，是右边，不是左边。'],
    [7750,12150,12200,'うん、直った。','嗯，修好了。'],
    [10100,12250,12400,'それじゃあ、始めましょう。','那我们开始吧。']
  ] as const;
  const reader=new LiveReader(),shown=new Map<string,number>();
  for(let t=0;t<=28000;t+=50){
    let update=t%250===0;
    utterances.forEach(([sourceEndAt,partial,final,source,text],i)=>{
      if(t!==partial&&t!==final)return;
      reader.receive({...cue(String(i),t,t===final,t===final?text:text.slice(0,2)),source,sourceEndAt},t,'sentence');
      update=true;
    });
    if(!update)continue;
    reader.tick(t,'sentence');
    const active=reader.visible(t);
    if(!active)continue;
    const [, ,ready,source,translation]=utterances[Number(active.id)];
    assert.equal(active.final,true);
    assert.equal(active.source,source);assert.equal(active.text,translation);
    assert.ok(t>=ready);
    if(!shown.has(active.id)){
      assert.ok(t-ready<=2600,`cue ${active.id} waited ${t-ready} ms after final`);
      shown.set(active.id,t);
    }
  }
  assert.deepEqual([...shown.keys()],utterances.map((_,i)=>String(i)));
  assert.deepEqual(reader.dropped,[]);
  assert.equal(reader.visible(28000),undefined);
});

test('sentence mode keeps all three queued finals when the next stream starts and advances before eviction',()=>{
  const reader=new LiveReader();
  reader.receive(cue('a',0,true,'长'.repeat(45)),0,'sentence');
  for(const [i,id] of ['b','c','d'].entries()){
    const at=(i+1)*100;
    reader.receive(cue(id,at),at,'sentence');
  }
  reader.receive(cue('e',350,false,'临时'),350,'sentence');
  assert.equal(reader.current?.id,'a');
  assert.equal(reader.pending,3);
  assert.deepEqual(reader.dropped,[]);
  reader.receive(cue('e',1400),1400,'sentence');
  assert.equal(reader.current?.id,'b');
  assert.equal(reader.pending,3);
  const shown:string[]=[];
  for(let t=1400;t<=9000;t+=250){
    reader.tick(t,'sentence');
    const id=reader.current?.id;
    if(id&&shown.at(-1)!==id)shown.push(id);
  }
  assert.deepEqual(shown,['b','c','d','e']);
  assert.deepEqual(reader.dropped,[]);
});

test('a slow translation is fresh when finalized, regardless of when its first token arrived',()=>{
  for(const mode of ['sentence','balanced']){
    const reader=new LiveReader();
    reader.receive(cue('a',0),0,mode);
    reader.paused=true;
    reader.receive(cue('b',100,false,'明'),100,mode);
    reader.receive(cue('b',5500,true,'明天见。'),5500,mode);
    reader.receive(cue('c',5550),5550,mode);
    reader.paused=false;reader.tick(5600,mode);
    assert.equal(reader.current?.id,'b');
    assert.deepEqual(reader.dropped,[]);
    reader.tick(5600,mode);reader.tick(6700,mode);
    assert.equal(reader.current?.id,'b');
  }
});

test('an old draft cannot block a newer final or evict the last waiting final',()=>{
  const reader=new LiveReader();
  reader.receive(cue('a',0),0,'sentence');
  reader.receive(cue('b',100,false),100,'sentence');
  reader.receive(cue('c',500),500,'sentence');
  reader.tick(2500,'sentence');
  assert.equal(reader.current?.id,'c');
  const paused=new LiveReader();
  paused.receive(cue('a',0),0,'sentence');
  paused.paused=true;
  paused.receive(cue('b',100),100,'sentence');
  paused.receive(cue('c',5000,false),5000,'sentence');
  paused.paused=false;paused.tick(5500,'sentence');
  assert.equal(paused.current?.id,'b');
  assert.deepEqual(paused.dropped,[]);

  const stream=new LiveReader();
  stream.receive(cue('lost',0,false),0,'balanced');
  stream.receive(cue('new',300),300,'balanced');
  stream.tick(4700,'balanced');
  assert.equal(stream.current?.id,'new');
  assert.equal(stream.dropped[0]?.id,'lost');
});

test('sentence mode hides partials on mode switch, navigation and same-piece correction',()=>{
  const reader=new LiveReader();
  reader.receive(cue('opening',0),0,'live');
  reader.receive(cue('draft',200,false,'等一下'),200,'live');
  assert.equal(reader.current?.id,'draft');
  reader.paused=true;
  reader.tick(250,'sentence');
  assert.equal(reader.current?.id,'opening');
  reader.forward(300);
  assert.equal(reader.current?.id,'opening');
  reader.latest(350);
  assert.equal(reader.current?.id,'opening');
  reader.receive(cue('opening',400,false,'被修订', 'revision'),400,'sentence');
  assert.equal(reader.current?.text,'这场演出马上就要开始了。');
  reader.withdraw('opening','revision',450);
  reader.receive(cue('draft',800,true,'请稍等。'),800,'sentence');
  reader.latest(850);
  assert.equal(reader.current?.text,'请稍等。');
  reader.back(900);
  assert.equal(reader.current?.id,'opening');
  assert.equal(reader.paused,true);
});

test('balanced catch-up gives every final a readable interval even when the next deadline has elapsed',()=>{
  const reader=new LiveReader();
  reader.receive(cue('a',0),0);
  reader.paused=true;
  for(const [i,id] of ['b','c','d'].entries())reader.receive(cue(id,100+i*50),100+i*50);
  reader.paused=false;
  for(const t of [2500,2500,2516,3000,3699]){
    reader.tick(t);
    assert.equal(reader.current?.id,'b');
  }
  reader.tick(3700);
  assert.equal(reader.current?.id,'c');
});

test('silence hides an idle translation without clearing history, interrupting pause or hiding a fresh stream',()=>{
  const reader=new LiveReader();
  reader.receive(cue('a',0),0,'sentence');
  assert.equal(reader.visible(LIVE_IDLE_MS-1)?.id,'a');
  assert.equal(reader.visible(LIVE_IDLE_MS),undefined);
  assert.equal(reader.visible(LIVE_IDLE_MS,true)?.id,'a');
  assert.equal(reader.visible(LIVE_IDLE_MS,false,5)?.id,'a');
  reader.receive(cue('b',15000),15000,'sentence');
  assert.equal(reader.visible(15000)?.id,'b');
  assert.equal(reader.visiblePrevious,undefined);
  reader.back(15100);
  assert.equal(reader.visible(100000)?.id,'a');
  reader.latest(100001);
  assert.equal(reader.visible(100002)?.id,'b');
  assert.equal(livePageMs('字'.repeat(80),3,'sentence'),1733);
  reader.reset();
  reader.receive(cue('x',0,false,'半'),0,'live');
  reader.receive(cue('x',9000,false,'半句话'),9000,'live');
  assert.equal(reader.visible(10000)?.text,'半句话');
  assert.equal(reader.visible(19000),undefined);
});

test('repeated frames use elapsed time even at clock zero and unchanged targets can still snap or accelerate',()=>{
  const pacer=new SmoothTextPacer(),text='其他人也在等这场演出呢。';
  assert.equal(pacer.setTarget('one',text,0),'其');
  assert.equal(pacer.setTarget('one',text,0,{urgent:true}),'其');
  assert.equal(pacer.step(0).text,'其');
  assert.equal(pacer.step(8).text,'其他');
  assert.equal(pacer.setTarget('one',text,10,{snap:true}),text);
  assert.equal(pacer.hasPending(),false);
  assert.equal(pacer.setTarget('one',text+'😀',15),text+'😀');
  pacer.reset();
  assert.equal(pacer.target,'');
  assert.equal(pacer.displayed,'');
});
