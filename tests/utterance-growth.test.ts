import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Utterances,UTTERANCE_CHUNK_CHARS,UTTERANCE_TAIL_HOLD_MS,PARAGRAPH_CHUNK_CHARS,type SpeechPiece} from '../src/core/utterances.ts';

const texts=(pieces:SpeechPiece[])=>pieces.map(p=>p.text);
const prefix='今日は新しいゲームについて紹介します';
const suffix='続いて操作方法も説明します。';
function translatedTail(){
  const u=new Utterances();u.update('same',prefix,false,0);const first=u.flush(UTTERANCE_TAIL_HOLD_MS);
  assert.deepEqual(texts(first),[prefix]);u.confirm(first[0].id,first[0].text);return {u,first};
}

test('a timed tail already translated is not included in the later complete snapshot',()=>{
  const {u,first}=translatedTail(),next=u.update('same',prefix+suffix,true,2600);
  assert.deepEqual(texts(next),[suffix]);assert.notEqual(next[0].id,first[0].id);assert.ok(next[0].order>first[0].order);assert.equal(next[0].context,prefix);
  assert.deepEqual(u.update('same',prefix+suffix,true,2800),[]);
});
test('growing snapshots cannot enlarge an emitted tail even while its translation is pending',()=>{
  const u=new Utterances();u.update('pending',prefix,false,0);const first=u.flush(UTTERANCE_TAIL_HOLD_MS);
  const next=u.update('pending',prefix+suffix,true,1800);assert.deepEqual(texts(next),[suffix]);assert.notEqual(next[0].id,first[0].id);
});
test('successive timed tails and later punctuation are emitted exactly once',()=>{
  const u=new Utterances(),a='あいうえおかきくけこさしすせそた',b='ちつてとなにぬねのはひふへほまみ',c='むめもやゆよらりるれろわをんあい';
  u.update('same',a,false,0);const first=u.flush(UTTERANCE_TAIL_HOLD_MS);u.confirm(first[0].id,first[0].text);
  assert.deepEqual(u.update('same',a+b,false,UTTERANCE_TAIL_HOLD_MS+100),[]);assert.equal(u.nextTailFlushAt(),UTTERANCE_TAIL_HOLD_MS*2);
  const second=u.flush(UTTERANCE_TAIL_HOLD_MS*2);assert.deepEqual(texts(second),[b]);u.confirm(second[0].id,second[0].text);
  const third=u.update('same',a+b+c+'。',true,UTTERANCE_TAIL_HOLD_MS*3);assert.deepEqual(texts(third),[c+'。']);
  assert.equal([...first,...second,...third].map(p=>p.text).join(''),a+b+c+'。');
  assert.equal(u.nextTailFlushAt(),undefined);
});
test('late punctuation and resegmentation do not resurrect completed captions',()=>{
  const {u}=translatedTail();assert.deepEqual(u.update('same',prefix+'。',true,1000),[]);
  const comma=translatedTail();assert.deepEqual(texts(comma.u.update('same',prefix+'、'+suffix,true,1000)),[suffix]);
  const v=new Utterances();const old=v.update('punct','最初の説明です。続きの説明です。',false,0);old.forEach(p=>v.confirm(p.id,p.text));
  assert.deepEqual(texts(v.update('punct','最初の説明です、続きの説明です。新しい説明です。',true,1000)),['新しい説明です。']);
});
test('insertions, deletions and Unicode corrections move consumed boundaries without repeating the prefix',()=>{
  for(const [before,corrected] of [['今日は晴れです。','今日はとても晴れです。'],['今日はとても晴れです。','今日は晴れです。'],['猫の話です。','犬の話です。'],['😀猫の話です。','😀小さな猫の話です。'],['最初です。次です。','初めです。次です。']]){
    const u=new Utterances(),first=u.update('edit',before,true,0);first.forEach(p=>u.confirm(p.id,p.text));
    const next=u.update('edit',corrected+suffix,true,1000);assert.deepEqual(texts(next),[suffix],before+' -> '+corrected);assert.equal(next[0].context,corrected);
  }
});
test('a queued correction keeps its ID, but an already displayed correction cannot join new speech',()=>{
  const u=new Utterances(),old=u.update('revision','甲。',true,0),revision=u.update('revision','甲乙。',true,10);
  assert.equal(revision[0].id,old[0].id);assert.deepEqual(texts(revision),['甲乙。']);
  u.confirm(revision[0].id,revision[0].text);
  assert.deepEqual(texts(u.update('revision','甲乙丙。次の話です。',true,20)),['次の話です。']);
  const numbers=new Utterances();numbers.update('number','値は1.2です。',true,0);
  assert.deepEqual(texts(numbers.update('number','値は12です。',true,10)),['値は12です。']);
});
test('long cumulative snapshots cross chunk limits without reflowing the earlier tail',()=>{
  const {u,first}=translatedTail(),rest='新しい操作方法を説明します、'.repeat(8)+'完了です。';
  const next=u.update('same',prefix+rest,true,1800);
  assert.equal(texts(next).join(''),rest);assert.ok(next.every(p=>Array.from(p.text).length<=UTTERANCE_CHUNK_CHARS));assert.ok(next.every(p=>p.id!==first[0].id));
});
test('missing or shorter intermediate stable prefixes cannot replay already translated words',()=>{
  const {u}=translatedTail();assert.deepEqual(u.update('same','',false,900),[]);assert.deepEqual(u.update('same',prefix.slice(0,5),false,1000),[]);
  assert.deepEqual(texts(u.update('same',prefix+suffix,true,1600)),[suffix]);
  for(let i=0;i<80;i++)u.update(`draft-${i}`,'',false,2000+i);assert.equal(u.size,32);
});
test('identical words spoken in a new utterance remain translatable; reset clears consumed boundaries',()=>{
  const {u}=translatedTail();assert.deepEqual(texts(u.update('other',prefix,true,900)),[prefix]);u.reset();assert.deepEqual(texts(u.update('same',prefix,true,1000)),[prefix]);
});

