'use strict';

/* ---------- tiny helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
}
function fmtDur(sec) {
  if (!sec) return '—';
  const m = Math.round(sec / 60);
  return m >= 60 ? Math.floor(m / 60) + ' س ' + (m % 60) + ' د' : m + ' د';
}
function fmtDate(ts) {
  try { return new Date(ts).toLocaleDateString('ar-EG', { day: 'numeric', month: 'short', year: 'numeric' }); }
  catch (e) { return ''; }
}
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg, isErr) {
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' err' : '');
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 3600);
  setTimeout(() => el.remove(), 4000);
}

/* ---------- storage ---------- */
const DB_NAME = 'ak-video-library', DB_VER = 1;
let _db = null;
function db() {
  if (_db) return Promise.resolve(_db);
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('videos')) d.createObjectStore('videos', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
    };
    r.onsuccess = () => { _db = r.result; res(_db); };
    r.onerror = () => rej(r.error);
  });
}
async function idbPut(store, value, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(store, 'readwrite');
    const req = key === undefined ? tx.objectStore(store).put(value) : tx.objectStore(store).put(value, key);
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
}
async function idbGet(store, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const req = d.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
}
async function idbAll(store) {
  const d = await db();
  return new Promise((res, rej) => {
    const req = d.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => res(req.result || []); req.onerror = () => rej(req.error);
  });
}
async function idbDel(store, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const req = d.transaction(store, 'readwrite').objectStore(store).delete(key);
    req.onsuccess = () => res(); req.onerror = () => rej(req.error);
  });
}

/* ---------- state ---------- */
let videos = [];
let current = null;
let currentURL = null;
let cancelFlag = false;
let lastScroll = 0;

/* ---------- library ---------- */
async function loadLibrary() {
  try { videos = (await idbAll('videos')).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)); }
  catch (e) { videos = []; }
  renderLibrary();
}

/* ---------- Arabic-aware matching ---------- */
/* Spoken Egyptian Arabic comes back spelled in several ways: أ/إ/آ vs ا,
   ى vs ي, ة vs ه, plus optional tashkeel and tatweel. Normalize both sides so
   a search for "ازاي" also finds "إزاي" and "مدرسه" finds "مدرسة". */
const AR_SKIP = /[\u064B-\u0652\u0670\u0640\u06D6-\u06ED]/;
function normChar(c) {
  if ('\u0623\u0625\u0622\u0671'.indexOf(c) >= 0) return '\u0627';
  if (c === '\u0649') return '\u064A';
  if (c === '\u0629') return '\u0647';
  if (c === '\u0624') return '\u0648';
  if (c === '\u0626') return '\u064A';
  return c.toLowerCase();
}
function normWithMap(s) {
  let out = ''; const map = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (AR_SKIP.test(c)) continue;
    const n = normChar(c);
    out += n;
    for (let k = 0; k < n.length; k++) map.push(i);
  }
  return { out, map };
}
function normAr(s) { return normWithMap(String(s || '')).out; }
function findRanges(text, q) {
  const nq = normAr(q);
  const s = String(text || '');
  if (!nq) return [];
  const nm = normWithMap(s);
  const ranges = [];
  let from = 0;
  for (;;) {
    const i = nm.out.indexOf(nq, from);
    if (i < 0) break;
    ranges.push([nm.map[i], nm.map[i + nq.length - 1] + 1]);
    from = i + nq.length;
    if (ranges.length > 40) break;
  }
  return ranges;
}
function matches(text, q) { return !q || findRanges(text, q).length > 0; }

function snippetFor(v, q) {
  if (!q || !v.segments || !v.segments.length) return '';
  for (const s of v.segments) {
    const rs = findRanges(s.text, q);
    if (rs.length) {
      const t = s.text;
      const from = clamp(rs[0][0] - 45, 0, Math.max(0, t.length - 120));
      const piece = (from > 0 ? '…' : '') + t.slice(from, from + 130) + (from + 130 < t.length ? '…' : '');
      return '<b class="st">' + fmtClock(s.start) + '</b> ' + markText(piece, q);
    }
  }
  return '';
}
function markText(text, q) {
  const s = String(text || '');
  if (!q) return esc(s);
  const ranges = findRanges(s, q);
  if (!ranges.length) return esc(s);
  let html = '', at = 0;
  for (const r of ranges) {
    if (r[0] < at) continue;
    html += esc(s.slice(at, r[0])) + '<mark>' + esc(s.slice(r[0], r[1])) + '</mark>';
    at = r[1];
  }
  return html + esc(s.slice(at));
}

