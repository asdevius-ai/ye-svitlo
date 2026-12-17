// Сторінка статистики «Є світло?». Показує лише агреговані дані з /api/admin/stats.
import { API_BASE } from './config.js';
import { QUEUES, fmtDateHuman, fmtTime, kyivParts } from './core.js';

const KEY = 'ye-svitlo:admin';
const root = document.getElementById('admin');
const tip = document.getElementById('tip');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n || 0).toLocaleString('uk-UA');
const shortDate = (d) => { const [, m, day] = d.split('-'); return `${+day}.${m}`; };

let stats = null;

function renderLogin(error = '') {
  root.innerHTML = `<div class="login"><div style="font-size:56px">📊</div><h1 style="margin:8px 0 0">Статистика</h1>
    <p class="footnote" style="margin:6px 0 0">«Є світло?» — лише для власника</p>
    <form id="login-form"><input class="field" id="pw" type="password" placeholder="Пароль" autocomplete="current-password" autofocus>
    <div class="err">${esc(error)}</div><button class="btn" type="submit">Увійти</button></form></div>`;
  document.getElementById('login-form').onsubmit = (e) => {
    e.preventDefault();
    const pw = document.getElementById('pw').value.trim();
    if (!pw) return;
    localStorage.setItem(KEY, pw);
    load();
  };
}

