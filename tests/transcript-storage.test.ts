import {test} from 'node:test';
import assert from 'node:assert/strict';
import {TranscriptStorage} from '../src/core/transcript-storage.ts';
import {createSession,createTranscriptRecorder,MAX_TRANSCRIPT_BYTES,type TranscriptSession} from '../src/core/transcript.ts';

type Data=Record<string,unknown>;
const key=(id:string)=>'transcriptSession:'+id;
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
function session(id:string,count=1):TranscriptSession{
  const session=createSession({id,title:'配信 '+id,url:'https://example.test/'+id,sourceType:'speech',now:1000});
  session.entries=Array.from({length:count},(_,i)=>({
    id:'line-'+i,seq:i+1,startMs:i*1000,endMs:i*1000+900,source:'あ'.repeat(100),translation:'译'.repeat(100),updatedAt:1000
  }));
  return session;
}

function storage(initial:Data={}){
  const data=structuredClone(initial),writes:Data[]=[],removals:string[][]=[];
  return {
    data,writes,removals,maxBytes:Infinity,failWrite:false,failRemove:false,
    async get(keys:string[]){
      return structuredClone(Object.fromEntries(keys.filter(k=>k in data).map(k=>[k,data[k]])));
    },
    async set(values:Data){
      const copy=structuredClone(values);
      writes.push(copy);
      if(this.failWrite)throw new Error('unavailable');
      if(Number.isFinite(this.maxBytes)&&bytes({...data,...copy})>this.maxBytes)throw new Error('QUOTA_BYTES quota exceeded');
      Object.assign(data,copy);
    },
    async remove(keys:string[]){
      removals.push(keys);
      if(this.failRemove)throw new Error('interrupted');
      for(const k of keys)delete data[k];
    }
  };
}

test('legacy transcript order and payloads migrate together, including when quota cannot hold two copies',async()=>{
  const old=[session('b:2'),session('a'),session('中文')];
  for(const tight of [false,true]){
    const local=storage({transcriptSessions:old,untouched:true});
    if(tight)local.maxBytes=bytes(local.data)+200;
    const archive=new TranscriptStorage(local);
    await archive.load();
    assert.deepEqual(archive.sessions,old);
    assert.deepEqual(local.data.transcriptIndex,old.map(s=>s.id));
    assert.deepEqual(local.removals,[['transcriptSessions']]);
    assert.equal(local.data.untouched,true);
    assert.ok(!('transcriptSessions' in local.data));
    assert.equal(local.writes.length,tight?2:1);
    for(const row of old)assert.deepEqual(local.data[key(row.id)],row);
    const restored=new TranscriptStorage(local);
    await restored.load();await restored.flush();
    assert.deepEqual(restored.sessions,old);
    assert.equal(local.writes.length,tight?2:1);
  }
});

test('failed migration retains its durable source and recent in-memory edits until the next successful flush',async()=>{
  const old=[session('old'),session('other'),session('keep')],local=storage({transcriptSessions:old});
  local.failWrite=true;
  const archive=new TranscriptStorage(local);
  await archive.load();
  assert.deepEqual(local.data,{transcriptSessions:old});
  assert.equal(local.removals.length,0);
  archive.sessions[1].title='改名';archive.markDirty('other');
  local.failWrite=false;
  await archive.flush();
  assert.deepEqual(local.data[key('other')],archive.sessions[1]);
  assert.ok(!('transcriptSessions' in local.data));
  assert.deepEqual(local.data.transcriptIndex,['old','other','keep']);
});

test('suspending before indexed reads settle cannot write an empty archive or remove pending sessions',async()=>{
  const data={transcriptIndex:['b','a'],[key('a')]:session('a'),[key('b')]:session('b')};
  const local=storage(data),archive=new TranscriptStorage(local);
  const get=local.get;
  let release!:()=>void,ready!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{ready=resolve;});
  local.get=async keys=>{if(keys.includes(key('a'))){ready();await gate;}return get(keys);};
  const loading=archive.load();
  await started;await archive.flush();
  assert.equal(local.writes.length,0);
  assert.equal(local.removals.length,0);
  release();await loading;
  assert.deepEqual(archive.sessions,[data[key('b')],data[key('a')]]);
});

