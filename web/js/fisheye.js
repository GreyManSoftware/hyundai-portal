import { h } from './util.js';

const rad = (degrees) => degrees * Math.PI / 180;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// Convert each pixel's perspective ray to a sample from the equidistant fisheye.
function project(output, source, lensHalf, viewHalf, yaw, pitch) {
  const { width, height, data: pixels } = output;
  const { width: sw, height: sh, data: samples } = source;
  const focal = (Math.min(sw, sh) - 1) / (2 * lensHalf);
  const cx = (sw - 1) / 2, cy = (sh - 1) / 2;
  const tangent = Math.tan(viewHalf);
  const step = (2 * tangent) / width;
  const sinYaw = Math.sin(yaw), cosYaw = Math.cos(yaw);
  const sinPitch = Math.sin(pitch), cosPitch = Math.cos(pitch);
  let offset = 0;
  for (let row = 0; row < height; row++) {
    const y = ((height - 1) / 2 - row) * step;
    const ry = y * cosPitch + sinPitch;
    const z = cosPitch - y * sinPitch;
    for (let col = 0; col < width; col++, offset += 4) {
      const x = ((1 - width) / 2 + col) * step;
      const rx = x * cosYaw + z * sinYaw;
      const rz = z * cosYaw - x * sinYaw;
      const radius = Math.sqrt(rx * rx + ry * ry);
      const scale = radius > 0 ? focal * Math.atan2(radius, rz) / radius : 0;
      const u = clamp(cx + scale * rx, 0, sw - 1);
      const v = clamp(cy - scale * ry, 0, sh - 1);
      const left = Math.floor(u), top = Math.floor(v);
      const right = Math.min(left + 1, sw - 1), bottom = Math.min(top + 1, sh - 1);
      const a = (top * sw + left) * 4, b = (top * sw + right) * 4;
      const c = (bottom * sw + left) * 4, d = (bottom * sw + right) * 4;
      const dx = u - left, dy = v - top;
      for (let channel = 0; channel < 3; channel++) {
        const upper = samples[a + channel] * (1 - dx) + samples[b + channel] * dx;
        const lower = samples[c + channel] * (1 - dx) + samples[d + channel] * dx;
        pixels[offset + channel] = upper * (1 - dy) + lower * dy;
      }
      pixels[offset + 3] = 255;
    }
  }
}

export function fisheyeViewer(src, name, cameraFov) {
  // Older captures have no lens metadata. Use a wide lens estimate for those.
  const fov = Number.isFinite(cameraFov) && cameraFov > 0 && cameraFov <= 180 ? cameraFov : 150;
  const lensHalf = rad(fov / 2);
  const defaultHalf = rad(Math.min(68, fov * 0.55) / 2);
  const minHalf = defaultHalf * 0.45;
  let viewHalf = defaultHalf, yaw = 0, pitch = 0;
  let source = null, frame = 0, disposed = false, dragging = null;
  const raw = h('img', { class: 'surround-image', src, alt: `${name} camera capture` });
  const canvas = h('canvas', { class: 'fisheye-canvas', tabindex: 0, role: 'img',
    'aria-label': `${name} camera perspective. Use the arrow keys to pan, plus or minus to zoom, or Home to reset.` });
  const ctx = canvas.getContext('2d', { alpha: false });
  const viewport = h('div', { class: 'fisheye-viewport', hidden: true }, canvas);
  const zoomOut = h('button', { class: 'btn small', type: 'button', 'aria-label': 'Zoom out', onclick: () => zoom(1.2) }, '−');
  const zoomIn = h('button', { class: 'btn small', type: 'button', 'aria-label': 'Zoom in', onclick: () => zoom(1 / 1.2) }, '+');
  const tools = h('div', { class: 'fisheye-tools', hidden: true },
    h('span', { class: 'small muted' }, 'Drag to look around'),
    h('div', { class: 'surround-views', role: 'group', 'aria-label': 'Camera zoom' },
      zoomOut, zoomIn, h('button', { class: 'btn small', type: 'button', onclick: reset }, 'Reset view')));
  const el = h('div', { class: 'fisheye' }, raw, viewport, tools);
  const resize = new ResizeObserver(schedule);
  resize.observe(viewport);
  let output = null;

  function constrain(aspect) {
    const corner = Math.atan(Math.tan(viewHalf) * Math.hypot(1, aspect));
    const limit = Math.max(0, lensHalf - corner);
    const shift = Math.hypot(yaw, pitch);
    if (shift > limit) {
      yaw *= limit / shift;
      pitch *= limit / shift;
    }
  }

  function schedule() {
    if (!frame && source && !disposed) frame = requestAnimationFrame(draw);
  }

  function draw() {
    frame = 0;
    const cssWidth = viewport.clientWidth;
    if (!cssWidth) return;
    const aspect = viewport.clientHeight / cssWidth;
    const width = Math.min(dragging ? 440 : 800, Math.round(cssWidth * window.devicePixelRatio));
    const height = Math.max(1, Math.round(width * aspect));
    constrain(aspect);
    if (width !== output?.width || height !== output?.height) {
      canvas.width = width;
      canvas.height = height;
      output = ctx.createImageData(width, height);
    }
    project(output, source, lensHalf, viewHalf, yaw, pitch);
    ctx.putImageData(output, 0, 0);
    zoomIn.disabled = viewHalf <= minHalf;
    zoomOut.disabled = viewHalf >= defaultHalf;
  }

  function zoom(factor) {
    viewHalf = clamp(viewHalf * factor, minHalf, defaultHalf);
    schedule();
  }

  function reset() {
    yaw = pitch = 0;
    viewHalf = defaultHalf;
    schedule();
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (dragging || event.button !== 0) return;
    dragging = { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
    viewport.classList.add('is-dragging');
  });
  canvas.addEventListener('pointermove', (event) => {
    if (dragging?.id !== event.pointerId) return;
    const perPixel = 2 * viewHalf / viewport.clientWidth;
    yaw -= (event.clientX - dragging.x) * perPixel;
    pitch += (event.clientY - dragging.y) * perPixel;
    dragging.x = event.clientX;
    dragging.y = event.clientY;
    constrain(viewport.clientHeight / viewport.clientWidth);
    schedule();
  });
  canvas.addEventListener('lostpointercapture', (event) => {
    if (dragging?.id !== event.pointerId) return;
    dragging = null;
    viewport.classList.remove('is-dragging');
    schedule();
  });
  canvas.addEventListener('keydown', (event) => {
    const step = viewHalf / 5;
    switch (event.key) {
      case 'ArrowLeft': yaw -= step; break;
      case 'ArrowRight': yaw += step; break;
      case 'ArrowUp': pitch += step; break;
      case 'ArrowDown': pitch -= step; break;
      case '+': case '=': zoom(1 / 1.2); break;
      case '-': zoom(1.2); break;
      case 'Home': reset(); break;
      default: return;
    }
    event.preventDefault();
    schedule();
  });

  raw.decode().then(() => {
    if (disposed || !ctx) return;
    const original = document.createElement('canvas');
    original.width = raw.naturalWidth;
    original.height = raw.naturalHeight;
    const reader = original.getContext('2d');
    reader.drawImage(raw, 0, 0);
    source = reader.getImageData(0, 0, original.width, original.height);
    raw.hidden = true;
    viewport.hidden = tools.hidden = false;
    schedule();
  }).catch(() => { /* Keep the original image if perspective rendering is unavailable. */ });

  return { el, destroy() {
    disposed = true;
    resize.disconnect();
    cancelAnimationFrame(frame);
  } };
}