test('empty completions recover only the unconsumed stable words of their own ASR item',()=>{
  for(const mode of ['streaming','paragraph'] as const){
    const u=new Utterances(mode);
    const opening='こんばんは。',tail='今日はゲームをします';
    const [first]=u.update('one',opening+tail,false,0);
    assert.equal(first.text,opening);
    u.confirm(first.id,first.text);
    assert.deepEqual(u.update('draft','',false,200),[]);
    assert.deepEqual(u.update('draft','',true,350),[]);
    const [remaining]=u.update('one','  ',true,400);
    assert.equal(remaining.text,tail);assert.equal(remaining.final,true);
    assert.equal(remaining.context,opening);assert.equal(remaining.sourceEnd,(opening+tail).length);
    assert.deepEqual(u.update('one','',true,500),[]);
    assert.deepEqual(u.update('one',opening+tail,true,600),[]);
    assert.deepEqual(u.flush(5000),[]);
  }
});

test('source end offsets follow UTF-16, inter-sentence spaces, quotes and corrected text',()=>{
  const u=new Utterances('paragraph');
  const quoted='「楽しい😀！」',second='音聞こえますか？',tail='次はゲームです。';
  const snapshot=quoted+'  '+second;
  const parts=u.update('jp',snapshot,false,0);
  assert.deepEqual(texts(parts),[quoted,second]);
  assert.deepEqual(parts.map(p=>p.sourceEnd),[quoted.length,snapshot.length]);
  const revised=quoted+'  '+'今の音聞こえますか？';
  const next=u.update('jp',revised+' '+tail,true,100);
  assert.deepEqual(next.map(p=>p.sourceEnd),[revised.length,revised.length+1+tail.length]);
});

test('a Japanese quote stays attached to its reporting verb, including fixed snapshots arriving before the verb',()=>{
  for(const mode of ['streaming','paragraph'] as const){
    const u=new Utterances(mode);
    for(const [quote,rest] of [['「本当？」','って聞かれました。'],['『行かない。』','と言ってたよ。'],['「待って！','」と叫びました。']]){
      assert.deepEqual(u.update(quote,quote,false,0),[]);
      assert.deepEqual(texts(u.update(quote,quote+rest,true,100)),[quote+rest]);
    }
    assert.deepEqual(texts(u.update('standalone','「本当？」次の話です。',true,200)),['「本当？」','次の話です。']);
  }
});

