// Тести логіки сповіщень і парсера: node scripts/test-notify.mjs
import assert from 'node:assert/strict';
import { buildMessages, cleanSettings, mergeSnapshot } from '../worker/src/index.js';
import { readFileSync } from 'node:fs';
import { parseGpvHtml, parsePlanned } from '../worker/src/parse.js';
import { dayFingerprint, emergencyFor, kyivToEpoch, statusAt, inQuietHours, dayRanges, unknownRanges, describeDay } from '../web/js/core.js';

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

// 12. Аварійні відключення: розбір реального списку обленерго (17.12.2026) і зіставлення з адресою.
{
  const E = '2026-12-17';
  const emergency = parsePlanned(readFileSync(new URL('./fixtures/emergency-2026-12-17.html', import.meta.url), 'utf8'))
    .filter((p) => p.city.startsWith('м. Хмельницький'));
  assert.equal(emergency.length, 5);
  const home = { id: 'e1', name: 'Дім', queue: '2.2', street: 'вул. Водопровідна', house: '75' };
  const other = { id: 'e2', name: 'Інше', queue: '2.2', street: 'вул. Зарічанська', house: '44/1' };
  const sch = { days: { [E]: { queues: { '2.2': [[360, 600]] } } }, planned: [], emergency };
  assert.equal(emergencyFor(sch, home).length, 1);
  assert.equal(emergencyFor(sch, other).length, 0);
  assert.equal(emergencyFor(sch, { ...home, street: null }).length, 0); // лише черга — без адреси
  // Статус: аварія 16:38–22:38 → світла немає, і після орієнтовного кінця теж, доки аварія в списку.
  assert.ok(statusAt(sch, home, at(E, '17:00')).current.kinds.includes('emergency'));
  assert.ok(statusAt(sch, home, at(E, '23:30')).current?.kinds.includes('emergency'));
  assert.equal(statusAt(sch, other, at(E, '17:00')).current, null);
  // Аварія не змінює «відбиток» графіка → немає хибного «Графік змінено».
  assert.equal(dayFingerprint(sch, home, E), dayFingerprint({ ...sch, emergency: [] }, home, E));
  // Одне сповіщення про аварію, без повторів; не в тихі години; вимикається налаштуванням.
  const s2 = cleanSettings({ places: [home], beforeOff: 15, beforeOn: 10, onChange: true });
  assert.equal(s2.emergency, true);
  const runE = (settings, now, sent = {}) => buildMessages({ id: 's2' }, settings, sch, new Map(Object.entries(sent).map(([k, v]) => [`s2|${k}`, v])), now);
  const init = { [`chg:e1:${E}`]: dayFingerprint(sch, home, E), [`chg:e1:2026-12-18`]: 'null' };
  let r2 = runE(s2, at(E, '17:00'), init);
  assert.equal(r2.msgs.length, 1); assert.match(r2.msgs[0].title, /Аварійне/); assert.match(r2.msgs[0].body, /з 16:38.*орієнтовно до 22:38/);
  const key = r2.marks.find(([k]) => k.startsWith('em:'))[0];
  assert.equal(runE(s2, at(E, '17:05'), { ...init, [key]: '1' }).msgs.length, 0);
  assert.equal(runE({ ...s2, emergency: false }, at(E, '17:00'), init).msgs.length, 0);
  assert.equal(runE({ ...s2, quiet: { from: '16:00', to: '18:00' } }, at(E, '17:00'), init).msgs.length, 0);
  // Зміна графіка під час аварії: текст «Графік змінено» — лише графік, без злитого кінця аварії (22:38).
  {
    const sch2 = { ...sch, days: { [E]: { queues: { '2.2': [[360, 600], [960, 1200]] } } } };
    const r3 = buildMessages({ id: 's2' }, s2, sch2, new Map(Object.entries({ ...init, [key]: '1' }).map(([k, v]) => [`s2|${k}`, v])), at(E, '17:00'));
    const chg = r3.msgs.find((m) => /змінено/.test(m.title));
    assert.ok(chg); assert.match(chg.body, /16:00–20:00/); assert.doesNotMatch(chg.body, /22:38/);
  }
  // «Скоро увімкнуть» не рахується від орієнтовного кінця аварії.
  assert.equal(runE(s2, at(E, '22:30'), { ...init, [key]: '1' }).msgs.length, 0);
}