test('a new cue writes one dirty session, reordering adds only the index, eviction clears the old key',async()=>{
  const old=Array.from({length:10},(_,i)=>session('session-'+i,i?500:50));
  const local=storage({transcriptSessions:old}),archive=new TranscriptStorage(local);
  await archive.load();
  const record=createTranscriptRecorder();
  const append=(s:TranscriptSession)=>{
    archive.sessions=record(archive.sessions,s,{id:'new',startMs:550000,source:'新しい文',translation:'新句子',now:2000});
    archive.markDirty(s.id);
  };
  append(archive.sessions[0]);await archive.flush();
  const patch=local.writes.at(-1)!;
  assert.deepEqual(Object.keys(patch),[key('session-0')]);
  const full=bytes({transcriptSessions:archive.sessions}),incremental=bytes(patch);
  assert.ok(full>3_000_000&&full<MAX_TRANSCRIPT_BYTES);
  assert.ok(incremental<full*.02);
  console.log('Transcript persistence bytes (10 sessions, 1 dirty)',{full,incremental});
  append(archive.sessions[1]);await archive.flush();
  assert.deepEqual(Object.keys(local.writes.at(-1)!).sort(),['transcriptIndex',key('session-1')]);
  append(session('fresh'));await archive.flush();
  assert.equal(archive.sessions.length,10);
  assert.ok(!(key('session-9') in local.data));
  assert.deepEqual(local.data.transcriptIndex,archive.sessions.map(s=>s.id));
  assert.ok(!('transcriptPendingDelete' in local.data));
});

test('edits made during a blocked write survive, failed dirty writes retry and deletion cannot race older snapshots',async()=>{
  const local=storage({transcriptSessions:[session('a'),session('b')]}),archive=new TranscriptStorage(local);
  await archive.load();
  let unblock!:()=>void,started!:()=>void;
  const gate=new Promise<void>(resolve=>{unblock=resolve;});
  const waiting=new Promise<void>(resolve=>{started=resolve;});
  const write=local.set.bind(local);
  local.set=async values=>{const snapshot=structuredClone(values);started();await gate;await write(snapshot);};
  archive.sessions[0].title='first';archive.markDirty('a');
  const first=archive.flush();
  await waiting;
  archive.sessions[0].title='second';archive.markDirty('a');
  archive.sessions=archive.sessions.slice(0,1);
  const second=archive.flush();
  unblock();await Promise.all([first,second]);
  assert.deepEqual(local.data,{transcriptIndex:['a'],[key('a')]:archive.sessions[0]});
  local.failWrite=true;
  archive.sessions[0].title='third';archive.markDirty('a');
  await assert.rejects(archive.flush(),/unavailable/);
  local.failWrite=false;
  await archive.flush();
  assert.deepEqual(local.data[key('a')],archive.sessions[0]);
});

test('suspension during cleanup cannot revive deleted sessions and a reused ID is never removed',async()=>{
  const old=[session('a'),session('b')],local=storage({transcriptSessions:old});
  local.failRemove=true;
  const archive=new TranscriptStorage(local);
  await archive.load();
  archive.sessions=[];
  await assert.rejects(archive.flush(),/interrupted/);
  assert.deepEqual(local.data.transcriptIndex,[]);
  assert.deepEqual(local.data.transcriptSessions,old);
  for(const recreate of [false,true]){
    const copy=storage(local.data),resumed=new TranscriptStorage(copy);
    copy.failRemove=recreate;
    await resumed.load();
    assert.deepEqual(resumed.sessions,[]);
    if(recreate){
      resumed.sessions=[session('a',2)];resumed.markDirty('a');
      copy.failRemove=false;await resumed.flush();
      assert.deepEqual(copy.data,{transcriptIndex:['a'],[key('a')]:resumed.sessions[0]});
    }else assert.deepEqual(copy.data,{transcriptIndex:[]});
  }
});
