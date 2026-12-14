import React, { useEffect, useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { Home, ClipboardList, RefreshCw, ShieldAlert, LogOut, UserPlus } from 'lucide-react';
import { useSyncQueueContext } from './SyncQueueContext.jsx';
import { useAuth } from '../auth/AuthContext.jsx';
import CompanyLogo from '../components/CompanyLogo.jsx';
import NotificationBell from '../components/notifications/NotificationBell.jsx';
import { ConfirmDialog } from '../components/ui/index.js';
import { purgeAllLocalData } from './lib/collectorStore.js';
import { discardKey } from './lib/collectorCrypto.js';
import { apiClient } from '../lib/apiClient.js';
import { useCompanyName } from '../hooks/useSettings.js';
import { useI18n } from '../i18n/I18nContext.jsx';
import LanguageToggle from '../components/LanguageToggle.jsx';
import UnsyncedPaymentsDialog, { useLogoutGuard } from './screens/UnsyncedPaymentsDialog.jsx';

// Live truck location (Map → live trucks). Every 30 s while this shell is
// mounted (the collector is logged in and the app is open — the shell wraps
// every screen), take one current position reading and POST it. Bounded 5 s
// timeout; missing/denied permission silently skips the cycle; a failed or
// ineligible ping (POST /v2/collection-sync/location no-ops when this
// collector has no active batch) never surfaces to the collector. A new
// cycle is skipped while the previous reading/request is still in flight,
// so a slow GPS fix or network never stacks requests. getCurrentPosition,
// not watchPosition: one fresh fix per interval, no continuous GPS lock.
// maximumAge lets the OS reuse a fix up to 20 s old instead of waking the
// GPS radio again (battery). No pings while the page is hidden.
const LOCATION_PING_INTERVAL_MS = 30 * 1000;
function useLocationPing() {
  useEffect(() => {
    if (!navigator.geolocation) return undefined;
    let inFlight = false;
    let cancelled = false;
    let lastPingAt = 0;
    function ping() {
      if (inFlight || cancelled || document.hidden) return;
      inFlight = true;
      lastPingAt = Date.now();
      let settled = false;
      const done = () => { if (settled) return; settled = true; clearTimeout(geoGuard); inFlight = false; };
      // Safety net for a geolocation request that never answers (e.g. a
      // permission prompt left open). Cleared as soon as a position arrives,
      // so it never releases the lock while the POST itself is in flight.
      const geoGuard = setTimeout(done, 60000);
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          clearTimeout(geoGuard);
          if (cancelled) return done();
          apiClient.post('/v2/collection-sync/location', { lat: pos.coords.latitude, lng: pos.coords.longitude })
            .catch(() => {})
            .finally(done); // released only when the POST settles
        },
        done, // denied/unavailable — silently skip this cycle, try again next interval
        { timeout: 5000, maximumAge: 20000 }
      );
    }
    ping(); // first ping immediately on mount, not after waiting a full interval
    const id = setInterval(ping, LOCATION_PING_INTERVAL_MS);
    // Hidden (screen off / other app): no pings. On return, ping at once —
    // but at most once per 25 s, so app switching cannot spam pings.
    const onVisible = () => { if (!document.hidden && Date.now() - lastPingAt >= 25000) ping(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { cancelled = true; clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, []);
}

// Field Collector Mobile — Implementation Spec §6/§24. A lightweight,
// mobile-first shell distinct from the desktop staff AppShell (large touch
// targets, one-handed bottom-nav reach, per Discovery §13's field-usability
// findings) — not a redesign of the existing desktop design system, which
// this shell still consumes via components/ui/* throughout every screen.
//
// Top app bar (user-requested, Phase 10) — every screen in this shell
// previously opened straight into content with no persistent header at
// all; logout was reachable only by navigating into Account -> scrolling
// to Active Sessions -> Log out, three steps for something every native
// mobile app puts one tap away. Logo + collector's own name here (not a
// generic "GURMAD V2" — this shell is field-worker-facing, the wordmark
// carries less than knowing who's signed in) + a one-tap logout icon.
export default function CollectorShell() {
  const { activeCount } = useSyncQueueContext();
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { t } = useI18n();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  // System name — user-requested ('meel kasta oo magaca system ku ka soo
  // muuqanayo waa in aan markan update gareeyo').
  const { data: companyNameData } = useCompanyName();
  const companyName = companyNameData?.data?.company_name || 'GURMAD';
  useLocationPing();

  // Identical sequence to AccountScreen.jsx's own doLogout() (purge local
  // data -> discard the in-memory encryption key -> AuthContext logout()
  // -> navigate) — duplicated here rather than refactored into one shared
  // helper only because AccountScreen.jsx's own header explicitly frames
  // that file as the sole place this orchestration lives; kept the exact
  // same steps and ordering so the two never drift into different logout
  // behavior for the same shell.
  const guard = useLogoutGuard();
  const doLogout = async () => {
    setLoggingOut(true);
    // Payments the server has not acknowledged block the logout (never
    // purged — security review P1-2): sync first, else explain and stop.
    if (!(await guard.check())) { setLoggingOut(false); setConfirmOpen(false); return; }
    try {
      await purgeAllLocalData();
    } catch {
      // eslint-disable-next-line no-console
      console.error('collector_logout_purge_failed');
    } finally {
      discardKey();
      logout();
      navigate('/collector/login');
    }
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--bg)' }}>
      <header style={{
        position: 'sticky', top: 0, zIndex: 40, display: 'flex', alignItems: 'center', gap: '10px',
        padding: '12px 16px', background: 'var(--surface)', borderBottom: '1px solid var(--border)',
      }}>
        <CompanyLogo height={26} fallback={<span style={{ fontWeight: 900, fontSize: '15px', color: 'var(--brand-ink)' }}>{companyName}</span>} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: '13px', fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {user?.full_name || user?.username}
          </div>
          <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{user?.zone || t('collector.role')}</div>
        </div>
        <LanguageToggle />
        <NotificationBell to="/collector/notifications" />
        <button
          onClick={() => setConfirmOpen(true)}
          aria-label={t('collector.logout')}
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', width: '40px', height: '40px',
            borderRadius: 'var(--radius-md)', border: '1px solid var(--border)', background: 'var(--bg)',
            color: 'var(--text-muted)', cursor: 'pointer',
          }}
        >
          <LogOut size={17} />
        </button>
      </header>

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={doLogout}
        title={t('collector.logout')}
        message={t('collector.logoutMessage')}
        confirmLabel={t('collector.logout')}
        danger
        isLoading={loggingOut}
      />
      <UnsyncedPaymentsDialog
        blocked={guard.blocked}
        onClose={() => guard.setBlocked(null)}
        onRecheck={async () => { if (await guard.check()) guard.setBlocked(null); }}
      />

      <main style={{ flex: 1, padding: '16px', paddingBottom: '84px', maxWidth: '520px', margin: '0 auto', width: '100%' }}>
        <Outlet />
      </main>
      <nav style={{
        position: 'fixed', bottom: 0, left: 0, right: 0, background: 'var(--surface)',
        borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-around',
        padding: '8px 0 max(8px, env(safe-area-inset-bottom))', zIndex: 50,
      }}>
        <NavTab to="/collector" icon={Home} label={t('collector.nav.home')} end />
        <NavTab to="/collector/assignments" icon={ClipboardList} label={t('collector.nav.assignments')} />
        <NavTab to="/collector/customers" icon={UserPlus} label={t('cr.nav.customers')} />
        <NavTab to="/collector/sync" icon={RefreshCw} label={t('collector.nav.sync')} badge={activeCount} />
        <NavTab to="/collector/account" icon={ShieldAlert} label={t('collector.nav.account')} />
      </nav>
    </div>
  );
}

function NavTab({ to, icon: Icon, label, end, badge }) {
  return (
    <NavLink to={to} end={end} style={({ isActive }) => ({
      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px',
      padding: '8px 8px', minWidth: '56px', minHeight: '44px', textDecoration: 'none',
      color: isActive ? 'var(--brand-ink)' : 'var(--text-muted)', fontWeight: 700, fontSize: '11px', position: 'relative',
    })}>
      <div style={{ position: 'relative' }}>
        <Icon size={22} />
        {badge > 0 && (
          <span style={{
            position: 'absolute', top: '-6px', right: '-8px', background: 'var(--danger)', color: 'var(--on-danger)',
            borderRadius: '10px', fontSize: '10px', fontWeight: 800, minWidth: '16px', height: '16px',
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 3px',
          }}>{badge}</span>
        )}
      </div>
      {label}
    </NavLink>
  );
}
