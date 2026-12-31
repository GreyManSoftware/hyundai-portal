// Page mount functions. Each takes the #view element and builds its DOM.
import { h, icon, toast, confirmDialog, num, withUnit, fmtDateTime, fmtDay, fmtShortDay, fmtMonth, currentMonth, DASH, aliveFn } from './util.js';
import { api } from './api.js';
import { chargeCalculator, cost, rateLink } from './electricity.js';
import { runCommand } from './commands.js';
import { fmtDistance, fmtSpeed, fmtTemp, fmtEfficiency, effNumber, effLabel, fmtClockStr, units, tempLabel, cToF, fToC } from './units.js';
import { settingsPage } from './settings.js';
import { manualsPage } from './manuals.js';
import { batteryHistoryLink, batteryHistoryPage } from './battery-history.js';
import { locationPage } from './location.js';
import { autoLockCard } from './auto-lock.js';
import { surroundViewPage } from './surround-view.js';
import { onProfiles, saveProfile, deleteProfile, describe } from './profiles.js';
import { onStatus } from './store.js';
import { onCommands, STATUS_LABEL, ACTION_LABEL } from './commands.js';
import { card, cmdButton, holdButton, themedChart } from './widgets.js';
import {
  heroCard, mapCard, chargingCard, energyMiniCard, recentTripsCard, healthCard, tripRow, R, CLIMATE_DEFAULTS,
  energyConfig, healthRows, healthList,
} from './cards.js';

const grid = (...kids) => h('div', { class: 'grid' }, kids);
const span = (n, el) => { el.classList.add('span-' + n); return el; };

export const NAV = [
  ['dashboard', 'Dashboard', dashboard], ['controls', 'Controls', controls], ['charging', 'Charging', charging],
  ['climate', 'Climate', climate], ['schedules', 'Schedules', schedules], ['trips', 'Trips', trips],
  ['energy', 'Energy', energy], ['battery-history', 'Battery history', batteryHistoryPage],
  ['location', 'Location', locationPage], ['surround-view', 'Surround View', surroundViewPage], ['health', 'Health', health],
  ['manuals', 'Manuals', manualsPage], ['settings', 'Settings', settingsPage], ['log', 'Log', log],
];

// ---------- dashboard ----------
function dashboard(root) {
  root.append(grid(
    span(12, heroCard()),
    span(7, mapCard()),
    span(5, chargingCard()),
    span(7, energyMiniCard()),
    span(5, healthCard({ summary: true })),
    span(12, recentTripsCard()),
  ));
}

// ---------- controls ----------
function controlRow(title, desc, ...controls) {
  return h('div', { class: 'ctl-row' }, h('div', { class: 'ctl-text' }, h('h3', null, title), h('p', { class: 'muted small' }, desc)), h('div', { class: 'cmd-grid' }, controls));
}
function controls(root) {
  const doors = card('Doors', { actions: h('a', { class: 'link', href: '#/schedules' }, 'Auto-lock schedules') });
  doors.body.append(
    controlRow('Lock', 'Confirmed when the car reports locked.', cmdButton({ variant: 'primary', resolve: R.lock }).el),
    controlRow('Unlock', 'Press and hold for 1.5 s. Confirmed when the car reports unlocked.', holdButton({}).el));
  const ch = card('Charging');
  ch.body.append(
    controlRow('Charge port', 'Open or close the charge port flap.',
      cmdButton({ resolve: () => ({ action: 'port_open', label: 'Open port', icon: 'plug' }) }).el,
      cmdButton({ resolve: () => ({ action: 'port_close', label: 'Close port', icon: 'plug' }) }).el),
    controlRow('Charging', 'Start or stop charging. Confirmed when the car reports the change.',
      cmdButton({ variant: 'primary', resolve: () => ({ action: 'charge_start', label: 'Start charging', icon: 'bolt' }) }).el,
      cmdButton({ resolve: () => ({ action: 'charge_stop', label: 'Stop charging', icon: 'bolt' }) }).el));
  const lim = chargingCard();
  const cl = card('Climate');
  cl.body.append(
    controlRow('Climate', `Quick start uses ${fmtTemp(21, 0)} for 10 min. Use the Climate page for more options.`,
      cmdButton({ variant: 'primary', resolve: () => ({ action: 'climate_start', label: 'Start climate', icon: 'climate', params: CLIMATE_DEFAULTS }) }).el,
      cmdButton({ resolve: () => ({ action: 'climate_stop', label: 'Stop climate', icon: 'climate' }) }).el));
  const hz = card('Signals', { cls: 'ctl-cols' });
  hz.body.append(
    controlRow('Hazard lights', 'Flash the hazards. Hyundai accepting it is all we can check.', cmdButton({ resolve: () => ({ action: 'hazard', label: 'Flash hazards', icon: 'hazard' }) }).el),
    controlRow('Hazards and horn', 'Flash the hazards and sound the horn.', cmdButton({ resolve: () => ({ action: 'hazard_horn', label: 'Hazards + horn', icon: 'horn' }) }).el),
    controlRow('Refresh from car', 'Wakes the car for a fresh report. Limited to once every 10 minutes.', cmdButton({ noStatus: true, resolve: () => ({ action: 'refresh', label: 'Refresh now', icon: 'refresh' }) }).el));
  [doors, ch, cl, hz].forEach((c) => c.ready());
  root.append(grid(span(6, doors.el), span(6, ch.el), span(6, lim), span(6, cl.el), span(12, hz.el)));
}

