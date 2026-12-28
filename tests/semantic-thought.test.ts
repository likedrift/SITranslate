import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  Utterances, SemanticThoughtBuffer, enqueuePiece, isThoughtIncomplete, joinSpokenClauses,
  MAX_THOUGHT_SPAN_MS, MAX_THOUGHT_CHARS, CLAUSE_STITCH_HOLD_MS, PARAGRAPH_CHUNK_CHARS
} from '../src/core/utterances.ts';

test('paragraph snapshots wait for punctuation or a safe boundary after 72 weighted characters and 2800 ms',()=>{
  const u=new Utterances('paragraph');
  const prefix='前'.repeat(49)+'、',tail='続'.repeat(22);
  assert.deepEqual(u.update('a',prefix+tail,false,0),[]);
  assert.equal(u.nextTailFlushAt(),undefined);
  assert.deepEqual(u.flush(850),[]);
  assert.deepEqual(u.update('a',prefix+tail+'き',false,1200),[]);
  assert.equal(u.nextTailFlushAt(),2800);
  assert.deepEqual(u.flush(2799),[]);
  const [part]=u.flush(2800);
  assert.equal(part.text,prefix);assert.equal(part.final,false);
  u.confirm(part.id,part.text);
  assert.deepEqual(u.update('a',prefix+tail+'きです。',true,3400).map(p=>p.text),[tail+'きです。']);
  assert.deepEqual(u.update('b','字'.repeat(130),false,3500),[]);
  assert.deepEqual(u.flush(8000),[]);assert.equal(u.nextTailFlushAt(),undefined);
  assert.deepEqual(u.update('b','字'.repeat(130),true,8200).map(p=>p.text.length),[PARAGRAPH_CHUNK_CHARS,38]);
  assert.equal(u.update('c','word '.repeat(28)+'complete.',true,8300).length,1);
  assert.deepEqual(u.update('d','続'.repeat(50)+'。',false,8500).map(p=>p.text),['続'.repeat(50)+'。']);
});

test('finished sentences pass immediately, including closing quotes, while open endings stay pending',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  for(const phrase of ['「完了しました。」','皆さん、こんにちは。','Really?','“It worked.”','そうですね…','좋습니다!']){
    const pieces=u.update(phrase,phrase,true,0);
    assert.deepEqual(buffer.update(pieces,0),pieces);
    assert.equal(buffer.nextFlushAt(),undefined);
  }
  for(const phrase of ['新しいモデルについては。','やって。','けれど！','友達と。','まだですが。','待っているので','괜찮은데.','좋지만。','We should because.','and…','We work with!','半句，。','話は—']){
    assert.equal(isThoughtIncomplete(phrase),true,phrase);
  }
});

test('Japanese final answers, polite endings and questions need no extra 1100 ms pause',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  for(const phrase of [
    '皆さんこんばんは','音聞こえますか','最初からやり直します','面白かったですね','準備できました',
    'まだ始まっていません','そんなことはありませんでした','よろしくお願いしますね','ちょっと待って',
    '今日はここまでかな','そうだよね','ありがとう！','お疲れさま','さよなら。','よし。','はい',
    '「なんで？」','どうして？','どうして','なんで','次は？','今どこに？','誰と？','いつから？','え、どうやって！？'
  ]){
    const pieces=u.update(phrase,phrase,true,100);
    assert.equal(isThoughtIncomplete(phrase),false,phrase);
    assert.deepEqual(buffer.update(pieces,100),pieces,phrase);
    assert.equal(buffer.nextFlushAt(),undefined);
  }
  for(const phrase of ['今から','次の曲は。','やりたいんですけど','お知らせがありますが。','準備して','やらないと','そういうわけでは','「大丈夫？」って','静かな','質問なんですが']){
    assert.equal(isThoughtIncomplete(phrase),true,phrase);
  }
});

test('an adjacent Japanese clause completes a negative or reported question without waiting for punctuation',()=>{
  for(const [opening,closing] of [
    ['行きたくないわけでは','ありません'],
    ['今のうちに準備しないと','いけません'],
    ['「なんで？」って','聞かれました']
  ]){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const a=u.update('a',opening,true,100);
    assert.deepEqual(buffer.update(a,100),[]);
    assert.equal(buffer.nextFlushAt(),100+CLAUSE_STITCH_HOLD_MS);
    assert.deepEqual(buffer.update(u.update('b',closing,true,500),500).map(p=>p.text),[opening+closing]);
    assert.equal(buffer.nextFlushAt(),undefined);
  }
});

