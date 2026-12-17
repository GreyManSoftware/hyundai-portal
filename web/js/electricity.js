import { h, num, DASH } from './util.js';

let rate = null, capacity = null;
const gbp = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });

export function setElectricity(settings) {
  rate = settings.ratePence ?? null;
  capacity = settings.capacityKwh ?? null;
}

export const currentRate = () => rate;
export function cost(kwh, pence = rate) {
  if (kwh == null || pence == null) return DASH;
  const value = kwh * pence / 100;
  return value > 0 && value < 0.005 ? '<£0.01' : gbp.format(Number(value.toFixed(10)));
}

export function rateLink() {
  return h('a', { class: 'link rate-link', href: '#/settings/electricity' },
    rate == null ? 'Set electricity rate' : rate + 'p/kWh');
}

export function chargeEstimate(soc, target, pence = rate) {
  if (soc == null || target == null || !capacity) return DASH;
  const kwh = Math.max(0, target - soc) * capacity / 100;
  if (!kwh) return 'Target reached';
  return num(kwh, 1) + ' kWh' + (pence == null ? '' : ' · ' + cost(kwh, pence));
}

// A local what-if calculation. This component has no command or settings API.
export function chargeCalculator() {
  const target = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 100, required: true, value: 100 });
  const price = h('input', { type: 'number', inputmode: 'decimal', min: 0, max: 1000, step: 'any', required: true, value: rate });
  const result = h('output', { class: 'charge-result' });
  let soc;
  function paint() {
    result.textContent = soc == null ? 'Waiting for a battery reading' :
      !target.validity.valid ? 'Enter a target from 1 to 100%' :
      !price.validity.valid ? 'Enter a unit price in pence' :
      chargeEstimate(soc, target.valueAsNumber, price.valueAsNumber);
  }
  const el = h('div', { class: 'charge-calc', oninput: paint },
    h('h3', { class: 'sub' }, 'Cost to charge'),
    h('div', { class: 'charge-fields' }, h('label', null, 'Target (%)', target), h('label', null, 'Pence per kWh', price)),
    result, h('p', { class: 'muted small' }, 'From your current battery level, excluding charger losses. This won’t change your settings or the car.'));
  return { el, update(value) { soc = value; paint(); } };
}