// ---------- charging ----------
function charging(root) {
  const info = card('Battery', { actions: batteryHistoryLink() });
  const rows = h('div');
  const calculator = chargeCalculator();
  info.body.append(rows, calculator.el);
  onStatus((s) => {
    if (!s) { info.ready(); return; }
    const b = s.battery || {}, c = s.charging || {};
    calculator.update(b.soc);
    rows.replaceChildren(healthListRaw([
      ['State of charge', b.soc == null ? DASH : `${num(b.soc)}%`],
      ['Range', fmtDistance(b.rangeValue, b.rangeUnit, 0)],
      ['Charging', c.charging == null ? DASH : c.charging ? `Yes, ${num(c.powerKw, 1)} kW` : 'No'],
      ['Plugged in', c.pluggedIn == null ? DASH : c.pluggedIn ? 'Yes' : 'No'],
      ['Charge port', c.portOpen == null ? DASH : c.portOpen ? 'Open' : 'Closed'],
      ['AC limit', c.limitAc == null ? DASH : `${c.limitAc}%`],
      ['DC limit', c.limitDc == null ? DASH : `${c.limitDc}%`],
      ['AC charging speed', c.acSpeedPercent == null ? DASH : `${c.acSpeedPercent}%`],
    ]));
    info.ready();
  });
  root.append(grid(span(7, chargingCard({ controls: true })), span(5, info.el)));
}
function healthListRaw(rows) { return healthList(rows.map(([k, v]) => [k, { v }])); }

