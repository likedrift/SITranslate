import {asrSession,isStreaming,pcmBase64,speechUrl,vadSilenceMs,type SpeechSettings,type SpeechUsage} from './speech';
export type SpeechEvent={kind:'ready'|'failed'|'warning'|'finished'}|{kind:'usage';usage:SpeechUsage}|{kind:'transcript';itemId:string;text:string;preview:string;final:boolean;beginMs?:number;endMs?:number;audioEndMs?:number;wordEnds?:[number,number][]};
export interface SpeechProtocol {url:string;start:unknown;finish:unknown;audio:(pcm:Uint8Array)=>Uint8Array|Record<string,unknown>;parse:(data:any)=>SpeechEvent[]}
const nonnegative=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=1e12;
function usage(value:any):SpeechEvent[]{if(!value||!nonnegative(value.input_tokens)||!nonnegative(value.output_tokens))return [];return [{kind:'usage',usage:{inputTokens:value.input_tokens,outputTokens:value.output_tokens,totalTokens:value.input_tokens+value.output_tokens}}];}
type Transcript=Extract<SpeechEvent,{kind:'transcript'}>;
const MAX_TRANSCRIPT=2000;
const clip=(text:string)=>text.length<=MAX_TRANSCRIPT?text:text.slice(0,MAX_TRANSCRIPT).replace(/[\uD800-\uDBFF]$/,'');

// ASR updates are cumulative. Seal only confirmed text and retain a stable item ID for the
// growing suffix. A sliding window would shift earlier offsets and replay translated speech.
// Re-anchor a sealed prefix when the recognizer inserts/deletes earlier words.
// Match the longest context first, nearest to the old boundary on a tie.
// Work stays bounded even on long, repetitive cumulative transcripts.
function sealedOffset(prefix:string,text:string,suffix:string){
  if(text.startsWith(prefix)||!text||prefix.startsWith(text))return prefix.length;
  let common=0;
  while(common<prefix.length&&prefix[common]===text[common])common++;
  const start=Math.max(0,common-128),window=text.slice(start);
  if(suffix){
    const anchor=prefix.slice(-64)+suffix;
    const index=window.indexOf(anchor);
    if(index>=0)return start+index+anchor.length-suffix.length;
  }
  for(const size of [128,64,32,16,8,4]){
    const anchor=prefix.slice(-size);
    const at=Math.max(0,prefix.length-size-start);
    const left=window.lastIndexOf(anchor,at),right=window.indexOf(anchor,at);
    if(left<0&&right<0)continue;
    const match=left<0||right>=0&&right-at<at-left?right:left;
    return start+match+size;
  }
  // Edits right at the boundary may have destroyed the prefix anchor.
  // Prefer the previous continuation over replaying the whole sealed block.
  if(suffix){
    const next=text.indexOf(suffix,common);
    if(next>=common)return next;
  }
  return Math.max(common,prefix.length-128);
}
function transcriptPackets(){
  const tails=new Map<string,{prefix:string;id:string;suffix:string}>();
  return (event:Transcript):Transcript[]=>{
    const tail=tails.get(event.itemId);
    if(!tail&&event.text.length<=MAX_TRANSCRIPT){
      event.preview=clip(event.preview);
      return [event];
    }
    // Offsets and the sentence start belong to the original unsplit snapshot.
    const {itemId,text,preview,beginMs,wordEnds:_,...metadata}=event;
    let id=tail?.id??itemId;
    let offset=tail?sealedOffset(tail.prefix,text,tail.suffix):0;
    if(offset>0&&/[\uDC00-\uDFFF]/.test(text.charAt(offset)))offset--;
    if(tail&&text.length>=offset){tail.prefix=text.slice(0,offset);tail.suffix=text.slice(offset,offset+64);}
    const packets:Transcript[]=[];
    while(text.length-offset>MAX_TRANSCRIPT){
      const part=clip(text.slice(offset));
      packets.push({kind:'transcript',itemId:id,text:part,preview:'',final:true,
        ...(!offset&&beginMs!==undefined?{beginMs}:{})});
      offset+=part.length;
      id=crypto.randomUUID();
      tails.set(itemId,{prefix:text.slice(0,offset),suffix:text.slice(offset,offset+64),id});
      if(tails.size>32)tails.delete(tails.keys().next().value!);
    }
    packets.push({...metadata,itemId:id,text:text.slice(offset),preview:clip(preview.slice(Math.max(0,offset-text.length))),
      ...(!offset&&beginMs!==undefined?{beginMs}:{})});
    return packets;
  };
}

// Each pair contains a UTF-16 end offset in the original sentence and an ASR time in ms.
function boundedEnds(full:string,ends:[number,number][]){
  if(ends.length<=128)return ends;
  const kept=new Set(ends.filter(([offset])=>/[。！？!?…、，,.;；：:]/.test(full[offset-1])).slice(-127));
  for(let i=ends.length-1;i>=0&&kept.size<128;i--)kept.add(ends[i]);
  return ends.filter(pair=>kept.has(pair));
}

