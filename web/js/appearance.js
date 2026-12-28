import { api } from './api.js';
import { onStatus, refreshStatus } from './store.js';
import { h, toast } from './util.js';
import { card } from './widgets.js';

const nPaints = {
  SFB: 'Performance Blue', XGE: 'Performance Blue Matte', A2B: 'Abyss Black Pearl',
  CSG: 'Cyber Grey Metallic', NET: 'Ecotronic Grey Matte', PE2: 'Ecotronic Grey Pearl',
  SOP: 'Soultronic Orange Pearl', SAW: 'Atlas White', WAM: 'Atlas White Matte',
};
const paintSlot = /(\/[a-zA-Z0-9]{1,5}_)[A-Za-z0-9]{2,5}(_[A-Za-z0-9]{1,5}\.png)$/;

function describe(vehicle) {
  const a = vehicle.appearance || {};
  const model = a.factoryModel || vehicle.model || '';
  const name = a.trim && !model.toLowerCase().endsWith(a.trim.toLowerCase()) ? model + ' ' + a.trim : model;
  const isN = name.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^HYUNDAI/, '') === 'IONIQ5N';
  const paint = a.paintOverride || a.paintCode;
  const label = isN && nPaints[paint] ? nPaints[paint] + ' (' + paint + ')' : paint;
  return { name, isN, paint, label };
}

// Do not keep a previous vehicle's photo visible while loading a new one.
export function vehiclePicture() {
  const el = h('div', { class: 'hero-car' });
  let current;
  function update(vehicle, fallback) {
    const { name, paint, label } = describe(vehicle);
    const a = vehicle.appearance || {};
    const urls = [a.imageUrl, ...(a.alternateUrls || [])].filter(Boolean);
    const key = JSON.stringify([vehicle.id, name, paint, urls, a.illustrationUrl]);
    if (key === current) return;
    current = key;
    const image = h('img', { referrerpolicy: 'no-referrer', decoding: 'async',
      alt: [name || 'Hyundai', label].filter(Boolean).join(' · ') });
    el.replaceChildren(image);
    function next() {
      if (key !== current) return;
      if (urls.length) {
        image.src = urls.shift();
        return;
      }
      if (a.illustrationUrl && image.className !== 'illustration') {
        image.className = 'illustration';
        image.alt = (name || 'Hyundai') + ' · Model example';
        image.src = a.illustrationUrl;
        el.append(h('span', { class: 'model-caption' }, 'Model example'));
        fallback?.('Example from Hyundai UK. Year, trim and colour may differ.');
        return;
      }
      image.onerror = null;
      el.replaceChildren(image);
      image.alt = '';
      image.className = 'generic';
      image.src = 'vehicle.svg';
      fallback?.('No matching picture available. Showing a generic illustration.');
    }
    image.onerror = next;
    next();
  }
  return { el, update };
}

export function appearanceCard() {
  const c = card('Vehicle image');
  const picture = vehiclePicture();
  c.body.append('Waiting for a vehicle report.');
  let previous;
  onStatus(s => {
    const v = s?.vehicle;
    if (!v) { previous = null; c.body.replaceChildren('Waiting for a vehicle report.'); return; }
    const a = v.appearance || {};
    const signature = JSON.stringify([v.id, v.model, a]);
    if (previous === signature) return;
    previous = signature;
    const { name, isN, label } = describe(v);
    const info = h('div', { class: 'paint-info' }, h('h3', null, name || v.name || 'My car'));
    const note = h('p', { class: 'muted small', role: 'status' });
    const description = a.paintOverride ? 'Saved colour' : 'From Hyundai';
    info.append(h('p', null, label ? description + ' · ' + label : 'No paint code reported'));
    picture.update(v, message => { note.textContent = message; });
    const paintUrl = [a.imageUrl, ...(a.alternateUrls || [])].find(url => paintSlot.test(url));
    if (paintUrl || a.paintOverride) {
      const field = isN
        ? h('select', null, h('option', { value: '' }, 'Automatic'),
          Object.entries(nPaints).map(([code, text]) => h('option', { value: code }, text)))
        : h('input', { type: 'text', maxlength: 5, pattern: '[A-Za-z0-9]{2,5}', autocomplete: 'off',
          placeholder: 'Automatic', autocapitalize: 'characters' });
      field.value = a.paintOverride || '';
      const submit = h('button', { type: 'submit', class: 'btn small primary' }, 'Save');
      const message = isN ? 'Choose Automatic to use Hyundai’s paint colour.' :
        'Leave blank for automatic colour or enter the exterior paint code.';
      const form = h('form', { class: 'paint-form', onsubmit: async event => {
        event.preventDefault();
        const paintCode = field.value.trim().toUpperCase() || null;
        field.disabled = submit.disabled = true;
        try {
          if (paintCode) {
            const test = new Image();
            test.referrerPolicy = 'no-referrer';
            if (!paintUrl) throw new Error('Select Automatic to restore the factory image.');
            test.src = paintUrl.replace(paintSlot, (_, prefix, suffix) => prefix + paintCode + suffix);
            try { await test.decode(); } catch { throw new Error('No image available for that paint code. Your choice is unchanged.'); }
          }
          await api('/settings/paint', { method: 'PUT', body: { vehicleId: v.id, paintCode } });
          await refreshStatus();
          toast('Vehicle image saved', 'ok');
        } catch (error) { toast(error.message, 'error'); }
        finally { field.disabled = submit.disabled = false; }
      } }, h('label', null, isN ? 'Paint colour' : 'Paint code', field), submit);
      info.append(form, h('p', { class: 'muted small' }, message));
    }
    info.append(note);
    c.body.replaceChildren(picture.el, info);
    c.body.classList.add('paint-preview');
  });
  c.ready();
  return c.el;
}
