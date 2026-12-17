// «Є світло?» — Cloudflare Worker: збирає графіки з hoe.com.ua, віддає їх PWA і надсилає push.
import {
  QUEUES, addDays, dayFingerprint, emergencyDoneFor, emergencyFor, dayRanges, describeRanges, fmtDateHuman, fmtDuration, fmtTime as fmtTimeTz,
  inQuietHours, fmtMinutes, kyivParts, placeOutages, TZ, describeDay, partsIn, unknownRanges, validTz, zoneToEpoch,
} from '../../web/js/core.js';
import { collectSchedule } from './collect.js';
import { sendPush } from './push.js';

const MIN = 60_000;
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /^android\.googleapis\.com$/];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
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

function countStmt(env, metric, n = 1, now = Date.now()) {
  return env.DB.prepare('INSERT INTO daily (date, metric, n) VALUES (?1, ?2, ?3) ON CONFLICT(date, metric) DO UPDATE SET n = n + ?3')
    .bind(kyivParts(now).date, metric, n);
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
  // Учорашню добу теж тримаємо: у поясах на захід від Києва (Польща) «сьогодні» починається ще в ній.
  for (const [d, v] of Object.entries(prev?.days || {})) if (d >= addDays(today, -1)) days[d] = v;
  Object.assign(days, snap.days);
  // Якщо джерело не відповіло — лишаємо попередні дані, а не порожній список.
  const failed = (src) => snap.errors.some((e) => e.startsWith(`${src}:`));

  // Аварія, що зникла зі списку обленерго, — усунута. Запам'ятовуємо її на 36 год (шкала дня, «Світло повернули»).
  // Подію впізнаємо за часом початку: обленерго може дописувати будинки, але початок не змінює.
  let emergency, emergencyDone = (prev?.emergencyDone || []).filter((e) => e.resolvedAt > snap.fetchedAt - 36 * 3600_000);
  if (failed('emergency')) emergency = prev?.emergency || [];
  else {
    emergency = snap.emergency || [];
    const active = new Set(emergency.map((e) => e.start));
    emergencyDone = emergencyDone.filter((e) => !active.has(e.start)); // аварію відновили в списку — знову активна
    for (const e of prev?.emergency || []) {
      if (!active.has(e.start) && !emergencyDone.some((d) => d.start === e.start)) emergencyDone.push({ ...e, resolvedAt: snap.fetchedAt });
    }
  }
  return {
    days,
    planned: failed('planned') ? (prev?.planned || []) : (snap.planned || []),
    emergency,
    emergencyDone,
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
    emergency: s.emergency !== false, // за замовчуванням увімкнено (і для старих підписок)
    digest: isTime(s.digest) ? s.digest : null,
    quiet: isTime(s.quiet?.from) && isTime(s.quiet?.to) ? { from: s.quiet.from, to: s.quiet.to } : null,
    tz: validTz(s.tz) ? s.tz : TZ, // пояс телефона: у ньому час у сповіщеннях, тихі години й ранкове зведення
  };
}

const placeLabel = (p) => `«${p.name || 'Місце'}» (черга ${p.queue})`;

// ---------- Сповіщення ----------

