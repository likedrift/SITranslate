import { exportMarkdown, exportSRT, exportText, exportVTT, formatClock, type TranscriptEntry, type TranscriptExportMode, type TranscriptSession } from '../core/transcript';
import { exportVocabAnkiTSV, exportVocabCSV, exportVocabMarkdown, normalizeVocab, vocabTermKey, type VocabItem } from '../core/vocab';
import { hasProFeature, type LicenseStatus } from '../core/license';
import { rpc, el, value } from './client';

let sessions: TranscriptSession[] = [];
let selectedSessionId = '';
let vocabItems: VocabItem[] = [];
let vocabTermSet = new Set<string>();
let vocabRevision = 0;
let license: LicenseStatus | undefined;
let autoScroll = true;
let lastSummaryMarkdown = '', summarySessionId = '';
let summarizingSessionId = '';
let summaryCancelRequested = false;

// Incremental DOM cache for timeline entries so live speech updates never destroy scroll or text selection.
const entryNodes = new Map<string, HTMLElement>();
// Keep only row values. Capturing a session in a click handler would retain a whole
// historical snapshot for every row appended while the panel stays open.
const rowData = new WeakMap<HTMLElement, {entry: TranscriptEntry; url: string; title: string}>();
let renderedSessionId = '';
let renderedQuery = '';
let renderedEmpty = true;

function downloadFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeFileBase(title: string): string {
  return (title || 'si-translate').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 48) || 'si-translate';
}

function showNotice(id: string, text: string, showProCta = false) {
  const box = el(id);
  box.replaceChildren();
  if (!text) { box.hidden = true; return; }
  box.hidden = false;
  const span = document.createElement('span');
  span.textContent = text;
  box.append(span);
  if (showProCta) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'text-button compact';
    btn.textContent = '前往激活 Pro';
    btn.addEventListener('click', () => void chrome.tabs.create({ url: chrome.runtime.getURL('options.html#pro') }));
    box.append(btn);
  }
}

function paintLicense() {
  const badge = el('sp-plan-badge');
  if (license?.active) {
    badge.textContent = license.plan === 'lifetime' && license.exp === undefined ? 'Pro 永久' : 'Pro';
    badge.classList.add('live');
  } else {
    badge.textContent = '免费版';
    badge.classList.remove('live');
  }
}

function activeSession(): TranscriptSession | undefined {
  return sessions.find(s => s.id === selectedSessionId) ?? sessions[0];
}

function entryStarTerm(entry: TranscriptEntry): string {
  return vocabTermKey(entry.source || entry.translation);
}

function isEntryStarred(entry: TranscriptEntry): boolean {
  const term = entryStarTerm(entry);
  return !!term && vocabTermSet.has(term);
}

function applyStarState(btn: HTMLButtonElement, starred: boolean) {
  const label = starred ? '★ 已藏' : '☆ 收藏';
  btn.setAttribute('aria-pressed', String(starred));
  btn.title = starred ? '点击取消收藏' : '收藏到生词本';
  if (btn.textContent === label) return;
  btn.textContent = label;
  btn.classList.toggle('is-starred', starred);
}

function syncTimelineStars() {
  for (const row of entryNodes.values()) {
    const btn = row.querySelector<HTMLButtonElement>('[data-role="star"]');
    const term = entryStarTerm(rowData.get(row)!.entry);
    if (btn) applyStarState(btn, !!term && vocabTermSet.has(term));
  }
}

function renderSessionOptions() {
  const sel = el<HTMLSelectElement>('session-select');
  if (!sessions.length) {
    if (sel.options.length !== 1 || sel.options[0].value !== '') {
      sel.replaceChildren();
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无字幕记录';
      sel.append(opt);
    }
    selectedSessionId = '';
    return;
  }
  if (!sessions.some(s => s.id === selectedSessionId)) selectedSessionId = sessions[0].id;
  // Patch existing <option> elements in-place when IDs match so an open dropdown is not dismissed.
  const sameIds = sel.options.length === sessions.length && sessions.every((s, i) => sel.options[i].value === s.id);
  if (sameIds) {
    sessions.forEach((s, i) => {
      const label = `${s.title} (${s.entries.length} 条)`;
      if (sel.options[i].textContent !== label) sel.options[i].textContent = label;
    });
  } else {
    sel.replaceChildren();
    for (const s of sessions) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = `${s.title} (${s.entries.length} 条)`;
      sel.append(opt);
    }
  }
  if (sel.value !== selectedSessionId) sel.value = selectedSessionId;
}

