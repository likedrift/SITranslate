import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  Utterances, SemanticThoughtBuffer, enqueuePiece, isThoughtIncomplete, joinSpokenClauses,
  MAX_THOUGHT_SPAN_MS, MAX_THOUGHT_CHARS, CLAUSE_STITCH_HOLD_MS, PARAGRAPH_CHUNK_CHARS
} from '../src/core/utterances.ts';

test('paragraph tails over 22 weighted characters release a natural boundary from 14 to 44 at 750 ms',()=>{
  assert.equal(PARAGRAPH_CHUNK_CHARS,44);
  const u=new Utterances('paragraph');
  const prefix='前'.repeat(13)+'、',tail='続'.repeat(8);
  assert.deepEqual(u.update('a',prefix+tail,false,0),[]);
  assert.equal(u.nextTailFlushAt(),undefined);
  assert.deepEqual(u.update('a',prefix+tail+'き',false,500),[]);
  assert.equal(u.nextTailFlushAt(),750);
  assert.deepEqual(u.flush(749),[]);
  const [part]=u.flush(750);
  assert.equal(part.text,prefix);assert.equal(part.final,false);
  u.confirm(part.id,part.text);
  assert.deepEqual(u.update('a',prefix+tail+'きです。',true,900).map(p=>p.text),[tail+'きです。']);
  assert.deepEqual(u.update('b','前'.repeat(12)+'、'+'続'.repeat(30),false,1000),[]);
  assert.equal(u.nextTailFlushAt(),undefined);
  const clause='前'.repeat(41)+'けど';
  assert.deepEqual(u.update('c',clause+'続き',false,1000),[]);
  assert.deepEqual(u.flush(1750).map(p=>p.text),[clause]);
  const full='続'.repeat(43)+'。';
  assert.deepEqual(u.update('d',full,false,1800).map(p=>p.text),[full]);
  const english='word '.repeat(15)+'complete.';
  assert.deepEqual(u.update('e',english,true,1900).map(p=>p.text),[english]);
});

test('punctuation-free monologues release full chunks every 750 ms without replaying a prefix at final',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  const chunk='字'.repeat(44);
  assert.deepEqual(u.update('talk',chunk.slice(1),false,0),[]);
  assert.equal(u.nextTailFlushAt(),undefined);
  assert.deepEqual(u.update('talk',chunk,false,100),[]);
  assert.equal(u.nextTailFlushAt(),750);
  assert.deepEqual(u.flush(749),[]);
  const [first]=buffer.update(u.flush(750),750);
  assert.equal(first.text,chunk);assert.equal(first.final,false);
  u.confirm(first.id,first.text);
  const more=chunk+'続'.repeat(44)+'完'.repeat(42);
  assert.deepEqual(u.update('talk',more,false,900),[]);
  assert.equal(u.nextTailFlushAt(),1500);
  assert.deepEqual(u.flush(1499),[]);
  const [second]=buffer.update(u.flush(1500),1500);
  assert.equal(second.text,'続'.repeat(44));assert.equal(second.context,chunk);
  assert.equal(u.nextTailFlushAt(),undefined);
  assert.deepEqual(u.update('talk',more,true,1800).map(p=>p.text),['完'.repeat(42)]);
  assert.deepEqual(u.update('final',more,true,2000).map(p=>p.text.length),[44,44,42]);
});

