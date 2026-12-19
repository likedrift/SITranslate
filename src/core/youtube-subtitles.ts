import {subtitleText, type SubtitleCue} from './subtitles';

export interface YouTubeTrackInfo {
  baseUrl: string;
  languageCode: string;
  kind?: string;
  vssId?: string;
  name?: string;
}

export interface YouTubeActiveTrack {
  languageCode?: string;
  vssId?: string;
  kind?: string;
}

const YOUTUBE_TIMEDTEXT_HOSTS = new Set(['www.youtube.com', 'm.youtube.com', 'youtube.com', 'music.youtube.com']);

export function isValidYouTubeTimedTextUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && YOUTUBE_TIMEDTEXT_HOSTS.has(u.hostname.toLowerCase()) && u.pathname === '/api/timedtext';
  } catch {
    return false;
  }
}

export function withJson3Format(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.searchParams.set('fmt', 'json3');
  return u.href;
}

function langBase(code: string): string {
  return code.toLowerCase().split('-')[0] || '';
}

/**
 * Pick the best YouTube subtitle track for translation:
 * 1. User's currently selected track in the player (if any)
 * 2. Official human track in a non-target language
 * 3. Auto-generated (ASR) track in a non-target language
 * 4. Any remaining valid track
 */
export function selectYouTubeTrack(
  tracks: YouTubeTrackInfo[],
  activeTrack?: YouTubeActiveTrack,
  targetLang = 'zh-Hans'
): YouTubeTrackInfo | undefined {
  const valid = tracks.filter(t => t && typeof t.baseUrl === 'string' && isValidYouTubeTimedTextUrl(t.baseUrl));
  if (!valid.length) return undefined;
  if (activeTrack?.vssId) {
    const exact = valid.find(t => t.vssId === activeTrack.vssId);
    if (exact) return exact;
  }
  if (activeTrack?.languageCode) {
    const activeLang = activeTrack.languageCode;
    const langMatch =
      valid.find(t => t.languageCode === activeLang && (activeTrack.kind ? t.kind === activeTrack.kind : true)) ??
      valid.find(t => langBase(t.languageCode) === langBase(activeLang));
    if (langMatch) return langMatch;
  }
  const targetBase = langBase(targetLang);
  const nonTarget = valid.filter(t => langBase(t.languageCode) !== targetBase);
  const humanNonTarget = nonTarget.find(t => t.kind !== 'asr');
  if (humanNonTarget) return humanNonTarget;
  if (nonTarget[0]) return nonTarget[0];
  return valid.find(t => t.kind !== 'asr') ?? valid[0];
}

const namedEntities: Record<string, string> = {quot:'"', apos:"'", lt:'<', gt:'>', amp:'&', nbsp:' '};
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#[xX]([0-9a-fA-F]+)|#(\d+)|(quot|apos|lt|gt|amp|nbsp));/g, (_, hex, dec, named) => {
    if (named) return namedEntities[named];
    const cp = hex ? parseInt(hex, 16) : Number(dec);
    return cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
  });
}

