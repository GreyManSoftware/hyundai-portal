// Thin fetch wrapper for /api. Emits 'unauthorized' (401) and 'service-error' (409/503/offline).

export const bus = new EventTarget();

export class ApiError extends Error {
  constructor(status, message, body) { super(message); this.status = status; this.body = body; }
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    const err = new ApiError(0, 'Cannot reach the portal service.');
    bus.dispatchEvent(new CustomEvent('service-error', { detail: err }));
    throw err;
  }
  if (res.status === 204) return null;
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const err = new ApiError(res.status, (data && data.error) || res.statusText || 'Request failed', data);
    if (res.status === 401 && !path.startsWith('/login')) bus.dispatchEvent(new Event('unauthorized'));
    if (res.status === 409 || res.status === 503) bus.dispatchEvent(new CustomEvent('service-error', { detail: err }));
    throw err;
  }
  return data;
}
