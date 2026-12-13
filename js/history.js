/**
 * History list: rendering, search, pagination, inline editing and export.
 */
import {
  listRecordings,
  getAudioBlob,
  deleteRecording,
  deleteAllRecordings,
  updateRecording,
} from './storage.js';
import { t, getLang } from './i18n.js';
import {
  escapeHtml,
  formatDuration,
  formatSrtTime,
  formatVttTime,
  formatDateTime,
  downloadFile,
  extensionForMime,
  debounce,
  icon,
} from './util.js';

const PAGE_SIZE = 10;

let currentPage = 1;
let totalRecords = 0;
let filters = { query: '', language: null, source: null };
let searchInputEl = null;
let refreshSeq = 0;
let playPending = new Set();
const activeAudio = new Map();
/** Records currently rendered, keyed by id, so edits can be merged back. */
const recordsById = new Map();

function $(id) {
  return document.getElementById(id);
}

function locale() {
  return getLang() === 'en-US' ? 'en-US' : 'zh-CN';
}

function languageLabel(code) {
  if (code === 'zh-CN') return '中文';
  if (code === 'en-US') return 'English';
  return t('langAuto');
}

function sourceLabel(source) {
  return source === 'upload' ? t('sourceUpload') : t('sourceMic');
}

function modelLabel(model) {
  if (!model) return '—';
  return String(model).replace('Xenova/', '');
}

function renderSegmentList(rec) {
  const segs = rec.segments || [];
  if (!segs.length) {
    const fallback = rec.interrupted && !String(rec.transcript || '').trim()
      ? t('interruptedRecording')
      : escapeHtml(rec.transcript) || escapeHtml(t('noText'));
    return `<div class="history-seg"><span class="history-seg-text">${fallback}</span></div>`;
  }
  return segs
    .map(
      (s, index) => `<div class="history-seg">
        <span class="history-seg-time">${formatDuration(s.start)}–${formatDuration(s.end)}</span>
        <span class="history-seg-text" data-seg-index="${index}">${escapeHtml(s.text)}</span>
      </div>`
    )
    .join('');
}

function renderItem(rec) {
  const id = Number(rec.id);
  const date = formatDateTime(rec.timestamp, locale());
  const playing = activeAudio.has(id) && !activeAudio.get(id).audio.paused;
  const hasAudio = rec.hasAudio !== false;
  const audioDisabled = hasAudio ? '' : ' disabled';
  const audioTitle = hasAudio ? t('play') : t('audioUnavailable');

  return `
  <article class="history-item" data-id="${id}">
    <div class="history-meta">
      <span>${escapeHtml(date)}</span>
      <span class="history-badge">${escapeHtml(languageLabel(rec.language))}</span>
      <span class="history-badge">${escapeHtml(sourceLabel(rec.source))}</span>
      <span class="history-badge">${escapeHtml(modelLabel(rec.model))}</span>
      ${rec.duration ? `<span class="history-badge">${escapeHtml(formatDuration(rec.duration))}</span>` : ''}
    </div>
    <div class="history-segments">${renderSegmentList(rec)}</div>
    <div class="history-actions">
      <button class="hist-btn" data-action="play" title="${escapeHtml(audioTitle)}" aria-label="${escapeHtml(audioTitle)}"${audioDisabled}>
        ${icon(playing ? 'i-pause' : 'i-play')}
      </button>
      <button class="hist-btn" data-action="edit" title="${escapeHtml(t('editTranscript'))}" aria-label="${escapeHtml(t('editTranscript'))}">
        ${icon('i-pen')}
      </button>
      <button class="hist-btn" data-action="srt" title="${escapeHtml(t('exportSrt'))}" aria-label="${escapeHtml(t('exportSrt'))}">
        ${icon('i-cc')}
      </button>
      <button class="hist-btn" data-action="vtt" title="${escapeHtml(t('exportVtt'))}" aria-label="${escapeHtml(t('exportVtt'))}">
        ${icon('i-video')}
      </button>
      <button class="hist-btn" data-action="txt" title="${escapeHtml(t('exportTxt'))}" aria-label="${escapeHtml(t('exportTxt'))}">
        ${icon('i-file')}
      </button>
      <button class="hist-btn" data-action="json" title="${escapeHtml(t('exportJson'))}" aria-label="${escapeHtml(t('exportJson'))}">
        ${icon('i-code')}
      </button>
      <button class="hist-btn" data-action="audio" title="${escapeHtml(hasAudio ? t('exportAudio') : t('audioUnavailable'))}" aria-label="${escapeHtml(hasAudio ? t('exportAudio') : t('audioUnavailable'))}"${audioDisabled}>
        ${icon('i-download')}
      </button>
      <button class="hist-btn" data-action="delete" title="${escapeHtml(t('delete'))}" aria-label="${escapeHtml(t('delete'))}">
        ${icon('i-trash')}
      </button>
    </div>
  </article>`;
}

