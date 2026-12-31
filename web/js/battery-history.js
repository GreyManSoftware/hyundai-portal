import { api } from './api.js';
import { ACTION_LABEL } from './commands.js';
import { onStatus } from './store.js';
import { aliveFn, fmtDateTime, fmtTime, h, num, TZ } from './util.js';
import { card, pluggedIdle, themedChart } from './widgets.js';

const ranges = [[1, '24 hours'], [7, '7 days'], [30, '30 days']];
const dateTick = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });
// Leave gaps between widely spaced readings visible, including holidays.
const maxReportGap = 8 * 60 * 60 * 1000;

export const batteryHistoryLink = () => h('a', { class: 'link', href: '#/battery-history' }, 'Battery history');

export function batteryHistoryPage(root) {
  const alive = aliveFn();
  let days = 7, request = 0, lastReport = null;
  const highVoltage = historyCard({
    title: 'High-voltage battery',
    label: 'High-voltage battery level with charging and plugged-in idle periods',
    note: 'Highlights show saved checks. Unmarked periods may include unknown cable states or sessions between checks.',
    series: 'soc',
    build: socConfig,
    legend: h('div', { class: 'charge-history-legend muted small' },
      h('span', { class: 'soc' }, 'Battery level'),
      h('span', { class: 'charging' }, 'Charging'),
      h('span', { class: 'plugged-idle' }, 'Plugged in · Not charging')),
  });
  const aux = historyCard({
    title: '12 V battery',
    label: '12 V battery level, warning threshold and vehicle commands',
    note: 'Gaps show periods without readings. Triangles mark vehicle commands that can wake the car.',
    series: 'aux12v',
    build: auxConfig,
  });
  const controls = h('div', { class: 'seg', role: 'group', 'aria-label': 'Battery history range' },
    ranges.map(([range, label]) => h('button', {
      type: 'button', 'aria-pressed': String(days === range),
      onclick: () => {
        if (days === range) return;
        days = range;
        Array.from(controls.children).forEach((button, i) =>
          button.setAttribute('aria-pressed', String(ranges[i][0] === days)));
        load();
      },
    }, label)));
  root.append(h('div', { class: 'grid' },
    h('div', { class: 'toolbar span-12' }, controls), highVoltage.el, aux.el));
  function load() {
    const id = ++request;
    const current = () => alive() && id === request;
    highVoltage.load(days, current);
    aux.load(days, current);
  }

  onStatus((status) => {
    if (status?.fetchedAt && status.fetchedAt !== lastReport) {
      lastReport = status.fetchedAt;
      load();
    }
  });
  if (!request) load();
}

function historyCard({ title, label, note, series, build, legend }) {
  const history = card(title);
  history.el.classList.add('span-12');
  const noteId = `${series}-history-note`;
  const canvas = h('canvas', { role: 'img', 'aria-label': label, 'aria-describedby': noteId });
  const plot = h('div', { hidden: true }, legend, h('div', { class: 'chart-box' }, canvas));
  const status = h('p', { id: noteId, class: 'muted small', role: 'status' });
  history.body.append(plot, status);
  let chart = null;

  async function load(days, current) {
    history.loading();
    try {
      const data = await api(`/history/${series}?days=${days}`);
      if (!current()) return;
      if ((!data.points.length && !data.commands?.length) || !window.Chart) {
        plot.hidden = true;
        status.textContent = window.Chart ? 'No battery readings in this range.' : 'The chart could not load.';
      } else {
        plot.hidden = false;
        const config = (colors) => build(data, days, colors);
        if (chart) chart.set(config); else chart = themedChart(canvas, config);
        const cableUnknown = series === 'soc' && data.points.every(p => p.pluggedIn == null);
        status.textContent = cableUnknown ? 'No cable state recorded in this range. Charging is shown where reported.' : note;
      }
    } catch (error) {
      if (!current()) return;
      plot.hidden = true;
      status.textContent = `Could not load battery history. ${error.message}`;
    }
    history.ready();
  }
  return { el: history.el, load };
}

function timeAxis(data, days) {
  return {
    type: 'linear', min: Date.parse(data.from), max: Date.parse(data.to),
    grid: { display: false },
    ticks: { maxTicksLimit: 6, maxRotation: 0, includeBounds: false,
      callback: (v) => days === 1 ? fmtTime(v) : dateTick.format(v) },
  };
}