// ---------- climate ----------
function climate(root) {
  const form = { ...CLIMATE_DEFAULTS, seats: { ...CLIMATE_DEFAULTS.seats } };
  try { const saved = JSON.parse(localStorage.getItem('climateForm') || 'null'); if (saved) Object.assign(form, saved, { seats: { ...form.seats, ...(saved.seats || {}) } }); } catch { /* ignore */ }
  const save = () => { try { localStorage.setItem('climateForm', JSON.stringify(form)); } catch { /* ignore */ } };

  const c = card('Start climate');
  let repaintForm = () => {};
  const temp = h('output', { class: 'temp-val', id: 'temp-out' });
  const isF = () => units.temperature === 'F';
  const sub = h('div', { class: 'muted small' });
  const setTemp = (v) => {
    form.tempC = Math.min(30, Math.max(16, Math.round(v * 2) / 2));
    if (isF()) { temp.textContent = `${Math.round(cToF(form.tempC))} °F`; sub.textContent = `Sent as ${form.tempC.toFixed(1)} °C`; }
    else { temp.textContent = `${form.tempC.toFixed(1)} °C`; sub.textContent = ''; }
    save();
  };
  const step = (dir) => {
    if (!isF()) return setTemp(form.tempC + dir * 0.5);
    const f = Math.min(86, Math.max(61, Math.round(cToF(form.tempC)) + dir));
    let c = Math.round(fToC(f) * 2) / 2;
    if (Math.round(cToF(c)) === Math.round(cToF(form.tempC))) c += dir * 0.5;  // always move at least one visible step
    setTemp(c);
  };
  const stepper = h('div', { class: 'stepper', role: 'group', 'aria-label': 'Target temperature' },
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Lower temperature', onclick: () => step(-1) }, icon('minus')),
    temp,
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Raise temperature', onclick: () => step(1) }, icon('plus')));
  setTemp(form.tempC);

  const dur = h('select', { id: 'dur', onchange: (e) => { form.durationMin = +e.target.value; save(); } },
    [5, 10, 15, 20, 30].map((m) => h('option', { value: m, selected: m === form.durationMin }, `${m} min`)));
  const toggle = (key, label) => {
    const input = h('input', { type: 'checkbox', checked: !!form[key], onchange: (e) => { form[key] = e.target.checked; save(); } });
    return h('label', { class: 'switch' }, input, h('span', { class: 'track' }), h('span', null, label));
  };
  const seat = (key, label) => {
    const wrap = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label });
    const paint = () => wrap.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(+b.dataset.v === form.seats[key])));
    [0, 1, 2, 3].forEach((n) => wrap.append(h('button', { type: 'button', role: 'radio', dataset: { v: n }, onclick: () => { form.seats[key] = n; save(); paint(); } }, n === 0 ? 'Off' : String(n))));
    paint();
    seatPainters.push(paint);
    return h('div', { class: 'field' }, h('span', { class: 'field-label' }, label), wrap);
  };
  const seatPainters = [];
  const start = cmdButton({ variant: 'primary', resolve: () => ({ action: 'climate_start', label: 'Start climate', icon: 'climate', params: () => ({ tempC: form.tempC, durationMin: form.durationMin, defrost: form.defrost, steeringHeat: form.steeringHeat, rearHeat: form.rearHeat, seats: { ...form.seats } }) }) });
  const stop = cmdButton({ resolve: () => ({ action: 'climate_stop', label: 'Stop climate', icon: 'climate' }) });
  const params = () => ({ tempC: form.tempC, durationMin: form.durationMin, defrost: form.defrost, steeringHeat: form.steeringHeat, rearHeat: form.rearHeat, seats: { ...form.seats } });
  const nameIn = h('input', { class: 'text-in', type: 'text', maxlength: 40, placeholder: 'Profile name, e.g. Morning', 'aria-label': 'Profile name' });
  const saveBtn = h('button', { type: 'button', class: 'btn', onclick: async () => {
    const name = nameIn.value.trim();
    if (!name) { nameIn.focus(); toast('Enter a profile name first', 'error', 2500); return; }
    try { await saveProfile(name, params()); nameIn.value = ''; } catch (e) { toast(e.message, 'error'); }
  } }, icon('plus'), h('span', { class: 'btn-label' }, 'Save as profile'));
  c.body.append(
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Temperature'), h('div', null, stepper, sub)),
    h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'dur' }, 'Duration'), dur),
    h('div', { class: 'toggles' }, toggle('defrost', 'Defrost'), toggle('steeringHeat', 'Heated steering wheel'), toggle('rearHeat', 'Rear window heat')),
    h('div', { class: 'seats' }, seat('driver', 'Driver seat'), seat('passenger', 'Passenger seat'), seat('rearLeft', 'Rear left seat'), seat('rearRight', 'Rear right seat')),
    h('div', { class: 'row-actions' }, start.el, stop.el),
    h('div', { class: 'save-profile' }, nameIn, saveBtn));
  c.ready();
  const dur0 = dur;
  repaintForm = () => {
    setTemp(form.tempC);
    dur0.value = String(form.durationMin);
    c.body.querySelectorAll('.switch input').forEach((inp, i) => { inp.checked = !!form[['defrost', 'steeringHeat', 'rearHeat'][i]]; });
    seatPainters.forEach((f) => f());
    save();
  };

  const prof = card('Climate profiles', { sub: 'One tap starts climate with saved settings.' });
  const list = h('ul', { class: 'profile-list' });
  prof.body.append(list);
  onProfiles((items) => {
    list.replaceChildren(...(items.length ? items.map((p) => h('li', null,
      h('div', { class: 'profile-info' }, h('b', null, p.name), h('span', { class: 'muted small' }, describe(p))),
      h('div', { class: 'profile-actions' },
        h('button', { type: 'button', class: 'btn primary', onclick: () => { runCommand('climate_start', p.params); toast(`Starting climate: ${p.name}`, 'info', 2500); } }, icon('climate'), h('span', { class: 'btn-label' }, 'Start')),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Load ${p.name} into the form to edit`, title: 'Load into the form to edit, then save with the same name',
          onclick: () => { Object.assign(form, p.params, { seats: { ...CLIMATE_DEFAULTS.seats, ...p.params.seats } }); nameIn.value = p.name; repaintForm(); toast(`Loaded "${p.name}"; change it and press Save as profile`, 'info', 3500); } }, icon('edit')),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Delete ${p.name}`, title: 'Delete',
          onclick: async () => { if (await confirmDialog({ title: `Delete "${p.name}"?`, body: 'This only removes the saved profile.', confirmLabel: 'Delete' })) { try { await deleteProfile(p); } catch (e) { toast(e.message, 'error'); } } } }, icon('trash')))))
      : [h('li', { class: 'muted' }, 'No profiles yet. Set up the form and press Save as profile.')]));
    prof.ready();
  });

  const cur = card('Current climate');
  onStatus((s) => {
    if (!s) { cur.ready(); return; }
    const cl = s.climate || {};
    cur.body.replaceChildren(healthListRaw([
      ['State', cl.on == null ? DASH : cl.on ? 'On' : 'Off'],
      ['Target', fmtTemp(cl.setTempC)],
      ['Inside', fmtTemp(cl.insideTempC)],
    ]));
    cur.ready();
  });
  root.append(grid(span(7, c.el), h('div', { class: 'span-5 stack' }, prof.el, cur.el)));
}