test('a second complete sentence after an active continuation does not get glued to the previous thought',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  const speech={itemId:'reply',active:true,final:false};
  buffer.update(u.update('start','今日の予定は',true,0),0);
  buffer.update([],200,speech);
  const text='雑談です。次は何をしますか？';
  const first=buffer.update(u.update('reply',text,false,300),300,speech);
  const rest=buffer.update(u.update('reply',text,true,500),500,{...speech,final:true});
  assert.deepEqual([...first,...rest].map(p=>p.text),['今日の予定は雑談です。','次は何をしますか？']);
  assert.equal(first[0].at,0);
});

test('a breath inside a Japanese or English thought produces one atomic request with both timestamps',()=>{
  for(const [first,last,expected] of [
    ['新しいモデルについては','実は社内でも議論が続いています。','新しいモデルについては実は社内でも議論が続いています。'],
    ['The reason we delayed','was never about performance.','The reason we delayed was never about performance.']
  ]){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const a={...u.update('a',first,true,100)[0],startMs:20,endMs:700,sourceEndAt:90};
    const b={...u.update('b',last,true,700)[0],startMs:1300,endMs:1800,sourceEndAt:690};
    assert.deepEqual(buffer.update([a],100),[]);
    const pieces=buffer.update([b],700);
    assert.equal(pieces.length,1);
    const [group]=pieces;
    assert.equal(group.text,expected);assert.equal(group.at,100);assert.equal(group.startMs,20);
    assert.equal(group.endMs,1800);assert.equal(group.order,b.order);assert.equal(group.sourceEndAt,690);
    assert.deepEqual(group.parts,[a,b]);assert.equal(buffer.nextFlushAt(),undefined);
    assert.equal(enqueuePiece(enqueuePiece([],group),u.update('c','次です。',true,800)[0])[0].text,expected);
  }
  assert.equal(joinSpokenClauses('For example,','this one.'),'For example, this one.');
});

test('preview extends silence until the adjacent item final, without consuming draft text or moving the hard deadline',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  const a=u.update('first','新製品は',true,0);
  assert.deepEqual(buffer.update(a,0),[]);
  assert.equal(buffer.nextFlushAt(),CLAUSE_STITCH_HOLD_MS);
  const speaking={itemId:'next',final:false,active:true};
  assert.deepEqual(buffer.update([],600,speaking),[]);
  assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS);
  assert.deepEqual(buffer.update([],1300),[]);
  assert.deepEqual(buffer.update(u.update('next','来月発売です。',false,1600),1600,speaking),[]);
  const done=buffer.update(u.update('next','来月発売です。',true,1800),1800,{...speaking,final:true});
  assert.deepEqual(done.map(p=>p.text),['新製品は来月発売です。']);
  buffer.update(a,0);buffer.update([],700,speaking);
  assert.deepEqual(buffer.update([],4199,speaking),[]);
  assert.deepEqual(buffer.update([],4200),a);assert.equal(buffer.nextFlushAt(),undefined);
});

test('a stable Japanese continuation with a clear stop can finish before the next ASR final',()=>{
  for(const reply of ['土曜日です。','土曜日なんですか？','もう決まりました！','土曜日！','大丈夫。']){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const speaking={itemId:'next',final:false,active:true};
    buffer.update(u.update('first','次回の配信は',true,0),0);
    assert.deepEqual(buffer.update(u.update('next',reply,false,400),400,speaking),[]);
    assert.equal(buffer.nextFlushAt(),650);
    assert.deepEqual(buffer.update([],649,speaking),[]);
    assert.deepEqual(buffer.update([],650).map(p=>p.text),['次回の配信は'+reply]);
    assert.equal(buffer.nextFlushAt(),undefined);
    assert.deepEqual(buffer.update(u.update('next',reply,true,950),950,{...speaking,final:true}),[]);
  }
});

