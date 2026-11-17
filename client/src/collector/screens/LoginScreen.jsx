import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Truck as TruckIcon, ChevronRight, MapPin } from 'lucide-react';
import { useAuth } from '../../auth/AuthContext.jsx';
import { apiClient } from '../../lib/apiClient.js';
import { useCompanyName } from '../../hooks/useSettings.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import LanguageToggle from '../../components/LanguageToggle.jsx';
import { deriveKeyFromToken } from '../lib/collectorCrypto.js';
import {
  DISPLAY_FONT, MONO_FONT, hazardTape, dispatchFieldLabelStyle, dispatchInputStyle, dispatchFocusRing,
  DispatchMedallion, AuthBanner, HERO_IMAGES,
  authCardStyle, authEyebrowStyle, authTitleStyle, authSubtitleStyle, authPrimaryButtonStyle, authFooterStyle,
} from '../../components/dispatchAuthKit.jsx';

// Screen 6.1 (Decisions §17). Reuses useAuth().login() exactly as the
// existing desktop Login page does — the desktop pages/Login.jsx file
// itself is not imported or modified; this is a separate entry point for
// the Collector Mobile route tree only, per §7's "reuse the architecture,
// not necessarily the exact page component" allowance (no auth logic is
// duplicated — only the surrounding screen/navigation differs).
//
// Visual design shares the same "fleet dispatch manifest" kit as
// pages/Login.jsx and portal/pages/PortalLogin.jsx (dispatchAuthKit.jsx)
// — single-column, no split hero (this screen is always mobile-width by
// design), with a compact crop of the brand hero image (truck in frame)
// above the card. Zero functional change from the
// original: identical login()/deriveKeyFromToken()/navigate calls.
export default function LoginScreen() {
  const { login, loading } = useAuth();
  const navigate = useNavigate();
  const { t } = useI18n();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [focused, setFocused] = useState(null);
  // System name — user-requested ('meel kasta oo magaca system ku ka soo
  // muuqanayo waa in aan markan update gareeyo'). Public endpoint (see
  // its own comment) — reachable before login, no token needed.
  const { data: companyNameData } = useCompanyName();
  const companyName = companyNameData?.data?.company_name || 'GURMAD';

  const submit = async (e) => {
    e.preventDefault();
    setError(null);
    try {
      const result = await login(username, password, '');
      if (result.require2FA || result.requiresV2TwoFA) {
        setError(t('collector.login.no2fa'));
        return;
      }
      await deriveKeyFromToken(apiClient.getToken());
      // Account security: a role that must enrol in 2FA (admin/gudoomiye)
      // is sent to Account Security; a forced password change is handled
      // by CollectorRequireAuth on the /collector route itself.
      if (result.user?.must_enroll_2fa && !result.user?.must_change_password) {
        navigate('/account/security');
        return;
      }
      navigate('/collector');
    } catch (err) {
      setError(err.message || t('collector.reauth.failed'));
    }
  };

  if (!navigator.onLine) {
    return (
      <div className="gv-auth-page">
        <div style={{ height: '4px', background: hazardTape, flexShrink: 0 }} />
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px' }}>
          <div style={{ ...authCardStyle, padding: '28px', textAlign: 'center', maxWidth: '340px' }}>
            <h3 style={{ fontFamily: DISPLAY_FONT }}>{t('collector.login.noConnection')}</h3>
            <p style={{ color: 'var(--text-muted)', fontSize: '13px', fontFamily: MONO_FONT }}>{t('collector.login.connect')}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="gv-auth-page">
      <div style={{ height: '4px', background: hazardTape, flexShrink: 0 }} />

      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px', position: 'relative', overflow: 'hidden' }}>
        <div style={{ position: 'absolute', top: '10px', right: '10px', zIndex: 2 }}><LanguageToggle /></div>
        <div className="gv-auth-card" style={{ position: 'relative', width: '100%', maxWidth: '380px' }}>
          <AuthBanner src={HERO_IMAGES.collector} />
          <div
            style={{ ...authCardStyle, padding: '30px 26px 26px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '20px' }}>
              <MapPin size={14} color="var(--accent-ink)" />
              <span style={authEyebrowStyle}>
                {t('collector.login.appLabel')}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginBottom: '24px' }}>
              <DispatchMedallion fallback={<TruckIcon size={22} color="var(--brand-ink)" />} />
              <div>
                <h1 style={{ ...authTitleStyle, fontSize: '22px' }}>
                  {t('collector.role')}
                </h1>
                <div style={authSubtitleStyle}>
                  {t('collector.login.fieldUnit', undefined, { company: companyName })}
                </div>
              </div>
            </div>

            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label style={dispatchFieldLabelStyle}>{t('login.username')}</label>
                <input
                  autoFocus
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  onFocus={() => setFocused('username')}
                  onBlur={() => setFocused(null)}
                  style={{ ...dispatchInputStyle, padding: '14px', fontSize: '16px', minHeight: '44px', ...dispatchFocusRing(focused === 'username') }}
                />
              </div>
              <div>
                <label style={dispatchFieldLabelStyle}>{t('login.password')}</label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onFocus={() => setFocused('password')}
                  onBlur={() => setFocused(null)}
                  style={{ ...dispatchInputStyle, padding: '14px', fontSize: '16px', minHeight: '44px', ...dispatchFocusRing(focused === 'password') }}
                />
              </div>

              {error && (
                <div style={{ background: 'var(--danger-bg)', color: 'var(--danger)', padding: '10px 12px', borderRadius: '10px', fontSize: '13px', fontFamily: MONO_FONT }}>
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="gv-auth-submit"
                style={{ ...authPrimaryButtonStyle(loading), marginTop: '4px' }}
              >
                {loading ? t('collector.reauth.signingIn') : t('login.signIn')}
                {!loading && <ChevronRight size={17} strokeWidth={2.5} />}
              </button>
            </form>
          </div>

          <div style={authFooterStyle}>
            {t('login.footer')}
          </div>
        </div>
      </div>
    </div>
  );
}
