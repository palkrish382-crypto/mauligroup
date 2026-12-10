// Mauli Group API: members, join requests, notices, WhatsApp webhook.
import crypto from 'node:crypto';
import {
  db, blobs, J, cors, env, sleep, eq, makeToken, checkToken, sigFor, normPhone, counts, waSend, smsSend, callmebotSend, waMissing,
} from '../lib/core.mjs';

const bad = (m, s = 400) => J({ error: m }, s);
const trim = (v, n) => String(v ?? '').trim().slice(0, n);
const readBody = async (req) => { try { return await req.json(); } catch { return {}; } };
const now = () => new Date().toISOString();

/* Forward a new lead to the admin's number by WhatsApp AND SMS (server-side; the visitor never sees either).
   Never blocks or breaks the form: each result is stored with the lead so the admin can see it and resend. */
async function notifyAdmin(waText, smsText) {
  const to = normPhone(env('ADMIN_NOTIFY_PHONE') || '917767048859');
  const timeout = (p) => Promise.race([p, sleep(7000).then(() => 'failed: Timed out')]);
  const viaWhatsApp = async () => {
    const official = env('WHATSAPP_TOKEN') && env('WHATSAPP_PHONE_NUMBER_ID') ? await waSend(to, waText) : { ok: false, error: 'not configured' };
    if (official.ok) return 'sent';
    const cmb = await callmebotSend(to, waText); // free fallback when the official API is missing or fails
    if (cmb.ok) return 'sent (CallMeBot)';
    const errs = [official, cmb].filter((r) => r.error !== 'not configured').map((r) => r.error);
    return errs.length ? 'failed: ' + errs.join(' / ') : 'not configured';
  };
  const viaSms = async () => {
    const r = await smsSend(to, smsText);
    return r.ok ? 'sent' : r.error === 'not configured' ? 'not configured' : 'failed: ' + r.error;
  };
  const [whatsapp, sms] = await Promise.all([timeout(viaWhatsApp()), timeout(viaSms())]);
  return { whatsapp, sms };
}
const leadAlert = (m) => notifyAdmin(
  `New enquiry | Name: ${m.name} | Mobile: +${m.phone} | Subject: ${m.subject} | Message: ${m.message}`,
  `Mauli Group enquiry from ${m.name} (+${m.phone}). Subject: ${m.subject}. ${m.message}`);
async function recordNotify(listKey, id, status) {
  const list = await db.get(listKey, []);
  const x = list.find((m) => m.id === id);
  if (x) { x.notify = status; await db.set(listKey, list); }
}
const RANK = { queued: 0, accepted: 1, delivered: 2, read: 3 };

/* ---- members ---- */
function validate(b, list, id) {
  const name = trim(b.name, 80);
  if (name.length < 2) return { err: 'Enter the full name' };
  const phone = normPhone(b.phone);
  if (!phone) return { err: 'Enter a valid WhatsApp mobile number' };
  if (list.some((x) => x.phone === phone && x.id !== id))
    return { err: 'A member with this mobile number already exists', code: 409 };
  return {
    m: {
      name, phone,
      designation: trim(b.designation, 60) || 'Member',
      address: trim(b.address, 200),
      optIn: !!b.optIn,
    },
  };
}
async function savePhoto(m, dataUrl) {
  const x = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!x || x[1].length > 200000) throw new Error('Photo must be a JPEG under 150 KB');
  await blobs().set('photo:' + m.id, x[1]);
  m.hasPhoto = true;
  m.pv = Date.now();
}
function stampConsent(m, prev) {
  if (m.optIn && !prev?.optIn) { m.consentAt = now(); delete m.optOutAt; }
  else if (!m.optIn && prev?.optIn) m.optOutAt = now();
  else if (prev) { m.consentAt = prev.consentAt; m.optOutAt = prev.optOutAt; }
}

