// Field Collector Mobile — Implementation Spec §10/§11. The offline action
// queue and its sync engine. Reuses the CLOSED, unmodified
// POST /api/v2/collection-sync/replay endpoint exactly as-is — no second
// sync engine, no duplicated status-transition logic (that lives entirely
// server-side in applyBatchCustomerStatusChange, untouched).
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from '../../lib/apiClient.js';
import {
  addQueueEntry, getAllQueueEntries, removeQueueEntry, updateQueueEntryOutcome, updateQueueEntryFields, clearOrphanedEntries, isSettledPayment, isSettledCustomer,
} from '../lib/collectorStore.js';
import { currentKeyOwnerId } from '../lib/collectorCrypto.js';

// While anything is waiting (online), retry on this timer — a payment must
// not sit on the phone until the next connectivity change (P2-8).
const RETRY_INTERVAL_MS = 60 * 1000;

// Locked outcome vocabulary (§9 of Decisions) — never renamed/expanded here.
const TERMINAL_OUTCOMES = new Set(['accepted', 'already_applied', 'rejected_stale', 'rejected_invalid_state', 'rejected_geofence', 'rejected_no_gps']);

// Proof of service: a geofence rejection is still 'rejected_invalid_state'
// on the wire; map it to its own client outcome so the Sync Center can say
// why (never showing the raw server text, per outcomeMessages.js).
function localOutcome(result) {
  if (result.outcome !== 'rejected_invalid_state') return result.outcome;
  const m = String(result.message || '');
  if (/from this house/.test(m)) return 'rejected_geofence';
  if (/Turn on GPS/.test(m)) return 'rejected_no_gps';
  return result.outcome;
}

function makeUuid() {
  // Native, no new dependency — every evergreen browser Decision 1's PWA
  // platform targets supports this.
  return crypto.randomUUID();
}