test('stable unpunctuated Japanese needs a clear following sentence before early release',()=>{
  const u=new Utterances('paragraph'),opening='皆さんお待たせしました',tail='今日は一緒に遊びましょう';
  assert.deepEqual(u.update('live',opening,false,0),[]);
  assert.deepEqual(texts(u.update('live',opening+'今日は',false,300)),[opening]);
  assert.deepEqual(texts(u.update('live',opening+tail,true,1600)),[tail]);
  for(const text of ['本当は休みたいんですけど今日は続けます','「始めます次は」って言った','まだやってないと聞きました','分からないので調べています']){
    assert.deepEqual(texts(u.update(text,text,true,2000)),[text]);
  }
});

test('length limits keep Japanese negatives and continuations together',()=>{
  for(const mode of ['streaming','paragraph'] as const){
    const limit=mode==='streaming'?UTTERANCE_CHUNK_CHARS:PARAGRAPH_CHUNK_CHARS,u=new Utterances(mode);
    for(const phrase of ['ではありません','じゃない','ませんでした','ないでください','ないといけない','なければならない','かもしれない','ですけど','「本当？」って聞かれた']){
      for(let cut=1;cut<phrase.length;cut++){
        const text='話'.repeat(limit-cut)+phrase+'続きです。';
        const parts=texts(u.update(phrase+cut,text,true,0));
        assert.equal(parts.join(''),text);
        assert.ok(parts.some(p=>p.includes(phrase)),JSON.stringify(parts));
        assert.ok(parts.every(p=>Array.from(p).length<=limit));
      }
    }
  }
});

test('timed streaming tails wait for missing negative auxiliaries and quote attribution without spinning',()=>{
  for(const [opening,continuation] of [
    ['今回の配信が最後というわけでは','ありません。'],
    ['最後までクリアしなければ','いけません。'],
    ['昨日の配信で「まだ帰らない？」','って聞かれました。']
  ]){
    const u=new Utterances();
    assert.deepEqual(u.update('live',opening,false,0),[]);
    assert.equal(u.nextTailFlushAt(),undefined);
    assert.deepEqual(u.flush(1500),[]);
    assert.deepEqual(texts(u.update('live',opening+continuation,true,1600)),[opening+continuation]);
  }
});

test('long cumulative snapshot corrections use banded alignment without replaying confirmed clauses',()=>{
  const body=Array.from({length:24},(_,i)=>`第${i+1}の話題を順番に読んでいきます。`).join('');
  const before='最初は金曜日の予定です。'+body;
  const u=new Utterances('paragraph');
  const first=u.update('long',before,false,0);
  assert.ok(first.length>=20);
  first.forEach(p=>u.confirm(p.id,p.text));
  // Revise near the start of a >400-char utterance (n * m > 120,000) and append a new sentence.
  const corrected='最初はとても大事な土曜日の予定です。'+body;
  const fresh='最後に次回の予定をお伝えします。';
  const next=u.update('long',corrected+fresh,true,500);
  assert.deepEqual(texts(next),[fresh]);
  // Also verify large deletion near the start (n > m + 64, n * m > 120,000) keeps alignment exact.
  const shrink=new Utterances('paragraph');
  const removed='これは後で削られる長い前置きです。'.repeat(5);
  const longBefore='前半：'+removed+body;
  const shrunk=shrink.update('shrink',longBefore,false,0);
  shrunk.forEach(p=>shrink.confirm(p.id,p.text));
  const afterDelete='前半：'+body+'新しい結論です。';
  assert.deepEqual(texts(shrink.update('shrink',afterDelete,true,800)),['新しい結論です。']);
});

test('sentence anchors distinguish a shared polite ending, inserted speech and deletions',()=>{
  for(const [before,after,expected] of [
    ['そうです。','そう。次です。',['次です。']],
    ['甲。丙。','甲。乙。丙。丁。',['乙。','丁。']],
    ['最初です。終わりです。','最初です。追加です。終わりです。最後です。',['追加です。','最後です。']]
  ] as const){
    const u=new Utterances('paragraph');
    for(const p of u.update('a',before,false,0))u.confirm(p.id,p.text);
    const inserted=u.update('a',after,true,500);
    assert.deepEqual(texts(inserted),expected);
    assert.deepEqual(u.update('a',after,true,900),[]);
  }
  const u=new Utterances('paragraph',()=>true);
  const original=u.update('a','九時です。始めます。',false);
  const removed=u.update('a','始めます。',true);
  assert.deepEqual(removed.map(p=>[p.id,p.removed]),[[original[0].id,true]]);
  assert.equal(u.update('a','終わります。',true)[0].id,original[1].id);
});
