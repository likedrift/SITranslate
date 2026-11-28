import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signLicenseToken, verifyLicenseToken, toBase64Url, hasProFeature } from '../src/core/license.ts';
import { exportBackup, importBackup } from '../src/core/backup.ts';
import { DEFAULT_SETTINGS } from '../src/core/types.ts';
import { DEFAULT_SPEECH } from '../src/core/speech.ts';
import { DEFAULT_CAPTION } from '../src/core/caption-layout.ts';
import { DEFAULT_GLOSSARIES, activeGlossary, deleteGlossary, normalizeGlossaries, upsertGlossary } from '../src/core/glossary.ts';
import { addVocabItem, exportVocabAnkiTSV, exportVocabCSV, exportVocabMarkdown, removeVocabItem } from '../src/core/vocab.ts';
import { buildSummaryChunks, buildSummaryPrompt, createSession, exportMarkdown, exportSRT, exportText, exportVTT, formatClock, formatSrtTime, recordTranscriptEntry, upsertTranscriptSession } from '../src/core/transcript.ts';
import { detectPlayerSite, isSupportedPlayerPage, isYouTubePage } from '../src/core/player.ts';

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
