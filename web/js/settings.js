// Settings page: display units, saved on the service (shared by every browser).
import { aliveFn, h, toast } from './util.js';
import { api } from './api.js';
import { setUnits, setChoices } from './units.js';
import { card } from './widgets.js';
import { holidayCard } from './holiday.js';
import { appearanceCard } from './appearance.js';
import { onStatus, refreshStatus } from './store.js';
import { setElectricity, currentRate, cost } from './electricity.js';

const OPTIONS = {
  distance: { label: 'Distance and speed', names: { mi: 'Miles (mph)', km: 'Kilometres (km/h)' } },
  temperature: { label: 'Temperature', names: { C: '°C', F: '°F' } },
  efficiency: {
    label: 'Efficiency',
    names: { distPerKwh: draft => `${draft.distance}/kWh`, kwhPer100: draft => `kWh/100 ${draft.distance}` },
  },
  clock: { label: 'Clock', names: { '24h': '24-hour', '12h': '12-hour' } },
};

/** Load saved units before the first render; falls back to defaults if the service is unreachable. */
export async function loadSettings() {
  try {
    const s = await api('/settings');
    setElectricity(s);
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
  const summary = h('p', { class: 'muted small' }, 'Save battery and location history, cached trips, settings, climate profiles, commands and the camera gallery.');
  const button = h('button', { type: 'button', class: 'btn small', id: 'backup-download' }, 'Download backup');
  const details = h('p', { class: 'muted small', role: 'status' }, 'This file contains private data, including saved locations and images. Store it securely. Account credentials and sign-in tokens are excluded.');
  c.body.append(summary, button, details);
  download(button, 'backup', 'Checking backup…', 'Verified backup ready to save');
  c.ready();
  return c.el;
}

function diagnosticsCard() {
  const c = card('API diagnostics');
  const button = h('button', { type: 'button', class: 'btn small', id: 'diagnostics-download' }, 'Download JSON');
  c.body.append(h('p', { class: 'muted small' },
    'The last 24 hours of filtered Hyundai status and trip responses. No extra vehicle checks.'),
    button, h('p', { class: 'muted small' },
      'Excludes credentials, location coordinates and photos. Keep the file private. It can reveal travel times and vehicle activity.'));
  download(button, 'diagnostics', 'Preparing…', 'Diagnostics ready to save');
  c.ready();
  return c.el;
}

function download(button, kind, busy, done) {
  const label = button.textContent;
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = busy;
    try {
      const response = await fetch('/api/' + kind, { method: 'POST', headers: { ['X-Portal-' + kind]: '1' } });
      if (!response.ok) {
        if (response.status === 401) throw new Error('Sign in again to download this file.');
        throw new Error((await response.json()).error || 'Download failed');
      }
      const blob = await response.blob();
      const name = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1];
      if (!blob.size || !name) throw new Error('The server did not return a file.');
      const url = URL.createObjectURL(blob);
      const link = h('a', { href: url, download: name });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast(done, 'ok', 3000);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.textContent = label;
      button.disabled = false;
    }
  });
}

// Keep a local draft for each card. Only changed keys go to the server.
function editor(title, sub, buttonText, initial, buildFields, submit) {
  const c = card(title, { sub });
  const fields = h('fieldset', { class: 'settings-editor', 'aria-label': title });
  const message = h('span', { class: 'small muted', role: 'status' });
  const save = h('button', { type: 'submit', class: 'btn primary small', disabled: true }, buttonText);
  const form = h('form', { onsubmit: commit }, fields, h('div', { class: 'settings-actions' }, save, message));
  let baseline = initial;
  const draft = { ...initial };
  const changes = () => Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== baseline[key]));

  function state(text, cls) {
    message.className = 'small ' + cls;
    message.textContent = text;
  }
  function changed() {
    const dirty = Object.keys(changes()).length > 0;
    save.disabled = !dirty;
    state(dirty ? 'Unsaved changes' : '', 'pending');
  }
  function render() {
    fields.replaceChildren(...buildFields(draft, changed));
  }
  async function commit(event) {
    event.preventDefault();
    if (save.disabled) return;
    fields.disabled = save.disabled = true;
    state('Saving…', 'muted');
    try {
      baseline = await submit(changes());
      Object.assign(draft, baseline);
      render();
      state('Saved', 'saved');
    } catch (error) {
      state('Not saved. ' + error.message, 'failed');
      save.disabled = false;
    } finally {
      fields.disabled = false;
    }
  }
  render();
  c.body.append(form);
  c.ready();
  return c.el;
}

function unitsCard(settings) {
  return editor('Display units', 'Applies to every device.', 'Save units', settings.units, (draft, changed) => {
    const options = [];
    function paint() {
      for (const { key, value, name, button } of options) {
        button.setAttribute('aria-checked', String(draft[key] === value));
        button.textContent = typeof name === 'function' ? name(draft) : name;
      }
    }
    const rows = Object.entries(OPTIONS).map(([key, option]) => {
      const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': option.label });
      for (const [value, name] of Object.entries(option.names)) {
        const button = h('button', { type: 'button', role: 'radio', onclick: () => {
          draft[key] = value;
          paint();
          changed();
        } });
        options.push({ key, value, name, button });
        seg.append(button);
      }
      return h('div', { class: 'field' }, h('span', { class: 'field-label' }, option.label), seg);
    });
    paint();
    return rows;
  }, async patch => {
    const saved = await api('/settings', { method: 'PUT', body: { units: patch } });
    setUnits(saved.units);
    window.dispatchEvent(new Event('unitschange'));
    return saved.units;
  });
}

