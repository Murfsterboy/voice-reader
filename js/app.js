import { docs, audioCache } from './db.js';
import { importFile, importImages, isImage, chaptersFromText, ACCEPT } from './importers.js';
import { searchBooks, downloadBook } from './books.js';
import { buildSentences, paragraphsFromPlainText } from './text.js';
import { settings, ENGINE_LABELS, engineReady } from './settings.js';
import {
  createCloudProvider, getBrowserVoices, elevenlabs, ELEVEN_MODELS, OPENAI_VOICES, OPENAI_MODELS,
} from './engines.js';
import { BrowserPlayer, CloudPlayer } from './player.js';
import { segmentRange, rangeStatus, getJob, startJob, deleteRange, estimate } from './download.js';
import { applyDisplay } from './display.js';
import { OCR_LANGS } from './ocr.js';
import { addListening, markFinished, loadStats, summarize, fmtTime } from './stats.js';
import { buildBackup, restoreBackup, recordDeletion } from './backup.js';
import { findArticleUrl, fetchArticle } from './articles.js';
import * as drive from './sync.js';

const $ = (sel) => document.querySelector(sel);
const CHARS_PER_SEC = 15; // rough speaking speed at 1x, for "time left"

const state = {
  doc: null,
  player: null,
  spans: [],
  curSpan: null,
  lastUserScroll: 0,
  saveTimer: null,
  sleepTimer: null,
  sleepEnds: 0,
  sleepAt: null, // sentence index to stop at ("end of chapter")
  wakeLock: null,
  chapterIdx: -1,
  curPara: null,
  playState: 'paused',
  lastCounted: -1,
};

// ---------- Theme ----------
// (applied by display.js when it loads)

