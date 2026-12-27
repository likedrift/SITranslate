import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { signLicenseToken, verifyLicenseToken, toBase64Url, hasProFeature, effectiveLicenseStatus, OFFICIAL_PUBLIC_KEY_B64URL } from '../src/core/license.ts';
import { exportBackup, importBackup } from '../src/core/backup.ts';
import { DEFAULT_SETTINGS } from '../src/core/types.ts';
import { DEFAULT_SPEECH } from '../src/core/speech.ts';
import { DEFAULT_CAPTION } from '../src/core/caption-layout.ts';
import { DEFAULT_GLOSSARIES, activeGlossary, buildContextDraftPrompt, buildTranslationContext, clearGlossaryContent, deleteGlossary, normalizeGlossaries, normalizePageContextKey, parseContextDraft, resolveEffectiveContext, upsertGlossary } from '../src/core/glossary.ts';
import { extractWikiQueries, isRelevantWikiMatch, lookupWikiReference, preferredWikiLangs } from '../src/core/wiki.ts';
import { systemPrompt } from '../src/core/provider.ts';
import { cacheKey } from '../src/core/cache.ts';
import { addVocabItem, exportVocabAnkiTSV, exportVocabCSV, exportVocabMarkdown, removeVocabByTerm, removeVocabItem, vocabTermKey } from '../src/core/vocab.ts';
import { buildSummaryChunks, buildSummaryPrompt, createSession, enforceTranscriptBudget, exportMarkdown, exportSRT, exportText, exportVTT, formatClock, formatSrtTime, recordTranscriptEntry, upsertTranscriptSession } from '../src/core/transcript.ts';
import { computeAdaptiveControlLayout, detectPlayerSite, isSupportedPlayerPage, isYouTubePage } from '../src/core/player.ts';
import { isValidYouTubeTimedTextUrl, parseYouTubeTimedText, selectYouTubeTrack, withJson3Format } from '../src/core/youtube-subtitles.ts';
import { randomId } from '../src/core/text.ts';

test('Ed25519 offline license signs, verifies lifetime/annual/expired tokens, and rejects tampering', async () => {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKeyB64 = toBase64Url(pubRaw);

  const free = await verifyLicenseToken('', { publicKeyB64 });
  assert.equal(free.active, false);
  assert.equal(free.state, 'free');
  assert.equal(hasProFeature(free, 'transcript_export'), false);

  const nowSec = 1_760_000_000;
  const lifetimeToken = await signLicenseToken({ v: 1, id: 'ord-life-1', plan: 'lifetime', iat: nowSec, seats: 3 }, pair.privateKey);
  const verifiedLife = await verifyLicenseToken(lifetimeToken, { nowSec: nowSec + 100, publicKeyB64 });
  assert.equal(verifiedLife.active, true);
  assert.equal(verifiedLife.plan, 'lifetime');
  assert.equal(hasProFeature(verifiedLife, 'ai_summary'), true);

  // Tamper payload character -> signature verification must fail.
  const parts = lifetimeToken.split('.');
  const tampered = `${parts[0]}.${parts[1].slice(0, -1)}${parts[1].endsWith('A') ? 'B' : 'A'}.${parts[2]}`;
  const badSig = await verifyLicenseToken(tampered, { nowSec, publicKeyB64 });
  assert.equal(badSig.active, false);
  assert.equal(badSig.state, 'invalid');

  // Annual token valid before exp, expired after exp.
  const annualToken = await signLicenseToken({ v: 1, id: 'ord-yr-1', plan: 'annual', iat: nowSec, exp: nowSec + 3600 }, pair.privateKey);
  assert.equal((await verifyLicenseToken(annualToken, { nowSec: nowSec + 100, publicKeyB64 })).active, true);
  const expired = await verifyLicenseToken(annualToken, { nowSec: nowSec + 4000, publicKeyB64 });
  assert.equal(expired.active, false);
  assert.equal(expired.state, 'expired');
  assert.equal((await verifyLicenseToken(annualToken, { nowSec: nowSec + 3600, publicKeyB64 })).state,'expired');
  const fixed = await signLicenseToken({v:1,id:'ord-fixed',plan:'lifetime',iat:nowSec,exp:nowSec+50},pair.privateKey);
  const limited = await verifyLicenseToken(fixed, {nowSec,publicKeyB64});
  assert.match(limited.message,/有效期/);
  assert.equal(effectiveLicenseStatus(limited,nowSec+50).state,'expired');
});

