import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient.js';

// The Cashier / Group leader's READ-ONLY audit of one of his collectors
// (phase 6). Scope, thresholds and every figure come from the server
// (/v2/cashouts/my-collectors/:id/audit); nothing is computed here.
export const AUDIT_PAGE_SIZE = 25;
const base = (collectorId) => `/v2/cashouts/my-collectors/${encodeURIComponent(collectorId)}/audit`;

function query(range, extra = {}) {
  const qs = new URLSearchParams();
  if (range?.from) qs.set('date_from', range.from);
  if (range?.to) qs.set('date_to', range.to);
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export function useAuditSummary(collectorId, range) {
  return useQuery({
    queryKey: ['v2', 'leader-audit', collectorId, 'summary', range.from || '', range.to || ''],
    queryFn: () => apiClient.get(`${base(collectorId)}${query(range)}`),
    placeholderData: (prev) => prev,
  });
}

// dataset: payments | reconciliation | debts | customers | shortages
export function useAuditDataset(collectorId, dataset, range, filters = {}, page = 1) {
  const extra = dataset === 'reconciliation' ? filters : { ...filters, page, page_size: AUDIT_PAGE_SIZE };
  const qs = query(range, extra);
  return useQuery({
    queryKey: ['v2', 'leader-audit', collectorId, dataset, qs],
    queryFn: () => apiClient.get(`${base(collectorId)}/${dataset}${qs}`),
    placeholderData: (prev) => prev,
  });
}

export function auditExportPath(collectorId, dataset, range, filters = {}) {
  return `${base(collectorId)}/export${query(range, { ...filters, dataset })}`;
}
