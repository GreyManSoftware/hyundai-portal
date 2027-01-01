import { api } from './api.js';
import { ACTION_LABEL } from './commands.js';
import { onStatus } from './store.js';
import { aliveFn, fmtDateTime, fmtTime, h, icon, num, TZ } from './util.js';
import { card, pluggedIdle, themedChart } from './widgets.js';

const hour = 3600000;
const day = 24 * hour;
const historyDays = 30;
const ranges = [[hour, '1h'], [6 * hour, '6h'], [day, '24h'], [7 * day, '7d'], [historyDays * day, '30d']];
const dateTick = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });
// Leave gaps between widely spaced readings visible, including holidays.
const maxReportGap = 8 * 60 * 60 * 1000;

export const batteryHistoryLink = () => h('a', { class: 'link', href: '#/battery-history' }, 'Battery history');

export function batteryHistoryPage(root) {
  const alive = aliveFn();
  let request = 0, lastReport = null;
  let latest = 0, end = 0, span = 7 * day;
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
  const charts = [highVoltage, aux];
  const controls = h('div', { class: 'seg', role: 'group', 'aria-label': 'Battery history range' },
    ranges.map(([range, label]) => h('button', {
      type: 'button', 'aria-pressed': String(span === range),
      onclick: () => show(end === latest ? latest : end + (range - span) / 2, range),
    }, label)));
  const earlier = stepButton('Earlier', 'chevL', -1);
  const later = stepButton('Later', 'chevR', 1);
  const reset = h('button', { type: 'button', class: 'btn small', onclick: () => show(latest) }, 'Latest');
  const dates = h('span', { class: 'history-dates', role: 'status' });
  const toolbar = h('div', { class: 'history-toolbar span-12', hidden: true }, controls,
    h('div', { class: 'history-nav' }, earlier, dates, later, reset));
  root.append(h('div', { class: 'grid' }, toolbar, highVoltage.el, aux.el));
  for (const chart of charts) {
    enableSelection(chart.canvas, (start, finish) => {
      const width = Math.min(historyDays * day, Math.max(hour, finish - start));
      show((start + finish + width) / 2, width);
    });
  }

  function stepButton(label, symbol, direction) {
    return h('button', { type: 'button', class: 'icon-btn', 'aria-label': label, title: label,
      onclick: () => show(end + direction * span) }, icon(symbol));
  }

  function show(until, width = span) {
    span = width;
    const firstEnd = latest - historyDays * day + span;
    end = Math.max(firstEnd, Math.min(latest, until));
    earlier.disabled = end === firstEnd;
    later.disabled = reset.disabled = end === latest;
    dates.textContent = fmtDateTime(end - span) + ' – ' + fmtDateTime(end);
    Array.from(controls.children).forEach((button, i) =>
      button.setAttribute('aria-pressed', String(ranges[i][0] === span)));
    for (const chart of charts) chart.draw({ min: end - span, max: end });
  }

  // Load once per report. Both graphs share the same clock and zoom without another request.
  async function load() {
    const id = ++request;
    const current = () => alive() && id === request;
    const results = await Promise.all(charts.map(chart => chart.load(current)));
    if (!current()) return;
    const until = results.find(Boolean);
    toolbar.hidden = !until;
    if (!until) return;
    const following = end === latest;
    latest = Date.parse(until);
    show(following ? latest : end);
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
  const hint = h('p', { class: 'history-hint muted small' });
  const plot = h('div', { hidden: true }, legend, h('div', { class: 'chart-box' }, canvas), hint);
  const status = h('p', { id: noteId, class: 'muted small', role: 'status' });
  history.body.append(plot, status);
  let chart = null, data = null;

  async function load(current) {
    history.loading();
    try {
      const result = await api(`/history/${series}?days=${historyDays}`);
      if (!current()) return;
      data = result;
      if ((!data.points.length && !data.commands?.length) || !window.Chart) {
        plot.hidden = true;
        status.textContent = window.Chart ? 'No battery readings in this range.' : 'The chart could not load.';
      } else {
        plot.hidden = false;
      }
    } catch (error) {
      if (!current()) return;
      plot.hidden = true;
      status.textContent = `Could not load battery history. ${error.message}`;
    }
    history.ready();
    return plot.hidden ? null : data.to;
  }
  function draw(view) {
    if (plot.hidden || !data) return;
    hint.textContent = view.max - view.min <= hour
      ? 'Choose a wider range to zoom out.' : 'Drag across either graph to zoom in on both.';
    const config = colors => build(data, view, colors);
    if (chart) chart.set(config); else chart = themedChart(canvas, config);
    const visible = p => Date.parse(p.t) >= view.min && Date.parse(p.t) <= view.max;
    const samples = data.points.filter(visible);
    if (!samples.length && !data.commands?.some(visible)) {
      status.textContent = 'No readings in this window. Choose a wider range or move to another time.';
    } else if (series === 'soc' && samples.every(p => p.pluggedIn == null)) {
      status.textContent = 'No cable state recorded in this range. Charging is shown where reported.';
    } else {
      status.textContent = note;
    }
  }
  return { el: history.el, canvas, load, draw };
}

function enableSelection(canvas, zoom) {
  const selection = h('div', { class: 'history-selection', hidden: true });
  canvas.after(selection);
  let drag = null;
  function cancel() {
    drag = null;
    selection.hidden = true;
  }
  const position = event => event.clientX - canvas.getBoundingClientRect().left;
  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return cancel();
    const chart = window.Chart?.getChart(canvas);
    if (!chart || chart.scales.x.max - chart.scales.x.min <= hour) return;
    const { left, right, top, bottom } = chart.chartArea;
    const start = position(event), y = event.clientY - canvas.getBoundingClientRect().top;
    if (start < left || start > right || y < top || y > bottom) return;
    canvas.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, start, left, right, scale: chart.scales.x };
    selection.style.top = top + 'px';
    selection.style.height = bottom - top + 'px';
  });
  function bounds(event) {
    const x = Math.max(drag.left, Math.min(drag.right, position(event)));
    return [Math.min(drag.start, x), Math.max(drag.start, x)];
  }
  canvas.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    const [a, b] = bounds(event);
    selection.hidden = b - a < 8;
    selection.style.left = a + 'px';
    selection.style.width = b - a + 'px';
  });
  canvas.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    const [a, b] = bounds(event);
    const { scale } = drag;
    cancel();
    if (b - a >= 8) zoom(scale.getValueForPixel(a), scale.getValueForPixel(b));
  });
  canvas.addEventListener('lostpointercapture', cancel);
  canvas.addEventListener('pointercancel', cancel);
}