// ---------- Helpers ----------
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function hue(str) {
  let h = 0;
  for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
function fmtDuration(sec) {
  if (!isFinite(sec) || sec <= 0) return '';
  const m = Math.round(sec / 60);
  if (m < 1) return '<1 min left';
  if (m < 60) return `${m} min left`;
  return `${Math.floor(m / 60)} h ${m % 60} min left`;
}
function effectiveEngine(doc) {
  const wanted = doc?.engine || settings.get('defaultEngine');
  return engineReady(wanted) ? wanted : 'browser';
}

// ---------- Library ----------
async function renderLibrary() {
  const list = (await docs.all()).sort((a, b) => (b.openedAt || b.createdAt) - (a.openedAt || a.createdAt));
  const ul = $('#book-list');
  ul.innerHTML = '';
  $('#empty').hidden = list.length > 0;
  const finished = loadStats().finished;
  for (const d of list) {
    const pct = d.sentences.length ? Math.round((d.pos / Math.max(1, d.sentences.length - 1)) * 100) : 0;
    const engine = d.engine ? ENGINE_LABELS[d.engine] : 'Default voice';
    const li = document.createElement('li');
    li.className = 'book';
    li.innerHTML = `
      <div class="cover" style="background:hsl(${hue(d.title)} 45% 42%)">${esc(d.title.trim()[0] || '?').toUpperCase()}</div>
      <div class="meta">
        <div class="name">${esc(d.title)}${finished[d.id] ? ' <span class="tag">Finished</span>' : ''}${d.offlineAudio ? ' <span class="tag offline">Offline audio</span>' : ''}${getJob(d.id)?.state === 'running' ? ` <span class="tag">Downloading ${Math.round((getJob(d.id).done / Math.max(1, getJob(d.id).total)) * 100)}%</span>` : ''}</div>
        <div class="sub">${pct}% · ${engine} · ${fmtDuration(d.chars / CHARS_PER_SEC).replace(' left', '')}</div>
        <div class="bar"><i style="width:${pct}%"></i></div>
      </div>
      <button class="icon-btn del" aria-label="Delete ${esc(d.title)}">
        <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>
      </button>`;
    li.addEventListener('click', () => openDoc(d.id));
    li.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete “${d.title}”?`)) return;
      await docs.delete(d.id);
      recordDeletion(d.id);
      scheduleSync();
      renderLibrary();
    });
    ul.appendChild(li);
  }
}

async function addDoc(title, paragraphs, chapters = []) {
  const sentences = buildSentences(paragraphs);
  if (!sentences.length) throw new Error('No readable text found in this file.');
  // Chapters arrive as paragraph indices; store them as sentence indices.
  const seen = new Set();
  const chapterList = [];
  for (const c of chapters) {
    const i = sentences.findIndex((s) => s.p >= c.para);
    if (i < 0 || seen.has(i)) continue;
    seen.add(i);
    chapterList.push({ title: c.title, i });
  }
  chapterList.sort((a, b) => a.i - b.i);
  const doc = {
    id: uid(),
    title: title || 'Untitled',
    sentences,
    chars: sentences.reduce((n, s) => n + s.t.length + 1, 0),
    pos: 0,
    engine: null,
    chapters: chapterList,
    bookmarks: [],
    createdAt: Date.now(),
  };
  await docs.put(doc);
  return doc;
}

function setStatus(msg, error = false) {
  const status = $('#import-status');
  status.classList.toggle('error', error);
  status.textContent = msg;
}

$('#file-input').accept = ACCEPT;
$('#file-input').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files);
  e.target.value = '';
  // Several photos picked together are pages of one document.
  if (files.length > 1 && files.every(isImage)) return importScans(files);
  let last;
  let failed = false;
  for (const file of files) {
    setStatus(`Importing ${file.name}…`);
    try {
      const r = await importFile(file, (m) => setStatus(`${file.name}: ${m}`));
      last = await addDoc(r.title, r.paragraphs, r.chapters);
    } catch (err) {
      console.error(err);
      failed = true;
      setStatus(`${file.name}: ${err.message}`, true);
    }
  }
  if (!failed) setStatus('');
  await renderLibrary();
  if (files.length === 1 && last) openDoc(last.id);
});

async function importScans(files) {
  try {
    const r = await importImages(files, (m) => setStatus(m));
    const doc = await addDoc(r.title, r.paragraphs, r.chapters);
    setStatus('');
    await renderLibrary();
    openDoc(doc.id);
  } catch (err) {
    console.error(err);
    setStatus(err.message.includes('No readable text') ? 'No text was found in those photos. Try a sharper, well-lit photo taken straight on.' : err.message, true);
  }
}
$('#scan-input').addEventListener('change', (e) => {
  const files = Array.from(e.target.files);
  e.target.value = '';
  if (files.length) importScans(files);
});

// ---------- Web articles ----------
async function importArticle(url, title = '') {
  if ($('#library').hidden) history.back();
  setStatus('Fetching the article…');
  try {
    const a = await fetchArticle(url, (m) => setStatus(m));
    const doc = await addDoc(title || a.title, a.paragraphs, a.chapters);
    doc.sourceUrl = url;
    await docs.put(doc);
    setStatus('');
    await renderLibrary();
    openDoc(doc.id);
  } catch (e) {
    console.error(e);
    setStatus(e.message, true);
  }
}

// ---------- Free books ----------
const booksDialog = $('#books-dialog');
let booksLoaded = false;
$('#books-btn').addEventListener('click', () => {
  booksDialog.showModal();
  if (!booksLoaded) runBookSearch('');
});
$('#books-search').addEventListener('submit', (e) => {
  e.preventDefault();
  runBookSearch($('#books-q').value.trim());
});

async function runBookSearch(q) {
  const status = $('#books-status');
  const list = $('#books-list');
  status.classList.remove('error');
  status.textContent = q ? `Searching for “${q}”…` : 'Loading popular books…';
  list.innerHTML = '';
  try {
    const { results, source } = await searchBooks(q);
    booksLoaded = true;
    status.textContent = results.length
      ? `${q ? 'Results' : 'Most popular'} from ${source}`
      : `Nothing found for “${q}”. Try just the author’s surname or one word of the title.`;
    for (const b of results) {
      const li = document.createElement('li');
      li.innerHTML = `
        <div class="meta">
          <div class="name">${esc(b.title)}</div>
          <div class="sub">${esc(b.author)}</div>
          <div class="err" hidden></div>
        </div>
        <button class="btn small primary">Add</button>`;
      const btn = li.querySelector('button');
      btn.addEventListener('click', () => addFreeBook(b, li, btn));
      list.appendChild(li);
    }
  } catch (err) {
    status.classList.add('error');
    status.textContent = err.message;
  }
}

async function addFreeBook(book, li, btn) {
  const err = li.querySelector('.err');
  err.hidden = true;
  btn.disabled = true;
  const label = btn.textContent;
  try {
    const r = await downloadBook(book, (m) => (btn.textContent = m.replace(/…$/, '').split(' ')[0] + '…'));
    const doc = await addDoc(r.title, r.paragraphs, r.chapters);
    booksDialog.close();
    await renderLibrary();
    openDoc(doc.id);
  } catch (e) {
    err.hidden = false;
    err.innerHTML = esc(e.message) + (e.pageUrl ? ` <a href="${esc(e.pageUrl)}" target="_blank" rel="noopener">Get the file</a>` : '');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) e.target.closest('dialog').close();
});

$('#paste-btn').addEventListener('click', async () => {
  $('#paste-title').value = '';
  $('#paste-text').value = '';
  $('#paste-dialog').showModal();
  try {
    // Pre-fill from the clipboard when the browser allows it.
    const clip = await navigator.clipboard?.readText?.();
    if (clip && !$('#paste-text').value) $('#paste-text').value = clip;
  } catch {}
});
$('#paste-dialog').addEventListener('close', async () => {
  if ($('#paste-dialog').returnValue !== 'ok') return;
  const text = $('#paste-text').value;
  if (!text.trim()) return;
  const link = findArticleUrl(text);
  if (link) return importArticle(link, $('#paste-title').value.trim());
  const paragraphs = paragraphsFromPlainText(text);
  const title = $('#paste-title').value.trim() || paragraphs[0].slice(0, 60);
  const doc = await addDoc(title, paragraphs, chaptersFromText(paragraphs));
  await renderLibrary();
  openDoc(doc.id);
});

// ---------- Reader ----------
function renderText(doc) {
  const article = $('#text');
  article.innerHTML = '';
  state.spans = [];
  state.curPara = null;
  state.curSpan = null;
  let p = null;
  let lastP = -1;
  const chapterStarts = new Set((doc.chapters || []).map((c) => c.i));
  const frag = document.createDocumentFragment();
  doc.sentences.forEach((s, i) => {
    if (s.p !== lastP) {
      p = document.createElement('p');
      // A short paragraph that starts a chapter is its heading.
      if (chapterStarts.has(i) && s.t.length <= 120 && doc.sentences[i + 1]?.p !== s.p) p.className = 'heading';
      frag.appendChild(p);
      lastP = s.p;
    } else {
      p.appendChild(document.createTextNode(' '));
    }
    const span = document.createElement('span');
    span.className = 's';
    span.dataset.i = i;
    span.textContent = s.t;
    p.appendChild(span);
    state.spans.push(span);
  });
  article.appendChild(frag);
  markBookmarks();
}

function markBookmarks() {
  const marked = new Set((state.doc.bookmarks || []).map((b) => b.i));
  state.spans.forEach((span, i) => span.classList.toggle('bm', marked.has(i)));
  updateBookmarkButton();
}

function updateBookmarkButton() {
  const i = state.player?.index ?? state.doc?.pos;
  const on = !!state.doc?.bookmarks?.some((b) => b.i === i);
  $('#bookmark-btn').classList.toggle('on', on);
  $('#bookmark-btn').setAttribute('aria-label', on ? 'Edit bookmark' : 'Bookmark this sentence');
}

$('#text').addEventListener('click', (e) => {
  const span = e.target.closest('.s');
  if (!span || !state.player) return;
  if (getSelection().toString()) return; // don't jump while selecting text
  state.player.play(+span.dataset.i);
});

function highlight(i, scroll = true) {
  const span = state.spans[i];
  if (state.curSpan && state.curSpan !== span) {
    state.curSpan.classList.remove('cur');
    if (state.curSpan.firstElementChild) state.curSpan.textContent = state.doc.sentences[+state.curSpan.dataset.i].t;
  }
  if (!span) return;
  span.classList.add('cur');
  state.curSpan = span;
  const para = span.parentElement;
  if (state.curPara !== para) {
    state.curPara?.classList.remove('cur-p');
    para.classList.add('cur-p');
    state.curPara = para;
  }
  if (scroll && Date.now() - state.lastUserScroll > 4000) {
    const r = span.getBoundingClientRect();
    const footer = $('.player').getBoundingClientRect().top;
    if (r.top < 70 || r.bottom > footer - 20) span.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  updateProgress(i);
}

function highlightWord(i, start, end) {
  const span = state.spans[i];
  if (!span) return;
  const t = state.doc.sentences[i].t;
  span.innerHTML = `${esc(t.slice(0, start))}<mark>${esc(t.slice(start, end))}</mark>${esc(t.slice(end))}`;
}

['wheel', 'touchmove'].forEach((ev) =>
  window.addEventListener(ev, () => (state.lastUserScroll = Date.now()), { passive: true })
);

function updateProgress(i) {
  const doc = state.doc;
  const n = doc.sentences.length;
  $('#progress').max = Math.max(0, n - 1);
  $('#progress').value = i;
  $('#pos-label').textContent = `${Math.round((i / Math.max(1, n - 1)) * 100)}%`;
  let remaining = 0;
  for (let k = i; k < n; k++) remaining += doc.sentences[k].t.length + 1;
  $('#time-left').textContent = fmtDuration(remaining / (CHARS_PER_SEC * settings.get('rate')));
  doc.pos = i;
  updateChapter(i);
  updateBookmarkButton();
  if (state.sleepAt !== null && i >= state.sleepAt && state.player?.playing) {
    state.player.pause();
    clearSleep();
  }
  scheduleSave();
}

function chapterAt(i) {
  const ch = state.doc?.chapters || [];
  let k = -1;
  for (let j = 0; j < ch.length && ch[j].i <= i; j++) k = j;
  return k;
}

function updateChapter(i) {
  const k = chapterAt(i);
  if (k === state.chapterIdx) return;
  state.chapterIdx = k;
  const ch = state.doc.chapters || [];
  $('#chapter-label').textContent = k >= 0 ? ch[k].title : '';
  if ('mediaSession' in navigator && navigator.mediaSession.metadata) {
    navigator.mediaSession.metadata.album = k >= 0 ? ch[k].title : '';
  }
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveDoc, 1500);
}
function saveDoc() {
  clearTimeout(state.saveTimer);
  if (!state.doc) return Promise.resolve();
  state.doc.updatedAt = Date.now();
  scheduleSync();
  return docs.put(state.doc).catch(console.error);
}

// ---------- Listening stats ----------
// Counts seconds only while the state is 'playing'. A single gap is capped at 30 s so
// a suspended device doesn't add hours.
const listen = { last: 0, timer: null };
function flushListening() {
  if (!listen.last) return;
  const now = Date.now();
  const sec = Math.min(30, (now - listen.last) / 1000);
  listen.last = now;
  if (sec > 0 && state.doc) addListening(state.doc.id, state.doc.title, { sec });
}
function startListening() {
  if (listen.last) return;
  listen.last = Date.now();
  listen.timer = setInterval(flushListening, 5000);
}
function stopListening() {
  flushListening();
  listen.last = 0;
  clearInterval(listen.timer);
}
function countSentence(i) {
  if (state.playState !== 'playing' || i === state.lastCounted || !state.doc) return;
  state.lastCounted = i;
  addListening(state.doc.id, state.doc.title, { sentences: 1, chars: state.doc.sentences[i].t.length });
}

function setPlayState(s, msg = '') {
  state.playState = s;
  if (s === 'playing') startListening();
  else stopListening();
  if (s === 'ended' && state.doc) {
    markFinished(state.doc.id, state.doc.title);
    state.lastCounted = -1;
  }
  $('#play').dataset.state = s;
  $('#play').setAttribute('aria-label', s === 'playing' ? 'Pause' : 'Play');
  $('#player-msg').textContent = s === 'error' ? msg : '';
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = s === 'playing' || s === 'loading' ? 'playing' : 'paused';
  }
  if (s === 'playing' || s === 'loading') keepAwake();
  else releaseWake();
  if (s === 'paused' || s === 'ended') saveDoc();
}

async function makePlayer() {
  state.player?.destroy();
  const doc = state.doc;
  const engine = effectiveEngine(doc);
  const cb = {
    onSentence: (i) => {
      highlight(i);
      countSentence(i);
    },
    onWord: (i, a, b) => highlightWord(i, a, b),
    onState: setPlayState,
  };
  const rate = settings.get('rate');
  const vs = await voiceSetup(engine);
  state.engine = engine;
  state.voices = vs;
  if (engine === 'browser') {
    state.player = new BrowserPlayer(doc.sentences, cb, { ...vs, rate });
  } else {
    state.player = new CloudPlayer(doc.sentences, cb, { ...vs, rate, chapters: doc.chapters });
  }
  state.player.index = doc.pos;
  updateDlButton();
  setPlayState('paused');
  const wanted = doc.engine || settings.get('defaultEngine');
  if (wanted !== engine) {
    $('#player-msg').textContent = `${ENGINE_LABELS[wanted]} isn’t set up yet, so the device voice is used. Add a key in Settings.`;
  }
}

// Voices for an engine, including the optional second voice for dialogue.
async function voiceSetup(engine, { forceDialogue = false } = {}) {
  const s = settings.all();
  const wantDialogue = forceDialogue || s.dialogueVoices;
  if (engine === 'browser') {
    const all = await getBrowserVoices();
    const n = all.find((v) => v.voiceURI === s.browserVoice) || null;
    const d = all.find((v) => v.voiceURI === s.browserVoice2) || null;
    const dialogue = wantDialogue && !!d && d !== n;
    return { voices: { n, d: dialogue ? d : n }, dialogue };
  }
  const first = engine === 'elevenlabs' ? s.elevenVoice : s.openaiVoice;
  const second = engine === 'elevenlabs' ? s.elevenVoice2 : s.openaiVoice2;
  const dialogue = wantDialogue && !!second && second !== first;
  const n = createCloudProvider(engine);
  return { providers: { n, d: dialogue ? createCloudProvider(engine, { voice: second }) : n }, dialogue };
}

function fillEngineSelect() {
  const sel = $('#book-engine');
  const def = settings.get('defaultEngine');
  sel.innerHTML = `<option value="">Default: ${ENGINE_LABELS[def]}</option>` +
    Object.entries(ENGINE_LABELS)
      .map(([k, v]) => `<option value="${k}">${v}${engineReady(k) ? '' : ' (not set up)'}</option>`)
      .join('');
  sel.value = state.doc?.engine || '';
}

$('#book-engine').addEventListener('change', async (e) => {
  const wasPlaying = state.player?.playing;
  state.player?.destroy();
  state.doc.engine = e.target.value || null;
  saveDoc();
  await makePlayer();
  if (wasPlaying) state.player.play(state.doc.pos);
});

async function openDoc(id) {
  const doc = await docs.get(id);
  if (!doc) return;
  doc.openedAt = Date.now();
  doc.chapters ||= [];
  doc.bookmarks ||= [];
  state.doc = doc;
  state.chapterIdx = -2;
  state.lastCounted = -1;
  history.pushState({ doc: id }, '', '#' + id);
  const token = (state.openToken = (state.openToken || 0) + 1);
  $('#reader-title').textContent = doc.title;
  renderText(doc);
  fillEngineSelect();
  $('#rate-label').textContent = settings.get('rate') + '×';
  // Show the reader only once its player is ready, so every button works at once.
  await makePlayer();
  if (token !== state.openToken || location.hash !== '#' + id) {
    // Back was pressed (or another document opened) while loading.
    if (token === state.openToken) {
      state.player?.destroy();
      state.player = null;
      state.doc = null;
    }
    return;
  }
  $('#library').hidden = true;
  $('#reader').hidden = false;
  document.title = doc.title + ' · Voice Reader';
  state.lastUserScroll = 0;
  highlight(doc.pos);
  requestAnimationFrame(() => state.spans[doc.pos]?.scrollIntoView({ block: 'center' }));
  setMediaSession(doc);
}

function closeReader() {
  stopListening();
  saveDoc();
  state.player?.destroy();
  state.player = null;
  state.doc = null;
  state.curSpan = null;
  clearSleep();
  releaseWake();
  $('#reader').hidden = true;
  $('#library').hidden = false;
  document.title = 'Voice Reader';
  renderLibrary();
}

$('#back').addEventListener('click', () => history.back());
window.addEventListener('popstate', () => {
  if (!$('#reader').hidden) closeReader();
});

// ---------- Controls ----------
$('#play').addEventListener('click', () => state.player?.toggle());
$('#prev').addEventListener('click', () => state.player?.seek(state.player.index - 1));
$('#next').addEventListener('click', () => state.player?.seek(state.player.index + 1));
$('#progress').addEventListener('input', (e) => {
  state.lastUserScroll = 0;
  const i = +e.target.value;
  if (state.player?.playing) {
    highlight(i);
  } else {
    state.player.seek(i);
  }
});
$('#progress').addEventListener('change', (e) => state.player?.playing && state.player.seek(+e.target.value));

document.addEventListener('keydown', (e) => {
  if ($('#reader').hidden || e.target.closest('input, textarea, select, dialog')) return;
  if (e.code === 'Space') { e.preventDefault(); state.player?.toggle(); }
  if (e.code === 'ArrowRight') state.player?.seek(state.player.index + 1);
  if (e.code === 'ArrowLeft') state.player?.seek(state.player.index - 1);
});

function openSheet(title, options, current, onPick) {
  $('#sheet-title').textContent = title;
  const box = $('#sheet-options');
  box.innerHTML = '';
  for (const [value, label] of options) {
    const b = document.createElement('button');
    b.textContent = label;
    b.value = String(value);
    if (value === current) b.className = 'on';
    b.addEventListener('click', () => onPick(value));
    box.appendChild(b);
  }
  $('#sheet').showModal();
}

const RATES = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
$('#rate-btn').addEventListener('click', () =>
  openSheet('Speed', RATES.map((r) => [r, r + '×']), settings.get('rate'), (r) => {
    settings.set({ rate: r });
    $('#rate-label').textContent = r + '×';
    state.player?.setRate(r);
    if (state.doc) updateProgress(state.player.index);
  })
);

$('#sleep-btn').addEventListener('click', () =>
  openSheet('Sleep timer',
    [[0, 'Off'], ...(state.doc?.chapters?.length ? [['ch', 'End of chapter']] : []), [5, '5 min'], [15, '15 min'], [30, '30 min'], [45, '45 min'], [60, '60 min'], [90, '90 min']],
    state.sleepAt !== null ? 'ch' : state.sleepEnds ? -1 : 0,
    (m) => {
      clearSleep();
      if (!m) return;
      if (m === 'ch') {
        const ch = state.doc.chapters;
        const k = chapterAt(state.player.index);
        state.sleepAt = ch[k + 1]?.i ?? state.doc.sentences.length;
        $('#sleep-label').textContent = 'Chapter';
        return;
      }
      state.sleepEnds = Date.now() + m * 60000;
      state.sleepTimer = setInterval(tickSleep, 1000);
      tickSleep();
    })
);
function tickSleep() {
  const left = state.sleepEnds - Date.now();
  if (left <= 0) {
    state.player?.playing && state.player.pause();
    clearSleep();
    return;
  }
  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);
  $('#sleep-label').textContent = `${m}:${String(s).padStart(2, '0')}`;
}
function clearSleep() {
  clearInterval(state.sleepTimer);
  state.sleepEnds = 0;
  state.sleepAt = null;
  $('#sleep-label').textContent = 'Off';
}

// ---------- Display options ----------
function syncDisplayPanel() {
  for (const seg of document.querySelectorAll('#font-pop .seg')) {
    const cur = String(settings.get(seg.dataset.key));
    for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === cur));
  }
  $('#font-size-label').textContent = settings.get('fontSize') + 'px';
  $('#focus-toggle').setAttribute('aria-checked', String(!!settings.get('focusMode')));
}
$('#font-btn').addEventListener('click', () => {
  syncDisplayPanel();
  $('#font-pop').hidden = !$('#font-pop').hidden;
});
$('#font-pop').addEventListener('click', (e) => {
  const size = e.target.closest('[data-size]');
  if (size) {
    settings.set({ fontSize: Math.min(40, Math.max(14, settings.get('fontSize') + +size.dataset.size)) });
  } else if (e.target.closest('#focus-toggle')) {
    settings.set({ focusMode: !settings.get('focusMode') });
  } else {
    const b = e.target.closest('.seg button');
    if (!b) return;
    const key = b.parentElement.dataset.key;
    settings.set({ [key]: key === 'lineSpacing' ? +b.dataset.v : b.dataset.v });
  }
  applyDisplay();
  syncDisplayPanel();
  state.curSpan?.scrollIntoView({ block: 'center' }); // layout changed: keep the current sentence in view
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#font-pop, #font-btn')) $('#font-pop').hidden = true;
});

// ---------- Lock screen / headset controls ----------
function setMediaSession(doc) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: doc.title,
    artist: 'Voice Reader',
    artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
  const h = {
    play: () => state.player?.play(state.player.index),
    pause: () => state.player?.pause(),
    previoustrack: () => state.player?.seek(state.player.index - 1),
    nexttrack: () => state.player?.seek(state.player.index + 1),
    seekbackward: () => state.player?.seek(state.player.index - 3),
    seekforward: () => state.player?.seek(state.player.index + 3),
  };
  for (const [k, fn] of Object.entries(h)) {
    try { navigator.mediaSession.setActionHandler(k, fn); } catch {}
  }
}

// Device voices stop when the screen turns off on Android, so keep it on while reading.
async function keepAwake() {
  if (state.wakeLock || !('wakeLock' in navigator) || effectiveEngine(state.doc) !== 'browser') return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => (state.wakeLock = null));
  } catch {}
}
function releaseWake() {
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushListening();
    saveDoc();
  }
  else if (state.player?.playing) keepAwake();
});

// ---------- Contents & bookmarks ----------
const panel = $('#panel');

function pct(i) {
  return Math.round((i / Math.max(1, state.doc.sentences.length - 1)) * 100) + '%';
}

function jumpTo(i) {
  state.lastUserScroll = 0;
  state.player.seek(i);
  if (!state.player.playing) highlight(i);
  state.spans[i]?.scrollIntoView({ block: 'center' });
}

function showTab(name) {
  for (const b of panel.querySelectorAll('[role=tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  $('#tab-contents').hidden = name !== 'contents';
  $('#tab-bookmarks').hidden = name !== 'bookmarks';
}
panel.querySelector('.tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) showTab(tab.dataset.tab);
});

function renderPanel() {
  const doc = state.doc;
  const cur = chapterAt(state.player.index);
  const ol = $('#chapter-list');
  ol.innerHTML = '';
  $('#no-chapters').hidden = doc.chapters.length > 0;
  doc.chapters.forEach((c, k) => {
    const li = document.createElement('li');
    if (k === cur) li.className = 'on';
    li.innerHTML = `<span>${esc(c.title)}</span><span class="pct">${pct(c.i)}</span>`;
    li.addEventListener('click', () => {
      panel.close();
      jumpTo(c.i);
    });
    ol.appendChild(li);
  });

  const ul = $('#bookmark-list');
  ul.innerHTML = '';
  const bms = [...doc.bookmarks].sort((a, b) => a.i - b.i);
  $('#no-bookmarks').hidden = bms.length > 0;
  $('#copy-notes').hidden = bms.length === 0;
  for (const b of bms) {
    const k = chapterAt(b.i);
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="q">“${esc(doc.sentences[b.i]?.t || '')}”</div>
      ${b.note ? `<div class="note">${esc(b.note)}</div>` : ''}
      <div class="row"><span class="sub">${k >= 0 ? esc(doc.chapters[k].title) + ' · ' : ''}${pct(b.i)}</span>
      <button class="btn small" data-edit>${b.note ? 'Edit note' : 'Add note'}</button></div>`;
    li.addEventListener('click', (e) => {
      panel.close();
      if (e.target.closest('[data-edit]')) return editBookmark(b.i);
      jumpTo(b.i);
    });
    ul.appendChild(li);
  }
}

$('#contents-btn').addEventListener('click', () => {
  renderPanel();
  showTab(state.doc.chapters.length || !state.doc.bookmarks.length ? 'contents' : 'bookmarks');
  panel.showModal();
  panel.querySelector('#chapter-list li.on')?.scrollIntoView({ block: 'center' });
});

$('#bookmark-btn').addEventListener('click', () => state.player && editBookmark(state.player.index));

let editingIndex = null;
function editBookmark(i) {
  const existing = state.doc.bookmarks.find((b) => b.i === i);
  editingIndex = i;
  $('#bm-title').textContent = existing ? 'Edit bookmark' : 'Add bookmark';
  $('#bm-quote').textContent = state.doc.sentences[i].t;
  $('#bm-note').value = existing?.note || '';
  $('#bm-delete').hidden = !existing;
  $('#bm-dialog').showModal();
}

$('#bm-dialog').addEventListener('close', () => {
  const action = $('#bm-dialog').returnValue;
  const i = editingIndex;
  if (i === null || !state.doc) return;
  const list = state.doc.bookmarks;
  const at = list.findIndex((b) => b.i === i);
  if (action === 'save') {
    const note = $('#bm-note').value.trim();
    if (at >= 0) list[at].note = note;
    else list.push({ i, note, createdAt: Date.now() });
  } else if (action === 'delete' && at >= 0) {
    list.splice(at, 1);
  } else {
    return;
  }
  markBookmarks();
  saveDoc();
});

$('#copy-notes').addEventListener('click', async () => {
  const doc = state.doc;
  const lines = [doc.title, ''];
  for (const b of [...doc.bookmarks].sort((a, c) => a.i - c.i)) {
    const k = chapterAt(b.i);
    lines.push(`${k >= 0 ? doc.chapters[k].title + ' · ' : ''}${pct(b.i)}`);
    lines.push(`“${doc.sentences[b.i].t}”`);
    if (b.note) lines.push(b.note);
    lines.push('');
  }
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    $('#copy-notes').textContent = 'Copied!';
  } catch {
    $('#copy-notes').textContent = 'Couldn’t copy';
  }
  setTimeout(() => ($('#copy-notes').textContent = 'Copy all notes'), 2000);
});

