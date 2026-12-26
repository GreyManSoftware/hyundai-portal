// Command tracker: one live entry per action; polls GET /api/commands/{id} every 2 s while active.
import { api } from './api.js';
import { refreshStatus } from './store.js';
import { toast, onCleanup } from './util.js';

export const ACTIVE = ['queued', 'sending', 'waiting'];
export const isActive = (s) => ACTIVE.includes(s);
export const STATUS_LABEL = {
  queued: 'Queued…', sending: 'Sending…', waiting: 'Waiting for car…',
  confirmed: 'Confirmed ✓', unconfirmed: 'Not confirmed', failed: 'Failed', skipped: 'Skipped',
};
export const ACTION_LABEL = {
  auto_lock: 'Scheduled door lock',
  lock: 'Lock', unlock: 'Unlock', port_open: 'Open charge port', port_close: 'Close charge port',
  charge_start: 'Start charging', charge_stop: 'Stop charging', set_charge_limits: 'Set charge limits',
  set_ac_charge_speed: 'Set AC charging speed',
  battery_conditioning_start: 'Start battery conditioning', battery_conditioning_stop: 'Stop battery conditioning',
  climate_start: 'Start climate', climate_stop: 'Stop climate', hazard: 'Hazard lights',
  hazard_horn: 'Hazards + horn', refresh: 'Refresh from car',
  surround_capture: 'Take Surround View capture', surround_load: 'Check for saved capture',
};

const entries = new Map(); // action -> {id, action, status, message}
const blocked = new Map(); // action -> epoch ms until which the action is disabled (429)
const subs = new Set();
const notify = () => subs.forEach((f) => f());

export const entryFor = (action) => entries.get(action);
export const blockedUntil = (action) => blocked.get(action) || 0;
export function onCommands(fn) { subs.add(fn); const off = () => subs.delete(fn); onCleanup(off); return off; }

let timer = null;
function ensureTimer() {
  if (!timer) timer = setInterval(poll, 2000);
}
async function poll() {
  const live = [...entries.values()].filter((e) => e.id && isActive(e.status));
  if (!live.length) { clearInterval(timer); timer = null; return; }
  await Promise.all(live.map(async (e) => {
    try {
      const c = await api('/commands/' + encodeURIComponent(e.id));
      if (c.status !== e.status) { e.status = c.status; e.message = c.message; notify(); }
      if (!isActive(c.status)) finish(e, c);
    } catch (err) {
      if (err.status === 404) finish(e, { status: 'failed', message: 'The service lost track of this command.' });
    }
  }));
}

function finish(e, c) {
  e.status = c.status;
  e.message = c.message;
  const label = ACTION_LABEL[e.action] || e.action;
  if (c.status === 'confirmed') toast(`${label}: ${c.message || 'confirmed'}`, 'ok');
  else if (c.status === 'skipped') toast(`${label} skipped. ${c.message || ''}`);
  else if (c.status === 'unconfirmed') toast(`${label}: not confirmed. ${c.message || ''}`.trim(), 'warn', 7000);
  else toast(`${label} failed. ${c.message || ''}`.trim(), 'error', 8000);
  notify();
  refreshStatus();
  setTimeout(() => { if (entries.get(e.action) === e) { entries.delete(e.action); notify(); } }, e.status === 'confirmed' ? 4000 : 9000);
}

export async function runCommand(action, params = {}) {
  const cur = entries.get(action);
  if (cur && isActive(cur.status)) return;
  const e = { id: null, action, status: 'sending', message: null };
  entries.set(action, e);
  notify();
  try {
    const r = action === 'refresh'
      ? await api('/refresh', { method: 'POST' })
      : await api('/commands', { method: 'POST', body: { action, params } });
    e.id = r.commandId;
    e.status = 'queued';
    notify();
    ensureTimer();
  } catch (err) {
    e.status = 'failed';
    e.message = err.message;
    if (err.status === 429) {
      const s = (err.body && err.body.retryAfterS) || 600;
      blocked.set(action, Date.now() + s * 1000);
      setTimeout(notify, s * 1000 + 50);
      toast(`${err.message} Available again in ${s >= 120 ? Math.round(s / 60) + ' min' : s + ' s'}.`, 'warn', 7000);
      entries.delete(action);
    } else if (err.status === 401) {
      entries.delete(action);
    } else {
      toast(`${ACTION_LABEL[action] || action} failed. ${err.message}`, 'error', 8000);
      setTimeout(() => { if (entries.get(action) === e) { entries.delete(action); notify(); } }, 9000);
    }
    notify();
  }
}

// Pick up commands that were still running when the page loaded.
export async function resumeActive() {
  try {
    const { items } = await api('/commands?limit=10');
    for (const c of items) {
      if (isActive(c.status) && !entries.has(c.action)) entries.set(c.action, { id: c.id, action: c.action, status: c.status, message: c.message });
    }
    if (entries.size) { notify(); ensureTimer(); }
  } catch { /* ignore */ }
}
