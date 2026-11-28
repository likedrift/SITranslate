import { exportMarkdown, exportSRT, exportText, exportVTT, formatClock, type TranscriptExportMode, type TranscriptSession } from '../core/transcript';
import { exportVocabAnkiTSV, exportVocabCSV, exportVocabMarkdown, type VocabItem } from '../core/vocab';
import { hasProFeature, type LicenseStatus } from '../core/license';
import { rpc, el, value } from './client';

let sessions: TranscriptSession[] = [];
let selectedSessionId = '';
let vocabItems: VocabItem[] = [];
let license: LicenseStatus | undefined;
let autoScroll = true;
let lastSummaryMarkdown = '';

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
    badge.textContent = license.plan === 'lifetime' ? 'Pro 永久' : 'Pro';
    badge.classList.add('live');
  } else {
    badge.textContent = '免费版';
    badge.classList.remove('live');
  }
}

function activeSession(): TranscriptSession | undefined {
  return sessions.find(s => s.id === selectedSessionId) ?? sessions[0];
}

function renderSessionOptions() {
  const sel = el<HTMLSelectElement>('session-select');
  sel.replaceChildren();
  if (!sessions.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无字幕记录';
    sel.append(opt);
    selectedSessionId = '';
    return;
  }
  if (!sessions.some(s => s.id === selectedSessionId)) selectedSessionId = sessions[0].id;
  for (const s of sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.title} (${s.entries.length} 条)`;
    sel.append(opt);
  }
  sel.value = selectedSessionId;
}

function renderTimeline() {
  renderSessionOptions();
  const list = el('timeline-list');
  const session = activeSession();
  const q = value('timeline-search').trim().toLowerCase();
  list.replaceChildren();
  if (!session || !session.entries.length) {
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
    const empty = document.createElement('div');
    empty.className = 'sp-empty';
    empty.textContent = '没有匹配的字幕片段。';
    list.append(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const entry of filtered) {
    const row = document.createElement('article');
    row.className = 'sp-entry';

    const meta = document.createElement('div');
    meta.className = 'sp-entry-meta';

    const timeBtn = document.createElement('button');
    timeBtn.type = 'button';
    timeBtn.className = 'sp-time';
    timeBtn.textContent = formatClock(entry.startMs);
    timeBtn.title = '点击跳转到视频对应时间';
    timeBtn.addEventListener('click', () => {
      void rpc('transcript:seek', { timeMs: entry.startMs, url: session.url }).catch(err => showNotice('sp-notice', err instanceof Error ? err.message : '无法跳转播放进度。'));
    });

    const tools = document.createElement('div');
    tools.className = 'sp-entry-tools';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'sp-ghost';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', () => {
      void navigator.clipboard.writeText(entry.translation || entry.source).then(() => {
        copyBtn.textContent = '已复制';
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
      });
    });
    const starBtn = document.createElement('button');
    starBtn.type = 'button';
    starBtn.className = 'sp-ghost';
    starBtn.textContent = '☆ 收藏';
    starBtn.addEventListener('click', () => {
      void rpc('vocab:add', {
        term: entry.source || entry.translation,
        translation: entry.translation || entry.source,
        context: entry.source,
        sourceUrl: session.url,
        sourceTitle: session.title,
        timestampMs: entry.startMs
      }).then(() => {
        starBtn.textContent = '★ 已藏';
        void refreshVocab();
      });
    });
    tools.append(copyBtn, starBtn);
    meta.append(timeBtn, tools);

    const trans = document.createElement('p');
    trans.className = 'sp-trans';
    trans.textContent = entry.translation || entry.source;
    row.append(meta, trans);

    if (entry.source && entry.source !== entry.translation) {
      const src = document.createElement('p');
      src.className = 'sp-source';
      src.textContent = entry.source;
      row.append(src);
    }
    frag.append(row);
  }
  list.append(frag);
  if (autoScroll && !q) list.scrollTop = list.scrollHeight;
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
    del.addEventListener('click', () => void rpc<VocabItem[]>('vocab:remove', { id: item.id }).then(next => { vocabItems = next; renderVocab(); }));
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

async function refreshVocab() {
  const data = await rpc<{ items: VocabItem[]; license: LicenseStatus }>('vocab:list');
  vocabItems = data.items ?? [];
  license = data.license;
  paintLicense();
  renderVocab();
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
});
el('delete-session').addEventListener('click', async () => {
  const current = activeSession();
  if (!current) return;
  sessions = await rpc<TranscriptSession[]>('transcript:delete', { id: current.id });
  selectedSessionId = sessions[0]?.id ?? '';
  renderTimeline();
});
el('vocab-clear').addEventListener('click', async () => {
  if (!vocabItems.length) return;
  await rpc('vocab:clear');
  vocabItems = [];
  renderVocab();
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
  btn.disabled = true;
  showNotice('sp-notice', '正在调用你的模型生成章节纪要…');
  try {
    const res = await rpc<{ markdown: string }>('transcript:summarize', { sessionId: session.id });
    lastSummaryMarkdown = res.markdown;
    el('summary-text').textContent = res.markdown;
    el('summary-box').hidden = false;
    showNotice('sp-notice', '');
  } catch (err) {
    showNotice('sp-notice', err instanceof Error ? err.message : '生成纪要失败。');
  } finally {
    btn.disabled = false;
  }
});

el('copy-summary').addEventListener('click', () => {
  if (!lastSummaryMarkdown) return;
  void navigator.clipboard.writeText(lastSummaryMarkdown).then(() => showNotice('sp-notice', 'AI 纪要已复制到剪贴板。'));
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
  if (msg?.type === 'transcript:updated') void refreshTimeline();
  if (msg?.type === 'vocab:updated') void refreshVocab();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.licenseToken) {
    void refreshTimeline();
    void refreshVocab();
  }
});

void Promise.all([refreshTimeline(), refreshVocab()]);