// ---------- Download audio ----------
const dlDialog = $('#dl-dialog');
let dlRangeName = 'all';

const voiceKey = () => (state.voices?.providers ? `${state.voices.providers.n.cacheId}#${state.voices.providers.d.cacheId}` : '');

function updateDlButton() {
  const btn = $('#dl-btn');
  const job = state.doc && getJob(state.doc.id);
  btn.classList.toggle('busy', job?.state === 'running');
  btn.classList.toggle('ready', !!state.doc?.offlineAudio && state.doc.offlineAudio === voiceKey());
}

function dlSentenceRange() {
  const n = state.doc.sentences.length;
  const i = state.player.index;
  if (dlRangeName === 'rest') return [i, n];
  if (dlRangeName === 'chapter') {
    const ch = state.doc.chapters;
    const k = chapterAt(i);
    return [k >= 0 ? ch[k].i : 0, ch[k + 1]?.i ?? n];
  }
  return [0, n];
}

const fmtMB = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB');

async function refreshDl() {
  const doc = state.doc;
  if (!doc || !dlDialog.open) return;
  const engine = state.engine;
  if (engine === 'browser') {
    $('#dl-cloud').hidden = true;
    $('#dl-voice').textContent = 'This document uses your device voice, which already works offline, so there’s nothing to download. Downloading is for ElevenLabs and OpenAI voices.';
    return;
  }
  $('#dl-cloud').hidden = false;
  const s = settings.all();
  const mainName = engine === 'elevenlabs' ? s.elevenVoiceName || 'ElevenLabs voice' : s.openaiVoice;
  const dlgName = engine === 'elevenlabs' ? s.elevenVoice2Name : s.openaiVoice2;
  $('#dl-voice').textContent = `${ENGINE_LABELS[engine]} · ${mainName}${state.voices.dialogue ? ` · dialogue: ${dlgName}` : ''}`;
  for (const b of $('#dl-range').children) {
    b.setAttribute('aria-pressed', String(b.dataset.range === dlRangeName));
    if (b.dataset.range === 'chapter') b.hidden = !doc.chapters.length;
  }

  const plan = state.player.plan;
  const providers = state.voices.providers;
  const [from, to] = dlSentenceRange();
  const [k0, k1] = segmentRange(plan, from, to);
  const job = getJob(doc.id);
  const running = job?.state === 'running';
  const st = await rangeStatus(plan, providers, k0, k1);
  if (state.doc !== doc || !dlDialog.open) return;
  const pctDone = st.total ? Math.round((st.done / st.total) * 100) : 100;
  $('#dl-bar').style.width = pctDone + '%';
  const left = st.totalChars - st.doneChars;
  $('#dl-status').textContent = running
    ? `Downloading… ${st.done} of ${st.total} parts (${pctDone}%)`
    : st.done === st.total
      ? `All downloaded ✓ — ${st.total} part${st.total === 1 ? '' : 's'} on this device`
      : `${st.done} of ${st.total} parts on this device (${pctDone}%)`;
  $('#dl-error').textContent = job?.state === 'error' ? job.error : '';

  if (left > 0) {
    const e = estimate(engine, engine === 'openai' ? s.openaiModel : s.elevenModel, left);
    let line = `Still to download: ${left.toLocaleString()} characters · about ${fmtDuration(e.sec).replace(' left', '')} of audio · about ${fmtMB(e.bytes)}`;
    line += engine === 'openai' ? ` · ${e.cost} on your OpenAI account` : ' · counts against your ElevenLabs character quota';
    $('#dl-estimate').textContent = line + '.';
    if (engine === 'elevenlabs' && s.elevenKey) {
      elevenlabs.usage(s.elevenKey).then((u) => {
        if (!dlDialog.open) return;
        const remaining = Math.max(0, u.limit - u.used);
        $('#dl-estimate').textContent = line + ` (${remaining.toLocaleString()} left this month).` +
          (remaining < left ? ' That’s not enough for all of it; it will stop when your quota runs out.' : '');
      }).catch(() => {});
    }
    navigator.storage?.estimate?.().then(({ quota, usage }) => {
      if (dlDialog.open && quota && quota - usage < e.bytes * 1.2) {
        $('#dl-error').textContent = `Your device may not have enough free space for this (about ${fmtMB(quota - usage)} available to the app).`;
      }
    }).catch(() => {});
  } else {
    $('#dl-estimate').textContent = 'This part of the book will play offline, at no further cost.';
  }

  $('#dl-start').textContent = running ? 'Stop' : st.done === st.total ? 'Downloaded' : st.done ? 'Download the rest' : 'Download';
  $('#dl-start').disabled = !running && st.done === st.total;
  $('#dl-delete').disabled = running || st.done === 0;

  // Remember whole-book downloads for the library's "Offline audio" tag.
  if (!running && dlRangeName === 'all') {
    const complete = st.done === st.total ? voiceKey() : null;
    if ((doc.offlineAudio || null) !== complete) {
      doc.offlineAudio = complete;
      saveDoc();
    }
  }
  updateDlButton();
}

