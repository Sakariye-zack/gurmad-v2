// Field Collector Mobile — Implementation Spec §8/§9. IndexedDB-backed local
// store for exactly two categories of data (nothing else, per the locked
// allow-list): the offline action queue, and the cached Assignments
// response. Every stored value is encrypted (collectorCrypto.js) before
// being written; nothing here ever persists plaintext protected data.

import { encryptValue, decryptValue, encryptRecovery, decryptRecovery, hasRecoveryKey } from './collectorCrypto.js';

// Collector money (security review P1-2). Each queue row also carries a
// small PLAINTEXT `meta` { kind: 'payment' | 'visit', owner: <user id>,
// settled } — no amounts, no customer data — so a payment the server has not
// yet acknowledged is NEVER deleted, even when its encrypted body cannot be
// read (another user's session key): purge, orphan clean-up and dismissal
// all keep unsettled payment rows. Payment rows also carry `recovery`: the
// body encrypted with the user's server-derived recovery key, which lets
// the SAME user read them again after a fresh sign-in.
// A payment is settled once the server answered for it: recorded
// (accepted / already applied) or rejected AND kept server side
// (`unapplied` acknowledgement).
export function isSettledPayment(e) {
  if (!e || e.action_type !== 'payment.record') return true;
  if (e.sync_state !== 'synced_terminal') return false;
  if (e.last_outcome === 'accepted' || e.last_outcome === 'already_applied') return true;
  return !!e.unapplied;
}
// A customer registration (phase 5) is data the collector typed in the field:
// like a payment it is never deleted before the server answered for it
// (accepted, or refused with a terminal outcome he has been shown).
const CUSTOMER_TERMINAL = new Set(['accepted', 'already_applied', 'rejected_invalid_state']);
export function isSettledCustomer(e) {
  if (!e || e.action_type !== 'customer.register') return true;
  return e.sync_state === 'synced_terminal' && CUSTOMER_TERMINAL.has(e.last_outcome);
}
const KEPT_KINDS = ['payment', 'customer'];
function metaFor(plain) {
  const payment = plain.action_type === 'payment.record';
  const customer = plain.action_type === 'customer.register';
  return {
    kind: payment ? 'payment' : customer ? 'customer' : 'visit',
    owner: plain.owner_id ?? null,
    settled: payment ? isSettledPayment(plain) : customer ? isSettledCustomer(plain) : true,
  };
}
const keepsRow = (row) => row.meta && KEPT_KINDS.includes(row.meta.kind) && !row.meta.settled;

async function rowFor(plain, previous) {
  const meta = metaFor(plain);
  let recovery = previous ? previous.recovery || null : null;
  if (KEPT_KINDS.includes(meta.kind) && hasRecoveryKey()) recovery = await encryptRecovery(plain);
  return { action_uuid: plain.action_uuid, encrypted: await encryptValue(plain), meta, recovery };
}
async function readRow(action_uuid) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readonly');
    const req = tx.objectStore(QUEUE_STORE).get(action_uuid);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
async function readAllRows() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readonly');
    const req = tx.objectStore(QUEUE_STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
// All crypto happens BEFORE the write transaction opens (an IndexedDB
// transaction must not wait on other async work).
async function putRow(row) {
  return withStore(QUEUE_STORE, 'readwrite', (store) => { store.put(row); });
}

const DB_NAME = 'gurmad-collector-mobile';
const DB_VERSION = 1;
const QUEUE_STORE = 'queue';
const CACHE_STORE = 'cache'; // single row, key 'assignments'

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        db.createObjectStore(QUEUE_STORE, { keyPath: 'action_uuid' });
      }
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(storeName, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const result = fn(store);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
  });
}

// ---------- Queue ----------

// entry: { action_uuid, action_type, captured_at, batch_id, customer_id,
//          task_id, status, reason, note, lat, lng, photo_blob_ref,
//          sync_state, last_outcome } — or a 'payment.record' entry (see
//          useSyncQueue queuePayment).
export async function addQueueEntry(entry) {
  await putRow(await rowFor(entry, null));
}

async function patchEntry(action_uuid, mutate) {
  const row = await readRow(action_uuid);
  if (!row) return null;
  const plain = await decryptValue(row.encrypted);
  if (!plain) return null; // orphaned — nothing to update
  mutate(plain);
  await putRow(await rowFor(plain, row));
  return plain;
}

export async function updateQueueEntryOutcome(action_uuid, sync_state, last_outcome) {
  return patchEntry(action_uuid, (plain) => { plain.sync_state = sync_state; plain.last_outcome = last_outcome; });
}

// Never removes an unsettled payment (the caller is expected to check too;
// this is the last line of defence).
export async function removeQueueEntry(action_uuid) {
  const row = await readRow(action_uuid);
  if (row && keepsRow(row)) return false;
  await withStore(QUEUE_STORE, 'readwrite', (store) => store.delete(action_uuid));
  return true;
}

// Generic field-patch (photo_state, outcome fields, unapplied ack, ...).
export async function updateQueueEntryFields(action_uuid, patch) {
  return patchEntry(action_uuid, (plain) => Object.assign(plain, patch));
}

