import { API_BASE } from './config.js';
import {
  QUEUES, TZ, addDays, dayRanges, fmtDateHuman, fmtDuration, fmtHours, fmtMinutes, fmtTime,
  emergencyDoneFor, emergencyFor, knownSpans, kyivParts, normHouse, normStreet, offsetMs, partsIn, plannedFor, statusAt,
  unknownRanges, validTz, zoneToEpoch,
} from './core.js';

/**
 * Пояс телефона: увесь час на екрані — за ним (графік обленерго — за Києвом, переводимо).
 * localStorage 'ye-svitlo:tz' — ручне перевизначення (для перевірки).
 */
const LTZ = (() => {
  const z = localStorage.getItem('ye-svitlo:tz') || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return validTz(z) ? z : TZ;
})();
const lparts = (ts = Date.now()) => partsIn(ts, LTZ);
const ltoday = (ts = Date.now()) => lparts(ts).date;
const tm = (ts) => fmtTime(ts, LTZ);
/** Тривалість доби телефона в хвилинах (23/24/25 — через перехід на літній час). */
const dayLenMin = (date) => Math.round((zoneToEpoch(addDays(date, 1), 0, LTZ) - zoneToEpoch(date, 0, LTZ)) / 60_000);
/** На скільки хвилин час телефона відрізняється від київського (додатне — попереду Києва). */
const tzDiffMin = (ts = Date.now()) => Math.round((offsetMs(ts, LTZ) - offsetMs(ts, TZ)) / 60_000);

/** Показується в налаштуваннях; змінювати разом з VERSION у sw.js. */
const APP_VERSION = 'v11';

// ---------- Стан ----------
const LS = 'ye-svitlo:v1';
const LS_SCHEDULE = 'ye-svitlo:schedule';
const DEFAULT_NOTIF = { enabled: false, beforeOff: 15, beforeOn: 0, onChange: true, emergency: true, digest: null, quiet: null };
const HOE_QUEUE_URL = 'https://hoe.com.ua/shutdown/queue';
const HOE_BOT_URL = 'https://hoe.com.ua/post/chat-boti-mesendzher.html';
const HOE_GPV_URL = 'https://hoe.com.ua/page/pogodinni-vidkljuchennja';

const state = loadState();
let schedule = loadJson(LS_SCHEDULE);
let loading = false;
let loadError = null;
let tab = 'home';
let queuesDay = 'today';
let addresses = null; // { streets, sourceDate }
let addressIndex = null;
let sheet = null; // стан відкритого аркуша
let pushStatus = null; // 'denied' | 'error' | null
let homeSig = null; // підпис стану головної — tick() перебудовує екран, лише коли він змінився

function loadJson(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function loadState() {
  const s = loadJson(LS) || {};
  return { places: Array.isArray(s.places) ? s.places : [], active: s.active || null, installDismissed: !!s.installDismissed, notif: { ...DEFAULT_NOTIF, ...(s.notif || {}) } };
}
function save() { localStorage.setItem(LS, JSON.stringify(state)); }

const configured = () => !!API_BASE && !API_BASE.includes('WORKERS_SUBDOMAIN');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).slice(0, 36);

function activePlace() {
  return state.places.find((p) => p.id === state.active) || state.places[0] || null;
}

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/i.test(navigator.userAgent);
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// Встановлення на Android / Chrome: браузер дає подію, яку можна викликати кнопкою.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; render(); });
window.addEventListener('appinstalled', () => { installPrompt = null; toast('Застосунок встановлено ✅'); render(); });

async function promptInstall() {
  if (!installPrompt) return;
  installPrompt.prompt();
  const { outcome } = await installPrompt.userChoice.catch(() => ({}));
  if (outcome === 'accepted') installPrompt = null;
  render();
}

/** Банер «Встановіть застосунок» або null, якщо вже встановлено чи нема чого показати. */
function installBannerHtml({ dismissible = false } = {}) {
  if (isStandalone()) return '';
  const close = dismissible ? '<button class="banner-close" id="install-dismiss" aria-label="Закрити">✕</button>' : '';
  if (installPrompt) {
    return `<div class="banner">${close}<div class="b-icon">📲</div><div class="grow"><div class="b-title">Встановіть застосунок</div>
      <div class="b-text">Іконка на головному екрані, відкривається без браузера, сповіщення приходять надійніше.</div>
      <button class="btn small" id="install-btn">Встановити</button></div></div>`;
  }
  if (isAndroid) {
    return `<div class="banner">${close}<div class="b-icon">📲</div><div class="grow"><div class="b-title">Додайте на головний екран</div>
      <div class="b-text">Меню браузера <b>⋮</b> → «Встановити застосунок» або «Додати на головний екран».</div></div></div>`;
  }
  if (isIOS) {
    return `<div class="banner">${close}<div class="b-icon">📲</div><div class="grow"><div class="b-title">Додайте на початковий екран</div>
      <div class="b-text">«Поділитися» ${shareIcon} у Safari → «На початковий екран». Без цього iPhone не показує сповіщення.</div></div></div>`;
  }
  return '';
}

function bindInstallBanner(root) {
  const b = $('#install-btn', root); if (b) b.onclick = promptInstall;
  const d = $('#install-dismiss', root); if (d) d.onclick = () => { state.installDismissed = true; save(); render(); };
}

// ---------- Дані ----------

/** Анонімні параметри для підрахунку відкриттів: випадковий id пристрою, платформа, чи встановлено. */
function visitParams() {
  let device = localStorage.getItem('ye-svitlo:device');
  if (!device) { device = uid().replace(/[^a-z0-9-]/gi, '').slice(0, 32); localStorage.setItem('ye-svitlo:device', device); }
  const p = isIOS ? 'ios' : isAndroid ? 'android' : 'desktop';
  return new URLSearchParams({ d: device, p, i: isStandalone() ? '1' : '0' }).toString();
}
/** Вміст графіка без службових полів — щоб зрозуміти, чи щось змінилось після оновлення. */
const scheduleContent = (s) => (s ? JSON.stringify([s.days, s.planned, s.emergency, s.emergencyDone]) : '');

const FETCH_TIMEOUT = 15_000;
let inflight = null; // AbortController поточного запиту

/**
 * manual = користувач натиснув «Оновити»: сервер перечитає обленерго, а ми покажемо результат.
 * Ручне натискання завжди скасовує попередній запит: iOS може «заморозити» запит,
 * якщо застосунок згорнули посеред завантаження, і тоді кнопка крутилася б безкінечно.
 */
