// Shared helpers: storage, auth tokens, phone handling and the WhatsApp Cloud API client.
import crypto from 'node:crypto';
import { getStore } from '@netlify/blobs';

export const env = (k) => process.env[k] || '';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- storage (Netlify Blobs, persistent) ---------- */
const store = () => getStore({ name: 'mauli', consistency: 'strong' });
export const blobs = store;
export const db = {
  async get(key, fallback) {
    const v = await store().get(key, { type: 'json' });
    return v ?? fallback;
  },
  set: (key, value) => store().setJSON(key, value),
};

/* ---------- HTTP helpers ---------- */
export const cors = () => ({
  'access-control-allow-origin': env('ALLOWED_ORIGIN') || '*',
  'access-control-allow-headers': 'content-type,authorization',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
});
export const J = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors() },
  });

/* ---------- auth (password -> signed, expiring token) ---------- */
const sign = (s) => crypto.createHmac('sha256', env('SESSION_SECRET')).update(s).digest('base64url');
export const eq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
export function makeToken() {
  const p = Buffer.from(JSON.stringify({ exp: Date.now() + 12 * 3600e3 })).toString('base64url');
  return p + '.' + sign(p);
}
export function checkToken(t) {
  if (!t || !env('SESSION_SECRET')) return false;
  const [p, s] = String(t).split('.');
  if (!p || !s || !eq(s, sign(p))) return false;
  try {
    return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > Date.now();
  } catch {
    return false;
  }
}
export const sigFor = (id) => sign('send:' + id);

/* ---------- phone numbers: store as digits with country code ---------- */
export function normPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) d = '91' + d;
  else if (d.length === 11 && d[0] === '0') d = '91' + d.slice(1);
  if (d.startsWith('91') && !/^91[6-9]\d{9}$/.test(d)) return null;
  return /^[1-9]\d{9,14}$/.test(d) ? d : null;
}

/* ---------- WhatsApp Cloud API ---------- */
// Template parameters cannot contain new lines, tabs or 4+ consecutive spaces.
export const clean = (m) =>
  String(m).replace(/\t+/g, ' ').replace(/\s*\n+\s*/g, ' | ').replace(/ {4,}/g, '   ').trim();

export async function waSend(to, message) {
  const token = env('WHATSAPP_TOKEN');
  const pid = env('WHATSAPP_PHONE_NUMBER_ID');
  const mode = env('WHATSAPP_SEND_MODE') || 'template';
  if (!token || !pid) return { ok: false, error: 'WhatsApp credentials are not configured' };
  if (mode === 'template' && !env('WHATSAPP_TEMPLATE_NAME'))
    return { ok: false, error: 'WHATSAPP_TEMPLATE_NAME is not configured' };
  const payload =
    mode === 'text'
      ? { messaging_product: 'whatsapp', to, type: 'text', text: { body: message, preview_url: false } }
      : {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: env('WHATSAPP_TEMPLATE_NAME'),
            language: { code: env('WHATSAPP_TEMPLATE_LANG') || 'en' },
            components: [{ type: 'body', parameters: [{ type: 'text', text: clean(message) }] }],
          },
        };
  const url = `https://graph.facebook.com/${env('GRAPH_VERSION') || 'v23.0'}/${pid}/messages`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.messages?.[0]?.id) return { ok: true, id: j.messages[0].id };
      if ((r.status === 429 || r.status >= 500) && attempt < 2) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      const e = j.error || {};
      return { ok: false, error: `${e.code || r.status}: ${e.message || 'Request failed'}`.slice(0, 200) };
    } catch {
      if (attempt < 2) await sleep(800);
    }
  }
  return { ok: false, error: 'Network error' };
}

/* ---------- notice delivery (runs inside the background function) ---------- */
export async function processNotice(id) {
  let n = await db.get('notice:' + id, null);
  if (!n) return;
  if (n.status === 'sending' && Date.now() - (n.lockAt || 0) < 10 * 60e3) return; // already running
  n.status = 'sending';
  n.lockAt = Date.now();
  await db.set('notice:' + id, n);
  const todo = n.recipients.filter((r) => r.state === 'queued').map((r) => r.mid);
  for (let i = 0; i < todo.length; i += 5) {
    const results = await Promise.all(
      todo.slice(i, i + 5).map(async (mid) => {
        const r = n.recipients.find((x) => x.mid === mid);
        return [mid, await waSend(r.phone, n.message)];
      })
    );
    n = await db.get('notice:' + id, n); // pick up webhook updates made meanwhile
    for (const [mid, o] of results) {
      const r = n.recipients.find((x) => x.mid === mid);
      if (o.ok) Object.assign(r, { state: 'accepted', wamid: o.id, error: '' });
      else Object.assign(r, { state: 'failed', error: o.error });
    }
    n.lockAt = Date.now();
    await db.set('notice:' + id, n);
    await sleep(250);
  }
  n = await db.get('notice:' + id, n);
  n.status = 'done';
  await db.set('notice:' + id, n);
}

export const counts = (n) => {
  const c = { total: n.recipients.length, queued: 0, ok: 0, delivered: 0, failed: 0 };
  for (const r of n.recipients) {
    if (r.state === 'queued') c.queued++;
    else if (r.state === 'failed') c.failed++;
    else {
      c.ok++;
      if (r.state === 'delivered' || r.state === 'read') c.delivered++;
    }
  }
  return c;
};
