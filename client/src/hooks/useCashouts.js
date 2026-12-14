import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient.js';

// Module 7 — Cashout & Cash Reconciliation. UI consumes authoritative API
// results only — reconciliation/shortage/surplus are always server-computed,
// never recalculated here (non-negotiable per the approved spec).

const LIST_PARAMS = ['status', 'q', 'zone_id', 'cashier_id', 'date_from', 'date_to', 'deposit_status', 'needs_admin', 'has_shortage', 'level', 'ack_status', 'second_confirm'];
export function useCashouts(params = {}) {
  const qs = new URLSearchParams();
  for (const k of LIST_PARAMS) if (params[k]) qs.set(k, params[k]);
  const query = qs.toString();
  return useQuery({ queryKey: ['v2', 'cashouts', 'list', params], queryFn: () => apiClient.get(`/v2/cashouts${query ? `?${query}` : ''}`) });
}
// Cashout V2: denominations (server is the single source), tolerance /
// threshold, active deposit accounts.
export function useCashoutMeta() {
  return useQuery({ queryKey: ['v2', 'cashouts', 'meta'], queryFn: () => apiClient.get('/v2/cashouts/meta'), staleTime: 60 * 1000 });
}
export function useCashoutSummary() {
  return useQuery({ queryKey: ['v2', 'cashouts', 'summary'], queryFn: () => apiClient.get('/v2/cashouts/summary') });
}
export function useUncoveredPayments() {
  return useQuery({ queryKey: ['v2', 'cashouts', 'uncovered'], queryFn: () => apiClient.get('/v2/cashouts/uncovered') });
}
// Collector money chain, phase 1: read-only "Collectors holding cash".
export function useCollectorHoldings() {
  return useQuery({ queryKey: ['v2', 'cashouts', 'collectors-holding'], queryFn: () => apiClient.get('/v2/cashouts/collectors-holding') });
}
// Offline field collections the server could not apply (money a collector
// still holds) and their resolution (admin / cashier in scope, note required).
export function useCollectorUnapplied(status = 'open') {
  return useQuery({ queryKey: ['v2', 'cashouts', 'collector-unapplied', status], queryFn: () => apiClient.get(`/v2/cashouts/collector-unapplied?status=${status}`) });
}
export function useResolveUnapplied() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, note }) => apiClient.put(`/v2/cashouts/collector-unapplied/${id}/resolve`, { note }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['v2', 'cashouts'] }),
  });
}
export function useDepositAccounts(all = false) {
  return useQuery({ queryKey: ['v2', 'cashouts', 'deposit-accounts', all], queryFn: () => apiClient.get(`/v2/cashouts/deposit-accounts${all ? '?all=1' : ''}`) });
}
export function useSaveDepositAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...data }) => (id ? apiClient.put(`/v2/cashouts/deposit-accounts/${id}`, data) : apiClient.post('/v2/cashouts/deposit-accounts', data)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['v2', 'cashouts'] }),
  });
}
// Records a deposit; when a slip file is given it is uploaded first as a
// 'deposit_slip' attachment of the cashout and linked by id.
export function useRecordDeposit(cashoutId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ file, ...data }) => {
      let attachmentId = null;
      if (file) {
        const form = new FormData();
        form.append('file', file);
        form.append('document_type', 'deposit_slip');
        const up = await apiClient.uploadFile(`/v2/cashouts/${cashoutId}/attachments`, form);
        attachmentId = up.data.id;
      }
      return apiClient.post(`/v2/cashouts/${cashoutId}/deposits`, { ...data, ...(attachmentId ? { attachment_id: attachmentId } : {}) });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['v2', 'cashouts'] }),
  });
}
export function useChangeDeposit(cashoutId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ depositId, action, reason }) => apiClient.put(`/v2/cashouts/${cashoutId}/deposits/${depositId}/${action}`, action === 'void' ? { reason } : {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['v2', 'cashouts'] }),
  });
}
export function useCashout(id) {
  return useQuery({ queryKey: ['v2', 'cashouts', id], queryFn: () => apiClient.get(`/v2/cashouts/${id}`), enabled: !!id });
}
// User-requested (Phase 10 — 'link garee' the Collection Summary /
// breakdown sections): the real payment rows behind this cashout's
// reconciliation figures — see GET /:id/transactions' own comment.
export function useCashoutTransactions(id, enabled) {
  return useQuery({
    queryKey: ['v2', 'cashouts', id, 'transactions'],
    queryFn: () => apiClient.get(`/v2/cashouts/${id}/transactions`),
    enabled: !!id && enabled !== false,
  });
}
// User-reported gap (Phase 10 Billing audit): the New Cashout form's
// 'Cashier' field was a raw numeric id text input — see GET
// /v2/cashouts/cashiers' own comment in cashouts.js for why this is a
// small dedicated endpoint rather than reusing GET /v2/users (admin-only).
export function useCashiers(enabled = true) {
  return useQuery({ queryKey: ['v2', 'cashouts', 'cashiers'], queryFn: () => apiClient.get('/v2/cashouts/cashiers'), enabled });
}
// level 1 (collector handover): cashierId is the COLLECTOR; an admin also
// names the receiving cashier (receiverId) so the scope is checked.
function previewQs(cashierId, periodStart, periodEnd, { level, receiverId } = {}) {
  const qs = new URLSearchParams({ cashier_id: cashierId || '', period_start: periodStart || '', period_end: periodEnd || '' });
  if (level === 1) qs.set('level', '1');
  if (receiverId) qs.set('receiver_user_id', String(receiverId));
  return qs;
}
export function useReconciliationPreview(cashierId, periodStart, periodEnd, opts = {}) {
  const enabled = !!cashierId && !!periodStart && !!periodEnd;
  const qs = previewQs(cashierId, periodStart, periodEnd, opts);
  return useQuery({
    queryKey: ['v2', 'cashouts', 'reconciliation-preview', cashierId, periodStart, periodEnd, opts.level || 2, opts.receiverId || null],
    queryFn: () => apiClient.get(`/v2/cashouts/reconciliation-preview?${qs.toString()}`),
    enabled,
  });
}
export function useCreateCashout() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (data) => apiClient.post('/v2/cashouts', data), onSuccess: () => qc.invalidateQueries({ queryKey: ['v2', 'cashouts'] }) });
}
function invalidateCashout(qc, id) {
  qc.invalidateQueries({ queryKey: ['v2', 'cashouts'] });
  qc.invalidateQueries({ queryKey: ['v2', 'cashouts', id] });
}
// Phase 3 — level 2 dual control. The cashier confirms / disputes what he
// handed to Finance; the SECOND finance officer confirms the receipt.
export function useCashiersHolding(enabled = true) {
  return useQuery({ queryKey: ['v2', 'cashouts', 'cashiers-holding'], queryFn: () => apiClient.get('/v2/cashouts/cashiers-holding'), enabled });
}
export function useAcknowledgeLevel2(id) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (totals) => apiClient.post(`/v2/cashouts/${id}/acknowledge-level2`, { totals }), onSuccess: () => invalidateCashout(qc, id) });
}
export function useDisputeLevel2(id) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (note) => apiClient.post(`/v2/cashouts/${id}/dispute-level2`, { note }), onSuccess: () => invalidateCashout(qc, id) });
}
export function useWithdrawDisputeLevel2(id) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: () => apiClient.post(`/v2/cashouts/${id}/withdraw-dispute-level2`, {}), onSuccess: () => invalidateCashout(qc, id) });
}
export function useSecondConfirm(id) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: ({ totals, note }) => apiClient.post(`/v2/cashouts/${id}/second-confirm`, { totals, ...(note ? { note } : {}) }), onSuccess: () => invalidateCashout(qc, id) });
}
export function useApproveCashout(id) {
  const qc = useQueryClient();
  // overrideReason: admin-only statement-gate override (risk fix 7).
  // { ackReason }: level-1 handover approved without the collector's
  // acknowledgement (gudoomiye / admin, audited).
  return useMutation({
    mutationFn: (arg) => {
      const body = {};
      if (typeof arg === 'string') body.override_reason = arg;
      else if (arg && typeof arg === 'object') {
        if (arg.overrideReason) body.override_reason = arg.overrideReason;
        if (arg.ackReason) body.reason = arg.ackReason;
        if (arg.dualReason) body.dual_override_reason = arg.dualReason;
      }
      return apiClient.put(`/v2/cashouts/${id}/approve`, body);
    },
    onSuccess: () => invalidateCashout(qc, id),
  });
}
export function useRejectCashout(id) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (reason) => apiClient.put(`/v2/cashouts/${id}/reject`, { reason }), onSuccess: () => invalidateCashout(qc, id) });
}
export function useVoidCashout(id) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (reason) => apiClient.put(`/v2/cashouts/${id}/void`, { reason }), onSuccess: () => invalidateCashout(qc, id) });
}
export function useUploadAttachment(cashoutId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ file, documentType }) => {
      const form = new FormData();
      form.append('file', file);
      form.append('document_type', documentType);
      return apiClient.uploadFile(`/v2/cashouts/${cashoutId}/attachments`, form);
    },
    onSuccess: () => invalidateCashout(qc, cashoutId),
  });
}
export function useVoidAttachment(cashoutId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ attachmentId, reason, overrideReason }) => apiClient.del(`/v2/cashouts/${cashoutId}/attachments/${attachmentId}`, overrideReason ? { reason, override_reason: overrideReason } : { reason }),
    onSuccess: () => invalidateCashout(qc, cashoutId),
  });
}
// Cashout Shortage — cashier accountability/reconciliation liability,
// explicitly NOT a Module 6 Debt (architecture decision). Manual,
// audited resolution only — no automatic recovery mechanism.
export function useResolveShortage(cashoutId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ resolved_amount, resolution_notes }) => apiClient.put(`/v2/cashouts/${cashoutId}/shortage/resolve`, { resolved_amount, resolution_notes }),
    onSuccess: () => invalidateCashout(qc, cashoutId),
  });
}
// The cashier's assignment panel (his Sub Zones; sent vs collected) —
// information only, never part of the reconciliation figures.
export function useAssignmentPreview(cashierId, periodStart, periodEnd, opts = {}) {
  const enabled = !!cashierId && !!periodStart && !!periodEnd;
  const qs = previewQs(cashierId, periodStart, periodEnd, opts);
  return useQuery({
    queryKey: ['v2', 'cashouts', 'assignment-preview', cashierId, periodStart, periodEnd, opts.level || 2, opts.receiverId || null],
    queryFn: () => apiClient.get(`/v2/cashouts/assignment-preview?${qs.toString()}`),
    enabled,
  });
}

// ---- Collector money chain, phase 2 (level-1 collector handovers) ----
// Collectors a level-1 handover can be made for (cashier: his scope; admin:
// the named receiving cashier's scope).
export function useLevel1Subjects(receiverId, enabled = true) {
  const qs = receiverId ? `?receiver_user_id=${encodeURIComponent(receiverId)}` : '';
  return useQuery({
    queryKey: ['v2', 'cashouts', 'level1-subjects', receiverId || null],
    queryFn: () => apiClient.get(`/v2/cashouts/level1-subjects${qs}`),
    enabled,
  });
}
// The cashier's "My collectors" page (read-only).
export function useMyCollectors({ dateFrom, dateTo, cashierUserId } = {}) {
  const qs = new URLSearchParams();
  if (dateFrom) qs.set('date_from', dateFrom);
  if (dateTo) qs.set('date_to', dateTo);
  if (cashierUserId) qs.set('cashier_user_id', String(cashierUserId));
  const query = qs.toString();
  return useQuery({
    queryKey: ['v2', 'cashouts', 'my-collectors', dateFrom || null, dateTo || null, cashierUserId || null],
    queryFn: () => apiClient.get(`/v2/cashouts/my-collectors${query ? `?${query}` : ''}`),
  });
}
