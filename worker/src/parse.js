// Розбір сторінок hoe.com.ua: графіки ГПВ (текст у пості) і планові відключення (HTML-таблиця).
import { MONTHS_GEN, QUEUES, kyivToEpoch, mergeRanges } from '../../web/js/core.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘' };

export function htmlToText(html) {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&(\w+);/g, (m, n) => ENTITIES[n] ?? m)
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n\s*/g, '\n')
    .trim();
}

function pad(n) { return String(n).padStart(2, '0'); }

/** Вгадати рік для дня/місяця без року відносно «сьогодні». */
function withYear(day, month, today) {
  const [ty, tm] = today.split('-').map(Number);
  let y = ty;
  if (month - tm > 6) y--; else if (tm - month > 6) y++;
  return `${y}-${pad(month)}-${pad(day)}`;
}

export function findDate(text, today) {
  const full = text.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (full) return `${full[3]}-${pad(+full[2])}-${pad(+full[1])}`;
  const re = new RegExp(`(\\d{1,2})\\s+(${MONTHS_GEN.join('|')})`, 'i');
  const m = text.match(re);
  if (m) return withYear(+m[1], MONTHS_GEN.indexOf(m[2].toLowerCase()) + 1, today);
  return null;
}

const TIME_RANGE = /(\d{1,2})[:.](\d{2})\s*[–—-]\s*(\d{1,2})[:.](\d{2})/g;

function parseQueueLines(text) {
  const queues = {};
  for (const m of text.matchAll(/Підчерг[аи]\s+(\d)\.(\d)\s*[–—:-]?\s*([^\n]*)/gi)) {
    const q = `${m[1]}.${m[2]}`;
    if (!QUEUES.includes(q)) continue;
    const ranges = [];
    for (const t of m[3].matchAll(TIME_RANGE)) {
      const a = +t[1] * 60 + +t[2];
      let b = +t[3] * 60 + +t[4];
      if (b <= a) b = 1440; // 22:00-00:00 або перехід через північ — обрізаємо до кінця доби
      ranges.push([a, Math.min(b, 1440)]);
    }
    queues[q] = mergeRanges([...(queues[q] || []), ...ranges]);
  }
  return queues;
}

function subtract(ranges, remove) {
  let out = ranges.map((r) => [...r]);
  for (const [ra, rb] of remove) {
    const next = [];
    for (const [a, b] of out) {
      if (rb <= a || ra >= b) { next.push([a, b]); continue; }
      if (a < ra) next.push([a, ra]);
      if (rb < b) next.push([rb, b]);
    }
    out = next;
  }
  return out;
}

/**
 * Розбирає HTML посту/сторінки з ГПВ. Повертає { [date]: {queues, note, updated} }.
 * Новіші розділи — вгорі, розділені <hr>. «Додаткові години» додаються до базового графіка під ними.
 */
