import { useMutation, useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient.js';

// Collector money chain, phase 4 — finance ledger. Every figure comes from
// the server (ledger sums, running balances, thresholds); nothing is
// recomputed in the browser.

const KEY = ['v2', 'finance'];
const qsOf = (params, allowed) => {
  const qs = new URLSearchParams();
  for (const k of allowed) if (params[k] !== undefined && params[k] !== '' && params[k] !== null) qs.set(k, String(params[k]));
  const s = qs.toString();
  return s ? `?${s}` : '';
};

export function useFinanceMeta() {
  return useQuery({ queryKey: [...KEY, 'meta'], queryFn: () => apiClient.get('/v2/finance/meta'), staleTime: 60 * 1000 });
}
export function useFinanceOverview(enabled = true) {
  return useQuery({ queryKey: [...KEY, 'overview'], queryFn: () => apiClient.get('/v2/finance/overview'), enabled, staleTime: 30 * 1000 });
}
export function useFinanceSettings() {
  return useQuery({ queryKey: [...KEY, 'settings'], queryFn: () => apiClient.get('/v2/finance/settings') });
}
export function useSaveThreshold() {
  const qc = useQueryClient();
  return useMutation({
    // { dual_threshold_usd, admin_threshold_usd } (either may be omitted)
    mutationFn: (values) => apiClient.put('/v2/finance/settings', values),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
export function useFinanceCategories(all = false) {
  return useQuery({ queryKey: [...KEY, 'categories', all], queryFn: () => apiClient.get(`/v2/finance/categories${all ? '?all=1' : ''}`) });
}
export function useSaveCategory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...data }) => (id ? apiClient.put(`/v2/finance/categories/${id}`, data) : apiClient.post('/v2/finance/categories', data)),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

const MOVEMENT_PARAMS = ['page', 'limit', 'status', 'currency', 'category_id', 'zone_id', 'date_from', 'date_to', 'q'];
// kind: 'expenses' | 'other-income'
export function useMovements(kind, params) {
  return useQuery({
    queryKey: [...KEY, kind, 'list', params],
    queryFn: () => apiClient.get(`/v2/finance/${kind}${qsOf(params, MOVEMENT_PARAMS)}`),
    placeholderData: keepPreviousData,
  });
}
export function useMovement(kind, id) {
  return useQuery({ queryKey: [...KEY, kind, 'one', id], queryFn: () => apiClient.get(`/v2/finance/${kind}/${id}`), enabled: !!id });
}

// New expense = multipart (the receipt travels with it); other income = JSON.
export function useCreateMovement(kind) {
  const qc = useQueryClient();
  return useMutation({
    // idempotencyKey: one per opened form, so a double submit / retry is replayed, never duplicated.
    mutationFn: ({ file, idempotencyKey, ...fields }) => {
      const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
      if (kind === 'other-income') return apiClient.post('/v2/finance/other-income', fields, headers);
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') form.append(k, String(v));
      if (file) form.append('receipt', file);
      return apiClient.uploadFile('/v2/finance/expenses', form, headers);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
export function useSecondConfirm(kind) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }) => apiClient.post(`/v2/finance/${kind}/${id}/second-confirm`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
export function useVoidMovement(kind) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }) => apiClient.post(`/v2/finance/${kind}/${id}/void`, { reason }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
export function useAddReceipt() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, file }) => {
      const form = new FormData();
      form.append('receipt', file);
      return apiClient.uploadFile(`/v2/finance/expenses/${id}/attachments`, form);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
export function usePostAdjustment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body) => apiClient.post('/v2/finance/adjustments', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

const LEDGER_PARAMS = ['page', 'limit', 'kind', 'currency', 'zone_id', 'date_from', 'date_to'];
export function useLedger(params) {
  return useQuery({
    queryKey: [...KEY, 'ledger', params],
    queryFn: () => apiClient.get(`/v2/finance/ledger${qsOf(params, LEDGER_PARAMS)}`),
    placeholderData: keepPreviousData,
  });
}
export function useFinanceReport(params, enabled = true) {
  return useQuery({
    queryKey: [...KEY, 'report', params],
    queryFn: () => apiClient.get(`/v2/finance/reports/finance${qsOf(params, ['from', 'to', 'group'])}`),
    enabled,
  });
}
export const reportQuery = (params) => qsOf(params, ['from', 'to', 'group']);
