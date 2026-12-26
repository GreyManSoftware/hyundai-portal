import { api } from './api.js';
import { store } from './store.js';
import { h, icon, confirmDialog, aliveFn, toast } from './util.js';
import { fmtClockStr } from './units.js';
import { card, carMap } from './widgets.js';

const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const key = () => Array.from(crypto.getRandomValues(new Uint32Array(3)), v => v.toString(36)).join('-');
const button = (label, onclick, primary = false) => h('button',
  { type: 'button', class: 'btn small' + (primary ? ' primary' : ''), onclick }, label);
const field = (name, control) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, name), control);
const hint = (...children) => h('p', { class: 'muted small' }, ...children);
const row = (...children) => h('div', { class: 'al-row' }, children);
const columns = (...children) => h('div', { class: 'al-columns' }, children);
const windowLabel = r => fmtClockStr(r.start) + '–' + fmtClockStr(r.end) + (r.end < r.start ? ' (+1 day)' : '');
let selectedPoint;

export function saveLocationLink(point) {
  return button('Save place', () => {
    selectedPoint = point;
    location.hash = '#/schedules';
  });
}

function describe(rule) {
  if (rule.date) return new Date(rule.date + 'T12:00:00Z').toLocaleDateString('en-GB',
    { dateStyle: 'medium', timeZone: 'UTC' });
  return rule.days.length === 7 ? 'Every day' : rule.days.map(i => weekdays[i]).join(', ');
}