// ---------- schedules ----------
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function schedules(root) {
  const off = card('Off-peak charging window', { actions: h('span', { class: 'pill' }, 'Editing coming later') });
  const dep = card('Departure timers', { actions: h('span', { class: 'pill' }, 'Editing coming later') });
  onStatus((s) => {
    if (!s || !s.schedules) { off.ready(); dep.ready(); return; }
    const sc = s.schedules, op = sc.offPeak || {};
    off.body.replaceChildren(healthListRaw([
      ['Window', op.start && op.end ? `${op.start} – ${op.end}` : DASH],
      ['Charge only off-peak', op.chargeOnlyOffPeak == null ? DASH : op.chargeOnlyOffPeak ? 'Yes' : 'No'],
      ['Scheduled charging', sc.scheduledChargeEnabled == null ? DASH : sc.scheduledChargeEnabled ? 'Enabled' : 'Disabled'],
    ]));
    dep.body.replaceChildren(h('ul', { class: 'deps' }, (sc.departures || []).map((d) => h('li', { class: 'dep' },
      h('div', { class: 'dep-head' }, h('h3', null, `Departure ${d.slot}`), h('span', { class: `pill ${d.enabled ? 'ok' : ''}` }, d.enabled ? 'Enabled' : 'Off')),
      h('div', { class: 'days', 'aria-label': 'Days' }, DAYS.map((n, i) => h('span', { class: `day ${(d.days || []).includes(i) ? 'on' : ''}` }, n[0], h('span', { class: 'sr-only' }, n)))),
      h('div', { class: 'muted' }, `Time ${fmtClockStr(d.time)} · Climate ${d.climate ? 'on' : 'off'}${d.climate && d.tempC != null ? ` at ${fmtTemp(d.tempC)}` : ''}`)))));
    off.ready(); dep.ready();
  });
  root.append(grid(autoLockCard(), span(5, off.el), span(7, dep.el)));
}