$('#dl-btn').addEventListener('click', () => {
  dlRangeName = 'all';
  dlDialog.showModal();
  refreshDl();
});
$('#dl-range').addEventListener('click', (e) => {
  const b = e.target.closest('[data-range]');
  if (!b) return;
  dlRangeName = b.dataset.range;
  refreshDl();
});

let dlRefreshTimer = null;
$('#dl-start').addEventListener('click', () => {
  const doc = state.doc;
  const job = getJob(doc.id);
  if (job?.state === 'running') {
    job.cancel();
    return;
  }
  const plan = state.player.plan;
  const providers = state.voices.providers;
  const key = voiceKey();
  const whole = dlRangeName === 'all';
  const [k0, k1] = segmentRange(plan, ...dlSentenceRange());
  $('#dl-error').textContent = '';
  startJob(doc.id, {
    plan, providers, k0, k1,
    onUpdate: async (j) => {
      if (state.doc?.id === doc.id) {
        updateDlButton();
        // Throttle the cache scan while parts are arriving.
        if (j.state !== 'running') refreshDl();
        else if (!dlRefreshTimer) dlRefreshTimer = setTimeout(() => { dlRefreshTimer = null; refreshDl(); }, 700);
      }
      if ($('#library').hidden === false) renderLibrary();
      if (j.state === 'done' && whole) {
        const d = await docs.get(doc.id);
        if (d) {
          d.offlineAudio = key;
          await docs.put(d);
          if (state.doc?.id === doc.id) state.doc.offlineAudio = key;
          if (!$('#library').hidden) renderLibrary();
        }
      }
    },
  });
  refreshDl();
});