export async function readTimedText(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let text = '';
  try {
    while (true) {
      signal.throwIfAborted();
      const {done, value} = await reader.read();
      const chunk = decoder.decode(value, {stream: !done});
      if (text.length + chunk.length > 2_000_000) throw new Error('字幕轴过大。');
      text += chunk;
      if (done) return text;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

interface RawCue {
  start: number;
  end: number;
  text: string;
}

function weightedChars(text: string): number {
  let w = 0;
  for (const ch of Array.from(text)) w += ch.charCodeAt(0) < 128 ? 0.5 : 1;
  return w;
}

function joinCueText(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  if (/[A-Za-z0-9.,!?;:'"’”)]$/.test(a) && /^[A-Za-z0-9('"“‘]/.test(b)) return `${a} ${b}`;
  return `${a}${b}`;
}

/**
 * Regroup choppy YouTube auto-generated (ASR) fragments into natural readable sentences
 * so models translate complete clauses and viewers see steady sentence-by-sentence subtitles.
 */
function regroupAutoCues(raw: RawCue[]): RawCue[] {
  const out: RawCue[] = [];
  for (const cue of raw) {
    const prev = out.at(-1);
    if (!prev) {
      out.push({ ...cue });
      continue;
    }
    const gap = cue.start - prev.end;
    const prevEnded = /[.!?。！？…]$/.test(prev.text);
    const mergedText = joinCueText(prev.text, cue.text);
    const mergedDuration = Math.max(prev.end, cue.end) - prev.start;
    if (!prevEnded && gap <= 0.65 && mergedDuration <= 6.5 && weightedChars(mergedText) <= 34) {
      prev.text = mergedText;
      prev.end = Math.max(prev.end, cue.end);
      continue;
    }
    if (prev.end > cue.start && cue.start > prev.start) {
      prev.end = cue.start;
    }
    out.push({ ...cue });
  }
  return out;
}

function normalizeTimeline(raw: RawCue[]): RawCue[] {
  const sorted = raw
    .filter(c => c.text && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .sort((a, b) => a.start - b.start);
  const out: RawCue[] = [];
  for (const cue of sorted) {
    const prev = out.at(-1);
    if (prev && prev.text === cue.text && Math.abs(cue.start - prev.start) < 0.25) {
      prev.end = Math.max(prev.end, cue.end);
      continue;
    }
    if (prev && prev.end > cue.start && cue.start > prev.start) {
      prev.end = cue.start;
    }
    out.push({ ...cue });
  }
  return out;
}

function parseJson3(raw: string): RawCue[] {
  let parsed: { events?: Array<{ tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string }> }> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed?.events)) return [];
  const cues: RawCue[] = [];
  for (const ev of parsed.events) {
    if (!Array.isArray(ev?.segs) || typeof ev.tStartMs !== 'number' || !Number.isFinite(ev.tStartMs)) continue;
    const joined = ev.segs.map(s => (typeof s?.utf8 === 'string' ? s.utf8 : '')).join('');
    const text = subtitleText(decodeHtmlEntities(joined));
    if (!text) continue;
    const start = Math.max(0, ev.tStartMs / 1000);
    const durMs = typeof ev.dDurationMs === 'number' && ev.dDurationMs > 0 ? ev.dDurationMs : 2500;
    cues.push({ start, end: start + Math.max(0.2, durMs / 1000), text });
  }
  return cues;
}

function parseTimedXml(raw: string): RawCue[] {
  const cues: RawCue[] = [];
  // Legacy YouTube XML: <text start="1.23" dur="3.45">...</text>
  for (const m of raw.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)) {
    const attrs = m[1], body = m[2];
    const startMatch = attrs.match(/\bstart="([^"]+)"/i);
    const durMatch = attrs.match(/\bdur="([^"]+)"/i);
    const start = Number(startMatch?.[1]);
    const dur = Number(durMatch?.[1] ?? '2.5');
    const text = subtitleText(decodeHtmlEntities(body.replace(/<[^>]+>/g, '')));
    if (text && Number.isFinite(start)) {
      cues.push({ start: Math.max(0, start), end: Math.max(0, start) + Math.max(0.2, Number.isFinite(dur) && dur > 0 ? dur : 2.5), text });
    }
  }
  if (cues.length) return cues;
  // srv3 XML: <p t="1230" d="3450">...</p>
  for (const m of raw.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi)) {
    const attrs = m[1], body = m[2];
    const tMatch = attrs.match(/\bt="([^"]+)"/i);
    const dMatch = attrs.match(/\bd="([^"]+)"/i);
    const startMs = Number(tMatch?.[1]);
    const durMs = Number(dMatch?.[1] ?? '2500');
    const text = subtitleText(decodeHtmlEntities(body.replace(/<[^>]+>/g, '')));
    if (text && Number.isFinite(startMs)) {
      const start = Math.max(0, startMs / 1000);
      cues.push({ start, end: start + Math.max(0.2, Number.isFinite(durMs) && durMs > 0 ? durMs / 1000 : 2.5), text });
    }
  }
  return cues;
}

export function parseYouTubeTimedText(
  raw: string,
  options: { isAuto?: boolean; trackId?: string } = {}
): SubtitleCue[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const extracted = trimmed.startsWith('{') ? parseJson3(trimmed) : parseTimedXml(trimmed);
  const normalized = normalizeTimeline(extracted);
  const finalCues = options.isAuto ? regroupAutoCues(normalized) : normalized;
  const prefix = (options.trackId || 'yt').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'yt';
  return finalCues.map((cue, index) => {
    const context = finalCues
      .slice(Math.max(0, index - 2), index)
      .map(c => c.text)
      .join(' ')
      .slice(-800);
    return {
      id: `yt-${prefix}-${index}-${Math.round(cue.start * 1000)}`,
      start: cue.start,
      end: cue.end,
      text: cue.text,
      context
    };
  });
}