async function fetchSchedule({ quiet = false, manual = false } = {}) {
  if (!configured()) { loadError = 'Сервер ще не налаштовано (js/config.js).'; render(); return; }
  if (loading && !manual) return;
  inflight?.abort();
  const ctrl = new AbortController();
  inflight = ctrl;
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
  loading = true;
  if (!quiet || manual) renderRefreshing();
  const before = scheduleContent(schedule);
  const started = Date.now();
  let ok = false, reason = '';
  try {
    const res = await fetch(`${API_BASE}/api/schedule?${visitParams()}${manual ? '&fresh=1' : ''}`, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (inflight !== ctrl) return; // його замінив новіший запит
    schedule = data;
    localStorage.setItem(LS_SCHEDULE, JSON.stringify(schedule));
    loadError = null;
    ok = true;
  } catch (e) {
    if (inflight !== ctrl) return;
    reason = e?.name === 'AbortError' ? 'тайм-аут' : String(e?.message || e);
    loadError = navigator.onLine === false ? 'Немає інтернету — показую збережений графік.' : 'Не вдалося оновити графік. Показую збережений.';
  } finally {
    clearTimeout(timer);
  }
  // Коротка пауза, щоб обертання кнопки було помітне навіть при швидкій відповіді.
  if (manual) await new Promise((r) => setTimeout(r, Math.max(0, 700 - (Date.now() - started))));
  if (inflight !== ctrl) return;
  inflight = null;
  loading = false;
  render();
  if (manual) {
    if (!ok) { toast(loadError); reportError(`оновлення графіка: ${reason}`); }
    else if (scheduleContent(schedule) !== before) toast('Графік оновлено ✅');
    else toast(`Змін немає — графік актуальний (${tm(schedule.fetchedAt)})`);
  }
}

async function loadAddresses() {
  if (addresses) return addresses;
  const res = await fetch('data/addresses.json');
  addresses = await res.json();
  addressIndex = Object.keys(addresses.streets).map((name) => {
    const norm = normStreet(name);
    return { name, norm, core: norm.replace(/^(вул|пров|проїзд|просп|пр-т|пл|б-р|бульв|туп|узвіз)\.?\s*/, '') };
  });
  return addresses;
}

// ---------- Дрібні компоненти ----------
/** Клас інтервалу: аварійне — завжди помітне; планове — якщо не збігається з графіком ГПВ. */
function rangeClass(kinds = []) {
  if (kinds.includes('unknown')) return ' unknown';
  if (kinds.includes('emergencyDone')) return ' emergency done';
  if (kinds.includes('emergency')) return ' emergency';
  if (kinds.includes('planned') && !kinds.includes('gpv')) return ' planned';
  return '';
}

/** Підпис інтервалу для підказки при дотику до шкали. */
function rangeLabel(kinds = []) {
  if (kinds.includes('unknown')) return 'графік невідомий';
  if (kinds.includes('emergencyDone')) return 'аварія, усунуто';
  if (kinds.includes('emergency')) return 'аварія';
  if (kinds.includes('planned') && !kinds.includes('gpv')) return 'планове відключення';
  return 'немає світла';
}

/**
 * Шкала доби. now — хвилини від півночі (позначка «зараз», її рухає tick()).
 * Позначка «зараз» — поза .bar, щоб пульсуюча точка не обрізалась.
 */
function barHtml(ranges, { now = null, small = false } = {}) {
  const ticks = [6, 12, 18].map((h) => `<div class="tick" style="left:${(h / 24) * 100}%"></div>`).join('');
  const segs = ranges.map((r) => `<div class="seg${rangeClass(r.kinds)}" style="left:${r.from / 14.4}%;width:${(r.to - r.from) / 14.4}%"></div>`).join('');
  const nowM = now != null ? `<div class="now" data-now style="left:${now / 14.4}%"></div>` : '';
  const tips = small ? '' : ` data-tips="${esc(JSON.stringify(ranges.map((r) => [r.from, r.to, rangeLabel(r.kinds)])))}"`;
  return `<div class="bar-wrap${small ? ' small' : ''}"${tips}><div class="bar${small ? ' small' : ''}">${ticks}${segs}</div>${nowM}</div>`;
}

const hoursLabels = () => `<div class="hours"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>`;

const switchHtml = (id, checked, disabled = false) =>
  `<label class="switch"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}><span></span></label>`;

const refreshIcon = `<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>`;
const shareIcon = `<svg class="share-icon" viewBox="0 0 15 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 1v10M4 4.5 7.5 1 11 4.5M5 7.5H2.5v9h10v-9H10"/></svg>`;

function toast(text, ms = 2600) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('out');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    t.classList.add('out');
    toast.timer = setTimeout(() => { t.hidden = true; t.classList.remove('out'); }, 220);
  }, ms);
}

function placeSubtitle(p) {
  const addr = p.street ? `${p.street}, ${p.house}` : 'без адреси';
  return `Черга ${p.queue} · ${addr}`;
}

// ---------- Головна ----------

/**
 * Що показує картка статусу: стан, період (from–to) для прогресу і момент, до якого йде відлік.
 * sig — «підпис» стану: якщо він змінився, tick() перемальовує екран повністю.
 */
function statusModel(place, now = Date.now()) {
  if (!schedule) return { kind: 'loading', sig: `loading|${!!loadError}` };
  const today = ltoday(now);
  const st = statusAt(schedule, place, now);
  const todayKnown = knownSpans(schedule).some(([a, b]) => a <= now && now < b) || plannedFor(schedule, place).length > 0 || emergencyFor(schedule, place).length > 0;
  let m;
  if (st.current) {
    const kinds = st.current.kinds;
    if (kinds.includes('emergency')) {
      const em = emergencyFor(schedule, place).filter((p) => p.start <= now).sort((a, b) => a.start - b.start)[0];
      m = { kind: 'emergency', from: em?.start ?? st.current.start, to: st.current.end, gpvFrom: kinds.includes('gpv') && em && st.current.start < em.start ? st.current.start : null };
    } else {
      m = { kind: 'off', from: st.current.start, to: st.current.end, planned: kinds.includes('planned') && !kinds.includes('gpv'), lastKnown: st.current.end >= st.knownUntil };
    }
  } else if (!todayKnown) {
    m = { kind: 'unknown' };
  } else if (st.next) {
    // Світло є з кінця останнього відключення (якщо воно було сьогодні або вчора).
    const ended = st.events.filter((e) => e.end <= now).map((e) => e.end);
    m = { kind: 'on', from: ended.length ? Math.max(...ended) : null, to: st.next.start, nextEnd: st.next.end, nextDay: lparts(st.next.start).date !== today };
  } else {
    const ku = st.knownUntil ? lparts(st.knownUntil) : null;
    m = { kind: 'clear', until: !ku ? '' : ku.minutes === 0
      ? (lparts(st.knownUntil - 1).date === today ? 'до кінця дня' : 'до кінця завтрашнього дня')
      : `до ${tm(st.knownUntil)}${ku.date === today ? '' : ' завтра'}` };
  }
  m.st = st;
  m.sig = `${m.kind}|${m.from ?? ''}|${m.to ?? ''}|${today}`;
  return m;
}

const progressOf = (m, now) => (m.from && m.to > m.from ? Math.min(100, Math.max(0, ((now - m.from) / (m.to - m.from)) * 100)) : null);
const countdownText = (m, now) => (m.to > now ? fmtDuration(m.to - now) : 'невідомо');

function progressHtml(m, now, left, right) {
  const p = progressOf(m, now);
  if (p == null) return '';
  return `<div class="progress${m.kind === 'emergency' ? ' striped' : ''}"><div class="fill" data-progress style="width:${p.toFixed(1)}%"></div></div>
    <div class="progress-labels"><span>${left}</span><span>${right}</span></div>`;
}

function statusCardHtml(place) {
  const now = Date.now();
  const m = statusModel(place, now);
  if (m.kind === 'loading') {
    if (loadError) return `<div class="status unknown"><div class="icon">📡</div><div class="headline">Немає даних</div><div class="sub">${esc(loadError)}</div></div>`;
    return `<div class="status skeleton" aria-label="Завантаження"><div class="sk sk-icon"></div><div class="sk sk-title"></div><div class="sk sk-line"></div><div class="sk sk-big"></div></div>`;
  }
  const badge = `<div class="place">${esc(place.name)} · ${esc(place.queue)}</div>`;
  const cd = (label) => `<div class="countdown" data-countdown>${countdownText(m, now)}</div><div class="countdown-label">${label}</div>`;

  if (m.kind === 'emergency') {
    const before = m.gpvFrom ? ` · за графіком з ${tm(m.gpvFrom)}` : '';
    const label = m.to > now ? `орієнтовно до ${tm(m.to)} — точний час обленерго не повідомляє` : 'орієнтовний час минув, аварію ще не закрито';
    return `<div class="status emergency">${badge}<div class="icon">⚠️</div>
      <div class="headline">Світла немає</div>
      <div class="sub">Аварійне відключення з ${tm(m.from)}${before}</div>
      ${cd(label)}${progressHtml(m, now, `з ${tm(m.from)}`, `≈ ${tm(m.to)}`)}</div>`;
  }
  if (m.kind === 'off') {
    const tail = m.lastKnown ? ' (кінець відомого графіка)' : '';
    return `<div class="status off">${badge}<div class="icon">🕯️</div>
      <div class="headline">Світла немає</div>
      <div class="sub">${m.planned ? 'Планове відключення' : 'Відключення за графіком'} з ${tm(m.from)}</div>
      ${cd(`до увімкнення о ${tm(m.to)}${tail}`)}${progressHtml(m, now, `вимкнули о ${tm(m.from)}`, `увімкнуть о ${tm(m.to)}`)}</div>`;
  }
  if (m.kind === 'unknown') {
    return `<div class="status unknown">${badge}<div class="icon">🤷</div><div class="headline">Графіка немає</div>
      <div class="sub">На сьогодні обленерго ще не опублікувало графік або відключення не застосовуються.</div></div>`;
  }
  if (m.kind === 'on') {
    return `<div class="status on">${badge}<div class="icon bulb">💡</div>
      <div class="headline">Світло є</div>
      <div class="sub">Наступне відключення${m.nextDay ? ' завтра' : ''} ${m.nextEnd >= m.st.knownUntil ? `з ${tm(m.to)}` : `о ${tm(m.to)}–${tm(m.nextEnd)}`}</div>
      ${cd('до відключення')}${progressHtml(m, now, `світло з ${tm(m.from)}`, `вимкнуть о ${tm(m.to)}`)}</div>`;
  }
  return `<div class="status on">${badge}<div class="icon bulb">💡</div><div class="headline">Світло є</div>
    <div class="sub">За графіком відключень ${m.until} більше немає.</div></div>`;
}

