import type {SpeechPiece} from './utterances';

// ASR snapshots are cumulative. Only the newly emitted suffix owns the interval
// after the previous confirmed boundary, even if the snapshot restates its start.
export interface LiveTiming {
  receivedAt:number;
  sourceEndAt?:number;
  startMs?:number;
  endMs?:number;
  length:number;
  wordEnds?:Map<number,number>;
  cursor?:{order:number;chars:number;ms:number;startMs:number};
}

export function timedWords(raw:unknown,leading:number,length:number,offset:number){
  if(!Array.isArray(raw)||!raw.length)return;
  const words=new Map<number,number>();
  let last=0,at=0;
  for(const pair of raw.slice(0,128)){
    if(!Array.isArray(pair)||pair.length!==2)continue;
    const [position,end]=pair;
    if(!Number.isSafeInteger(position)||!Number.isSafeInteger(end)||end<at||
      position-leading<=last||position-leading>length)continue;
    last=position-leading;at=end;
    words.set(last,offset+end);
  }
  return words.size?words:undefined;
}

export function timeSpeechPiece(piece:SpeechPiece,meta:LiveTiming|undefined,elapsed:number,offset:number,revision:boolean){
  const captured=meta?.endMs??elapsed;
  const cursor=meta?.cursor;
  const start=meta?.startMs??Math.max(offset,captured-2000);
  const from=cursor?(revision?cursor.startMs:cursor.ms):start;
  const chars=piece.sourceEnd??meta?.length??0;
  piece.startMs=from;
  piece.sourceEndAt=meta?.sourceEndAt;
  if(!meta)return;

  // Prefer an aligned word boundary. With only sentence-level VAD times,
  // interpolate the remaining interval rather than stacking every row at 1 ms.
  const before=revision?Math.max(0,chars-piece.text.length):cursor?.chars??0;
  const wordEnd=meta.wordEnds?.get(chars);
  const end=wordEnd!==undefined&&wordEnd>from?wordEnd:captured;
  let until=end;
  if(chars<meta.length&&chars>before&&end>from&&end!==wordEnd){
    until=from+Math.max(1,Math.round((end-from)*(chars-before)/(meta.length-before)));
  }
  if(until>from){
    piece.endMs=until;
    if(meta.sourceEndAt!==undefined&&meta.endMs!==undefined&&meta.endMs>until){
      piece.sourceEndAt=meta.sourceEndAt-(meta.endMs-until);
    }
  }
  meta.cursor={order:piece.order,chars,ms:piece.endMs??from,startMs:from};
}
