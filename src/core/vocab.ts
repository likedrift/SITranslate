export interface VocabItem {
  id: string;
  term: string;
  translation: string;
  context: string;
  sourceUrl: string;
  sourceTitle: string;
  timestampMs?: number;
  createdAt: number;
}

export const MAX_VOCAB_ITEMS = 2000;

const cleanField = (value: unknown, max: number) =>
  typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim().slice(0, max) : '';

export function vocabTermKey(term: unknown): string {
  return cleanField(term, 300).toLowerCase();
}

export function normalizeVocab(raw: unknown): VocabItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: VocabItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const v = item as Partial<VocabItem>;
    const term = cleanField(v.term, 300);
    const translation = cleanField(v.translation, 1000);
    if (!term || !translation) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: cleanField(v.id, 64) || crypto.randomUUID(),
      term,
      translation,
      context: cleanField(v.context, 500),
      sourceUrl: cleanField(v.sourceUrl, 512),
      sourceTitle: cleanField(v.sourceTitle, 160),
      ...(Number.isFinite(v.timestampMs) && Number(v.timestampMs) >= 0 ? { timestampMs: Math.floor(Number(v.timestampMs)) } : {}),
      createdAt: Number.isFinite(v.createdAt) && Math.abs(Number(v.createdAt)) <= 8.64e15 ? Number(v.createdAt) : Date.now()
    });
    if (out.length >= MAX_VOCAB_ITEMS) break;
  }
  return out;
}

export function addVocabItem(
  list: VocabItem[],
  entry: Omit<VocabItem, 'id' | 'createdAt'>,
  now = Date.now()
): { items: VocabItem[]; added: VocabItem; updated: boolean } {
  const term = cleanField(entry.term, 300);
  const translation = cleanField(entry.translation, 1000);
  if (!term || !translation) throw new Error('生词与译文不能为空。');
  const normKey = term.toLowerCase();
  const next = list.filter(i => i.term.toLowerCase() !== normKey);
  const updated = next.length !== list.length;
  const added: VocabItem = {
    id: crypto.randomUUID(),
    term,
    translation,
    context: cleanField(entry.context, 500),
    sourceUrl: cleanField(entry.sourceUrl, 512),
    sourceTitle: cleanField(entry.sourceTitle, 160),
    ...(entry.timestampMs !== undefined && Number.isFinite(entry.timestampMs) && entry.timestampMs >= 0
      ? { timestampMs: Math.floor(entry.timestampMs) }
      : {}),
    createdAt: now
  };
  next.unshift(added);
  if (next.length > MAX_VOCAB_ITEMS) next.length = MAX_VOCAB_ITEMS;
  return { items: next, added, updated };
}

export function removeVocabItem(list: VocabItem[], id: string): VocabItem[] {
  return list.filter(item => item.id !== id);
}

export function removeVocabByTerm(list: VocabItem[], term: unknown): { items: VocabItem[]; removed: boolean } {
  const key = vocabTermKey(term);
  if (!key) return { items: list, removed: false };
  const items = list.filter(item => vocabTermKey(item.term) !== key);
  return { items, removed: items.length !== list.length };
}

function escapeTSV(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\t/g, ' ')
    .replace(/\r?\n/g, '<br>');
}

function escapeCSV(text: string): string {
  let safe = text.replace(/\r?\n/g, ' ');
  if (/^[=+\-@\t\r]/.test(safe)) safe = `'${safe}`;
  return /[",]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Anki-ready tab-separated deck file (Front / Back / Context / Source). */
export function exportVocabAnkiTSV(items: VocabItem[]): string {
  const header = '#separator:tab\n#html:true\n#columns:Front\tBack\tContext\tSource\n';
  const rows = items.map(i => [
    escapeTSV(i.term),
    escapeTSV(i.translation),
    escapeTSV(i.context),
    escapeTSV(i.sourceTitle || i.sourceUrl)
  ].join('\t'));
  return header + rows.join('\n') + (rows.length ? '\n' : '');
}

/** UTF-8 BOM CSV compatible with Excel / Notion / Google Sheets. */
export function exportVocabCSV(items: VocabItem[]): string {
  const rows = [
    'Term,Translation,Context,Source,CreatedAt',
    ...items.map(i => [
      escapeCSV(i.term),
      escapeCSV(i.translation),
      escapeCSV(i.context),
      escapeCSV(i.sourceTitle || i.sourceUrl),
      new Date(i.createdAt).toISOString()
    ].join(','))
  ];
  return '\uFEFF' + rows.join('\n') + '\n';
}

export function exportVocabMarkdown(items: VocabItem[]): string {
  const lines = ['# 思译生词本', ''];
  for (const item of items) {
    lines.push(`- **${item.term}** — ${item.translation}`);
    if (item.context) lines.push(`  > ${item.context}`);
    if (item.sourceTitle || item.sourceUrl) lines.push(`  - 来源：${item.sourceTitle || item.sourceUrl}`);
  }
  return lines.join('\n') + '\n';
}