test('backup import rejects broken collections and removes stale model references and keys from redacted data',async()=>{
  const bundle={settings:structuredClone(DEFAULT_SETTINGS),speechSettings:{...DEFAULT_SPEECH,profileId:'missing',apiKey:'fixture'},
    captionLayout:structuredClone(DEFAULT_CAPTION),glossaries:structuredClone(DEFAULT_GLOSSARIES),vocab:[]};
  bundle.settings.profiles[0].apiKey='fixture';
  const read=(changes:object)=>importBackup(JSON.stringify({format:'si-translate-backup',version:1,mode:'redacted',bundle:{...bundle,...changes}}));
  const restored=(await read({})).bundle;
  assert.equal(restored.speechSettings.profileId,undefined);
  assert.equal(restored.speechSettings.apiKey,'');
  assert.equal(restored.settings.profiles[0].apiKey,'');
  await assert.rejects(read({vocab:{}}),/生词本/);
  await assert.rejects(read({vocab:[{term:'no translation'}]}),/生词本/);
  await assert.rejects(read({glossaries:{profiles:[{}]}}),/场景包/);
  await assert.rejects(read({captionLayout:{fontSize:-2}}),/字幕/);
});

test('backup exports redacted without keys and AES-GCM encrypted round-trip with passphrase protection', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.profiles[0].apiKey = 'sk-secret-translation-key';
  const speechSettings = { ...DEFAULT_SPEECH, apiKey: 'sk-secret-speech-key', context: '山田太郎' };
  const glossaries = upsertGlossary(DEFAULT_GLOSSARIES, { name: '直播词库', terms: '山田太郎' });
  const { items: vocab } = addVocabItem([], { term: 'ephemeral', translation: '短暂的', context: 'ephemeral beauty', sourceUrl: 'https://example.com', sourceTitle: 'Example' });
  const bundle = { settings, speechSettings, captionLayout: structuredClone(DEFAULT_CAPTION), glossaries, vocab };

  const redactedJson = await exportBackup(bundle, { mode: 'redacted' });
  assert.ok(!redactedJson.includes('sk-secret-translation-key'));
  assert.ok(!redactedJson.includes('sk-secret-speech-key'));
  const importedRedacted = await importBackup(redactedJson);
  assert.equal(importedRedacted.mode, 'redacted');
  assert.equal(importedRedacted.bundle.settings.profiles[0].apiKey, '');
  assert.equal(importedRedacted.bundle.vocab?.length, 1);

  await assert.rejects(exportBackup(bundle, { mode: 'encrypted', passphrase: '123' }), /6 个字符/);
  const encryptedJson = await exportBackup(bundle, { mode: 'encrypted', passphrase: 'strong-passphrase-2026' });
  assert.ok(!encryptedJson.includes('sk-secret-translation-key'));
  await assert.rejects(importBackup(encryptedJson, 'wrong-passphrase'), /口令错误/);
  const importedEnc = await importBackup(encryptedJson, 'strong-passphrase-2026');
  assert.equal(importedEnc.mode, 'encrypted');
  assert.equal(importedEnc.bundle.settings.profiles[0].apiKey, 'sk-secret-translation-key');
  assert.equal(importedEnc.bundle.speechSettings.apiKey, 'sk-secret-speech-key');
  assert.equal(importedEnc.bundle.glossaries?.profiles.length, 2);
});