function createEntryRow(entry: TranscriptEntry, session: TranscriptSession): HTMLElement {
  const row = document.createElement('article');
  row.className = 'sp-entry';
  row.dataset.entryId = entry.id;

  const meta = document.createElement('div');
  meta.className = 'sp-entry-meta';

  const timeBtn = document.createElement('button');
  timeBtn.type = 'button';
  timeBtn.className = 'sp-time';
  timeBtn.dataset.role = 'time';
  timeBtn.textContent = formatClock(entry.startMs);
  timeBtn.title = '点击跳转到视频对应时间';
  timeBtn.addEventListener('click', () => {
    const {entry, url} = rowData.get(row)!;
    void rpc('transcript:seek', { timeMs: entry.startMs, url })
      .then(() => showNotice('sp-notice', ''))
      .catch(err => showNotice('sp-notice', err instanceof Error ? err.message : '无法跳转播放进度。'));
  });

  const tools = document.createElement('div');
  tools.className = 'sp-entry-tools';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'sp-ghost';
  copyBtn.textContent = '复制';
  copyBtn.addEventListener('click', () => {
    const {entry} = rowData.get(row)!;
    const text = entry.translation || entry.source;
    void navigator.clipboard.writeText(text).then(() => {
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
    }).catch(() => showNotice('sp-notice', '复制失败，请检查剪贴板权限。'));
  });

  const starBtn = document.createElement('button');
  starBtn.type = 'button';
  starBtn.className = 'sp-ghost';
  starBtn.dataset.role = 'star';
  starBtn.addEventListener('click', () => {
    const {entry, url, title} = rowData.get(row)!;
    const {source: srcText, translation: transText, startMs} = entry;
    const term = srcText || transText;
    if (isEntryStarred(entry)) {
      void rpc('vocab:remove-term', { term })
        .catch(err => showNotice('sp-notice', err instanceof Error ? err.message : '取消收藏失败。'));
      return;
    }
    void rpc('vocab:add', {
      term,
      translation: transText || srcText,
      context: srcText,
      sourceUrl: url,
      sourceTitle: title,
      timestampMs: startMs
    }).catch(err => showNotice('sp-notice', err instanceof Error ? err.message : '收藏失败。'));
  });

  tools.append(copyBtn, starBtn);
  meta.append(timeBtn, tools);

  const trans = document.createElement('p');
  trans.className = 'sp-trans';
  trans.dataset.role = 'trans';
  row.append(meta, trans);

  const src = document.createElement('p');
  src.className = 'sp-source';
  src.dataset.role = 'source';
  row.append(src);

  updateEntryRow(row, entry, session);
  return row;
}

function updateEntryRow(row: HTMLElement, entry: TranscriptEntry, session: TranscriptSession) {
  const previous = rowData.get(row);
  if (previous && previous.url === session.url && previous.title === session.title &&
      previous.entry.startMs === entry.startMs && previous.entry.source === entry.source &&
      previous.entry.translation === entry.translation) return;
  rowData.set(row, {entry, url: session.url, title: session.title});

  const timeBtn = row.querySelector<HTMLButtonElement>('[data-role="time"]')!;
  const nextTime = formatClock(entry.startMs);
  if (timeBtn.textContent !== nextTime) timeBtn.textContent = nextTime;

  const trans = row.querySelector<HTMLElement>('[data-role="trans"]')!;
  const nextTrans = entry.translation || entry.source;
  if (trans.textContent !== nextTrans) trans.textContent = nextTrans;

  const src = row.querySelector<HTMLElement>('[data-role="source"]')!;
  const showSrc = !!entry.source && !!entry.translation && entry.source !== entry.translation;
  src.hidden = !showSrc;
  if (showSrc && src.textContent !== entry.source) src.textContent = entry.source;

  const starBtn = row.querySelector<HTMLButtonElement>('[data-role="star"]')!;
  applyStarState(starBtn, isEntryStarred(entry));
}

