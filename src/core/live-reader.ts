export interface LiveCaption {id:string;version:string;source:string;text:string;final:boolean;streamed?:boolean;traceId?:string;sourceEndAt?:number;arrivedAt:number}
export const readingMs=(text:string)=>Math.min(6000,Math.max(1800,1100+Array.from(text).length*95));
export function sentenceHoldMs(text:string):number{
  return Math.min(5200,Math.max(1200,900+Array.from(text).length*75));
}
// Bounded reading buffer; no audio, DOM or timers. The page owns its existing refresh timer.
export class LiveReader {
  private confirmed=new Map<string,LiveCaption>();
  items:LiveCaption[]=[];currentId='';paused=false;shownAt=0;finalAt=0;dropped:LiveCaption[]=[];
  get current(){return this.items.find(c=>c.id===this.currentId);}
  get previous(){const i=this.items.findIndex(c=>c.id===this.currentId);return this.items.slice(0,i).filter(c=>c.final).at(-1);}
  get pending(){const i=this.items.findIndex(c=>c.id===this.currentId);return this.items.slice(i+1).length;}
  reset(){this.items=[];this.confirmed.clear();this.currentId='';this.paused=false;this.shownAt=0;this.finalAt=0;this.dropped=[];}
  receive(cue:LiveCaption,now:number,mode='balanced'){
    const old=this.items.find(c=>c.id===cue.id);cue={...cue,streamed:!cue.final||old?.version===cue.version&&old.streamed===true};if(old){if(old.version===cue.version&&old.final&&!cue.final)return;const wasFinal=old.final,arrivedAt=old.version===cue.version?old.arrivedAt:cue.arrivedAt;Object.assign(old,cue,{arrivedAt});if(cue.id===this.currentId&&cue.final&&!wasFinal)this.finalAt=now;}
    else this.items.push(cue);
    if(cue.final)this.confirmed.set(cue.id,{...cue});
    if(!this.currentId){
      if(mode==='sentence'){const firstFinal=this.items.find(c=>c.final);if(firstFinal)this.show(firstFinal,now);}
      else this.show(cue,now);
    }
    while(this.pending>3){const i=this.items.findIndex(c=>c.id===this.currentId)+1;this.dropped.push(...this.items.splice(i,1));}
    while(this.items.length>8){const i=this.items.findIndex(c=>c.id!==this.currentId);this.items.splice(i,1);}
    for(const id of this.confirmed.keys())if(!this.items.some(c=>c.id===id))this.confirmed.delete(id);
    this.tick(now,mode);
  }
  tick(now:number,mode='balanced'){
    if(this.paused)return;
    const current=this.current;
    if(!current){
      if(mode==='sentence'){const firstFinal=this.items.find(c=>c.final);if(firstFinal)this.show(firstFinal,now);}
      return;
    }
    if(!current.final||!this.pending)return;
    const i=this.items.findIndex(c=>c.id===current.id);
    while(this.pending>1&&now-this.items[i+1].arrivedAt>4500)this.dropped.push(...this.items.splice(i+1,1));
    const next=this.items[i+1];if(!next)return;
    if(mode==='live'){this.show(next,now);return;}
    if(mode==='sentence'){
      // Hold steady on the complete current sentence until the next complete sentence is ready.
      if(!next.final)return;
      const hold=sentenceHoldMs(current.text);
      // An old arrival time must not erase the reading floor after a backlog or pause.
      const backlog=this.items.slice(i+2).some(c=>c.final);
      const deadline=backlog
        ?Math.max(this.shownAt+1150,Math.min(this.shownAt+Math.round(hold*.52),next.arrivedAt+1300))
        :Math.max(this.shownAt+Math.min(hold,2500),Math.min(this.shownAt+hold,next.arrivedAt+2200));
      if(now<deadline)return;
      this.show(next,now);return;
    }
    // Preserve comfortable reading time in balanced mode instead of cutting off after 200 ms on streamed arrival.
    // Accelerate moderately only when multiple sentences queue up behind the current caption.
    const readUntil=Math.max(this.shownAt+readingMs(current.text),this.finalAt+1200);
    const maxWait=this.pending>=2?1400:2800;
    const deadline=Math.min(readUntil,next.arrivedAt+maxWait);
    if(now<deadline)return;
    this.show(next,now);
  }
  private show(cue:LiveCaption,now:number){this.currentId=cue.id;this.shownAt=now;this.finalAt=cue.final?now:0;}
  back(now:number){const i=this.items.findIndex(c=>c.id===this.currentId);if(i>0){this.paused=true;this.show(this.items[i-1],now);}}
  forward(now:number){const i=this.items.findIndex(c=>c.id===this.currentId);if(i+1<this.items.length){this.paused=true;this.show(this.items[i+1],now);}}
  latest(now:number){this.paused=false;const cue=this.items.at(-1);if(cue)this.show(cue,now);}
  withdraw(id:string,version:string,now:number){const i=this.items.findIndex(c=>c.id===id&&c.version===version&&!c.final);if(i<0)return;const old=this.items[i],saved=this.confirmed.get(id);this.dropped.push(old);if(saved){this.items[i]={...saved};if(this.currentId===id)this.show(this.items[i],now);}else{this.items.splice(i,1);if(this.currentId===id){this.currentId='';const cue=this.items.at(-1);if(cue)this.show(cue,now);}}}
}
