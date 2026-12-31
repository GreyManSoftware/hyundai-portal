// Dashboard-style cards, reused by several pages.
import { fmtReportTime, fmtDistance, fmtSpeed, fmtEfficiency, convDistance, distLabel, fmtTemp } from './units.js';
import { h, icon, clear, num, withUnit, fmtTime, fmtDay, DASH, aliveFn, currentMonth } from './util.js';
import { api } from './api.js';
import { vehiclePicture } from './appearance.js';
import { profileButtons } from './profiles.js';
import { onStatus } from './store.js';
import { cost, rateLink } from './electricity.js';
import { pluggedIdle, card, cmdButton, holdButton, batteryRing, chargeLimits, acChargeSpeed, carMap, themedChart } from './widgets.js';

export const CLIMATE_DEFAULTS = { tempC: 21, durationMin: 10, defrost: false, steeringHeat: false, rearHeat: false, seats: { driver: 0, passenger: 0, rearLeft: 0, rearRight: 0 } };

export const lockPill = (s) => {
  const l = s && s.security ? s.security.locked : null;
  return h('span', { class: `pill ${l === true ? 'ok' : l === false ? 'warn' : ''}` }, icon(l === false ? 'unlock' : 'lock'), l === true ? 'Locked' : l === false ? 'Unlocked' : 'Lock unknown');
};

// Resolvers shared by hero, controls and charging pages.
export const R = {
  lock: () => ({ action: 'lock', label: 'Lock', icon: 'lock' }),
  portToggle: (s) => (s && s.charging && s.charging.portOpen ? { action: 'port_close', label: 'Close charge port', icon: 'plug' } : { action: 'port_open', label: 'Open charge port', icon: 'plug' }),
  chargeToggle: (s) => (s && s.charging && s.charging.charging ? { action: 'charge_stop', label: 'Stop charging', icon: 'bolt' } : { action: 'charge_start', label: 'Start charging', icon: 'bolt' }),
  climateToggle: (s) => (s && s.climate && s.climate.on ? { action: 'climate_stop', label: 'Stop climate', icon: 'climate' } : { action: 'climate_start', label: 'Start climate', icon: 'climate', params: CLIMATE_DEFAULTS }),
};

function conditioningAction(active) {
  return active
    ? { action: 'battery_conditioning_stop', label: 'Stop conditioning', icon: 'climate' }
    : { action: 'battery_conditioning_start', label: 'Start conditioning', icon: 'climate' };
}

function conditioningTile() {
  const command = cmdButton({ resolve: (s) => {
    const active = s?.charging?.batteryConditioningActive;
    return typeof active === 'boolean' ? conditioningAction(active) : null;
  } });
  const controlsLink = h('div', { class: 'cmd' },
    h('a', { class: 'btn', href: '#/charging', title: 'Conditioning status unavailable. Open Charging controls.' },
      h('span', { class: 'btn-ico' }, icon('climate')),
      h('span', { class: 'btn-label' }, 'Battery conditioning')));
  onStatus((s) => {
    controlsLink.hidden = typeof s?.charging?.batteryConditioningActive === 'boolean';
  });
  return [command.el, controlsLink];
}

function chargingBadge(ch, cls, showRemaining) {
  if (pluggedIdle(ch)) {
    return h('span', { class: cls + ' plugged-idle' }, icon('plug'), 'Plugged in · Not charging');
  }
  return h('span', { class: cls + (ch.charging ? ' accent' : '') }, icon('bolt'), chargingLabel(ch, showRemaining));
}

function chargingLabel(ch, showRemaining) {
  if (ch.charging == null) return 'Charging unknown';
  if (!ch.charging) return 'Not charging';
  const power = ch.powerKw == null ? 'Charging' : `Charging · ${num(ch.powerKw, 1)} kW`;
  const minutes = ch.remainingMinutes;
  if (!showRemaining || !Number.isInteger(minutes) || minutes <= 0) return power;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const duration = [hours && `${hours} h`, mins && `${mins} min`].filter(Boolean).join(' ');
  return `${power} · ~${duration} left`;
}