$('#dl-delete').addEventListener('click', async () => {
  if (!confirm('Delete the downloaded audio for this part of the book? You’d pay again to re-download it.')) return;
  const [k0, k1] = segmentRange(state.player.plan, ...dlSentenceRange());
  await deleteRange(state.player.plan, state.voices.providers, k0, k1);
  state.doc.offlineAudio = null;
  saveDoc();
  refreshDl();
});

// ---------- Google Drive sync ----------
let syncTimer = null;
let lastSyncError = '';

function updateSyncButton(busy = false) {
  const btn = $('#sync-btn');
  btn.hidden = !drive.isConfigured();
  btn.classList.toggle('busy', busy);
  btn.classList.toggle('ok', !busy && drive.hasToken() && !lastSyncError);
  btn.classList.toggle('attention', !busy && (!!lastSyncError || (settings.get('driveConnected') && !drive.hasToken())));
  const last = settings.get('lastSync');
  btn.title = lastSyncError || (last ? `Synced ${new Date(last).toLocaleString()}. Tap to sync now.` : 'Sync with Google Drive');
}

function showDriveStatus(msg) {
  const el = $('#s-drive-msg');
  if (!el) return;
  const last = settings.get('lastSync');
  el.classList.toggle('error', !!lastSyncError && !msg);
  el.textContent = msg || lastSyncError || (drive.hasToken()
    ? `Connected. ${last ? 'Last synced ' + new Date(last).toLocaleString() + '.' : ''}`
    : settings.get('driveConnected') ? 'Tap “Connect & sync now” to sign in again for this session.' : 'Not connected.');
}

