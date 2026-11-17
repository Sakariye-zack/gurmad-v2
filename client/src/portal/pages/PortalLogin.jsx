import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { User, Lock, ChevronRight, MapPin } from 'lucide-react';
import { usePortalAuth } from '../PortalAuthContext.jsx';
import {
  MONO_FONT, hazardTape, dispatchFieldLabelStyle, dispatchInputStyle, dispatchFocusRing,
  DispatchMedallion, AuthHero, HERO_IMAGES,
  authCardStyle, authEyebrowStyle, authTitleStyle, authSubtitleStyle, authPrimaryButtonStyle, authFooterStyle,
} from '../../components/dispatchAuthKit.jsx';
import { useI18n } from '../../i18n/I18nContext.jsx';
import LanguageToggle from '../../components/LanguageToggle.jsx';

// Same "fleet dispatch manifest" visual kit as the staff Login page and
// the Collector LoginScreen (dispatchAuthKit.jsx), toned for a customer
// audience — no ops-panel/HUD hero, no "TERMINAL" language, softer
// eyebrow copy ("Track your collection account" rather than "Access
// Terminal"). Zero functional change from the original: identical
// usePortalAuth().login() call, identical error handling, identical
// forgot-password link.
// Risk fix 10: an account created from an approved signup request must be
// activated with the 6-digit code the office read out on the call-back.
// Login with phone + password then answers ACTIVATION_REQUIRED (no session)
// and this page switches to an "Enter the activation code" step.
function activationMessage(err, t) {
  if (!err) return null;
  if (err.code === 'ACTIVATION_LOCKED') return t('rf.act.lockedMsg');
  if (err.code === 'ACTIVATION_EXPIRED') return t('rf.act.expiredMsg');
  if (err.code === 'ACTIVATION_CODE_INVALID') return t('rf.act.wrong', undefined, { n: err.details?.attempts_left ?? 0 });
  return err.message || t('portal.login.failed');
}

export default function PortalLogin() {
  const { login, activate, loading } = usePortalAuth();
  const navigate = useNavigate();
  const { t } = useI18n();
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [focused, setFocused] = useState(null);
  const [step, setStep] = useState('login'); // login | activate
  const [code, setCode] = useState('');

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    try {
      if (step === 'activate') {
        await activate(phone, password, code);
      } else {
        await login(phone, password);
      }
      navigate('/portal');
    } catch (err) {
      if (step === 'login' && err.code === 'ACTIVATION_REQUIRED') {
        const st = err.details?.activation_status;
        setStep('activate');
        setCode('');
        if (st === 'locked') setError(t('rf.act.lockedMsg'));
        else if (st === 'expired') setError(t('rf.act.expiredMsg'));
        return;
      }
      setError(step === 'activate' ? activationMessage(err, t) : (err.message || t('portal.login.failed')));
    }
  }

  return (
    <div className="gv-auth-page">
      <div style={{ height: '4px', background: hazardTape, flexShrink: 0 }} />

      <div className="gv-auth-split">
        <AuthHero src={HERO_IMAGES.portal} />
        <div className="gv-auth-main">
          <div style={{ position: 'absolute', top: '10px', right: '10px', zIndex: 2 }}><LanguageToggle /></div>

        <div className="gv-auth-card" style={{ position: 'relative', width: '100%', maxWidth: '400px' }}>
          <form
            onSubmit={handleSubmit}
            style={{ ...authCardStyle, padding: '34px 32px 30px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '22px' }}>
              <MapPin size={14} color="var(--accent-ink)" />
              <span style={authEyebrowStyle}>
                {t('portal.login.label')}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginBottom: '26px' }}>
              <DispatchMedallion fallback={null} />
              <div>
                <h1 style={{ ...authTitleStyle, fontSize: '24px' }}>
                  {t('portal.myAccount')}
                </h1>
                <div style={authSubtitleStyle}>
                  {t('portal.login.tagline')}
                </div>
              </div>
            </div>

            {error && (
              <div style={{ background: 'var(--danger-bg)', color: 'var(--danger)', padding: '10px 12px', borderRadius: '10px', fontSize: '13px', marginBottom: '16px', fontFamily: MONO_FONT }}>
                {error}
              </div>
            )}

            {step === 'activate' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div>
                  <h2 style={{ margin: '0 0 6px', fontSize: '17px', fontWeight: 700, color: 'var(--text)' }}>{t('rf.act.enterTitle')}</h2>
                  <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-muted)' }}>{t('rf.act.enterBody')}</p>
                </div>
                <div>
                  <label style={dispatchFieldLabelStyle} htmlFor="portal-activation-code">{t('rf.act.codeLabel')}</label>
                  <input
                    id="portal-activation-code"
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    onFocus={() => setFocused('code')}
                    onBlur={() => setFocused(null)}
                    required
                    autoFocus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="\d{6}"
                    maxLength={6}
                    style={{ ...dispatchInputStyle, fontFamily: MONO_FONT, fontSize: '24px', letterSpacing: '0.3em', textAlign: 'center', ...dispatchFocusRing(focused === 'code') }}
                  />
                </div>
                <button
                  type="submit"
                  disabled={loading || code.length !== 6}
                  className="gv-auth-submit"
                  style={authPrimaryButtonStyle(loading || code.length !== 6)}
                >
                  {loading ? t('collector.reauth.signingIn') : t('rf.act.submit')}
                </button>
                <button
                  type="button"
                  onClick={() => { setStep('login'); setError(null); setCode(''); }}
                  style={{ background: 'none', border: 'none', fontFamily: MONO_FONT, fontSize: '12px', color: 'var(--brand-ink)', cursor: 'pointer' }}
                >
                  {t('rf.act.back')}
                </button>
              </div>
            ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div>
                <label style={dispatchFieldLabelStyle}>{t('portal.login.phone')}</label>
                <div style={{ position: 'relative' }}>
                  <User size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
                  <input
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    onFocus={() => setFocused('phone')}
                    onBlur={() => setFocused(null)}
                    required
                    autoFocus
                    type="tel"
                    autoComplete="tel"
                    style={{ ...dispatchInputStyle, paddingLeft: '38px', ...dispatchFocusRing(focused === 'phone') }}
                  />
                </div>
              </div>

              <div>
                <label style={dispatchFieldLabelStyle}>{t('login.password')}</label>
                <div style={{ position: 'relative' }}>
                  <Lock size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    onFocus={() => setFocused('password')}
                    onBlur={() => setFocused(null)}
                    required
                    autoComplete="current-password"
                    style={{ ...dispatchInputStyle, paddingLeft: '38px', ...dispatchFocusRing(focused === 'password') }}
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="gv-auth-submit"
                style={authPrimaryButtonStyle(loading)}
              >
                {loading ? t('collector.reauth.signingIn') : t('login.signIn')}
                {!loading && <ChevronRight size={17} strokeWidth={2.5} />}
              </button>

              <Link
                to="/portal/forgot-password"
                className="gv-auth-link"
                style={{ display: 'block', textAlign: 'center', fontFamily: MONO_FONT, fontSize: '13px', fontWeight: 600, color: 'var(--brand-ink)', marginTop: '2px' }}
              >
                {t('portal.login.forgot')}
              </Link>
              <Link
                to="/portal/signup"
                className="gv-auth-link"
                style={{ display: 'block', textAlign: 'center', fontFamily: MONO_FONT, fontSize: '13px', fontWeight: 700, color: 'var(--accent-ink)' }}
              >
                {t('portal.login.signupLink')}
              </Link>
            </div>
            )}
          </form>

          <div style={authFooterStyle}>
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