// 13. Збій одного джерела (напр. тайм-аут) не стирає його попередні дані, а успіх — оновлює.
{
  const prev = { days: {}, planned: [{ id: 'p' }], emergency: [{ id: 'e' }] };
  const m1 = mergeSnapshot({ days: {}, planned: [], emergency: [], errors: ['emergency: The operation was aborted due to timeout'], fetchedAt: Date.now() }, prev);
  assert.deepEqual(m1.emergency, prev.emergency); assert.deepEqual(m1.planned, []);
  const m2 = mergeSnapshot({ days: {}, planned: [], emergency: [], errors: ['planned: HTTP 502'], fetchedAt: Date.now() }, prev);
  assert.deepEqual(m2.planned, prev.planned); assert.deepEqual(m2.emergency, []);
}

// 14. Усунуті аварії: зникла зі списку → emergencyDone; збій джерела не «усуває»; повернулась — знову активна.
{
  const E = '2026-12-17';
  const A = { kind: 'Аварійні', start: at(E, '16:45'), end: at(E, '22:45'), streets: [{ street: 'вул. Зарічанська', houses: ['44/1'] }] };
  const B = { kind: 'Аварійні', start: at(E, '16:38'), end: at(E, '22:38'), streets: [{ street: 'вул. Водопровідна', houses: ['75'] }] };
  const t1 = at(E, '18:00');
  const m1 = mergeSnapshot({ days: {}, planned: [], emergency: [B], errors: [], fetchedAt: t1 }, { days: {}, planned: [], emergency: [A, B] });
  assert.deepEqual(m1.emergency, [B]); assert.equal(m1.emergencyDone.length, 1); assert.equal(m1.emergencyDone[0].start, A.start); assert.equal(m1.emergencyDone[0].resolvedAt, t1);
  const m2 = mergeSnapshot({ days: {}, planned: [], emergency: [], errors: ['emergency: eventlist 1: неочікувана сторінка'], fetchedAt: t1 }, { days: {}, planned: [], emergency: [A, B] });
  assert.equal(m2.emergencyDone.length, 0); assert.equal(m2.emergency.length, 2);
  const m3 = mergeSnapshot({ days: {}, planned: [], emergency: [A, B], errors: [], fetchedAt: t1 + 300_000 }, m1);
  assert.equal(m3.emergencyDone.length, 0);
  const m4 = mergeSnapshot({ days: {}, planned: [], emergency: [B], errors: [], fetchedAt: t1 + 40 * 3600_000 }, m1);
  assert.equal(m4.emergencyDone.length, 0); // забуваємо через 36 год

  // «Світло повернули»: лише якщо ми повідомляли про аварію; під час графіка — інший текст; при іншій аварії — мовчки.
  const zar = { id: 'z1', name: 'Тато', queue: '2.2', street: 'вул. Зарічанська', house: '44/1' };
  const st = cleanSettings({ places: [zar], onChange: false });
  const go = (sch, now, sent) => buildMessages({ id: 's3' }, st, sch, new Map(Object.entries(sent).map(([k, v]) => [`s3|${k}`, v])), now);
  const schDone = { days: { [E]: { queues: { '2.2': [[1380, 1440]] } } }, planned: [], emergency: [], emergencyDone: m1.emergencyDone };
  const emKey = `em:z1:${A.start}`;
  let r = go(schDone, at(E, '18:05'), { [emKey]: '1' });
  assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].title, /Світло повернули/); assert.match(r.msgs[0].body, /близько 18:00 \(була з 16:45\)/);
  assert.equal(go(schDone, at(E, '18:05'), {}).msgs.length, 0); // про аварію не повідомляли
  assert.equal(go(schDone, at(E, '18:10'), { [emKey]: '1', [`emr:z1:${A.start}`]: '1' }).msgs.length, 0); // без повторів
  r = go({ ...schDone, days: { [E]: { queues: { '2.2': [[1050, 1200]] } } } }, at(E, '18:05'), { [emKey]: '1' });
  assert.match(r.msgs[0].title, /Аварію усунуто/); assert.match(r.msgs[0].body, /за графіком до 20:00/);
  const other = { ...A, start: at(E, '17:30'), end: at(E, '23:30') };
  r = go({ ...schDone, emergency: [other] }, at(E, '18:05'), { [emKey]: '1', [`em:z1:${other.start}`]: '1' });
  assert.equal(r.msgs.length, 0); assert.ok(r.marks.some(([k]) => k === `emr:z1:${A.start}`));
}