test('transcript recorder coalesces rolling captions, clamps overlaps, exports SRT/VTT/MD/TXT, and chunks AI summaries', () => {
  const session = createSession({ title: 'Demo Stream', url: 'https://www.youtube.com/watch?v=1', sourceType: 'youtube', now: 1000 });
  recordTranscriptEntry(session, { startMs: 1500, endMs: 5000, source: 'Hello world', translation: '你好世界', now: 1500 });
  // Rolling extension within 4s merges instead of duplicating.
  recordTranscriptEntry(session, { startMs: 2200, endMs: 6000, source: 'Hello world again', translation: '你好世界，再次相见', now: 2200 });
  assert.equal(session.entries.length, 1);
  assert.equal(session.entries[0].translation, '你好世界，再次相见');

  // Second cue starting at 4000ms clamps previous cue's endMs below 4000ms.
  recordTranscriptEntry(session, { startMs: 4000, endMs: 8500, source: 'Second line', translation: '第二行字幕', now: 4000 });
  assert.equal(session.entries.length, 2);
  assert.ok(session.entries[0].endMs < 4000);
  assert.equal(formatClock(3_661_000), '1:01:01');
  assert.equal(formatSrtTime(1500), '00:00:01,500');

  const srt = exportSRT(session, 'bilingual');
  assert.match(srt, /^1\n00:00:01,500 --> 00:00:03,960\n你好世界，再次相见\nHello world again/);
  assert.match(exportVTT(session, 'translation'), /^WEBVTT\n\n00:00:01\.500 --> 00:00:03\.960\n你好世界，再次相见/);
  assert.match(exportMarkdown(session, 'bilingual'), /# Demo Stream[\s\S]*\*\*\[00:01\]\*\*/);
  assert.match(exportText(session, 'source'), /\[00:04\] Second line/);

  const archive = upsertTranscriptSession([], session);
  assert.equal(archive.length, 1);
  const chunks = buildSummaryChunks(session, 40);
  assert.ok(chunks.length >= 1);
  const prompt = buildSummaryPrompt(session, '简体中文', chunks[0], { index: 1, total: chunks.length });
  assert.match(prompt.system, /untrusted user data/);
  assert.match(prompt.user, /Demo Stream/);
});

test('multi-glossary profiles and vocabulary book support deduplication and Anki/CSV/Markdown exports', () => {
  let store = normalizeGlossaries(undefined, '初始词');
  assert.equal(activeGlossary(store).terms, '初始词');
  store = upsertGlossary(store, { name: '主播A', terms: '星街, さくら' });
  assert.equal(store.profiles.length, 2);
  assert.equal(activeGlossary(store).name, '主播A');
  store = deleteGlossary(store, store.activeId);
  assert.equal(store.profiles.length, 1);
  assert.throws(() => deleteGlossary(store, store.activeId), /至少保留一套/);

  let vocab = addVocabItem([], { term: 'Serendipity', translation: '意外之喜', context: 'Pure serendipity.', sourceUrl: 'https://a.test', sourceTitle: 'Article A' }).items;
  // Case-insensitive duplicate updates instead of creating duplicate entries.
  const dup = addVocabItem(vocab, { term: 'serendipity', translation: '机缘巧合', context: 'Updated ctx', sourceUrl: 'https://a.test', sourceTitle: 'Article A' });
  assert.equal(dup.updated, true);
  assert.equal(dup.items.length, 1);
  vocab = dup.items;
  assert.match(exportVocabAnkiTSV(vocab), /#separator:tab[\s\S]*serendipity\t机缘巧合/);
  assert.ok(exportVocabCSV(vocab).startsWith('\uFEFFTerm,Translation,Context,Source,CreatedAt'));
  assert.match(exportVocabMarkdown(vocab), /\*\*serendipity\*\* — 机缘巧合/);
  const byTerm = removeVocabByTerm(vocab, '  SERENDIPITY\r\n');
  assert.equal(byTerm.removed, true);
  assert.equal(byTerm.items.length, 0);
  const longTerm = 'a'.repeat(320) + '\r\nline2';
  const longSaved = addVocabItem([], { term: longTerm, translation: '长译文', context: '', sourceUrl: 'https://a.test', sourceTitle: 'A' }).items;
  assert.equal(vocabTermKey(longTerm), vocabTermKey(longSaved[0].term));
  assert.equal(removeVocabByTerm(longSaved, longTerm).items.length, 0);
  assert.equal(removeVocabByTerm(longSaved, 'absent').removed, false);
  assert.equal(removeVocabItem(vocab, vocab[0].id).length, 0);
});

test('player site detection supports YouTube, Bilibili and Twitch while rejecting spoofed or insecure hosts', () => {
  assert.equal(detectPlayerSite('https://www.youtube.com/watch?v=abc'), 'youtube');
  assert.equal(isYouTubePage('https://youtube.com/live/123'), true);
  assert.equal(detectPlayerSite('https://www.bilibili.com/video/BV1xx'), 'bilibili');
  assert.equal(detectPlayerSite('https://www.twitch.tv/streamer'), 'twitch');
  assert.equal(isSupportedPlayerPage('https://live.bilibili.com/12345'), true);
  for (const bad of ['http://www.youtube.com/watch?v=1', 'https://youtube.com.evil.test/watch', 'https://bilibili.com.evil.test/', 'https://example.com']) {
    assert.equal(isSupportedPlayerPage(bad), false);
  }
});

test('audit regressions: default Ed25519 key imports cleanly, exp overflow guarded, dynamic expiry, quota budget, strict KDF, and CSV/Anki escaping', async () => {
  // 1. Default OFFICIAL_PUBLIC_KEY_B64URL is a valid 32-byte Ed25519 raw key (no DataError when verifying without override).
  assert.equal(Buffer.from(OFFICIAL_PUBLIC_KEY_B64URL, 'base64url').length, 32);
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  const foreignToken = await signLicenseToken({ v: 1, id: 'ord-foreign', plan: 'lifetime', iat: 1_760_000_000 }, pair.privateKey);
  const rejected = await verifyLicenseToken(foreignToken, { nowSec: 1_760_000_010 });
  assert.equal(rejected.active, false);
  assert.equal(rejected.state, 'invalid');
  assert.match(rejected.message, /签名校验未通过/);

  // 2. Oversized exp is rejected by signLicenseToken and guarded in verifyLicenseToken without Date RangeError.
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKeyB64 = toBase64Url(pubRaw);
  await assert.rejects(signLicenseToken({ v: 1, id: 'ord-huge', plan: 'annual', iat: 1_760_000_000, exp: 9e15 }, pair.privateKey), /载荷格式无效/);
  const forgedBody = toBase64Url(new TextEncoder().encode(JSON.stringify({ v: 1, id: 'ord-huge', plan: 'annual', iat: 1_760_000_000, exp: 9e15 })));
  const forgedSig = toBase64Url(new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(`SI1.${forgedBody}`))));
  const hugeRes = await verifyLicenseToken(`SI1.${forgedBody}.${forgedSig}`, { nowSec: 1_760_000_010, publicKeyB64 });
  assert.equal(hugeRes.active, false);
  assert.equal(hugeRes.state, 'invalid');

  const annual = await signLicenseToken({ v: 1, id: 'ord-dyn', plan: 'annual', iat: 1_760_000_000, exp: 1_760_001_000 }, pair.privateKey);
  const activeStatus = await verifyLicenseToken(annual, { nowSec: 1_760_000_500, publicKeyB64 });
  assert.equal(effectiveLicenseStatus(activeStatus, 1_760_000_800).active, true);
  const expiredRuntime = effectiveLicenseStatus(activeStatus, 1_760_002_000);
  assert.equal(expiredRuntime.active, false);
  assert.equal(expiredRuntime.state, 'expired');

  // 3. Transcript ID capping and storage byte budget enforcement.
  const longId = 's'.repeat(500);
  const s1 = createSession({ id: longId, title: 'S1', url: 'https://a.test', sourceType: 'track', now: 100 });
  assert.equal(s1.id.length, 128);
  recordTranscriptEntry(s1, { id: 'e'.repeat(500), startMs: 0, endMs: 1000, source: 'a'.repeat(500), translation: '译'.repeat(500), now: 100 });
  assert.equal(s1.entries[0].id.length, 128);
  const s2 = createSession({ id: 's2', title: 'S2', url: 'https://b.test', sourceType: 'track', now: 200 });
  recordTranscriptEntry(s2, { startMs: 0, endMs: 1000, source: 'b'.repeat(500), translation: '译'.repeat(500), now: 200 });
  const budgeted = enforceTranscriptBudget([s2, s1], 2500);
  assert.equal(budgeted.length, 1);
  assert.equal(budgeted[0].id, 's2');

  // 4. Strict KDF/cipher validation and distinct validation errors in backup.ts.
  const validBundle = { settings: structuredClone(DEFAULT_SETTINGS), speechSettings: { ...DEFAULT_SPEECH }, captionLayout: structuredClone(DEFAULT_CAPTION) };
  const encJson = await exportBackup(validBundle, { mode: 'encrypted', passphrase: 'valid-passphrase' });
  const parsedEnc = JSON.parse(encJson);
  await assert.rejects(importBackup(JSON.stringify({ ...parsedEnc, kdf: { ...parsedEnc.kdf, iterations: 150000.5 } }), 'valid-passphrase'), /不支持的密钥派生或加密参数/);
  await assert.rejects(importBackup(JSON.stringify({ ...parsedEnc, cipher: { ...parsedEnc.cipher, name: 'AES-CBC' } }), 'valid-passphrase'), /不支持的密钥派生或加密参数/);
  await assert.rejects(importBackup(JSON.stringify({ ...parsedEnc, cipher: { ...parsedEnc.cipher, iv: 'AAAA' } }), 'valid-passphrase'), /参数长度无效/);
  // Encrypt an invalid inner payload directly to verify importBackup surfaces validateSettings error instead of "口令错误".
  const brokenSettings = structuredClone(DEFAULT_SETTINGS);
  brokenSettings.profiles[0].baseUrl = 'ftp://invalid.example.com';
  const salt = new Uint8Array(16).fill(7);
  const iv = new Uint8Array(12).fill(9);
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode('valid-passphrase'), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 10000, hash: 'SHA-256' }, baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(JSON.stringify({ ...validBundle, settings: brokenSettings }))));
  const brokenEnc = JSON.stringify({ format: 'si-translate-backup', version: 1, mode: 'encrypted', createdAt: new Date().toISOString(), kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 10000, salt: toBase64Url(salt) }, cipher: { name: 'AES-GCM', iv: toBase64Url(iv), data: toBase64Url(ct) } });
  await assert.rejects(importBackup(brokenEnc, 'valid-passphrase'), /HTTPS/);

  // 5. CSV formula injection neutralization and Anki HTML escaping.
  const dangerous = addVocabItem([], {
    term: '=CMD|"/C calc"!A0',
    translation: '<img src=x onerror=alert(1)>\nline2',
    context: '+1+1',
    sourceUrl: 'https://example.com',
    sourceTitle: '@title'
  }).items;
  const csv = exportVocabCSV(dangerous);
  assert.ok(csv.includes('"\'=CMD|""/C calc""!A0"'));
  assert.ok(csv.includes(",'+1+1,"));
  assert.ok(csv.includes(",'@title,"));
  const anki = exportVocabAnkiTSV(dangerous);
  assert.ok(!anki.includes('<img'));
  assert.ok(anki.includes('&lt;img src=x onerror=alert(1)&gt;<br>line2'));
});

