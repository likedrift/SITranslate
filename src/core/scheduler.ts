import {rateLimitBackoffMs} from './rate-limit';
interface Work<T> { priority: number; signal: AbortSignal; run: () => Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void; unlisten: () => void }
export type SchedulerLane = 'shared' | 'live';
/**
 * `shared` is the page / selection / video-subtitle pool.
 * `live` is a separate FIFO lane for `subtitle-live-` requests: it does not wait
 * for a shared slot, and it never runs more than `liveConcurrency` requests at once.
 * Queued live work stays in arrival order so a later fragment cannot pass an earlier one.
 */
export class Scheduler {
  private pressure:Record<SchedulerLane,{until:number;hits:number;clean:number;timer?:ReturnType<typeof setTimeout>}>={
    shared:{until:0,hits:0,clean:0},live:{until:0,hits:0,clean:0}
  };
  private shared: Work<unknown>[] = [];
  private live: Work<unknown>[] = [];
  private sharedRunning = 0;
  private liveRunning = 0;
  constructor(private concurrency = 2, private liveConcurrency = 1) {}
  enqueue<T>(priority: number, signal: AbortSignal, run: () => Promise<T>, lane: SchedulerLane = 'shared'): Promise<T> {
    return new Promise((resolve,reject) => {
      if (signal.aborted) { reject(new DOMException('已取消','AbortError')); return; }
      const queue = lane === 'live' ? this.live : this.shared;
      const job: Work<T> = {priority,signal,run,resolve,reject,unlisten:()=>{}};
      const abort = () => { const i=queue.indexOf(job as Work<unknown>); if(i>=0) {queue.splice(i,1);job.unlisten();reject(new DOMException('已取消','AbortError'));} };
      signal.addEventListener('abort',abort,{once:true});
      job.unlisten=()=>signal.removeEventListener('abort',abort);
      queue.push(job as Work<unknown>);
      if (lane !== 'live') queue.sort((a,b)=>b.priority-a.priority);
      this.pump();
    });
  }
  private start(job: Work<unknown>, lane: SchedulerLane) {
    job.unlisten();
    if (lane === 'live') this.liveRunning++; else this.sharedRunning++;
    const state=this.pressure[lane],started=Date.now();
    Promise.resolve().then(()=> {job.signal.throwIfAborted();return job.run();})
      .then(value=>{
        if(state.until&&started>=state.until&&!job.signal.aborted){
          state.hits=0;
          if(++state.clean===4)state.until=0;
        }
        job.resolve(value);
      },error=>{
        if(error?.rateLimited){
          // Parallel responses to the same burst count as one cooldown.
          if(started>=state.until){
            state.until=Date.now()+rateLimitBackoffMs(state.hits++);
            state.clean=0;
          }
        }else if(!job.signal.aborted&&started>=state.until)state.clean=0;
        job.reject(error);
      }).finally(()=>{if(lane==='live')this.liveRunning--;else this.sharedRunning--;this.pump();});
  }
  private capacity(lane:SchedulerLane,normal:number){
    const state=this.pressure[lane];
    if(!state.until)return normal;
    const wait=state.until-Date.now();
    if(wait<=0)return 1;
    if(state.timer===undefined)state.timer=setTimeout(()=>{state.timer=undefined;this.pump();},wait);
    return 0;
  }
  private pump() {
    while(this.shared.length&&this.sharedRunning<this.capacity('shared',this.concurrency))this.start(this.shared.shift()!,'shared');
    while(this.live.length&&this.liveRunning<this.capacity('live',this.liveConcurrency))this.start(this.live.shift()!,'live');
  }
}