/** «Далі»: найближчі моменти, коли світло вимкнуть або увімкнуть. */
function upcomingHtml(place) {
  const m = statusModel(place);
  if (!m.st) return '';
  const now = Date.now();
  const today = ltoday(now);
  const items = [];
  for (const e of m.st.events) {
    const em = e.kinds.includes('emergency');
    if (e.start > now) items.push({ t: e.start, off: true, em });
    // Кінець відомого графіка — не «увімкнуть»: що буде далі, невідомо, доки не вийде новий графік.
    if (e.end > now && (em || e.end < m.st.knownUntil)) items.push({ t: e.end, off: false, em });
  }
  items.sort((a, b) => a.t - b.t);
  const cut = m.st.knownUntil && m.st.knownUntil > now && items.length < 4
    ? `<div class="row next-row muted-row"><span class="next-dot wait" aria-hidden="true">…</span>
      <div class="grow"><div class="subtitle">Після ${tm(m.st.knownUntil)} — чекаємо графік на ${fmtDateHuman(kyivParts(m.st.knownUntil).date)}</div></div></div>`
    : '';
  if (!items.length && !cut) return '';
  const rows = items.slice(0, 4).map((it) => {
    const day = lparts(it.t).date;
    const when = day === today ? '' : day === addDays(today, 1) ? 'завтра · ' : `${fmtDateHuman(day)} · `;
    const note = it.em ? (it.off ? 'аварія' : 'орієнтовно') : '';
    return `<div class="row next-row"><span class="next-dot ${it.off ? 'off' : 'on'}" aria-hidden="true">${it.off ? '●' : '○'}</span>
      <div class="grow"><div class="title">${it.off ? 'Вимкнуть' : 'Увімкнуть'}</div><div class="subtitle">${when}<span data-rel="${it.t}">${relText(it.t, now)}</span>${note ? ` · ${note}` : ''}</div></div>
      <span class="next-time">${tm(it.t)}</span></div>`;
  }).join('');
  return `<div class="section-title">Далі</div><div class="group">${rows}${cut}</div>`;
}

const relText = (t, now = Date.now()) => (t - now < 60_000 ? 'зараз' : `через ${fmtDuration(t - now)}`);

function dayCardHtml(place, date, label) {
  const today = ltoday();
  const tz = LTZ;
  // Доба телефона може захоплювати дві київські доби: беремо примітку тієї, що покриває більшу частину.
  const day = schedule?.days?.[date] || schedule?.days?.[tzDiffMin() < 0 ? addDays(date, 1) : addDays(date, -1)];
  // Графік і планові — окремо від аварій: аварію малюємо поверх, щоб було видно, де закінчився графік.
  const ranges = dayRanges(schedule, place, date, { emergency: false, tz });
  const emRanges = dayRanges({ emergency: schedule?.emergency }, place, date, { tz });
  // Усунуті аварії: від початку до моменту, коли вони зникли зі списку обленерго.
  const done = (schedule?.emergencyDone || []).map((e) => ({ ...e, end: e.resolvedAt }));
  const doneRanges = dayRanges({ emergency: done }, place, date, { tz }).map((r) => ({ ...r, kinds: ['emergencyDone'] }));
  const all = dayRanges({ ...schedule, emergency: [...(schedule?.emergency || []), ...done] }, place, date, { tz });
  const hasExtra = all.some((r) => r.kinds.includes('planned') || r.kinds.includes('emergency'));
  const unknown = unknownRanges(schedule, date, tz);
  const unknownMin = unknown.reduce((n, r) => n + r.to - r.from, 0);
  if (unknownMin >= dayLenMin(date) && !all.length && !hasExtra) {
    const msg = date === today ? 'Графік на сьогодні ще не опубліковано.' : 'Графік на завтра ще не опубліковано. Зазвичай він з\'являється ввечері.';
    return `<div class="section-title big">${label}<span style="font-weight:400;color:var(--text-2);font-size:17px"> · ${fmtDateHuman(date)}</span></div>
      <div class="timeline-card"><div class="empty-note">${msg}</div></div>`;
  }
  const nowMin = date === today ? lparts().minutes : null;
  const total = all.reduce((n, r) => n + r.to - r.from, 0);
  const extra = [...doneRanges, ...emRanges];
  // Невідома частина доби (у поясі, відмінному від київського, — зазвичай година на межі діб).
  const unk = unknown.map((r) => ({ ...r, kinds: ['unknown'] }));
  const unkTail = unknown.find((r) => r.from > 0);
  const unkNote = unkTail ? `<div class="footnote" style="margin:8px 0 0">Після ${fmtMinutes(unkTail.from)} — графік обленерго ще не опубліковано.</div>` : '';
  const chips = ranges.length || extra.length
    ? [...ranges, ...extra].map((r) => {
      const past = nowMin != null && r.to <= nowMin;
      const em = r.kinds.includes('emergencyDone') ? ' · аварія, усунуто' : r.kinds.includes('emergency') ? ' ⚠️ аварія' : '';
      return `<span class="range${past ? ' past' : ''}${rangeClass(r.kinds)}">${fmtMinutes(r.from)}–${fmtMinutes(r.to)}${em}</span>`;
    }).join('')
    : '<div class="empty-note">Відключень не заплановано 🎉</div>';
  const note = day?.note ? `<div class="footnote" style="margin:8px 0 0">${esc(day.note)}</div>` : '';
  return `<div class="section-title big">${label}<span style="font-weight:400;color:var(--text-2);font-size:17px"> · ${fmtDateHuman(date)}</span></div>
    <div class="timeline-card">
      <div class="timeline-head"><span class="t">Без світла: ${fmtHours(total)}</span><span class="s">${1440 - total - unknownMin > 0 ? `зі світлом ${fmtHours(1440 - total - unknownMin)}` : `невідомо ${fmtHours(unknownMin)}`}</span></div>
      ${barHtml([...unk, ...ranges, ...extra], { now: nowMin })}${hoursLabels()}
      <div class="ranges">${chips}</div>${unkNote}${note}
    </div>`;
}

/** Аварії на адресі: обленерго прибирає їх зі списку, щойно світло відновили. */
function emergencyHtml(place) {
  const list = emergencyFor(schedule, place);
  const now = Date.now();
  if (!list.length) {
    // Нещодавно усунута аварія (до 12 год) — щоб було видно, що сталося й коли закінчилось.
    const done = emergencyDoneFor(schedule, place).filter((e) => now - e.resolvedAt < 12 * 3600_000).sort((a, b) => b.resolvedAt - a.resolvedAt)[0];
    if (!done) return '';
    return `<div class="banner ok"><div class="b-icon">✅</div><div><div class="b-title">Аварію на вашій адресі усунуто</div>
      <div class="b-text">Аварійне відключення з ${tm(done.start)} закрито близько ${tm(done.resolvedAt)}.</div></div></div>`;
  }
  const items = list.map((p) => `з ${tm(p.start)}${p.end > now ? `, орієнтовно до ${tm(p.end)}` : ''}`).join('; ');
  return `<div class="banner danger"><div class="b-icon">⚠️</div><div><div class="b-title">Аварійне відключення на вашій адресі</div>
    <div class="b-text">${items}. Точний час відновлення обленерго не повідомляє; запис зникне, щойно аварію усунуть.</div></div></div>`;
}