// Automatic sync after changes, once signed in for this session.
function scheduleSync(delay = 15000) {
  if (!drive.hasToken() || !settings.get('driveAutoSync')) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync(false), delay);
}

async function runSync(interactive) {
  clearTimeout(syncTimer);
  updateSyncButton(true);
  try {
    const r = await drive.syncNow({
      interactive,
      // Write the open document first so its latest place and bookmarks are included.
      beforeUpload: async () => {
        if (!state.doc) return;
        const fresh = await docs.get(state.doc.id);
        if (!fresh) return closeReaderAfterRemoteDelete();
        const marks = new Map(fresh.bookmarks.map((b) => [b.i, b]));
        for (const b of state.doc.bookmarks) if (!marks.has(b.i) || (b.note || '').length > (marks.get(b.i).note || '').length) marks.set(b.i, b);
        state.doc.bookmarks = [...marks.values()].sort((a, b) => a.i - b.i);
        await docs.put(state.doc);
        markBookmarks();
      },
    });
    lastSyncError = '';
    const parts = [];
    if (r.added) parts.push(`${r.added} new`);
    if (r.updated) parts.push(`${r.updated} updated`);
    if (r.removed) parts.push(`${r.removed} removed`);
    showDriveStatus(`Synced just now${parts.length ? ' — ' + parts.join(', ') : ''}.`);
    if (!$('#library').hidden) {
      if ($('#import-status').classList.contains('error')) setStatus('');
      renderLibrary();
    }
    return r;
  } catch (e) {
    console.warn('Sync failed', e);
    lastSyncError = e.message;
    showDriveStatus();
    if (interactive && !$('#library').hidden) setStatus(e.message, true);
  } finally {
    updateSyncButton(false);
  }
}

// Another device deleted the open document: close it without saving it back.
function closeReaderAfterRemoteDelete() {
  if ($('#reader').hidden || !state.doc) return;
  stopListening();
  state.player?.destroy();
  state.doc = null;
  history.back();
}

$('#sync-btn').addEventListener('click', () => runSync(true));
$('#s-drive-sync').addEventListener('click', async () => {
  readSettings();
  if (!drive.isConfigured()) return showDriveStatus('Add your Google client ID first; the README explains how to get one.');
  showDriveStatus('Syncing…');
  await runSync(true);
  updateSyncButton();
});
$('#s-drive-disconnect').addEventListener('click', () => {
  drive.disconnect();
  lastSyncError = '';
  showDriveStatus('Disconnected. Your Drive copy is kept; connect again any time.');
  updateSyncButton();
});
setInterval(() => scheduleSync(0), 10 * 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && drive.hasToken() && settings.get('driveAutoSync')) runSync(false);
});
updateSyncButton();