test('timed cuts back up before negatives, reported speech, unmatched quotes and whole English words',()=>{
  for(const phrase of ['わけではありません','なければならない','ないといけません','かもしれない','「本当？」って聞かれた','“really interesting”','translation']){
    const u=new Utterances('paragraph'),prefix='話'.repeat(41),text=prefix+phrase+'続きです。';
    assert.deepEqual(u.update('a',text,false,0),[]);
    assert.equal(u.nextTailFlushAt(),750,phrase);
    assert.deepEqual(u.flush(750).map(p=>p.text),[prefix],phrase);
    assert.deepEqual(u.update('a',text,true,800).map(p=>p.text),[phrase+'続きです。'],phrase);
  }
  for(const [opening,rest] of [['かもしれ','ません。'],['ないと','いけません。'],['「本当','？」って聞かれた。']]){
    const u=new Utterances('paragraph'),prefix='話'.repeat(44-opening.length);
    u.update('a',prefix+opening,false,0);
    assert.deepEqual(u.flush(750).map(p=>p.text),[prefix]);
    assert.deepEqual(u.update('a',prefix+opening+rest,true,850).map(p=>p.text),[opening+rest]);
  }
  const u=new Utterances('paragraph');
  assert.deepEqual(u.update('quote','「'+'話'.repeat(43),false,0),[]);
  assert.equal(u.nextTailFlushAt(),undefined);
  assert.deepEqual(u.flush(750),[]);
});

test('every interior cut of a Japanese negative or reported question keeps the phrase intact',()=>{
  for(const phrase of ['したくない','きたくない','りたくありません','したくないといけない','わけではありません',
    'なければならない','なくてはいけません','ないといけません','かもしれない','「なんで？」って聞かれました']){
    for(let cut=1;cut<phrase.length;cut++){
      const text='話'.repeat(44-cut)+phrase+'続きです。';
      for(const timed of [true,false]){
        const u=new Utterances('paragraph');
        const parts=timed?[...u.update('a',text,false,0),...u.flush(750),...u.update('a',text,true,800)]:u.update('a',text,true,0);
        assert.equal(parts.map(p=>p.text).join(''),text);
        assert.ok(parts.some(p=>p.text.includes(phrase)),JSON.stringify(parts.map(p=>p.text)));
      }
    }
  }
});

test('substantive clauses, unpunctuated finals and complete sentences have zero stitching delay',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  for(const phrase of [
    '昨日は雨が降って、','新しいモデルが出たけど','今日は時間がないので','今日は時間がないので、',
    'For example, we started early,','날씨가 너무 좋아서','昨日友達と映画を見た','今天天气真的很好',
    'We shipped it today','今天阳光很好','We made this','やりたいんですけど','待っているので',
    '「完了しました。」','皆さん、こんにちは。','Really?','“It worked.”','そうですね…','좋습니다!',
    'けれど！','괜찮은데.','좋지만。','半句，。','静かな。'
  ]){
    assert.equal(isThoughtIncomplete(phrase),false,phrase);
    const pieces=u.update(phrase,phrase,true,0);
    assert.equal(pieces.length,1,phrase);
    assert.deepEqual(buffer.update(pieces,0),pieces,phrase);
    assert.equal(buffer.nextFlushAt(),undefined);
  }
});

test('only unsafe tails need a short pause, including ASR stops after a dangling topic or auxiliary',()=>{
  for(const phrase of [
    '新しいモデルについては。','新しいモデルについて','この件に関して','次回の配信は','友達と。','まだですが。',
    'では。','そんなはずじゃ','準備しなくては','やらないと','しなければ','かもしれ','ではありま','したく',
    '「なんで？」って','「大丈夫？」って、','彼が「どうして？','『まだです。','“Are you ready?',
    '「外『内』だけ。','We should because.','and…','We work with!','We need the','We found a','We got AN',
    '今から','静かな','今天好热啊','We did this','話は—'
  ])assert.equal(isThoughtIncomplete(phrase),true,phrase);
});

test('Japanese final answers, polite endings and questions need no extra 600 ms pause',()=>{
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
  for(const phrase of ['今から','次の曲は。','お知らせがありますが。','準備して','やらないと','そういうわけでは','「大丈夫？」って','静かな','質問なんですが']){
    assert.equal(isThoughtIncomplete(phrase),true,phrase);
  }
});

