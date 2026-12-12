// Collector money (phase 1): today's own field payments, totals and
// "to hand over" from GET /collection-sync/my-collections. Online only and
// kept in memory — the encrypted local store's allow-list (queue +
// assignments) is not widened; offline the screens show the queued payments
// from the sync queue instead.
import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '../../lib/apiClient.js';

export function useMyCollections() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(() => navigator.onLine);
  const [error, setError] = useState(() => (navigator.onLine ? null : 'offline')); // null | 'offline' | 'failed'

  const fetchNow = useCallback(() => apiClient.get('/v2/collection-sync/my-collections')
    .then((res) => { setData(res.data); setError(null); })
    .catch(() => setError('failed'))
    .finally(() => setLoading(false)), []);

  // Manual refresh / reconnect (event handlers, never during render).
  const reload = useCallback(() => {
    if (!navigator.onLine) { setError('offline'); setLoading(false); return Promise.resolve(); }
    setLoading(true);
    return fetchNow();
  }, [fetchNow]);

  useEffect(() => {
    if (navigator.onLine) fetchNow();
    const onOnline = () => reload();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [fetchNow, reload]);

  return { data, loading, error, reload };
}

// Customers with a payment taken today: recorded on the server (not
// reversed) or still in the local queue and not rejected. Drives the
// "Paid" markers on the Assignments list and the customer screen.
export function paidCustomerIds(collections, queueEntries) {
  const ids = new Set();
  for (const p of collections?.payments || []) if (p.status === 'recorded') ids.add(p.customer.id);
  for (const e of queueEntries || []) {
    if (e.action_type !== 'payment.record') continue;
    if (e.last_outcome === 'rejected_invalid_state' || e.last_outcome === 'rejected_stale') continue;
    if (!isToday(e.captured_at)) continue;
    ids.add(e.customer_id);
  }
  return ids;
}

function isToday(iso) {
  const d = new Date(iso);
  const n = new Date();
  return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
}