// ---------- trips ----------
function shiftMonth(m, delta) {
  const t = +m.slice(0, 4) * 12 + (+m.slice(4) - 1) + delta;
  return `${Math.floor(t / 12)}${String((t % 12) + 1).padStart(2, '0')}`;
}
function trips(root) {
  const alive = aliveFn();
  const nowM = currentMonth();
  let month = nowM, selected = null;
  const title = h('div', { class: 'month-title' });
  const prev = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Previous month', onclick: () => go(shiftMonth(month, -1)) }, icon('chevL'));
  const next = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Next month', onclick: () => go(shiftMonth(month, 1)) }, icon('chevR'));
  const picker = h('input', { type: 'month', class: 'month-input', 'aria-label': 'Pick a month', max: `${nowM.slice(0, 4)}-${nowM.slice(4)}`, onchange: (e) => { if (e.target.value) go(e.target.value.replace('-', '')); } });
  const head = card(null, { cls: 'toolbar-card' });
  head.body.append(h('div', { class: 'month-bar' }, prev, title, next, picker));
  head.ready();
  const sum = card('Month summary', { actions: rateLink() }); const cal = card('Days with trips'); const dayCard = card('Trips');
  const monthly = h('div');
  function consumption(summary, unit) {
    if (summary.usedKwh == null) return h('span', { class: 'muted small' }, 'Insufficient data for a total');
    return h('div', { class: 'trip-energy summary-cost' },
      h('span', { class: 'muted' }, summary.usesAverage ? 'Est. incl. average' : 'Est.'),
      h('span', null, fmtEfficiency(summary.efficiency, unit)),
      h('span', null, num(summary.usedKwh, 1) + ' kWh'), h('strong', null, cost(summary.usedKwh)));
  }
  root.append(grid(span(12, head.el), span(12, sum.el), span(5, cal.el), span(7, dayCard.el)));

  async function go(m) {
    if (m > nowM) return;
    month = m; selected = null;
    title.textContent = fmtMonth(m);
    picker.value = `${m.slice(0, 4)}-${m.slice(4)}`;
    next.disabled = m >= nowM;
    sum.loading(); cal.loading(); dayCard.loading();
    try {
      const d = await api('/trips?month=' + m);
      if (!alive() || m !== month) return;
      const s = d.summary, u = d.unit;
      sum.body.replaceChildren(h('div', { class: 'stats' },
        stat('Trips', num(s.trips)), stat('Distance', fmtDistance(s.distance, u, 1)), stat('Driving time', `${num(Math.floor(s.driveMin / 60))} h ${num(s.driveMin % 60)} min`),
        stat('Idle time', `${num(s.idleMin)} min`), stat('Average speed', fmtSpeed(s.avgSpeed, u, 1)), stat('Top speed', fmtSpeed(s.maxSpeed, u, 1))));
      monthly.replaceChildren(consumption(s, u));
      sum.body.append(monthly);
      sum.ready();
      renderCal(d);
      if (d.days.length) pick(d.days[0].date); else { dayCard.body.replaceChildren(h('p', { class: 'muted' }, 'No trips this month.')); dayCard.ready(); }
    } catch (e) {
      if (!alive()) return;
      [sum, cal, dayCard].forEach((c) => { c.body.replaceChildren(h('p', { class: 'muted' }, `Unavailable: ${e.message}`)); c.ready(); });
    }
  }
  function stat(k, v) { return h('div', { class: 'stat' }, h('div', { class: 'stat-v' }, v), h('div', { class: 'stat-k muted' }, k)); }

  function renderCal(d) {
    const counts = Object.fromEntries(d.days.map((x) => [x.date, x.trips]));
    const y = +month.slice(0, 4), mo = +month.slice(4);
    const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    const lead = (new Date(Date.UTC(y, mo - 1, 1)).getUTCDay() + 6) % 7; // Monday first
    const cells = [...['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((n) => h('div', { class: 'cal-h' }, n)), ...Array.from({ length: lead }, () => h('div'))];
    for (let i = 1; i <= dim; i++) {
      const ds = `${month.slice(0, 4)}-${month.slice(4)}-${String(i).padStart(2, '0')}`;
      const n = counts[ds] || 0;
      const b = h('button', { type: 'button', class: `cal-d lvl-${Math.min(n, 3)}`, dataset: { date: ds }, disabled: !n, 'aria-label': `${fmtDay(ds)}: ${n} trip${n === 1 ? '' : 's'}`, onclick: () => pick(ds) }, String(i));
      cells.push(b);
    }
    cal.body.replaceChildren(h('div', { class: 'cal' }, cells), h('div', { class: 'legend muted small' }, 'Fewer ', h('i', { class: 'lvl-1' }), h('i', { class: 'lvl-2' }), h('i', { class: 'lvl-3' }), ' more trips'));
    cal.ready();
  }

  async function pick(date) {
    selected = date;
    cal.body.querySelectorAll('.cal-d').forEach((b) => b.classList.toggle('sel', b.dataset.date === date));
    dayCard.loading();
    try {
      const d = await api('/trips/day?date=' + date);
      if (!alive() || selected !== date) return;
      const s = d.summary;
      if (d.monthEnergy) monthly.replaceChildren(consumption(d.monthEnergy, d.unit));
      dayCard.body.replaceChildren(
        h('h3', { class: 'sub' }, fmtDay(date), h('span', { class: 'muted' }, ` · ${s.trips} trip${s.trips === 1 ? '' : 's'} · ${fmtDistance(s.distance, d.unit, 1)}`)),
        consumption(s, d.unit),
        h('ul', { class: 'trips' }, d.trips.map((t) => tripRow(t, d.unit))),
        h('p', { class: 'muted small trip-help' }, 'Battery readings estimate energy use. Trips between the same checks share it by distance. Missing readings use recent driving efficiency when available.'),
        h('p', { class: 'muted small' }, 'Hard braking, rapid acceleration and speeding are Hyundai’s driving-behaviour figures. Their scale is unknown: lower is better.'));
      dayCard.ready();
    } catch (e) { if (alive()) { dayCard.body.replaceChildren(h('p', { class: 'muted' }, `Unavailable: ${e.message}`)); dayCard.ready(); } }
  }
  go(month);
}

// ---------- energy ----------
function energy(root) {
  const alive = aliveFn();
  let n = 30;
  const note = h('div', { class: 'note' }, icon('bolt'), h('div', null, h('b', null, 'Battery estimates. '), 'Usage includes parked consumption. Charging counts gains during observed charges and excludes charger losses. These costs overlap, so don’t add them together.'));
  const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Days to show' });
  const c = card('Energy used per day', { actions: rateLink() }); const t = card('Daily figures');
  const canvas = h('canvas', { role: 'img', 'aria-label': 'Bar chart of estimated kWh used per day' });
  const stats = h('div', { class: 'stats' });
  c.body.append(stats, h('div', { class: 'chart-box' }, canvas));
  let chart = null;
  const setSeg = () => { seg.replaceChildren(...[7, 14, 30].map((d) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(d === n), onclick: () => { n = d; load(); } }, `${d} days`))); };
  setSeg();
  root.append(grid(span(12, note), span(12, h('div', { class: 'toolbar' }, seg)), span(12, c.el), span(12, t.el)));
  async function load() {
    setSeg(); c.loading(); t.loading();
    try {
      const range = n;
      const d = await api('/energy?days=' + range);
      if (!alive() || range !== n) return;
      const days = d.days;
      const used = days.reduce((a, x) => a + (x.usedKwh || 0), 0);
      const u = (days.find((x) => x.unit) || {}).unit || 'km';
      const dist = days.reduce((a, x) => a + (x.distance || 0), 0);
      const matched = days.filter(x => x.distance > 0 && x.usedKwh > 0);
      const matchedKwh = matched.reduce((a, x) => a + x.usedKwh, 0);
      const matchedDist = matched.reduce((a, x) => a + x.distance, 0);
      const charged = days.reduce((a, x) => a + (x.chargedKwh || 0), 0);
      stats.replaceChildren(
        stat2('Usage cost', days.length ? cost(used) : DASH), stat2('Charging cost', days.length ? cost(charged) : DASH),
        stat2('Used', days.length ? num(used, 1) + ' kWh' : DASH), stat2('Charged', days.length ? num(charged, 1) + ' kWh' : DASH),
        stat2('Distance', days.some(x => x.distance != null) ? fmtDistance(dist, u, 1) : DASH),
        stat2('Efficiency', matchedKwh ? fmtEfficiency(matchedDist / matchedKwh, u) : DASH));
      if (chart) chart.set((col) => energyConfig(days, col)); else chart = themedChart(canvas, (col) => energyConfig(days, col));
      c.ready();
      t.body.replaceChildren(h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Day', 'Used', 'Charged', 'Distance', 'Efficiency'].map((x) => h('th', { scope: 'col' }, x)))),
        h('tbody', null, days.slice().reverse().map((x) => h('tr', null,
          h('th', { scope: 'row' }, fmtShortDay(x.date)), energyCell(x.usedKwh), energyCell(x.chargedKwh),
          h('td', null, fmtDistance(x.distance, x.unit, 1)), h('td', null, fmtEfficiency(x.efficiency, x.unit))))))));
      t.ready();
    } catch (e) { if (alive()) { [c, t].forEach((k) => { k.body.replaceChildren(h('p', { class: 'muted' }, `Unavailable: ${e.message}`)); k.ready(); }); } }
  }
  function energyCell(kwh) {
    return h('td', { class: 'nowrap' }, kwh ? [h('strong', null, cost(kwh)), h('div', { class: 'muted small' }, num(kwh, 1) + ' kWh')] : DASH);
  }
  function stat2(k, v) { return h('div', { class: 'stat' }, h('div', { class: 'stat-v' }, v), h('div', { class: 'stat-k muted' }, k)); }
  load();
}

