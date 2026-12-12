// Collector money chain, phase 2: the collector's own level-1 handovers
// (GET /collection-sync/handovers) and his two answers — confirm the counted
// amounts or dispute them. ONLINE ONLY by design: an answer is never queued
// (a stale answer replayed later would confirm amounts he never saw), so
// offline the screen says so and the buttons stay disabled.
import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '../../lib/apiClient.js';

export function useHandovers() {
  const [data, setData] = useState(null); // { pending: [], history: [] }
  const [loading, setLoading] = useState(() => navigator.onLine);
  const [error, setError] = useState(() => (navigator.onLine ? null : 'offline')); // null | 'offline' | 'failed'

  const fetchNow = useCallback(() => apiClient.get('/v2/collection-sync/handovers')
    .then((res) => { setData(res.data); setError(null); })
    .catch(() => setError('failed'))
    .finally(() => setLoading(false)), []);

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

  const acknowledge = useCallback(async (item) => {
    const totals = { USD: item.totals.USD.counted, SLSH: item.totals.SLSH.counted };
    const res = await apiClient.post(`/v2/collection-sync/handovers/${item.id}/acknowledge`, { totals });
    await fetchNow();
    return res.data;
  }, [fetchNow]);

  const dispute = useCallback(async (item, note) => {
    const res = await apiClient.post(`/v2/collection-sync/handovers/${item.id}/dispute`, { note });
    await fetchNow();
    return res.data;
  }, [fetchNow]);

  const withdrawDispute = useCallback(async (item) => {
    const res = await apiClient.post(`/v2/collection-sync/handovers/${item.id}/withdraw-dispute`, {});
    await fetchNow();
    return res.data;
  }, [fetchNow]);

  return { data, loading, error, reload, acknowledge, dispute, withdrawDispute };
}

// Server error code -> i18n key. The server's own text is never rendered raw.
export const HANDOVER_ERROR_KEYS = {
  NOT_PENDING: 'ho.err.notPending',
  ALREADY_ACKNOWLEDGED: 'ho.err.alreadyAck',
  DISPUTED: 'ho.err.disputed',
  AMOUNTS_CHANGED: 'ho.err.amountsChanged',
  MAKER_CHECKER: 'ho.err.makerChecker',
  NOT_FOUND: 'ho.err.notFound',
  VALIDATION: 'ho.err.validation',
  NOT_DISPUTED: 'ho.err.notDisputed',
};
export function handoverErrorKey(err) {
  if (!navigator.onLine || err?.status === undefined) return 'ho.err.offline';
  return HANDOVER_ERROR_KEYS[err.code] || 'ho.err.generic';
}