function renderPagination() {
  const pagination = $('historyPagination');
  if (!pagination) return;
  const totalPages = Math.max(1, Math.ceil(totalRecords / PAGE_SIZE));
  if (totalPages <= 1) {
    pagination.innerHTML = '';
    pagination.style.display = 'none';
    return;
  }
  pagination.style.display = 'flex';

  const pages = [];
  const push = (p) => pages.push(
    `<button class="page-btn${p === currentPage ? ' active' : ''}" data-page="${p}"${p === currentPage ? ' aria-current="page"' : ''}>${p}</button>`
  );

  push('prev');
  const window = 2;
  let last = 0;
  for (let p = 1; p <= totalPages; p++) {
    if (p === 1 || p === totalPages || Math.abs(p - currentPage) <= window) {
      if (last && p - last > 1) pages.push('<span class="page-gap">…</span>');
      push(p);
      last = p;
    }
  }
  push('next');

  pagination.innerHTML = pages
    .map((p) =>
      p === 'prev'
        ? `<button class="page-btn" data-page="prev"${currentPage === 1 ? ' disabled' : ''} aria-label="${escapeHtml(t('prevPage'))}">‹</button>`
        : p === 'next'
          ? `<button class="page-btn" data-page="next"${currentPage === totalPages ? ' disabled' : ''} aria-label="${escapeHtml(t('nextPage'))}">›</button>`
          : p
    )
    .join('');
}

export async function refreshHistory() {
  const list = $('historyList');
  if (!list) return;

  const seq = ++refreshSeq;
  const offset = (currentPage - 1) * PAGE_SIZE;
  let page;
  try {
    page = await listRecordings({
      query: filters.query,
      language: filters.language,
      source: filters.source,
      limit: PAGE_SIZE,
      offset,
    });
  } catch (err) {
    console.error('读取历史记录失败:', err);
    return;
  }
  if (seq !== refreshSeq) return;
  const { items, total } = page;
  totalRecords = total;
  recordsById.clear();

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (currentPage > totalPages) {
    currentPage = totalPages;
    return refreshHistory();
  }

  const empty = $('historyEmpty');
  const countEl = $('historyCount');
  if (countEl) countEl.textContent = t('recordCount', { count: total });

  if (!items.length) {
    list.innerHTML = '';
    if (empty) {
      empty.textContent = total === 0 && !filters.query ? t('noRecords') : t('noResults');
      empty.style.display = 'flex';
    }
    renderPagination();
    return;
  }

  if (empty) empty.style.display = 'none';
  items.forEach((rec) => recordsById.set(Number(rec.id), rec));
  list.innerHTML = items.map(renderItem).join('');
  renderPagination();
  bindItemEvents();
}

function bindItemEvents() {
  document.querySelectorAll('.page-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const value = btn.dataset.page;
      const totalPages = Math.max(1, Math.ceil(totalRecords / PAGE_SIZE));
      if (value === 'prev' && currentPage > 1) currentPage -= 1;
      else if (value === 'next' && currentPage < totalPages) currentPage += 1;
      else if (value !== 'prev' && value !== 'next') currentPage = parseInt(value, 10) || 1;
      refreshHistory();
    });
  });

  document.querySelectorAll('.history-item').forEach((item) => {
    const id = Number(item.dataset.id);

    item.querySelector('[data-action="play"]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      await togglePlay(id, e.currentTarget);
    });
    item.querySelector('[data-action="txt"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      exportRecord(id, 'txt');
    });
    item.querySelector('[data-action="srt"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      exportRecord(id, 'srt');
    });
    item.querySelector('[data-action="vtt"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      exportRecord(id, 'vtt');
    });
    item.querySelector('[data-action="json"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      exportRecord(id, 'json');
    });
    item.querySelector('[data-action="audio"]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const blob = await getAudioBlob(id);
        if (!blob) {
          window.alert(t('audioUnavailable'));
          return;
        }
        const ext = extensionForMime(blob.type, 'webm');
        downloadFile(`audio_${id}.${ext}`, blob, blob.type || 'application/octet-stream');
      } catch (err) {
        console.error('导出音频失败:', err);
      }
    });
    item.querySelector('[data-action="edit"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleEditMode(id, item);
    });
    item.querySelector('[data-action="delete"]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!window.confirm(t('deleteSingleConfirm'))) return;
      stopAudio(id);
      await deleteRecording(id);
      await refreshHistory();
    });
  });
}