// ---------- Settings ----------
const sd = $('#settings-dialog');

async function fillSettings() {
  const s = settings.all();
  $('#s-default-engine').innerHTML = Object.entries(ENGINE_LABELS)
    .map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  $('#s-default-engine').value = s.defaultEngine;

  const voices = await getBrowserVoices();
  const lang = (navigator.language || 'en').slice(0, 2);
  const sorted = [...voices].sort((a, b) =>
    (b.lang.startsWith(lang) - a.lang.startsWith(lang)) || a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name));
  $('#s-browser-voice').innerHTML = `<option value="">System default</option>` +
    sorted.map((v) => `<option value="${esc(v.voiceURI)}">${esc(v.name)} (${v.lang})${v.localService ? '' : ' · online'}</option>`).join('');
  $('#s-browser-voice').value = s.browserVoice;
  $('#s-browser-voice2').innerHTML = $('#s-browser-voice').innerHTML.replace('System default', 'Choose a voice');
  $('#s-browser-voice2').value = s.browserVoice2;
  $('#s-dialogue').checked = s.dialogueVoices;
  $('#s-eleven-voice2').innerHTML = s.elevenVoice2
    ? `<option value="${esc(s.elevenVoice2)}">${esc(s.elevenVoice2Name || s.elevenVoice2)}</option>`
    : `<option value="">Load voices first</option>`;

  $('#s-eleven-key').value = s.elevenKey;
  $('#s-eleven-voice').innerHTML = s.elevenVoice
    ? `<option value="${esc(s.elevenVoice)}">${esc(s.elevenVoiceName || s.elevenVoice)}</option>`
    : `<option value="">Load voices first</option>`;
  $('#s-eleven-model').innerHTML = ELEVEN_MODELS.map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  $('#s-eleven-model').value = s.elevenModel;

  $('#s-openai-key').value = s.openaiKey;
  $('#s-openai-voice').innerHTML = OPENAI_VOICES.map((v) => `<option>${v}</option>`).join('');
  $('#s-openai-voice').value = s.openaiVoice;
  $('#s-openai-voice2').innerHTML = OPENAI_VOICES.map((v) => `<option>${v}</option>`).join('');
  $('#s-openai-voice2').value = s.openaiVoice2;
  $('#s-openai-model').innerHTML = OPENAI_MODELS.map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  $('#s-openai-model').value = s.openaiModel;
  $('#s-openai-instructions').value = s.openaiInstructions;

  const langOpts = OCR_LANGS.map(([c, n]) => `<option value="${c}">${n}</option>`).join('');
  $('#s-ocr-1').innerHTML = langOpts;
  $('#s-ocr-2').innerHTML = `<option value="">None</option>` + langOpts;
  const [l1 = 'eng', l2 = ''] = String(s.ocrLangs || 'eng').split('+');
  $('#s-ocr-1').value = l1;
  $('#s-ocr-2').value = l2;

  $('#s-cache').checked = s.cacheAudio;
  $('#s-drive-client').value = s.driveClientId;
  $('#s-drive-auto').checked = s.driveAutoSync;
  $('#s-article-helper').value = s.articleHelper;
  showDriveStatus();
  $('#s-msg').textContent = '';
  $('#s-backup-msg').textContent = '';
  audioCache.count().then((n) => ($('#s-cache-count').textContent = `${n} clip${n === 1 ? '' : 's'} saved`));
}

function readSettings() {
  const ev = $('#s-eleven-voice');
  const ev2 = $('#s-eleven-voice2');
  settings.set({
    dialogueVoices: $('#s-dialogue').checked,
    browserVoice2: $('#s-browser-voice2').value,
    elevenVoice2: ev2.value,
    elevenVoice2Name: ev2.selectedOptions[0]?.dataset.name || ev2.selectedOptions[0]?.textContent || '',
    openaiVoice2: $('#s-openai-voice2').value,
    defaultEngine: $('#s-default-engine').value,
    browserVoice: $('#s-browser-voice').value,
    elevenKey: $('#s-eleven-key').value.trim(),
    elevenVoice: ev.value,
    elevenVoiceName: ev.selectedOptions[0]?.dataset.name || ev.selectedOptions[0]?.textContent || '',
    elevenModel: $('#s-eleven-model').value,
    openaiKey: $('#s-openai-key').value.trim(),
    openaiVoice: $('#s-openai-voice').value,
    openaiModel: $('#s-openai-model').value,
    openaiInstructions: $('#s-openai-instructions').value,
    cacheAudio: $('#s-cache').checked,
    driveClientId: $('#s-drive-client').value.trim(),
    driveAutoSync: $('#s-drive-auto').checked,
    articleHelper: $('#s-article-helper').value.trim().replace(/\/$/, ''),
    ocrLangs: [...new Set([$('#s-ocr-1').value, $('#s-ocr-2').value].filter(Boolean))].join('+') || 'eng',
  });
}

$('#open-settings').addEventListener('click', async () => {
  await fillSettings();
  sd.showModal();
});
sd.addEventListener('change', readSettings);
sd.addEventListener('close', () => {
  readSettings();
  updateSyncButton();
  renderLibrary();
});

$('#s-eleven-load').addEventListener('click', async () => {
  const key = $('#s-eleven-key').value.trim();
  const msg = $('#s-msg');
  msg.textContent = '';
  if (!key) return (msg.textContent = 'Enter your ElevenLabs API key first.');
  $('#s-eleven-load').disabled = true;
  try {
    const voices = await elevenlabs.listVoices(key);
    const keep = settings.get('elevenVoice');
    $('#s-eleven-voice').innerHTML = voices
      .map((v) => `<option value="${esc(v.id)}" data-name="${esc(v.name)}">${esc(v.name)}${v.detail ? ' — ' + esc(v.detail) : ''}</option>`)
      .join('');
    if (voices.some((v) => v.id === keep)) $('#s-eleven-voice').value = keep;
    const keep2 = settings.get('elevenVoice2');
    $('#s-eleven-voice2').innerHTML = `<option value="">Choose a voice</option>` + $('#s-eleven-voice').innerHTML;
    $('#s-eleven-voice2').value = voices.some((v) => v.id === keep2) ? keep2 : '';
    readSettings();
    elevenlabs.usage(key).then((u) => {
      $('#s-eleven-usage').textContent = `${u.used.toLocaleString()} / ${u.limit.toLocaleString()} characters used this month (${u.tier})`;
    }).catch(() => {});
  } catch (e) {
    msg.textContent = e.message;
  } finally {
    $('#s-eleven-load').disabled = false;
  }
});

$('#s-clear-cache').addEventListener('click', async () => {
  await audioCache.clear();
  $('#s-cache-count').textContent = '0 clips saved';
});

