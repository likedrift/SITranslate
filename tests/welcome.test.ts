import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_SETTINGS,type Settings} from '../src/core/types.ts';
import {DEFAULT_SPEECH} from '../src/core/speech.ts';

test('onboarding accepts keyless IPv6 loopback but requires a key on other hosts',async()=>{
  class Field extends EventTarget {
    value='';
    append(){}
    replaceChildren(){}
  }
  const fields=new Map<string,Field>();
  function field(id:string){
    if(!fields.has(id))fields.set(id,new Field());
    return fields.get(id)!;
  }
  const saved:Settings[]=[],permissions:string[]=[];
  Object.assign(globalThis,{
    document:{getElementById:field,querySelectorAll:()=>[],createElement:()=>({})},
    chrome:{
      permissions:{request:async({origins}:{origins:string[]})=>{permissions.push(...origins);return true;}},
      runtime:{sendMessage:async(m:any)=>{
        if(m.type==='settings:save')saved.push(m.settings);
        return {ok:true,data:m.type==='settings:get'?DEFAULT_SETTINGS:DEFAULT_SPEECH};
      }},
      storage:{local:{set:async()=>{}}}
    }
  });
  await import('../src/ui/welcome.ts');
  const save=async(url:string)=>{
    field('w-base-url').value=url;
    field('w-base-url').dispatchEvent(new Event('input'));
    field('w-api-key').value='';
    field('w-save-only').dispatchEvent(new Event('click'));
    await new Promise<void>(resolve=>setImmediate(resolve));
  };
  await save('http://[::1]:11434/v1');
  assert.equal(saved[0].profiles[0].apiKey,'','An empty local key must not invent a bearer credential');
  await save('https://localhost.example.test');
  assert.equal(saved.length,1);
  assert.deepEqual(permissions,['http://[::1]/*']);
});