function plannedHtml(place) {
  if (!place.street) {
    return `<div class="footnote" style="margin-top:14px">Аварійні й планові відключення видно лише для місць з адресою. <a href="#" id="add-address-hint">Додати адресу</a></div>`;
  }
  const list = plannedFor(schedule, place).filter((p) => p.end > Date.now());
  if (!list.length) return '';
  const rows = list.map((p) => `<div class="row"><span class="dot planned"></span><div class="grow">
      <div class="title">${fmtDateHuman(lparts(p.start).date)}, ${tm(p.start)}–${tm(p.end)}</div>
      <div class="subtitle">${esc(p.kind)} · ремонтні роботи на вашій вулиці</div></div></div>`).join('');
  return `<div class="section-title">Планові відключення за адресою</div><div class="group">${rows}</div>`;
}

function renderHome() {
  const el = $('#view-home');
  if (!state.places.length) {
    el.innerHTML = `<div class="hero"><div class="big-icon">💡</div><h1>Є світло?</h1>
      <p>Графік відключень у Хмельницькому. Додайте свою адресу або чергу, і застосунок покаже, коли буде світло.</p>
      <button class="btn" id="hero-add">Додати адресу</button>
      <button class="btn secondary" id="hero-queues">Подивитися всі черги</button></div>`;
    $('#hero-add').onclick = () => openPlaceSheet();
    $('#hero-queues').onclick = () => switchTab('queues');
    return;
  }
  const place = activePlace();
  const today = ltoday();
  const chips = `<div class="chips">${state.places.map((p) => `<button class="chip${p.id === place.id ? ' active' : ''}" data-place="${esc(p.id)}">${esc(p.name)}</button>`).join('')}
        <button class="chip add" id="chip-add">+ Додати</button></div>`;
  const multi = place.queues?.length > 1
    ? `<div class="banner"><div class="b-icon">🔀</div><div><div class="b-title">Будинок має кілька черг: ${place.queues.map(esc).join(', ')}</div>
       <div class="b-text">Показано чергу ${esc(place.queue)}. Точну чергу для квартири підкаже <a href="${HOE_BOT_URL}" target="_blank" rel="noopener">чат-бот обленерго</a>.</div></div></div>` : '';
  const err = loadError && schedule ? `<div class="banner warn"><div class="b-icon">⚠️</div><div><div class="b-text">${esc(loadError)}</div></div></div>` : '';
  const sched = schedule ? `${upcomingHtml(place)}${dayCardHtml(place, today, 'Сьогодні')}${dayCardHtml(place, addDays(today, 1), 'Завтра')}${plannedHtml(place)}` : '';
  const updated = schedule
    ? `<div class="footnote updated-note">Перевірено о ${tm(schedule.fetchedAt)}${updatedNote(kyivParts().date)}.${tzNote()}<br>Це прогноз: обленерго може змінити час. Джерело: <a href="${HOE_GPV_URL}" target="_blank" rel="noopener">hoe.com.ua</a></div>` : '';

  const install = state.installDismissed ? '' : installBannerHtml({ dismissible: true });
  // Кнопка оновлення — у заголовку, під рукою; на головній також працює «потягнути вниз».
  el.innerHTML = `<div class="title-row"><h1 class="large-title">Є світло?<small>Хмельницький</small></h1>
      <button class="icon-btn big${loading ? ' spin' : ''}" id="refresh" aria-label="Оновити графік">${refreshIcon}</button></div>
    ${chips}${err}${statusCardHtml(place)}${emergencyHtml(place)}${multi}${install}${sched}${updated}`;
  homeSig = statusModel(place).sig;
  bindInstallBanner(el);
  el.querySelectorAll('[data-place]').forEach((b) => {
    b.onclick = () => { if (state.active === b.dataset.place) return; state.active = b.dataset.place; save(); haptic(); render({ animate: true }); };
  });
  $('#chip-add', el).onclick = () => openPlaceSheet();
  const hint = $('#add-address-hint', el);
  if (hint) hint.onclick = (e) => { e.preventDefault(); openPlaceSheet(place); };
  const r = $('#refresh', el);
  if (r) r.onclick = () => fetchSchedule({ manual: true });
}

/** «графік обленерго від 12:30» — це київський час публікації. */
function updatedNote(kyivDate) {
  const u = schedule?.days?.[kyivDate]?.updated;
  if (!u) return '';
  return ` · графік обленерго від ${esc(u)}${tzDiffMin() ? ' за Києвом' : ''}`;
}

/** Пояснення, якщо телефон не в київському часі. */
function tzNote() {
  const d = tzDiffMin();
  if (!d) return '';
  const h = Math.abs(d) / 60;
  const hs = Number.isInteger(h) ? `${h} год` : fmtDuration(Math.abs(d) * 60_000);
  return `<br>Час — за вашим телефоном (Київ на ${hs} ${d < 0 ? 'попереду' : 'позаду'}).`;
}

function renderRefreshing() {
  $('#refresh')?.classList.add('spin');
}

// ---------- Усі черги ----------
function renderQueues() {
  const el = $('#view-queues');
  const today = ltoday();
  const date = queuesDay === 'today' ? today : addDays(today, 1);
  const mine = new Set(state.places.map((p) => p.queue));
  const unknown = schedule ? unknownRanges(schedule, date, LTZ) : [];
  const unknownMin = unknown.reduce((n, r) => n + r.to - r.from, 0);
  const day = schedule?.days?.[date] || schedule?.days?.[tzDiffMin() < 0 ? addDays(date, 1) : addDays(date, -1)];
  let body;
  if (!schedule) body = `<div class="timeline-card"><div class="empty-note">${esc(loadError || 'Завантаження…')}</div></div>`;
  else if (unknownMin >= dayLenMin(date)) body = `<div class="timeline-card"><div class="empty-note">Графік на ${queuesDay === 'today' ? 'сьогодні' : 'завтра'} (${fmtDateHuman(date)}) ще не опубліковано.</div></div>`;
  else {
    const nowMin = date === today ? lparts().minutes : null;
    const qRanges = (q) => dayRanges(schedule, { queue: q }, date, { emergency: false, tz: LTZ });
    const unk = unknown.map((r) => ({ ...r, kinds: ['unknown'] }));
    const unkTail = unknown.find((r) => r.from > 0);
    const rows = QUEUES.map((q) => {
      const ranges = qRanges(q);
      const total = ranges.reduce((n, r) => n + r.to - r.from, 0);
      const title = ranges.map((r) => `${fmtMinutes(r.from)}–${fmtMinutes(r.to)}`).join(', ') || 'без відключень';
      return `<div class="qrow${mine.has(q) ? ' mine' : ''}" title="${title}"><div class="qname">${q}</div>${barHtml([...unk, ...ranges], { now: nowMin, small: true })}<div class="qsum">${fmtHours(total)}</div></div>`;
    }).join('');
    body = `<div class="group qtable">${rows}${hoursLabels()}</div>
      <div class="legend"><span><i style="background:var(--light-off)"></i>немає світла</span><span><i style="background:var(--light-on)"></i>є світло</span>${unknown.length ? '<span><i class="unknown-swatch"></i>ще невідомо</span>' : ''}<span><i style="background:var(--red);width:2px"></i>зараз</span></div>
      ${unkTail ? `<div class="footnote">Після ${fmtMinutes(unkTail.from)} — графік обленерго ще не опубліковано.</div>` : ''}
      ${day?.note ? `<div class="footnote">${esc(day.note)}</div>` : ''}
      <div class="section-title">Інтервали</div>
      <div class="group">${QUEUES.map((q) => {
        const r = qRanges(q);
        return `<div class="row"><span class="badge${mine.has(q) ? ' off' : ''}">${q}</span><div class="grow subtitle" style="white-space:normal;font-size:15px;color:var(--text)">${r.map((x) => `${fmtMinutes(x.from)}–${fmtMinutes(x.to)}`).join(', ') || 'без відключень'}</div></div>`;
      }).join('')}</div>
      <div class="footnote">Перевірено о ${tm(schedule.fetchedAt)}${updatedNote(kyivParts().date)}.${tzNote()} Свою чергу можна перевірити на <a href="${HOE_QUEUE_URL}" target="_blank" rel="noopener">сайті обленерго</a>.</div>`;
  }
  el.innerHTML = `<h1 class="large-title">Усі черги<small>${fmtDateHuman(date)}</small></h1>
    <div class="segmented" style="--n:2;--i:${queuesDay === 'today' ? 0 : 1}"><button data-day="today" class="${queuesDay === 'today' ? 'active' : ''}">Сьогодні</button><button data-day="tomorrow" class="${queuesDay === 'tomorrow' ? 'active' : ''}">Завтра</button></div>${body}`;
  el.querySelectorAll('[data-day]').forEach((b) => {
    b.onclick = () => {
      if (queuesDay === b.dataset.day) return;
      queuesDay = b.dataset.day;
      // Спершу зсуваємо повзунок, потім перебудовуємо таблицю з анімацією.
      el.querySelector('.segmented').style.setProperty('--i', queuesDay === 'today' ? 0 : 1);
      haptic();
      setTimeout(() => render({ animate: true }), 160);
    };
  });
}

