// Amer Karim — video library: Google Drive bridge proxy (multi-Drive).
// Bridges are tried in order: the first Drive with room takes the file.
// Bridge URLs and tokens stay server-side; the page only ever sees labels.

export const config = { api: { bodyParser: false } };

const MAX_BODY = 2 * 1024 * 1024;

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function sameOrigin(req) {
  const host = req.headers.host;
  const src = req.headers.origin || req.headers.referer;
  if (!src) return true;
  try { return new URL(src).host === host; } catch (e) { return false; }
}
async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > MAX_BODY) { const e = new Error('too_large'); e.code = 'too_large'; throw e; }
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}
function parse(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

function bridges() {
  const out = [];
  const push = (label, url, token) => { if (url && token) out.push({ label: label, url: url, token: token }); };
  push(process.env.DRIVE_LABEL_1 || 'الدرايف ١', process.env.DRIVE_BRIDGE_URL, process.env.DRIVE_BRIDGE_TOKEN);
  for (let i = 2; i <= 8; i++) {
    push(process.env['DRIVE_LABEL_' + i] || ('الدرايف ' + i), process.env['DRIVE_BRIDGE_' + i + '_URL'], process.env['DRIVE_BRIDGE_' + i + '_TOKEN']);
  }
  return out;
}

async function getJson(url) {
  const r = await fetch(url, { method: 'GET', redirect: 'follow' });
  const text = await r.text();
  const data = parse(text);
  if (!data) throw new Error('bad_bridge_response: ' + text.slice(0, 120));
  return data;
}
async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'follow' });
  const text = await r.text();
  const data = parse(text);
  if (!data) throw new Error('bad_bridge_response: ' + text.slice(0, 120));
  return data;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden_origin' });

  const list = bridges();
  if (!list.length) return json(res, 500, { error: 'missing_drive_config' });

  let body = {};
  try { body = JSON.parse((await readBody(req)) || '{}'); }
  catch (e) {
    if (e && e.code === 'too_large') return json(res, 413, { error: 'too_large' });
    return json(res, 400, { error: 'bad_json' });
  }

  const action = String(body.action || '');
  const idx = Number.isInteger(body.bridge) ? body.bridge : null;

  try {
    if (action === 'bridges') {
      return json(res, 200, { ok: true, bridges: list.map((b, i) => ({ index: i, label: b.label })) });
    }

    if (action === 'quota') {
      const out = [];
      for (let i = 0; i < list.length; i++) {
        try {
          const u = new URL(list[i].url);
          u.searchParams.set('token', list[i].token);
          u.searchParams.set('action', 'quota');
          const d = await getJson(u.toString());
          out.push({ index: i, label: list[i].label, limit: d.limit || 0, usage: d.usage || 0, free: d.free || 0, ok: !d.error });
        } catch (e) {
          out.push({ index: i, label: list[i].label, ok: false, error: String((e && e.message) || e).slice(0, 120) });
        }
      }
      return json(res, 200, { ok: true, bridges: out });
    }

    if (action === 'list') {
      const items = [];
      for (let i = 0; i < list.length; i++) {
        try {
          const u = new URL(list[i].url);
          u.searchParams.set('token', list[i].token);
          u.searchParams.set('action', 'list');
          const d = await getJson(u.toString());
          (d.items || []).forEach(it => items.push(Object.assign({}, it, { bridge: i, bridgeLabel: list[i].label })));
        } catch (e) { /* one Drive down should not hide the others */ }
      }
      items.sort((a, b) => ((b.meta && b.meta.addedAt) || 0) - ((a.meta && a.meta.addedAt) || 0));
      return json(res, 200, { ok: true, count: items.length, items: items });
    }

    const bridge = list[idx === null ? 0 : idx];
    if (!bridge) return json(res, 400, { error: 'bad_bridge_index' });

    if (action === 'get' || action === 'ping') {
      const u = new URL(bridge.url);
      u.searchParams.set('token', bridge.token);
      u.searchParams.set('action', action);
      if (body.id) u.searchParams.set('id', String(body.id));
      const d = await getJson(u.toString());
      return json(res, 200, Object.assign({ bridge: idx === null ? 0 : idx }, d));
    }

    if (action === 'begin' || action === 'finish' || action === 'saveJson' || action === 'remove') {
      const payload = Object.assign({}, body, { token: bridge.token });
      delete payload.bridge;
      const d = await postJson(bridge.url, payload);
      return json(res, 200, Object.assign({ bridge: idx === null ? 0 : idx }, d));
    }

    return json(res, 400, { error: 'unknown_action' });
  } catch (e) {
    return json(res, 502, { error: 'bridge_unreachable', detail: String((e && e.message) || e).slice(0, 200) });
  }
}