function buildMessages(sub, settings, schedule, sentMap, now) {
  const tz = settings.tz || TZ;
  const fmtTime = (ts) => fmtTimeTz(ts, tz);
  // Доби графіка — київські; час на годиннику підписника — за його поясом.
  const today = kyivParts(now).date;
  const tomorrow = addDays(today, 1);
  const { date: localToday, minutes } = partsIn(now, tz);
  const quiet = inQuietHours(settings.quiet, minutes);
  const msgs = [];
  const marks = [];
  const get = (k) => sentMap.get(`${sub.id}|${k}`);

  for (const place of settings.places) {
    // Нагадування — лише за графіком і плановими: в аварійних немає точного часу відновлення.
    const events = placeOutages(schedule, place, { emergency: false });

    // Аварійне на адресі: одне повідомлення, коли воно з'явилось (тихі години — відкладаємо).
    if (settings.emergency && !quiet) {
      for (const e of emergencyFor(schedule, place)) {
        const key = `em:${place.id}:${e.start}`;
        if (get(key)) continue; // аварія триває, доки вона в списку обленерго, навіть якщо орієнтовний час минув
        msgs.push({
          title: '⚠️ Аварійне відключення',
          body: `${placeLabel(place)}: аварія на вашій адресі з ${fmtTime(e.start)}. ${e.end > now ? `Світло орієнтовно до ${fmtTime(e.end)} — точний час обленерго не повідомляє.` : 'Час відновлення поки невідомий.'}`,
          tag: `em-${place.id}`,
        });
        marks.push([key, '1']);
      }
      // Аварію усунули — лише тим, кому ми про неї повідомляли, і не пізніше ніж через 12 год.
      for (const e of emergencyDoneFor(schedule, place)) {
        const key = `emr:${place.id}:${e.start}`;
        if (get(key) || !get(`em:${place.id}:${e.start}`) || now - e.resolvedAt > 12 * 3600_000) continue;
        // На адресі ще інша аварія — світло не повернули; позначаємо мовчки.
        if (emergencyFor(schedule, place).some((x) => x.start <= now)) { marks.push([key, '1']); continue; }
        const sched = events.find((x) => x.start <= now && now < x.end);
        msgs.push(sched
          ? { title: '✅ Аварію усунуто', body: `${placeLabel(place)}: аварію усунуто близько ${fmtTime(e.resolvedAt)}, але зараз відключення за графіком до ${fmtTime(sched.end)}.`, tag: `em-${place.id}` }
          : { title: '💡 Світло повернули', body: `${placeLabel(place)}: аварію усунуто близько ${fmtTime(e.resolvedAt)} (була з ${fmtTime(e.start)}).`, tag: `em-${place.id}` });
        marks.push([key, '1']);
      }
    }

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
      const when = date === localToday ? 'сьогодні' : date === addDays(localToday, 1) ? 'завтра' : fmtDateHuman(date);
      msgs.push({
        title: isNew ? `📅 Графік на ${when} опубліковано` : `🔄 Графік на ${when} змінено`,
        body: `${placeLabel(place)}, ${fmtDateHuman(date)}: ${describeDay(schedule, place, date, tz)}`,
        tag: `chg-${place.id}-${date}`,
      });
      marks.push([key, fp]);
    }
  }

  if (settings.digest && settings.places.length) {
    const [h, m] = settings.digest.split(':').map(Number);
    const at = h * 60 + m;
    const key = `dig:${localToday}`;
    if (minutes >= at && minutes < at + 90 && !get(key)) {
      // Доба — за поясом підписника; частина без графіка (напр. остання година в Польщі) — окремою приміткою.
      const unknown = unknownRanges(schedule, localToday, tz);
      const dayLen = Math.round((zoneToEpoch(addDays(localToday, 1), 0, tz) - zoneToEpoch(localToday, 0, tz)) / MIN);
      const known = !(unknown.length === 1 && unknown[0].from === 0 && unknown[0].to >= dayLen);
      const tail = unknown.find((u) => u.to >= dayLen && u.from > 0);
      const lines = settings.places.map((p) => `${p.name || 'Місце'} (${p.queue}): ${known
        ? describeRanges(dayRanges(schedule, p, localToday, { emergency: false, tz })) + (tail ? ` (після ${fmtMinutes(tail.from)} — ще невідомо)` : '')
        : 'графік ще не опубліковано'}`);
      msgs.push({ title: `☀️ Світло на сьогодні, ${fmtDateHuman(localToday)}`, body: lines.join('\n'), tag: 'digest' });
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
  let sent = 0, failed = 0;

  for (const sub of subs) {
    const settings = cleanSettings(JSON.parse(sub.settings || '{}'));
    const { msgs, marks } = buildMessages(sub, settings, schedule, sentMap, now);
    let gone = false;
    for (const msg of msgs) {
      try {
        const r = await sendPush(sub, { ...msg, url: env.APP_URL }, env);
        if (r.gone) { gone = true; break; }
        if (r.ok) sent++;
        else { failed++; console.log('push failed', r.status, r.reason); }
      } catch (e) { failed++; console.log('push error', e.message); }
    }
    if (gone) {
      stmts.push(env.DB.prepare('DELETE FROM subs WHERE id = ?').bind(sub.id));
      stmts.push(env.DB.prepare('DELETE FROM sent WHERE sub_id = ?').bind(sub.id));
      stmts.push(countStmt(env, 'expired', 1, now));
      continue;
    }
    for (const [k, v] of marks) stmts.push(sentStmt(env, sub.id, k, v));
  }
  if (sent) stmts.push(countStmt(env, 'push_sent', sent, now));
  if (failed) stmts.push(countStmt(env, 'push_failed', failed, now));

  // Прибирання старих позначок і відвідувань раз на добу.
  if (kyivParts(now).minutes < 5) {
    stmts.push(env.DB.prepare('DELETE FROM sent WHERE at < ?').bind(now - 4 * 86400_000));
    stmts.push(env.DB.prepare('DELETE FROM visits WHERE date < ?').bind(addDays(kyivParts(now).date, -90)));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { subs: subs.length, sent };
}

// ---------- Статистика (лише агреговані дані) ----------

async function isAdmin(req, env) {
  const expected = String(env.ADMIN_TOKEN || '').replace(/^﻿/, '').trim();
  const given = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!expected || !given) return false;
  return (await sha256hex(expected)) === (await sha256hex(given)); // порівняння хешів однакової довжини
}

function platformOf(endpoint) {
  const host = (() => { try { return new URL(endpoint).hostname; } catch { return ''; } })();
  if (/apple\.com$/.test(host)) return 'iPhone / iPad';
  if (/googleapis\.com$/.test(host)) return 'Android / Chrome';
  if (/mozilla\.com$/.test(host)) return 'Firefox';
  if (/windows\.com$/.test(host)) return 'Windows / Edge';
  return 'Інше';
}

async function buildStats(env, now = Date.now()) {
  const today = kyivParts(now).date;
  const from = (n) => addDays(today, -(n - 1));
  const q = (sql, ...args) => env.DB.prepare(sql).bind(...args);
  const [visitsDaily, act1, act7, act30, plat30, inst30, daily, subsRes, schedule, clientLog] = await Promise.all([
    q('SELECT date, COUNT(*) AS n FROM visits WHERE date >= ? GROUP BY date', from(30)).all(),
    q('SELECT COUNT(DISTINCT device) AS n FROM visits WHERE date >= ?', from(1)).first(),
    q('SELECT COUNT(DISTINCT device) AS n FROM visits WHERE date >= ?', from(7)).first(),
    q('SELECT COUNT(DISTINCT device) AS n FROM visits WHERE date >= ?', from(30)).first(),
    q('SELECT platform, COUNT(DISTINCT device) AS n FROM visits WHERE date >= ? GROUP BY platform', from(30)).all(),
    q('SELECT COUNT(DISTINCT device) AS n FROM visits WHERE date >= ? AND installed = 1', from(30)).first(),
    q('SELECT date, metric, n FROM daily WHERE date >= ?', from(30)).all(),
    env.DB.prepare('SELECT endpoint, settings, created FROM subs').all(),
    getState(env, 'schedule'),
    getState(env, 'client_log'),
  ]);

  const subs = subsRes.results;
  const byPlatform = {}, byQueue = {}, newByDay = {};
  const usage = { beforeOff: 0, beforeOn: 0, onChange: 0, emergency: 0, digest: 0, quiet: 0 };
  let places = 0, withAddress = 0;
  for (const s of subs) {
    const p = platformOf(s.endpoint);
    byPlatform[p] = (byPlatform[p] || 0) + 1;
    const st = cleanSettings(JSON.parse(s.settings || '{}'));
    for (const pl of st.places) {
      places++;
      if (pl.street) withAddress++;
      byQueue[pl.queue] = (byQueue[pl.queue] || 0) + 1;
    }
    if (st.beforeOff) usage.beforeOff++;
    if (st.beforeOn) usage.beforeOn++;
    if (st.onChange) usage.onChange++;
    if (st.emergency) usage.emergency++;
    if (st.digest) usage.digest++;
    if (st.quiet) usage.quiet++;
    const d = kyivParts(s.created).date;
    newByDay[d] = (newByDay[d] || 0) + 1;
  }

  const days = Array.from({ length: 30 }, (_, i) => addDays(today, i - 29)); // від найстарішого до сьогодні
  const visitsMap = Object.fromEntries(visitsDaily.results.map((r) => [r.date, r.n]));
  const metric = (m) => Object.fromEntries(daily.results.filter((r) => r.metric === m).map((r) => [r.date, r.n]));
  const sent = metric('push_sent'), failed = metric('push_failed');
  return {
    generatedAt: now,
    active: { today: act1?.n || 0, week: act7?.n || 0, month: act30?.n || 0, installed30: inst30?.n || 0 },
    platforms30: Object.fromEntries(plat30.results.map((r) => [r.platform, r.n])),
    subscribers: { total: subs.length, byPlatform, places, withAddress, byQueue: Object.fromEntries(QUEUES.map((qq) => [qq, byQueue[qq] || 0])), usage },
    series: days.map((date) => ({
      date, devices: visitsMap[date] || 0, pushSent: sent[date] || 0, pushFailed: failed[date] || 0, newSubs: newByDay[date] || 0,
    })),
    totals30: {
      pushSent: Object.values(sent).reduce((a, b) => a + b, 0),
      pushFailed: Object.values(failed).reduce((a, b) => a + b, 0),
      unsubscribe: Object.values(metric('unsubscribe')).reduce((a, b) => a + b, 0),
      expired: Object.values(metric('expired')).reduce((a, b) => a + b, 0),
    },
    schedule: schedule ? { fetchedAt: schedule.fetchedAt, days: Object.keys(schedule.days || {}), planned: (schedule.planned || []).length, emergency: (schedule.emergency || []).length, errors: schedule.errors || [] } : null,
    clientLog: (clientLog || []).slice(0, 20),
  };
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
    // Анонімний лічильник: випадковий id пристрою з localStorage, платформа, чи встановлено.
    const device = url.searchParams.get('d');
    if (device && /^[a-z0-9-]{8,40}$/i.test(device)) {
      const platform = ['ios', 'android', 'desktop'].includes(url.searchParams.get('p')) ? url.searchParams.get('p') : 'other';
      ctx.waitUntil(env.DB.prepare('INSERT OR IGNORE INTO visits (date, device, platform, installed) VALUES (?, ?, ?, ?)')
        .bind(kyivParts().date, device, platform, url.searchParams.get('i') === '1' ? 1 : 0).run().catch(() => {}));
    }
    // fresh=1 — користувач натиснув «Оновити»: перечитати обленерго, якщо дані старші за хвилину
    // (обмеження, щоб часті натискання не навантажували hoe.com.ua).
    const fresh = url.searchParams.get('fresh') === '1';
    let schedule = await getState(env, 'schedule');
    if (!schedule || Date.now() - schedule.fetchedAt > (fresh ? MIN : 15 * MIN)) {
      ({ schedule } = await refreshSchedule(env));
    }
    return json(schedule, 200, { 'Cache-Control': fresh ? 'no-store' : 'public, max-age=60' });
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
    const existed = await env.DB.prepare('SELECT 1 FROM subs WHERE id = ?').bind(id).first();
    if (!existed) stmts.push(countStmt(env, 'subscribe', 1, now));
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
      countStmt(env, 'unsubscribe'),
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

  if (url.pathname === '/api/admin/stats' && req.method === 'GET') {
    if (!(await isAdmin(req, env))) return json({ error: 'Невірний пароль' }, 401);
    return json(await buildStats(env), 200, { 'Cache-Control': 'no-store' });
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
    console.log('cron', JSON.stringify({ days: Object.keys(schedule.days), planned: schedule.planned.length, emergency: (schedule.emergency || []).length, errors: schedule.errors, ...r }));
  },
};

export { buildMessages, mergeSnapshot };
