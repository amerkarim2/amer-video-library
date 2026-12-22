// Amer Karim — video library: speech-to-text proxy.
// The provider key stays on the server; the page never sees it.

export const config = { api: { bodyParser: false } };

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MODEL = 'whisper-large-v3';
const MAX_BYTES = 5_200_000;

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function readBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > limit) { const e = new Error('too_large'); e.code = 'too_large'; throw e; }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function sameOrigin(req) {
  const host = req.headers.host;
  const src = req.headers.origin || req.headers.referer;
  // Browsers always send Origin on a same-origin POST, so a missing one is a
  // script rather than the page. Refusing it keeps strangers from spending the
  // account's transcription quota through the public site.
  if (!src) return false;
  try { return new URL(src).host === host; } catch (e) { return false; }
}

// Coarse per-IP limit: the site is public, the provider quota is not.
// Serverless instances each keep their own window, so this is a speed bump,
// not a hard guarantee.
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 40;
const hits = new Map();
function overLimit(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 500) hits.clear();
  return list.length > MAX_PER_WINDOW;
}

// The provider fetches a pasted URL itself and does not follow redirects.
// Many hosts (archive.org, podcast CDNs, share links) answer with a 302, so we
// resolve the hop first and hand over the final media URL. Best effort: when the
// host blocks probing we pass the original URL through unchanged.
async function resolveUrl(url) {
  const probe = async (method, headers) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetch(url, { method, redirect: 'follow', signal: ctl.signal, headers: headers || {} });
      const finalUrl = r.url || url;
      const type = String(r.headers.get('content-type') || '');
      const ok = r.status >= 200 && r.status < 400;
      if (r.body && r.body.cancel) { try { await r.body.cancel(); } catch (e) { /* ignore */ } }
      return ok ? { url: finalUrl, type } : null;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  return (await probe('HEAD')) || (await probe('GET', { Range: 'bytes=0-2047' }));
}

async function callGroq(key, form) {
  const r = await fetch(GROQ_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: form });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* non-JSON */ }
  return { ok: r.ok, status: r.status, data, text };
}

function shape(data) {
  const segments = (data && data.segments ? data.segments : [])
    .map(s => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').trim() }))
    .filter(s => s.text);
  return {
    segments,
    text: (data && data.text) || segments.map(s => s.text).join(' '),
    language: (data && data.language) || '',
    duration: (data && data.duration) || 0
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden_origin' });

  const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket && req.socket.remoteAddress || 'unknown');
  if (overLimit(ip)) return json(res, 429, { error: 'rate_limited', detail: 'too many requests from this network, try later' });

  const key = process.env.GROQ_API_KEY;
  if (!key) return json(res, 500, { error: 'missing_api_key', detail: 'GROQ_API_KEY is not set on the server' });

  const ctype = String(req.headers['content-type'] || '');

  try {
    const form = new FormData();
    form.append('model', MODEL);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');

    if (ctype.includes('application/json')) {
      const raw = await readBody(req, 64 * 1024);
      let body = {};
      try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return json(res, 400, { error: 'bad_json' }); }
      const url = String(body.url || '');
      if (!/^https?:\/\/\S+$/i.test(url)) return json(res, 400, { error: 'bad_url' });
      const probed = await resolveUrl(url);
      if (probed && /^text\/html/i.test(probed.type)) {
        return json(res, 400, { error: 'not_media', detail: 'that link opens a web page, not a media file' });
      }
      form.append('url', probed && probed.url ? probed.url : url);
    } else {
      const raw = await readBody(req, MAX_BYTES);
      if (!raw.length) return json(res, 400, { error: 'empty_body' });
      const type = ctype.split(';')[0] || 'audio/wav';
      const ext = type.includes('mpeg') ? 'mp3' : type.includes('mp4') ? 'mp4' : type.includes('webm') ? 'webm' : 'wav';
      form.append('file', new Blob([raw], { type }), 'audio.' + ext);
    }

    const out = await callGroq(key, form);
    if (!out.ok) {
      const detail = (out.data && (out.data.error && (out.data.error.message || out.data.error) || out.data.message)) || out.text.slice(0, 400);
      const status = out.status === 429 ? 429 : out.status >= 500 ? 502 : out.status;
      return json(res, status, { error: 'provider_error', status: out.status, detail: String(detail) });
    }
    return json(res, 200, shape(out.data));
  } catch (e) {
    if (e && e.code === 'too_large') return json(res, 413, { error: 'chunk_too_large' });
    return json(res, 500, { error: 'server_error', detail: String((e && e.message) || e) });
  }
}