export function autoLockCard() {
  const alive = aliveFn();
  const c = card('Automatic door locking', { cls: 'auto-lock', actions: h('a', { class: 'link', href: '#/log' }, 'View log') });
  const point = selectedPoint;
  selectedPoint = null;
  let config, busy = false, map, updatePoint;

  async function load() {
    try {
      config = await api('/auto-lock');
      if (!alive()) return;
      if (point) editPlace(null, point);
      else list();
    } catch (err) {
      c.body.replaceChildren(row(err.message, button('Retry', load)));
    }
    c.ready();
  }

  async function save(changes, message) {
    if (busy) return;
    busy = true;
    const { revision, places, rules } = config;
    try {
      config = await api('/auto-lock', { method: 'PUT', body: { revision, places, rules, ...changes } });
      if (alive()) { list(); toast(message, 'ok'); }
    } catch (err) {
      toast(err.body?.detail?.[0]?.msg || err.message, 'error');
    } finally { busy = false; }
  }

  function list() {
    const { rules, places, timezone } = config;
    const placeFor = rule => places.find(p => p.id === rule.place);
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(new Date());
    const entries = rules.map(rule => {
      const p = placeFor(rule);
      const lastDate = rule.date && new Date(Date.parse(rule.date) + (rule.end < rule.start ? 86400000 : 0)).toISOString().slice(0, 10);
      const past = lastDate && lastDate < today;
      return row(icon('lock'), h('div', { class: 'al-detail' },
        h('strong', null, p.name), h('div', null, windowLabel(rule)), hint(describe(rule), ' · ', p.radius, ' m')),
      past ? h('span', { class: 'pill' }, 'Past') :
        button(rule.enabled ? 'Pause' : 'Enable', () => saveRule({ ...rule, enabled: !rule.enabled }), !rule.enabled),
      button('Edit', () => editRule(rule)));
    });
    const locations = places.map(p => row(icon('location'), h('div', { class: 'al-detail' },
      h('strong', null, p.name), hint('Within ', p.radius, ' m')), button('Edit', () => editPlace(p))));
    const addPlace = button('Add place', () => editPlace(), !places.length);
    const addRule = button('Add schedule', () => editRule(), true);
    addRule.disabled = !places.length;
    c.body.replaceChildren(
      hint('Checks every 30 minutes during each window (', timezone, '). Normal polling resumes once the car is locked at a saved place. Holiday mode pauses checks.'),
      columns(h('div', null, row(h('h3', null, 'Schedules'), addRule),
        entries.length ? entries : hint('No automatic locks scheduled.')),
      h('div', null, row(h('h3', null, 'Saved places'), addPlace),
        locations.length ? locations : hint('Choose a point on the map or save a visit from ', h('a', { href: '#/location' }, 'Location history'), '.'))));
  }

  function editor(title, content, submit, remove, label) {
    const form = h('form', { onsubmit: e => { e.preventDefault(); submit(); } },
      row(h('h3', null, title), button('Cancel', list)), content,
      row(remove && button('Delete', remove), h('button', { class: 'btn small primary', type: 'submit' }, label)));
    c.body.replaceChildren(form);
  }

  function editPlace(place, source = place || store.status?.location) {
    const name = h('input', { required: true, maxlength: 40, value: place?.name || '', placeholder: 'Home, work…' });
    const coord = (limit, value) => h('input', { required: true, type: 'number', step: 'any', min: -limit, max: limit,
      value, onchange: preview });
    const lat = coord(90, source?.lat), lon = coord(180, source?.lon);
    const radius = h('input', { type: 'number', min: 25, max: 1000, required: true, value: place?.radius ?? 100, oninput: preview });
    const picker = h('div', { class: 'al-picker' });
    const drawStatus = h('p', { class: 'small', role: 'status' });
    let drawing = !source;
    const draw = button('Draw circle', () => {
      drawing = true;
      drawStatus.textContent = 'Tap the centre on the map, then tap the edge.';
    });
    const used = config.rules.some(r => r.place === place?.id);
    function preview() {
      if (lat.checkValidity() && lon.checkValidity() && radius.checkValidity())
        map.area(+lat.value, +lon.value, +radius.value);
    }
    function centre(a, b) {
      lat.value = a.toFixed(6); lon.value = b.toFixed(6);
      preview();
    }
    updatePoint = (a, b) => {
      if (drawing === 'edge') {
        const metres = Math.round(L.latLng(+lat.value, +lon.value).distanceTo([a, b]));
        if (metres < 25 || metres > 1000) {
          drawStatus.textContent = 'Choose an edge 25–1,000 m from the centre.';
          return;
        }
        radius.value = metres;
        drawing = false;
        drawStatus.textContent = 'Radius set to ' + metres + ' m.';
        preview();
      } else {
        centre(a, b);
        if (drawing) {
          drawing = 'edge';
          drawStatus.textContent = 'Now tap the edge to set the radius.';
        } else drawStatus.textContent = 'Centre moved.';
      }
    };
    map ??= carMap({ pick: (a, b) => updatePoint(a, b) });
    map.el.setAttribute('aria-label', 'Select the centre of the saved place');
    async function submit() {
      const p = { id: place?.id ?? key(), name: name.value.trim(), lat: +lat.value, lon: +lon.value, radius: +radius.value };
      if (!p.name || config.places.some(other => other.id !== p.id && other.name.toLowerCase() === p.name.toLowerCase()))
        return toast('Give this place a unique name.', 'error');
      if (used && !await confirmDialog({ title: 'Update place?', body: 'All schedules using this place will use the new area.', confirmLabel: 'Update' })) return;
      save({ places: place ? config.places.map(x => x.id === p.id ? p : x) : [...config.places, p] }, 'Place saved');
    }
    async function remove() {
      if (used) return toast('Delete the schedules for this place first.', 'warn');
      if (await confirmDialog({ title: 'Delete place?', body: place.name, confirmLabel: 'Delete' }))
        save({ places: config.places.filter(p => p.id !== place.id) }, 'Place deleted');
    }
    editor(place ? 'Edit place' : 'New place', [picker, columns(h('div', null,
      field('Place name', name), field('Radius in metres (25–1,000)', radius),
      columns(field('Latitude', lat), field('Longitude', lon)),
      hint(source === store.status?.location && source ? 'Starts at the last reported position. ' : '',
        'Tap the map to move the centre or enter coordinates.')),
      h('div', null, map.el, row(draw, drawStatus)))], submit, place && remove, 'Save place');
    if (source) preview();
    else { map.area(0, 0, null); draw.click(); }
    if (!place) {
      api('/auto-lock/suggestions').then(({ places }) => {
        if (!picker.isConnected || !places.length) return;
        picker.replaceChildren(h('h3', null, 'Frequent places'), hint('Estimated visits in the last 90 days. Select one to preview.'),
          row(places.map(p => button(p.visits + ' visits · ' + p.lat.toFixed(4) + ', ' + p.lon.toFixed(4), () => {
            drawing = false;
            centre(p.lat, p.lon);
            drawStatus.textContent = 'Selected place · ' + p.visits + ' visits';
          }))));
      }).catch(() => { picker.replaceChildren(hint('Suggestions unavailable. Choose a point on the map.')); });
    }
    name.focus({ preventScroll: true });
  }

  async function saveRule(rule) {
    const p = config.places.find(x => x.id === rule.place);
    if (rule.enabled && !await confirmDialog({ title: 'Enable automatic locking?',
      body: [p.name, ' · ', p.radius, ' m · ', describe(rule), ' ', windowLabel(rule), ' (', config.timezone,
        '). Checking status and GPS may wake the car. The portal cannot check for people or keys inside before locking.'],
      confirmLabel: 'Enable' })) return;
    const rules = config.rules.some(r => r.id === rule.id)
      ? config.rules.map(r => r.id === rule.id ? rule : r) : [...config.rules, rule];
    save({ rules }, rule.enabled ? 'Automatic locking enabled' : 'Schedule saved and paused');
  }

  function editRule(rule) {
    const place = h('select', null, config.places.map(p => h('option', { value: p.id, selected: p.id === rule?.place }, p.name + ' · ' + p.radius + ' m')));
    const start = h('input', { type: 'time', required: true, value: rule?.start || '22:00' });
    const end = h('input', { type: 'time', required: true, value: rule?.end || '07:00' });
    const date = h('input', { type: 'date', required: true, value: rule?.date });
    const once = h('option', { value: 'once', selected: !!rule?.date }, 'One date');
    const repeat = h('select', { onchange: toggle }, h('option', { value: 'weekly' }, 'Weekly'), once);
    const days = new Set(rule?.date ? [] : rule?.days ?? [0, 1, 2, 3, 4, 5, 6]);
    const dayList = h('div', { class: 'al-days', role: 'group', 'aria-label': 'Days of the week' },
      weekdays.map((d, i) => h('button', { type: 'button', 'aria-pressed': String(days.has(i)), onclick: e => {
        if (days.has(i)) days.delete(i); else days.add(i);
        e.currentTarget.setAttribute('aria-pressed', String(days.has(i)));
      } }, d)));
    function toggle() {
      date.hidden = date.disabled = !once.selected;
      dayList.hidden = once.selected;
    }
    toggle();
    const enabled = h('input', { type: 'checkbox', checked: rule?.enabled ?? false });
    function submit() {
      if (!once.selected && !days.size) return toast('Select at least one day.', 'warn');
      if (start.value === end.value) return toast('Choose different start and end times.', 'warn');
      saveRule({ id: rule?.id ?? key(), place: place.value, start: start.value, end: end.value, enabled: enabled.checked,
        date: once.selected ? date.value : null, days: once.selected ? [] : [...days].sort() });
    }
    async function remove() {
      if (await confirmDialog({ title: 'Delete schedule?', body: describe(rule) + ' · ' + windowLabel(rule), confirmLabel: 'Delete' }))
        save({ rules: config.rules.filter(r => r.id !== rule.id) }, 'Schedule deleted');
    }
    editor(rule ? 'Edit schedule' : 'New schedule', [
      columns(field('Saved place', place), columns(field('From', start), field('Until', end))),
      hint(config.timezone, ' · For overnight windows, choose the day the window starts.'),
      columns(field('Repeat', repeat), h('div', { class: 'field' },
        h('span', { class: 'field-label' }, 'When'), dayList, date)),
      h('label', { class: 'switch' }, enabled, h('span', { class: 'track' }), 'Enable automatic locking'),
      hint('When the car appears unlocked here, the portal may wake it to verify its location and that it’s off with all doors closed. Missing or stale data skips the lock.')
    ], submit, rule && remove, 'Save schedule');
    date.setAttribute('aria-label', 'Lock date');
  }

  load();
  return c.el;
}