test('a continuation before 600 ms completes dangerous tails in one request',()=>{
  assert.equal(CLAUSE_STITCH_HOLD_MS,600);
  for(const [opening,closing] of [
    ['行きたくないわけでは','ありません'],
    ['今のうちに準備しないと','いけません'],
    ['「なんで？」って','聞かれました'],
    ['次回の配信は','土曜日です。'],
    ['司会が「次回の配信は','土曜日です」と話しました。'],
    ['彼女は『本当に？','』って聞きました。'],
    ['She said “we','are ready.”'],
    ['We should because','it will help.'],
    ['We work with','our team.']
  ]){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const a=u.update('a',opening,true,100);
    assert.deepEqual(buffer.update(a,100),[]);
    assert.equal(buffer.nextFlushAt(),100+CLAUSE_STITCH_HOLD_MS);
    assert.deepEqual(buffer.update(u.update('b',closing,true,699),699).map(p=>p.text),[joinSpokenClauses(opening,closing)],opening);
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
    ['The reason we delayed was that','we needed more time.','The reason we delayed was that we needed more time.']
  ]){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const a={...u.update('a',first,true,100)[0],startMs:20,endMs:700,sourceEndAt:90};
    const b={...u.update('b',last,true,699)[0],startMs:1300,endMs:1800,sourceEndAt:690};
    assert.deepEqual(buffer.update([a],100),[]);
    const pieces=buffer.update([b],699);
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
  assert.deepEqual(buffer.update([],599,speaking),[]);
  assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS);
  assert.deepEqual(buffer.update([],1000),[]);
  assert.deepEqual(buffer.update(u.update('next','来月発売です。',false,1300),1300,speaking),[]);
  const done=buffer.update(u.update('next','来月発売です。',true,1400),1400,{...speaking,final:true});
  assert.deepEqual(done.map(p=>p.text),['新製品は来月発売です。']);
  buffer.update(a,0);buffer.update([],500,speaking);
  assert.deepEqual(buffer.update([],1499,speaking),[]);
  assert.deepEqual(buffer.update([],1500),a);assert.equal(buffer.nextFlushAt(),undefined);
});

test('a stable Japanese continuation with a clear stop can finish before the next ASR final',()=>{
  for(const reply of ['土曜日です。','土曜日なんですか？','もう決まりました！','土曜日！','大丈夫。']){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const speaking={itemId:'next',final:false,active:true};
    buffer.update(u.update('first','次回の配信は',true,0),0);
    assert.deepEqual(buffer.update(u.update('next',reply,false,400),400,speaking),[]);
    assert.equal(buffer.nextFlushAt(),580);
    assert.deepEqual(buffer.update([],579,speaking),[]);
    assert.deepEqual(buffer.update([],580).map(p=>p.text),['次回の配信は'+reply]);
    assert.equal(buffer.nextFlushAt(),undefined);
    assert.deepEqual(buffer.update(u.update('next',reply,true,950),950,{...speaking,final:true}),[]);
  }
});