async function togglePlay(id, button) {
  const existing = activeAudio.get(id);
  if (existing) {
    if (existing.audio.paused) {
      try {
        await existing.audio.play();
        setPlayIcon(button, true);
      } catch {
        stopAudio(id);
        setPlayIcon(button, false);
      }
    } else {
      existing.audio.pause();
      setPlayIcon(button, false);
    }
    return;
  }

  if (playPending.has(id)) return;
  playPending.add(id);
  try {
    const blob = await getAudioBlob(id);
    if (!blob) {
      window.alert(t('audioUnavailable'));
      return;
    }

    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    activeAudio.set(id, { audio, url });

    audio.addEventListener('ended', () => {
      stopAudio(id);
      setPlayIcon(button, false);
    });
    audio.addEventListener('error', () => {
      stopAudio(id);
      setPlayIcon(button, false);
    });

    await audio.play();
    setPlayIcon(button, true);
  } catch {
    stopAudio(id);
    setPlayIcon(button, false);
  } finally {
    playPending.delete(id);
  }
}

function setPlayIcon(button, playing) {
  button.innerHTML = icon(playing ? 'i-pause' : 'i-play');
  button.title = playing ? t('pause') : t('play');
  button.setAttribute('aria-label', playing ? t('pause') : t('play'));
}

function stopAudio(id) {
  const entry = activeAudio.get(id);
  if (!entry) return;
  entry.audio.pause();
  URL.revokeObjectURL(entry.url);
  activeAudio.delete(id);
}

export function stopAllAudio() {
  for (const id of Array.from(activeAudio.keys())) stopAudio(id);
}

function toggleEditMode(id, item) {
  const isEditing = item.classList.contains('editing');
  const segEls = item.querySelectorAll('.history-seg-text');

  if (!isEditing) {
    item.classList.add('editing');
    segEls.forEach((el) => {
      el.setAttribute('contenteditable', 'true');
      el.setAttribute('spellcheck', 'false');
    });
    if (segEls[0]) segEls[0].focus();
    return;
  }

  item.classList.remove('editing');
  const texts = Array.from(segEls).map((el) => el.textContent.trim());
  segEls.forEach((el) => el.removeAttribute('contenteditable'));

  const record = recordsById.get(id);
  const originalSegs = (record && record.segments) || [];
  const merged = originalSegs.length
    ? originalSegs.map((s, i) => ({ ...s, text: texts[i] ?? s.text }))
    : texts.map((text) => ({ start: 0, end: 0, text }));
  const fullText = texts.join(' ').trim();

  updateRecording(id, { transcript: fullText, segments: merged })
    .then(() => refreshHistory())
    .catch((err) => console.error('更新转写失败:', err));
}

function toVttTime(seconds) {
  return formatVttTime(seconds);
}

function buildTxt(rec) {
  if (rec.segments && rec.segments.length) {
    return rec.segments.map((s) => `[${formatDuration(s.start)}-${formatDuration(s.end)}] ${s.text}`).join('\n');
  }
  return rec.transcript || '';
}

function buildSrt(rec) {
  if (!rec.segments || !rec.segments.length) {
    return `1\n00:00:00,000 --> ${formatSrtTime(rec.duration || 10)}\n${rec.transcript || ''}\n`;
  }
  return rec.segments
    .map((s, i) => `${i + 1}\n${formatSrtTime(s.start)} --> ${formatSrtTime(s.end)}\n${s.text}\n`)
    .join('\n');
}

function buildVtt(rec) {
  const body = rec.segments && rec.segments.length
    ? rec.segments.map((s, i) => `${i + 1}\n${toVttTime(s.start)} --> ${toVttTime(s.end)}\n${s.text}\n`).join('\n')
    : `1\n00:00:00.000 --> ${toVttTime(rec.duration || 10)}\n${rec.transcript || ''}\n`;
  return `WEBVTT\n\n${body}`;
}

