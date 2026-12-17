// Збір актуальних даних з hoe.com.ua.
import { addDays, todayKyiv } from '../../web/js/core.js';
import { findGpvPosts, hasNextPage, htmlToText, parseGpvHtml, parsePlanned } from './parse.js';

const BASE = 'https://hoe.com.ua';
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; ye-svitlo/1.0; +https://github.com)', 'Accept-Language': 'uk' };
const REM_KHMELNYTSKYI = '21';
const CITY_PREFIX = 'м. Хмельницький';

async function getText(url, init = {}) {
  // Тайм-аут, щоб повільний сайт обленерго не підвішував відповідь застосунку.
  const res = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

function dmy(date) {
  const [y, m, d] = date.split('-');
  return `${d}.${m}.${y}`;
}

/**
 * Відключення з /shutdown/eventlist по Хмельницькому РЕМ, лише місто.
 * TypeId=2 — планові (на 5 днів уперед), TypeId=1 — аварійні.
 * Для аварійних обленерго ігнорує дати й віддає всі, що тривають зараз; аварія зникає, щойно світло відновили.
 * Тому сторінку без заголовка списку («виберіть РЕМ», помилка сайту) вважаємо збоєм, а не «аварій немає».
 */
async function collectEventList(typeId, from, to, { keepOverdue = false } = {}) {
  const range = `${dmy(from)} - ${dmy(to)}`;
  const all = [];
  for (let page = 1; page <= 6; page++) {
    const body = new URLSearchParams({ TypeId: typeId, RemId: REM_KHMELNYTSKYI, PageNumber: String(page), DateRange: range });
    const html = await getText(`${BASE}/shutdown/eventlist`, {
      method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (!/відключення\s*-\s*Хмельницький РЕМ/i.test(htmlToText(html))) throw new Error(`eventlist ${typeId}: неочікувана сторінка`);
    all.push(...parsePlanned(html));
    if (!hasNextPage(html, page)) break;
  }
  return all
    // Аварійне лишається, доки воно в списку, навіть якщо орієнтовний час відновлення минув.
    .filter((p) => p.city.startsWith(CITY_PREFIX) && (keepOverdue || p.end > Date.now() - 3600_000))
    .map(({ kind, start, end, streets }) => ({ kind, start, end, streets }));
}

export const collectPlanned = (today) => collectEventList('2', today, addDays(today, 5));
export const collectEmergency = (today) => collectEventList('1', addDays(today, -1), addDays(today, 1), { keepOverdue: true });

/** Повний знімок: { days: {date: {queues, updated, note}}, planned: [...], emergency: [...], sources, errors, fetchedAt } */
export async function collectSchedule(now = Date.now()) {
  const today = todayKyiv(now);
  const yesterday = addDays(today, -1);
  const days = {};
  const sources = [];
  const errors = [];

  // 1) Пости «Прогноз ГПВ на …» з головної (новіші першими): там з'являється графік на завтра.
  try {
    const home = await getText(`${BASE}/`);
    const posts = findGpvPosts(home, today).filter((p) => !p.date || p.date >= today).slice(0, 3);
    for (const p of posts) {
      try {
        const parsed = parseGpvHtml(await getText(BASE + p.href), today);
        for (const [date, day] of Object.entries(parsed)) {
          if (date >= today && !days[date]) { days[date] = { ...day, source: BASE + p.href }; }
        }
        sources.push(p.href);
      } catch (e) { errors.push(String(e.message || e)); }
    }
  } catch (e) { errors.push(String(e.message || e)); }

  // 2) Сторінка «Погодинні відключення» — запасне джерело на сьогодні.
  try {
    const url = `${BASE}/page/pogodinni-vidkljuchennja`;
    const parsed = parseGpvHtml(await getText(url), today);
    for (const [date, day] of Object.entries(parsed)) {
      if (date > yesterday && !days[date]) days[date] = { ...day, source: url };
    }
    sources.push('/page/pogodinni-vidkljuchennja');
  } catch (e) { errors.push(String(e.message || e)); }

  // Помилки з префіксом джерела: за ним mergeSnapshot вирішує, чи залишити попередні дані.
  const [planned, emergency] = await Promise.all([
    collectPlanned(today).catch((e) => { errors.push(`planned: ${e.message || e}`); return []; }),
    collectEmergency(today).catch((e) => { errors.push(`emergency: ${e.message || e}`); return []; }),
  ]);

  return { days, planned, emergency, sources, errors, fetchedAt: now };
}