// ---------- Налаштування ----------
const MINUTE_OPTS = [[0, 'Вимкнено'], [5, 'За 5 хв'], [10, 'За 10 хв'], [15, 'За 15 хв'], [30, 'За 30 хв'], [60, 'За 1 год'], [120, 'За 2 год']];
const selectHtml = (id, value) => `<select id="${id}">${MINUTE_OPTS.map(([v, l]) => `<option value="${v}"${+value === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`;

function notifBannerHtml() {
  if (isIOS && !isStandalone()) {
    return `<div class="banner warn"><div class="b-icon">📲</div><div><div class="b-title">Спершу додайте на початковий екран</div>
      <div class="b-text">На iPhone сповіщення працюють лише у встановленому застосунку (iOS 16.4+). Натисніть «Поділитися» ${shareIcon} у Safari → «На початковий екран», потім відкрийте «Є світло?» з іконки.</div></div></div>`;
  }
  if (!pushSupported()) return `<div class="banner warn"><div class="b-icon">🚫</div><div><div class="b-text">Цей браузер не підтримує push-сповіщення.</div></div></div>`;
  if (!configured()) return `<div class="banner warn"><div class="b-icon">🛠️</div><div><div class="b-text">Сервер сповіщень ще не налаштовано.</div></div></div>`;
  if (pushStatus === 'denied' || (window.Notification && Notification.permission === 'denied')) {
    if (!notifBannerHtml.reported) { notifBannerHtml.reported = true; reportError('permission=denied (банер)'); }
    return `<div class="banner danger"><div class="b-icon">🔕</div><div><div class="b-title">Сповіщення заблоковано в браузері</div>
      <div class="b-text">${deniedHelp()}</div></div></div>`;
  }
  return '';
}

/** Як зняти блокування сповіщень саме в цьому браузері. */
function deniedHelp() {
  const host = `<b>${esc(location.host)}</b>`;
  const ua = navigator.userAgent;
  const after = ' Потім повністю закрийте «Є світло?» і відкрийте знову.';
  if (isIOS) return 'Параметри iPhone → Сповіщення → «Є світло?» → Дозволити сповіщення.';
  if (/SamsungBrowser/i.test(ua)) {
    return `Відкрийте <b>Samsung Internet</b> → меню ☰ → Налаштування → Сайти та завантаження → Дозволи сайтів → Сповіщення → увімкніть ${host}.${after}`;
  }
  if (/Firefox/i.test(ua)) {
    return `Відкрийте <b>Firefox</b> → ⋮ → Налаштування → Дозволи сайтів → Сповіщення, або відкрийте сайт у Firefox, натисніть 🔒 біля адреси → Дозволи → Сповіщення.${after}`;
  }
  if (isAndroid) {
    return `Відкрийте <b>Chrome</b> → ⋮ → Налаштування → Налаштування сайтів → Сповіщення → у списку «Заблоковано» натисніть ${host} → Дозволити. Також перевірте, що сповіщення дозволені для самого Chrome (Налаштування Android → Програми → Chrome → Сповіщення).${after}`;
  }
  return `Натисніть значок 🔒 ліворуч від адреси сайту → Сповіщення → Дозволити.${after}`;
}

function renderSettings() {
  const el = $('#view-settings');
  const n = state.notif;
  const canPush = pushSupported() && configured() && !(isIOS && !isStandalone());
  if (!canPush && !renderSettings.reported && !isIOS) {
    renderSettings.reported = true;
    reportError(`push недоступний: sw=${'serviceWorker' in navigator} pm=${'PushManager' in window} notif=${'Notification' in window} cfg=${configured()}`);
  }
  const places = state.places.map((p) => `<button class="row" data-edit="${esc(p.id)}"><span class="badge off">${esc(p.queue)}</span><div class="grow"><div class="title">${esc(p.name)}</div><div class="subtitle">${esc(placeSubtitle(p))}</div></div><span class="chev">›</span></button>`).join('');
  const dis = !n.enabled;
  const install = isIOS ? '' : installBannerHtml(); // на iPhone інструкція є в розділі сповіщень
  el.innerHTML = `<h1 class="large-title">Налаштування</h1>${install}
    <div class="section-title">Мої адреси</div>
    <div class="group">${places}<button class="row link" id="add-place"><div class="grow"><div class="title">Додати адресу або чергу</div></div></button></div>

    <div class="section-title">Сповіщення</div>
    ${notifBannerHtml()}
    <div class="group" style="${notifBannerHtml() ? 'margin-top:10px' : ''}">
      <div class="row"><div class="grow"><div class="title">Сповіщення</div><div class="subtitle">${n.enabled ? 'Увімкнено для всіх адрес' : 'Вимкнено'}</div></div>${switchHtml('n-enabled', n.enabled, !canPush)}</div>
      <div class="row"><div class="grow"><div class="title">Перед відключенням</div></div>${selectHtml('n-off', n.beforeOff)}</div>
      <div class="row"><div class="grow"><div class="title">Перед увімкненням</div></div>${selectHtml('n-on', n.beforeOn)}</div>
      <div class="row"><div class="grow"><div class="title">Аварійні відключення</div><div class="subtitle">Аварія на вашій адресі (для місць з адресою)</div></div>${switchHtml('n-emergency', n.emergency)}</div>
      <div class="row"><div class="grow"><div class="title">Зміни графіка</div><div class="subtitle">Новий графік на завтра або оновлення</div></div>${switchHtml('n-change', n.onChange)}</div>
      <div class="row"><div class="grow"><div class="title">Ранкове зведення</div><div class="subtitle">Графік на день одним повідомленням</div></div>${n.digest ? `<input type="time" id="n-digest-time" value="${n.digest}">` : ''}${switchHtml('n-digest', !!n.digest)}</div>
      <div class="row"><div class="grow"><div class="title">Тихі години</div><div class="subtitle">${n.quiet ? 'Без нагадувань уночі' : 'Не турбувати вночі'}</div></div>${switchHtml('n-quiet', !!n.quiet)}</div>
      ${n.quiet ? `<div class="row"><div class="grow"><div class="title">З</div></div><input type="time" id="n-quiet-from" value="${n.quiet.from}"></div>
      <div class="row"><div class="grow"><div class="title">До</div></div><input type="time" id="n-quiet-to" value="${n.quiet.to}"></div>` : ''}
      <button class="row link" id="n-test" ${dis ? 'disabled style="opacity:.4"' : ''}><div class="grow"><div class="title">Надіслати тестове сповіщення</div></div></button>
    </div>
    <div class="footnote">Сервер перевіряє графік кожні 5 хвилин. Під час тихих годин нагадування не надходять, а повідомлення про зміни графіка прийдуть одразу після них. Ранкове зведення приходить завжди.</div>

    <div class="section-title">Про застосунок</div>
    <div class="group">
      <a class="row link" href="${HOE_GPV_URL}" target="_blank" rel="noopener"><div class="grow"><div class="title">Графік на сайті обленерго</div></div></a>
      <a class="row link" href="${HOE_QUEUE_URL}" target="_blank" rel="noopener"><div class="grow"><div class="title">Перевірити чергу на hoe.com.ua</div></div></a>
      <a class="row link" href="${HOE_BOT_URL}" target="_blank" rel="noopener"><div class="grow"><div class="title">Чат-бот обленерго (черга квартири)</div></div></a>
    </div>
    <div class="footnote">Неофіційний застосунок. Дані: АТ «Хмельницькобленерго» (hoe.com.ua). Графік є прогнозом і може змінюватися. Кол-центр: <a href="tel:0800505062">0 800 50 50 62</a>.<br>Версія ${APP_VERSION}</div>`;

  bindInstallBanner(el);
  el.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => openPlaceSheet(state.places.find((p) => p.id === b.dataset.edit)); });
  $('#add-place').onclick = () => openPlaceSheet();
  $('#n-enabled').onchange = (e) => (e.target.checked ? enablePush() : disablePush());
  $('#n-off').onchange = (e) => { n.beforeOff = +e.target.value; changedNotif(); };
  $('#n-on').onchange = (e) => { n.beforeOn = +e.target.value; changedNotif(); };
  $('#n-change').onchange = (e) => { n.onChange = e.target.checked; changedNotif(); };
  $('#n-emergency').onchange = (e) => { n.emergency = e.target.checked; changedNotif(); };
  $('#n-digest').onchange = (e) => { n.digest = e.target.checked ? '07:00' : null; changedNotif(true); };
  $('#n-quiet').onchange = (e) => { n.quiet = e.target.checked ? { from: '23:00', to: '07:00' } : null; changedNotif(true); };
  const dt = $('#n-digest-time'); if (dt) dt.onchange = (e) => { if (e.target.value) { n.digest = e.target.value; changedNotif(); } };
  const qf = $('#n-quiet-from'); if (qf) qf.onchange = (e) => { if (e.target.value) { n.quiet.from = e.target.value; changedNotif(); } };
  const qt = $('#n-quiet-to'); if (qt) qt.onchange = (e) => { if (e.target.value) { n.quiet.to = e.target.value; changedNotif(); } };
  $('#n-test').onclick = sendTest;
}

function changedNotif(rerender = false) {
  save();
  if (rerender) renderSettings();
  syncPushSoon();
}

// ---------- Push ----------
function b64ToU8(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function serverSettings() {
  const { beforeOff, beforeOn, onChange, emergency, digest, quiet } = state.notif;
  return { places: state.places.map(({ id, name, queue, street, house }) => ({ id, name, queue, street, house })), beforeOff, beforeOn, onChange, emergency, digest, quiet, tz: LTZ };
}

async function postSubscribe(sub) {
  const res = await fetch(`${API_BASE}/api/subscribe`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: sub.toJSON(), settings: serverSettings() }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: немає відповіді`)), ms))]);