async function exportRecord(id, format) {
  const rec = recordsById.get(id) || (await getRecordById(id));
  if (!rec) return;

  if (format === 'json') {
    downloadFile(
      `transcript_${rec.timestamp}.json`,
      JSON.stringify(
        {
          timestamp: rec.timestamp,
          language: rec.language,
          source: rec.source,
          model: rec.model,
          duration: rec.duration,
          transcript: rec.transcript,
          segments: rec.segments || [],
        },
        null,
        2
      ),
      'application/json'
    );
    return;
  }

  const content = format === 'txt' ? buildTxt(rec) : format === 'srt' ? buildSrt(rec) : buildVtt(rec);
  const mime = format === 'vtt' ? 'text/vtt;charset=utf-8' : 'text/plain;charset=utf-8';
  downloadFile(`transcript_${rec.timestamp}.${format}`, `\uFEFF${content}`, mime);
}

async function getRecordById(id) {
  const { getRecording } = await import('./storage.js');
  return getRecording(id);
}

/** Exports every record matching the current filters. */
export async function exportAll(format = 'txt') {
  const { items } = await listRecordings({
    query: filters.query,
    language: filters.language,
    source: filters.source,
    limit: Number.MAX_SAFE_INTEGER,
    offset: 0,
  });
  if (!items.length) return;

  const sorted = [...items].sort((a, b) => a.timestamp - b.timestamp);

  if (format === 'json') {
    const data = sorted.map((r) => ({
      timestamp: r.timestamp,
      language: r.language,
      source: r.source,
      model: r.model,
      duration: r.duration,
      transcript: r.transcript,
      segments: r.segments || [],
    }));
    downloadFile(`all_transcripts_${Date.now()}.json`, JSON.stringify(data, null, 2), 'application/json');
    return;
  }

  if (format === 'srt' || format === 'vtt') {
    const lines = [];
    let index = 1;
    let offset = 0;
    sorted.forEach((r) => {
      const segs = r.segments || [];
      const duration = Math.max(
        Number(r.duration) || 0,
        ...segs.map((s) => Number(s.end) || 0)
      );
      if (!segs.length && r.transcript) {
        const fmt = format === 'vtt' ? toVttTime : formatSrtTime;
        lines.push(`${index}\n${fmt(offset)} --> ${fmt(offset + Math.max(1, duration))}\n${r.transcript}\n`);
        index += 1;
      } else {
        segs.forEach((s) => {
          const fmt = format === 'vtt' ? toVttTime : formatSrtTime;
          lines.push(
            `${index}\n${fmt(offset + (Number(s.start) || 0))} --> ${fmt(offset + (Number(s.end) || 0))}\n${s.text}\n`
          );
          index += 1;
        });
      }
      offset += Math.max(1, duration) + 1;
    });
    const header = format === 'vtt' ? 'WEBVTT\n\n' : '';
    downloadFile(
      `all_transcripts_${Date.now()}.${format}`,
      `\uFEFF${header}${lines.join('\n')}`,
      format === 'vtt' ? 'text/vtt;charset=utf-8' : 'text/plain;charset=utf-8'
    );
    return;
  }

  let content = '';
  sorted.forEach((r) => {
    content += `--- ${formatDateTime(r.timestamp, locale())} (${r.language}) [${r.source}] ---\n`;
    content += `${buildTxt(r)}\n\n`;
  });
  downloadFile(`all_transcripts_${Date.now()}.txt`, `\uFEFF${content}`, 'text/plain;charset=utf-8');
}

export async function deleteAll() {
  await deleteAllRecordings();
  currentPage = 1;
  await refreshHistory();
}

/** Wires the search box and toolbar. */
export function initHistory() {
  searchInputEl = $('searchInput');
  if (searchInputEl) {
    const run = debounce(() => {
      filters.query = searchInputEl.value.trim();
      currentPage = 1;
      refreshHistory();
    }, 220);
    searchInputEl.addEventListener('input', run);
  }

  const exportBtn = $('exportAllBtn');
  if (exportBtn) {
    exportBtn.addEventListener('click', () => exportAll('txt'));
  }

  const deleteAllBtn = $('deleteAllBtn');
  if (deleteAllBtn) {
    deleteAllBtn.addEventListener('click', async () => {
      if (!window.confirm(t('deleteAllConfirm'))) return;
      stopAllAudio();
      await deleteAll();
    });
  }

  refreshHistory();
}

export { renderSegmentList };
