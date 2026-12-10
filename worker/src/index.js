// «Є світло?» — Cloudflare Worker: збирає графіки з hoe.com.ua, віддає їх PWA і надсилає push.
import {
  QUEUES, addDays, dayFingerprint, dayRanges, describeRanges, fmtDateHuman, fmtDuration, fmtTime,
  inQuietHours, kyivParts, placeOutages,
} from '../../web/js/core.js';
import { collectSchedule } from './collect.js';
import { sendPush } from './push.js';

const MIN = 60_000;
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /^android\.googleapis\.com$/];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra },
});

// ---------- Сховище (D1) ----------

async function getState(env, key) {
  const row = await env.DB.prepare('SELECT value FROM state WHERE key = ?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}

function putStateStmt(env, key, value) {
  return env.DB.prepare('INSERT INTO state (key, value, updated) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value = ?2, updated = ?3')
    .bind(key, JSON.stringify(value), Date.now());
}

function sentStmt(env, subId, key, value) {
  return env.DB.prepare('INSERT INTO sent (sub_id, key, value, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(sub_id, key) DO UPDATE SET value = ?3, at = ?4')
    .bind(subId, key, value, Date.now());
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// ---------- Дані ----------

/** Свіжий знімок + те, що вже знали (якщо джерело тимчасово недоступне або день зник зі стрічки). */
function mergeSnapshot(snap, prev) {
  const today = kyivParts(snap.fetchedAt).date;
  const days = {};
  for (const [d, v] of Object.entries(prev?.days || {})) if (d >= today) days[d] = v;
  Object.assign(days, snap.days);
  const plannedFailed = snap.errors.some((e) => /eventlist/.test(e));
  return {
    days,
    planned: plannedFailed ? (prev?.planned || []) : snap.planned,
    fetchedAt: snap.fetchedAt,
    errors: snap.errors,
  };
}

async function refreshSchedule(env) {
  const [snap, prev] = await Promise.all([collectSchedule(), getState(env, 'schedule')]);
  const schedule = mergeSnapshot(snap, prev);
  await putStateStmt(env, 'schedule', schedule).run();
  return { schedule, prev };
}

// ---------- Налаштування ----------

const MINUTE_CHOICES = [0, 5, 10, 15, 20, 30, 45, 60, 90, 120];
const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

export function cleanSettings(s = {}) {
  const places = (Array.isArray(s.places) ? s.places : []).slice(0, 6).map((p) => ({
    id: String(p?.id ?? '').slice(0, 40),
    name: String(p?.name ?? '').slice(0, 40),
    queue: QUEUES.includes(p?.queue) ? p.queue : null,
    street: p?.street ? String(p.street).slice(0, 100) : null,
    house: p?.house ? String(p.house).slice(0, 20) : null,
  })).filter((p) => p.id && p.queue);
  const mins = (v) => (MINUTE_CHOICES.includes(+v) ? +v : 0);
  return {
    places,
    beforeOff: mins(s.beforeOff),
    beforeOn: mins(s.beforeOn),
    onChange: !!s.onChange,
    digest: isTime(s.digest) ? s.digest : null,
    quiet: isTime(s.quiet?.from) && isTime(s.quiet?.to) ? { from: s.quiet.from, to: s.quiet.to } : null,
  };
}

const placeLabel = (p) => `«${p.name || 'Місце'}» (черга ${p.queue})`;

// ---------- Сповіщення ----------

function buildMessages(sub, settings, schedule, sentMap, now) {
  const { date: today, minutes } = kyivParts(now);
  const tomorrow = addDays(today, 1);
  const quiet = inQuietHours(settings.quiet, minutes);
  const msgs = [];
  const marks = [];
  const get = (k) => sentMap.get(`${sub.id}|${k}`);

  for (const place of settings.places) {
    const events = placeOutages(schedule, place);

    if (settings.beforeOff && !quiet) {
      for (const e of events) {
        if (e.start > now && e.start - settings.beforeOff * MIN <= now) {
          const key = `off:${place.id}:${e.start}`;
          if (get(key)) continue;
          const planned = e.kinds.includes('planned') && !e.kinds.includes('gpv') ? ' Планове відключення.' : '';
          msgs.push({
            title: '🔌 Скоро вимкнуть світло',
            body: `${placeLabel(place)}: через ${fmtDuration(e.start - now)}, о ${fmtTime(e.start)}. Увімкнуть о ${fmtTime(e.end)} (${fmtDuration(e.end - e.start)}).${planned}`,
            tag: `off-${place.id}`,
          });
          marks.push([key, '1']);
        }
      }
    }

    if (settings.beforeOn && !quiet) {
      for (const e of events) {
        if (e.start <= now && e.end > now && e.end - settings.beforeOn * MIN <= now) {
          const key = `on:${place.id}:${e.end}`;
          if (get(key)) continue;
          msgs.push({
            title: '💡 Скоро увімкнуть світло',
            body: `${placeLabel(place)}: через ${fmtDuration(e.end - now)}, о ${fmtTime(e.end)}.`,
            tag: `on-${place.id}`,
          });
          marks.push([key, '1']);
        }
      }
    }

    for (const date of [today, tomorrow]) {
      const key = `chg:${place.id}:${date}`;
      const fp = dayFingerprint(schedule, place, date);
      const prev = get(key);
      if (prev === undefined) { marks.push([key, fp ?? 'null']); continue; }
      if (fp === null || fp === prev) continue;
      if (!settings.onChange) { marks.push([key, fp]); continue; }
      if (quiet) continue; // надішлемо після тихих годин
      const isNew = prev === 'null';
      const when = date === today ? 'сьогодні' : 'завтра';
      msgs.push({
        title: isNew ? `📅 Графік на ${when} опубліковано` : `🔄 Графік на ${when} змінено`,
        body: `${placeLabel(place)}, ${fmtDateHuman(date)}: ${describeRanges(dayRanges(schedule, place, date))}`,
        tag: `chg-${place.id}-${date}`,
      });
      marks.push([key, fp]);
    }
  }

  if (settings.digest && settings.places.length) {
    const [h, m] = settings.digest.split(':').map(Number);
    const at = h * 60 + m;
    const key = `dig:${today}`;
    if (minutes >= at && minutes < at + 90 && !get(key)) {
      const known = !!schedule.days?.[today];
      const lines = settings.places.map((p) => `${p.name || 'Місце'} (${p.queue}): ${known ? describeRanges(dayRanges(schedule, p, today)) : 'графік ще не опубліковано'}`);
      msgs.push({ title: `☀️ Світло на сьогодні, ${fmtDateHuman(today)}`, body: lines.join('\n'), tag: 'digest' });
      marks.push([key, '1']);
    }
  }

  return { msgs: msgs.slice(0, 6), marks };
}

async function notifyAll(env, schedule, now = Date.now()) {
  const { results: subs } = await env.DB.prepare('SELECT * FROM subs').all();
  if (!subs.length) return { subs: 0, sent: 0 };
  const { results: sentRows } = await env.DB.prepare('SELECT sub_id, key, value FROM sent').all();
  const sentMap = new Map(sentRows.map((r) => [`${r.sub_id}|${r.key}`, r.value]));
  const stmts = [];
  let sent = 0;

  for (const sub of subs) {
    const settings = cleanSettings(JSON.parse(sub.settings || '{}'));
    const { msgs, marks } = buildMessages(sub, settings, schedule, sentMap, now);
    let gone = false;
    for (const msg of msgs) {
      try {
        const r = await sendPush(sub, { ...msg, url: env.APP_URL }, env);
        if (r.gone) { gone = true; break; }
        if (r.ok) sent++;
        else console.log('push failed', r.status, r.reason);
      } catch (e) { console.log('push error', e.message); }
    }
    if (gone) {
      stmts.push(env.DB.prepare('DELETE FROM subs WHERE id = ?').bind(sub.id));
      stmts.push(env.DB.prepare('DELETE FROM sent WHERE sub_id = ?').bind(sub.id));
      continue;
    }
    for (const [k, v] of marks) stmts.push(sentStmt(env, sub.id, k, v));
  }

  // Прибирання старих позначок раз на добу.
  if (kyivParts(now).minutes < 5) stmts.push(env.DB.prepare('DELETE FROM sent WHERE at < ?').bind(now - 4 * 86400_000));
  if (stmts.length) await env.DB.batch(stmts);
  return { subs: subs.length, sent };
}

// ---------- HTTP ----------

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

// Відомі push-сервіси + будь-який інший публічний HTTPS-хост (Samsung, Huawei тощо), але не IP-адреси й не локальні імена.
function validSubscription(s) {
  try {
    const u = new URL(s?.endpoint);
    const host = u.hostname;
    const known = PUSH_HOSTS.some((re) => re.test(host));
    const publicHost = host.includes('.') && !/^[\d.]+$/.test(host) && !host.includes(':')
      && !/(^|\.)(localhost|local|internal|lan)$/i.test(host);
    return u.protocol === 'https:' && (known || publicHost)
      && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string';
  } catch { return false; }
}

async function handle(req, env, ctx) {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  if (url.pathname === '/api/schedule' && req.method === 'GET') {
    let schedule = await getState(env, 'schedule');
    if (!schedule || Date.now() - schedule.fetchedAt > 15 * MIN) {
      ({ schedule } = await refreshSchedule(env));
    }
    return json(schedule, 200, { 'Cache-Control': 'public, max-age=60' });
  }

  if (url.pathname === '/api/vapid') return json({ publicKey: env.VAPID_PUBLIC_KEY });

  if (url.pathname === '/api/subscribe' && req.method === 'POST') {
    const body = await readJson(req);
    if (!validSubscription(body?.subscription)) {
      let host = '?'; try { host = new URL(body?.subscription?.endpoint).hostname; } catch { /* */ }
      console.log('subscribe rejected', host);
      return json({ error: `Некоректна підписка (${host})` }, 400);
    }
    const { endpoint, keys } = body.subscription;
    const settings = cleanSettings(body.settings);
    const id = await sha256hex(endpoint);
    const now = Date.now();
    const schedule = (await getState(env, 'schedule')) || { days: {}, planned: [] };
    const { date: today } = kyivParts(now);
    const stmts = [
      env.DB.prepare(`INSERT INTO subs (id, endpoint, p256dh, auth, settings, created, updated) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
        ON CONFLICT(id) DO UPDATE SET p256dh = ?3, auth = ?4, settings = ?5, updated = ?6`)
        .bind(id, endpoint, keys.p256dh, keys.auth, JSON.stringify(settings), now),
      env.DB.prepare("DELETE FROM sent WHERE sub_id = ? AND key LIKE 'chg:%'").bind(id),
    ];
    // Запам'ятати поточний стан графіка, щоб не слати «змінено» одразу після підписки.
    for (const p of settings.places) {
      for (const d of [today, addDays(today, 1)]) {
        stmts.push(sentStmt(env, id, `chg:${p.id}:${d}`, dayFingerprint(schedule, p, d) ?? 'null'));
      }
    }
    await env.DB.batch(stmts);
    return json({ ok: true, id, settings });
  }

  if (url.pathname === '/api/unsubscribe' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body?.endpoint) return json({ error: 'endpoint required' }, 400);
    const id = await sha256hex(body.endpoint);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM subs WHERE id = ?').bind(id),
      env.DB.prepare('DELETE FROM sent WHERE sub_id = ?').bind(id),
    ]);
    return json({ ok: true });
  }

  if (url.pathname === '/api/test' && req.method === 'POST') {
    const body = await readJson(req);
    const id = await sha256hex(body?.endpoint || '');
    const sub = await env.DB.prepare('SELECT * FROM subs WHERE id = ?').bind(id).first();
    if (!sub) return json({ error: 'Підписку не знайдено. Увімкніть сповіщення ще раз.' }, 404);
    const r = await sendPush(sub, { title: '✅ Сповіщення працюють', body: 'Так виглядатимуть нагадування про світло.', tag: 'test', url: env.APP_URL }, env);
    return json(r, r.ok ? 200 : 502);
  }

  // Діагностика: застосунок надсилає текст помилки (без особистих даних), зберігаємо останні 30.
  if (url.pathname === '/api/client-log' && req.method === 'POST') {
    const body = await readJson(req);
    const entry = {
      at: Date.now(),
      msg: String(body?.msg ?? '').slice(0, 300),
      ua: String(body?.ua ?? '').slice(0, 200),
      standalone: !!body?.standalone,
      perm: String(body?.perm ?? '').slice(0, 20),
    };
    console.log('client error', JSON.stringify(entry));
    const log = (await getState(env, 'client_log')) || [];
    log.unshift(entry);
    await putStateStmt(env, 'client_log', log.slice(0, 30)).run();
    return json({ ok: true });
  }

  if (url.pathname === '/' || url.pathname === '/api/health') {
    const schedule = await getState(env, 'schedule');
    return json({ ok: true, app: env.APP_URL, fetchedAt: schedule?.fetchedAt ?? null, days: Object.keys(schedule?.days || {}), errors: schedule?.errors ?? [] });
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    try { return await handle(req, env, ctx); }
    catch (e) { console.log('error', e.stack || e); return json({ error: 'Внутрішня помилка' }, 500); }
  },
  async scheduled(event, env, ctx) {
    const { schedule } = await refreshSchedule(env);
    const r = await notifyAll(env, schedule);
    console.log('cron', JSON.stringify({ days: Object.keys(schedule.days), planned: schedule.planned.length, errors: schedule.errors, ...r }));
  },
};

export { buildMessages, mergeSnapshot };