function renderTimeline() {
  renderSessionOptions();
  if (summarySessionId && summarySessionId !== selectedSessionId) {
    el('summary-box').hidden = true;
    el('summary-text').textContent = '';
    lastSummaryMarkdown = summarySessionId = '';
  }
  const list = el('timeline-list');
  const session = activeSession();
  const q = value('timeline-search').trim().toLowerCase();

  if (!session || !session.entries.length) {
    entryNodes.clear();
    renderedSessionId = '';
    renderedQuery = q;
    renderedEmpty = true;
    list.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'sp-empty';
    empty.textContent = '开启视频字幕或实时语音翻译后，双语时间轴将在此实时同步记录。';
    list.append(empty);
    return;
  }

  const filtered = q
    ? session.entries.filter(e => e.translation.toLowerCase().includes(q) || e.source.toLowerCase().includes(q))
    : session.entries;

  if (!filtered.length) {
    entryNodes.clear();
    renderedSessionId = session.id;
    renderedQuery = q;
    renderedEmpty = true;
    list.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'sp-empty';
    empty.textContent = '没有匹配的字幕片段。';
    list.append(empty);
    return;
  }

  const fullReset = renderedEmpty || renderedSessionId !== session.id || renderedQuery !== q;
  const wasNearBottom = fullReset || (list.scrollHeight - list.scrollTop - list.clientHeight < 48);
  const prevScrollTop = list.scrollTop;

  if (fullReset) {
    entryNodes.clear();
    list.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const entry of filtered) {
      const row = createEntryRow(entry, session);
      entryNodes.set(entry.id, row);
      frag.append(row);
    }
    list.append(frag);
  } else {
    const keep = new Set(filtered.map(e => e.id));
    for (const [id, node] of entryNodes) {
      if (!keep.has(id)) {
        node.remove();
        entryNodes.delete(id);
      }
    }
    // A seek can insert an earlier cue. Preserve existing rows and their focus.
    let cursor = list.firstElementChild;
    for (const entry of filtered) {
      let row = entryNodes.get(entry.id);
      if (row) updateEntryRow(row, entry, session);
      else {
        row = createEntryRow(entry, session);
        entryNodes.set(entry.id, row);
      }
      if (row === cursor) cursor = cursor.nextElementSibling;
      else list.insertBefore(row, cursor);
    }
  }

  renderedSessionId = session.id;
  renderedQuery = q;
  renderedEmpty = false;

  if (autoScroll && !q && wasNearBottom) list.scrollTop = list.scrollHeight;
  else if (!fullReset) list.scrollTop = prevScrollTop;
}

function renderVocab() {
  el('vocab-count').textContent = String(vocabItems.length);
  const list = el('vocab-list');
  const q = value('vocab-search').trim().toLowerCase();
  list.replaceChildren();
  const filtered = q
    ? vocabItems.filter(v => v.term.toLowerCase().includes(q) || v.translation.toLowerCase().includes(q) || v.context.toLowerCase().includes(q))
    : vocabItems;
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'sp-empty';
    empty.textContent = vocabItems.length ? '没有匹配的生词。' : '在网页划词卡片或时间轴中点击「☆ 收藏」，即可积累你的个人生词本。';
    list.append(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of filtered) {
    const row = document.createElement('article');
    row.className = 'sp-entry';

    const head = document.createElement('div');
    head.className = 'sp-entry-meta';
    const term = document.createElement('strong');
    term.className = 'sp-term';
    term.textContent = item.term;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'sp-ghost danger';
    del.textContent = '移除';
    del.addEventListener('click', () => {
      void rpc('vocab:remove', { id: item.id })
        .catch(err => showNotice('vocab-notice', err instanceof Error ? err.message : '移除生词失败。'));
    });
    head.append(term, del);

    const trans = document.createElement('p');
    trans.className = 'sp-trans';
    trans.textContent = item.translation;
    row.append(head, trans);

    if (item.context && item.context !== item.term) {
      const ctx = document.createElement('p');
      ctx.className = 'sp-source';
      ctx.textContent = item.context;
      row.append(ctx);
    }
    frag.append(row);
  }
  list.append(frag);
}

async function refreshTimeline() {
  const data = await rpc<{ sessions: TranscriptSession[]; license: LicenseStatus }>('transcript:list');
  sessions = data.sessions ?? [];
  license = data.license;
  paintLicense();
  renderTimeline();
}

