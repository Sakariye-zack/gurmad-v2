import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient.js';
import { useAuth } from '../auth/AuthContext.jsx';

// Phase 5 — Complaints. UI consumes the authoritative /v2/complaints API
// only — no lifecycle/eligibility/RBAC logic is duplicated here.
// Phase 6 adds the escalation workflow (cashier / Group leader -> district
// manager); every rule (scope, state machine, note length) is enforced by the
// server, the UI only asks and shows the answer.

export const COMPLAINTS_PAGE_SIZE = 25;

export function useComplaints(params = {}) {
  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  const page = params.page || 1;
  qs.set('limit', String(COMPLAINTS_PAGE_SIZE));
  qs.set('offset', String((page - 1) * COMPLAINTS_PAGE_SIZE));
  return useQuery({
    queryKey: ['v2', 'complaints', 'list', params.status || '', page],
    queryFn: () => apiClient.get(`/v2/complaints?${qs.toString()}`),
    placeholderData: (prev) => prev,
  });
}
export function useComplaint(id) {
  return useQuery({ queryKey: ['v2', 'complaints', 'detail', id], queryFn: () => apiClient.get(`/v2/complaints/${id}`), enabled: !!id });
}

// Head-count for the sidebar badge: escalated complaints waiting on a
// manager / admin, or the open complaints of a cashier's Sub Zones.
export function useComplaintCounts() {
  const { user } = useAuth();
  const role = String(user?.role || '').toLowerCase();
  return useQuery({
    queryKey: ['v2', 'complaints', 'counts'],
    queryFn: () => apiClient.get('/v2/complaints/counts'),
    enabled: ['admin', 'gudoomiye', 'cashier'].includes(role),
    staleTime: 30 * 1000,
    select: (res) => res?.data || { kind: 'none', count: 0 },
  });
}

function useInvalidate(id) {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ['v2', 'complaints'] });
    if (id) qc.invalidateQueries({ queryKey: ['v2', 'complaints', 'detail', id] });
  };
}
export function useCreateComplaint() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (data) => apiClient.post('/v2/complaints', data), onSuccess: invalidate });
}
// arg: a status string, or { status, note } (a note is required by the server
// to resolve an escalated complaint).
export function useUpdateComplaintStatus(id) {
  const invalidate = useInvalidate(id);
  return useMutation({
    mutationFn: (arg) => {
      const body = typeof arg === 'string' ? { status: arg } : arg;
      return apiClient.put(`/v2/complaints/${id}/status`, body);
    },
    onSuccess: invalidate,
  });
}
export function useAssignComplaint(id) {
  const invalidate = useInvalidate(id);
  return useMutation({ mutationFn: (employeeId) => apiClient.put(`/v2/complaints/${id}/assign`, { employee_id: employeeId }), onSuccess: invalidate });
}
export function useSetComplaintPriority(id) {
  const invalidate = useInvalidate(id);
  return useMutation({ mutationFn: (priority) => apiClient.put(`/v2/complaints/${id}/priority`, { priority }), onSuccess: invalidate });
}
export function useReplyToComplaint(id) {
  const invalidate = useInvalidate(id);
  return useMutation({ mutationFn: (reply) => apiClient.put(`/v2/complaints/${id}/reply`, { reply }), onSuccess: invalidate });
}
export function useEscalateComplaint(id) {
  const invalidate = useInvalidate(id);
  return useMutation({ mutationFn: (note) => apiClient.post(`/v2/complaints/${id}/escalate`, { note }), onSuccess: invalidate });
}
export function useReturnComplaint(id) {
  const invalidate = useInvalidate(id);
  return useMutation({ mutationFn: (note) => apiClient.post(`/v2/complaints/${id}/return`, { note }), onSuccess: invalidate });
}
export function useComplaintNote(id) {
  const invalidate = useInvalidate(id);
  return useMutation({ mutationFn: (note) => apiClient.post(`/v2/complaints/${id}/notes`, { note }), onSuccess: invalidate });
}
// The leader's own status updates: { status: 'in_progress' | 'resolved', note? }.
export function useComplaintProgress(id) {
  const invalidate = useInvalidate(id);
  return useMutation({ mutationFn: (body) => apiClient.post(`/v2/complaints/${id}/progress`, body), onSuccess: invalidate });
}
