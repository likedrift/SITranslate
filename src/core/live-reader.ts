export interface LiveCaption {id:string;version:string;source:string;text:string;final:boolean;streamed?:boolean;traceId?:string;sourceEndAt?:number;arrivedAt:number}
export const readingMs=(text:string)=>Math.min(6000,Math.max(1800,1100+Array.from(text).length*95));
export function sentenceHoldMs(text:string):number{
  return Math.min(5200,Math.max(1200,900+Array.from(text).length*75));
}
export const LIVE_IDLE_MS=10_000;
const STALE_QUEUE_MS=4500;
export function livePageMs(text:string,pages:number,mode:string){
  const hold=mode==='sentence'?sentenceHoldMs(text):readingMs(text);
  return Math.max(1400,Math.min(3000,Math.floor(hold/Math.max(1,pages))));
}

// Bounded reading buffer; no audio, DOM or timers. The page owns its existing refresh timer.
export class LiveReader {
  private confirmed=new Map<string,LiveCaption>();
  private receivedAt=new Map<string,number>();
  private mode='balanced';
  items:LiveCaption[]=[];currentId='';paused=false;shownAt=0;finalAt=0;dropped:LiveCaption[]=[];
  private eligible(cue:LiveCaption){return this.mode==='sentence'?this.confirmed.get(cue.id):cue;}
  private get index(){return this.items.findIndex(c=>c.id===this.currentId);}
  private waiting(){
    const cues:LiveCaption[]=[];
    for(let i=this.index+1;i<this.items.length;i++){
      const cue=this.eligible(this.items[i]);
      if(cue)cues.push(cue);
    }
    return cues;
  }
  get current(){return this.mode==='sentence'?this.confirmed.get(this.currentId):this.items[this.index];}
  get previous(){
    for(let i=this.index-1;i>=0;i--){
      const saved=this.confirmed.get(this.items[i].id);
      if(saved)return saved;
    }
  }
  get pending(){
    let count=0;
    for(let i=this.index+1;i<this.items.length;i++)if(this.eligible(this.items[i]))count++;
    return count;
  }
  get visiblePrevious(){
    const previous=this.previous;
    if(previous&&(this.paused||this.shownAt-previous.arrivedAt<LIVE_IDLE_MS))return previous;
  }
  // Hide idle captions without losing the history needed for manual review.
  visible(now:number,interacting=false,pages=1){
    const cue=this.current;
    if(!cue||this.paused||interacting)return cue;
    const refreshed=cue.final?this.finalAt:this.receivedAt.get(cue.id)??this.shownAt;
    const hold=Math.min(30000,Math.max(LIVE_IDLE_MS,pages*3000));
    return now-Math.max(this.shownAt,refreshed)<hold?cue:undefined;
  }
  reset(){this.items=[];this.confirmed.clear();this.receivedAt.clear();this.currentId='';this.paused=false;this.shownAt=0;this.finalAt=0;this.dropped=[];}
  receive(cue:LiveCaption,now:number,mode='balanced'){
    const old=this.items.find(c=>c.id===cue.id);
    if(old?.version===cue.version&&old.final&&!cue.final)return;
    cue={...cue,streamed:!cue.final||old?.version===cue.version&&old.streamed===true};
    this.receivedAt.set(cue.id,now);
    if(old){
      if(cue.id===this.currentId&&cue.final&&(!old.final||old.version!==cue.version)){
        this.finalAt=now;
        if(mode==='sentence')this.shownAt=now;
      }
      const arrivedAt=old.version===cue.version?old.arrivedAt:cue.arrivedAt;
      Object.assign(old,cue,{arrivedAt});
    }else this.items.push(cue);
    if(cue.final)this.confirmed.set(cue.id,{...cue});
    // Advance a due caption before enforcing the queue cap. A new provisional
    // delta must never evict one of the three waiting completed translations.
    this.tick(now,mode);
    const completed=this.waiting().filter(c=>this.confirmed.has(c.id));
    while(completed.length>3)this.remove(completed.shift()!.id,true);
    while(this.items.length>8){
      const history=this.index>0;
      const oldest=history?this.items[0]:this.items.find(c=>c.id!==this.currentId&&!this.confirmed.has(c.id));
      if(!oldest)break;
      this.remove(oldest.id,!history);
    }
  }
  tick(now:number,mode='balanced'){
    this.mode=mode;
    const current=this.current;
    if(!current){
      // Switching from streaming to sentence mode retracts the draft even
      // while paused. Retain it internally for finalization or switching back.
      const eligible=this.previous??this.waiting()[0];
      if(eligible)this.show(eligible,now);
      else this.currentId='';
      return;
    }
    if(this.paused||this.index===this.items.length-1)return;
    const pending=this.waiting();
    if(!current.final){
      if(now-(this.receivedAt.get(current.id)??current.arrivedAt)>STALE_QUEUE_MS&&pending.some(c=>c.final)){
        this.withdraw(current.id,current.version,now);
      }
      return;
    }
    // A slow stream can have a very old first token but a brand-new final.
    // Only skip stale waiting text if a newer complete replacement exists.
    while(pending.length>1&&pending.slice(1).some(c=>c.final)){
      const head=pending[0];
      if(now-(this.receivedAt.get(head.id)??head.arrivedAt)<=STALE_QUEUE_MS)break;
      this.remove(pending.shift()!.id,true);
    }
    const next=pending[0];if(!next)return;
    if(mode==='live'){this.show(next,now);return;}
    if(mode==='sentence'){
      // Hold steady on the complete current sentence until the next complete sentence is ready.
      if(!next.final)return;
      const hold=sentenceHoldMs(current.text);
      // An old arrival time must not erase the reading floor after a backlog or pause.
      const backlog=pending.length>1;
      const deadline=backlog
        ?Math.max(this.shownAt+1150,Math.min(this.shownAt+Math.round(hold*.52),next.arrivedAt+1300))
        :Math.max(this.shownAt+Math.min(hold,2500),Math.min(this.shownAt+hold,next.arrivedAt+2200));
      if(now<deadline)return;
      this.show(next,now);return;
    }
    // Preserve comfortable reading time in balanced mode instead of cutting off after 200 ms on streamed arrival.
    // Accelerate moderately only when multiple sentences queue up behind the current caption.
    const maxWait=pending.length>=2?1400:2800;
    const deadline=Math.max(this.finalAt+1200,Math.min(this.shownAt+readingMs(current.text),next.arrivedAt+maxWait));
    if(now<deadline)return;
    this.show(next,now);
  }
  private remove(id:string,skipped:boolean){
    const i=this.items.findIndex(c=>c.id===id);
    if(i<0)return;
    const [removed]=this.items.splice(i,1);
    if(skipped)this.dropped.push(removed);
    this.confirmed.delete(id);this.receivedAt.delete(id);
  }
  private show(cue:LiveCaption,now:number){this.currentId=cue.id;this.shownAt=now;this.finalAt=cue.final?now:0;}
  back(now:number){const cue=this.previous;if(cue){this.paused=true;this.show(cue,now);}}
  forward(now:number){const cue=this.waiting()[0];if(cue){this.paused=true;this.show(cue,now);}}
  latest(now:number){
    this.paused=false;
    const cue=this.waiting().at(-1)??this.current;
    if(cue)this.show(cue,now);
  }
  withdraw(id:string,version:string,now:number){
    const i=this.items.findIndex(c=>c.id===id&&c.version===version&&!c.final);
    if(i<0)return;
    const saved=this.confirmed.get(id);
    if(saved){
      this.dropped.push(this.items[i]);
      this.items[i]={...saved};
      if(this.currentId===id)this.show(saved,now);
    }else{
      const replacement=this.currentId===id?this.waiting()[0]??this.previous:undefined;
      this.remove(id,true);
      if(this.currentId===id){
        this.currentId='';
        if(replacement)this.show(replacement,now);
      }
    }
  }
}
