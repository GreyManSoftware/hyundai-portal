// Climate profiles: named climate_start settings stored on the service.
import { h, icon, toast } from './util.js';
import { api } from './api.js';
import { runCommand } from './commands.js';
import { fmtTemp } from './units.js';

const subs = new Set();
let cache = null;

export async function loadProfiles(force = false) {
  if (cache && !force) return cache;
  try { cache = (await api('/climate/profiles')).items || []; } catch { cache = cache || []; }
  subs.forEach((f) => f(cache));
  return cache;
}
export function onProfiles(fn) { subs.add(fn); if (cache) fn(cache); else loadProfiles(); return () => subs.delete(fn); }

export const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'profile';

export async function saveProfile(name, params) {
  const p = await api(`/climate/profiles/${slug(name)}`, { method: 'PUT', body: { name, params } });
  await loadProfiles(true);
  toast(`Saved profile "${p.name}"`, 'ok', 2500);
  return p;
}
export async function deleteProfile(p) {
  await api(`/climate/profiles/${p.id}`, { method: 'DELETE' });
  await loadProfiles(true);
  toast(`Deleted "${p.name}"`, 'ok', 2500);
}

export function describe(p) {
  const x = p.params || {}, bits = [fmtTemp(x.tempC), `${x.durationMin} min`];
  if (x.defrost) bits.push('defrost');
  if (x.steeringHeat) bits.push('wheel');
  if (x.rearHeat) bits.push('rear');
  const seats = x.seats || {};
  if (seats.driver) bits.push(`driver seat ${seats.driver}`);
  if (seats.passenger) bits.push(`passenger seat ${seats.passenger}`);
  if (seats.rearLeft) bits.push(`rear left ${seats.rearLeft}`);
  if (seats.rearRight) bits.push(`rear right ${seats.rearRight}`);
  return bits.join(' · ');
}

/** One-tap start buttons, e.g. for the dashboard. */
export function profileButtons({ onEmpty } = {}) {
  const wrap = h('div', { class: 'profile-btns' });
  onProfiles((items) => {
    wrap.replaceChildren(...items.map((p) => h('button', {
      type: 'button', class: 'btn profile-btn', title: describe(p),
      onclick: () => { runCommand('climate_start', p.params); toast(`Starting climate: ${p.name}`, 'info', 2500); },
    }, icon('climate'), h('span', { class: 'btn-label' }, p.name))));
    if (!items.length && onEmpty) wrap.append(onEmpty());
  });
  return wrap;
}