// ---------- hero ----------
export function heroCard() {
  const c = card(null, { cls: 'hero' });
  const ring = batteryRing();
  const picture = vehiclePicture();
  const name = h('h2', { class: 'hero-name' }, '–');
  let pillHost = h('span');
  const range = h('div', { class: 'hero-range' }, '–');
  const chips = h('div', { class: 'chips' });
  const report = h('span', { title: 'Time of the latest report from the car' });
  const checked = h('span', { title: 'When the portal last retrieved data from Hyundai' });
  const actions = h('div', { class: 'quick tiles' },
    cmdButton({ variant: 'primary', resolve: R.lock }).el,
    holdButton({}).el,
    cmdButton({ resolve: R.portToggle }).el,
    cmdButton({ resolve: R.chargeToggle }).el,
    cmdButton({ resolve: R.climateToggle }).el,
    conditioningTile());
  c.body.append(h('div', { class: 'hero-grid' },
    ring.el,
    h('div', { class: 'hero-info' },
      h('div', { class: 'hero-top' }, icon('car'), name, pillHost),
      range, chips,
      h('div', { class: 'hero-report muted' }, report, checked),
      profileButtons()),
    picture.el,
    actions));
  onStatus((s) => {
    if (!s) { c.ready(); return; }
    picture.update(s.vehicle || {});
    name.textContent = s.vehicle?.name || s.vehicle?.model || 'My car';
    pillHost.replaceWith(pillHost = lockPill(s));
    const b = s.battery || {};
    range.replaceChildren(h('span', { class: 'big' }, b.rangeValue == null ? DASH : num(convDistance(b.rangeValue, b.rangeUnit))), h('span', { class: 'muted' }, ` ${distLabel()} range`));
    const ch = s.charging || {};
    clear(chips).append(...[
      chargingBadge(ch, 'chip', true),
      h('span', { class: 'chip' }, icon('plug'), ch.portOpen === null ? `Port ${DASH}` : ch.portOpen ? 'Port open' : 'Port closed'),
      climateChip(s.climate),
      aux12Chip(s.battery && s.battery.aux12v)].filter(Boolean));
    ring.update(s.battery && s.battery.soc, ch.charging);
    report.textContent = 'Car report ' + fmtReportTime(s.carUpdatedAt);
    checked.textContent = 'Portal checked ' + fmtReportTime(s.fetchedAt);
    c.ready();
  });
  return c.el;
}

// ---------- map ----------
export function mapCard() {
  const c = card('Location', { cls: 'map-card', actions: h('a', { class: 'link', href: '#/location' }, 'Open map') });
  const map = carMap();
  const meta = h('div', { class: 'map-meta muted' }, 'Location –');
  c.body.append(map.el, meta);
  onStatus((s) => {
    map.update(s?.location);
    if (s?.location?.lat != null && s.location.lon != null) {
      meta.replaceChildren(icon('location'), `Location updated ${fmtTime(s.location.updatedAt)}`, h('span', { class: 'coords' }, ` · ${num(s.location.lat, 4)}, ${num(s.location.lon, 4)}`));
    } else meta.textContent = 'The car has not reported a location.';
    c.ready();
  });
  return c.el;
}

// ---------- charging ----------
export function chargingCard({ controls = false } = {}) {
  const c = card('Charging', { cls: 'charging-card' });
  const state = h('div', { class: 'charge-state' });
  const lim = chargeLimits({ compact: !controls });
  c.body.append(state, h('div', { class: 'price-heading' }, h('h3', { class: 'sub' }, 'Charge limits & cost'), rateLink()), lim.el);
  if (controls) {
    c.body.append(
      h('div', { class: 'row-actions' },
        cmdButton({ resolve: R.portToggle }).el, cmdButton({ variant: 'primary', resolve: R.chargeToggle }).el),
      h('h3', { class: 'sub' }, 'AC charging speed'), acChargeSpeed(),
      h('h3', { class: 'sub' }, 'Battery conditioning'),
      h('div', { class: 'row-actions' },
        cmdButton({ resolve: () => conditioningAction(false) }).el,
        cmdButton({ resolve: () => conditioningAction(true) }).el));
  }
  onStatus((s) => {
    if (!s) { c.ready(); return; }
    const ch = s.charging || {};
    clear(state).append(
      chargingBadge(ch, 'pill', controls),
      h('span', { class: 'pill' }, icon('plug'), ch.portOpen ? 'Port open' : ch.portOpen === false ? 'Port closed' : `Port ${DASH}`));
    if (!pluggedIdle(ch)) {
      state.append(h('span', { class: 'pill' }, 'Plugged in: ', ch.pluggedIn == null ? DASH : ch.pluggedIn ? 'yes' : 'no'));
    }
    c.ready();
  });
  return c.el;
}