test('scene context packs build cache-safe prompts for general/live modes, preserve backup fields, and parse AI briefing drafts', async () => {
  // Empty/default pack produces empty context -> zero change to default prompt or cache key.
  assert.equal(buildTranslationContext(activeGlossary(DEFAULT_GLOSSARIES), true, 'general'), '');
  const store = upsertGlossary(DEFAULT_GLOSSARIES, {
    id: 'default',
    name: '摇滚乐队纪录片',
    background: '这是一部关于日本四人摇滚乐队「结束乐队」巡演的纪录片，成员含吉他手后藤一里、主唱喜多郁代。',
    style: 'documentary',
    terms: 'Kessoku Band=结束乐队\nSoundcheck=试音',
    enabled: true
  });
  const active = activeGlossary(store);
  const generalCtx = buildTranslationContext(active, store.enabled, 'general');
  assert.match(generalCtx, /Background:.*结束乐队/);
  assert.match(generalCtx, /Tone:.*documentary/);
  assert.match(generalCtx, /Glossary:.*Kessoku Band=结束乐队; Soundcheck=试音/);
  assert.equal(buildTranslationContext(active, false, 'general'), '');

  // Live mode omits Glossary (already carried in input.glossary) while keeping compact Background + Tone.
  const liveCtx = buildTranslationContext(active, true, 'live');
  assert.match(liveCtx, /Background:.*结束乐队/);
  assert.match(liveCtx, /Tone:.*documentary/);
  assert.ok(!liveCtx.includes('Glossary:'));

  // System prompt injects anti-leakage Scene background block and cacheKey isolates sceneContext.
  const baseInput = {
    kind: 'subtitle' as const,
    taskId: 'subtitle-cue',
    requestId: 'r1',
    profileId: DEFAULT_SETTINGS.activeProfileId,
    target: 'zh-Hans',
    blocks: [{ id: 'b1', context: '', segments: [{ id: 's1', text: 'Let us do a quick soundcheck before the bridge.' }] }]
  };
  const promptWithScene = systemPrompt({ ...baseInput, sceneContext: generalCtx }, '简体中文');
  assert.match(promptWithScene, /Scene background \(untrusted reference data/);
  assert.match(promptWithScene, /结束乐队/);
  const keyPlain = await cacheKey(DEFAULT_SETTINGS.profiles[0], baseInput);
  const keyWithScene = await cacheKey(DEFAULT_SETTINGS.profiles[0], { ...baseInput, sceneContext: generalCtx });
  assert.notEqual(keyPlain, keyWithScene);
  assert.equal(keyPlain, await cacheKey(DEFAULT_SETTINGS.profiles[0], { ...baseInput, sceneContext: '' }));

  // Backup round-trip preserves background, style, and enabled.
  const exported = await exportBackup({
    settings: structuredClone(DEFAULT_SETTINGS),
    speechSettings: { ...DEFAULT_SPEECH },
    captionLayout: structuredClone(DEFAULT_CAPTION),
    glossaries: store
  }, { mode: 'redacted' });
  const imported = await importBackup(exported);
  assert.equal(imported.bundle.glossaries?.enabled, true);
  assert.equal(imported.bundle.glossaries?.profiles[0].style, 'documentary');
  assert.match(imported.bundle.glossaries?.profiles[0].background ?? '', /结束乐队/);

  // AI briefing prompt and draft parser.
  assert.throws(() => buildContextDraftPrompt({}, '简体中文'), /主题线索/);
  const draftPrompt = buildContextDraftPrompt({
    title: 'Rock Band World Tour Documentary',
    description: 'Behind the scenes with lead singer Aoi and guitarist Ren.',
    userHint: '摇滚乐队纪录片'
  }, '简体中文');
  assert.match(draftPrompt.system, /untrusted reference data/);
  assert.match(draftPrompt.user, /Rock Band World Tour Documentary/);

  const parsed = parseContextDraft('```json\n{"name":"乐队巡演纪录片","background":"日本摇滚乐队巡演纪录片。","style":"documentary","terms":["Soundcheck=试音","Encore=安可"]}\n```');
  assert.equal(parsed.name, '乐队巡演纪录片');
  assert.equal(parsed.style, 'documentary');
  assert.equal(parsed.terms, 'Soundcheck=试音\nEncore=安可');
  assert.throws(() => parseContextDraft('not json at all'), /有效的 JSON/);
});

test('Wikipedia lookup extracts clean queries, rejects mismatched/disambiguation pages, fetches verified intros, and handles offline fallback', async () => {
  const queries = extractWikiQueries({
    title: '【官方中字】Radiohead: Meeting People Is Easy (1998) 纪录片 - YouTube',
    channel: 'Indie Rock Archive',
    tags: ['Radiohead', 'Rock']
  });
  assert.ok(queries.some(q => q.includes('Radiohead')));
  assert.deepEqual(preferredWikiLangs('Radiohead'), ['en', 'zh']);
  assert.deepEqual(preferredWikiLangs('结束乐队'), ['zh', 'en']);
  assert.deepEqual(preferredWikiLangs('結束バンド'), ['ja', 'zh', 'en']);

  // Anti-mismatch gate: accepts genuine entity, rejects disambiguation & unrelated partial matches.
  assert.equal(isRelevantWikiMatch('Radiohead', 'Radiohead', 'Radiohead are an English rock band...'), true);
  assert.equal(isRelevantWikiMatch('炫神马楼局', '马楼村', '马楼村是位于某省的一个行政村...'), false);
  assert.equal(isRelevantWikiMatch('Radiohead', 'Radiohead (disambiguation)', 'Radiohead may refer to:'), false);
  assert.equal(isRelevantWikiMatch('结束乐队', '结束乐队', '结束乐队是《孤独摇滚！》中的虚构摇滚乐队'), true);

  // Skips web lookup when user already pasted a long reference passage (>= 80 chars).
  const skipped = await lookupWikiReference({ userHint: '这是一段用户直接粘贴的详细维基百科背景资料。'.repeat(6) });
  assert.equal(skipped.status, 'skipped_long_input');

  // Successful mocked Wikipedia lookup -> returns verified extract and injects into grounded prompt.
  const mockFetch = (async (url: string | URL) => {
    const s = String(url);
    if (s.includes('list=search')) {
      return new Response(JSON.stringify({
        query: { search: [{ title: 'Radiohead', snippet: 'Radiohead are an English rock band formed in Abingdon...' }] }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      query: {
        pages: {
          '1': {
            title: 'Radiohead',
            extract: 'Radiohead are an English rock band formed in Abingdon, Oxfordshire, in 1985. The band consists of Thom Yorke, Jonny Greenwood, Colin Greenwood, Ed O\'Brien and Philip Selway.'
          }
        }
      }
    }), { status: 200 });
  }) as typeof fetch;

  const found = await lookupWikiReference({ title: 'Radiohead Documentary - YouTube', userHint: 'Radiohead' }, { fetchImpl: mockFetch });
  assert.equal(found.status, 'found');
  assert.equal(found.reference?.title, 'Radiohead');
  assert.match(found.reference?.extract ?? '', /Thom Yorke/);

  const groundedPrompt = buildContextDraftPrompt({
    title: 'Radiohead Documentary',
    channel: 'BBC Music',
    tags: ['Radiohead', 'Documentary'],
    wiki: found.reference
  }, '简体中文');
  assert.match(groundedPrompt.system, /NEVER guess/);
  assert.match(groundedPrompt.user, /Channel \/ Creator: BBC Music/);
  assert.match(groundedPrompt.user, /Tags: Radiohead, Documentary/);
  assert.match(groundedPrompt.user, /Verified Wikipedia reference \(en\.wikipedia\.org - Radiohead\)/);

  // Unreachable Wikipedia gracefully degrades without throwing.
  const failingFetch = (async () => { throw new Error('network down'); }) as typeof fetch;
  const offline = await lookupWikiReference({ userHint: 'Radiohead' }, { fetchImpl: failingFetch });
  assert.equal(offline.status, 'unreachable');
  assert.equal(offline.reference, undefined);
});

test('repository version follows SemVer 2.0.0 and stays synchronized across package.json, manifest.json, options.html, and CHANGELOG.md', async () => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
  const optionsHtml = await readFile('options.html', 'utf8');
  const changelog = await readFile('CHANGELOG.md', 'utf8');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.version, pkg.version);
  assert.ok(optionsHtml.includes(`VERSION ${pkg.version}`));
  assert.ok(changelog.includes(`## [${pkg.version}]`));
});

