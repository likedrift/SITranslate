import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LIVE_IDLE_MS,LiveReader,livePageMs,canMergeContinuation,captionParts,type LiveCaption} from '../src/core/live-reader.ts';
import {SmoothTextPacer} from '../src/core/live-pacer.ts';

function cue(id:string,at:number,final=true,text='这场演出马上就要开始了。',version=id):LiveCaption{
  return {id,version,source:'もうすぐライブが始まります。',text,final,arrivedAt:at,traceId:version};
}

const visible=(r:LiveReader)=>[...r.history].reverse().concat(r.current??[]).map(c=>c.id);
test('three simultaneous finals share a frame with the newest source paired, without a timer',()=>{
  const reader=new LiveReader();
  for(const [i,source] of ['皆さん、こんにちは。','音聞こえますか','来られますか？'].entries()){
    reader.receive({...cue(String(i),0,true,'译'+i),source},0,'sentence');
    assert.equal(reader.currentId,String(i));
    assert.equal(reader.current?.source,source);
    assert.equal(reader.current?.text,'译'+i);
    assert.equal(reader.nextSwitchAt,undefined);
  }
  assert.deepEqual(visible(reader),['0','1','2']);
  assert.deepEqual(reader.dropped,[]);
});

test('six simultaneous Japanese finals retain 650 ms of visibility even with no available history rows',()=>{
  for(const capacity of [2,1,0]){
    const r=new LiveReader();
    r.historyCapacity=()=>capacity;
    const turns=['大丈夫？','了解。','本当？','土曜日！','10時！','最高！'];
    for(const [i,source] of turns.entries())r.receive({...cue(String(i),0,true,'好的。'),source},0,'sentence');
    assert.equal(r.pending,5-capacity);
    assert.deepEqual(visible(r),turns.slice(0,capacity+1).map((_,i)=>String(i)));
    const seen=new Set<string>();
    for(let t=0;t<=3900;t+=650){
      const before=visible(r);
      before.forEach(id=>seen.add(id));
      r.tick(t+649,'sentence');
      assert.deepEqual(visible(r),before);
      if(r.pending)assert.equal(r.nextSwitchAt,t+650);
      r.tick(t+650,'sentence');
      for(let j=0;j<4;j++)r.receive(cue('draft'+j,t+650,false,'预览'),t+650,'sentence');
    }
    assert.deepEqual([...seen],['0','1','2','3','4','5']);
    assert.equal(r.currentId,'5');
    assert.equal(r.nextSwitchAt,undefined);
    assert.deepEqual(r.dropped.filter(c=>c.final),[]);
    for(let i=4;i>=0;i--){r.back(5000);assert.equal(r.currentId,String(i));}
    assert.ok(r.paused);r.latest(5100);assert.equal(r.currentId,'5');
  }
});

test('a long follow-up at a burst boundary cannot erase earlier finals or enter history truncated',()=>{
  for(const offset of [0,1]){
    const r=new LiveReader();
    r.historyCapacity=(main,prev)=>main.id==='long'||prev.some(c=>c.id==='long')?0:2;
    for(let i=0;i<6;i++)r.receive(cue(String(i),0,true,'真的吗？'),0,'sentence');
    if(offset)r.tick(650,'sentence');
    r.receive(cue('long',650+offset,true,'长'.repeat(40)),650+offset,'sentence');
    assert.deepEqual(visible(r),['3','4','5']);
    r.tick(1300,'sentence');assert.deepEqual(visible(r),['long']);
    assert.equal(r.current?.text,'长'.repeat(40));assert.deepEqual(r.dropped,[]);
  }
});