function timeAxis({ min, max }) {
  const showDate = dateTick.format(min) !== dateTick.format(max);
  return {
    type: 'linear', min, max,
    // Chart.js would otherwise round Unix milliseconds to arbitrary minutes.
    afterBuildTicks(scale) {
      const capacity = Math.max(3, Math.min(16, Math.floor(scale.width / 56)));
      const steps = [5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 4320, 7200, 10080, 14400, 21600];
      const step = steps.find(minutes => minutes * 60000 >= (max - min) / capacity) * 60000;
      const ticks = [];
      for (let value = Math.ceil(min / step) * step; value <= max; value += step) ticks.push({ value });
      scale.ticks = ticks;
    },
    grid: { color: 'rgba(128, 144, 166, 0.12)' },
    ticks: { maxRotation: 0, autoSkip: false,
      callback: v => showDate ? [fmtTime(v), dateTick.format(v)] : fmtTime(v) },
  };
}

function socConfig(data, view, colors) {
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
      pointRadius: view.max - view.min > 7 * day ? 1 : 2.5,
      pointBackgroundColor: colors.accent,
      spanGaps: maxReportGap,
    }] },
    plugins: [{
      id: 'chargingPeriods',
      beforeDatasetsDraw({ ctx, chartArea, scales: { x } }) {
        const { left, right, top, bottom } = chartArea;
        ctx.save();
        for (const period of periods) {
          if (period.end < view.min || period.start > view.max) continue;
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
      animation: false,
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
        x: timeAxis(view),
        y: { min: 0, max: 100, grid: { color: colors.grid },
          ticks: { stepSize: 25, callback: (v) => `${v}%` } },
      },
    },
  };
}

function auxConfig(data, view, colors) {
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
      animation: false,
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
        x: timeAxis(view),
        y: { min: ymin, max: 100, grid: { color: colors.grid }, ticks: { callback: (v) => `${v}%` } },
      },
    },
  };
}