let previewPlayer = null;
sd.addEventListener('click', async (e) => {
  let engine = e.target.dataset?.preview;
  if (!engine) return;
  const isDialogue = engine === 'dialogue';
  if (isDialogue) engine = settings.get('defaultEngine');
  readSettings();
  previewPlayer?.destroy();
  const msg = $('#s-msg');
  msg.textContent = '';
  if (!engineReady(engine)) {
    msg.textContent = engine === 'elevenlabs' ? 'Add your API key and pick a voice first.' : 'Add your API key first.';
    return;
  }
  const cb = { onState: (s, m) => s === 'error' && (msg.textContent = m) };
  const rate = settings.get('rate');
  if (isDialogue) {
    const vs = await voiceSetup(engine, { forceDialogue: true });
    if (!vs.dialogue) {
      msg.textContent = `Pick a dialogue voice for ${ENGINE_LABELS[engine]} that differs from its main voice.`;
      return;
    }
    const sentences = [
      { t: '“Is anyone there?” she called into the dark.', p: 0 },
      { t: 'Nobody answered.', p: 0 },
    ];
    previewPlayer = engine === 'browser'
      ? new BrowserPlayer(sentences, cb, { ...vs, rate })
      : new CloudPlayer(sentences, cb, { ...vs, rate });
  } else {
    const sentences = [{ t: 'Hello! This is how your documents will sound with this voice.', p: 0 }];
    const vs = await voiceSetup(engine);
    previewPlayer = engine === 'browser'
      ? new BrowserPlayer(sentences, cb, { voices: { n: vs.voices.n, d: vs.voices.n }, rate })
      : new CloudPlayer(sentences, cb, { providers: { n: vs.providers.n, d: vs.providers.n }, rate });
  }
  previewPlayer.play(0);
});
sd.addEventListener('close', () => previewPlayer?.destroy());

// ---------- Backup & restore ----------
function backupMsg(text, error = false) {
  const el = $('#s-backup-msg');
  el.classList.toggle('error', error);
  el.textContent = text;
}

$('#s-export').addEventListener('click', async () => {
  try {
    const backup = await buildBackup({ includeKeys: $('#s-export-keys').checked });
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `voice-reader-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    backupMsg(`Saved ${backup.docs.length} document${backup.docs.length === 1 ? '' : 's'}.`);
  } catch (e) {
    backupMsg('Couldn’t create the backup: ' + e.message, true);
  }
});

$('#s-restore').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    let json;
    try {
      json = JSON.parse(await file.text());
    } catch {
      throw new Error('That file isn’t a Voice Reader backup.');
    }
    const applySettings = confirm('Also restore display and voice settings?');
    const r = await restoreBackup(json, { applySettings });
    applyDisplay();
    await fillSettings();
    const n = (k) => `${k} document${k === 1 ? '' : 's'}`;
    backupMsg(`Restored ${n(r.added)}${r.updated ? `, updated ${r.updated}` : ''}.`);
  } catch (err) {
    backupMsg(err.message, true);
  }
});

// ---------- Stats ----------
function renderStats() {
  const st = summarize();
  const max = Math.max(60, ...st.week.map((d) => d.sec));
  const bars = st.week.map((d) => `
    <li class="${d.today ? 'today' : ''}">
      <span class="v">${d.sec ? fmtTime(d.sec) : '0'}</span>
      <span class="col"><i style="height:${d.sec ? Math.max(3, Math.round((d.sec / max) * 100)) : 0}%"></i></span>
      <span class="d" aria-hidden="true">${esc(d.label[0].toUpperCase())}</span>
      <span class="sr-only">${esc(d.label)}${d.today ? ' (today)' : ''}: ${d.sec ? fmtTime(d.sec) : 'no listening'}</span>
    </li>`).join('');
  const days = (n) => `${n} day${n === 1 ? '' : 's'}`;
  const fmtDate = (k) => new Date(k + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  $('#stats-body').innerHTML = `
    <div class="stat-grid">
      <div><b>${st.today ? fmtTime(st.today) : '0 min'}</b><span>Today</span></div>
      <div><b>${st.weekTotal ? fmtTime(st.weekTotal) : '0 min'}</b><span>Last 7 days</span></div>
      <div><b>${days(st.current)}</b><span>Current streak</span></div>
      <div><b>${days(st.longest)}</b><span>Longest streak</span></div>
      <div><b>${st.total ? fmtTime(st.total) : '0 min'}</b><span>Total listening</span></div>
      <div><b>${st.finishedCount}</b><span>Books finished</span></div>
    </div>
    <h4>Last 7 days</h4>
    <ol class="week-chart" aria-label="Listening time per day for the last 7 days">${bars}</ol>
    <h4>Finished</h4>
    ${st.recentFinished.length
      ? `<ul class="plain-list">${st.recentFinished.map((f) => `<li><span>${esc(f.title)}</span><span class="sub">${esc(fmtDate(f.date))}</span></li>`).join('')}</ul>`
      : '<p class="hint">Nothing finished yet. A book counts as finished when it reads to the end.</p>'}
    <h4>Most listened</h4>
    ${st.top.length
      ? `<ul class="plain-list">${st.top.map((b) => `<li><span>${esc(b.title)}</span><span class="sub">${fmtTime(b.sec)}</span></li>`).join('')}</ul>`
      : '<p class="hint">Start listening and your time per book shows up here.</p>'}
    <p class="hint">Streaks count days with at least a minute of listening. Stats stay on this device and are included in backups.</p>`;
}
$('#open-stats').addEventListener('click', () => {
  renderStats();
  $('#stats-dialog').showModal();
});

// Settings changed while reading: rebuild the player so the new voice is used.
sd.addEventListener('close', async () => {
  if (!state.doc) return;
  const wasPlaying = state.player?.playing;
  fillEngineSelect();
  await makePlayer();
  if (wasPlaying) state.player.play(state.doc.pos);
});

// ---------- Start ----------
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(console.error);
}
if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});

(async () => {
  // Text shared from another app (Android share sheet) arrives as ?title=&text=&url=
  const q = new URLSearchParams(location.search);
  if (q.has('text') || q.has('title')) {
    history.replaceState(null, '', location.pathname);
    const text = [q.get('text'), q.get('url')].filter(Boolean).join('\n\n');
    const link = findArticleUrl(text);
    if (link) {
      await renderLibrary();
      return importArticle(link);
    }
    if (text.trim()) {
      const paragraphs = paragraphsFromPlainText(text);
      const doc = await addDoc(q.get('title') || paragraphs[0].slice(0, 60), paragraphs, chaptersFromText(paragraphs)).catch(() => null);
      await renderLibrary();
      if (doc) return openDoc(doc.id);
    }
  }
  await renderLibrary();
  const id = location.hash.slice(1);
  if (id && (await docs.get(id))) {
    history.replaceState(null, '', location.pathname);
    openDoc(id);
  }
})();