test('capacity is independent of script, drafts cannot enter history and pause preserves the pair',()=>{
  for(const text of ['这是超过十个字的完整句。','分\n行','Ready?']){
    const r=new LiveReader();
    r.receive(cue('one',0,true,text),0,'sentence');
    r.receive(cue('two',100,false,'到'),100,'sentence');
    assert.equal(r.nextSwitchAt,undefined);assert.equal(r.currentId,'one');
    r.paused=true;r.receive(cue('two',200,true,'到了。'),200,'sentence');
    r.receive(cue('one',400,true,'还没好。','fixed'),400,'sentence');
    assert.equal(r.current?.text,'还没好。');assert.equal(r.nextSwitchAt,undefined);
    r.forward(1400);assert.equal(r.currentId,'two');assert.equal(r.history[0].text,'还没好。');
    r.back(1500);r.paused=false;
    r.tick(1600,'balanced');assert.equal(r.nextSwitchAt,undefined);
    r.tick(1700,'live');assert.equal(r.currentId,'two');
    r.reset();assert.equal(r.nextSwitchAt,undefined);
  }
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
  reader.historyCapacity=()=>0;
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
    if(mode==='sentence')assert.deepEqual(visible(reader),['a','b','c']);
    else assert.equal(reader.current?.id,'b');
    assert.deepEqual(reader.dropped,[]);
    reader.tick(5600,mode);reader.tick(6700,mode);
    assert.equal(reader.current?.id,mode==='sentence'?'c':'b');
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

function part(id:string,source:string,text:string,at:number,version=id):LiveCaption{
  return {...cue(id,at,true,text,version),source,sourceEndAt:at-20};
}

test('one unfinished ASR sentence grows in place in all modes and advances as a single complete pair',()=>{
  for(const mode of ['sentence','balanced','live']){
    const r=new LiveReader();
    r.receive(part('asr:item:0','雨が降って、','因为下雨，',100),100,mode);
    r.receive(part('asr:item:1','試合は','比赛',120),120,mode);
    r.receive(part('asr:item:2','延期です。','延期。',140),140,mode);
    assert.equal(r.currentId,'asr:item:0');
    assert.equal(r.current?.source,'雨が降って、試合は延期です。');
    assert.equal(r.current?.text,'因为下雨，比赛延期。');
    assert.equal(r.previous,undefined);assert.equal(r.pending,0);
    assert.deepEqual(captionParts(r.current!).map(p=>[p.traceId,p.sourceEndAt,p.arrivedAt]),
      [['asr:item:0',80,100],['asr:item:1',100,120],['asr:item:2',120,140]]);
    r.receive(part('asr:item:3','次の話です。','下一件事。',3000),3000,mode);
    assert.equal(r.currentId,'asr:item:3');
    assert.equal(r.visiblePrevious?.text,'因为下雨，比赛延期。');
    r.back(3100);assert.equal(r.current?.source,'雨が降って、試合は延期です。');
    r.latest(3200);assert.equal(r.current?.text,'下一件事。');
  }
});

test('part revisions update the exact member of a queued, displayed or historical group and keep its first arrival',()=>{
  const r=new LiveReader();
  r.receive(cue('prior',0),0);
  r.receive(part('talk:0','We will','我们会',50),50);
  r.receive(part('talk:1','travel','出发',75),75);
  r.receive(part('talk:2','soon.','了。',100),100);
  assert.equal(r.pending,1);assert.equal(r.items.length,2);
  r.receive(part('talk:1','leave','离开',110,'edit1'),110);
  r.tick(2400);
  assert.equal(r.current?.source,'We will leave soon.');
  r.receive({...part('talk:0','They will','他们会',2500,'edit0'),late:true},2500);
  assert.equal(r.current?.source,'They will leave soon.');
  assert.equal(r.current?.arrivedAt,50);
  assert.equal(r.current?.text,'他们会离开了。');
  r.receive(cue('after',5000),5000);
  r.receive(part('talk:2','today.','今天。',5100,'edit2'),5100);
  assert.equal(r.currentId,'after');
  assert.equal(r.previous?.source,'They will leave today.');
  assert.deepEqual(captionParts(r.previous!).map(p=>p.traceId),['edit0','edit1','edit2']);
  assert.equal(r.items.length,3);
  assert.equal(r.dropped.length,0);
});

test('closed sentences, late punctuation, missing or unrelated ids and mixed backend batches never join',()=>{
  const a=part('x:4','The result is 3.14','Result:',0),b=part('x:5','per person.','per person.',20);
  assert.ok(canMergeContinuation(a,b));
  assert.ok(canMergeContinuation({...a,order:1},{...b,order:1}));
  assert.ok(canMergeContinuation({...a,order:1},{...b,id:'x:3',order:1.5}));
  for(const end of ['。','！','？','!','?','…','.',".”",'！」','？』','。”）','."  ']){
    assert.ok(!canMergeContinuation({...a,source:'Done'+end},b),end);
  }
  for(const patch of [{id:'x'},{id:'other:5'},{id:'x:3'},{id:'x:4'},{id:'x:5a'},{id:':5'},
    {final:false},{late:true},{mixedItems:true},{startsSentence:true},{arrivedAt:10001}]){
    assert.ok(!canMergeContinuation(a,{...b,...patch}),JSON.stringify(patch));
  }
  for(const patch of [{final:false},{late:true},{mixedItems:true},{id:'x'}]){
    assert.ok(!canMergeContinuation({...a,...patch},b));
  }
  const r=new LiveReader();
  r.receive(a,0,'live');r.receive(b,20,'live');
  assert.equal(r.current?.text,'Result: per person.');
});

test('merge bounds use the first arrival, Unicode text and the actual single-card page budget',()=>{
  const a=part('x:0','前','字'.repeat(89),0);
  assert.ok(canMergeContinuation(a,part('x:1','後','🌸',10000)));
  assert.ok(!canMergeContinuation(a,part('x:1','後','🌸。',10000)));
  const r=new LiveReader();
  r.receive(part('x:0','最初','原',0),0,'sentence');
  r.receive(part('x:1','中間','中',9900),9900,'sentence');
  r.receive(part('x:2','最後','末',10100),10100,'sentence');
  assert.equal(r.current?.text,'末');assert.equal(r.previous?.text,'原中');
  r.pageCount=c=>c.source.length>3?2:1;
  r.receive(part('x:3','です','句',10300),10300,'sentence');
  assert.equal(r.current?.text,'句');assert.equal(r.previous?.text,'末');
});

test('a longer or newly closed revision is repartitioned in place without losing the following parts',()=>{
  for(const change of ['period','length','geometry']){
    const reader=new LiveReader();
    reader.pageCount=c=>c.source.length>6?2:1;
    for(let i=0;i<3;i++)reader.receive(part('u:'+i,'文'+i,'译'+i,i),i,'sentence');
    assert.equal(reader.items.length,1);
    reader.paused=true;
    const source=change==='period'?'完。':change==='geometry'?'新的句子有':'字';
    const text=change==='length'?'变'.repeat(89):'改';
    reader.receive({...part('u:0',source,text,30,'new'),late:true},30,'sentence');
    assert.equal(reader.current?.text,text);assert.equal(reader.pending,1);
    reader.forward(50);assert.equal(reader.current?.text,'译1译2');
    assert.deepEqual(reader.items.flatMap(c=>captionParts(c).map(p=>p.traceId)),['new','u:1','u:2']);
    assert.deepEqual(reader.dropped,[]);
  }
});

test('a continuation refreshes the burst deadline without delaying independent co-visible finals',()=>{
  const r=new LiveReader();
  r.historyCapacity=()=>0;
  r.receive(part('a:0','考え','想',0),0,'sentence');
  r.receive(part('a:1','ます。','一下。',649),649,'sentence');
  r.receive(part('b:0','次。','下一句。',650),650,'sentence');
  assert.equal(r.current?.text,'想一下。');assert.equal(r.nextSwitchAt,1299);
  r.tick(1299,'sentence');assert.equal(r.currentId,'b:0');
  r.historyCapacity=()=>2;
  r.receive(part('c:0','新しい','新',1300),1300,'sentence');
  r.receive(part('d:0','別の','另一条',1300),1300,'sentence');
  assert.equal(r.current?.source,'別の');
  assert.deepEqual(visible(r),['b:0','c:0','d:0']);
  assert.equal(r.pending,0);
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
