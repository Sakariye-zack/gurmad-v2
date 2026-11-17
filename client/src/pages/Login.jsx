import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Shield, ChevronRight } from 'lucide-react';
import { useAuth } from '../auth/AuthContext.jsx';
import { useToast } from '../components/ui/index.js';
import {
  MONO_FONT, hazardTape, dispatchFieldLabelStyle, dispatchInputStyle, dispatchFocusRing,
  DispatchStatChip, DispatchMedallion, HERO_IMAGES,
  AuthHero, authCardStyle, authEyebrowStyle, authTitleStyle, authSubtitleStyle, authPrimaryButtonStyle, authFooterStyle,
} from '../components/dispatchAuthKit.jsx';
import LanguageToggle from '../components/LanguageToggle.jsx';
import { useI18n } from '../i18n/I18nContext.jsx';
import { useCompanyName } from '../hooks/useSettings.js';

// GURMAD WASTE brand login — shares its visual kit (dispatchAuthKit.jsx)
// with PortalLogin.jsx, PortalSignup.jsx and collector/screens/
// LoginScreen.jsx so every auth surface reads as one system. This file
// holds only the staff-Login-specific layout (the split brand hero) and
// its own auth wiring — the brand restyle changed no behaviour.
export default function Login() {
  const { login, verifyTwoFactorLogin, loading } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const { t } = useI18n();
  const { data: companyNameData } = useCompanyName();
  const companyName = companyNameData?.data?.company_name || 'Gurmad';
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [require2FA, setRequire2FA] = useState(false);
  // V2-native 2FA (user-requested) sets this once the password step
  // succeeds; its presence is what tells submit() below to call
  // verifyTwoFactorLogin() on the next submit instead of login() again —
  // the legacy backend's own require2FA/userId flow (unrelated, older)
  // never sets this, so it keeps re-calling login() exactly as before.
  const [pendingToken, setPendingToken] = useState(null);
  const [focused, setFocused] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    try {
      if (pendingToken) {
        const result = await verifyTwoFactorLogin(pendingToken, token);
        toast.success('Welcome back');
        navigate(result.user?.role === 'collector' ? '/collector' : '/dashboard');
        return;
      }
      const result = await login(username, password, token);
      if (result.requiresV2TwoFA) {
        setPendingToken(result.pendingToken);
        setRequire2FA(true);
        setToken('');
        toast.success('Enter your 2FA code');
        return;
      }
      if (result.require2FA) {
        setRequire2FA(true);
        toast.success('Enter your 2FA code');
        return;
      }
      toast.success('Welcome back');
      // User-reported live (Phase 10): a collector signing in through
      // this staff form landed in the field-role bottom-tab shell
      // (MobileTabBar.jsx's "Home / My Batch / Collect"), which was built
      // for cashier (Collect -> Billing, a payment-recording page a
      // collector has no access to at all; My Batch -> Collection Cycles,
      // a read-only admin list with no click-through to actual assigned
      // work). None of it is the collector's real job. The fully-built,
      // purpose-made experience for that job already exists at /collector
      // (assignments, photo capture, offline sync) and shares this exact
      // same auth token/localStorage, so no second login is needed - just
      // send a collector there directly instead of into the mismatched
      // staff shell.
      navigate(result.user?.role === 'collector' ? '/collector' : '/dashboard');
    } catch (err) {
      toast.error(err.message || 'Login failed');
    }
  };

  return (
    <div className="gv-auth-page">
      <div style={{ height: '4px', background: hazardTape, flexShrink: 0 }} />

      <div className="gv-auth-split">
        {/* Brand hero — owner-supplied image (already carries the logo and
            company name, so no duplicate headline). Top banner on phones,
            left panel from 940px (design-system/auth.css). */}
        <AuthHero src={HERO_IMAGES.staff}>
          <p style={{ fontFamily: MONO_FONT, fontSize: '15px', color: 'var(--text-muted)', margin: 0, maxWidth: '560px', lineHeight: 1.6 }}>
            {t('login.heroSubtitle')}
          </p>
          <div style={{ display: 'flex', gap: '10px', marginTop: '16px', flexWrap: 'wrap' }}>
            <DispatchStatChip label={t('login.zones')} value="12+" />
            <DispatchStatChip label={t('login.trucks')} value="40+" />
            <DispatchStatChip label={t('login.uptime')} value="99.9%" />
          </div>
        </AuthHero>

        {/* Access card panel */}
        <div className="gv-auth-main">
          <div className="gv-auth-card" style={{ position: 'relative', width: '100%', maxWidth: '400px' }}>
            <div style={authCardStyle}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '20px' }}>
                <Shield size={14} color="var(--brand-ink)" />
                <span style={authEyebrowStyle}>{t('login.opsLabel')}</span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginBottom: '26px' }}>
                <DispatchMedallion fallback={<Shield size={24} color="var(--brand-ink)" />} />
                <div style={{ minWidth: 0 }}>
                  <h1 style={authTitleStyle}>{companyName}</h1>
                  <div style={authSubtitleStyle}>{t('login.staffPortal')}</div>
                </div>
              </div>

              <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div>
                  <label style={dispatchFieldLabelStyle}>{t('login.username')}</label>
                  <input
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    onFocus={() => setFocused('username')}
                    onBlur={() => setFocused(null)}
                    required
                    autoFocus
                    autoComplete="username"
                    style={{ ...dispatchInputStyle, ...dispatchFocusRing(focused === 'username') }}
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
                    required
                    autoComplete="current-password"
                    style={{ ...dispatchInputStyle, ...dispatchFocusRing(focused === 'password') }}
                  />
                </div>

                {require2FA && (
                  <div>
                    <label style={dispatchFieldLabelStyle}>{t('login.authCode')}</label>
                    {pendingToken && (
                      <p style={{ margin: '0 0 8px', fontSize: '12px', color: 'var(--text-muted)' }}>
                        Enter the 6-digit code from your authenticator app, or one of your backup codes.
                      </p>
                    )}
                    <input
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      onFocus={() => setFocused('token')}
                      onBlur={() => setFocused(null)}
                      maxLength={pendingToken ? 10 : 6}
                      autoFocus
                      style={{ ...dispatchInputStyle, ...dispatchFocusRing(focused === 'token'), letterSpacing: '0.3em', textAlign: 'center', fontWeight: 700 }}
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="gv-auth-submit"
                  style={authPrimaryButtonStyle(loading)}
                >
                  {loading ? t('collector.reauth.signingIn') : t('login.signIn')}
                  {!loading && <ChevronRight size={17} strokeWidth={2.5} />}
                </button>
              </form>
            </div>

            <div style={{ display: 'flex', justifyContent: 'center', marginTop: '12px' }}>
              <LanguageToggle />
            </div>

            <div style={{ ...authFooterStyle, marginTop: '8px' }}>
              <span style={{ width: '20px', height: '1px', background: 'var(--border-strong)' }} />
              {t('login.footer')}
              <span style={{ width: '20px', height: '1px', background: 'var(--border-strong)' }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
