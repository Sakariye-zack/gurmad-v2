import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient.js';

// Module 9 — Dashboard. Consumes the already-composed, already-computed
// /v2/dashboard/summary response only — no total is ever recalculated
// here (same non-negotiable rule as Module 8).
export function useDashboardSummary(period = 'today') {
  return useQuery({
    queryKey: ['v2', 'dashboard', 'summary', period],
    queryFn: () => apiClient.get(`/v2/dashboard/summary?period=${period}`),
  });
}

// F7 — the "Today" operations panel (admin / gudoomiye only).
export function useOperationsToday(enabled = true) {
  return useQuery({
    queryKey: ['v2', 'dashboard', 'operations-today'],
    queryFn: () => apiClient.get('/v2/dashboard/operations-today'),
    enabled,
    refetchInterval: 60 * 1000,
  });
}

// Setup checklist — what blocks automatic daily lists (admin / gudoomiye only).
export function useSetupHealth(enabled = true) {
  return useQuery({
    queryKey: ['v2', 'dashboard', 'setup-health'],
    queryFn: () => apiClient.get('/v2/dashboard/setup-health'),
    enabled,
    staleTime: 60 * 1000,
  });
}

// Trends charts (admin / gudoomiye / zone accountant). Read-only series from
// GET /v2/dashboard/charts; the previous period stays on screen while a new
// one loads (no layout jump).
export function useDashboardCharts(days, enabled = true) {
  return useQuery({
    queryKey: ['v2', 'dashboard', 'charts', days],
    queryFn: () => apiClient.get(`/v2/dashboard/charts?days=${days}`),
    enabled,
    staleTime: 60 * 1000,
    placeholderData: (prev) => prev,
  });
}