test('the shorter continuation timer cannot release a draft, an open clause, another speaking item or an English sentence',()=>{
  for(const [first,reply] of [
    ['次回の配信は',''],['次回の配信は','まだ決まったわけでは。'],['次回の配信は','今週の予定について。'],
    ['次回の配信は','たぶん…'],['次回の配信は','「土曜日？」'],['次回の配信は','「土曜日です。'],
    ['司会が「次回の配信は','土曜日です。'],['The next stream is on the','first Saturday.']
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
  assert.deepEqual(buffer.update([],580),[]);
});

test('retracting a fixed stop cancels the early deadline, including a quote correction',()=>{
  for(const correction of ['土曜日です','土曜日ですが。','「土曜日です。','']){
    const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
    const send=(stableText:string,at:number)=>buffer.update(u.update('b',stableText,false,at),at,
      {itemId:'b',final:false,active:true,stableText});
    buffer.update(u.update('a','次回の配信は',true,0),0);
    send('土曜日です。',400);
    assert.equal(buffer.nextFlushAt(),580);
    assert.deepEqual(send(correction,500),[],correction);
    assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS,correction);
    assert.deepEqual(buffer.update([],580),[],correction);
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
  assert.equal(buffer.nextFlushAt(),1180);
  send('土曜日です。',1100);
  assert.equal(buffer.nextFlushAt(),1180);
  send('',1150);
  send('土曜日です。',1400);
  assert.equal(buffer.nextFlushAt(),MAX_THOUGHT_SPAN_MS);
  assert.deepEqual(buffer.update([],1500).map(p=>p.text),['次回の配信は土曜日です。']);
});

test('silent, late and oversized continuations flush independently at the time and weight limits',()=>{
  const u=new Utterances('paragraph'),buffer=new SemanticThoughtBuffer();
  assert.equal(MAX_THOUGHT_CHARS,48);
  assert.equal(MAX_THOUGHT_SPAN_MS,1500);
  const a=u.update('a','前'.repeat(31)+'は',true,0);
  buffer.update(a,0);assert.deepEqual(buffer.update([],599),[]);assert.deepEqual(buffer.update([],600),a);
  buffer.update(a,0);
  const b=u.update('b','後'.repeat(18)+'。',true,500);
  assert.deepEqual(buffer.update(b,500),[...a,...b]);
  buffer.update(a,0);
  const full=buffer.update(u.update('c','語'.repeat(15)+'は',true,500),500);
  assert.equal(full.length,1);assert.equal(full[0].text.length,MAX_THOUGHT_CHARS);
  buffer.update(a,0);assert.deepEqual(buffer.update([],601,{itemId:'late',active:true,final:false}),a);
  buffer.reset();assert.equal(buffer.nextFlushAt(),undefined);
});

test('1000ms soft boundary uses fixed, complete speech only and keeps late Japanese predicate, negative and quote intact',()=>{
  for(const [first,reply] of [['行きたくないわけでは','ありません'],['今のうちに準備しないと','いけません'],['「なんで？」って','聞かれました'],['次回の配信は','土曜日です。']]){
    const u=new Utterances('paragraph'),b=new SemanticThoughtBuffer();
    b.update(u.update('a',first,true,0),0);
    b.update([],500,{itemId:'b',final:false,active:true,stableText:''});
    assert.deepEqual(b.update([],1100),[]);
    assert.deepEqual(b.update(u.update('b',reply,true,1499),1499,{itemId:'b',final:true,active:false}).map(p=>p.text),[first+reply]);
  }
  const u=new Utterances('paragraph'),b=new SemanticThoughtBuffer();
  b.update(u.update('a','次回の配信は',true,0),0);
  assert.deepEqual(b.update([],400,{itemId:'b',active:true,final:false,stableText:''}),[]);
  const stableText='土曜日です今日は';
  assert.deepEqual(b.update(u.update('b',stableText,false,800),800,{itemId:'b',active:true,final:false,stableText}),[]);
  assert.equal(b.nextFlushAt(),1000);
  assert.deepEqual(b.update([],999),[]);
  assert.deepEqual(b.update([],1000).map(p=>p.text),['次回の配信は土曜日です']);
});

test('a quote stays open across multiple finals until its matching close or the absolute deadline',()=>{
  const u=new Utterances('paragraph'),b=new SemanticThoughtBuffer();
  const send=(id:string,text:string,at:number)=>b.update(u.update(id,text,true,at),at);
  assert.deepEqual(send('a','彼が「今週は',0),[]);
  assert.deepEqual(send('b','土曜日です。',400),[]);
  assert.deepEqual(send('c','楽しみです。',850),[]);
  assert.deepEqual(send('d','」と話しました。',1200).map(p=>p.text),['彼が「今週は土曜日です。楽しみです。」と話しました。']);
  assert.deepEqual(send('e','彼が「今週は',2000),[]);
  assert.deepEqual(send('f','土曜日です。',2500),[]);
  assert.deepEqual(send('g','楽しみです。',3000),[]);
  assert.equal(b.nextFlushAt(),3500);
  assert.deepEqual(b.update([],3500).map(p=>p.text),['彼が「今週は土曜日です。楽しみです。']);
});
