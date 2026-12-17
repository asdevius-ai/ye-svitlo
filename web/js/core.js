// Спільна логіка для сайту і Cloudflare Worker. Без DOM.
export const TZ = 'Europe/Kyiv';
export const QUEUES = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];
export const MONTHS_GEN = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня', 'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];
const MIN = 60_000;

const dtf = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Дата (YYYY-MM-DD) і хвилини від півночі за київським часом. */
export function kyivParts(ts = Date.now()) {
  const p = Object.fromEntries(dtf.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  const hour = p.hour === '24' ? 0 : +p.hour;
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: hour * 60 + +p.minute };
}

function offsetMs(ts) {
  const { date, minutes } = kyivParts(ts);
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d) + minutes * MIN - Math.floor(ts / MIN) * MIN;
}

/** Київська дата + хвилини → мітка часу (мс). */
export function kyivToEpoch(date, minutes) {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d) + minutes * MIN;
  const first = guess - offsetMs(guess);
  return guess - offsetMs(first);
}

export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export const todayKyiv = (ts = Date.now()) => kyivParts(ts).date;

export function fmtMinutes(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function fmtTime(ts) {
  return fmtMinutes(kyivParts(ts).minutes);
}

export function fmtDateHuman(date) {
  const [, m, d] = date.split('-').map(Number);
  return `${d} ${MONTHS_GEN[m - 1]}`;
}

export function fmtDuration(ms) {
  const total = Math.max(0, Math.round(ms / MIN));
  const h = Math.floor(total / 60), m = total % 60;
  if (h && m) return `${h} год ${m} хв`;
  if (h) return `${h} год`;
  return `${m} хв`;
}

export function fmtHours(min) {
  const h = min / 60;
  return `${Number.isInteger(h) ? h : h.toFixed(1).replace('.', ',')} год`;
}

/** Об'єднує інтервали [a,b] (хвилини), що перетинаються або стикуються. */
export function mergeRanges(list) {
  const s = [...list].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

// ---------- Адреси ----------

export function normStreet(s) {
  return (s || '').toLowerCase()
    .replace(/[’'`ʼ"]/g, '')
    .replace(/\./g, '. ')
    .replace(/\s+/g, ' ')
    .trim();
}

const LAT2CYR = { A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', I: 'І', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х' };
export function normHouse(h) {
  return (h || '').toUpperCase().replace(/\s+/g, '').replace(/[ABCEHIKMOPTX]/g, (c) => LAT2CYR[c]);
}

/** Події зі списку обленерго (планові чи аварійні), що стосуються адреси місця. */
function eventsAt(list, place) {
  if (!place?.street || !place?.house) return [];
  const st = normStreet(place.street), h = normHouse(place.house);
  return (list || []).filter((p) =>
    p.streets.some((s) => normStreet(s.street) === st && s.houses.some((x) => normHouse(x) === h)));
}

/** Планові відключення, що стосуються адреси місця. */
export const plannedFor = (schedule, place) => eventsAt(schedule?.planned, place);

/** Аварійні відключення на адресі місця. Кінець — лише орієнтовний (обленерго ставить «+6 год»). */
export const emergencyFor = (schedule, place) => eventsAt(schedule?.emergency, place);

/** Усунуті аварії на адресі (зникли зі списку обленерго): {…, resolvedAt}. */
export const emergencyDoneFor = (schedule, place) => eventsAt(schedule?.emergencyDone, place);

// ---------- Події відключень ----------

/**
 * Усі відомі відключення для місця: ГПВ його черги + планові та аварійні за адресою.
 * Повертає відсортований список {start, end, kinds:Set-like array}, суміжні — об'єднані (і через північ).
 * emergency: false — без аварійних (для нагадувань і «графік змінено»: у аварій немає точного часу).
 */
export function placeOutages(schedule, place, { emergency = true } = {}) {
  const items = [];
  for (const [date, day] of Object.entries(schedule?.days || {})) {
    for (const [a, b] of day.queues?.[place.queue] || []) {
      items.push({ start: kyivToEpoch(date, a), end: kyivToEpoch(date, b), kinds: ['gpv'] });
    }
  }
  for (const p of plannedFor(schedule, place)) {
    items.push({ start: p.start, end: p.end, kinds: ['planned'] });
  }
  if (emergency) {
    for (const p of emergencyFor(schedule, place)) items.push({ start: p.start, end: p.end, kinds: ['emergency'] });
  }
  items.sort((a, b) => a.start - b.start);
  const out = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (last && it.start <= last.end) {
      last.end = Math.max(last.end, it.end);
      for (const k of it.kinds) if (!last.kinds.includes(k)) last.kinds.push(k);
    } else out.push({ ...it, kinds: [...it.kinds] });
  }
  return out;
}

/** Чи відомий графік на кінець періоду: остання дата з даними. */
export function lastKnownEnd(schedule) {
  const dates = Object.keys(schedule?.days || {}).sort();
  if (!dates.length) return 0;
  return kyivToEpoch(addDays(dates[dates.length - 1], 1), 0);
}

/** Поточний стан: світло є/немає, поточне/наступне відключення. */
export function statusAt(schedule, place, now = Date.now()) {
  const ev = placeOutages(schedule, place);
  let current = ev.find((e) => e.start <= now && now < e.end) || null;
  // Аварія, що досі в списку обленерго, триває навіть після орієнтовного часу відновлення.
  if (!current) {
    const overdue = emergencyFor(schedule, place).find((p) => p.start <= now && p.end <= now);
    if (overdue) current = { start: overdue.start, end: overdue.end, kinds: ['emergency'] };
  }
  const next = ev.find((e) => e.start > now) || null;
  const knownUntil = lastKnownEnd(schedule);
  return { on: !current, current, next, knownUntil, events: ev };
}

/** Інтервали відключення місця в межах однієї дати (хвилини від півночі). */
export function dayRanges(schedule, place, date, opts) {
  const dayStart = kyivToEpoch(date, 0), dayEnd = kyivToEpoch(addDays(date, 1), 0);
  const out = [];
  for (const e of placeOutages(schedule, place, opts)) {
    const a = Math.max(e.start, dayStart), b = Math.min(e.end, dayEnd);
    if (a < b) out.push({ from: Math.round((a - dayStart) / MIN), to: Math.round((b - dayStart) / MIN), kinds: e.kinds });
  }
  return out;
}

/** Рядок-«відбиток» графіка місця на дату, щоб помітити зміни. null — даних на дату ще немає. */
export function dayFingerprint(schedule, place, date) {
  const day = schedule?.days?.[date];
  const planned = plannedFor(schedule, place).filter((p) => kyivParts(p.start).date === date || kyivParts(p.end).date === date);
  if (!day && !planned.length) return null;
  return dayRanges(schedule, place, date, { emergency: false }).map((r) => `${r.from}-${r.to}`).join(',') || 'none';
}

/** Підпис до інтервалу, якщо він не з графіка ГПВ. */
export function rangeNote(kinds) {
  if (kinds.includes('gpv')) return '';
  if (kinds.includes('emergency')) return ' (аварійне)';
  if (kinds.includes('planned')) return ' (планове)';
  return '';
}

export function describeRanges(ranges) {
  if (!ranges.length) return 'без відключень';
  const list = ranges.map((r) => `${fmtMinutes(r.from)}–${fmtMinutes(r.to)}${rangeNote(r.kinds)}`).join(', ');
  const total = ranges.reduce((n, r) => n + r.to - r.from, 0);
  return `${list} · без світла ${fmtHours(total)}`;
}

export function inQuietHours(quiet, minutes) {
  if (!quiet?.from || !quiet?.to) return false;
  const [fh, fm] = quiet.from.split(':').map(Number), [th, tm] = quiet.to.split(':').map(Number);
  const f = fh * 60 + fm, t = th * 60 + tm;
  if (f === t) return false;
  return f < t ? minutes >= f && minutes < t : minutes >= f || minutes < t;
}