/** Надсилає текст помилки на сервер, щоб її можна було побачити без скріншотів. */
function reportError(msg) {
  if (!configured()) return;
  fetch(`${API_BASE}/api/client-log`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg, ua: navigator.userAgent, standalone: isStandalone(), perm: window.Notification?.permission }),
  }).catch(() => {});
}

async function getRegistration() {
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
  return withTimeout(navigator.serviceWorker.ready, 15000, 'service worker');
}

async function enablePush() {
  let stage = 'дозвіл';
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      pushStatus = 'denied';
      state.notif.enabled = false; save(); renderSettings();
      reportError(`permission=${perm}`);
      return;
    }
    stage = 'service worker';
    const reg = await getRegistration();
    stage = 'ключ сервера';
    const keyRes = await fetch(`${API_BASE}/api/vapid`);
    if (!keyRes.ok) throw new Error(`HTTP ${keyRes.status}`);
    const { publicKey } = await keyRes.json();
    stage = 'підписка push';
    const options = { userVisibleOnly: true, applicationServerKey: b64ToU8(publicKey) };
    let sub = await reg.pushManager.getSubscription();
    try {
      if (!sub) sub = await withTimeout(reg.pushManager.subscribe(options), 20000, 'push-сервіс');
    } catch (first) {
      if (!sub) throw first;
      await sub.unsubscribe(); // підписка зі старим ключем
      sub = await withTimeout(reg.pushManager.subscribe(options), 20000, 'push-сервіс');
    }
    stage = 'сервер';
    await postSubscribe(sub);
    state.notif.enabled = true; pushStatus = null; save();
    toast('Сповіщення увімкнено 🔔');
  } catch (e) {
    state.notif.enabled = false; save();
    const msg = `${stage}: ${e?.name && e.name !== 'Error' ? `${e.name} ` : ''}${e?.message || e}`;
    reportError(msg);
    toast(`Не вдалося увімкнути (${msg})`, 7000);
  }
  renderSettings();
}

async function disablePush() {
  state.notif.enabled = false; save(); renderSettings();
  try {
    const reg = await getRegistration();
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await fetch(`${API_BASE}/api/unsubscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
      await sub.unsubscribe();
    }
    toast('Сповіщення вимкнено');
  } catch { /* ігноруємо */ }
}

let syncTimer;
function syncPushSoon() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncPush, 700);
}

async function syncPush() {
  if (!state.notif.enabled || !pushSupported() || !configured()) return;
  try {
    const reg = await getRegistration();
    const sub = await reg.pushManager.getSubscription();
    if (!sub) { state.notif.enabled = false; save(); render(); return; }
    await postSubscribe(sub);
  } catch (e) { reportError(`sync: ${e?.message || e}`); }
}

async function sendTest() {
  try {
    const reg = await getRegistration();
    const sub = await reg.pushManager.getSubscription();
    if (!sub) { toast('Спершу увімкніть сповіщення'); return; }
    await postSubscribe(sub);
    const res = await fetch(`${API_BASE}/api/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) });
    if (res.ok) { toast('Надіслано, зачекайте кілька секунд'); return; }
    const body = await res.json().catch(() => ({}));
    const msg = `test: HTTP ${res.status} ${body.status ?? ''} ${body.reason ?? body.error ?? ''}`.trim();
    reportError(msg);
    toast(`Не вдалося надіслати (${msg})`, 7000);
  } catch (e) {
    reportError(`test: ${e?.message || e}`);
    toast(`Не вдалося надіслати (${e?.message || e})`, 7000);
  }
}

// ---------- Аркуш «Адреса / черга» ----------
function openPlaceSheet(existing = null) {
  sheet = {
    existing,
    mode: existing ? (existing.street ? 'address' : 'queue') : 'address',
    street: existing?.street || null,
    house: existing?.house || null,
    queues: existing?.queues || (existing ? [existing.queue] : []),
    queue: existing?.queue || null,
    name: existing?.name || (state.places.length ? '' : 'Дім'),
    streetQuery: '',
    houseQuery: '',
  };
  clearTimeout(closeSheet.t);
  $('#sheet').classList.remove('closing');
  $('#sheet-backdrop').classList.remove('closing');
  $('#sheet').style.transform = '';
  $('#sheet-backdrop').hidden = false;
  $('#sheet').hidden = false;
  document.body.style.overflow = 'hidden';
  renderSheet();
  if (sheet.mode === 'address') loadAddresses().then(() => renderSheet()).catch(() => toast('Не вдалося завантажити базу адрес'));
}

function closeSheet() {
  if (!sheet) return;
  sheet = null;
  document.activeElement?.blur?.();
  // Плавно від'їжджає вниз, потім ховаємо.
  $('#sheet').classList.add('closing');
  $('#sheet-backdrop').classList.add('closing');
  clearTimeout(closeSheet.t);
  closeSheet.t = setTimeout(() => {
    $('#sheet').hidden = true;
    $('#sheet-backdrop').hidden = true;
    $('#sheet').classList.remove('closing');
    $('#sheet-backdrop').classList.remove('closing');
    $('#sheet').style.transform = '';
  }, 260);
  document.body.style.overflow = '';
}

