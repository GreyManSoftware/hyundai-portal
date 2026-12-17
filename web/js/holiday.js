import { api } from './api.js';
import { onStatus, refreshStatus } from './store.js';
import { aliveFn, h, toast } from './util.js';
import { card } from './widgets.js';

function localInput(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function holidayCard() {
  const c = card('Holiday mode');
  const message = h('p', { role: 'status', class: 'muted' }, 'Loading Holiday mode…');
  const toggle = h('button', { class: 'btn small', type: 'button', disabled: true, onclick: toggleHoliday }, 'Start now');
  const start = h('input', { id: 'holiday-start', type: 'datetime-local', required: true });
  const end = h('input', { id: 'holiday-end', type: 'datetime-local', required: true });
  const save = h('button', { class: 'btn primary small', type: 'submit', disabled: true }, 'Save schedule');
  const clear = h('button', { class: 'btn small', type: 'button', hidden: true, onclick: () => update({ startAt: null, endAt: null }) }, 'Clear schedule');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dateTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const alive = aliveFn();
  let holiday = null;
  let saving = false;

  function paint() {
    if (!holiday) return;
    const pending = holiday.startAt && Date.parse(holiday.startAt) > Date.now();
    if (holiday.active) {
      message.textContent = holiday.manual ? 'Automatic checks are paused until you stop Holiday mode.'
        : `Automatic checks are paused until ${dateTime.format(new Date(holiday.endAt))}.`;
    } else {
      message.textContent = pending ? `Automatic checks will pause on ${dateTime.format(new Date(holiday.startAt))}.`
        : 'Automatic checks are running.';
    }
    toggle.textContent = holiday.active ? 'Stop Holiday mode' : 'Start now';
    toggle.disabled = saving;
    save.disabled = saving;
    clear.disabled = saving;
    clear.hidden = !holiday.startAt;
  }

  function show(next) {
    if (!next) return;
    if (holiday?.startAt !== next.startAt || holiday?.endAt !== next.endAt) {
      start.value = localInput(next.startAt);
      end.value = localInput(next.endAt);
    }
    holiday = next;
    paint();
  }

  async function update(patch) {
    if (saving) return;
    saving = true;
    paint();
    try {
      const settings = await api('/settings', { method: 'PUT', body: { holiday: patch } });
      if (alive()) {
        show(settings.holiday);
        toast('Holiday mode saved', 'ok', 2500);
      }
      refreshStatus();
    } catch (error) {
      if (alive()) toast(error.message, 'error');
    } finally {
      saving = false;
      if (alive()) paint();
    }
  }

  function toggleHoliday() {
    if (!holiday.active) return update({ manual: true });
    const now = Date.now();
    const inWindow = Date.parse(holiday.startAt) <= now && now < Date.parse(holiday.endAt);
    return update(inWindow ? { manual: false, startAt: null, endAt: null } : { manual: false });
  }

  function saveWindow(event) {
    event.preventDefault();
    const values = [start.value, end.value];
    const dates = values.map(value => new Date(value));
    if (dates.some((date, i) => !Number.isFinite(date.getTime()) || localInput(date.toISOString()) !== values[i])
        || dates[0] >= dates[1]) {
      toast('Choose a valid start time and a later end time.', 'error');
      return;
    }
    update({ startAt: dates[0].toISOString(), endAt: dates[1].toISOString() });
  }

  c.body.append(h('div', { class: 'holiday-state' }, message, toggle),
    h('form', { class: 'holiday-form', onsubmit: saveWindow },
      h('div', { class: 'holiday-dates' },
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Pause from'), start),
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Resume at'), end)),
      h('p', { class: 'muted small' }, `Times use your device’s time zone (${zone}).`),
      h('div', { class: 'holiday-actions' }, save, clear)));
  c.ready();
  onStatus(s => { if (!saving) show(s?.service?.holiday); });
  if (!holiday) {
    api('/settings').then(settings => { if (alive() && !holiday) show(settings.holiday); })
      .catch(error => { if (alive() && !holiday) message.textContent = error.message; });
  }
  return c.el;
}