/* ---- webhook ---- */
async function handleWebhook(payload) {
  const ids = (await db.get('notices', [])).slice(0, 30);
  const updates = [];
  const stops = [];
  for (const e of payload.entry || [])
    for (const c of e.changes || []) {
      for (const s of c.value?.statuses || []) updates.push(s);
      for (const m of c.value?.messages || []) {
        const t = String(m.text?.body || '').trim().toUpperCase();
        if (['STOP', 'UNSUBSCRIBE'].includes(t)) stops.push(String(m.from));
      }
    }
  if (updates.length) {
    for (const nid of ids) {
      const n = await db.get('notice:' + nid, null);
      if (!n) continue;
      let changed = false;
      for (const s of updates) {
        const r = n.recipients.find((x) => x.wamid === s.id);
        if (!r) continue;
        if (s.status === 'failed') {
          r.state = 'failed';
          r.error = trim(`${s.errors?.[0]?.code || ''}: ${s.errors?.[0]?.title || 'Delivery failed'}`, 200);
          changed = true;
        } else {
          const st = s.status === 'sent' ? 'accepted' : s.status;
          if (RANK[st] !== undefined && RANK[st] > (RANK[r.state] ?? -1)) { r.state = st; changed = true; }
        }
      }
      if (changed) await db.set('notice:' + nid, n);
    }
  }
  if (stops.length) {
    const list = await db.get('members', []);
    let changed = false;
    for (const m of list)
      if (m.optIn && stops.includes(m.phone)) { m.optIn = false; m.optOutAt = now(); changed = true; }
    if (changed) await db.set('members', list);
  }
}

