import React, { useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Modal, Button } from '../../components/ui/index.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useSyncQueueContext } from '../SyncQueueContext.jsx';
import { fmtPair } from '../lib/money.js';
import '../collectorMoney.css';

// Logout guard (security review P1-2). Signing out would wipe this phone's
// local data, so it is BLOCKED while the collector has payments the server
// has not acknowledged (recorded, or kept as unapplied). There is no
// "discard" — the only ways forward are syncing them or staying signed in.
export function useLogoutGuard() {
  const { unsyncedPaymentsForLogout } = useSyncQueueContext();
  const [blocked, setBlocked] = useState(null); // null | { entries, unreadable }
  // Resolves true when logout may proceed.
  const check = async () => {
    const r = await unsyncedPaymentsForLogout();
    if (r.entries.length > 0 || r.unreadable > 0 || r.customers > 0) { setBlocked(r); return false; }
    return true;
  };
  return { blocked, setBlocked, check };
}

export default function UnsyncedPaymentsDialog({ blocked, onClose, onRecheck }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  if (!blocked) return null;
  const totals = { USD: 0, SLSH: 0 };
  for (const e of blocked.entries) totals[e.currency === 'SLSH' ? 'SLSH' : 'USD'] += Number(e.amount) || 0;
  const count = blocked.entries.length + blocked.unreadable;
  const customers = blocked.customers || 0;
  const syncNow = async () => {
    setBusy(true);
    try { await onRecheck(); } finally { setBusy(false); }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={t('cm.logout.blockedTitle')}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.close')}</Button>
          <Button icon={RefreshCw} onClick={syncNow} disabled={busy || !navigator.onLine}>{busy ? t('collector.sync.syncing') : t('collector.sync.syncNow')}</Button>
        </>
      )}
    >
      <div className="cm-banner cm-banner--danger" role="alert">
        <AlertTriangle size={16} aria-hidden="true" />
        <span>{count > 0 ? t('cm.logout.blockedBody', undefined, { n: count }) : t('cr.logout.blocked', undefined, { n: customers })}</span>
      </div>
      {count > 0 && customers > 0 && <p className="cm-muted">{t('cr.logout.blocked', undefined, { n: customers })}</p>}
      {blocked.entries.length > 0 && <div className="cm-total" style={{ fontSize: 22 }}>{fmtPair(totals, '')}</div>}
      {blocked.unreadable > 0 && <p className="cm-muted">{t('cm.logout.unreadable', undefined, { n: blocked.unreadable })}</p>}
      <p className="cm-muted" style={{ marginTop: 8 }}>{navigator.onLine ? t('cm.logout.howTo') : t('cm.logout.offline')}</p>
    </Modal>
  );
}
