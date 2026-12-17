// Settings page: display units, saved on the service (shared by every browser).
import { aliveFn, h, toast } from './util.js';
import { api } from './api.js';
import { units, setUnits, setChoices } from './units.js';
import { card } from './widgets.js';
import { holidayCard } from './holiday.js';
import { refreshStatus } from './store.js';
import { setElectricity, currentRate, cost } from './electricity.js';

const OPTIONS = {
  distance: { label: 'Distance and speed', names: { mi: 'Miles (mph)', km: 'Kilometres (km/h)' } },
  temperature: { label: 'Temperature', names: { C: '°C', F: '°F' } },
  efficiency: {
    label: 'Efficiency',
    names: { distPerKwh: () => `${units.distance}/kWh`, kwhPer100: () => `kWh/100 ${units.distance}` },
  },
  clock: { label: 'Clock', names: { '24h': '24-hour', '12h': '12-hour' } },
};

/** Load saved units before the first render; falls back to defaults if the service is unreachable. */
const poll = { pollMinutes: 360, chargingPollMinutes: 60 };
let POLL = [15, 30, 60, 120, 240, 360];
let pollBounds = { min: 15, max: 1440 };
export async function loadSettings() {
  try {
    const s = await api('/settings');
    setElectricity(s);
    poll.pollMinutes = s.pollMinutes || poll.pollMinutes;
    poll.chargingPollMinutes = s.chargingPollMinutes || poll.chargingPollMinutes;
    POLL = (s.choices && s.choices.pollMinutes) || POLL;
    pollBounds = s.pollIntervalBounds || pollBounds;
    setUnits(s.units);
    setChoices(s.choices);
  } catch { /* keep defaults */ }
}

function electricityCard() {
  const c = card('Electricity rate');
  c.el.id = 'electricity';
  const rate = h('input', { id: 'rate-pence', type: 'number', inputmode: 'decimal', min: 0, max: 1000,
    step: 'any', required: true, value: currentRate(), placeholder: 'e.g. 12.5' });
  const save = h('button', { class: 'btn primary small', type: 'submit' }, 'Save rate');
  const preview = h('p', { class: 'muted small', role: 'status' });
  const paint = () => {
    preview.textContent = rate.validity.valid ? '10 kWh costs ' + cost(10, rate.valueAsNumber) + ' at this rate.' : '';
  };
  const form = h('form', { class: 'tariff', oninput: paint, onsubmit: async e => {
    e.preventDefault();
    save.disabled = rate.disabled = true;
    try {
      setElectricity(await api('/settings', { method: 'PUT', body: { ratePence: rate.valueAsNumber } }));
      toast('Electricity rate saved', 'ok', 2500);
    } catch (error) {
      toast(error.message, 'error');
    } finally { save.disabled = rate.disabled = false; }
  } }, h('label', { for: rate.id }, 'Pence per kWh'), rate, save);
  c.body.append(form, preview, h('p', { class: 'muted small' },
    'One rate applies to all journeys and charges, including past dates. Estimates exclude charging losses and fixed fees.'));
  paint();
  c.ready();
  return c.el;
}

function backupCard() {
  const c = card('Backup');
  const summary = h('p', { class: 'muted small' }, 'Save battery and location history, cached trips, settings, climate profiles, commands and the latest camera capture.');
  const button = h('button', { type: 'button', class: 'btn small', id: 'backup-download' }, 'Download backup');
  const details = h('p', { class: 'muted small', role: 'status' }, 'This file contains private data, including saved locations and images. Store it securely. Account credentials and sign-in tokens are excluded.');
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Checking backup…';
    try {
      const response = await fetch('/api/backup', { method: 'POST', headers: { 'X-Portal-Backup': '1' } });
      if (!response.ok) {
        if (response.status === 401) throw new Error('Sign in again to download a backup.');
        throw new Error((await response.json()).error || 'Backup failed');
      }
      const blob = await response.blob();
      const name = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1];
      if (!blob.size || !name) throw new Error('The server did not return a backup.');
      const url = URL.createObjectURL(blob);
      const link = h('a', { href: url, download: name });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast('Verified backup ready to save', 'ok', 3000);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.textContent = 'Download backup';
      button.disabled = false;
    }
  });
  c.body.append(summary, button, details);
  c.ready();
  return c.el;
}

