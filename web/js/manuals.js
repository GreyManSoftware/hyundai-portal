import { api } from './api.js';
import { aliveFn, h, icon } from './util.js';
import { card } from './widgets.js';

const OWNER_MANUAL = 'https://ownersmanual.hyundai.com/full_webhelp/NE1N/2025/en_UK/index.html';
const INFOTAINMENT_MANUAL = 'https://ownersmanual.hyundai.com/ivi/ccNC/AVNT/EUR/English/index.html';
const external = (href) => ({ href, target: '_blank', rel: 'noopener' });

export function manualsPage(root) {
  const owner = card('IONIQ 5 N owner’s manual', { sub: 'UK · 2025', cls: 'manual-owner' });
  const infotainment = card('ccNC infotainment manual', { cls: 'manual-reference' });
  const field = h('input', {
    id: 'manual-query', type: 'search', placeholder: 'Search the owner’s manual', maxlength: 120, required: true,
  });
  const results = h('ul', { class: 'manual-results', hidden: true });
  const feedback = h('p', { class: 'muted manual-feedback', role: 'status', hidden: true });
  const alive = aliveFn();
  let searchId = 0;

  const form = h('form', { class: 'manual-search', role: 'search', onsubmit: (event) => {
    event.preventDefault();
    const query = field.value.trim();
    if (query) search(query);
  } },
    h('label', { for: 'manual-query', class: 'sr-only' }, 'Search the owner’s manual'),
    field, h('button', { class: 'btn primary', type: 'submit' }, 'Search'));
  const suggestions = h('div', { class: 'manual-suggestions' },
    ['Battery conditioning', 'V2L', 'Tyre pressure', 'Wheel nut torque'].map(query => h('button', {
      class: 'btn small', type: 'button', onclick: () => { field.value = query; form.requestSubmit(); },
    }, query)));
  owner.body.append(form, suggestions,
    h('a', { class: 'manual-source link', ...external(OWNER_MANUAL) }, 'Open full owner’s manual', icon('ext')),
    feedback, results);
  infotainment.body.append(h('a', { class: 'link manual-source', ...external(INFOTAINMENT_MANUAL) },
    'Search Hyundai’s infotainment manual', icon('ext')));
  owner.ready();
  infotainment.ready();
  root.append(h('div', { class: 'grid' }, owner.el, infotainment.el));

  async function search(query) {
    const current = ++searchId;
    results.hidden = true;
    results.replaceChildren();
    feedback.hidden = false;
    feedback.textContent = 'Searching…';
    try {
      const { items } = await api(`/manuals/search?q=${encodeURIComponent(query)}`);
      if (!alive() || current !== searchId) return;
      feedback.textContent = items.length
        ? `${items.length === 20 ? 'Top 20' : items.length} ${items.length === 1 ? 'match' : 'matches'}`
        : 'No matches. Try a different search term.';
      results.hidden = !items.length;
      results.replaceChildren(...items.map(({ title, section, url }) =>
        h('li', null, h('a', external(url),
          h('span', null, h('strong', null, title), section && h('small', { class: 'muted' }, section)),
          icon('ext')))));
    } catch (error) {
      if (alive() && current === searchId) feedback.textContent = error.message;
    }
  }
}