test('the shorter continuation timer cannot release a draft, an open clause, another speaking item or an English sentence',()=>{
  for(const [first,reply] of [
    ['次回の配信は',''],['次回の配信は','まだ決まったわけでは。'],['次回の配信は','今週ですけど。'],
    ['次回の配信は','たぶん…'],['次回の配信は','「土曜日？」'],['次回の配信は','「土曜日です。'],
    ['司会が「次回の配信は','土曜日です。'],['The next stream','is on Saturday.']
  ]){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    buffer.update(u.update('first',first,true,0),0);
    const speaking={itemId:'next',final:false,active:true};
    assert.deepEqual(buffer.update(u.update('next',reply,false,400),400,speaking),[],reply);
    assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS,reply);
    assert.deepEqual(buffer.update([],1100),[],reply);
  }
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  const speaking={itemId:'next',final:false,active:true};
  buffer.update(u.update('first','次回の配信は',true,0),0);
  buffer.update(u.update('next','土曜日です。',false,400),400,speaking);
  buffer.update([],500,{...speaking,itemId:'another'});
  assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS);
  assert.deepEqual(buffer.update([],650),[]);
});

test('retracting a fixed stop cancels the early deadline, including a quote correction',()=>{
  for(const correction of ['土曜日です','土曜日ですが。','「土曜日です。','']){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const send=(stableText:string,at:number)=>buffer.update(u.update('b',stableText,false,at),at,
      {itemId:'b',final:false,active:true,stableText});
    buffer.update(u.update('a','次回の配信は',true,0),0);
    send('土曜日です。',400);
    assert.equal(buffer.nextFlushAt(),650);
    assert.deepEqual(send(correction,500),[],correction);
    assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS,correction);
    assert.deepEqual(buffer.update([],650),[],correction);
  }
});

test('reconfirmed words get a new grace period but cannot extend the absolute deadline',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  const send=(stableText:string,at:number)=>buffer.update(u.update('b',stableText,false,at),at,
    {itemId:'b',final:false,active:true,stableText});
  buffer.update(u.update('a','次回の配信は',true,0),0);
  send('土曜日です。',400);
  send('土曜日',500);
  assert.deepEqual(send('土曜日です。',1000),[]);
  assert.equal(buffer.nextFlushAt(),1250);
  send('土曜日です。',1100);
  assert.equal(buffer.nextFlushAt(),1250);
  send('',1200);
  send('土曜日です。',4100);
  assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS);
  assert.deepEqual(buffer.update([],4200).map(p=>p.text),['次回の配信は土曜日です。']);
});

test('silent, late and oversized continuations flush independently at the time and weight limits',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  const a=u.update('a','前'.repeat(80),true,0);
  buffer.update(a,0);assert.deepEqual(buffer.update([],1099),[]);assert.deepEqual(buffer.update([],1100),a);
  buffer.update(a,0);
  const b=u.update('b','後'.repeat(18)+'。',true,500);
  assert.deepEqual(buffer.update(b,500),[...a,...b]);
  buffer.update(a,0);
  const full=buffer.update(u.update('c','語'.repeat(16),true,900),900);
  assert.equal(full.length,1);assert.equal(full[0].text.length,MAX_THOUGHT_CHARS);
  buffer.update(a,0);assert.deepEqual(buffer.update([],1101,{itemId:'late',active:true,final:false}),a);
  buffer.reset();assert.equal(buffer.nextFlushAt(),undefined);
});

test('2400ms soft boundary uses fixed, complete speech only and keeps late Japanese predicate, negative and quote intact',()=>{
  for(const [first,reply] of [['行きたくないわけでは','ありません'],['今のうちに準備しないと','いけません'],['「なんで？」って','聞かれました'],['次回の配信は','土曜日です。']]){
    const u=new Utterances('paragraph'),b=new SemanticThoughtBuffer();
    b.update(u.update('a',first,true,0),0);
    b.update([],600,{itemId:'b',final:false,active:true,stableText:''});
    assert.deepEqual(b.update([],2500),[]);
    assert.deepEqual(b.update(u.update('b',reply,true,2600),2600,{itemId:'b',final:true,active:false}).map(p=>p.text),[first+reply]);
  }
  const u=new Utterances('paragraph'),b=new SemanticThoughtBuffer();
  b.update(u.update('a','次回の配信は',true,0),0);
  const stableText='土曜日です今日は';
  b.update(u.update('b',stableText,false,800),800,{itemId:'b',active:true,final:false,stableText});
  assert.equal(b.nextFlushAt(),2400);
  assert.deepEqual(b.update([],2399),[]);
  assert.deepEqual(b.update([],2400).map(p=>p.text),['次回の配信は土曜日です']);
});
