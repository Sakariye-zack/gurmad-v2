// Collector money chain, phase 5: the collector's own field registrations
// (GET /collection-sync/customers), the Sub Zone options for the form and the
// edit call. Reads need a connection; the registration itself goes through the
// offline queue (useSyncQueue.queueCustomer), never through here.
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../../lib/apiClient.js';

const PAGE_SIZE = 20;

export function useMyCustomers(status) {
  const q = useInfiniteQuery({
    queryKey: ['v2', 'collector', 'my-customers', status || 'all'],
    initialPageParam: 1,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ page: String(pageParam), page_size: String(PAGE_SIZE) });
      if (status) qs.set('status', status);
      return apiClient.get(`/v2/collection-sync/customers?${qs.toString()}`);
    },
    getNextPageParam: (last) => (last.meta && last.meta.page < last.meta.pages ? last.meta.page + 1 : undefined),
    networkMode: 'online',
  });
  const pages = q.data?.pages || [];
  return {
    rows: pages.flatMap((p) => p.data),
    meta: pages.length ? pages[pages.length - 1].meta : null,
    loading: q.isFetching,
    error: q.isError ? 'failed' : null,
    hasMore: !!q.hasNextPage,
    loadMore: () => { if (q.hasNextPage && !q.isFetchingNextPage) q.fetchNextPage(); },
    reload: () => q.refetch(),
  };
}

export function useRegistrationOptions() {
  const q = useQuery({
    queryKey: ['v2', 'collector', 'customer-options'],
    queryFn: () => apiClient.get('/v2/collection-sync/customers/options'),
    staleTime: 60 * 1000,
    networkMode: 'online',
  });
  const state = q.data ? 'ready' : q.isError ? 'failed' : q.fetchStatus === 'paused' || !navigator.onLine ? 'offline' : 'loading';
  return { options: q.data?.data || null, state, reload: () => q.refetch() };
}

export function useEditMyCustomer() {
  const qc = useQueryClient();
  return async (id, body) => {
    const res = await apiClient.put(`/v2/collection-sync/customers/${id}`, body);
    await qc.invalidateQueries({ queryKey: ['v2', 'collector', 'my-customers'] });
    return res;
  };
}