// 15. Часовий пояс телефона (Польща, на 1 год раніше за Київ)
{
  const W = 'Europe/Warsaw';
  const E = '2026-12-18', P = '2026-12-17';
  const at = (date, hm) => { const [h, m] = hm.split(':').map(Number); return kyivToEpoch(date, h * 60 + m); };
  const pl = { id: 'w1', name: 'Дім', queue: '2.2' };
  const sch = { days: { [P]: { queues: { '2.2': [[360, 600]] } }, [E]: { queues: { '2.2': [[0, 120], [540, 780], [960, 1200], [1380, 1440]] } } }, planned: [], emergency: [] };
  const go = (settings, now, sent = {}) => buildMessages({ id: 'sw' }, cleanSettings({ places: [pl], ...settings }), sch, new Map(Object.entries(sent).map(([k, v]) => [`sw|${k}`, v])), now);
  const init = { [`chg:w1:${E}`]: dayFingerprint(sch, pl, E), [`chg:w1:${addD(E)}`]: 'null', [`chg:w1:${P}`]: dayFingerprint(sch, pl, P) };
  function addD(d) { return new Date(Date.parse(d) + 86400_000).toISOString().slice(0, 10); }
  // пояс зберігається; некоректний — Київ
  assert.equal(cleanSettings({ tz: W }).tz, W); assert.equal(cleanSettings({ tz: 'Mars/Olympus' }).tz, 'Europe/Kyiv'); assert.equal(cleanSettings({}).tz, 'Europe/Kyiv');
  // нагадування: відключення о 09:00 Києва = 08:00 у Польщі
  let r = go({ beforeOff: 15, tz: W }, at(E, '08:50'), init);
  assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].body, /о 08:00\. Увімкнуть о 12:00/);
  // для київського підписника — як і було
  r = go({ beforeOff: 15 }, at(E, '08:50'), init);
  assert.match(r.msgs[0].body, /о 09:00\. Увімкнуть о 13:00/);
  // тихі години 23–07 за польським часом: 00:30 Києва = 23:30 у Польщі — тиша; для Києва 00:30 — теж
  r = go({ beforeOff: 60, tz: W, quiet: { from: '23:00', to: '07:00' } }, at(E, '08:10'), init); // 07:10 у Польщі — вже не тиша
  assert.equal(r.msgs.length, 1);
  r = go({ beforeOff: 60, quiet: { from: '23:00', to: '07:00' } }, at(E, '06:10'), init); // 06:10 Києва — тиша
  assert.equal(r.msgs.length, 0);
  r = go({ beforeOff: 60, tz: W, quiet: { from: '23:00', to: '07:00' } }, at(E, '07:10'), init); // 06:10 у Польщі — тиша
  assert.equal(r.msgs.length, 0);
  // ранкове зведення о 07:00 за польським часом приходить о 08:00 Києва, із польськими годинами доби
  r = go({ digest: '07:00', tz: W }, at(E, '07:30'), init);
  assert.equal(r.msgs.length, 0);
  r = go({ digest: '07:00', tz: W }, at(E, '08:00'), init);
  assert.equal(r.msgs.length, 1);
  assert.match(r.msgs[0].body, /^Дім \(2\.2\): 00:00–01:00, 08:00–12:00, 15:00–19:00, 22:00–23:00 · без світла 10 год \(після 23:00 — ще невідомо\)$/);
  assert.ok(r.marks.some(([k]) => k === `dig:${E}`));
  // «Графік змінено» — київська доба, але години польські; ключі chg — київські дати, як і раніше
  const sch2 = { ...sch, days: { ...sch.days, [E]: { queues: { '2.2': [[0, 180]] } } } };
  r = buildMessages({ id: 'sw' }, cleanSettings({ places: [pl], onChange: true, tz: W }), sch2, new Map(Object.entries(init).map(([k, v]) => [`sw|${k}`, v])), at(E, '10:00'));
  assert.equal(r.msgs.length, 1); assert.match(r.msgs[0].title, /Графік на сьогодні змінено/);
  assert.match(r.msgs[0].body, /18 грудня: 17 грудня 23:00–02:00 · без світла 3 год/);
  assert.ok(r.marks.some(([k]) => k === `chg:w1:${E}`));
  // для Києва опис не змінився
  assert.equal(describeDay(sch2, pl, E), '00:00–03:00 · без світла 3 год');
  // доба в польському поясі: невідома остання година, відомі вчорашні київські години
  assert.deepEqual(unknownRanges(sch, E, W), [{ from: 1380, to: 1440 }]);
  assert.deepEqual(unknownRanges(sch, P, W), []);
  assert.deepEqual(dayRanges(sch, pl, P, { tz: W }).map((r) => [r.from, r.to]), [[300, 540], [1380, 1440]]);
  // mergeSnapshot тримає вчорашню київську добу
  const snap = { days: { [E]: sch.days[E] }, planned: [], emergency: [], errors: [], fetchedAt: at(E, '00:37') };
  const m = mergeSnapshot(snap, { days: { [P]: sch.days[P], '2026-12-16': { queues: {} } } });
  assert.deepEqual(Object.keys(m.days).sort(), [P, E]);
}

console.log('✅ Усі тести пройдено');