export function settingsPage(root) {
  const c = card('Display units', { sub: 'Saved on the service, so every device shows the same units.' });
  const rows = h('div', { class: 'settings-rows' });
  const paint = () => rows.replaceChildren(...Object.entries(OPTIONS).map(([key, o]) => {
    const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': o.label });
    for (const [value, name] of Object.entries(o.names)) {
      seg.append(h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(units[key] === value),
        onclick: () => save(key, value),
      }, typeof name === 'function' ? name() : name));
    }
    return h('div', { class: 'field' }, h('span', { class: 'field-label' }, o.label), seg);
  }));

  async function save(key, value) {
    if (units[key] === value) return;
    const before = { ...units };
    setUnits({ [key]: value });
    paint();
    try {
      const s = await api('/settings', { method: 'PUT', body: { units: { [key]: value } } });
      setUnits(s.units);
      toast('Units saved', 'ok', 2500);
      window.dispatchEvent(new Event('unitschange'));
    } catch (e) {
      setUnits(before);
      paint();
      toast(`Couldn't save: ${e.message}`, 'error');
    }
  }

  paint();
  c.body.append(rows);
  c.ready();

  const pc = card('Background checks', { sub: "Uses the charging state from Hyundai’s last report." });
  const alive = aliveFn();
  const label = (total) => {
    const hours = Math.floor(total / 60), minutes = total % 60;
    return [hours && `${hours} h`, minutes && `${minutes} min`].filter(Boolean).join(' ');
  };
  const modes = [['chargingPollMinutes', 'While charging'], ['pollMinutes', 'While not charging']];
  let saving = false;
  const fields = modes.map(([key, title]) => pollField(key, title));
  const paintPoll = () => fields.forEach((field) => field.paint());

  function pollField(key, title) {
    const formId = `${key}-custom`;
    const hintId = `${formId}-range`;
    const range = `Choose ${label(pollBounds.min)} to ${label(pollBounds.max)}.`;
    const hours = h('input', { type: 'number', min: 0, max: Math.floor(pollBounds.max / 60),
      step: 1, inputmode: 'numeric', 'aria-describedby': hintId });
    const minutes = h('input', { type: 'number', min: 0, max: 59, step: 1,
      inputmode: 'numeric', 'aria-describedby': hintId });
    const save = h('button', { type: 'submit', class: 'btn primary' }, 'Save interval');
    const form = h('form', {
      id: formId, class: 'poll-custom', 'aria-label': `Custom interval ${title.toLowerCase()}`,
      oninput: () => minutes.setCustomValidity(''),
      onsubmit: (e) => {
        e.preventDefault();
        const total = Number(hours.value) * 60 + Number(minutes.value);
        if (total < pollBounds.min || total > pollBounds.max) {
          minutes.setCustomValidity(range);
          minutes.reportValidity();
          return;
        }
        savePoll(key, total);
      },
    },
      h('div', { class: 'poll-custom-fields' },
        h('label', null, 'Hours', hours), h('label', null, 'Minutes', minutes), save),
      h('p', { id: hintId, class: 'small muted' }, range));
    const custom = h('button', { type: 'button', class: 'poll-custom-toggle', 'aria-controls': formId,
      onclick: () => {
        open(form.hidden);
        if (!form.hidden) hours.focus();
      },
    });
    const presets = POLL.map((m) => h('button', { type: 'button', onclick: async () => {
      if (await savePoll(key, m)) open(false);
    } }, label(m)));
    const el = h('div', { class: 'field' }, h('span', { class: 'field-label' }, title),
      h('div', { class: 'seg poll-intervals', role: 'group', 'aria-label': title }, presets, custom), form);

    function open(show) {
      form.hidden = !show;
      custom.setAttribute('aria-expanded', String(show));
      if (show) {
        hours.value = Math.floor(poll[key] / 60);
        minutes.value = poll[key] % 60;
        minutes.setCustomValidity('');
      }
    }
    open(!POLL.includes(poll[key]));
    return { el, paint() {
      presets.forEach((button, i) => {
        button.disabled = saving;
        button.setAttribute('aria-pressed', String(poll[key] === POLL[i]));
      });
      const isCustom = !POLL.includes(poll[key]);
      custom.textContent = isCustom ? `Custom · ${label(poll[key])}` : 'Custom';
      custom.dataset.selected = String(isCustom);
      custom.disabled = saving;
      save.disabled = saving;
    } };
  }

  async function savePoll(key, m) {
    if (saving) return false;
    if (m === poll[key]) return true;
    saving = true;
    paintPoll();
    try {
      poll[key] = (await api('/settings', { method: 'PUT', body: { [key]: m } }))[key];
      if (alive()) toast(`Check interval saved: ${label(poll[key])}`, 'ok', 2500);
      refreshStatus();
      return true;
    } catch (e) {
      if (alive()) toast(`Couldn't save: ${e.message}`, 'error');
      return false;
    } finally {
      saving = false;
      if (alive()) paintPoll();
    }
  }
  paintPoll();
  pc.body.append(...fields.map((field) => field.el));
  pc.ready();
  const electricity = electricityCard();
  root.append(h('div', { class: 'grid' }, electricity, c.el, pc.el, holidayCard(), backupCard()));
  if (location.hash.endsWith('/electricity')) electricity.querySelector('input').focus({ preventScroll: true });
}