export default async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
  const url = new URL(req.url);
  const route = url.pathname.replace(/^.*\/api\/?/, '').replace(/\/+$/, '');
  const seg = route.split('/');
  const M = req.method;
  try {
    /* ----- public ----- */
    if (route === 'members' && M === 'GET') {
      const list = await db.get('members', []);
      return J(list.map((m) => ({ id: m.id, mid: m.mid, name: m.name, designation: m.designation, photo: m.hasPhoto ? m.pv : 0 })));
    }
    if (seg[0] === 'photo' && M === 'GET') {
      const b64 = await blobs().get('photo:' + seg[1], { type: 'text' });
      if (!b64) return new Response('Not found', { status: 404, headers: cors() });
      return new Response(Buffer.from(b64, 'base64'), {
        headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400', ...cors() },
      });
    }
    if (route === 'join' && M === 'POST') {
      const b = await readBody(req);
      const name = trim(b.name, 80), area = trim(b.area, 60), intro = trim(b.intro, 300);
      const phone = normPhone(b.mobile);
      if (name.length < 2 || !phone || area.length < 2 || intro.length < 10) return bad('Please check the form fields');
      const list = await db.get('requests', []);
      if (list.length >= 500) return bad('Too many pending requests. Please try later.', 429);
      if (!list.some((x) => x.phone === phone)) {
        const id = crypto.randomUUID();
        list.push({ id, name, phone, area, intro, consent: !!b.consent, at: now() });
        await db.set('requests', list);
        await recordNotify('requests', id, await notifyAdmin(
          `New join request | Name: ${name} | Mobile: +${phone} | Area: ${area} | About: ${intro}`,
          `Mauli Group join request from ${name} (+${phone}), ${area}. ${intro}`));
      }
      return J({ ok: true }, 201);
    }
    if (route === 'contact' && M === 'POST') {
      const b = await readBody(req);
      const name = trim(b.name, 80), subject = trim(b.subject, 100), message = trim(b.message, 500);
      const phone = normPhone(b.mobile), key = trim(b.key, 80);
      if (name.length < 2 || !phone || subject.length < 3 || message.length < 10) return bad('Please check the form fields');
      const first = await db.get('messages', []);
      if (key && first.some((x) => x.key === key)) return J({ ok: true, duplicate: true }); // double tap / retry
      if (first.length >= 1000) return bad('Inbox is full. Please try again later.', 429);
      const item = { id: crypto.randomUUID(), key, name, phone, subject, message, at: now(), read: false };
      let saved = false;
      for (let attempt = 0; attempt < 3 && !saved; attempt++) {
        const list = await db.get('messages', []);
        if (!list.some((x) => x.id === item.id)) { list.unshift(item); await db.set('messages', list); }
        saved = (await db.get('messages', [])).some((x) => x.id === item.id); // read back: confirm it is really stored
      }
      if (!saved) return bad('Could not save the message', 500);
      await recordNotify('messages', item.id, await leadAlert(item));
      return J({ ok: true, id: item.id }, 201);
    }
    if (route === 'login' && M === 'POST') {
      const { password } = await readBody(req);
      if (!env('ADMIN_PASSWORD') || !env('SESSION_SECRET'))
        return bad('Server is not configured: set ADMIN_PASSWORD and SESSION_SECRET', 500);
      if (!eq(String(password || ''), env('ADMIN_PASSWORD'))) { await sleep(700); return bad('Incorrect password', 401); }
      return J({ token: makeToken() });
    }
    if (route === 'webhook') {
      if (M === 'GET') {
        const ok = url.searchParams.get('hub.mode') === 'subscribe' &&
          env('WHATSAPP_VERIFY_TOKEN') && eq(url.searchParams.get('hub.verify_token') || '', env('WHATSAPP_VERIFY_TOKEN'));
        return ok ? new Response(url.searchParams.get('hub.challenge') || '', { status: 200 }) : new Response('Forbidden', { status: 403 });
      }
      if (M === 'POST') {
        const raw = await req.text();
        if (env('WHATSAPP_APP_SECRET')) {
          const exp = 'sha256=' + crypto.createHmac('sha256', env('WHATSAPP_APP_SECRET')).update(raw).digest('hex');
          if (!eq(req.headers.get('x-hub-signature-256') || '', exp)) return new Response('Forbidden', { status: 403 });
        }
        try { await handleWebhook(JSON.parse(raw)); } catch (e) { console.error('webhook', e.message); }
        return new Response('ok', { status: 200 });
      }
    }

    /* ----- admin only ----- */
    if (seg[0] !== 'admin') return bad('Not found', 404);
    if (!checkToken((req.headers.get('authorization') || '').replace(/^Bearer /, ''))) return bad('Please sign in again', 401);

    if (seg[1] === 'status' && M === 'GET') { const missing = waMissing(); return J({ ready: !missing.length, missing }); }
    if (seg[1] === 'test-alert' && M === 'POST')
      return J(await notifyAdmin('Mauli Group test alert: your WhatsApp alerts are working.', 'Mauli Group test alert: your SMS alerts are working.'));

    if (seg[1] === 'members') {
      const list = await db.get('members', []);
      if (M === 'GET' && !seg[2]) return J(list);
      if (M === 'POST' && !seg[2]) {
        const b = await readBody(req);
        const r = validate(b, list, null);
        if (r.err) return bad(r.err, r.code);
        const seq = (await db.get('seq', 0)) + 1;
        const m = { id: crypto.randomUUID(), mid: 'MG-' + String(seq).padStart(4, '0'), ...r.m, createdAt: now() };
        stampConsent(m, null);
        if (b.photo) await savePhoto(m, b.photo);
        await db.set('seq', seq);
        list.push(m);
        await db.set('members', list);
        return J(m, 201);
      }
      const i = list.findIndex((x) => x.id === seg[2]);
      if (i < 0) return bad('Member not found', 404);
      if (M === 'PUT') {
        const b = await readBody(req);
        const r = validate(b, list, seg[2]);
        if (r.err) return bad(r.err, r.code);
        const m = { ...list[i], ...r.m };
        stampConsent(m, list[i]);
        if (b.photo) await savePhoto(m, b.photo);
        else if (b.removePhoto) { await blobs().delete('photo:' + m.id); m.hasPhoto = false; m.pv = 0; }
        list[i] = m;
        await db.set('members', list);
        return J(m);
      }
      if (M === 'DELETE') {
        await blobs().delete('photo:' + seg[2]);
        list.splice(i, 1);
        await db.set('members', list);
        return J({ ok: true });
      }
    }

    if (seg[1] === 'messages') {
      const list = await db.get('messages', []);
      if (M === 'GET' && !seg[2]) return J(list);
      const i = list.findIndex((x) => x.id === seg[2]);
      if (i < 0) return bad('Message not found', 404);
      if (M === 'POST' && seg[3] === 'notify') { list[i].notify = await leadAlert(list[i]); await db.set('messages', list); return J(list[i]); }
      if (M === 'PUT') { list[i].read = !!(await readBody(req)).read; await db.set('messages', list); return J(list[i]); }
      if (M === 'DELETE') { list.splice(i, 1); await db.set('messages', list); return J({ ok: true }); }
    }

    if (seg[1] === 'requests') {
      const list = await db.get('requests', []);
      if (M === 'GET') return J(list);
      if (M === 'DELETE') { await db.set('requests', list.filter((x) => x.id !== seg[2])); return J({ ok: true }); }
    }

    if (seg[1] === 'notices') {
      const index = await db.get('notices', []);
      if (M === 'GET' && !seg[2]) {
        const out = [];
        for (const id of index.slice(0, 30)) {
          const n = await db.get('notice:' + id, null);
          if (n) out.push({ id, message: n.message, createdAt: n.createdAt, mode: n.mode, status: n.status, ...counts(n) });
        }
        return J(out);
      }
      if (M === 'GET') {
        const n = await db.get('notice:' + seg[2], null);
        return n ? J({ ...n, ...counts(n) }) : bad('Notice not found', 404);
      }
      if (M === 'POST' && !seg[2]) {
        const b = await readBody(req);
        const message = String(b.message || '').trim();
        if (!message || message.length > 900) return bad('Write a notice of up to 900 characters');
        const missing = waMissing();
        if (missing.length) return bad('WhatsApp is not set up yet. Add these in Netlify: ' + missing.join(', '));
        const key = trim(b.key, 80);
        const keys = await db.get('notice-keys', {});
        if (key && keys[key]) return J({ id: keys[key], duplicate: true });
        const members = await db.get('members', []);
        const pick = b.mode === 'selected' ? new Set(Array.isArray(b.memberIds) ? b.memberIds : []) : null;
        const recipients = members
          .filter((m) => m.optIn && m.phone && (!pick || pick.has(m.id)))
          .map((m) => ({ mid: m.id, name: m.name, phone: m.phone, state: 'queued', wamid: '', error: '' }));
        if (!recipients.length) return bad('No opted-in members to send to');
        const id = crypto.randomUUID();
        await db.set('notice:' + id, { id, message, createdAt: now(), mode: pick ? 'selected' : 'all', status: 'queued', recipients });
        await db.set('notices', [id, ...index].slice(0, 200));
        if (key) { keys[key] = id; await db.set('notice-keys', Object.fromEntries(Object.entries(keys).slice(-200))); }
        await trigger(url.origin, id);
        return J({ id, total: recipients.length }, 201);
      }
      if (M === 'POST' && seg[3] === 'retry') {
        const n = await db.get('notice:' + seg[2], null);
        if (!n) return bad('Notice not found', 404);
        for (const r of n.recipients) if (r.state === 'failed') Object.assign(r, { state: 'queued', error: '' });
        n.status = 'queued';
        await db.set('notice:' + seg[2], n);
        await trigger(url.origin, seg[2]);
        return J({ ok: true });
      }
    }
    return bad('Not found', 404);
  } catch (e) {
    console.error('api error', route, e.message);
    return bad(e.message && e.message.startsWith('Photo') ? e.message : 'Server error', 500);
  }
};

async function trigger(origin, id) {
  try {
    await fetch(origin + '/.netlify/functions/send-background', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, sig: sigFor(id) }),
    });
  } catch (e) {
    console.error('trigger failed', e.message); // notice stays queued; admin can press Retry
  }
}