// The sentence is authoritative. Keep the aligned prefix even if later tokenization diverges.
function alignedWords(full:string,words:unknown,final:boolean,beginMs?:number,finalEndMs?:number){
  let offset=0,endMs:number|undefined;
  let previous=beginMs??0;
  const ends:[number,number][]=[];
  if(Array.isArray(words))for(const word of words){
    if(offset===full.length||!final&&word?.fixed!==true||typeof word?.text!=='string')break;
    let start=offset;
    if(!full.startsWith(word.text,start)){
      while(start<full.length&&/\s/.test(full[start]))start++;
      if(!full.startsWith(word.text,start))break;
    }
    let next=start+word.text.length;
    const punctuation=word.punctuation;
    if(typeof punctuation==='string'&&punctuation&&!word.text.endsWith(punctuation)&&full.startsWith(punctuation,next))next+=punctuation.length;
    if(next===start)break;
    offset=next;
    endMs=nonnegative(word.end_time)&&word.end_time>=previous&&word.end_time<=(finalEndMs??Infinity)?word.end_time:undefined;
    if(endMs!==undefined){
      previous=endMs;
      if(full.length<=MAX_TRANSCRIPT)ends.push([offset,endMs]);
    }
  }
  return {offset,endMs,wordEnds:boundedEnds(full,ends)};
}
export function speechProtocol(s:SpeechSettings,taskId=crypto.randomUUID()):SpeechProtocol{
  const packets=transcriptPackets();
  if(!isStreaming(s.model)){
    // VAD boundaries can arrive separately from the corresponding text.
    const times=new Map<string,{beginMs?:number;endMs?:number}>();
    return {url:speechUrl(s.endpoint,s.model),start:asrSession(s),finish:{type:'session.finish',event_id:crypto.randomUUID()},audio:pcm=>({type:'input_audio_buffer.append',event_id:crypto.randomUUID(),audio:pcmBase64(pcm)}),parse:data=>{
      const itemId=typeof data?.item_id==='string'?data.item_id.trim().slice(0,100):'';
      const started=data?.type==='input_audio_buffer.speech_started';
      if(started||data?.type==='input_audio_buffer.speech_stopped'){
        const ms=started?data.audio_start_ms:data.audio_end_ms;
        if(itemId&&nonnegative(ms)){
          times.set(itemId,{...times.get(itemId),...(started?{beginMs:ms}:{endMs:ms})});
          if(times.size>32)times.delete(times.keys().next().value!);
        }
        return [];
      }
      if(data?.type==='session.updated')return [{kind:'ready'}];if(data?.type==='error')return [{kind:'failed'}];if(data?.type==='session.finished')return [{kind:'finished'}];
      if(data?.type==='conversation.item.input_audio_transcription.failed'){times.delete(itemId);return [{kind:'warning'}];}
      const final=data?.type==='conversation.item.input_audio_transcription.completed';if(!final&&data?.type!=='conversation.item.input_audio_transcription.text')return [];
      const text=final?data.transcript:data.text;if(!itemId||typeof text!=='string')return [];
      const saved=times.get(itemId);
      const beginMs=nonnegative(data.audio_start_ms)?data.audio_start_ms:saved?.beginMs;
      const endMs=nonnegative(data.audio_end_ms)?data.audio_end_ms:saved?.endMs;
      if(final)times.delete(itemId);
      return packets({kind:'transcript',itemId,text,preview:!final&&typeof data.stash==='string'?data.stash:'',final,
        ...(beginMs!==undefined?{beginMs}:{}),...(endMs!==undefined&&endMs>=(beginMs??0)?{endMs,audioEndMs:endMs}:{})});
    }};
  }
  const header={task_id:taskId,streaming:'duplex'};
  return {url:speechUrl(s.endpoint,s.model),start:{header:{...header,action:'run-task'},payload:{task_group:'audio',task:'asr',function:'recognition',model:s.model,parameters:{format:'pcm',sample_rate:16000,heartbeat:true,max_sentence_silence:vadSilenceMs(s.silenceDurationMs),...(s.language==='auto'?{}:{language_hints:[s.language]})},input:s.context?{context:[{role:'user',content:[{type:'input_text',text:s.context}]}]}:{}}},finish:{header:{...header,action:'finish-task'},payload:{input:{}}},audio:pcm=>pcm,parse:data=>{
    if(data?.header?.task_id!==taskId)return [];
    const type=data.header.event;if(type==='task-started')return [{kind:'ready'}];if(type==='task-failed')return [{kind:'failed'}];
    const events=usage(data.payload?.usage);if(type==='task-finished')return [...events,{kind:'finished'}];if(type!=='result-generated')return [];
    const sentence=data.payload?.output?.sentence;if(!sentence||sentence.heartbeat===true||!nonnegative(sentence.sentence_id)||sentence.sentence_id<1||typeof sentence.text!=='string')return events;
    const final=sentence.sentence_end===true,full=sentence.text;
    const beginMs=nonnegative(sentence.begin_time)?sentence.begin_time:undefined;
    const finalEndMs=final&&nonnegative(sentence.end_time)&&sentence.end_time>=(beginMs??0)?sentence.end_time:undefined;
    const aligned=alignedWords(full,sentence.words,final,beginMs,finalEndMs);
    const offset=final?full.length:aligned.offset;
    const endMs=finalEndMs??(offset===aligned.offset?aligned.endMs:undefined);
    events.push(...packets({kind:'transcript',itemId:`${taskId}:${sentence.sentence_id}`,text:full.slice(0,offset),
      preview:full.slice(offset),final,...(beginMs!==undefined?{beginMs}:{}),...(endMs!==undefined?{endMs,audioEndMs:endMs}:{}),
      ...(aligned.wordEnds.length?{wordEnds:aligned.wordEnds}:{})}));
    return events;
  }};
}