export function parseGpvHtml(html, today) {
  const m = html.match(/<div class="post">([\s\S]*?)<div class="(?:page__arrows-wrapper|content-sidebar)/);
  const body = m ? m[1] : html;
  const sections = body.split(/<hr\s*\/?>/i).map(htmlToText).filter(Boolean);

  const parsed = [];
  let lastDate = null;
  for (const text of sections) {
    const date = findDate(text, today) || lastDate;
    const queues = parseQueueLines(text);
    const hasQueues = Object.keys(queues).length > 0;
    let kind = null;
    if (/не\s+(будуть\s+)?застосов|не\s+прогнозу|відключень\s+не\s+(буде|передбачено)|скасовано\s+(графік|ГПВ)/i.test(text) && !hasQueues) kind = 'none';
    else if (hasQueues && /Додатков/i.test(text)) kind = 'add';
    else if (hasQueues && /(скасов|відмін|не\s+буде\s+відключ)/i.test(text)) kind = 'remove';
    else if (hasQueues) kind = 'base';
    if (!kind || !date) continue;
    lastDate = date;
    const updated = text.match(/оновлено\s+з\s+(\d{1,2}[:.]\d{2})/i)?.[1]?.replace('.', ':') || null;
    parsed.push({ date, kind, queues, updated, text });
  }

  const result = {};
  const dates = [...new Set(parsed.map((p) => p.date))];
  for (const date of dates) {
    const secs = parsed.filter((p) => p.date === date);
    const baseIdx = secs.findIndex((s) => s.kind === 'base' || s.kind === 'none');
    const base = baseIdx >= 0 ? secs[baseIdx] : null;
    const queues = {};
    if (base?.kind === 'base') for (const [q, r] of Object.entries(base.queues)) queues[q] = r;
    // Зміни, що стоять вище за базовий графік, застосовуємо знизу вгору (від старих до нових).
    const changes = (baseIdx >= 0 ? secs.slice(0, baseIdx) : secs).reverse();
    for (const ch of changes) {
      for (const [q, r] of Object.entries(ch.queues)) {
        if (ch.kind === 'add') queues[q] = mergeRanges([...(queues[q] || []), ...r]);
        if (ch.kind === 'remove') queues[q] = subtract(queues[q] || [], r);
      }
    }
    if (!base && !changes.length) continue;
    for (const q of QUEUES) queues[q] ??= [];
    const updated = secs.find((s) => s.updated)?.updated || null;
    const note = base?.kind === 'none' && !changes.length ? 'Графіки не застосовуються' : null;
    result[date] = { queues, updated, note };
  }
  return result;
}

/** Посилання на пости «Прогноз ГПВ на N місяця» з головної сторінки (новіші — першими). */
export function findGpvPosts(homeHtml, today) {
  const out = [];
  const seen = new Set();
  for (const m of homeHtml.matchAll(/href="(\/post\/[^"]*gpv[^"]*\.html)"/gi)) {
    const href = m[1];
    if (seen.has(href) || /gop|gvp-obmezh/i.test(href)) continue;
    seen.add(href);
    const slug = href.match(/na-(\d{1,2})-([a-z]+)/i);
    const translit = ['sichnja', 'ljutogo', 'bereznja', 'kvitnja', 'travnja', 'chervnja', 'lipnja', 'serpnja', 'veresnja', 'zhovtnja', 'listopada', 'grudnja'];
    let date = null;
    if (slug) {
      const mi = translit.indexOf(slug[2].toLowerCase());
      if (mi >= 0) date = withYear(+slug[1], mi + 1, today);
    }
    out.push({ href, date });
  }
  return out;
}

/** Планові відключення з /shutdown/eventlist. Повертає [{city, kind, start, end, streets:[{street, houses}]}]. */
export function parsePlanned(html) {
  const out = [];
  let cur = null;
  for (const chunk of html.split(/<tr\b/i).slice(1)) {
    const head = chunk.slice(0, 60);
    if (/class="street"/.test(head)) {
      if (!cur) continue;
      for (const pm of chunk.matchAll(/<strong>([\s\S]*?)<\/strong>\s*<span class="house">([\s\S]*?)<\/span>/g)) {
        cur.streets.push({
          street: htmlToText(pm[1]).replace(/\s+/g, ' '),
          houses: htmlToText(pm[2]).split(/[,;]/).map((h) => h.trim()).filter(Boolean),
        });
      }
      continue;
    }
    const city = chunk.match(/<p class="city">([\s\S]*?)<\/p>/);
    if (!city) continue;
    const times = [...chunk.matchAll(/<div class="stime">\s*(\d{2})\.(\d{2})\.(\d{4})\s*(?:<strong>\s*(\d{1,2}):(\d{2})\s*<\/strong>)?/g)];
    if (times.length < 3) continue;
    const toTs = (t) => kyivToEpoch(`${t[3]}-${t[2]}-${t[1]}`, (+(t[4] ?? 0)) * 60 + +(t[5] ?? 0));
    const tds = [...chunk.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) => htmlToText(x[1]));
    cur = { city: htmlToText(city[1]), kind: tds[1] || 'Планові', start: toTs(times[1]), end: toTs(times[2]), streets: [] };
    out.push(cur);
  }
  return out;
}

export function hasNextPage(html, page) {
  return new RegExp(`data-page="${page + 1}"`).test(html);
}
