// Перевірка парсерів на живих даних hoe.com.ua: node scripts/check-live.mjs
import { collectSchedule } from '../worker/src/collect.js';
import { describeRanges, dayRanges, fmtDateHuman } from '../web/js/core.js';

const s = await collectSchedule();
console.log('Дати:', Object.keys(s.days), 'джерела:', s.sources);
for (const [date, day] of Object.entries(s.days)) {
  console.log(`\n== ${fmtDateHuman(date)} (оновлено ${day.updated ?? '—'}) ${day.note ?? ''}`);
  for (const q of Object.keys(day.queues)) {
    console.log(q, describeRanges(dayRanges(s, { queue: q }, date)));
  }
}
console.log(`\nПланових у місті: ${s.planned.length}`);
for (const p of s.planned.slice(0, 3)) {
  console.log(new Date(p.start).toISOString(), '→', new Date(p.end).toISOString(), p.kind, p.streets.length, 'вулиць, напр.', p.streets[0]?.street);
}
if (s.errors.length) console.log('Помилки:', s.errors);