// ---------- health ----------
function health(root) {
  const c = card('Vehicle health', { actions: batteryHistoryLink() });
  onStatus((s) => {
    if (s) c.body.replaceChildren(healthList(healthRows(s)));
    c.ready();
  });
  root.append(grid(span(7, c.el)));
}

// ---------- log ----------
function log(root) {
  const c = card('Command history', { actions: h('button', { class: 'btn small', type: 'button', onclick: () => load() }, icon('refresh'), 'Reload') });
  const alive = aliveFn();
  root.append(grid(span(12, c.el)));
  async function load() {
    try {
      const { items } = await api('/commands?limit=50');
      if (!alive()) return;
      c.body.replaceChildren(items.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Time', 'Action', 'Status', 'Message'].map((x) => h('th', { scope: 'col' }, x)))),
        h('tbody', null, items.map((x) => h('tr', null,
          h('td', { class: 'nowrap' }, fmtDateTime(x.createdAt)),
          h('td', null, ACTION_LABEL[x.action] || x.action, x.action === 'set_charge_limits' && x.params ? h('div', { class: 'muted small' }, `AC ${x.params.ac}% · DC ${x.params.dc}%`) : null,
            x.action === 'set_ac_charge_speed' && x.params ? h('div', { class: 'muted small' }, `${x.params.percent}%`) : null),
          h('td', null, h('span', { class: `pill st-${x.status}` }, STATUS_LABEL[x.status] || x.status)),
          h('td', { class: 'muted' }, x.message || DASH)))))) : h('p', { class: 'muted' }, 'No commands yet.'));
    } catch (e) { if (alive()) c.body.replaceChildren(h('p', { class: 'muted' }, `Unavailable: ${e.message}`)); }
    c.ready();
  }
  onCommands(() => load());
  load();
}

// ---------- more (mobile) ----------
export function more(root) {
  const items = NAV.filter(([k]) => !['dashboard', 'controls', 'charging', 'trips', 'surround-view'].includes(k));
  root.append(h('ul', { class: 'more-list' }, items.map(([k, label]) => h('li', null, h('a', { href: `#/${k}` }, icon(k), h('span', null, label), icon('chevR'))))));
}
