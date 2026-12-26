import { api } from './api.js';
import { onStatus } from './store.js';
import { h, icon, aliveFn, fmtDateTime, num } from './util.js';
import { card, carMap } from './widgets.js';
import { saveLocationLink } from './auto-lock.js';

const coords = p => `${num(p.lat, 5)}, ${num(p.lon, 5)}`;

export function locationPage(root) {
  const alive = aliveFn();
  const map = carMap({ zoom: 16, cls: 'tall' });
  const info = h('div', { class: 'map-meta muted', 'aria-live': 'polite' });
  const list = h('div', { class: 'gps-list' });
  const period = h('span', { class: 'small muted' });
  const ranges = h('div', { class: 'seg gps-ranges', role: 'group', 'aria-label': 'Location history range' });
  const overview = h('button', { class: 'btn small', type: 'button', onclick: () => showAll() }, 'Show all');
  const position = card('Position', { actions: overview });
  const history = card('Location history');
  let days = 7, offset = 0, request = 0, points = [], selected = null, lastFetch;
  const older = arrow('chevL', 'Earlier', 1);
  const newer = arrow('chevR', 'Later', -1);
  function arrow(symbol, label, step) {
    return h('button', { class: 'icon-btn', type: 'button', 'aria-label': label, onclick: () => {
      offset += step * days;
      load();
    } }, icon(symbol));
  }
  for (const d of [1, 7, 30, 90]) {
    ranges.append(h('button', { type: 'button', value: d, onclick: () => {
      days = d;
      offset = 0;
      load();
    } }, d === 1 ? '24 h' : d + ' days'));
  }
  position.body.append(map.el, info);
  history.body.append(ranges, h('div', { class: 'gps-period' }, older, period, newer), list);
  root.append(h('div', { class: 'gps-layout' }, position.el, history.el));
  history.ready();
  position.ready();

  function highlight(p) {
    selected?.setAttribute('aria-pressed', 'false');
    selected = p ? list.children[points.indexOf(p)] : null;
    selected?.setAttribute('aria-pressed', 'true');
    overview.hidden = !p || points.length < 2;
  }
  function select(p) {
    highlight(p);
    map.update(p, true);
    const link = h('a', { target: '_blank', rel: 'noopener noreferrer',
      href: `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=17/${p.lat}/${p.lon}` },
      'Open in OpenStreetMap');
    info.replaceChildren(icon('location'), h('span', { class: 'coords' }, coords(p)), link, saveLocationLink(p),
      h('span', { class: 'gps-times' }, `Sampled ${fmtDateTime(p.t)} · GPS ${fmtDateTime(p.updatedAt)}`));
  }
  function showAll(fit = true) {
    highlight(null);
    map.history(points, p => {
      select(p);
      list.scrollTop = selected.offsetTop - list.offsetTop;
    }, fit);
    info.textContent = `${points.length} samples · Tap a dot for the latest sample there.`;
  }
  async function load() {
    const id = ++request;
    for (const b of ranges.children) b.setAttribute('aria-pressed', String(Number(b.value) === days));
    newer.disabled = !offset;
    older.disabled = offset + days > 36500;
    highlight(null);
    list.replaceChildren();
    map.el.hidden = true;
    period.textContent = 'Loading…';
    info.textContent = '';
    try {
      const data = await api(`/history/location?days=${days}&offset=${offset}`);
      if (!alive() || id !== request) return;
      points = data.points;
      period.textContent = `${fmtDateTime(data.from)} – ${fmtDateTime(data.to)}`;
      map.el.hidden = !points.length;
      if (!points.length) {
        info.textContent = 'No GPS samples in this period.';
        map.history([], select);
        return;
      }
      list.replaceChildren(...points.map((p, i) => h('button', {
        type: 'button', 'aria-pressed': 'false', onclick: () => {
          select(p);
          if (map.el.getBoundingClientRect().bottom < 100) position.el.scrollIntoView({ block: 'start' });
        },
      }, h('strong', null, fmtDateTime(p.t), i === 0 && !offset ? ' · Latest' : ''),
      h('span', { class: 'small coords' }, coords(p)))));
      list.scrollTop = 0;
      showAll(offset > 0);
      if (!offset || points.length === 1) select(points[0]);
    } catch (err) {
      if (!alive() || id !== request) return;
      map.el.hidden = true;
      period.textContent = 'History unavailable';
      info.replaceChildren(err.message, h('button', { class: 'btn small', onclick: load }, 'Retry'));
    }
  }
  onStatus(s => {
    if (lastFetch && s?.fetchedAt && lastFetch !== s.fetchedAt && !offset &&
        selected === list.firstElementChild) load();
    if (s?.fetchedAt) lastFetch = s.fetchedAt;
  });
  load();
}
