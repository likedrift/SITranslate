import {asrSession,isStreaming,pcmBase64,speechUrl,vadSilenceMs,type SpeechSettings,type SpeechUsage} from './speech';
export type SpeechEvent={kind:'ready'|'failed'|'warning'|'finished'}|{kind:'usage';usage:SpeechUsage}|{kind:'transcript';itemId:string;text:string;preview:string;final:boolean;beginMs?:number;endMs?:number;audioEndMs?:number};
export interface SpeechProtocol {url:string;start:unknown;finish:unknown;audio:(pcm:Uint8Array)=>Uint8Array|Record<string,unknown>;parse:(data:any)=>SpeechEvent[]}
const nonnegative=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=1e12;
function usage(value:any):SpeechEvent[]{if(!value||!nonnegative(value.input_tokens)||!nonnegative(value.output_tokens))return [];return [{kind:'usage',usage:{inputTokens:value.input_tokens,outputTokens:value.output_tokens,totalTokens:value.input_tokens+value.output_tokens}}];}
export function speechProtocol(s:SpeechSettings,taskId=crypto.randomUUID()):SpeechProtocol{
  if(!isStreaming(s.model)){
    // VAD boundaries can arrive separately from the corresponding text.
    const times=new Map<string,{beginMs?:number;endMs?:number}>();
    return {url:speechUrl(s.endpoint,s.model),start:asrSession(s),finish:{type:'session.finish',event_id:crypto.randomUUID()},audio:pcm=>({type:'input_audio_buffer.append',event_id:crypto.randomUUID(),audio:pcmBase64(pcm)}),parse:data=>{
      const itemId=String(data?.item_id??'').slice(0,100);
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
      const text=final?data.transcript:data.text;if(typeof text!=='string')return [];
      const saved=times.get(itemId);
      const beginMs=nonnegative(data.audio_start_ms)?data.audio_start_ms:saved?.beginMs;
      const endMs=nonnegative(data.audio_end_ms)?data.audio_end_ms:saved?.endMs;
      if(final)times.delete(itemId);
      return [{kind:'transcript',itemId,text:text.slice(-2000),preview:final?'':String(data.stash??'').slice(0,2000),final,
        ...(beginMs!==undefined?{beginMs}:{}),...(endMs!==undefined&&endMs>=(beginMs??0)?{endMs,audioEndMs:endMs}:{})}];
    }};
  }
  const header={task_id:taskId,streaming:'duplex'};
  return {url:speechUrl(s.endpoint,s.model),start:{header:{...header,action:'run-task'},payload:{task_group:'audio',task:'asr',function:'recognition',model:s.model,parameters:{format:'pcm',sample_rate:16000,heartbeat:true,max_sentence_silence:vadSilenceMs(s.silenceDurationMs),...(s.language==='auto'?{}:{language_hints:[s.language]})},input:s.context?{context:[{role:'user',content:[{type:'input_text',text:s.context}]}]}:{}}},finish:{header:{...header,action:'finish-task'},payload:{input:{}}},audio:pcm=>pcm,parse:data=>{
    if(data?.header?.task_id!==taskId)return [];
    const type=data.header.event;if(type==='task-started')return [{kind:'ready'}];if(type==='task-failed')return [{kind:'failed'}];
    const events=usage(data.payload?.usage);if(type==='task-finished')return [...events,{kind:'finished'}];if(type!=='result-generated')return [];
    const sentence=data.payload?.output?.sentence;if(!sentence||sentence.heartbeat===true||!nonnegative(sentence.sentence_id)||sentence.sentence_id<1||typeof sentence.text!=='string')return events;
    const final=sentence.sentence_end===true,full=sentence.text.slice(0,2000);
    // Intermediate snapshots can be revised. Only an explicitly fixed word prefix is safe to translate early.
    let fixed='',audioEndMs=final&&nonnegative(sentence.end_time)?sentence.end_time:undefined;if(!final&&Array.isArray(sentence.words)){for(const word of sentence.words.slice(0,500)){if(word?.fixed!==true||typeof word.text!=='string')break;fixed+=word.text+(typeof word.punctuation==='string'?word.punctuation:'');if(nonnegative(word.end_time))audioEndMs=word.end_time;if(fixed.length>2000)break;}}
    if(!full.startsWith(fixed)){fixed='';audioEndMs=undefined;}const text=final?full:fixed,preview=final?'':full.slice(fixed.length);
    events.push({kind:'transcript',itemId:`${taskId}:${sentence.sentence_id}`,text,preview,final,audioEndMs,...(nonnegative(sentence.begin_time)?{beginMs:sentence.begin_time}:{}),...(nonnegative(sentence.end_time)&&sentence.end_time>=sentence.begin_time?{endMs:sentence.end_time}:{})});return events;
  }};
}