// Returns { entries: [...decrypted], orphanedCount, orphanedPayments } — an
// orphaned row (undecryptable under the current key) is never silently
// deleted; it is reported so the UI can surface the §9-required recovery
// prompt. orphanedPayments: unsettled payment rows that cannot be read now
// ({ owner } each) — they are kept until their owner signs in again.
export async function getAllQueueEntries() {
  const rows = await readAllRows();
  const entries = [];
  const orphanedPayments = [];
  let orphanedCount = 0;
  for (const row of rows) {
    const plain = await decryptValue(row.encrypted);
    if (plain) entries.push(plain);
    else {
      // A SETTLED payment row (the server already holds it and its receipt) is
      // only local history: not being able to read it is not a lost visit, so
      // it must not raise the "visit could not be recovered" notice.
      const settledPayment = row.meta && KEPT_KINDS.includes(row.meta.kind) && row.meta.settled;
      if (!settledPayment) orphanedCount += 1;
      if (keepsRow(row)) orphanedPayments.push({ owner: row.meta.owner });
    }
  }
  // Oldest-captured-first, per §11's locked processing order.
  entries.sort((a, b) => new Date(a.captured_at) - new Date(b.captured_at));
  return { entries, orphanedCount, orphanedPayments };
}

// Clears undecryptable VISIT rows only; unsettled payment rows are kept.
export async function clearOrphanedEntries() {
  const rows = await readAllRows();
  const doomed = [];
  for (const row of rows) {
    if (keepsRow(row)) continue;
    if (!(await decryptValue(row.encrypted))) doomed.push(row.action_uuid);
  }
  if (doomed.length) await withStore(QUEUE_STORE, 'readwrite', (store) => { for (const k of doomed) store.delete(k); });
  return doomed.length;
}

// After the user's recovery key is loaded: (1) payment rows of THIS user
// that the current session key cannot read are decrypted with the recovery
// key and re-encrypted under the session key; (2) readable payment rows
// without a recovery copy get one. Returns the number recovered.
export async function recoverPaymentRows(ownerId) {
  if (!hasRecoveryKey()) return 0;
  const rows = await readAllRows();
  let recovered = 0;
  for (const row of rows) {
    if (!row.meta || !KEPT_KINDS.includes(row.meta.kind)) continue;
    const plain = await decryptValue(row.encrypted);
    if (plain) {
      if (!row.recovery) await putRow(await rowFor(plain, row));
      continue;
    }
    if (row.meta.owner !== ownerId || !row.recovery) continue;
    const back = await decryptRecovery(row.recovery);
    if (back) { await putRow(await rowFor(back, row)); recovered += 1; }
  }
  return recovered;
}

// ---------- Assignment cache (single entry) ----------

export async function setCachedAssignments(data) {
  const encrypted = await encryptValue({ data, fetchedAt: new Date().toISOString() });
  return withStore(CACHE_STORE, 'readwrite', (store) => {
    store.put({ key: 'assignments', encrypted });
  });
}

// Returns { data, fetchedAt } or null if absent/undecryptable (the caller
// must then re-fetch fresh from the server — assignments are always safely
// reconstructable online, unlike unsynced queue entries, per §9).
export async function getCachedAssignments() {
  const db = await openDb();
  const row = await new Promise((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, 'readonly');
    const store = tx.objectStore(CACHE_STORE);
    const req = store.get('assignments');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  if (!row) return null;
  return decryptValue(row.encrypted);
}

// ---------- Key rotation (Hardening H-FC-1) ----------

// Re-encrypts every row in both stores using the supplied decrypt/encrypt
// functions (bound to the OLD and NEW keys respectively by
// collectorCrypto.deriveKeyForReauth). A row that the OLD key itself can't
// decrypt (already-orphaned before this reauth) is left untouched — this
// routine only carries forward what was genuinely readable a moment ago,
// never invents recovery of already-lost data.
export async function reencryptAllRows(decryptWithOld, encryptWithNew) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readwrite');
    const store = tx.objectStore(QUEUE_STORE);
    const req = store.getAll();
    req.onsuccess = async () => {
      for (const row of req.result) {
        const plain = await decryptWithOld(row.encrypted);
        if (plain) store.put({ ...row, encrypted: await encryptWithNew(plain) });
      }
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    const store = tx.objectStore(CACHE_STORE);
    const req = store.get('assignments');
    req.onsuccess = async () => {
      const row = req.result;
      if (row) {
        const plain = await decryptWithOld(row.encrypted);
        if (plain) store.put({ key: 'assignments', encrypted: await encryptWithNew(plain) });
      }
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

// ---------- Purge (logout, §6.8) ----------

// Removes every local row EXCEPT unsettled payment rows (money the server
// has not acknowledged yet must never vanish — security review P1-2; the
// logout screens block a user's own logout while he has any, so what stays
// here is only ever another user's / an unreadable payment).
export async function purgeAllLocalData() {
  const rows = await readAllRows();
  const doomed = rows.filter((r) => !keepsRow(r)).map((r) => r.action_uuid);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([QUEUE_STORE, CACHE_STORE], 'readwrite');
    const q = tx.objectStore(QUEUE_STORE);
    for (const k of doomed) q.delete(k);
    tx.objectStore(CACHE_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