// Commit the count, list and stars together, even when a row changes during a save.
function applyVocab(items: VocabItem[]) {
  vocabRevision++;
  vocabItems = items;
  vocabTermSet = new Set(vocabItems.map(v => vocabTermKey(v.term)));
  renderVocab();
  syncTimelineStars();
}

async function loadVocab() {
  const revision = vocabRevision;
  const data = await rpc<{ items: VocabItem[] }>('vocab:list');
  // An onChanged event can arrive before the initial read completes.
  if (revision === vocabRevision) applyVocab(data.items ?? []);
}

function wireTwoClickConfirm(btnId: string, idleText: string, confirmText: string, onConfirm: () => Promise<void>, target = () => btnId) {
  let armedFor = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    armedFor = '';
    if (timer) clearTimeout(timer);
    const btn = el<HTMLButtonElement>(btnId);
    btn.textContent = idleText;
    btn.classList.remove('danger-soft');
  };
  el(btnId).addEventListener('click', async () => {
    const id = target();
    if (!id) return reset();
    if (armedFor !== id) {
      reset();
      armedFor = id;
      const btn = el<HTMLButtonElement>(btnId);
      btn.textContent = confirmText;
      btn.classList.add('danger-soft');
      timer = setTimeout(reset, 3000);
      return;
    }
    reset();
    await onConfirm();
  });
}

document.querySelectorAll<HTMLInputElement>('input[name="sp-tab"]').forEach(input => {
  input.addEventListener('change', () => {
    const showVocab = input.value === 'vocab';
    el('tab-timeline').hidden = showVocab;
    el('tab-vocab').hidden = !showVocab;
  });
});

el('session-select').addEventListener('change', () => {
  selectedSessionId = value('session-select');
  renderTimeline();
});
el('timeline-search').addEventListener('input', renderTimeline);
el('vocab-search').addEventListener('input', renderVocab);
el('auto-scroll').addEventListener('click', () => {
  autoScroll = !autoScroll;
  el('auto-scroll').setAttribute('aria-pressed', String(autoScroll));
  if (autoScroll) {
    const list = el('timeline-list');
    list.scrollTop = list.scrollHeight;
  }
});

wireTwoClickConfirm('delete-session', '删除', '确认删除？', async () => {
  const current = activeSession();
  if (!current) return;
  try {
    sessions = await rpc<TranscriptSession[]>('transcript:delete', { id: current.id });
    selectedSessionId = sessions[0]?.id ?? '';
    renderTimeline();
    showNotice('sp-notice', '已删除该字幕记录。');
  } catch (err) {
    showNotice('sp-notice', err instanceof Error ? err.message : '删除记录失败。');
  }
}, () => selectedSessionId);

wireTwoClickConfirm('vocab-clear', '清空', '确认清空？', async () => {
  if (!vocabItems.length) return;
  try {
    await rpc('vocab:clear');
    showNotice('vocab-notice', '已清空生词本。');
  } catch (err) {
    showNotice('vocab-notice', err instanceof Error ? err.message : '清空生词本失败。');
  }
});

document.querySelectorAll<HTMLButtonElement>('[data-export]').forEach(btn => {
  btn.addEventListener('click', () => {
    const session = activeSession();
    if (!session || !session.entries.length) { showNotice('sp-notice', '当前会话暂无可导出的字幕。'); return; }
    if (!hasProFeature(license, 'transcript_export')) {
      showNotice('sp-notice', '导出 SRT / VTT / Markdown 字幕稿为思译 Pro 功能。', true);
      return;
    }
    const mode = value('export-mode') as TranscriptExportMode;
    const fmt = btn.dataset.export!;
    const base = safeFileBase(session.title);
    if (fmt === 'srt') downloadFile(`${base}.srt`, exportSRT(session, mode));
    else if (fmt === 'vtt') downloadFile(`${base}.vtt`, exportVTT(session, mode), 'text/vtt;charset=utf-8');
    else if (fmt === 'md') downloadFile(`${base}.md`, exportMarkdown(session, mode), 'text/markdown;charset=utf-8');
    else downloadFile(`${base}.txt`, exportText(session, mode));
    showNotice('sp-notice', `已导出 ${base}.${fmt}`);
  });
});

