// Тести логіки сповіщень і парсера: node scripts/test-notify.mjs
import assert from 'node:assert/strict';
import { buildMessages, cleanSettings } from '../worker/src/index.js';
import { parseGpvHtml } from '../worker/src/parse.js';
import { kyivToEpoch, statusAt, inQuietHours } from '../web/js/core.js';

const D = '2026-12-10', T = '2026-12-11';
const at = (date, hm) => { const [h, m] = hm.split(':').map(Number); return kyivToEpoch(date, h * 60 + m); };
const place = { id: 'p1', name: 'Дім', queue: '3.2', street: 'вул. Проскурівська', house: '8' };
const schedule = {
  days: { [D]: { queues: { '3.2': [[360, 540], [720, 960]] } } },
  planned: [{ kind: 'Планові', start: at(D, '18:00'), end: at(D, '20:00'), streets: [{ street: 'вул. Проскурівська', houses: ['8', '10'] }] }],
};
const sub = { id: 's1' };
const base = cleanSettings({ places: [place], beforeOff: 15, beforeOn: 10, onChange: true });
const run = (settings, now, sent = {}) => buildMessages(sub, settings, schedule, new Map(Object.entries(sent).map(([k, v]) => [`s1|${k}`, v])), now);
const initDone = { [`chg:p1:${D}`]: '360-540,720-960,1080-1200', [`chg:p1:${T}`]: 'null' };

// 1. Перед відключенням (за 10 хв до 06:00)
let r = run(base, at(D, '05:50'), initDone);
assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].body, /через 10 хв, о 06:00.*Увімкнуть о 09:00/);
// повторно не шлемо
r = run(base, at(D, '05:55'), { ...initDone, [`off:p1:${at(D, '06:00')}`]: '1' });
assert.equal(r.msgs.length, 0);
// 2. Тихі години 23–07 блокують нагадування
r = run({ ...base, quiet: { from: '23:00', to: '07:00' } }, at(D, '05:50'), initDone);
assert.equal(r.msgs.length, 0);
// 3. Перед увімкненням
r = run(base, at(D, '08:52'), initDone);
assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].title, /увімкнуть/);
// 4. Планове відключення за адресою
r = run(base, at(D, '17:50'), initDone);
assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].body, /о 18:00.*Планове/);
// 5. Перший запуск — лише запам'ятовуємо стан, без повідомлень
r = run(base, at(D, '10:00'), {});
assert.equal(r.msgs.length, 0); assert.equal(r.marks.filter(([k]) => k.startsWith('chg:')).length, 2);
// 6. Опубліковано графік на завтра
schedule.days[T] = { queues: { '3.2': [[0, 120]] } };
r = run(base, at(D, '20:00'), initDone);
assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].title, /завтра опубліковано/); assert.match(r.msgs[0].body, /00:00–02:00/);
// 7. Зміна графіка на сьогодні
r = run(base, at(D, '20:00'), { ...initDone, [`chg:p1:${D}`]: '360-540', [`chg:p1:${T}`]: '0-120' });
assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].title, /сьогодні змінено/);
// 8. Ранкове зведення
r = run({ ...base, digest: '07:00' }, at(D, '07:03'), { ...initDone, [`chg:p1:${T}`]: '0-120' });
assert.ok(r.msgs.some((m) => /Світло на сьогодні/.test(m.title)));
// 9. Статус: відключення через північ зливається
schedule.days[D].queues['3.2'].push([1320, 1440]);
const st = statusAt(schedule, place, at(D, '23:00'));
assert.equal(st.current.end, at(T, '02:00'));
// 10. Тихі години через північ
assert.ok(inQuietHours({ from: '23:00', to: '07:00' }, 30)); assert.ok(!inQuietHours({ from: '23:00', to: '07:00' }, 12 * 60));

// Парсер: додаткові години + скасування
const html = `<div class="post"><p>оновлено графік на 10 грудня (оновлено з 12:00)</p><p>Скасовано години відключень:</p><p>Підчерга 1.1 - 16:00-17:00</p><hr />
<p>оновлено ГПВ на 10 грудня (оновлено з 10:30)</p><p>Додаткові години відсутності електроенергії:</p><p>Підчерга 1.2 - 14:00-15:00</p><hr />
<p>10.12.2026 р. будуть застосовані ГПВ</p><p>Підчерга 1.1 – 04:00-06:00; 16:00-19:00.<br />Підчерга 1.2 – 15:00-18:00.</p></div><div class="content-sidebar">`;
const p = parseGpvHtml(html, D)[D];
assert.deepEqual(p.queues['1.1'], [[240, 360], [1020, 1140]]);
assert.deepEqual(p.queues['1.2'], [[840, 1080]]);
assert.equal(p.updated, '12:00');

console.log('✅ Усі тести пройдено');