// Змахнути аркуш униз, щоб закрити (за ручку або заголовок).
(() => {
  const el = $('#sheet');
  let y0 = null, dy = 0;
  el.addEventListener('touchstart', (e) => {
    if (!e.target.closest('.grabber, .sheet-head') || e.target.closest('button')) return;
    y0 = e.touches[0].clientY; dy = 0; el.style.transition = 'none';
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    el.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  el.addEventListener('touchend', () => {
    if (y0 == null) return;
    y0 = null; el.style.transition = '';
    if (dy > 110) closeSheet(); else el.style.transform = '';
  }, { passive: true });
})();

function streetResults(q) {
  if (!addressIndex) return [];
  const n = normStreet(q);
  if (!n) return [];
  const starts = [], has = [];
  for (const s of addressIndex) {
    if (s.core.startsWith(n) || s.norm.startsWith(n)) starts.push(s);
    else if (s.norm.includes(n)) has.push(s);
  }
  return [...starts, ...has].slice(0, 40);
}

function houseResults(q) {
  const houses = Object.keys(addresses?.streets?.[sheet.street] || {});
  const n = normHouse(q);
  return (n ? houses.filter((h) => normHouse(h).startsWith(n)) : houses).slice(0, 160);
}

function renderSheet() {
  if (!sheet) return;
  const s = sheet;
  const canSave = !!s.queue;
  let body = `<div class="segmented" style="--n:2;--i:${s.mode === 'address' ? 0 : 1}"><button data-mode="address" class="${s.mode === 'address' ? 'active' : ''}">За адресою</button><button data-mode="queue" class="${s.mode === 'queue' ? 'active' : ''}">Знаю свою чергу</button></div>`;

  if (s.mode === 'address') {
    if (!addresses) body += `<div class="empty-note">Завантаження бази адрес…</div>`;
    else if (!s.street) {
      body += `<div class="search-wrap"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input class="field" id="street-q" placeholder="Вулиця, напр. Проскурівська" autocomplete="off" value="${esc(s.streetQuery)}"></div>
        <div class="list-results" id="street-results"></div>
        <div class="footnote">База адрес м. Хмельницький від обленерго${addresses.sourceDate ? ` (${fmtDateHuman(addresses.sourceDate)})` : ''}. Не знайшли вулицю? Оберіть «Знаю свою чергу».</div>`;
    } else {
      body += `<div class="picked"><div><div style="font-size:13px;color:var(--text-2)">Вулиця</div><div>${esc(s.street)}</div></div><button id="change-street">Змінити</button></div>`;
      if (!s.house) {
        body += `<div class="search-wrap" style="margin-top:12px"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input class="field" id="house-q" placeholder="Номер будинку" autocomplete="off" inputmode="text" value="${esc(s.houseQuery)}"></div>
          <div class="house-grid" id="house-results"></div>`;
      } else {
        body += `<div class="picked" style="margin-top:10px"><div><div style="font-size:13px;color:var(--text-2)">Будинок</div><div>${esc(s.house)}</div></div><button id="change-house">Змінити</button></div>`;
        if (s.queues.length > 1) {
          body += `<div class="section-title">Будинок має кілька приєднань</div>
            <div class="group">${s.queues.map((q) => `<button class="row" data-q="${q}"><div class="grow"><div class="title">Черга ${q}</div></div>${s.queue === q ? '<span style="color:var(--tint)">✓</span>' : ''}</button>`).join('')}</div>
            <div class="footnote">Яка черга саме у вашої квартири, підкаже <a href="${HOE_BOT_URL}" target="_blank" rel="noopener">чат-бот обленерго</a>.</div>`;
        } else {
          body += `<div class="section-title">Ваша черга</div><div class="group"><div class="row"><div class="grow"><div class="title">Черга ${esc(s.queue)}</div></div><span class="badge off">${esc(s.queue)}</span></div></div>`;
        }
      }
    }
  } else {
    body += `<div class="queue-grid">${QUEUES.map((q) => `<button data-q="${q}" class="${s.queue === q ? 'active' : ''}">${q}</button>`).join('')}</div>
      <div class="footnote">Не знаєте чергу? Перевірте на <a href="${HOE_QUEUE_URL}" target="_blank" rel="noopener">сайті обленерго</a> або в <a href="${HOE_BOT_URL}" target="_blank" rel="noopener">чат-боті</a>.</div>`;
  }

  body += `<div class="section-title">Назва</div><input class="field" id="place-name" placeholder="Напр. Дім" maxlength="30" value="${esc(s.name)}">
    <div class="name-chips">${['Дім', 'Робота', 'Батьки', 'Дача'].map((n) => `<button class="chip" data-name="${n}">${n}</button>`).join('')}</div>`;
  if (s.existing) body += `<div class="group" style="margin-top:28px"><button class="row danger" id="delete-place"><div class="grow"><div class="title">Видалити</div></div></button></div>`;

  const scroll = $('.sheet-body')?.scrollTop || 0;
  $('#sheet').innerHTML = `<div class="grabber" aria-hidden="true"></div><div class="sheet-head"><button id="sheet-cancel" style="text-align:left">Скасувати</button>
      <div class="h-title">${s.existing ? 'Редагувати' : 'Нова адреса'}</div>
      <button class="right" id="sheet-save" ${canSave ? '' : 'disabled'}>Готово</button></div>
    <div class="sheet-body">${body}</div>
    <div class="sheet-foot"><button class="btn" id="sheet-save-2" ${canSave ? '' : 'disabled'}>${canSave ? (s.existing ? 'Зберегти' : `Додати · черга ${esc(s.queue)}`) : 'Оберіть адресу або чергу'}</button></div>`;
  $('.sheet-body').scrollTop = scroll;

  const root = $('#sheet');
  $('#sheet-cancel', root).onclick = closeSheet;
  $('#sheet-save', root).onclick = savePlace;
  $('#sheet-save-2', root).onclick = savePlace;
  root.querySelectorAll('[data-mode]').forEach((b) => {
    b.onclick = () => {
      if (s.mode === b.dataset.mode) return;
      root.querySelector('.segmented').style.setProperty('--i', b.dataset.mode === 'address' ? 0 : 1);
      setTimeout(() => { if (sheet === s) switchMode(); }, 160);
    };
    const switchMode = () => {
      s.mode = b.dataset.mode;
      if (s.mode === 'queue') { s.street = null; s.house = null; s.queues = []; }
      else { s.queue = null; loadAddresses().then(renderSheet); }
      renderSheet();
    };
  });
  root.querySelectorAll('[data-q]').forEach((b) => { b.onclick = () => { s.queue = b.dataset.q; renderSheet(); }; });
  root.querySelectorAll('[data-name]').forEach((b) => { b.onclick = () => { s.name = b.dataset.name; $('#place-name').value = s.name; }; });
  $('#place-name', root).oninput = (e) => { s.name = e.target.value; };
  const sq = $('#street-q', root);
  if (sq) {
    const update = () => {
      s.streetQuery = sq.value;
      const res = streetResults(sq.value);
      $('#street-results').innerHTML = res.length
        ? `<div class="group">${res.map((r) => `<button class="row" data-street="${esc(r.name)}"><div class="grow"><div class="title">${esc(r.name)}</div><div class="subtitle">${Object.keys(addresses.streets[r.name]).length} буд.</div></div><span class="chev">›</span></button>`).join('')}</div>`
        : (sq.value.trim().length > 1 ? '<div class="empty-note">Нічого не знайдено</div>' : '');
      $('#street-results').querySelectorAll('[data-street]').forEach((b) => {
        b.onclick = () => { s.street = b.dataset.street; s.house = null; s.queue = null; s.houseQuery = ''; renderSheet(); setTimeout(() => $('#house-q')?.focus(), 50); };
      });
    };
    sq.oninput = update;
    update();
    if (!s.streetQuery) setTimeout(() => sq.focus(), 300);
  }
  const hq = $('#house-q', root);
  if (hq) {
    const update = () => {
      s.houseQuery = hq.value;
      const res = houseResults(hq.value);
      $('#house-results').innerHTML = res.map((h) => `<button data-house="${esc(h)}">${esc(h)}</button>`).join('') || '<div class="empty-note">Такого будинку в базі немає</div>';
      $('#house-results').querySelectorAll('[data-house]').forEach((b) => {
        b.onclick = () => {
          s.house = b.dataset.house;
          s.queues = addresses.streets[s.street][s.house];
          s.queue = s.queues[0];
          renderSheet();
        };
      });
    };
    hq.oninput = update;
    update();
  }
  const cs = $('#change-street', root);
  if (cs) cs.onclick = () => { s.street = null; s.house = null; s.queue = null; s.queues = []; renderSheet(); };
  const ch = $('#change-house', root);
  if (ch) ch.onclick = () => { s.house = null; s.queue = null; s.queues = []; renderSheet(); };
  const del = $('#delete-place', root);
  if (del) {
    del.onclick = () => {
      if (!confirm(`Видалити «${s.existing.name}»?`)) return;
      state.places = state.places.filter((p) => p.id !== s.existing.id);
      if (state.active === s.existing.id) state.active = state.places[0]?.id || null;
      save(); closeSheet(); render(); syncPushSoon();
    };
  }
}

function savePlace() {
  const s = sheet;
  if (!s?.queue) return;
  const place = {
    id: s.existing?.id || uid(),
    name: (s.name || '').trim() || (s.street ? `${s.street.replace(/^\S+\s/, '')}, ${s.house}` : `Черга ${s.queue}`),
    queue: s.queue,
    street: s.mode === 'address' ? s.street : null,
    house: s.mode === 'address' ? s.house : null,
    queues: s.mode === 'address' ? s.queues : [s.queue],
  };
  if (s.existing) state.places = state.places.map((p) => (p.id === place.id ? place : p));
  else state.places.push(place);
  state.active = place.id;
  save();
  closeSheet();
  if (tab !== 'settings') switchTab('home'); else render();
  syncPushSoon();
  toast(s.existing ? 'Збережено' : `Додано: ${place.name}`);
}

// ---------- Навігація ----------
const TAB_TITLES = { home: 'Є світло?', queues: 'Усі черги', settings: 'Налаштування' };

function switchTab(name) {
  if (name === tab) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  tab = name;
  document.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    if (on) { b.classList.remove('bump'); void b.offsetWidth; b.classList.add('bump'); }
  });
  document.querySelectorAll('.tab-view').forEach((v) => { v.hidden = v.dataset.tab !== name; });
  $('#navbar-title').textContent = TAB_TITLES[name];
  haptic();
  render({ animate: true });
  window.scrollTo(0, 0);
  updateNavbar();
}