function budgetCard(settings) {
  const usage = h('span', { class: 'small muted', role: 'status' });
  onStatus(s => {
    const q = s?.service?.quota;
    if (q) usage.textContent = `Estimated usage today is ${q.usedToday} of ${q.softLimitToday} calls.`;
  });
  const pick = s => ({ dailyCallBudget: s.dailyCallBudget });
  return editor('Daily call budget', `The portal’s estimate resets at midnight (${settings.budgetTimezone}).`,
    'Save budget', pick(settings), (draft, changed) => {
      const input = h('input', { id: 'daily-budget', type: 'number', inputmode: 'numeric',
        min: 1, max: Number.MAX_SAFE_INTEGER, step: 1, required: true, value: draft.dailyCallBudget,
        oninput: () => { draft.dailyCallBudget = input.valueAsNumber; changed(); } });
      return [h('div', { class: 'field' },
        h('div', { class: 'poll-custom-fields' }, h('label', null, 'Calls per day', input), usage),
        h('p', { class: 'small muted' }, 'Reaching the budget pauses background checks and scheduled locking. Manual commands still count and can take usage over the budget.'))];
    }, async patch => {
      const saved = await api('/settings', { method: 'PUT', body: patch });
      await refreshStatus();
      return pick(saved);
    });
}

function pollingCard(settings) {
  const modes = [
    ['chargingPollMinutes', 'While charging'],
    ['pluggedIdlePollMinutes', 'Plugged in, not charging'],
    ['pollMinutes', 'Unplugged or unknown'],
  ];
  const pick = s => Object.fromEntries(modes.map(([key]) => [key, s[key]]));
  const choices = settings.choices.pollMinutes;
  const { min, max } = settings.pollIntervalBounds;
  const label = total => {
    const hours = Math.floor(total / 60), minutes = total % 60;
    return [hours && hours + ' h', minutes && minutes + ' min'].filter(Boolean).join(' ');
  };

  function field(key, title, draft, changed) {
    const id = key + '-custom';
    const range = 'Choose ' + label(min) + ' to ' + label(max) + '.';
    const number = limit => h('input', { type: 'number', min: 0, max: limit, step: 1,
      inputmode: 'numeric', 'aria-describedby': id + '-range' });
    const hours = number(Math.floor(max / 60)), minutes = number(59);
    const estimate = h('span', { class: 'small muted' });
    function estimateCalls() {
      const value = draft[key];
      estimate.textContent = value >= min && value <= max
        ? `About ${Math.round(1440 / value * settings.callsPerCheck)} calls if this state lasts 24 hours.` : '';
    }
    const details = h('div', { id, class: 'poll-custom', oninput: () => {
      const total = Number(hours.value) * 60 + Number(minutes.value);
      minutes.setCustomValidity(total < min || total > max ? range : '');
      draft[key] = total;
      estimateCalls();
      changed();
    } }, h('div', { class: 'poll-custom-fields' },
      h('label', null, 'Hours', hours), h('label', null, 'Minutes', minutes)),
    h('p', { id: id + '-range', class: 'small muted' }, range));
    const custom = h('button', { type: 'button', class: 'poll-custom-toggle', 'aria-controls': id,
      onclick: () => { if (details.hidden) select(true); hours.focus(); } }, 'Custom');
    const presets = choices.map(m => h('button', { type: 'button', onclick: () => {
      draft[key] = m;
      select(false);
      changed();
    } }, label(m)));

    function select(isCustom) {
      estimateCalls();
      details.hidden = hours.disabled = minutes.disabled = !isCustom;
      custom.setAttribute('aria-expanded', String(isCustom));
      custom.setAttribute('aria-pressed', String(isCustom));
      hours.value = Math.floor(draft[key] / 60);
      minutes.value = draft[key] % 60;
      minutes.setCustomValidity('');
      presets.forEach((button, i) => {
        button.setAttribute('aria-pressed', String(!isCustom && draft[key] === choices[i]));
      });
    }
    select(!choices.includes(draft[key]));
    return h('div', { class: 'field' }, h('span', { class: 'field-label' }, title),
      h('div', { class: 'seg poll-intervals', role: 'group', 'aria-label': title }, presets, custom), details, estimate);
  }

  return editor('Background checks', 'Checks Hyundai’s stored status. The car may report less often.',
    'Save intervals', pick(settings), (draft, changed) => modes.map(([key, title]) => field(key, title, draft, changed)),
    async patch => {
      const saved = await api('/settings', { method: 'PUT', body: patch });
      refreshStatus();
      return pick(saved);
    });
}

export function settingsPage(root) {
  const alive = aliveFn();
  const electricity = electricityCard();
  const display = h('div', { class: 'card muted' }, 'Loading display units…');
  const polling = h('div', { class: 'card muted' }, 'Loading background checks…');
  root.append(h('div', { class: 'grid' }, electricity, display, appearanceCard(), polling, holidayCard(), backupCard(), diagnosticsCard()));
  if (location.hash.endsWith('/electricity')) electricity.querySelector('input').focus({ preventScroll: true });

  // Reload on entry so a stale tab never presents assumed defaults as the saved intervals.
  async function load() {
    try {
      const settings = await api('/settings');
      if (!alive()) return;
      display.replaceWith(unitsCard(settings));
      polling.replaceWith(pollingCard(settings), budgetCard(settings));
      if (location.hash.endsWith('/budget')) {
        const input = root.querySelector('#daily-budget');
        input.focus({ preventScroll: true });
        input.scrollIntoView({ block: 'center' });
      }
    } catch (error) {
      if (!alive()) return;
      for (const panel of [display, polling]) {
        panel.replaceChildren('Could not load settings. ', h('button', {
          class: 'btn small', type: 'button', onclick: load,
        }, 'Retry'));
      }
    }
  }
  load();
}
