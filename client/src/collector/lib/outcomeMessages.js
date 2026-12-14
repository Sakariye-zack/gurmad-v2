// Field Collector Mobile — Implementation Spec §12. The ONE place backend
// outcome vocabulary is translated to Collector-facing language. No screen
// may render a raw outcome string, action_uuid, or server error text —
// every render path for a sync outcome must go through this function.
const MESSAGES = {
  accepted: { key: 'collector.outcome.recorded', text: 'Visit recorded', tone: 'success' },
  already_applied: { key: 'collector.outcome.recorded', text: 'Visit recorded', tone: 'success' },
  rejected_stale: { key: 'collector.outcome.stale', text: "This customer's status has changed — refreshing your list", tone: 'warning' },
  rejected_invalid_state: { key: 'collector.outcome.invalidState', text: 'This task is no longer assigned to you — refreshing your list', tone: 'warning' },
  rejected_geofence: { key: 'collector.outcome.geofence', text: 'Too far from the house — visit not recorded', tone: 'danger' },
  rejected_no_gps: { key: 'collector.outcome.noGps', text: 'No GPS — visit not recorded. Turn on location and mark again', tone: 'danger' },
  requires_reauthentication: { key: 'collector.outcome.reauth', text: 'Please sign in again to sync your visits', tone: 'info' },
  technical_error: { key: 'collector.outcome.technical', text: "Couldn't sync — will retry automatically", tone: 'info' },
  captured: { key: 'collector.outcome.queued', text: 'Queued — not yet synced', tone: 'info' },
};

export function outcomeMessage(outcomeOrState) {
  return MESSAGES[outcomeOrState] || { key: 'collector.outcome.queued', text: 'Queued — not yet synced', tone: 'info' };
}

// Collector money (phase 1): the same single translation layer for queued
// PAYMENT actions. A rejected payment says why (from the server's machine
// code, never its text) and that it was NOT recorded.
const PAYMENT_MESSAGES = {
  accepted: { key: 'cm.outcome.recorded', text: 'Payment recorded', tone: 'success' },
  already_applied: { key: 'cm.outcome.recorded', text: 'Payment recorded', tone: 'success' },
  technical_error: { key: 'cm.outcome.retry', text: 'Payment not sent yet — will retry automatically', tone: 'info' },
  captured: { key: 'cm.outcome.queued', text: 'Queued — will sync', tone: 'info' },
};
const PAYMENT_REJECT_KEYS = {
  NOT_YOUR_CUSTOMER: 'cm.rejected.notYours',
  OVERPAYMENT: 'cm.rejected.overpayment',
  ALREADY_PAID: 'cm.rejected.alreadyPaid',
  DUPLICATE_REFERENCE: 'cm.rejected.duplicateRef',
  NO_EXCHANGE_RATE: 'cm.rejected.noRate',
  INVOICE_VOIDED: 'cm.rejected.voided',
  WRITTEN_OFF: 'cm.rejected.writtenOff',
};

// Collector-registered customers (phase 5): same single translation layer.
// A terminal refusal says why (from the server's machine code, never its text).
const CUSTOMER_REJECT_KEYS = {
  DUPLICATE_CUSTOMER: 'cr.err.duplicate',
  DUPLICATE: 'cr.err.door',
  DR7_BLOCK: 'cr.err.dr7',
  NOT_YOUR_SUBZONE: 'cr.err.subzone',
  SUBZONE_REQUIRED: 'cr.form.subzoneChoose',
  NO_SUBZONE: 'cr.err.notReady',
  NO_COLLECTOR_PROFILE: 'cr.err.notReady',
  VALIDATION: 'cr.err.validation',
};
export function customerErrorKey(code) {
  return CUSTOMER_REJECT_KEYS[code] || (code === 'NO_APPROVER' ? 'cr.err.noApprover' : code === 'RATE_LIMITED' ? 'cr.err.rateLimit' : 'cr.err.generic');
}
export function customerOutcomeMessage(entry) {
  const o = entry.last_outcome || entry.sync_state;
  if (o === 'accepted' || o === 'already_applied') return { key: 'cr.outcome.sent', text: 'Sent for approval', tone: 'success' };
  if (o === 'rejected_invalid_state') return { key: customerErrorKey(entry.last_code), text: 'Not accepted', tone: 'danger' };
  if (o === 'technical_error' && entry.last_code === 'NO_APPROVER') return { key: 'cr.outcome.noApprover', text: 'Waiting for an approver', tone: 'warning' };
  if (o === 'technical_error' && entry.last_code === 'RATE_LIMITED') return { key: 'cr.outcome.rateLimited', text: 'Daily limit reached', tone: 'warning' };
  if (o === 'technical_error') return { key: 'cr.outcome.retry', text: 'Not sent yet', tone: 'info' };
  return { key: 'cr.outcome.queued', text: 'Queued', tone: 'info' };
}

export function paymentOutcomeMessage(entry) {
  const o = entry.last_outcome || entry.sync_state;
  if (o === 'rejected_invalid_state' || o === 'rejected_stale') {
    return { key: PAYMENT_REJECT_KEYS[entry.last_code] || 'cm.rejected.generic', text: 'Payment NOT recorded', tone: 'danger', reported: !!entry.unapplied };
  }
  if (o === 'technical_error' && (entry.last_code === 'ZAAD_IN_PROGRESS' || entry.last_code === 'PAYMENT_UNCONFIRMED')) {
    return { key: 'cm.outcome.zaadWait', text: 'Waiting: a ZAAD payment on this invoice is being checked — will retry', tone: 'warning' };
  }
  if (o === 'technical_error' && entry.last_code === 'RATE_LIMITED') {
    return { key: 'cm.outcome.rateLimited', text: 'Too many payments this hour — will send later', tone: 'warning' };
  }
  return PAYMENT_MESSAGES[o] || PAYMENT_MESSAGES.captured;
}
