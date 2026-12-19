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
