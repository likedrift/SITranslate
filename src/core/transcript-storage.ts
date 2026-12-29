import {MAX_TRANSCRIPT_SESSIONS, type TranscriptSession} from './transcript';

interface LocalStorage {
  get(keys:string[]):Promise<Record<string,unknown>>;
  set(values:Record<string,unknown>):Promise<void>;
  remove(keys:string[]):Promise<void>;
}

const key=(id:string)=>'transcriptSession:'+id;
const validId=(id:unknown):id is string=>typeof id==='string'&&id.length>0&&id.length<=128;
function isSession(value:unknown):value is TranscriptSession{
  const row=value as TranscriptSession;
  return validId(row?.id)&&Array.isArray(row.entries);
}

/** The worker owns the live objects. Only a changed session crosses the storage
 * boundary; a separate, small index determines membership and display order. */
export class TranscriptStorage {
  sessions:TranscriptSession[]=[];
  private index:string[]=[];
  private dirty=new Set<string>();
  private legacy=false;
  private loaded=false;
  private pendingDelete:string[]=[];
  private writes=Promise.resolve();

  constructor(private local:LocalStorage){}

  async load(){
    const {transcriptIndex,transcriptSessions,transcriptPendingDelete}=
      await this.local.get(['transcriptIndex','transcriptSessions','transcriptPendingDelete']);
    this.legacy=Array.isArray(transcriptSessions)||transcriptSessions===null;
    const old=Array.isArray(transcriptSessions)?transcriptSessions.filter(isSession).slice(0,MAX_TRANSCRIPT_SESSIONS):[];
    if(Array.isArray(transcriptPendingDelete))this.pendingDelete=transcriptPendingDelete.filter(validId);
    if(Array.isArray(transcriptIndex)){
      // Even an empty index is authoritative if the worker was suspended
      // between committing the new keys and removing the legacy archive.
      this.index=[...new Set(transcriptIndex.filter(validId))].slice(0,MAX_TRANSCRIPT_SESSIONS);
      const saved=this.index.length?await this.local.get(this.index.map(key)):{};
      for(const id of this.index){
        const session=saved[key(id)];
        if(isSession(session)&&session.id===id)this.sessions.push(session);
        else{
          const recovered=old.find(row=>row.id===id);
          if(recovered){this.sessions.push(recovered);this.dirty.add(id);}
        }
      }
    }else this.sessions=old;
    this.loaded=true;
    // A failed migration must leave the loaded history usable. The next
    // flush will retry, or a new worker can read the untouched legacy key.
    if(this.legacy||this.pendingDelete.length)await this.flush().catch(()=>{});
  }

  markDirty(id:string){this.dirty.add(id);}

  flush(){
    if(!this.loaded)return this.writes; // onSuspend can fire during startup
    // Read current state only once the preceding write has settled. Mutations
    // while set/remove is pending are picked up by the following flush.
    this.writes=this.writes.catch(()=>{}).then(()=>this.commit());
    return this.writes;
  }

  private async write(values:Record<string,unknown>,remove:string[]){
    try{
      // chrome.storage serializes these values at invocation.
      await this.local.set(values);
    }catch(error){
      // If there is not enough headroom for two archives, replace obsolete
      // data with null in the same quota-checked write as its replacement.
      // Never remove the only durable copy before the new one is accepted.
      if(!/quota/i.test(String(error))||(!this.legacy&&!remove.length))throw error;
      if(this.legacy)values.transcriptSessions=null;
      for(const id of remove)values[key(id)]=null;
      await this.local.set(values);
    }
  }

  private async commit(){
    const ids=this.sessions.map(session=>session.id);
    const changed=ids.length!==this.index.length||ids.some((id,i)=>id!==this.index[i]);
    const remove=[...new Set([...this.pendingDelete,...this.index])].filter(id=>!ids.includes(id));
    const values:Record<string,unknown>={};
    if(changed||this.legacy)values.transcriptIndex=ids;
    for(const session of this.sessions){
      if(this.dirty.has(session.id)||!this.index.includes(session.id))values[key(session.id)]=session;
    }
    // Keep a small cleanup record across the two storage operations. A crash
    // after set() must not leave a deleted transcript occupying quota forever.
    if(changed&&remove.length)values.transcriptPendingDelete=remove;
    const dirty=this.dirty;
    this.dirty=new Set();
    try{
      if(Object.keys(values).length)await this.write(values,remove);
    }catch(error){
      for(const id of dirty)this.dirty.add(id);
      throw error;
    }
    this.index=ids;
    const obsolete=remove.map(key);
    if(this.legacy)obsolete.push('transcriptSessions');
    if(remove.length||this.pendingDelete.length)obsolete.push('transcriptPendingDelete');
    this.pendingDelete=remove;
    if(obsolete.length)await this.local.remove(obsolete);
    this.pendingDelete=[];
    this.legacy=false;
  }
}