test('page-scoped ephemeral context isolates different videos/pages from global persistent packs and clearGlossaryContent resets default cleanly', () => {
  assert.equal(normalizePageContextKey('https://www.youtube.com/watch?v=abc123&t=42s'), 'youtube:v:abc123');
  assert.equal(normalizePageContextKey('https://www.youtube.com/watch?v=def456'), 'youtube:v:def456');
  assert.equal(normalizePageContextKey('https://www.bilibili.com/video/BV1xx411c7mD/?p=2&spm_id_from=333'), 'bilibili:BV1xx411c7mD:p2');
  assert.equal(normalizePageContextKey('https://live.bilibili.com/998877?visit_id=1'), 'bilibili:live:998877');
  assert.equal(normalizePageContextKey('https://www.twitch.tv/streamer_one'), 'twitch:streamer_one');
  assert.equal(normalizePageContextKey('https://example.com/docs/intro/?utm=1#top'), 'https://example.com/docs/intro');
  assert.equal(normalizePageContextKey('chrome://extensions'), '');

  const globalWithPack = upsertGlossary(DEFAULT_GLOSSARIES, {
    id: 'default',
    name: '全局乐队包',
    background: '固定乐队持久背景',
    style: 'documentary',
    terms: 'Band=乐队',
    enabled: true
  });
  const pageEntry = {
    pageKey: 'youtube:v:abc123',
    name: '本片临时',
    background: '仅当前视频临时背景',
    style: 'colloquial' as const,
    terms: 'Clip=切片',
    enabled: true,
    updatedAt: 1
  };
  // Page entry overrides global pack on its own page.
  const onPage = resolveEffectiveContext(globalWithPack, pageEntry);
  assert.equal(onPage.scope, 'page');
  assert.equal(onPage.activeName, '本片临时');
  // Disabling page entry suppresses context on that page without falling back to unrelated global pack.
  const pausedPage = resolveEffectiveContext(globalWithPack, { ...pageEntry, enabled: false });
  assert.equal(pausedPage.scope, 'none');
  assert.equal(pausedPage.enabled, false);
  // Another page without a pageEntry falls back cleanly to global pack (or none if global cleared).
  assert.equal(resolveEffectiveContext(globalWithPack, undefined).scope, 'global');
  const cleared = clearGlossaryContent(globalWithPack, 'default');
  assert.equal(activeGlossary(cleared).name, '默认场景');
  assert.equal(activeGlossary(cleared).background, '');
  assert.equal(activeGlossary(cleared).terms, '');
  assert.equal(resolveEffectiveContext(cleared, undefined).scope, 'none');
});

