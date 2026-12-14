// V2 API client — Frontend_Architecture.md §2: typed-shape request/response
// handling in one place, replacing the current system's per-call `fetch`
// with an ad-hoc `.then(res => res.json())` pattern (the direct root cause
// of a real found bug: getAuditLogs() never checked res.ok and silently
// mis-parsed a 403 error body as if it were data).
const BASE = '/api';

function getToken() {
  return localStorage.getItem('gurmad_v2_token');
}

// Account security — the server answers 403 PASSWORD_CHANGE_REQUIRED /
// TWO_FACTOR_REQUIRED (gated account) or 401 SESSION_REVOKED (this
// device was signed out remotely). AuthContext listens for this event
// and reacts once, app-wide, instead of every page handling it.
export const AUTH_GATE_EVENT = 'gurmad:auth-gate';
const GATE_CODES = ['PASSWORD_CHANGE_REQUIRED', 'TWO_FACTOR_REQUIRED', 'SESSION_REVOKED'];
function notifyAuthGate(code) {
  if (!GATE_CODES.includes(code)) return;
  try { window.dispatchEvent(new CustomEvent(AUTH_GATE_EVENT, { detail: { code } })); } catch { /* non-browser */ }
}

async function request(path, options = {}) {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });

  let body = null;
  try { body = await res.json(); } catch { /* no body */ }

  if (!res.ok) {
    // Two backends, two error shapes: the reference T2.8-F backend returns
    // { error: "string" }; the V2 domain backends (Zones, Customers, ...)
    // return { error: { message, code } }. Found as a real bug during
    // Phase 3 Module 2 QA — an unhandled object was passed straight to
    // Error(), rendering as the literal text "[object Object]" in every
    // toast/inline error sourced from a V2 backend.
    const errBody = body && body.error;
    const message = (errBody && typeof errBody === 'object' ? errBody.message : errBody) || `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    err.code = errBody && typeof errBody === 'object' ? errBody.code : undefined;
    err.reasons = errBody && typeof errBody === 'object' ? errBody.reasons : undefined;
    notifyAuthGate(err.code);
    throw err;
  }
  return body;
}

// File uploads (Module 7 — Cashout attachments): no Content-Type header set
// explicitly — the browser sets multipart/form-data with the correct
// boundary itself; setting it manually breaks the boundary. Same
// auth/error-shape handling as every other request.
async function uploadFile(path, formData, extraHeaders = {}) {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { ...extraHeaders, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: formData,
  });
  let body = null;
  try { body = await res.json(); } catch { /* no body */ }
  if (!res.ok) {
    const errBody = body && body.error;
    const message = (errBody && typeof errBody === 'object' ? errBody.message : errBody) || `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    err.code = errBody && typeof errBody === 'object' ? errBody.code : undefined;
    notifyAuthGate(err.code);
    throw err;
  }
  return body;
}

// Authorized binary fetch (signed documents, receipts) — never a plain
// <a href> to a static path (Module 7's document-security requirement).
// Returns an object URL the caller must revoke when done.
async function fetchAuthorizedFileUrl(path) {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error(`Failed to load file (${res.status})`);
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

// Triggers a browser save-as for an authorized binary response (e.g. a
// generated .docx) — never a plain <a href> to a static path, since every
// V2 document download requires the same auth check as viewing it.
async function downloadAuthorizedFile(path, filename) {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try { const body = await res.json(); message = (body?.error?.message || body?.error) || message; } catch { /* no body */ }
    throw new Error(message);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const apiClient = {
  get: (path) => request(path),
  post: (path, data, headers) => request(path, { method: 'POST', body: JSON.stringify(data), ...(headers ? { headers } : {}) }),
  put: (path, data) => request(path, { method: 'PUT', body: JSON.stringify(data) }),
  del: (path, data) => request(path, { method: 'DELETE', ...(data ? { body: JSON.stringify(data) } : {}) }),
  uploadFile,
  fetchAuthorizedFileUrl,
  downloadAuthorizedFile,
  setToken: (token) => localStorage.setItem('gurmad_v2_token', token),
  clearToken: () => localStorage.removeItem('gurmad_v2_token'),
  getToken,
};