function renderLibrary() {
  const q = ($('#libSearch').value || '').trim();
  const grid = $('#libGrid');
  const list = videos.filter(v => {
    if (!q) return true;
    if (matches(v.title || '', q)) return true;
    return (v.segments || []).some(s => matches(s.text || '', q));
  });
  $('#libCount').textContent = videos.length;
  $('#libEmpty').classList.toggle('hidden', videos.length > 0);
  grid.innerHTML = list.map(v => {
    const snip = snippetFor(v, q);
    const badge = v.status === 'ready' ? '<span class="badge ready">النص جاهز</span>'
      : v.status === 'working' ? '<span class="badge work">بيتكتب…</span>'
        : v.status === 'error' ? '<span class="badge">النص مش جاهز</span>' : '';
    const thumb = v.thumb
      ? `<img src="${v.thumb}" alt="" loading="lazy">`
      : `<div class="ph">AK</div>`;
    return `<article class="card" data-id="${v.id}">
      <button class="card-del" data-del="${v.id}" type="button" aria-label="امسح الفيديو" title="امسح">×</button>
      <div class="thumb">${thumb}${badge}${v.duration ? `<span class="dur">${fmtClock(v.duration)}</span>` : ''}</div>
      <div class="card-body">
        <h3 class="card-title">${esc(v.title || 'بدون اسم')}</h3>
        <div class="card-meta"><span>${fmtDate(v.addedAt)}</span><span>·</span><span>${fmtDur(v.duration)}</span>${v.segments && v.segments.length ? `<span>·</span><span>${v.segments.length} مقطع</span>` : ''}${v.drive && v.drive.transcriptId ? `<span>·</span><span class="drv">${esc(v.drive.label || 'في الدرايف')}</span>` : ''}</div>
        ${snip ? `<div class="snip">${snip}</div>` : ''}
        ${(v.status === 'error' || (v.status === 'ready' && !(v.segments || []).length)) ? `<button class="chip retry" data-retry="${v.id}" type="button">جرّب التفريغ تاني</button>` : ''}
        ${(v.status === 'ready' && (!v.drive || !v.drive.transcriptId)) ? `<button class="chip retry" data-sync="${v.id}" type="button">ارفع للدرايف</button>` : ''}
      </div>
    </article>`;
  }).join('');

  $$('.card', grid).forEach(el => el.addEventListener('click', () => openVideo(el.dataset.id)));
  $$('.retry', grid).forEach(b => b.addEventListener('click', ev => { ev.stopPropagation(); retryTranscription(b.dataset.retry); }));
  $$('[data-del]', grid).forEach(b => b.addEventListener('click', async ev => {
    ev.stopPropagation();
    const rec = videos.find(v => v.id === b.dataset.del);
    if (rec) await deleteRecord(rec);
  }));
  $$('[data-sync]', grid).forEach(b => b.addEventListener('click', async ev => {
    ev.stopPropagation();
    const rec = videos.find(v => v.id === b.dataset.sync);
    if (!rec) return;
    showProgress('برفع على الدرايف…', 'الفيديو والنص بيتحفظوا في حسابك'); setProgress(50);
    const blob = await idbGet('blobs', rec.id).catch(() => null);
    const d = await syncRecord(rec, blob);
    hideProgress(); await loadLibrary();
    toast(d.state === 'synced' ? 'اتحفظ في الدرايف' : 'الدرايف: ' + (d.error || 'حصل خطأ'), d.state !== 'synced');
  }));
  if (q && !list.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><p>مفيش نتايج لـ «${esc(q)}»</p><span>جرّب كلمة تانية.</span></div>`;
  }
}

/* ---------- progress ---------- */
function showProgress(title, sub) {
  $('#progTitle').textContent = title;
  $('#progSub').textContent = sub || '';
  $('#progBar').style.width = '0%';
  $('#progress').classList.remove('hidden');
}
function setProgress(pct, sub) {
  $('#progBar').style.width = clamp(pct, 0, 100) + '%';
  if (sub !== undefined) $('#progSub').textContent = sub;
}
function hideProgress() { $('#progress').classList.add('hidden'); }

/* ---------- thumbnails ---------- */
function makeThumb(file) {
  return new Promise(resolve => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    let settled = false;
    const done = r => { if (settled) return; settled = true; URL.revokeObjectURL(url); resolve(r); };
    v.preload = 'metadata'; v.muted = true; v.playsInline = true; v.src = url;
    v.onloadeddata = () => { try { v.currentTime = Math.min(1.5, (v.duration || 3) / 3); } catch (e) { done({ thumb: null, duration: v.duration || 0 }); } };
    v.onseeked = () => {
      try {
        const c = document.createElement('canvas');
        const w = 640;
        const ratio = v.videoWidth ? v.videoHeight / v.videoWidth : 9 / 16;
        c.width = w; c.height = Math.round(w * ratio) || 360;
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        done({ thumb: c.toDataURL('image/jpeg', 0.72), duration: v.duration || 0 });
      } catch (e) { done({ thumb: null, duration: v.duration || 0 }); }
    };
    v.onerror = () => done({ thumb: null, duration: 0 });
    setTimeout(() => done({ thumb: null, duration: v.duration || 0 }), 8000);
  });
}

/* ---------- audio -> wav chunks ---------- */
async function decodeAudio(file, onProgress) {
  const ab = await file.arrayBuffer();
  onProgress && onProgress(6);
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const octx = new OfflineCtx(1, 1, 16000);
  const buf = await octx.decodeAudioData(ab);
  onProgress && onProgress(14);
  return buf;
}
function writeAscii(view, off, str) { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); }
function wavChunk(buffer, startSample, endSample) {
  const chs = buffer.numberOfChannels;
  const n = Math.max(0, endSample - startSample);
  const out = new ArrayBuffer(44 + n * 2);
  const view = new DataView(out);
  writeAscii(view, 0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data'); view.setUint32(40, n * 2, true);
  const data = [];
  for (let c = 0; c < chs; c++) data.push(buffer.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < chs; c++) s += data[c][startSample + i];
    s /= chs;
    s = s < -1 ? -1 : s > 1 ? 1 : s;
    view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    o += 2;
  }
  return new Blob([out], { type: 'audio/wav' });
}

/* ---------- transcription API ---------- */
async function postChunk(blob) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (cancelFlag) throw new Error('cancelled');
    let r, data;
    try {
      r = await fetch('/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: blob });
      data = await r.json().catch(() => ({}));
    } catch (e) { lastErr = e; await sleep(1500 * (attempt + 1)); continue; }
    if (r.ok) return data;
    if (r.status === 429 || r.status >= 500) { lastErr = new Error(data.detail || data.error || ('HTTP ' + r.status)); await sleep(4000 * (attempt + 1)); continue; }
    throw new Error(data.detail || data.error || ('HTTP ' + r.status));
  }
  throw lastErr || new Error('تعذّر الاتصال بخدمة التفريغ');
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function transcribeFileRecord(rec, file) {
  showProgress('بستخرج الصوت…', 'خطوة ١ من ٢');
  const buf = await decodeAudio(file, p => setProgress(p));
  if (cancelFlag) throw new Error('cancelled');
  const rate = buf.sampleRate;
  const total = buf.length;
  const CHUNK = 110 * rate;              // ~110s per request
  const chunks = Math.ceil(total / CHUNK);
  const segments = [];
  let language = '';
  for (let i = 0; i < chunks; i++) {
    if (cancelFlag) throw new Error('cancelled');
    const start = i * CHUNK, end = Math.min(total, start + CHUNK);
    const blob = wavChunk(buf, start, end);
    setProgress(14 + (i / chunks) * 84, `بتفرّغ الجزء ${i + 1} من ${chunks}`);
    const data = await postChunk(blob);
    if (data.language && !language) language = data.language;
    const offset = start / rate;
    (data.segments || []).forEach(s => {
      const text = (s.text || '').trim();
      if (!text) return;
      segments.push({ start: +(s.start + offset).toFixed(2), end: +(s.end + offset).toFixed(2), text });
    });
    rec.segments = segments;
    rec.language = language;
    await idbPut('videos', rec);
    if (i < chunks - 1) await sleep(700);
  }
  setProgress(100, 'خلص');
  return segments;
}

async function transcribeUrlRecord(rec) {
  showProgress('بجيب الفيديو وبفرّغه…', 'الخدمة بتنزّل الملف وتكتب الكلام');
  setProgress(35);
  const r = await fetch('/api/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: rec.url })
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.detail || data.error || ('HTTP ' + r.status));
  setProgress(100, 'خلص');
  rec.language = data.language || '';
  if (!rec.duration && data.duration) rec.duration = data.duration;
  return (data.segments || []).map(s => ({ start: +s.start.toFixed(2), end: +s.end.toFixed(2), text: (s.text || '').trim() })).filter(s => s.text);
}

/* ---------- errors + retry ---------- */
function humanError(e) {
  const m = String((e && e.message) || e || '');
  if (/cancelled/.test(m)) return 'اتلغى التفريغ';
  if (/429|rate|limit/i.test(m)) return 'الخدمة مشغولة دلوقتي (حد الاستخدام) — جرّب بعد شوية';
  if (/413|chunk_too_large/i.test(m)) return 'الملف كبير على الجزء الواحد';
  if (/missing_api_key/i.test(m)) return 'خدمة التفريغ مش متظبطة على السيرفر';
  if (/quota|storageQuota|insufficientStorage|402/i.test(m)) return 'مساحة الدرايف خلصت — محتاج درايف تاني';
  if (/rate_limited|too many requests/i.test(m)) return 'استخدمت التفريغ كتير في وقت قصير — استنى شوية وجرّب تاني';
  if (/not_media/i.test(m)) return 'اللينك ده صفحة ويب مش ملف فيديو مباشر — جرّب لينك الملف نفسه أو ارفع الفيديو من جهازك';
  if (/retrieve media|download|4\d\d/i.test(m)) return 'اللينك مش ملف مباشر — نزّل الفيديو وارفعه من الجهاز';
  if (/fetch|network|Failed/i.test(m)) return 'مشكلة اتصال — جرّب تاني';
  return m.slice(0, 140) || 'حصل خطأ';
}

async function retryTranscription(id) {
  const rec = videos.find(v => v.id === id);
  if (!rec) return;
  cancelFlag = false;
  rec.status = 'working'; await idbPut('videos', rec); await loadLibrary();
  try {
    if (rec.source === 'url') {
      const segs = await transcribeUrlRecord(rec);
      rec.segments = segs; rec.status = segs.length ? 'ready' : 'error';
    } else {
      const blob = await idbGet('blobs', rec.id).catch(() => null);
      if (!blob) { rec.status = 'error'; await idbPut('videos', rec); await loadLibrary(); toast('الملف الأصلي مش محفوظ على الجهاز — ارفعه تاني', true); hideProgress(); return; }
      const segs = await transcribeFileRecord(rec, blob);
      rec.segments = segs; rec.status = segs.length ? 'ready' : 'error';
    }
  } catch (e) {
    rec.status = 'error';
    toast(humanError(e), true);
  }
  hideProgress();
  await idbPut('videos', rec);
  await loadLibrary();
  if (rec.status === 'ready') toast('النص جاهز: ' + rec.segments.length + ' مقطع');
}

/* ---------- google drive ---------- */
async function driveApi(body) {
  const r = await fetch('/api/drive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.detail || j.error || ('HTTP ' + r.status));
  return j;
}

async function driveQuotas() {
  try { return await driveApi({ action: 'quota' }); } catch (e) { return { bridges: [] }; }
}

async function pickBridge(sizeBytes) {
  const q = await driveQuotas();
  const list = (q.bridges || []).filter(b => b.ok !== false);
  if (!list.length) return 0;
  const need = Math.max(0, Number(sizeBytes) || 0);
  for (const b of list) {
    if (!b.limit) return b.index;
    if ((b.limit - b.usage) > need * 1.1 + 50e6) return b.index;
  }
  return list[list.length - 1].index;
}

async function driveSaveTranscript(rec, bridge) {
  const payload = {
    videoId: rec.id, title: rec.title, addedAt: rec.addedAt, duration: rec.duration || 0,
    language: rec.language || '', source: rec.source || 'file', segments: rec.segments || []
  };
  const j = await driveApi({
    action: 'saveJson', bridge: bridge, name: rec.id + '.json', json: JSON.stringify(payload),
    meta: { kind: 'transcript', videoId: rec.id, title: rec.title, addedAt: rec.addedAt, duration: rec.duration || 0 }
  });
  rec.drive = Object.assign({}, rec.drive, { transcriptId: j.id, bridge: bridge });
  return j.id;
}

async function driveUploadVideo(rec, blob, bridge) {
  const ext = (blob.type && blob.type.indexOf('mp4') >= 0) ? '.mp4' : (blob.type && blob.type.indexOf('webm') >= 0) ? '.webm' : '';
  const safe = String(rec.title || 'video').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80);
  const j = await driveApi({ action: 'begin', bridge: bridge, name: rec.id + '--' + safe + ext, mime: blob.type || 'video/mp4' });
  if (!j.session) throw new Error(j.detail || 'no upload session');
  const put = await fetch(j.session, { method: 'PUT', headers: { 'Content-Type': blob.type || 'video/mp4' }, body: blob });
  if (!put.ok) throw new Error('drive upload failed: HTTP ' + put.status);
  const info = await put.json().catch(() => ({}));
  const fileId = info.id;
  if (fileId) {
    await driveApi({ action: 'finish', bridge: bridge, fileId: fileId, meta: { kind: 'video', videoId: rec.id, title: rec.title, addedAt: rec.addedAt, duration: rec.duration || 0 } });
  }
  rec.drive = Object.assign({}, rec.drive, { videoId: fileId || null, bridge: bridge });
  return fileId;
}

async function syncRecord(rec, blob) {
  rec.drive = rec.drive || {};
  const start = await pickBridge(blob ? blob.size : 0);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const bridge = start + attempt;
    try {
      if (!rec.drive.transcriptId && rec.segments && rec.segments.length) await driveSaveTranscript(rec, bridge);
      if (!rec.drive.videoId && blob) await driveUploadVideo(rec, blob, bridge);
      rec.drive.state = 'synced';
      delete rec.drive.error;
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || e);
      if (!/quota|storage|403|402/i.test(msg)) break;
      rec.drive.transcriptId = null;
      rec.drive.videoId = null;
    }
  }
  if (lastErr) {
    // A request can fail while the file it was writing landed anyway. Ask the
    // Drive what it actually holds before telling him the save failed.
    try {
      const l = await driveApi({ action: 'list', bridge: rec.drive.bridge || 0 });
      const items = l.items || [];
      const t = items.find(x => x.meta && x.meta.kind === 'transcript' && x.meta.videoId === rec.id);
      const vf = items.find(x => String(x.name || '').indexOf(rec.id + '--') === 0);
      if (t) rec.drive.transcriptId = t.id;
      if (vf) rec.drive.videoId = vf.id;
      if (t && (!blob || vf)) {
        rec.drive.state = 'synced';
        delete rec.drive.error;
        lastErr = null;
      }
    } catch (e) { /* keep the failure */ }
    if (lastErr) {
      rec.drive.state = 'failed';
      rec.drive.error = String((lastErr && lastErr.message) || lastErr).slice(0, 140);
    }
  }
  if (!lastErr) {
    try {
      const b = await driveApi({ action: 'bridges' });
      const found = (b.bridges || []).find(x => x.index === (rec.drive.bridge || 0));
      if (found) rec.drive.label = found.label;
    } catch (e) { /* label is cosmetic */ }
  }
  await idbPut('videos', rec);
  return rec.drive;
}

async function loadFromDrive() {
  let list;
  try { list = await driveApi({ action: 'list' }); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  const items = (list.items || []);
  const transcripts = items.filter(it => (it.meta && it.meta.kind === 'transcript') || /\.json$/i.test(it.name || ''));
  const videoFiles = items.filter(it => (it.meta && it.meta.kind === 'video') || (!/\.json$/i.test(it.name || '')));
  const local = await idbAll('videos').catch(() => []);
  const byId = new Map(local.map(r => [r.id, r]));
  let changed = 0;
  for (const t of transcripts) {
    const vid = (t.meta && t.meta.videoId) || String(t.name || '').replace(/\.json$/i, '');
    if (!vid) continue;
    const rec = byId.get(vid);
    if (rec && rec.drive && rec.drive.transcriptUpdated === t.updated) continue;
    let content = '';
    try { const g = await driveApi({ action: 'get', bridge: t.bridge || 0, id: t.id }); content = g.content || ''; }
    catch (e) { continue; }
    let data = null;
    try { data = JSON.parse(content); } catch (e) { continue; }
    const out = rec || { id: vid, addedAt: data.addedAt || Date.now(), title: data.title || 'فيديو', segments: [], status: 'ready', thumb: null };
    out.title = data.title || out.title;
    out.segments = data.segments || out.segments || [];
    out.duration = data.duration || out.duration || 0;
    out.language = data.language || out.language || '';
    out.addedAt = data.addedAt || out.addedAt;
    if (out.segments.length) out.status = 'ready';
    out.drive = Object.assign({}, out.drive, { transcriptId: t.id, transcriptUpdated: t.updated, bridge: t.bridge || 0, label: t.bridgeLabel || '' });
    const vf = videoFiles.find(v => (v.meta && v.meta.videoId === vid) || String(v.name || '').indexOf(vid + '--') === 0);
    if (vf) out.drive.videoId = vf.id;
    await idbPut('videos', out);
    byId.set(vid, out);
    changed++;
  }
  if (changed) await loadLibrary();
  return { ok: true, changed: changed, total: items.length };
}

/* ---------- add videos ---------- */
async function addFile(file) {
  const id = 'v' + Date.now() + Math.random().toString(36).slice(2, 7);
  const meta = await makeThumb(file);
  const rec = {
    id, title: file.name.replace(/\.[^.]+$/, '') || 'فيديو',
    source: 'file', mime: file.type, size: file.size,
    duration: Math.round(meta.duration || 0), thumb: meta.thumb,
    addedAt: Date.now(), segments: [], status: 'working'
  };
  await idbPut('videos', rec);
  try {
    if (file.size <= 300 * 1024 * 1024) await idbPut('blobs', file, id);
    else rec.noLocalCopy = true;
  } catch (e) { rec.noLocalCopy = true; }
  videos.unshift(rec); renderLibrary();

  cancelFlag = false;
  try {
    const segs = await transcribeFileRecord(rec, file);
    rec.segments = segs; rec.status = segs.length ? 'ready' : 'error';
  } catch (e) {
    rec.status = 'error';
    toast(String(e.message) === 'cancelled' ? 'اتلغى التفريغ' : 'التفريغ وقف: ' + humanError(e), true);
  }
  hideProgress();
  await idbPut('videos', rec);
  await loadLibrary();
  if (rec.status === 'ready') toast('النص جاهز: ' + rec.segments.length + ' مقطع');
  if (rec.status === 'ready') {
    showProgress('برفع على الدرايف…', 'الفيديو والنص بيتحفظوا في حسابك');
    setProgress(50);
    const blob = await idbGet('blobs', rec.id).catch(() => null);
    const d = await syncRecord(rec, blob || file);
    hideProgress();
    await loadLibrary();
    if (d.state === 'synced') toast('اتحفظ في الدرايف');
    else toast('الدرايف: ' + (d.error || 'محتاج محاولة تانية'), true);
  }
}

async function addFromUrl(url, title) {
  const id = 'v' + Date.now() + Math.random().toString(36).slice(2, 7);
  const rec = {
    id, title: title || decodeURIComponent(url.split('/').pop().split('?')[0] || 'فيديو من لينك'),
    source: 'url', url, addedAt: Date.now(), segments: [], status: 'working', thumb: null, duration: 0
  };
  await idbPut('videos', rec);
  videos.unshift(rec); renderLibrary();
  cancelFlag = false;
  try {
    const segs = await transcribeUrlRecord(rec);
    rec.segments = segs; rec.status = segs.length ? 'ready' : 'error';
  } catch (e) {
    rec.status = 'error';
    toast('التفريغ وقف: ' + humanError(e), true);
  }
  hideProgress();
  await idbPut('videos', rec);
  await loadLibrary();
  if (rec.status === 'ready') toast('النص جاهز: ' + rec.segments.length + ' مقطع');
  if (rec.status === 'ready') {
    let d = await syncRecord(rec, null);
    if (d.state !== 'synced') { await sleep(4000); d = await syncRecord(rec, null); }
    await loadLibrary();
    if (d.state !== 'synced') toast('متحفظش في الدرايف — دوس «ارفع للدرايف» على الفيديو', true);
  }
}

/* Removing a video means removing it everywhere: the Drive copy is the
   library of record, so a card that vanished locally but stayed in Drive would
   come straight back on the next sync. */
async function deleteRecord(rec) {
  if (!window.confirm('تمسح «' + (rec.title || 'الفيديو') + '» من المكتبة ومن الدرايف؟')) return;
  showProgress('بمسح…', 'بنشيل الفيديو والنص من الدرايف');
  const bridge = (rec.drive && rec.drive.bridge) || 0;
  const ids = [(rec.drive && rec.drive.videoId), (rec.drive && rec.drive.transcriptId)].filter(Boolean);
  let failed = 0;
  for (const fileId of ids) {
    try { await driveApi({ action: 'remove', bridge, fileId }); }
    catch (e) { failed++; }
  }
  await idbDel('videos', rec.id).catch(() => {});
  await idbDel('blobs', rec.id).catch(() => {});
  hideProgress();
  await loadLibrary();
  toast(failed ? 'اتمسح من المكتبة، بس ملف لسه في الدرايف' : 'اتمسح من المكتبة والدرايف', failed > 0);
}

/* Anything that has a transcript but no Drive copy gets pushed up in the
   background, so the Drive copy really is the library of record. */
let sweepRunning = false;
async function syncMissing(limit) {
  if (sweepRunning) return;
  const todo = videos
    .filter(v => v.status === 'ready' && (v.segments || []).length && (!v.drive || !v.drive.transcriptId))
    .slice(0, limit || 3);
  if (!todo.length) return;
  sweepRunning = true;
  let ok = 0, bad = 0;
  for (const rec of todo) {
    try {
      const blob = await idbGet('blobs', rec.id).catch(() => null);
      const d = await syncRecord(rec, blob);
      if (d.state === 'synced') ok++; else bad++;
    } catch (e) { bad++; }
  }
  sweepRunning = false;
  if (ok) { await loadLibrary(); toast('اتحفظ ' + ok + ' في الدرايف'); }
  if (bad) toast('فيه ' + bad + ' لسه مش في الدرايف', true);
}

/* ---------- player ---------- */
/* ---------- deep links ---------- */
/* A link can point at one video and one moment inside it, so a spot in the
   spoken words is something he can send to himself or bookmark. */
function deepLink(rec, t) {
  const base = location.origin + location.pathname;
  const sec = Math.max(0, Math.floor(t || 0));
  return base + '#v=' + encodeURIComponent(rec.id) + (sec ? '&t=' + sec : '');
}
let hashTimer = 0;
function syncHash(rec, t) {
  if (!rec) return;
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    try { history.replaceState(null, '', deepLink(rec, t)); } catch (e) { /* ignore */ }
  }, 1200);
}
function seekWhenReady(t) {
  const p = $('#player');
  const go = () => { try { p.currentTime = t; p.play().catch(() => {}); } catch (e) { /* ignore */ } };
  if (p.readyState >= 1) go(); else p.addEventListener('loadedmetadata', go, { once: true });
}
async function openFromHash() {
  const h = String(location.hash || '').replace(/^#/, '');
  if (!h) return false;
  const params = new URLSearchParams(h);
  const id = params.get('v');
  if (!id) return false;
  const rec = videos.find(v => v.id === id);
  if (!rec) return false;
  await openVideo(id);
  const t = parseFloat(params.get('t') || '0');
  if (t > 0) seekWhenReady(t);
  return true;
}

async function openVideo(id) {
  const v = videos.find(x => x.id === id);
  if (!v) return;
  current = v;
  $('#libraryView').classList.add('hidden');
  $('#playerView').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'auto' : 'auto' });

  $('#playerTitle').textContent = v.title || 'بدون اسم';
  $('#playerMeta').innerHTML = `<span>${fmtDate(v.addedAt)}</span><span>·</span><span>${fmtClock(v.duration)}</span>` +
    (v.segments && v.segments.length ? `<span>·</span><span>${v.segments.length} مقطع</span>` : '') +
    (v.language ? `<span>·</span><span>${esc(v.language)}</span>` : '') +
    (v.drive && v.drive.transcriptId ? `<span>·</span><span class="drv">${esc(v.drive.label || 'في الدرايف')}</span>` : '');

  const player = $('#player');
  if (currentURL) { URL.revokeObjectURL(currentURL); currentURL = null; }
  player.removeAttribute('src'); player.load();
  $('#stageFallback').classList.add('hidden');

  if (v.source === 'url') {
    player.src = v.url;
  } else {
    const blob = await idbGet('blobs', v.id).catch(() => null);
    if (blob) { currentURL = URL.createObjectURL(blob); player.src = currentURL; }
    else if (v.drive && v.drive.videoId) {
      $('#stageFallback').innerHTML = '<iframe src="https://drive.google.com/file/d/' + v.drive.videoId + '/preview" allow="autoplay" style="width:100%;height:100%;border:0"></iframe>';
      $('#stageFallback').classList.remove('hidden');
    }
    else { $('#stageFallback').classList.remove('hidden'); }
  }

  $('#trSearch').value = '';
  renderTranscript('', -1);
  $('#transcript').scrollTop = 0;
  syncHash(v, 0);
}

function renderTranscript(q, activeIdx) {
  const box = $('#transcript');
  const segs = (current && current.segments) || [];
  $('#trEmpty').classList.toggle('hidden', segs.length > 0);
  if (!segs.length) { box.innerHTML = ''; $('#hitCount').textContent = ''; return; }
  const lq = (q || '').toLowerCase();
  box.innerHTML = segs.map((s, i) => {
    const txt = lq ? markText(s.text, q) : esc(s.text);
    return `<div class="line${i === activeIdx ? ' active' : ''}" data-i="${i}" data-t="${s.start}">
      <span class="t">${fmtClock(s.start)}</span><span class="x">${txt}</span></div>`;
  }).join('');
  $$('.line', box).forEach(el => el.addEventListener('click', () => {
    const t = parseFloat(el.dataset.t) || 0;
    $('#player').currentTime = t;
    $('#player').play().catch(() => {});
  }));
  const hits = q ? segs.filter(s => matches(s.text || '', q)).length : 0;
  $('#hitCount').textContent = q ? hits + ' نتيجة' : '';
}

function jumpHit(dir) {
  const q = ($('#trSearch').value || '').trim();
  if (!q) return;
  const segs = current.segments || [];
  const t = $('#player').currentTime || 0;
  const idxs = segs.map((s, i) => ({ s, i })).filter(o => matches(o.s.text || '', q)).map(o => o.i);
  if (!idxs.length) { toast('مفيش نتيجة للكلمة دي'); return; }
  let target = idxs[0];
  if (dir > 0) { const nx = idxs.find(i => segs[i].start > t + 0.4); target = nx !== undefined ? nx : idxs[0]; }
  else { const pv = [...idxs].reverse().find(i => segs[i].start < t - 0.4); target = pv !== undefined ? pv : idxs[idxs.length - 1]; }
  $('#player').currentTime = segs[target].start;
  $('#player').play().catch(() => {});
  const el = $(`.line[data-i="${target}"]`);
  if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
}

/* ---------- exports ---------- */
function download(name, text, mime) {
  const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function srtTime(t) {
  const ms = Math.round((t % 1) * 1000), s = Math.floor(t);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}
function toSrt(segs) {
  return segs.map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join('\n');
}

/* ---------- wire up ---------- */
function init() {
  const pickFile = () => $('#fileInput').click();
  $('#pickFileBtn').addEventListener('click', pickFile);
  $('#pickFileBtn2').addEventListener('click', pickFile);

  const openUrl = () => { $('#modal').classList.remove('hidden'); setTimeout(() => $('#urlInput').focus(), 60); };
  $('#pickUrlBtn').addEventListener('click', openUrl);
  $('#pickUrlBtn2').addEventListener('click', openUrl);
  $('#modalCancel').addEventListener('click', () => $('#modal').classList.add('hidden'));
  $('#modalGo').addEventListener('click', async () => {
    const url = $('#urlInput').value.trim();
    if (!/^https?:\/\/\S+/i.test(url)) { toast('اللينك مش صح', true); return; }
    const title = $('#urlTitle').value.trim();
    $('#modal').classList.add('hidden');
    $('#urlInput').value = ''; $('#urlTitle').value = '';
    await addFromUrl(url, title);
  });

  $('#fileInput').addEventListener('change', async e => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    for (const f of files) await addFile(f);
  });

  $('#progCancel').addEventListener('click', () => { cancelFlag = true; toast('بوقف…'); });

  $('#libSearch').addEventListener('input', renderLibrary);
  $('#brandHome').addEventListener('click', e => { e.preventDefault(); goLibrary(); });
  $('#backBtn').addEventListener('click', goLibrary);

  $('#trSearch').addEventListener('input', e => {
    renderTranscript(e.target.value.trim(), -1);
    const q = e.target.value.trim();
    if (q && current && current.segments) {
      const first = current.segments.findIndex(s => matches(s.text || '', q));
      if (first >= 0) { $('#player').currentTime = current.segments[first].start; }
    }
  });
  $('#trSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); jumpHit(1); } });
  $('#nextHit').addEventListener('click', () => jumpHit(1));
  $('#prevHit').addEventListener('click', () => jumpHit(-1));

  $('#player').addEventListener('timeupdate', () => {
    if (!current || !current.segments) return;
    const t = $('#player').currentTime;
    syncHash(current, t);
    let idx = -1;
    for (let i = 0; i < current.segments.length; i++) {
      const s = current.segments[i];
      if (t >= s.start && t < s.end) { idx = i; break; }
    }
    const box = $('#transcript');
    const prev = box.querySelector('.line.active');
    if (prev) prev.classList.remove('active');
    if (idx >= 0) {
      const el = box.querySelector(`.line[data-i="${idx}"]`);
      if (el) {
        el.classList.add('active');
        if (Date.now() - lastScroll > 3500) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }
  });
  $('#transcript').addEventListener('scroll', () => { lastScroll = Date.now(); }, { passive: true });

  $('#exportSrt').addEventListener('click', () => {
    if (!current || !current.segments || !current.segments.length) return toast('مفيش نص', true);
    download((current.title || 'transcript') + '.srt', toSrt(current.segments), 'application/x-subrip;charset=utf-8');
  });
  $('#exportTxt').addEventListener('click', () => {
    if (!current || !current.segments || !current.segments.length) return toast('مفيش نص', true);
    download((current.title || 'transcript') + '.txt', current.segments.map(s => `[${fmtClock(s.start)}] ${s.text}`).join('\n'));
  });
  $('#deleteBtn').addEventListener('click', async () => {
    if (!current) return;
    const rec = current;
    current = null; goLibrary();
    await deleteRecord(rec);
  });
  $('#shareMoment').addEventListener('click', async () => {
    if (!current) return;
    const link = deepLink(current, $('#player').currentTime || 0);
    try {
      await navigator.clipboard.writeText(link);
      toast('اتنسخ لينك اللحظة');
    } catch (e) {
      toast(link);
    }
  });
  $('#playerTitle').addEventListener('blur', async () => {
    if (!current) return;
    const t = $('#playerTitle').textContent.trim() || 'بدون اسم';
    current.title = t; await idbPut('videos', current); await loadLibrary();
  });
  $('#playerTitle').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });

  document.addEventListener('keydown', e => {
    if (e.target.matches('input,textarea,[contenteditable]')) return;
    if (e.key === '/') { e.preventDefault(); ($('#playerView').classList.contains('hidden') ? $('#libSearch') : $('#trSearch')).focus(); }
  });

  loadLibrary();
  loadFromDrive().then(async r => {
    if (r && r.ok && r.changed) toast('اتزامن ' + r.changed + ' من الدرايف');
    await openFromHash();
    syncMissing(3).catch(() => {});
  });
}

function goLibrary() {
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* ignore */ }
  $('#playerView').classList.add('hidden');
  $('#libraryView').classList.remove('hidden');
  const p = $('#player');
  p.pause(); p.removeAttribute('src'); p.load();
  if (currentURL) { URL.revokeObjectURL(currentURL); currentURL = null; }
  current = null;
}

document.addEventListener('DOMContentLoaded', init);
