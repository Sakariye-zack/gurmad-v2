import React, { useEffect, useState } from 'react';
import { Outlet, useNavigate } from 'react-router-dom';
import { apiClient } from '../lib/apiClient.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { deriveKeyFromToken, hasKey, setRecoveryKey, currentKeyOwnerId } from './lib/collectorCrypto.js';
import { getAllQueueEntries, recoverPaymentRows } from './lib/collectorStore.js';
import { useI18n } from '../i18n/I18nContext.jsx';

// Loads this user's recovery key (online only) and brings back his own
// queued payments that an earlier session's key can no longer read.
async function recoverOwnPayments() {
  if (!navigator.onLine) return;
  try {
    const res = await apiClient.get('/v2/collection-sync/queue-key');
    if (res?.data?.key && res.data.user_id === currentKeyOwnerId()) {
      await setRecoveryKey(res.data.key, res.data.user_id);
      await recoverPaymentRows(res.data.user_id);
    }
  } catch {
    // Offline / not a collector account: payment rows stay as they are
    // (never deleted) and recovery is tried again at the next app start.
  }
}
import { SyncQueueProvider } from './SyncQueueContext.jsx';
import ReauthModal from './screens/ReauthModal.jsx';

// Field Collector Mobile — Implementation Spec §9/§17. Owns the encryption-
// key lifecycle and the app-wide reauthentication prompt. Mounted once,
// above every /collector/* route.
export default function CollectorApp() {
  const { isAuthenticated } = useAuth();
  const [keyReady, setKeyReady] = useState(hasKey());
  const [orphanedCount, setOrphanedCount] = useState(0);
  const [foreignPayments, setForeignPayments] = useState(0);
  const [showOrphanNotice, setShowOrphanNotice] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const navigate = useNavigate();

  // §9: the key is deterministically re-derivable from the CURRENT JWT
  // string (already persisted by AuthContext for its own, pre-existing
  // reasons — this does not persist the key itself, only reuses an
  // already-persisted value as the key's input). A page reload with the
  // SAME still-valid token therefore recovers decryption automatically;
  // only an actual new login (different token) or logout truly changes it.
  useEffect(() => {
    (async () => {
      if (!isAuthenticated) return;
      if (!hasKey()) {
        const token = apiClient.getToken();
        if (token) {
          await deriveKeyFromToken(token);
          await recoverOwnPayments();
          setKeyReady(true);
        }
      }
      const { orphanedCount: o, orphanedPayments: op } = await getAllQueueEntries();
      setOrphanedCount(o - op.length);
      setForeignPayments(op.length);
      if (o - op.length > 0) setShowOrphanNotice(true);
    })();
  }, [isAuthenticated]);

  const handleRequiresReauth = () => setShowReauth(true);
  const handleStaleOrInvalid = () => {
    // §7 outcome mapping: rejected_stale/rejected_invalid_state trigger an
    // assignment refresh — surfaced by re-navigating to Assignments, which
    // re-mounts useAssignments and its trigger-1 fetch.
    navigate('/collector');
  };

  // Hardening finding (paired with H-FC-1): the orphan check previously ran
  // only on this component's own mount — a reauthentication event (same-
  // collector rotation via deriveKeyForReauth, or a genuinely different
  // collector logging in on the same device) can change what's decryptable
  // AFTER mount, and that change was never re-surfaced to the collector.
  // Re-checking here closes that gap without adding any new UI surface.
  const handleReauthSuccess = async () => {
    setShowReauth(false);
    await recoverOwnPayments();
    const { orphanedCount: o, orphanedPayments: op } = await getAllQueueEntries();
    setOrphanedCount(o - op.length);
    setForeignPayments(op.length);
    if (o - op.length > 0) setShowOrphanNotice(true);
  };

  if (!keyReady) return null; // brief, near-instant — key derivation is fast

  return (
    <SyncQueueProvider onRequiresReauth={handleRequiresReauth} onStaleOrInvalid={handleStaleOrInvalid}>
      {foreignPayments > 0 && <ForeignPaymentsBanner count={foreignPayments} />}
      {showOrphanNotice && orphanedCount > 0 && (
        <OrphanBanner count={orphanedCount} onDismiss={() => setShowOrphanNotice(false)} />
      )}
      <ReauthModal open={showReauth} onSuccess={handleReauthSuccess} />
      <Outlet />
    </SyncQueueProvider>
  );
}

// Payments taken on this phone by ANOTHER collector that were never sent:
// kept (never deleted, never dismissable) until that collector signs in on
// this phone and they sync.
function ForeignPaymentsBanner({ count }) {
  const { t } = useI18n();
  return (
    <div role="alert" style={{
      background: 'var(--danger-bg)', color: 'var(--danger)', padding: '10px 16px',
      fontSize: '13px', fontWeight: 700, textAlign: 'center', borderBottom: '1px solid var(--danger)',
    }}>
      {t('cm.foreign.banner', undefined, { n: count })}
    </div>
  );
}

function OrphanBanner({ count, onDismiss }) {
  return (
    <div style={{
      background: 'var(--warning-bg)', color: 'var(--warning)', padding: '10px 16px',
      fontSize: '13px', fontWeight: 700, textAlign: 'center',
    }}>
      {count} previously queued {count === 1 ? 'visit' : 'visits'} could not be recovered after this restart
      — please review Today's Assignments and re-record if needed.{' '}
      <button onClick={onDismiss} style={{ background: 'none', border: 'none', textDecoration: 'underline', cursor: 'pointer', color: 'inherit', fontWeight: 700 }}>
        Dismiss
      </button>
    </div>
  );
}
