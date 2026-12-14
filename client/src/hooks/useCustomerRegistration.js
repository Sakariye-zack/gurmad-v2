import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient.js';
import { useAuth } from '../auth/AuthContext.jsx';

// Collector-registered customers (phase 5) — the approvers' side. Every call
// is scoped server-side (cashier: own Sub Zones / Groups, gudoomiye: own
// district, admin: all); nothing here chooses a scope.
export const APPROVER_ROLES = ['admin', 'gudoomiye', 'cashier'];

export function useIsApprover() {
  const { user } = useAuth();
  return APPROVER_ROLES.includes(String(user?.role || '').toLowerCase());
}

export function usePendingCustomers({ status = 'pending', page = 1, pageSize = 20, q = '' } = {}) {
  const qs = new URLSearchParams({ status, page: String(page), page_size: String(pageSize) });
  if (q.trim()) qs.set('q', q.trim());
  return useQuery({
    queryKey: ['v2', 'customers', 'pending', qs.toString()],
    queryFn: () => apiClient.get(`/v2/customers/pending?${qs.toString()}`),
    placeholderData: (prev) => prev,
  });
}

// Head-count for the sidebar badge and the dashboard card. Only fetched for
// the roles that may see it; refetches on focus, no polling.
export function usePendingCustomerCount() {
  const enabled = useIsApprover();
  return useQuery({
    queryKey: ['v2', 'customers', 'pending-count'],
    queryFn: () => apiClient.get('/v2/customers/pending/count'),
    enabled,
    staleTime: 30 * 1000,
    select: (res) => res?.data?.pending ?? 0,
  });
}

function useDecision(path) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }) => apiClient.post(`/v2/customers/${id}/${path}`, body || {}),
    onSettled: () => qc.invalidateQueries({ queryKey: ['v2', 'customers'] }),
  });
}

export const useApproveCustomer = () => useDecision('approve');
export const useRejectCustomer = () => useDecision('reject');