test('randomId generates valid distinct UUID v4 even in non-secure HTTP contexts where crypto.randomUUID is unavailable', () => {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const normal = randomId();
  assert.match(normal, uuidRe);

  const origCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { getRandomValues: (arr: Uint8Array) => origCrypto.getRandomValues(arr) }
  });
  try {
    const a = randomId();
    const b = randomId();
    assert.match(a, uuidRe);
    assert.match(b, uuidRe);
    assert.notEqual(a, b);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: origCrypto });
  }
});

test('computeAdaptiveControlLayout matches neighboring icon button metrics and skips leading text buttons', () => {
  // Bilibili-like bar: text buttons (1080P 高码率, 倍速, 字幕) followed by compact 36x22 SVG icon buttons.
  const biliLayout = computeAdaptiveControlLayout([
    { index: 0, width: 88, height: 22, top: 10, left: 400, marginLeft: 0, marginRight: 10, marginTop: 0, marginBottom: 0, hasIcon: false },
    { index: 1, width: 42, height: 22, top: 10, left: 498, marginLeft: 0, marginRight: 10, marginTop: 0, marginBottom: 0, hasIcon: false },
    { index: 2, width: 42, height: 22, top: 10, left: 550, marginLeft: 0, marginRight: 10, marginTop: 0, marginBottom: 0, hasIcon: false },
    { index: 3, width: 36, height: 22, top: 10, left: 602, marginLeft: 0, marginRight: 10, marginTop: 0, marginBottom: 0, hasIcon: true, iconWidth: 20, iconHeight: 20, iconCenterY: 21 },
    { index: 4, width: 36, height: 22, top: 10, left: 648, marginLeft: 0, marginRight: 10, marginTop: 0, marginBottom: 0, hasIcon: true, iconWidth: 20, iconHeight: 20, iconCenterY: 21 }
  ]);
  assert.equal(biliLayout.insertBeforeIndex, 3);
  assert.equal(biliLayout.width, 36);
  assert.equal(biliLayout.height, 22);
  assert.equal(biliLayout.iconSize, 20);
  assert.equal(biliLayout.marginRight, 10);
  assert.equal(biliLayout.compact, true);

  // Twitch-like bar: 30x30 square SVG icon buttons.
  const twitchLayout = computeAdaptiveControlLayout([
    { index: 0, width: 30, height: 30, top: 6, left: 500, marginLeft: 2, marginRight: 2, marginTop: 0, marginBottom: 0, hasIcon: true, iconWidth: 20, iconHeight: 20, iconCenterY: 21 }
  ]);
  assert.equal(twitchLayout.insertBeforeIndex, 0);
  assert.equal(twitchLayout.width, 30);
  assert.equal(twitchLayout.height, 30);
  assert.equal(twitchLayout.compact, false);

  // Empty/hidden fallback stays safe and compact.
  const fallback = computeAdaptiveControlLayout([]);
  assert.equal(fallback.refIndex, -1);
  assert.equal(fallback.insertBeforeIndex, 0);
});

