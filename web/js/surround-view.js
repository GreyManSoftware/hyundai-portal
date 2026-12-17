import { api } from './api.js';
import { entryFor, isActive, onCommands, runCommand, STATUS_LABEL } from './commands.js';
import { fisheyeViewer } from './fisheye.js';
import { aliveFn, confirmDialog, fmtDateTime, h, icon, onCleanup } from './util.js';
import { card } from './widgets.js';

const views = [
  ['front', 'Front'], ['right', 'Right'], ['rear', 'Rear'], ['left', 'Left'],
  ['top', 'Bird’s-eye'], ['composite', 'All cameras'],
];
const fisheyeViews = new Set(['front', 'right', 'rear', 'left']);
const cameraActions = ['surround_capture', 'surround_load'];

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
  const c = card('Camera captures', { actions: h('div', { class: 'surround-actions' }, capture, open) });
  const notice = h('p', { class: 'muted small', role: 'status' });
  const content = h('div', { class: 'surround-content' });
  c.body.append(file, notice, content);
  root.append(c.el);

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
    if (savedPhoto) {
      content.replaceChildren(
        savedPhoto,
        h('div', { class: 'surround-views' },
          h('button', { class: 'btn small', type: 'button', onclick: () => {
            releasePhoto();
            showCapture();
            open.focus();
          } }, 'Back to latest capture')));
      return;
    }
    if (!current) {
      content.replaceChildren(h('p', { class: 'muted' }, 'Take a capture or open a photo saved to your device from myHyundai.'));
      return;
    }
    const items = views.filter(([key]) => current.views[key]);
    if (!items.some(([key]) => key === selected)) selected = items[0]?.[0];
    if (!selected) {
      content.replaceChildren(h('p', { class: 'muted' }, 'No camera views are available for this capture.'));
      return;
    }
    const stage = h('div');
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
      if (fisheyeViews.has(key)) {
        viewer = fisheyeViewer(src, label, current.cameraFov?.[key]);
        stage.replaceChildren(viewer.el);
      } else {
        stage.replaceChildren(h('img', { class: 'surround-image', src, alt: `${label} camera capture` }));
      }
    }
    content.replaceChildren(
      h('p', { class: 'muted small' }, current.capturedAt ? `Taken ${fmtDateTime(current.capturedAt)}` : 'Capture time unavailable'),
      h('div', { class: 'surround-views', role: 'group', 'aria-label': 'Camera view' }, buttons), stage);
    renderView();
  }

  let read = 0;
  async function readCapture() {
    const id = ++read;
    try {
      const data = await api('/surround-view');
      if (alive() && id === read) {
        current = data.capture;
        showCapture();
      }
    } catch (error) {
      if (alive() && id === read) notice.textContent = error.message;
    } finally {
      if (alive() && id === read) c.ready();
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
      readCapture();
    }
  }

  onCommands(updateCommand);
  updateCommand();
  readCapture();
}
