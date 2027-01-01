import { api } from './api.js';
import { entryFor, isActive, onCommands, runCommand, STATUS_LABEL } from './commands.js';
import { fisheyeViewer } from './fisheye.js';
import { aliveFn, confirmDialog, h, icon, onCleanup, toast } from './util.js';
import { fmtCaptureDate, fmtCaptureTime } from './units.js';
import { card } from './widgets.js';

const views = [
  ['front', 'Front'], ['right', 'Right'], ['rear', 'Rear'], ['left', 'Left'],
  ['top', 'Bird’s-eye'], ['composite', 'All cameras'],
];
const fisheyeViews = new Set(['front', 'right', 'rear', 'left']);
const cameraActions = ['surround_capture', 'surround_load'];
const galleryPath = '/surround-view/gallery';
const pageSize = 6;

export function surroundViewPage(root) {
  const alive = aliveFn();
  let current = null, selected = null;
  let savedPhoto = null, photoRequest = 0;
  let viewer = null;
  const commandStates = new WeakMap();
  const capture = h('button', { class: 'btn primary', type: 'button', onclick: takeCapture },
    icon('surround-view'), 'Take capture');
  const file = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: openSavedPhoto });
  const open = h('button', { class: 'btn', type: 'button', onclick: () => file.click() }, 'Open saved photo');
  const c = card('Camera viewer', { actions: h('div', { class: 'surround-actions' }, capture, open) });
  const notice = h('p', { class: 'muted small', role: 'status' });
  const content = h('div', { class: 'surround-content' });
  c.body.append(file, notice, content);
  const count = h('span', { class: 'muted small', 'aria-live': 'polite' });
  const gallery = card('Capture gallery', { actions: count });
  const grid = h('div', { class: 'capture-grid' });
  const pager = h('div', { class: 'capture-pager' });
  const retention = h('select', { 'aria-label': 'Captures to keep', onchange: changeRetention },
    [0, 10, 25, 50, 100].map(n => h('option', { value: n }, n ? 'Latest ' + n : 'All captures')));
  gallery.body.append(grid, pager, h('label', { class: 'capture-keep small muted' }, 'Keep', retention));
  root.append(h('div', { class: 'surround-layout' }, c.el, gallery.el));
  let keep = 0, pageRequest = 0, read = 0;
  const markSelected = () => {
    for (const tile of grid.querySelectorAll('button')) {
      tile.setAttribute('aria-pressed', String(!savedPhoto && tile.dataset.id === current?.id));
    }
  };

  function releasePhoto() {
    photoRequest++;
    if (savedPhoto) {
      URL.revokeObjectURL(savedPhoto.src);
      savedPhoto = null;
    }
  }
  onCleanup(releasePhoto);
  onCleanup(releaseViewer);

  function releaseViewer() {
    viewer?.destroy();
    viewer = null;
  }

  async function openSavedPhoto() {
    const selectedFile = file.files[0];
    file.value = '';
    if (!selectedFile) return;
    const id = ++photoRequest;
    const photo = h('img', { class: 'surround-image', alt: 'Saved Surround View photo',
      src: URL.createObjectURL(selectedFile) });
    try {
      await photo.decode();
    } catch {
      URL.revokeObjectURL(photo.src);
      if (alive() && id === photoRequest) {
        notice.textContent = 'This image could not be opened. Choose a JPEG or PNG saved from myHyundai.';
      }
      return;
    }
    if (!alive() || id !== photoRequest) {
      URL.revokeObjectURL(photo.src);
      return;
    }
    releasePhoto();
    savedPhoto = photo;
    notice.textContent = '';
    showCapture();
  }

  async function takeCapture() {
    const allowed = await confirmDialog({
      title: 'Take a Surround View capture?',
      body: 'This can wake the car. Confirm it is parked and you’re allowed to photograph the area.',
      confirmLabel: 'Take capture',
    });
    if (allowed && alive()) runCommand('surround_capture', { acknowledgedWarning: true });
  }

  function showCapture() {
    releaseViewer();
    markSelected();
    if (savedPhoto) {
      content.replaceChildren(
        savedPhoto,
        h('div', { class: 'surround-views' },
          h('button', { class: 'btn small', type: 'button', onclick: () => {
            releasePhoto();
            showCapture();
            open.focus();
          } }, 'Back to camera viewer')));
      return;
    }
    if (!current) {
      content.replaceChildren(h('p', { class: 'muted' }, 'Take a capture to start your gallery. Photos opened from your device stay on your device.'));
      return;
    }
    const items = views.filter(([key]) => current.views[key]);
    if (!items.some(([key]) => key === selected)) selected = items[0]?.[0];
    if (!selected) {
      content.replaceChildren(h('p', { class: 'muted' }, 'No camera views are available for this capture.'));
      return;
    }
    const stage = h('div');
    const download = h('a', { class: 'btn small' }, 'Download view');
    const remove = h('button', { class: 'btn small capture-delete', type: 'button',
      onclick: () => deleteCapture(current) }, icon('trash'), 'Delete capture');
    const buttons = items.map(([viewKey, name]) => h('button', {
      class: 'btn small', type: 'button', 'aria-pressed': String(viewKey === selected),
      onclick: () => {
        if (selected === viewKey) return;
        selected = viewKey;
        buttons.forEach((item, i) => item.setAttribute('aria-pressed', String(items[i][0] === selected)));
        renderView();
      },
    }, name));

    function renderView() {
      releaseViewer();
      const [key, label] = items.find(([key]) => key === selected);
      const src = `data:image/jpeg;base64,${current.views[key]}`;
      download.href = src;
      download.download = `surround-${current.id}-${key}.jpg`;
      download.title = 'Download the original ' + label.toLowerCase() + ' image';
      if (fisheyeViews.has(key)) {
        viewer = fisheyeViewer(src, label, current.cameraFov?.[key]);
        stage.replaceChildren(viewer.el);
      } else {
        stage.replaceChildren(h('img', { class: 'surround-image', src, alt: `${label} camera capture` }));
      }
    }
    content.replaceChildren(
      h('p', { class: 'muted small' }, current.capturedAt ? 'Taken ' + fmtCaptureTime(current.capturedAt)
        : 'Saved ' + fmtCaptureTime(current.savedAt)),
      h('div', { class: 'surround-views', role: 'group', 'aria-label': 'Camera view' }, buttons), stage,
      h('div', { class: 'capture-tools' }, download, remove));
    renderView();
  }

  async function readCapture(item, focus = false) {
    const id = ++read;
    content.setAttribute('aria-busy', 'true');
    try {
      const data = await api(galleryPath + '/' + encodeURIComponent(item.id));
      if (alive() && id === read) {
        current = { ...data.capture, savedAt: item.savedAt };
        showCapture();
        if (focus) {
          content.tabIndex = -1;
          content.focus({ preventScroll: true });
          content.scrollIntoView({ block: 'nearest' });
        }
      }
    } catch (error) {
      if (alive() && id === read) {
        notice.textContent = error.message;
        if (error.status === 404 && focus) loadGallery();
      }
    } finally {
      if (alive() && id === read) {
        content.removeAttribute('aria-busy');
        c.ready();
      }
    }
  }

  async function loadGallery(offset = 0) {
    const request = ++pageRequest;
    try {
      const page = await api(`${galleryPath}?offset=${offset}&limit=${pageSize}`);
      if (!alive() || request !== pageRequest) return;
      if (!page.items.length && offset) return loadGallery();
      keep = page.keep;
      retention.value = String(keep);
      count.textContent = page.total === 1 ? '1 capture' : page.total + ' captures';
      grid.replaceChildren(...page.items.map((item, i) => {
        const time = item.capturedAt || item.savedAt;
        return h('button', { class: 'capture-tile', type: 'button', dataset: { id: item.id },
          onclick: () => {
            releasePhoto();
            readCapture(item, true);
          } },
        item.preview ? h('img', { src: 'data:image/jpeg;base64,' + item.preview, alt: '' }) : icon('surround-view'),
        !offset && !i && h('span', { class: 'capture-latest' }, 'Latest'),
        h('time', { datetime: time, title: fmtCaptureTime(time) },
          h('strong', null, (item.capturedAt ? '' : 'Saved ') + fmtCaptureTime(time, true)),
          h('span', { class: 'muted' }, fmtCaptureDate(time))));
      }));
      markSelected();
      pager.hidden = page.total <= pageSize;
      pager.replaceChildren(
        h('button', { class: 'btn small', disabled: !offset, onclick: () => loadGallery(offset - pageSize) }, 'Newer'),
        h('span', { class: 'muted small' }, `${offset + 1}–${offset + page.items.length} of ${page.total}`),
        h('button', { class: 'btn small', disabled: offset + pageSize >= page.total,
          onclick: () => loadGallery(offset + pageSize) }, 'Older'));
      if (!page.total) {
        ++read;
        current = null;
        content.removeAttribute('aria-busy');
        grid.append(h('p', { class: 'small muted' }, 'Your saved captures will appear here.'));
        showCapture();
        c.ready();
      } else if (!offset) {
        readCapture(page.items[0]);
      }
    } catch (error) {
      if (!alive() || request !== pageRequest) return;
      grid.replaceChildren(h('p', { class: 'small muted' }, error.message),
        h('button', { class: 'btn small', onclick: () => loadGallery() }, 'Retry'));
      c.ready();
    } finally {
      if (alive() && request === pageRequest) gallery.ready();
    }
  }

  async function deleteCapture(photo) {
    const ok = await confirmDialog({ title: 'Delete this capture?',
      body: 'This permanently removes all camera views for ' + fmtCaptureTime(photo.capturedAt || photo.savedAt) +
        ' from the portal.', confirmLabel: 'Delete capture' });
    if (!ok || !alive()) return;
    try {
      await api(galleryPath + '/' + encodeURIComponent(photo.id), { method: 'DELETE' });
      if (!alive()) return;
      if (current?.id === photo.id) {
        ++read;
        current = null;
        showCapture();
      }
      loadGallery();
    } catch (error) {
      if (alive()) toast(error.message, 'error');
    }
  }

  async function changeRetention() {
    const next = Number(retention.value);
    retention.value = String(keep);
    if (next && !await confirmDialog({ title: 'Keep the latest ' + next + ' captures?',
      body: 'The portal will permanently delete older captures now and as new ones arrive.',
      confirmLabel: 'Keep latest ' + next })) return;
    if (!alive()) return;
    retention.disabled = true;
    try {
      await api('/surround-view/retention', { method: 'PUT', body: { keep: next } });
      if (alive()) await loadGallery();
    } catch (error) {
      if (alive()) toast(error.message, 'error');
    } finally {
      retention.disabled = false;
    }
  }

  function updateCommand() {
    const entries = cameraActions.map(entryFor).filter(Boolean);
    const active = entries.find((entry) => isActive(entry.status));
    capture.disabled = Boolean(active);
    const changed = entries.filter((entry) => commandStates.get(entry) !== entry.status);
    for (const entry of changed) commandStates.set(entry, entry.status);
    const entry = active || changed[0];
    if (entry) notice.textContent = entry.message || STATUS_LABEL[entry.status];
    if (changed.some((item) => item.status === 'confirmed')) {
      if (entry?.action === 'surround_capture') releasePhoto();
      loadGallery();
    }
  }

  onCommands(updateCommand);
  updateCommand();
  if (!pageRequest) loadGallery();
}