// ---------- energy mini chart ----------
export function energyMiniCard() {
  const c = card('Energy, last 14 days', { actions: h('a', { class: 'link', href: '#/energy' }, 'Details'), sub: 'Estimated' });
  const canvas = h('canvas', { 'aria-label': 'Estimated energy used per day', role: 'img' });
  const note = h('p', { class: 'muted small' }, 'Estimated from battery %.');
  c.body.append(h('div', { class: 'chart-box short' }, canvas), note);
  const alive = aliveFn();
  api('/energy?days=14').then((d) => {
    if (!alive()) return;
    const days = d.days;
    const total = days.reduce((a, x) => a + (x.usedKwh || 0), 0);
    note.textContent = days.length ? `Estimated usage · ${num(total, 1)} kWh · ${cost(total)}` : 'Waiting for battery readings.';
    themedChart(canvas, (col) => energyConfig(days, col, true));
    c.ready();
  }).catch((e) => { if (alive()) { c.body.replaceChildren(h('p', { class: 'muted' }, `Energy data unavailable: ${e.message}`)); c.ready(); } });
  return c.el;
}

export function energyConfig(days, col, mini = false) {
  return {
    type: 'bar',
    data: {
      labels: days.map((d) => d.date.slice(5).split('-').reverse().join('/')),
      datasets: [{ label: 'Used (kWh)', data: days.map((d) => d.usedKwh), backgroundColor: col.accent, borderRadius: 4, maxBarThickness: 28 }],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => ` ${num(ctx.parsed.y, 1)} kWh used`,
            afterLabel: (ctx) => { const d = days[ctx.dataIndex]; return [d.efficiency == null ? 'Efficiency –' : `Efficiency ${fmtEfficiency(d.efficiency, d.unit)}`, `Distance ${fmtDistance(d.distance, d.unit, 1)}`]; },
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: mini ? 7 : 15 } },
        y: { beginAtZero: true, grid: { color: col.grid }, ticks: { maxTicksLimit: 5 }, title: { display: !mini, text: 'kWh used (estimated)' } },
      },
    },
  };
}

// ---------- trips ----------
const beh = (label, v) => h('span', { class: `beh ${v > 0 ? 'on' : ''}`, title: `${label} (lower is better)` }, label, ' ', h('b', null, v === null || v === undefined ? DASH : num(v, 1)));

export function tripRow(t, unit, compact = false) {
  const source = { battery: 'Est.', shared: 'Est. by distance', average: 'Est. from average' }[t.energySource];
  return h('li', { class: 'trip' },
    h('div', { class: 'trip-main' },
      h('div', { class: 'trip-time' }, `${fmtTime(t.start)}–${fmtTime(t.end)}`),
      h('div', { class: 'trip-dist' }, fmtDistance(t.distance, unit, 1))),
    source ? h('div', { class: 'trip-energy' },
      h('span', { class: 'muted' }, source), h('span', null, fmtEfficiency(t.efficiency, unit)),
      h('span', null, num(t.usedKwh, t.usedKwh < 0.1 ? 2 : 1) + ' kWh'), h('strong', null, cost(t.usedKwh)))
      : h('div', { class: 'muted small' }, t.distance ? 'Insufficient battery data' : 'No recorded distance'),
    h('div', { class: 'trip-stats muted' },
      h('span', null, `Drive ${num(t.driveMin)} min`),
      h('span', null, `Idle ${num(t.idleMin)} min`),
      h('span', null, `Avg ${fmtSpeed(t.avgSpeed, unit)}`),
      h('span', null, `Max ${fmtSpeed(t.maxSpeed, unit)}`)),
    compact ? null : h('div', { class: 'trip-beh' }, beh('Hard braking', t.hardBraking), beh('Rapid accel.', t.rapidAccel), beh('Speeding', t.speeding)));
}

export function recentTripsCard() {
  const c = card('Recent trips', { actions: h('a', { class: 'link', href: '#/trips' }, 'All trips') });
  const list = h('ul', { class: 'trips' });
  const head = h('div', { class: 'muted small' });
  c.body.append(head, list);
  const alive = aliveFn();
  (async () => {
    try {
      let m = currentMonth();
      let month = await api('/trips?month=' + m);
      if (!month.days.length) {
        const y = +m.slice(0, 4), mo = +m.slice(4);
        m = mo === 1 ? `${y - 1}12` : `${y}${String(mo - 1).padStart(2, '0')}`;
        month = await api('/trips?month=' + m);
      }
      if (!alive()) return;
      if (!month.days.length) { head.textContent = 'No trips recorded yet.'; c.ready(); return; }
      const day = await api('/trips/day?date=' + month.days[0].date);
      if (!alive()) return;
      head.textContent = `${fmtDay(day.date)} · ${day.summary.trips} trip${day.summary.trips === 1 ? '' : 's'} · ${fmtDistance(day.summary.distance, day.unit, 1)}`;
      day.trips.slice().reverse().forEach((t) => list.append(tripRow(t, day.unit, true)));
      c.ready();
    } catch (e) { if (alive()) { head.textContent = `Trips unavailable: ${e.message}`; c.ready(); } }
  })();
  return c.el;
}