function socConfig(data, days, colors) {
  const points = data.points.map(p => ({
    x: Date.parse(p.t), y: p.soc,
    state: p.charging === true ? 'charging' : pluggedIdle(p) ? 'plugged' : null,
  }));
  const periods = [];
  for (const [i, point] of points.entries()) {
    if (!point.state) continue;
    const previous = points[i - 1];
    if (previous?.state === point.state && point.x - previous.x <= maxReportGap) {
      periods[periods.length - 1].end = point.x;
    } else {
      periods.push({ start: point.x, end: point.x, state: point.state });
    }
  }
  return {
    type: 'line',
    data: { datasets: [{
      data: points,
      borderColor: colors.accent,
      borderWidth: 2,
      pointRadius: days === 30 ? 1 : 2.5,
      pointBackgroundColor: colors.accent,
      spanGaps: maxReportGap,
    }] },
    plugins: [{
      id: 'chargingPeriods',
      beforeDatasetsDraw({ ctx, chartArea, scales: { x } }) {
        const { left, right, top, bottom } = chartArea;
        ctx.save();
        for (const period of periods) {
          ctx.fillStyle = period.state === 'charging' ? colors.ok : colors.plugged;
          const start = x.getPixelForValue(period.start);
          const end = x.getPixelForValue(period.end);
          const bandLeft = Math.max(left, Math.min(start, right - 4));
          const width = Math.min(right - bandLeft, Math.max(4, end - bandLeft));
          ctx.globalAlpha = 0.13;
          ctx.fillRect(bandLeft, top, width, bottom - top);
          ctx.globalAlpha = 1;
          ctx.fillRect(bandLeft, bottom - 3, width, 3);
        }
        ctx.restore();
      },
    }],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      parsing: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: {
          title: ([{ raw }]) => fmtDateTime(raw.x),
          label: ({ raw }) => {
            const level = raw.y == null ? 'Level unavailable' : num(raw.y) + '%';
            if (raw.state === 'charging') return level + ' · Charging';
            if (raw.state === 'plugged') return level + ' · Plugged in, not charging';
            return level;
          },
        } },
      },
      scales: {
        x: timeAxis(data, days),
        y: { min: 0, max: 100, grid: { color: colors.grid },
          ticks: { stepSize: 25, callback: (v) => `${v}%` } },
      },
    },
  };
}

function auxConfig(data, days, colors) {
  const points = data.points.flatMap((p) => {
    const point = { x: Date.parse(p.t), y: p.v };
    return p.gapBefore ? [{ x: point.x, y: null }, point] : [point];
  });
  const ymin = Math.max(0, data.points.reduce((min, p) => Math.min(min, p.v), 60) - 5);
  const commands = data.commands.map((c) => ({ x: Date.parse(c.t), y: ymin + 1, action: c.action }));
  const threshold = [data.from, data.to].map((t) => ({ x: Date.parse(t), y: data.warnBelow }));
  return {
    type: 'line',
    data: { datasets: [
      { label: '12 V %', data: points, borderColor: colors.accent, backgroundColor: colors.accent,
        pointRadius: 2, tension: 0.25, spanGaps: false },
      { label: `Warning (${data.warnBelow}%)`, data: threshold, borderColor: colors.warn,
        borderDash: [6, 6], pointRadius: 0, borderWidth: 1.5 },
      { type: 'scatter', label: 'Vehicle command', data: commands, pointStyle: 'triangle',
        pointRadius: 6, backgroundColor: colors.muted, borderColor: colors.muted },
    ] },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      parsing: false,
      plugins: {
        legend: { display: true, labels: { boxWidth: 12 } },
        tooltip: { callbacks: {
          title: ([{ raw }]) => fmtDateTime(raw.x),
          label: ({ raw }) => raw.action ? ` ${ACTION_LABEL[raw.action] || raw.action}` : ` ${num(raw.y)}%`,
        } },
      },
      scales: {
        x: timeAxis(data, days),
        y: { min: ymin, max: 100, grid: { color: colors.grid }, ticks: { callback: (v) => `${v}%` } },
      },
    },
  };
}