/**
 * Повна перебудова вкладки. animate — лише при зміні вкладки/місця і першому показі:
 * інакше анімації появи програвались би при кожному оновленні даних.
 */
function render({ animate = false } = {}) {
  hideTip();
  if (tab === 'home') renderHome();
  else if (tab === 'queues') renderQueues();
  else renderSettings();
  const view = document.querySelector(`.tab-view[data-tab="${tab}"]`);
  view.classList.remove('enter');
  if (animate) {
    void view.offsetWidth; // перезапуск анімації
    view.classList.add('enter');
    clearTimeout(render.t);
    render.t = setTimeout(() => view.classList.remove('enter'), 1200);
  }
}

/** Щохвилинне оновлення без перебудови: відлік, прогрес, «зараз». Якщо стан змінився — повний render. */
function tick() {
  const now = Date.now();
  if (tab === 'home' && state.places.length && schedule) {
    const m = statusModel(activePlace(), now);
    if (m.sig !== homeSig) { render(); return; }
    const cd = $('[data-countdown]'); if (cd) cd.textContent = countdownText(m, now);
    const p = progressOf(m, now); const pf = $('[data-progress]'); if (pf && p != null) pf.style.width = `${p.toFixed(1)}%`;
    document.querySelectorAll('[data-rel]').forEach((e) => { e.textContent = relText(+e.dataset.rel, now); });
  }
  const mins = lparts(now).minutes;
  document.querySelectorAll('[data-now]').forEach((e) => { e.style.left = `${mins / 14.4}%`; });
}

const haptic = () => { try { navigator.vibrate?.(8); } catch { /* iOS не підтримує */ } };

document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
$('#sheet-backdrop').onclick = closeSheet;
// На iOS :active спрацьовує лише за наявності обробника touchstart — для відгуку на натискання.
document.addEventListener('touchstart', () => {}, { passive: true });

// ---------- Компактний заголовок при прокручуванні ----------
function updateNavbar() {
  $('#navbar').classList.toggle('show', window.scrollY > 56);
}
window.addEventListener('scroll', () => { updateNavbar(); hideTip(); }, { passive: true });

// ---------- Підказка при дотику до шкали ----------
function hideTip() { const t = $('#bar-tip'); if (t) t.hidden = true; }
document.addEventListener('click', (e) => {
  const wrap = e.target.closest?.('.bar-wrap[data-tips]');
  if (!wrap) { hideTip(); return; }
  const rect = wrap.getBoundingClientRect();
  const min = Math.round(((e.clientX - rect.left) / rect.width) * 1440);
  const ranges = JSON.parse(wrap.dataset.tips).sort((a, b) => a[0] - b[0]);
  // Останній збіг — верхній шар (аварія поверх графіка).
  let hit = null;
  for (const r of ranges) if (min >= r[0] && min < r[1]) hit = r;
  if (!hit) {
    const prevEnd = Math.max(0, ...ranges.filter((r) => r[1] <= min).map((r) => r[1]));
    const nextStart = Math.min(1440, ...ranges.filter((r) => r[0] > min).map((r) => r[0]));
    hit = [prevEnd, nextStart, 'є світло'];
  }
  const tip = $('#bar-tip');
  tip.innerHTML = `<b>${fmtMinutes(hit[0])}–${fmtMinutes(hit[1])}</b> · ${esc(hit[2])}`;
  tip.hidden = false;
  const w = tip.offsetWidth;
  tip.style.left = `${Math.min(Math.max(8, e.clientX - w / 2), innerWidth - w - 8)}px`;
  tip.style.top = `${rect.top - tip.offsetHeight - 8}px`;
  haptic();
  clearTimeout(hideTip.t);
  hideTip.t = setTimeout(hideTip, 2600);
});

// ---------- «Потягнути, щоб оновити» на головній ----------
(() => {
  const ptr = $('#ptr');
  let startY = null, startX = 0, pull = 0, active = false;
  const reset = () => {
    ptr.classList.add('back');
    ptr.style.setProperty('--pull', '0px');
    ptr.style.setProperty('--p', 0);
    $('#view-home').style.transition = '';
    $('#view-home').style.transform = '';
    setTimeout(() => ptr.classList.remove('back', 'ready'), 250);
    startY = null; active = false; pull = 0;
  };
  addEventListener('touchstart', (e) => {
    if (tab !== 'home' || sheet || window.scrollY > 0 || e.touches.length !== 1) return;
    startY = e.touches[0].clientY; startX = e.touches[0].clientX; active = false;
  }, { passive: true });
  addEventListener('touchmove', (e) => {
    if (startY == null) return;
    const dy = e.touches[0].clientY - startY, dx = e.touches[0].clientX - startX;
    if (!active) {
      if (dy < 6 || Math.abs(dx) > Math.abs(dy) || window.scrollY > 0) { if (dy < 0 || Math.abs(dx) > Math.abs(dy)) startY = null; return; }
      active = true;
    }
    e.preventDefault(); // лише поки тягнемо
    pull = Math.min(110, dy * 0.45);
    ptr.style.setProperty('--pull', `${pull}px`);
    ptr.style.setProperty('--p', Math.min(1, pull / 64).toFixed(3));
    if (!ptr.classList.contains('ready') && pull > 64) haptic();
    ptr.classList.toggle('ready', pull > 64);
    $('#view-home').style.transition = 'none';
    $('#view-home').style.transform = `translateY(${pull * 0.6}px)`;
  }, { passive: false });
  addEventListener('touchend', () => {
    if (startY == null) return;
    const go = active && pull > 64;
    reset();
    if (go) { haptic(); fetchSchedule({ manual: true }); }
  }, { passive: true });
})();

// Оновлення відліку часу та даних.
setInterval(() => { if (!sheet && tab !== 'settings' && document.visibilityState === 'visible') tick(); }, 30_000);
setInterval(() => { if (document.visibilityState === 'visible') fetchSchedule({ quiet: true }); }, 5 * 60_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!schedule || Date.now() - schedule.fetchedAt > 2 * 60_000) fetchSchedule({ quiet: true });
  else tick();
});

if ('serviceWorker' in navigator) {
  // Якщо сторінку вже контролював старий service worker, після оновлення перезавантажуємось один раз.
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || sheet) return;
    reloaded = true;
    location.reload();
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => {});
}

render({ animate: true });
fetchSchedule({ quiet: true });
syncPush();
