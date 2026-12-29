import {test} from 'node:test';
import assert from 'node:assert/strict';
import {livePreviewWindow,updateLivePreview} from '../src/core/live-preview.ts';

const preview=(fixed:string,draft='',itemId='a')=>updateLivePreview(undefined,{itemId,fixed,draft,source:fixed+draft})!;

test('confirmed words display at once, draft words wait for a separator or confirmation',()=>{
  for(const draft of ['s','sp','speakin','speaking','résu','cafe\u0301',"don'",'don’t','high-','high-spe','GPT-4o']){
    assert.equal(preview('',draft).draft,'');
    assert.equal(preview('I am ','still '+draft).draft,'still');
    assert.equal(preview(draft).fixed,draft);
  }
  assert.equal(preview('We ','can already ').draft,'can already');
  assert.equal(preview('','It’s ready!').draft,'It’s ready!');
  assert.equal(preview('',"‘Hello’").draft,"‘Hello’");
  assert.equal(preview('','une idée, ensui').draft,'une idée,');
  assert.equal(preview('','2026').draft,'2026');
  const legacy=updateLivePreview(undefined,{source:'Words without split fields'});
  assert.deepEqual(legacy,{itemId:'',fixed:'Words without split fields',draft:''});
});

test('CJK drafts appear in full snapshots and corrections replace the whole utterance in one step',()=>{
  for(const draft of ['中','明天继续','これから','잘 들려요','今日はOKです']){
    assert.equal(preview('',draft).draft,draft);
  }
  const first=preview('次回は金曜日','の予定');
  const revised=updateLivePreview(first,{itemId:'a',fixed:'次回は土曜日',draft:'の予定です'});
  assert.deepEqual(revised,{itemId:'a',fixed:'次回は土曜日',draft:'の予定です'});
  assert.equal(first.fixed,'次回は金曜日');
  assert.deepEqual(updateLivePreview(revised,{itemId:'b',fixed:'今晚',draft:'见！'}),preview('今晚','见！','b'));
});

test('empty and regressive packets retain the displayed source, a pending word in a new item does not restore the old item',()=>{
  const stable=preview('今日は','晴れ');
  for(const packet of [{source:''},{itemId:'b',fixed:' ',draft:''},{itemId:'a',fixed:'今',draft:''},{itemId:'a',fixed:'',draft:'incomp'}]){
    assert.equal(updateLivePreview(stable,packet),stable);
  }
  assert.deepEqual(updateLivePreview(stable,{itemId:'a',fixed:'今',draft:'日は曇り'}),preview('今日は','曇り'));
  const fresh=updateLivePreview(stable,{itemId:'b',fixed:'',draft:'almo'});
  assert.deepEqual(fresh,{itemId:'b',fixed:'',draft:''});
  assert.deepEqual(updateLivePreview(fresh,{itemId:'b',fixed:'',draft:'almost do'}),preview('','almost ','b'));
  assert.equal(updateLivePreview(undefined,{source:''}),undefined);
});

test('a full source window slides by one character without collapsing at page boundaries',()=>{
  for(const rows of [1,2,4]){
    const limit=10*Math.min(2,rows);
    for(let length=limit;length<limit*4;length++){
      const fixed='あ'.repeat(length-1)+'終';
      assert.deepEqual(livePreviewWindow(preview(fixed),10,rows),{source:fixed.slice(-limit),draft:0});
    }
  }
});

test('tail windows favor word and phrase boundaries, respect explicit lines and retain draft coloring in Unicode code points',()=>{
  assert.equal(livePreviewWindow(preview('first second third fourth fifth sixth seventh'),8,2).source,'fourth fifth sixth seventh');
  assert.equal(livePreviewWindow(preview('one two three four five'),6,1).source,'four five');
  assert.equal(livePreviewWindow(preview('这是很长的演示，现在到了最后一个词。'),6,2).source,'现在到了最后一个词。');
  assert.equal(livePreviewWindow(preview('第一行\n第二行\n第三行'),22,4).source,'第二行\n第三行');
  assert.deepEqual(livePreviewWindow(preview('第一部内容','🌸最後'),3,2),{source:'部内容🌸最後',draft:3});
  assert.deepEqual(livePreviewWindow(preview('已确认','更多内容🌸最後'),4,1),{source:'容🌸最後',draft:4});
  assert.equal(livePreviewWindow(preview('a'.repeat(80)),6,2).source,'a'.repeat(20));
});

test('packet limits drop partial surrogate pairs at both split boundaries',()=>{
  assert.equal(preview('あ'.repeat(1999)+'🌸').fixed.length,1999);
  assert.equal(preview('','字'.repeat(499)+'🌸').draft.length,499);
});