async function load() {
  const pw = localStorage.getItem(KEY);
  if (!pw) { renderLogin(); return; }
  try {
    const res = await fetch(`${API_BASE}/api/admin/stats`, { headers: { Authorization: `Bearer ${pw}` }, cache: 'no-store' });
    if (res.status === 401) { localStorage.removeItem(KEY); renderLogin('Невірний пароль'); return; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    stats = await res.json();
    render();
  } catch (e) {
    if (stats) render(`Не вдалося оновити: ${e.message}`);
    else root.innerHTML = `<div class="login"><div class="err">Не вдалося завантажити: ${esc(e.message)}</div><button class="btn" id="retry">Спробувати ще</button></div>`;
    document.getElementById('retry')?.addEventListener('click', load);
  }
}

// ---------- Компоненти ----------
const tile = (k, v, s = '') => `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;

/** Вертикальні стовпчики за днями. Одна серія, тому без легенди: заголовок називає її. */
function vbars(id, title, series, key, { unit = '', extra } = {}) {
  const values = series.map((d) => d[key]);
  const max = Math.max(...values, 0);
  const top = niceMax(max);
  const total = values.reduce((a, b) => a + b, 0);
  const today = kyivParts().date;
  const cols = series.map((d, i) => {
    const v = values[i];
    const h = top ? (v / top) * 100 : 0;
    const label = `${fmtDateHuman(d.date)}: ${num(v)}${unit}${extra ? extra(d) : ''}`;
    return `<div class="col${v ? '' : ' zero'}${d.date === today ? ' today' : ''}" data-tip="${esc(label)}" aria-label="${esc(label)}"><div class="bar-v" style="height:${h}%"></div></div>`;
  }).join('');
  const grid = top ? [0.5, 1].map((f) => `<div class="gridline" style="bottom:${f * 100}%"><span>${num(Math.round(top * f))}</span></div>`).join('') : '';
  const rows = [...series].reverse().map((d) => `<tr><td>${shortDate(d.date)}</td><td>${num(d[key])}</td></tr>`).join('');
  return `<div class="chart-card" id="${id}">
    <div class="chart-head"><span class="t">${title}</span><span class="s">за 30 днів: ${num(total)}</span></div>
    <div class="vbars">${grid}${cols}</div>
    <div class="xlabels"><span>${shortDate(series[0].date)}</span><span>${shortDate(series[Math.floor(series.length / 2)].date)}</span><span>сьогодні</span></div>
    <details class="table-view"><summary>Показати таблицею</summary><table><tr><th>Дата</th><th>${title}</th></tr>${rows}</table></details>
  </div>`;
}

function niceMax(v) {
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return v;
}

function hbars(entries) {
  const max = Math.max(...entries.map(([, v]) => v), 0);
  return `<div class="hbars">${entries.map(([k, v]) => `<div class="hrow" data-tip="${esc(`${k}: ${num(v)}`)}">
    <span class="hname">${esc(k)}</span><div class="htrack"><div class="hfill" style="width:${max ? (v / max) * 100 : 0}%"></div></div><span class="hval">${num(v)}</span></div>`).join('')}</div>`;
}

function rows(list) {
  return `<div class="group">${list.map(([k, v, s]) => `<div class="row"><div class="grow"><div class="title">${k}</div>${s ? `<div class="subtitle">${s}</div>` : ''}</div><span class="value">${v}</span></div>`).join('')}</div>`;
}

function uaShort(ua) {
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? `Android${(ua.match(/Android ([\d.]+)/) || [])[1] ? ' ' + ua.match(/Android ([\d.]+)/)[1] : ''}` : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : '—';
  const br = /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox/.test(ua) ? 'Firefox' : /EdgA?\//.test(ua) ? 'Edge' : /CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'браузер?';
  const model = (ua.match(/Android [\d.]+; ([^;)]+)/) || [])[1];
  return `${os} · ${br}${model && model !== 'K' ? ` · ${model}` : ''}`;
}

// ---------- Сторінка ----------
function render(warning = '') {
  const s = stats;
  const a = s.active, sub = s.subscribers;
  const plat = Object.entries(s.platforms30).sort((x, y) => y[1] - x[1]);
  const platNames = { ios: 'iPhone / iPad', android: 'Android', desktop: "Комп'ютер", other: 'Інше' };
  const subPlat = Object.entries(sub.byPlatform).sort((x, y) => y[1] - x[1]);
  const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '—');
  const sched = s.schedule;
  const fresh = sched ? Math.round((s.generatedAt - sched.fetchedAt) / 60000) : null;

  root.innerHTML = `
    <div class="updated" style="margin-top:28px"><h1 class="large-title" style="margin:8px 4px 4px">Статистика<small>Оновлено о ${fmtTime(s.generatedAt)}</small></h1>
      <div class="toolbar"><button class="icon-btn" id="refresh" aria-label="Оновити"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg></button></div></div>
    ${warning ? `<div class="banner warn"><div class="b-icon">⚠️</div><div class="b-text">${esc(warning)}</div></div>` : ''}

    <div class="section-title">Користувачі (унікальні пристрої)</div>
    <div class="tiles">
      ${tile('Сьогодні', num(a.today))}
      ${tile('За 7 днів', num(a.week))}
      ${tile('За 30 днів', num(a.month))}
      ${tile('Встановили', num(a.installed30), `${pct(a.installed30, a.month)} від 30 днів`)}
    </div>
    <div style="margin-top:10px">${vbars('c-dev', 'Пристроїв за день', s.series, 'devices')}</div>
    ${plat.length ? `<div class="section-title">Платформи (30 днів)</div>${rows(plat.map(([k, v]) => [platNames[k] || k, num(v), pct(v, a.month)]))}` : ''}

    <div class="section-title">Сповіщення</div>
    <div class="tiles">
      ${tile('Підписані', num(sub.total))}
      ${tile('Адрес у підписках', num(sub.places), `${pct(sub.withAddress, sub.places)} з адресою`)}
      ${tile('Надіслано (30 дн)', num(s.totals30.pushSent), s.totals30.pushFailed ? `помилок: ${num(s.totals30.pushFailed)}` : 'без помилок')}
      ${tile('Відписались (30 дн)', num(s.totals30.unsubscribe + s.totals30.expired), s.totals30.expired ? `з них неактивні: ${num(s.totals30.expired)}` : '')}
    </div>
    <div style="margin-top:10px">${vbars('c-push', 'Надіслано сповіщень за день', s.series, 'pushSent', { extra: (d) => (d.pushFailed ? ` · помилок ${d.pushFailed}` : '') })}</div>
    <div style="margin-top:10px">${vbars('c-subs', 'Нових підписок за день', s.series, 'newSubs')}</div>
    ${subPlat.length ? `<div class="section-title">Підписки за платформою</div>${rows(subPlat.map(([k, v]) => [esc(k), num(v), pct(v, sub.total)]))}` : ''}

    <div class="section-title">Черги в підписках</div>
    <div class="chart-card">${hbars(QUEUES.map((q) => [q, sub.byQueue[q] || 0]))}</div>

    <div class="section-title">Які нагадування увімкнені</div>
    ${rows([
      ['Перед відключенням', num(sub.usage.beforeOff), pct(sub.usage.beforeOff, sub.total)],
      ['Перед увімкненням', num(sub.usage.beforeOn), pct(sub.usage.beforeOn, sub.total)],
      ['Аварійні відключення', num(sub.usage.emergency || 0), pct(sub.usage.emergency || 0, sub.total)],
      ['Зміни графіка', num(sub.usage.onChange), pct(sub.usage.onChange, sub.total)],
      ['Ранкове зведення', num(sub.usage.digest), pct(sub.usage.digest, sub.total)],
      ['Тихі години', num(sub.usage.quiet), pct(sub.usage.quiet, sub.total)],
    ])}

    <div class="section-title">Сервер</div>
    ${rows([
      ['Останнє оновлення графіка', sched ? `${fmtTime(sched.fetchedAt)} (${fresh} хв тому)` : '—', fresh != null && fresh > 15 ? '⚠️ давно не оновлювався' : ''],
      ['Дні в графіку', sched ? sched.days.map(fmtDateHuman).join(', ') || '—' : '—'],
      ['Планових відключень у місті', sched ? num(sched.planned) : '—'],
      ['Аварійних зараз у місті', sched ? num(sched.emergency || 0) : '—'],
      ['Помилки збору', sched?.errors?.length ? `⚠️ ${sched.errors.length}` : 'немає', sched?.errors?.map(esc).join('; ')],
    ])}

    <div class="section-title">Помилки з телефонів</div>
    ${s.clientLog.length ? `<div class="group">${s.clientLog.map((e) => `<div class="row log-row"><div class="grow">
      <div class="title">${esc(e.msg)}</div><div class="subtitle" style="white-space:normal">${fmtDateHuman(kyivParts(e.at).date)}, ${fmtTime(e.at)} · ${esc(uaShort(e.ua))}${e.standalone ? ' · встановлено' : ''} · дозвіл: ${esc(e.perm || '—')}</div></div></div>`).join('')}</div>`
      : '<div class="group"><div class="row"><div class="grow subtitle">Помилок немає 🎉</div></div></div>'}

    <div class="footnote">Пристрій рахується за випадковим анонімним ідентифікатором, без імен, адрес чи IP. Адреси з підписок тут не показуються.</div>
    <div class="group" style="margin-top:22px"><button class="row danger" id="logout"><div class="grow"><div class="title">Вийти</div></div></button></div>`;

  document.getElementById('refresh').onclick = load;
  document.getElementById('logout').onclick = () => { localStorage.removeItem(KEY); stats = null; renderLogin(); };
}

// ---------- Підказки при наведенні / дотику ----------
function showTip(el, x, y) {
  tip.textContent = el.dataset.tip;
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = `${Math.min(Math.max(8, x - w / 2), innerWidth - w - 8)}px`;
  tip.style.top = `${Math.max(8, y - h - 14)}px`;
  document.querySelectorAll('.col.active').forEach((c) => c.classList.remove('active'));
  el.classList.add('active');
}
function hideTip() {
  tip.hidden = true;
  document.querySelectorAll('.col.active').forEach((c) => c.classList.remove('active'));
}
document.addEventListener('pointermove', (e) => {
  const el = e.target.closest?.('[data-tip]');
  if (el) showTip(el, e.clientX, el.getBoundingClientRect().top); else if (e.pointerType === 'mouse') hideTip();
});
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest?.('[data-tip]');
  if (el) showTip(el, e.clientX, el.getBoundingClientRect().top); else hideTip();
});
window.addEventListener('scroll', hideTip, { passive: true });

load();