// ---------- health ----------
const yn = (v, yes, no) => (v === null || v === undefined ? { v: DASH } : v ? { v: yes, tone: 'warn' } : { v: no, tone: 'ok' });

export function healthRows(s) {
  const sec = (s && s.security) || {}, hl = (s && s.health) || {}, b = (s && s.battery) || {};
  const w = sec.windowsOpen;
  let win = { v: DASH };
  if (w) {
    const open = Object.entries(w).filter(([, v]) => v === true).map(([k]) => k.replace(/([A-Z])/g, ' $1').toLowerCase());
    const unknown = Object.values(w).some((v) => v === null || v === undefined);
    win = open.length ? { v: `Open: ${open.join(', ')}`, tone: 'warn' } : unknown ? { v: DASH } : { v: 'All closed', tone: 'ok' };
  }
  const warnings = hl.warnings;
  return [
    ['Doors', sec.locked === null || sec.locked === undefined ? { v: DASH } : sec.locked ? { v: 'Locked', tone: 'ok' } : { v: 'Unlocked', tone: 'warn' }],
    ['Bonnet', yn(sec.hoodOpen, 'Open', 'Closed')],
    ['Boot', yn(sec.trunkOpen, 'Open', 'Closed')],
    ['Windows', win],
    ['Tyre warning', yn(hl.tyreWarning, 'Warning', 'None')],
    ['12 V battery', b.aux12v == null ? { v: DASH } : {
      v: `${num(b.aux12v)}%`, tone: b.aux12v < AUX12_WARN ? 'warn' : undefined,
    }],
    ['Odometer', { v: fmtDistance(hl.odometerValue, hl.odometerUnit, 0) }],
    ['Warnings', !warnings ? { v: DASH } : warnings.length ? { v: warnings.join(', '), tone: 'warn' } : { v: 'None', tone: 'ok' }],
    ['Software update', hl.otaAvailable === null || hl.otaAvailable === undefined ? { v: DASH } : hl.otaAvailable ? { v: 'Available', tone: 'accent' } : { v: 'Up to date', tone: 'ok' }],
  ];
}

export function healthList(rows) {
  return h('dl', { class: 'rows' }, rows.map(([k, r]) => h('div', { class: 'row' }, h('dt', null, k), h('dd', { class: r.tone || '' }, r.tone === 'ok' ? icon('check') : r.tone === 'warn' ? icon('alert') : null, r.v))));
}

export function healthCard({ summary = false } = {}) {
  const c = card('Vehicle health', summary ? { actions: h('a', { class: 'link', href: '#/health' }, 'Details') } : {});
  onStatus((s) => {
    if (!s) { c.ready(); return; }
    let rows = healthRows(s);
    if (summary) rows = rows.filter(([k]) => ['Doors', 'Tyre warning', '12 V battery', 'Odometer', 'Warnings'].includes(k));
    c.body.replaceChildren(healthList(rows));
    c.ready();
  });
  return c.el;
}

/** 12 V chip; amber with a warning below 70%. */
export const AUX12_WARN = 70;
function aux12Chip(v) {
  const low = typeof v === 'number' && v < AUX12_WARN;
  return h('span', { class: `chip ${low ? 'warn' : ''}`, title: low ? `12 V battery below ${AUX12_WARN}%: avoid waking the car repeatedly` : '12 V battery' },
    low ? icon('alert') : null, low ? `12 V low ${num(v)}%` : `12 V ${v == null ? DASH : num(v) + '%'}`);
}

/** Shown only while the car reports climate running. */
function climateChip(cl) {
  if (!cl || cl.on !== true) return null;
  const t = typeof cl.setTempC === 'number' ? ` · ${fmtTemp(cl.setTempC)}` : '';
  return h('span', { class: 'chip accent climate-on', title: 'Climate is running' }, icon('climate'), `Climate on${t}`);
}