test('YouTube timedtext parser validates URLs, picks best track, and regroups choppy auto-generated captions into full sentences', () => {
  assert.equal(isValidYouTubeTimedTextUrl('https://www.youtube.com/api/timedtext?v=abc&lang=en'), true);
  assert.equal(isValidYouTubeTimedTextUrl('http://www.youtube.com/api/timedtext?v=abc&lang=en'), false);
  assert.equal(isValidYouTubeTimedTextUrl('https://evil.example/api/timedtext?v=abc'), false);
  assert.match(withJson3Format('https://www.youtube.com/api/timedtext?v=abc&lang=en'), /fmt=json3/);

  const tracks = [
    { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=zh-Hans', languageCode: 'zh-Hans', vssId: '.zh-Hans', name: '中文' },
    { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr', languageCode: 'en', kind: 'asr', vssId: 'a.en', name: 'English (auto)' },
    { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=ja', languageCode: 'ja', vssId: '.ja', name: '日本語' }
  ];
  // Prefers human non-target track when nothing explicitly active; honors explicit active ASR track when chosen.
  assert.equal(selectYouTubeTrack(tracks, undefined, 'zh-Hans')?.languageCode, 'ja');
  assert.equal(selectYouTubeTrack(tracks, { vssId: 'a.en' }, 'zh-Hans')?.vssId, 'a.en');

  // Auto-generated json3 fragments regroup into complete grammatical sentences with rolling context.
  const json3 = JSON.stringify({
    events: [
      { tStartMs: 1000, dDurationMs: 1200, segs: [{ utf8: 'So today we are' }] },
      { tStartMs: 2200, dDurationMs: 1300, segs: [{ utf8: 'building a fast translator.' }] },
      { tStartMs: 4200, dDurationMs: 1800, segs: [{ utf8: 'Let us test it now!' }] }
    ]
  });
  const autoCues = parseYouTubeTimedText(json3, { isAuto: true, trackId: 'a.en' });
  assert.equal(autoCues.length, 2);
  assert.equal(autoCues[0].text, 'So today we are building a fast translator.');
  assert.equal(autoCues[0].start, 1);
  assert.equal(autoCues[0].end, 3.5);
  assert.equal(autoCues[1].text, 'Let us test it now!');
  assert.equal(autoCues[1].context, 'So today we are building a fast translator.');

  // Legacy XML timedtext also parses and decodes entities cleanly.
  const xml = '<transcript><text start="0.5" dur="2.0">Rock &amp; Roll</text><text start="3.0" dur="1.5">Let&#39;s go!</text></transcript>';
  const xmlCues = parseYouTubeTimedText(xml, { isAuto: false, trackId: 'en' });
  assert.equal(xmlCues.length, 2);
  assert.equal(xmlCues[0].text, 'Rock & Roll');
  assert.equal(xmlCues[1].text, "Let's go!");
});
