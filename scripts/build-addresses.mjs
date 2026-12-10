// Збирає базу «адреса → черга» для м. Хмельницький з XLSX-файлу Хмельницькобленерго.
// Використання:
//   node scripts/build-addresses.mjs              — знайде актуальний файл на hoe.com.ua і завантажить
//   node scripts/build-addresses.mjs file.xlsx    — з локального файлу
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFirstSheet } from './lib/xlsx.mjs';

const BASE = 'https://hoe.com.ua';
const PAGE = `${BASE}/page/pogodinni-vidkljuchennja`;
const CITY = 'Хмельницький';
const OUT = new URL('../web/data/addresses.json', import.meta.url);

async function fetchXlsx() {
  const html = await (await fetch(PAGE, { headers: { 'User-Agent': 'ye-svitlo/1.0' } })).text();
  const links = [...html.matchAll(/href="([^"]+\.xlsx)"/g)].map((m) => m[1]);
  const link = links.find((l) => /Хмельницький_РЕМ_побут/i.test(decodeURI(l)));
  if (!link) throw new Error('Не знайдено посилання на XLSX Хмельницького РЕМ (побут)');
  const url = new URL(encodeURI(decodeURI(link)), BASE).href;
  console.log('Завантажую', decodeURI(url));
  const res = await fetch(url, { headers: { 'User-Agent': 'ye-svitlo/1.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} для ${url}`);
  return { buf: Buffer.from(await res.arrayBuffer()), source: decodeURI(url) };
}

function splitHouses(s) {
  return s.split(/[,;]/).map((h) => h.trim()).filter(Boolean);
}

async function main() {
  const arg = process.argv[2];
  const { buf, source } = arg ? { buf: await readFile(arg), source: arg } : await fetchXlsx();
  const rows = readFirstSheet(buf);

  // Колонки: Населений пункт | Вулиця | Список будинків | Черга/підчерга.
  // Об'єднані клітинки: порожнє значення = як у попередньому рядку.
  let settlement = '', street = '';
  const streets = {};
  let rowsUsed = 0;
  for (const r of rows) {
    const [s = '', st = '', houses = '', queueRaw = ''] = r;
    if (/^Населений пункт$/i.test(s) || /РЕМ/.test(s)) continue;
    if (s) { settlement = s; street = ''; }
    if (st) street = st.replace(/^(вул\.|пров\.|проїзд|просп\.|пр-т|пл\.|б-р|бульв\.|туп\.|узвіз)\s*/i, '$1 ').replace(/\s+/g, ' ');
    const q = queueRaw.match(/(\d)\.(\d)/);
    if (!q || settlement !== CITY || !street || !houses) continue;
    const queue = `${q[1]}.${q[2]}`;
    rowsUsed++;
    const map = (streets[street] ??= {});
    for (const h of splitHouses(houses)) {
      const list = (map[h] ??= []);
      if (!list.includes(queue)) list.push(queue);
    }
  }

  const names = Object.keys(streets).sort((a, b) => a.localeCompare(b, 'uk'));
  if (names.length < 50) throw new Error(`Підозріло мало вулиць (${names.length}) — формат файлу змінився?`);
  const sorted = {};
  for (const n of names) {
    const houses = streets[n];
    const keys = Object.keys(houses).sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }));
    sorted[n] = Object.fromEntries(keys.map((k) => [k, houses[k].sort()]));
  }
  const fileDate = source.match(/_(\d{2})(\d{2})(\d{4})\.xlsx$/);
  const out = {
    city: CITY,
    source: source.replace(/^.*\//, ''),
    sourceDate: fileDate ? `${fileDate[3]}-${fileDate[2]}-${fileDate[1]}` : null,
    streets: sorted,
  };
  await mkdir(new URL('.', OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out));
  const houseCount = names.reduce((n, s) => n + Object.keys(sorted[s]).length, 0);
  console.log(`Готово: ${names.length} вулиць, ${houseCount} будинків, ${rowsUsed} рядків → web/data/addresses.json`);
}

main().catch((e) => { console.error(e); process.exit(1); });
