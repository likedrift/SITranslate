import {test} from 'node:test';import assert from 'node:assert/strict';
import {CAPTION_FONT_STACKS,CAPTION_PRESETS,computeCaptionPresentation,evaluateCaptionReadability,matchCaptionPreset,resolveCaptionFontFamily} from '../src/core/caption-style.ts';
import {exportBackup,importBackup} from '../src/core/backup.ts';
import {DEFAULT_SPEECH} from '../src/core/speech.ts';
import {DEFAULT_SETTINGS} from '../src/core/types.ts';
import {CAPTION_APPEARANCE_KEYS,CAPTION_FONT_MIN,CAPTION_FONT_MAX,resolveCaption,captionPlan,captionParagraph,type CaptionLayout,DEFAULT_CAPTION,migrateCaption,normalizeCaption,validateCaption,captionBounds,captionChrome,captionGeometryPatch,captionGestureLayout,captionPages,resizeCaptionBox,scaleCaptionFont,type CaptionCorner} from '../src/core/caption-layout.ts';
import {NO_VIDEO_CAPTION_MESSAGE} from '../src/core/types.ts';
import {Utterances,UTTERANCE_TAIL_CHARS,UTTERANCE_TAIL_HOLD_MS,enqueuePiece,type SpeechPiece} from '../src/core/utterances.ts';
import {YouTubeCaptionTracker} from '../src/core/subtitles.ts';
const legacyLayout:CaptionLayout={fontSize:22,width:68,opacity:.78,mode:'video',locked:false,showOriginal:true};
const customLayout:CaptionLayout={
  ...legacyLayout,fontSize:48,opacity:.4,style:'solid',fontFamily:'custom',customFont:'霞鹜文楷, Test_2-Bold, カナ, 한글',
  fontWeight:700,sourceScale:.92,lineHeight:1.65,textColor:'#FFD54F',sourceColor:'#93c5fd',textEdge:'heavy-outline',
  edgeColor:'#020617',bgColor:'#123456',bgShape:'line',textAlign:'left',bilingualOrder:'target-first',normal:{x:.1,y:.4}
};
test('Legacy layouts stay intact and every optional appearance field has a validated default',()=>{
  assert.equal(CAPTION_FONT_MIN,14);assert.equal(CAPTION_FONT_MAX,48);
  assert.equal(scaleCaptionFont(24,200,400),48);assert.equal(scaleCaptionFont(40,400,460),46);
  validateCaption(legacyLayout);validateCaption(customLayout);
  const absent=Object.fromEntries(CAPTION_APPEARANCE_KEYS.map(key=>[key,undefined]));
  validateCaption({...legacyLayout,...absent});
  assert.equal(CAPTION_APPEARANCE_KEYS.length,13);
  assert.deepEqual(resolveCaption({...legacyLayout,...absent}),DEFAULT_CAPTION);
  assert.deepEqual(normalizeCaption(legacyLayout),legacyLayout);
  assert.deepEqual(computeCaptionPresentation(legacyLayout),computeCaptionPresentation(DEFAULT_CAPTION));
  assert.equal(resolveCaption(customLayout).normal?.y,.4);
  for(const patch of [{sourceScale:.6,lineHeight:1.2,fontWeight:400,opacity:.1},{sourceScale:1,lineHeight:1.8,fontWeight:500,opacity:1},{customFont:'a'.repeat(80)}] as const)
    validateCaption({...customLayout,...patch});
});
test('Appearance validation rejects non-finite values, coercion, unknown enums and unsafe font tokens',()=>{
  const invalid:Record<string,unknown[]>={
    fontSize:[13,49],fontFamily:['url','Sans',null],fontWeight:['600',300,800,NaN],textEdge:['stroke',null],
    bgShape:['full',1],textAlign:['right',''],bilingualOrder:['target',false],
    sourceScale:[.59,1.01,NaN,Infinity,'0.8',null],lineHeight:[1.19,1.81,NaN,-Infinity,'1.5',null],
    customFont:[null,42,'a'.repeat(81),'a,,b','a, ','A; color:red','url(x)','<style>','A{B}','a/b','a\\b','a"b',"a'b",'a\nb','foo, @import','A\tB','😀']
  };
  for(const key of ['textColor','sourceColor','bgColor','edgeColor'])invalid[key]=['#fff','#00000000','fff000','#gg0000','#000000;',' #123456',['#123456'],null];
  for(const [key,values] of Object.entries(invalid))for(const value of values)
    assert.throws(()=>validateCaption({...legacyLayout,[key]:value}),key+'='+String(value));
});
test('Fonts resolve to quoted local names only, falling back to the system stack',()=>{
  for(const [fontFamily,stack] of Object.entries(CAPTION_FONT_STACKS)){
    const layout={...legacyLayout,fontFamily} as CaptionLayout;
    validateCaption(layout);assert.equal(resolveCaptionFontFamily(layout),stack.css);assert.doesNotMatch(stack.css,/url\(|https?:/);
  }
  const system=CAPTION_FONT_STACKS.system.css;
  assert.equal(resolveCaptionFontFamily(customLayout),'"霞鹜文楷", "Test_2-Bold", "カナ", "한글", '+system);
  for(const customFont of ['','  ','a;bad','Valid, url(evil)','foo\\bar'])assert.equal(resolveCaptionFontFamily({...customLayout,customFont}),system);
});
test('Only preset-owned fields determine the active chip, including the exact preset line height',()=>{
  assert.deepEqual(CAPTION_PRESETS.map(p=>p.id),['cinema-glass','netflix-outline','youtube-classic','bilingual-focus','high-contrast']);
  assert.equal(matchCaptionPreset(legacyLayout),'cinema-glass');
  for(const {id,patch} of CAPTION_PRESETS){
    const layout={...customLayout,...patch};
    validateCaption(layout);assert.equal(matchCaptionPreset(layout),id);
    assert.equal(matchCaptionPreset({...layout,fontWeight:400}),undefined);
    assert.equal(matchCaptionPreset({...layout,lineHeight:1.8}),undefined);
    assert.equal(layout.fontSize,48);assert.equal(layout.bilingualOrder,'target-first');
  }
});
test('Presentation matrix preserves linear opacity, edges and typography independently of background shape',()=>{
  for(const style of ['glass','solid','minimal'] as const)for(const bgShape of ['fit','bar','line'] as const)
    for(const textEdge of ['outline','heavy-outline','shadow','raised','none'] as const){
      const layout={...customLayout,style,bgShape,textEdge};
      validateCaption(layout);
      const p=computeCaptionPresentation(layout);
      assert.equal(p.style,style);assert.equal(p.bgShape,bgShape);assert.equal(p.textEdge,textEdge);
      assert.equal(p.fontSizePx,48);assert.equal(p.sourceScale,.92);assert.equal(p.sourceWeight,500);assert.equal(p.lineHeight,1.65);
      assert.equal(p.bilingualOrder,'target-first');assert.equal(p.textAlign,'left');
      assert.equal(p.background,style==='minimal'?'transparent':'rgba(18,52,86,0.4)');
      if(style==='glass'){
        assert.match(p.backdropFilter,/blur/);assert.match(p.borderColor,/255,255,255/);assert.notEqual(p.boxShadow,'none');
        assert.match(computeCaptionPresentation({...layout,bgColor:'#ffffff'}).borderColor,/0,0,0/);
      }else{assert.equal(p.backdropFilter,'none');assert.equal(p.boxShadow,'none');}
      if(textEdge==='outline')assert.equal(p.webkitTextStroke,'max(1.6px, 0.09em) #020617');
      else if(textEdge==='heavy-outline')assert.equal(p.webkitTextStroke,'max(2.8px, 0.15em) #020617');
      else assert.match(p.webkitTextStroke,/^0px/);
      assert.equal(p.textShadow==='none',textEdge==='none');
    }
  assert.equal(computeCaptionPresentation({...legacyLayout,fontWeight:400}).sourceWeight,400);
  assert.equal(computeCaptionPresentation({...legacyLayout,fontWeight:600}).sourceWeight,500);
  assert.equal(DEFAULT_CAPTION.sourceColor,'#f1f5f9');
  assert.equal(DEFAULT_CAPTION.sourceScale,.84);
});
test('WCAG contrast uses linearized sRGB, worst-case composition and an outline estimate on transparent video',()=>{
  const white={...legacyLayout,textColor:'#ffffff',bgColor:'#000000',opacity:1};
  assert.equal(evaluateCaptionReadability(white).ratio,21);
  assert.equal(evaluateCaptionReadability(white).level,'AAA');
  const aa=evaluateCaptionReadability({...white,bgColor:'#767676'});
  assert.equal(aa.level,'AA');assert.ok(Math.abs(aa.ratio-4.542)<.002);
  assert.equal(evaluateCaptionReadability({...white,textColor:'#000000'}).ratio,1);
  assert.equal(evaluateCaptionReadability({...white,opacity:.5}).level,'low');
  assert.equal(evaluateCaptionReadability({...white,opacity:.2,textColor:'#777777'}).ratio,1);
  assert.equal(evaluateCaptionReadability({...white,style:'minimal',textEdge:'none'}).level,'low');
  assert.match(evaluateCaptionReadability({...white,style:'minimal',textEdge:'heavy-outline'}).summary,/描边/);
});
test('Redacted and encrypted backups preserve custom and legacy captions and reject invalid appearance',async()=>{
  const bundle={settings:DEFAULT_SETTINGS,speechSettings:DEFAULT_SPEECH,captionLayout:customLayout};
  const passphrase='test-caption-roundtrip';
  for(const mode of ['redacted','encrypted'] as const){
    const output=await exportBackup(bundle,{mode,passphrase});
    const restored=await importBackup(output,passphrase);
    assert.deepEqual(restored.bundle.captionLayout,customLayout);
    for(const patch of [{textColor:'#bad'},{customFont:'Bad; url(x)'}])
      await assert.rejects(exportBackup({...bundle,captionLayout:{...customLayout,...patch}},{mode,passphrase}));
  }
  const old=await exportBackup({...bundle,captionLayout:legacyLayout},{mode:'redacted'});
  assert.deepEqual((await importBackup(old)).bundle.captionLayout,legacyLayout);
  for(const patch of [{edgeColor:'red'},{customFont:'Font, "injection"'}]){
    const edited=JSON.parse(old);
    Object.assign(edited.bundle.captionLayout,patch);
    await assert.rejects(importBackup(JSON.stringify(edited)),/字幕颜色|本地字体/);
  }
});

test('Caption original display migrates once onto showOriginal',()=>{
  const legacy={...DEFAULT_CAPTION,fontSize:30,showOriginal:undefined,bilingual:false};
  const migrated=migrateCaption(legacy);
  assert.equal(migrated?.showOriginal,false);assert.equal(migrated?.fontSize,30);assert.equal('bilingual' in (migrated??{}),false);
  assert.equal(normalizeCaption({...DEFAULT_CAPTION,showOriginal:false,bilingual:true}).showOriginal,false);
  assert.equal(normalizeCaption({...DEFAULT_CAPTION,fontSize:18,showOriginal:undefined}).fontSize,18);
  assert.equal(normalizeCaption({...DEFAULT_CAPTION,fontSize:18,showOriginal:undefined}).showOriginal,true);
  assert.equal(migrateCaption(DEFAULT_CAPTION),undefined);
  assert.equal(normalizeCaption({fontSize:9}).fontSize,DEFAULT_CAPTION.fontSize);
  assert.equal(normalizeCaption(null).showOriginal,true);
  assert.match(NO_VIDEO_CAPTION_MESSAGE,/没有可读取的字幕/);
  assert.match(NO_VIDEO_CAPTION_MESSAGE,/开始实时翻译/);
  assert.doesNotMatch(NO_VIDEO_CAPTION_MESSAGE,/后续版本/);
});
test('Caption settings validate ranges and independent fullscreen positions',()=>{
  validateCaption({...DEFAULT_CAPTION,style:'minimal',normal:{x:0,y:1},fullscreen:{x:1,y:0}});
  validateCaption({...DEFAULT_CAPTION,style:'solid'});
  for(const patch of [{fontSize:NaN},{width:100},{opacity:0},{style:'neon'},{normal:{x:-1,y:0}},{fullscreen:null}])assert.throws(()=>validateCaption({...DEFAULT_CAPTION,...patch} as any));
});
test('Caption positions remain within anchor and scale with fullscreen and viewport resize',()=>{
  const rect={left:36,top:80,right:756,bottom:485,width:720,height:405},s={...DEFAULT_CAPTION,normal:{x:0,y:1},fullscreen:{x:1,y:0}};
  const b=captionBounds(rect,1280,720,s,100);assert.equal(b.left,44);assert.equal(b.top+100,477);assert.ok(b.left+b.width<=748);
  const full=captionBounds(rect,1280,720,s,100,true);assert.equal(full.top,108);assert.ok(full.left>b.left);
  const screen=captionBounds(rect,500,400,{...s,mode:'screen'},100);assert.equal(screen.left,8);assert.ok(screen.left+screen.width<=492);assert.equal(screen.top+100,392);
  const partial=captionBounds({...rect,top:680,bottom:1085},1280,720,s,140);assert.ok(partial.top+140<=712);
});
test('Long caption pagination preserves all Unicode characters and bounds each page',()=>{
  const text='日本語の説明です。'.repeat(20)+'😀これは最後です。',pages=captionPages(text,36);
  assert.equal(pages.join(''),text);assert.ok(pages.length>1);assert.ok(pages.every(p=>Array.from(p).length<=36));
});

test('All resize corners keep the opposite corner pinned and clamp to minimum content and area bounds',()=>{
  const box={left:150,top:150,width:400,height:120},area={left:20,top:40,width:800,height:500};
  for(const corner of ['nw','ne','sw','se'] as CaptionCorner[]){
    const west=corner.includes('w'),north=corner.includes('n');
    const grown=resizeCaptionBox(box,area,corner,west?-70:70,north?-60:60,240,70);
    assert.equal(grown.width,470);assert.equal(grown.height,180);
    assert.equal(west?grown.left+grown.width:grown.left,west?550:150);assert.equal(north?grown.top+grown.height:grown.top,north?270:150);
    const small=resizeCaptionBox(box,area,corner,west?10000:-10000,north?10000:-10000,240,70);assert.equal(small.width,240);assert.equal(small.height,70);
    const large=resizeCaptionBox(box,area,corner,west?-10000:10000,north?-10000:10000,240,70);
    assert.ok(large.left>=area.left&&large.top>=area.top);assert.ok(large.left+large.width<=820&&large.top+large.height<=540);
  }
});

test('Manual dimensions scale within bounds, fullscreen size stays independent, and invalid dimensions are rejected',()=>{
  const s={...DEFAULT_CAPTION,mode:'screen' as const,normalSize:{width:.5,height:.3},fullscreenSize:{width:.8,height:.6}};
  validateCaption(s);const rect={left:0,top:0,right:1000,bottom:600,width:1000,height:600};
  const normal=captionBounds(rect,1000,600,s,100),full=captionBounds(rect,1000,600,s,100,true),small=captionBounds(rect,600,400,s,100);
  assert.equal(normal.width,984*.5);assert.equal(normal.height,560*.3);assert.equal(full.width,984*.8);assert.ok(small.width<normal.width&&small.height<normal.height);
  for(const size of [null,{width:NaN,height:.5},{width:.5,height:0},{width:1.1,height:.5},{width:.5,height:Infinity}])assert.throws(()=>validateCaption({...s,normalSize:size} as any));
});
test('Corner resize scales font with width, dragging only moves, and fullscreen geometry stays independent',()=>{
  const area={left:0,top:0,width:1000,height:600},box={left:100,top:120,width:400,height:80};
  const base={...DEFAULT_CAPTION,fontSize:22,normal:{x:.2,y:.3},normalSize:{width:.4,height:.2},fullscreen:{x:.1,y:.2},fullscreenSize:{width:.5,height:.25}};
  assert.equal(scaleCaptionFont(22,400,600),33);assert.equal(scaleCaptionFont(22,400,80),14);assert.equal(scaleCaptionFont(36,200,900),48);assert.equal(scaleCaptionFont(22,400,400),22);
  const moved=captionGestureLayout(base,{full:false,box,area,dx:80,dy:-40,minHeight:48});
  assert.equal(moved.fontSize,22);assert.deepEqual(moved.normalSize,base.normalSize);assert.deepEqual(moved.fullscreen,base.fullscreen);assert.deepEqual(moved.fullscreenSize,base.fullscreenSize);
  assert.notDeepEqual(moved.normal,base.normal);assert.equal(base.fontSize,22);
  const taller=captionGestureLayout(base,{full:false,corner:'se',box,area,dx:0,dy:80,minHeight:48});
  assert.equal(taller.fontSize,22);assert.ok(taller.normalSize&&taller.normalSize.height>base.normalSize.height);assert.equal(taller.normalSize.width,base.normalSize.width);
  const grown=captionGestureLayout(base,{full:false,corner:'se',box,area,dx:200,dy:40,minHeight:48});
  assert.equal(grown.fontSize,33);assert.ok(grown.normalSize&&grown.normalSize.width>.4);assert.deepEqual(grown.fullscreenSize,base.fullscreenSize);assert.deepEqual(grown.fullscreen,base.fullscreen);
  const full=captionGestureLayout(base,{full:true,corner:'nw',box,area,dx:-80,dy:-20,minHeight:48});
  assert.ok(full.fontSize>22);assert.deepEqual(full.normal,base.normal);assert.deepEqual(full.normalSize,base.normalSize);assert.ok(full.fullscreenSize&&full.fullscreenSize.width<base.fullscreenSize.width);
  const movePatch=captionGeometryPatch('normal',moved.normal,moved.normalSize),resizePatch=captionGeometryPatch('normal',grown.normal,grown.normalSize,grown.fontSize);
  assert.equal('fontSize' in movePatch,false);assert.equal(resizePatch.fontSize,33);assert.equal(resizePatch.fullscreenSize,undefined);
  validateCaption({...DEFAULT_CAPTION,...resizePatch,fontSize:resizePatch.fontSize??22});
  assert.throws(()=>captionGeometryPatch('hover',moved.normal,moved.normalSize));
  assert.deepEqual(captionChrome(false,true,1),{toggle:true,menu:false,pager:false,tools:true});
  assert.deepEqual(captionChrome(true,true,3),{toggle:true,menu:true,pager:true,tools:true});
  assert.deepEqual(captionChrome(true,false,1),{toggle:false,menu:false,pager:false,tools:false});
  assert.deepEqual(captionChrome(false,false,4),{toggle:true,menu:false,pager:true,tools:false});
});
test('Growing utterance translates completed prefixes once and emits only the new sentence',()=>{
  const u=new Utterances();assert.deepEqual(u.update('one','今日は',false,0),[]);
  const a=u.update('one','今日は晴れです。次に',false,100);assert.deepEqual(a.map(p=>p.text),['今日は晴れです。']);
  const b=u.update('one','今日は晴れです。次に番組を紹介します。',true,200);assert.deepEqual(b.map(p=>p.text),['次に番組を紹介します。']);assert.ok(b[0].order>a[0].order);
  assert.deepEqual(u.update('one','今日は晴れです。次に番組を紹介します。',true,300),[]);
  assert.deepEqual(u.update('one','古い途中結果',false,400),[]);
});
test('Long unpunctuated Japanese is bounded and confirmed tails flush after hold window',()=>{
  const u=new Utterances(),text='あいうえおかきくけこ'.repeat(13),a=u.update('one',text,false,0);assert.ok(a.length>=2);assert.ok(a.every(p=>Array.from(p.text).length<=48));
  assert.deepEqual(u.flush(UTTERANCE_TAIL_HOLD_MS-1),[]);const b=u.flush(UTTERANCE_TAIL_HOLD_MS);assert.equal(a.map(p=>p.text).join('')+b.map(p=>p.text).join(''),text);assert.deepEqual(u.flush(UTTERANCE_TAIL_HOLD_MS+2200),[]);
});
test('Unfinished tails flush at natural boundaries without splitting words or dangling clauses',()=>{
  const u=new Utterances(),tail='あいうえおかきくけこさし';
  assert.equal(tail.length,UTTERANCE_TAIL_CHARS);
  assert.deepEqual(u.update('one',tail,false,0),[]);
  assert.equal(u.nextTailFlushAt(),UTTERANCE_TAIL_HOLD_MS);
  assert.deepEqual(u.update('one',tail+'ちつ',false,400),[]);
  assert.equal(u.nextTailFlushAt(),UTTERANCE_TAIL_HOLD_MS);
  assert.deepEqual(u.flush(UTTERANCE_TAIL_HOLD_MS-1),[]);
  assert.deepEqual(u.flush(UTTERANCE_TAIL_HOLD_MS).map(p=>p.text),[tail+'ちつ']);
  assert.equal(u.nextTailFlushAt(),undefined);
  // Natural comma boundary holds the trailing stub for the next caption.
  const comma=new Utterances();
  comma.update('c','今日は新しいゲームについて、これか',false,0);
  const flushed=comma.flush(UTTERANCE_TAIL_HOLD_MS);
  assert.deepEqual(flushed.map(p=>p.text),['今日は新しいゲームについて、']);
  comma.confirm(flushed[0].id,flushed[0].text);
  const rest=comma.update('c','今日は新しいゲームについて、これから紹介します。',true,2000);
  assert.deepEqual(rest.map(p=>p.text),['これから紹介します。']);
  // English long captions never split inside a word and keep natural phrase length.
  const en=new Utterances();
  const sentence='Today we are going to walk through how real time translation handles longer English spoken sentences without cutting every five words.';
  const enPieces=en.update('en',sentence,true,0);
  assert.ok(enPieces.length<=2);
  assert.ok(enPieces.every(p=>!p.text.endsWith('-')&&!/[A-Za-z]$/.test(p.text)||sentence.includes(p.text+' ')||sentence.endsWith(p.text)));
  const held=new Utterances(),prefixed=held.update('two','今日は晴れです。'+tail,false,1000);
  assert.deepEqual(prefixed.map(p=>p.text),['今日は晴れです。']);
  assert.equal(held.nextTailFlushAt(),1000+UTTERANCE_TAIL_HOLD_MS);
  const short=new Utterances();short.update('three','あいうえお',false,0);assert.equal(short.nextTailFlushAt(),undefined);
  const done=new Utterances();done.update('four','今日は晴れです。',false,0);assert.equal(done.nextTailFlushAt(),undefined);
});
test('Pending corrections replace the same piece, retain newest eight long lines, and preserve distinct identical utterances',()=>{
  const long=(id:string,order:number,text='あ'.repeat(40)):SpeechPiece=>({id,order,text,final:true,at:0});let queue:SpeechPiece[]=[];
  queue=enqueuePiece(queue,long('one',0));queue=enqueuePiece(queue,long('one',0,'い'.repeat(40)));assert.equal(queue.length,1);assert.equal(queue[0].text,'い'.repeat(40));assert.equal(queue[0].parts,undefined);
  for(let i=1;i<10;i++)queue=enqueuePiece(queue,long(String(i),i));assert.deepEqual(queue.map(p=>p.order),[2,3,4,5,6,7,8,9]);
  const u=new Utterances();assert.notEqual(u.update('one','同じです。',true,0)[0].id,u.update('two','同じです。',true,1)[0].id);
});
test('Final correction does not replay older committed sentences',()=>{
  const u=new Utterances();u.update('one','最初です。次です。',false,0);
  const pieces=u.update('one','初めです。次です。最後です。',true,1);assert.ok(!pieces.some(p=>p.id==='one:0'));assert.ok(pieces.some(p=>p.text==='最後です。'));
});
test('Japanese quote endings stay with the sentence, context preserves previous clauses, and utterance ordering never overlaps',()=>{
  const u=new Utterances(),pieces=u.update('quote','「そうです。」続きです。',true,0);assert.deepEqual(pieces.map(p=>p.text),['「そうです。」','続きです。']);assert.equal(pieces[1].context,'「そうです。」');
  const many=u.update('many','短。'.repeat(200),true,1),next=u.update('next','次の発言です。',true,2);assert.ok(next[0].order>many.at(-1)!.order);
});
test('Utterance items stay capped at 32 across a long run of distinct item ids',()=>{
  const u=new Utterances();for(let i=0;i<80;i++)u.update(`id-${i}`,'一句。',true,i);assert.equal(u.size,32);assert.equal(u.emittedCount,32);
  assert.equal(u.update('id-0','一句。',true,80).length,1);assert.equal(u.size,32);assert.equal(u.emittedCount,32);
});
test('YouTube waits for tiny additions but dispatches punctuation after 150ms and keeps the two latest completed lines',()=>{
  const yt=new YouTubeCaptionTracker();
  yt.update(['An opening'],0);
  yt.applyTranslations([{source:'An opening',translation:'开场'}],400);
  yt.update(['An opening word'],500);
  assert.deepEqual(yt.readyToTranslate(1599),[]);
  assert.deepEqual(yt.readyToTranslate(1600),[{text:'An opening word',context:''}]);
  yt.update(['An opening word.'],1650);
  assert.deepEqual(yt.readyToTranslate(1799),[]);
  assert.equal(yt.readyToTranslate(1800)[0].text,'An opening word.');
  yt.applyTranslations([{source:'An opening word.',translation:'开场白。'}],1850);
  yt.update(['An opening word.','Next.'],2000);
  yt.applyTranslations([{source:'Next.',translation:'接着。'}],2200);
  yt.update(['Next.','Third.'],2300);
  assert.deepEqual(yt.readyToTranslate(2450),[{text:'Third.',context:'An opening word.\nNext.'}]);
  yt.applyTranslations([{source:'Third.',translation:'第三。'}],2500);
  yt.update([],2600);yt.update(['End.'],2700);
  assert.equal(yt.readyToTranslate(2850)[0].context,'Next.\nThird.');
  yt.reset();yt.update(['Fresh.'],3000);assert.equal(yt.readyToTranslate(3150)[0].context,'');
});

test('YouTube rolling word-by-word captions do not starve debounce and keep overlapping translations visible',()=>{
  const yt=new YouTubeCaptionTracker();
  // Word arrives every 200 ms: previously 350 ms debounce reset forever and starved requests.
  yt.update(['Today we'],0);assert.deepEqual(yt.readyToTranslate(100),[]);
  yt.update(['Today we are'],200);assert.deepEqual(yt.readyToTranslate(300),[]);
  yt.update(['Today we are going'],400);assert.deepEqual(yt.readyToTranslate(500),[]);
  yt.update(['Today we are going to'],600);assert.deepEqual(yt.readyToTranslate(700),[]);
  yt.update(['Today we are going to talk'],800);
  const firstBatch=yt.readyToTranslate(800);
  assert.deepEqual(firstBatch.map(p=>p.text),['Today we are going to talk']);
  assert.equal(yt.dispatch('rolling',800).length,1);
  // While the request is in flight, the caption keeps growing.
  yt.update(['Today we are going to talk about code'],1100);
  yt.finish('rolling',['今天我们要聊一聊'],1200);
  // The returned translation must still display via overlap instead of being dropped!
  assert.equal(yt.display().translation,'今天我们要聊一聊');
  // And the newly appended text is still scheduled for translation.
  const followUp=yt.readyToTranslate(1500);
  assert.deepEqual(followUp.map(p=>p.text),['Today we are going to talk about code']);
  // Rolling to a second line reuses cached line 1 and only translates line 2.
  yt.applyTranslations([{source:'Today we are going to talk about code',translation:'今天我们要聊代码'}],1700);
  yt.update(['Today we are going to talk about code','and how it works.'],1800);
  assert.equal(yt.display().translation,'今天我们要聊代码');
  const secondLine=yt.readyToTranslate(1960);
  assert.deepEqual(secondLine.map(p=>p.text),['and how it works.']);
  assert.equal(secondLine[0].context,'Today we are going to talk about code');
  yt.applyTranslations([{source:'and how it works.',translation:'以及它如何工作。'}],2100);
  assert.equal(yt.display().translation,'今天我们要聊代码\n以及它如何工作。');
  // Hiding captions clears display cleanly.
  yt.update([],2200);
  assert.deepEqual(yt.display(),{source:'',translation:''});
});

test('legacy automatic text is preserved, missing alignment resolves to center and paragraph decisions use whole finals',()=>{
  assert.equal(DEFAULT_CAPTION.textAlign,'center');
  assert.equal(resolveCaption(legacyLayout).textAlign,'center');
  assert.equal(resolveCaption(normalizeCaption({...legacyLayout,textAlign:'auto'})).textAlign,'auto');
  assert.ok(CAPTION_PRESETS.every(p=>!Object.hasOwn(p.patch,'textAlign')));
  assert.equal(captionParagraph('字'.repeat(24)),false);
  assert.equal(captionParagraph('字'.repeat(25)),true);
  assert.equal(captionParagraph('短\n句'),true);
  const plan=captionPlan({...DEFAULT_CAPTION,fontSize:48},570,250);
  const short={source:'原文',text:'短句'};
  assert.equal(plan.capacity(short,[short,short]),1);
  assert.equal(captionPlan({...DEFAULT_CAPTION,fontSize:48,showOriginal:false},570,250).capacity(short,[short,short]),2);
  assert.equal(captionPlan({...DEFAULT_CAPTION,fontSize:48},570,200).capacity(short,[short,short]),0);
  assert.equal(plan.capacity(short,[{...short,text:'長'.repeat(100)}]),0);
  assert.ok(plan.target('a'.repeat(14)).length<plan.target('字'.repeat(14)).length);
  assert.deepEqual(plan.target('甲\n乙\n丙'),['甲','乙','丙']);
});