export function useSyncQueue({ onRequiresReauth, onStaleOrInvalid } = {}) {
  const [entries, setEntries] = useState([]);
  const [orphanedCount, setOrphanedCount] = useState(0);
  const [orphanedPayments, setOrphanedPayments] = useState([]);
  const [syncing, setSyncing] = useState(false);
  const retryTimer = useRef(null);
  // The latest trySync, for callbacks declared above it (captureAction,
  // queuePayment) — avoids calling a stale first-render closure.
  const trySyncRef = useRef(null);

  const reloadFromStore = useCallback(async () => {
    const { entries: e, orphanedCount: o, orphanedPayments: op } = await getAllQueueEntries();
    setEntries(e);
    setOrphanedCount(o);
    setOrphanedPayments(op);
  }, []);

  useEffect(() => { reloadFromStore(); }, [reloadFromStore]);

  // §14 — capture a new action. Always queue-then-sync, identical code path
  // online or offline (Spec §14's own deliberate simplification).
  //
  // photoBase64/photoMime (Phase 10 Gap Audit follow-up — collector photo
  // capture): the queue entry's own schema comment already anticipated a
  // photo_blob_ref field; stored here as base64 (not a raw Blob) because
  // it passes through the exact same JSON.stringify-then-AES-GCM-encrypt
  // path (collectorCrypto.js's encryptValue) every other field already
  // uses — a Blob cannot survive JSON.stringify, and adding a SEPARATE
  // IndexedDB object store just for binary photo data would duplicate the
  // orphaned-entry/encryption-key-rotation handling collectorStore.js
  // already solves once for the whole queue. photo_state starts 'pending'
  // when a photo is present, null when it isn't — trySync() below uploads
  // it only once the matching status-change action has itself been
  // accepted server-side (POST /collection-sync/photo requires that).
  const captureAction = useCallback(async ({ batchId, customerId, taskId, status, reason, note, lat, lng, accuracy, photoBase64, photoMime }) => {
    const action_uuid = makeUuid();
    const entry = {
      action_uuid,
      action_type: 'batch_customer.status_change',
      captured_at: new Date().toISOString(),
      batch_id: batchId,
      customer_id: customerId,
      task_id: taskId,
      status,
      reason: reason || null,
      note: note || null,
      lat: lat ?? null,
      lng: lng ?? null,
      accuracy: accuracy ?? null,
      sync_state: 'captured',
      last_outcome: null,
      photo_base64: photoBase64 || null,
      photo_mime: photoMime || null,
      photo_state: photoBase64 ? 'pending' : null,
    };
    await addQueueEntry(entry);
    await reloadFromStore();
    if (navigator.onLine) trySyncRef.current?.();
    return action_uuid;
  }, [reloadFromStore]);

  // Collector money (phase 1): queue one field payment ('payment.record')
  // in the same encrypted queue, with the action_uuid the screen already
  // used for its online attempt (if any) — the server's UNIQUE
  // (cashier_id, client_action_uuid) makes a replay of an action that did
  // reach the server return the original payment, never a second one.
  // payment: { action_uuid, captured_at, invoice_id|null, debt_id|null,
  //   amount, currency, method, reference_code, customer_id, customer_name,
  //   target_label }
  const queuePayment = useCallback(async (payment) => {
    const entry = {
      ...payment,
      owner_id: currentKeyOwnerId(),
      action_type: 'payment.record',
      sync_state: 'captured',
      last_outcome: null,
      last_code: null,
      receipt: null,
    };
    await addQueueEntry(entry);
    await reloadFromStore();
    if (navigator.onLine) trySyncRef.current?.();
    return entry.action_uuid;
  }, [reloadFromStore]);

  // Collector-registered customers (phase 5): queue one 'customer.register'
  // action in the same encrypted queue and try to send it at once when online.
  // Resolves with the entry as the server left it (accepted / refused with a
  // code / still waiting), so the form can say 'Sent for approval', show the
  // refusal, or 'Saved on this phone'. customer: { name, phone, alternate_phone,
  // door_number, address_line, notes, business_name, lat, lng, route_id }.
  const queueCustomer = useCallback(async (customer) => {
    const entry = {
      ...customer,
      action_uuid: makeUuid(),
      captured_at: new Date().toISOString(),
      owner_id: currentKeyOwnerId(),
      action_type: 'customer.register',
      sync_state: 'captured',
      last_outcome: null,
      last_code: null,
      receipt: null,
    };
    await addQueueEntry(entry);
    await reloadFromStore();
    if (navigator.onLine) await trySyncRef.current?.();
    const { entries: latest } = await getAllQueueEntries();
    return latest.find((e) => e.action_uuid === entry.action_uuid) || entry;
  }, [reloadFromStore]);

  // Decode a base64 string back into a Blob for the multipart upload —
  // the inverse of what CollectionActionScreen.jsx encodes from the
  // canvas capture.
  function base64ToBlob(base64, mime) {
    const byteChars = atob(base64);
    const byteNumbers = new Array(byteChars.length);
    for (let i = 0; i < byteChars.length; i++) byteNumbers[i] = byteChars.charCodeAt(i);
    return new Blob([new Uint8Array(byteNumbers)], { type: mime });
  }

  // Uploads one queued entry's pending photo via the Phase 10
  // POST /collection-sync/photo endpoint. Best-effort and independently
  // retryable from the status-change sync above — a photo upload failure
  // (network blip, server error) never re-queues or blocks the already-
  // accepted status change; it simply stays 'pending' and is retried on
  // the next trySync() pass, same retry model as a 'technical_error'
  // status-change outcome.
  const uploadPendingPhoto = useCallback(async (entry) => {
    try {
      const blob = base64ToBlob(entry.photo_base64, entry.photo_mime || 'image/jpeg');
      const formData = new FormData();
      formData.append('action_uuid', entry.action_uuid);
      formData.append('photo', blob, 'visit.jpg');
      await apiClient.uploadFile('/v2/collection-sync/photo', formData);
      await updateQueueEntryFields(entry.action_uuid, { photo_state: 'uploaded', photo_base64: null });
    } catch (err) {
      // A 409 (already recorded, or the status-change wasn't 'serviced')
      // is not retryable — anything else (network/5xx) is left 'pending'
      // for the next sync pass.
      if (err.status === 409 || err.status === 400) {
        await updateQueueEntryFields(entry.action_uuid, { photo_state: 'failed', photo_base64: null });
      }
      // else: leave photo_state 'pending' untouched — retried next pass.
    }
  }, []);

  // §11 — one /replay call per sync attempt, oldest-first (already sorted
  // by getAllQueueEntries), per-action outcome handling.
  const trySync = useCallback(async () => {
    if (syncing) return;
    const { entries: pending } = await getAllQueueEntries();
    // A rejected payment the server has not acknowledged as kept (unapplied)
    // is sent again: its replay returns the stored acknowledgement.
    const toSend = pending.filter((e) => e.sync_state !== 'synced_terminal' || (e.action_type === 'payment.record' && !isSettledPayment(e)));
    if (toSend.length === 0) return;
    setSyncing(true);
    try {
      const actions = toSend.map((e) => (e.action_type === 'customer.register' ? {
        action_uuid: e.action_uuid,
        action_type: e.action_type,
        captured_at: e.captured_at,
        name: e.name,
        phone: e.phone,
        door_number: e.door_number,
        address_line: e.address_line,
        ...(e.alternate_phone ? { alternate_phone: e.alternate_phone } : {}),
        ...(e.business_name ? { business_name: e.business_name } : {}),
        ...(e.notes ? { notes: e.notes } : {}),
        ...(e.route_id ? { route_id: e.route_id } : {}),
        ...(Number.isFinite(e.lat) && Number.isFinite(e.lng) ? { lat: e.lat, lng: e.lng } : {}),
      } : e.action_type === 'payment.record' ? {
        action_uuid: e.action_uuid,
        action_type: e.action_type,
        invoice_id: e.invoice_id ?? null,
        debt_id: e.debt_id ?? null,
        amount: e.amount,
        currency: e.currency,
        method: e.method,
        reference_code: e.reference_code ?? null,
        captured_at: e.captured_at,
      } : {
        action_uuid: e.action_uuid,
        action_type: e.action_type,
        batch_id: e.batch_id,
        customer_id: e.customer_id,
        task_id: e.task_id,
        status: e.status,
        reason: e.reason,
        note: e.note,
        lat: e.lat,
        lng: e.lng,
        accuracy: e.accuracy ?? null,
        captured_at: e.captured_at,
      }));
      const res = await apiClient.post('/v2/collection-sync/replay', { actions });
      for (const result of res.results) {
        const sent = toSend.find((e) => e.action_uuid === result.action_uuid);
        if (sent && (sent.action_type === 'payment.record' || sent.action_type === 'customer.register')) {
          // A payment's terminal outcome keeps the server's receipt (accepted /
          // already applied) or its rejection code; it never triggers the
          // visit-list navigation below. technical_error (incl. RATE_LIMITED)
          // stays queued for the next sync.
          if (TERMINAL_OUTCOMES.has(result.outcome)) {
            // `unapplied`: a rejected payment the server KEPT (the collector
            // still holds that money) — the acknowledgement that lets the
            // entry be cleared later.
            await updateQueueEntryFields(result.action_uuid, {
              sync_state: 'synced_terminal', last_outcome: result.outcome, last_code: result.code || null,
              receipt: result.data || null, unapplied: result.unapplied || null,
            });
          } else if (result.outcome === 'technical_error') {
            await updateQueueEntryFields(result.action_uuid, { sync_state: 'captured', last_outcome: 'technical_error', last_code: result.code || null });
            if (result.code === 'RATE_LIMITED' && result.retry_after_sec > 0) {
              clearTimeout(retryTimer.current);
              retryTimer.current = setTimeout(() => trySyncRef.current?.(), Math.min(result.retry_after_sec, 3600) * 1000);
            }
          }
          continue;
        }
        if (TERMINAL_OUTCOMES.has(result.outcome)) {
          await updateQueueEntryOutcome(result.action_uuid, 'synced_terminal', localOutcome(result));
          if (result.outcome === 'rejected_stale' || result.outcome === 'rejected_invalid_state') {
            onStaleOrInvalid && onStaleOrInvalid();
          }
          // Only a freshly-'accepted' Serviced visit can have its photo
          // uploaded — 'already_applied' on a prior sync already handled
          // (or already attempted) its own photo, and a rejected outcome
          // has no accepted visit for the photo to attach to.
          if (result.outcome === 'accepted') {
            const entry = toSend.find((e) => e.action_uuid === result.action_uuid);
            if (entry && entry.photo_state === 'pending') {
              await uploadPendingPhoto(entry);
            }
          }
        } else if (result.outcome === 'technical_error') {
          // Retryable — held for the next trigger, not looped immediately.
          await updateQueueEntryOutcome(result.action_uuid, 'captured', 'technical_error');
        }
        // 'requires_reauthentication' cannot occur per-action within an
        // already-accepted request (Offline/Sync's own request-level
        // enforcement) — handled by the 401 catch branch below instead.
      }
      // Sweep for any earlier-accepted entry whose photo upload didn't
      // finish last time (a network blip, mid-upload) — retried here
      // rather than only at the moment of its own status-change accept.
      const stillPending = pending.filter((e) => e.sync_state === 'synced_terminal' && e.last_outcome === 'accepted' && e.photo_state === 'pending');
      for (const entry of stillPending) {
        await uploadPendingPhoto(entry);
      }
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        // Entire batch blocked — queue untouched, per §17/Decision 2.
        onRequiresReauth && onRequiresReauth();
      }
      // A network-level failure here leaves every entry at 'captured' —
      // safe to retry on the next trigger; the server's own idempotency
      // (action_uuid) protects against a partially-delivered request being
      // re-sent (§27).
    } finally {
      setSyncing(false);
      await reloadFromStore();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncing, onRequiresReauth, onStaleOrInvalid, reloadFromStore]);

  useEffect(() => { trySyncRef.current = trySync; }, [trySync]);

  // Trigger once when the app opens online, so a payment queued in an
  // earlier session (app closed while offline) is not left waiting for the
  // next connectivity change.
  useEffect(() => {
    if (navigator.onLine) trySyncRef.current?.();
  }, []);

  // Trigger on network restoration — no polling.
  useEffect(() => {
    const onOnline = () => trySync();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trySync]);

  // Retry on a timer while online and something is still waiting.
  const waitingCount = entries.filter((e) => e.sync_state !== 'synced_terminal').length;
  useEffect(() => {
    if (waitingCount === 0) return undefined;
    const id = setInterval(() => { if (navigator.onLine) trySyncRef.current?.(); }, RETRY_INTERVAL_MS);
    return () => clearInterval(id);
  }, [waitingCount]);
  useEffect(() => () => clearTimeout(retryTimer.current), []);

  // A payment may only be cleared once the server answered for it
  // (recorded, or rejected and kept as unapplied) — never before.
  const dismissTerminalEntry = useCallback(async (action_uuid) => {
    const entry = entries.find((e) => e.action_uuid === action_uuid);
    if (entry && (!isSettledPayment(entry) || !isSettledCustomer(entry))) return false;
    await removeQueueEntry(action_uuid);
    await reloadFromStore();
    return true;
  }, [entries, reloadFromStore]);

  // Logout guard (P1-2): try to sync, then report the current user's
  // payments the server has not acknowledged (readable ones, and unreadable
  // ones tagged with his user id). Logout is blocked while any remain.
  const unsyncedPaymentsForLogout = useCallback(async () => {
    if (navigator.onLine) { try { await trySyncRef.current?.(); } catch { /* reported below */ } }
    const { entries: e, orphanedPayments: op } = await getAllQueueEntries();
    const me = currentKeyOwnerId();
    const mine = e.filter((x) => x.action_type === 'payment.record' && !isSettledPayment(x));
    const customers = e.filter((x) => x.action_type === 'customer.register' && !isSettledCustomer(x)).length;
    const unreadable = op.filter((x) => x.owner === me).length;
    await reloadFromStore();
    return { entries: mine, unreadable, customers };
  }, [reloadFromStore]);

  const dismissOrphaned = useCallback(async () => {
    await clearOrphanedEntries();
    await reloadFromStore();
  }, [reloadFromStore]);

  const activeCount = entries.filter((e) => e.sync_state !== 'synced_terminal' || !TERMINAL_OUTCOMES.has(e.last_outcome)
    || (e.action_type === 'payment.record' && !isSettledPayment(e))).length;

  return {
    entries, orphanedCount, orphanedPayments, syncing, activeCount, captureAction, queuePayment, queueCustomer, trySync,
    dismissTerminalEntry, dismissOrphaned, reloadFromStore, unsyncedPaymentsForLogout,
  };
}
