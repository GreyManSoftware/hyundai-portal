// All unit and clock formatting. Pages never hardcode km, mi, °C or 24 h.
export const KM_PER_MI = 1.609344;
export const DASH = '–';
export const units = { distance: 'mi', temperature: 'C', efficiency: 'distPerKwh', clock: '24h' };
export const choices = { distance: ['mi', 'km'], temperature: ['C', 'F'], efficiency: ['distPerKwh', 'kwhPer100'], clock: ['24h', '12h'] };

export function setUnits(u) {
  if (u) Object.assign(units, u);
}
export function setChoices(c) { if (c) Object.assign(choices, c); }

const n = (v, d = 0) => Number(v).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
const bad = (v) => v === null || v === undefined || Number.isNaN(Number(v));
const unitOf = (u) => (String(u || 'km').toLowerCase().startsWith('mi') ? 'mi' : 'km');

/** Convert a distance from its own unit to the chosen one (number). */
export function convDistance(v, from) {
  const f = unitOf(from);
  if (f === units.distance) return Number(v);
  return f === 'km' ? Number(v) / KM_PER_MI : Number(v) * KM_PER_MI;
}
export const distLabel = () => units.distance;
export const speedLabel = () => (units.distance === 'mi' ? 'mph' : 'km/h');
export const tempLabel = () => (units.temperature === 'F' ? '°F' : '°C');
export const effLabel = () => (units.efficiency === 'kwhPer100' ? `kWh/100 ${units.distance}` : `${units.distance}/kWh`);

export function fmtDistance(v, from, d = 1) { return bad(v) ? DASH : `${n(convDistance(v, from), d)} ${units.distance}`; }
export function fmtSpeed(v, from, d = 0) { return bad(v) ? DASH : `${n(convDistance(v, from), d)} ${speedLabel()}`; }

export const cToF = (c) => (c * 9) / 5 + 32;
export const fToC = (f) => ((f - 32) * 5) / 9;
export function fmtTemp(c, d = 1) {
  if (bad(c)) return DASH;
  return units.temperature === 'F' ? `${n(Math.round(cToF(c)), 0)} °F` : `${n(c, d)} °C`;
}

/** value is distance-per-kWh in `fromUnit` (e.g. "km/kWh"). Returns formatted string in chosen efficiency/distance. */
export function fmtEfficiency(value, fromUnit) {
  if (bad(value) || Number(value) <= 0) return DASH;
  const perKwh = convDistance(value, fromUnit); // chosen distance per kWh
  return units.efficiency === 'kwhPer100' ? `${n(100 / perKwh, 1)} ${effLabel()}` : `${n(perKwh, 1)} ${effLabel()}`;
}
/** Numeric efficiency in chosen units, for charts. */
export function effNumber(value, fromUnit) {
  if (bad(value) || Number(value) <= 0) return null;
  const perKwh = convDistance(value, fromUnit);
  return units.efficiency === 'kwhPer100' ? 100 / perKwh : perKwh;
}

// ---- clock ----
const fmtCache = {};
function dtf(key, opts) {
  const k = key + units.clock;
  return (fmtCache[k] ||= new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour12: units.clock === '12h', ...opts }));
}
const valid = (iso) => iso && !Number.isNaN(new Date(iso).getTime());
const fix = (s) => s.replace(/\b(am|pm)\b/i, (m) => m.toLowerCase()).replace(/^0(\d:)/, '$1');
export function fmtTime(iso) {
  return valid(iso) ? fix(dtf('t', { hour: units.clock === '12h' ? 'numeric' : '2-digit', minute: '2-digit' }).format(new Date(iso))) : DASH;
}
// A clock time alone would make yesterday's report look current.
export function fmtReportTime(iso) {
  if (!valid(iso)) return DASH;
  const day = dtf('day', { year: 'numeric', month: 'numeric', day: 'numeric' });
  return day.format(new Date(iso)) === day.format(new Date()) ? fmtTime(iso) : fmtDateTime(iso);
}
export function fmtCaptureTime(iso, timeOnly = false) {
  if (!valid(iso)) return DASH;
  const time = fix(dtf('capture', { hour: units.clock === '12h' ? 'numeric' : '2-digit',
    minute: '2-digit', second: '2-digit' }).format(new Date(iso)));
  return timeOnly ? time : fmtCaptureDate(iso) + ', ' + time;
}
export function fmtCaptureDate(iso) {
  return valid(iso) ? dtf('captureDate', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso)) : DASH;
}
export function fmtDateTime(iso) {
  return valid(iso) ? fix(dtf('dt', { day: 'numeric', month: 'short', hour: units.clock === '12h' ? 'numeric' : '2-digit', minute: '2-digit' }).format(new Date(iso))) : DASH;
}
/** "HH:MM" wall-clock string (schedules) in the chosen clock. */
export function fmtClockStr(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  if (!m) return DASH;
  if (units.clock === '24h') return `${m[1].padStart(2, '0')}:${m[2]}`;
  const h = +m[1];
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? 'am' : 'pm'}`;
}
