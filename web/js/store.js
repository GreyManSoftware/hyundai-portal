// Cached /api/status, service banner and 60 s polling.
import { api, bus } from './api.js';
import { onCleanup } from './util.js';

export const store = { status: null, banner: null, loadError: null };
const statusSubs = new Set();
const bannerSubs = new Set();

export function onStatus(fn) {
  statusSubs.add(fn);
  if (store.status) fn(store.status);
  const off = () => statusSubs.delete(fn);
  onCleanup(off);
  return off;
}
export const onBanner = (fn) => { bannerSubs.add(fn); fn(store.banner); };

function setBanner(b) {
  store.banner = b;
  bannerSubs.forEach((f) => f(b));
}

let inflight = null;
export function refreshStatus() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const s = await api('/status');
      store.status = s;
      store.loadError = null;
      if (s.service?.holiday?.active && !s.fetchedAt) {
        setBanner({ kind: 'holiday', message: 'No saved report yet. Automatic checks are paused.' });
      } else if (s.service?.quota?.exhausted && !s.service.holiday?.active) {
        const q = s.service.quota;
        setBanner({ kind: 'budget', message: `Estimated usage today is ${q.usedToday} of ${q.softLimitToday} calls. Background checks and scheduled locking are paused until midnight or until you raise the budget.` });
      } else if (s.service?.loginOk === false && s.service.lastError && !s.service.holiday?.active) {
        setBanner({ kind: 'login', message: s.service.lastError || "The car's Hyundai login is not working." });
      } else if (s.service?.lastError && !s.service.holiday?.active) {
        setBanner({ kind: 'unavailable', message: s.service.lastError });
      } else {
        setBanner(null);
      }
      statusSubs.forEach((f) => f(s));
    } catch (e) {
      if (e.status === 401) return;
      store.loadError = e;
      if (e.status === 409) setBanner({ kind: 'login', message: e.message });
      else if (e.status === 503) setBanner({ kind: 'unavailable', message: e.message });
      else setBanner({ kind: 'offline', message: e.message });
      statusSubs.forEach((f) => f(store.status)); // lets widgets show an error state
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

bus.addEventListener('service-error', (ev) => {
  const e = ev.detail;
  if (e.status === 409) setBanner({ kind: 'login', message: e.message });
  else if (e.status === 503) setBanner({ kind: 'unavailable', message: e.message });
});

let timer = null;
let hiddenAt = 0;
export function startPolling() {
  stopPolling();
  timer = setInterval(() => { if (document.visibilityState === 'visible') refreshStatus(); }, 60_000);
}
export function stopPolling() { if (timer) clearInterval(timer); timer = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') hiddenAt = Date.now();
  else if (timer && Date.now() - hiddenAt > 20_000) refreshStatus();
});