el('ai-summary-btn').addEventListener('click', async () => {
  const session = activeSession();
  if (!session || !session.entries.length) { showNotice('sp-notice', '当前会话暂无字幕可供总结。'); return; }
  if (!hasProFeature(license, 'ai_summary')) {
    showNotice('sp-notice', 'AI 字幕纪要为思译 Pro 功能（调用你自己的模型，零额外收费）。', true);
    return;
  }
  const btn = el<HTMLButtonElement>('ai-summary-btn');
  const cancelBtn = el<HTMLButtonElement>('ai-summary-cancel');
  summarizingSessionId = session.id;
  summaryCancelRequested = false;
  btn.disabled = true;
  cancelBtn.hidden = false;
  showNotice('sp-notice', '正在调用你的模型生成章节纪要…');
  const heartbeat = setInterval(() => void rpc('task:heartbeat').catch(() => {}), 15000);
  try {
    const res = await rpc<{ markdown: string }>('transcript:summarize', { sessionId: session.id });
    showNotice('sp-notice', '');
    if (selectedSessionId !== session.id || summarizingSessionId !== session.id) return;
    summarySessionId = session.id;
    lastSummaryMarkdown = res.markdown;
    el('summary-text').textContent = res.markdown;
    el('summary-box').hidden = false;
  } catch (err) {
    const aborted = summaryCancelRequested || (err instanceof Error && (err.name === 'AbortError' || /已取消|abort/i.test(err.message)));
    showNotice('sp-notice', aborted ? '已取消生成纪要。' : (err instanceof Error ? err.message : '生成纪要失败。'));
  } finally {
    clearInterval(heartbeat);
    summarizingSessionId = '';
    summaryCancelRequested = false;
    btn.disabled = false;
    cancelBtn.hidden = true;
  }
});

window.addEventListener('pagehide', () => {
  if (summarizingSessionId) void rpc('transcript:summarize-cancel', { sessionId: summarizingSessionId }).catch(() => {});
});
el('ai-summary-cancel').addEventListener('click', () => {
  if (!summarizingSessionId) return;
  summaryCancelRequested = true;
  void rpc('transcript:summarize-cancel', { sessionId: summarizingSessionId })
    .then(() => showNotice('sp-notice', '已取消生成纪要。'))
    .catch(() => {});
});

el('copy-summary').addEventListener('click', () => {
  if (!lastSummaryMarkdown) return;
  void navigator.clipboard.writeText(lastSummaryMarkdown)
    .then(() => showNotice('sp-notice', 'AI 纪要已复制到剪贴板。'))
    .catch(() => showNotice('sp-notice', '复制失败，请检查剪贴板权限。'));
});
el('download-summary').addEventListener('click', () => {
  if (!lastSummaryMarkdown) return;
  const base = safeFileBase(activeSession()?.title ?? 'summary');
  downloadFile(`${base}-summary.md`, lastSummaryMarkdown, 'text/markdown;charset=utf-8');
});
el('close-summary').addEventListener('click', () => { el('summary-box').hidden = true; });

document.querySelectorAll<HTMLButtonElement>('[data-vocab-export]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!vocabItems.length) { showNotice('vocab-notice', '生词本为空。'); return; }
    if (!hasProFeature(license, 'vocab_export')) {
      showNotice('vocab-notice', '导出 Anki / CSV / Markdown 生词本为思译 Pro 功能。', true);
      return;
    }
    const fmt = btn.dataset.vocabExport!;
    if (fmt === 'anki') downloadFile('si-translate-anki.txt', exportVocabAnkiTSV(vocabItems));
    else if (fmt === 'csv') downloadFile('si-translate-vocab.csv', exportVocabCSV(vocabItems), 'text/csv;charset=utf-8');
    else downloadFile('si-translate-vocab.md', exportVocabMarkdown(vocabItems), 'text/markdown;charset=utf-8');
    showNotice('vocab-notice', `已导出 ${vocabItems.length} 条生词。`);
  });
});

el('sp-settings').addEventListener('click', () => void chrome.runtime.openOptionsPage());

chrome.runtime.onMessage.addListener(msg => {
  if (msg?.type === 'transcript:updated') void refreshTimeline().catch(() => {});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.vocabItems) applyVocab(normalizeVocab(changes.vocabItems.newValue));
  if (changes.licenseToken) void refreshTimeline().catch(() => {});
});

void Promise.all([loadVocab(), refreshTimeline()]).catch(err => {
  showNotice('sp-notice', err instanceof Error ? err.message : '加载工作台失败。');
});
