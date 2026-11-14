import React from 'react';
import { PhoneCall } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext.jsx';

// Risk fix 10 — the one-time portal activation code, shown ONCE in a large
// box with the call-back instruction. Never stored client-side.
export default function ActivationCodeBox({ code, name }) {
  const { t } = useI18n();
  const pretty = String(code || '').replace(/^(\d{3})(\d{3})$/, '$1 $2');
  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      {name && <div style={{ fontWeight: 700 }}>{name}</div>}
      <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{t('rf.act.codeTitle')}</div>
      <div
        aria-label={t('rf.act.codeTitle')}
        style={{
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '44px', fontWeight: 800, letterSpacing: '0.18em',
          textAlign: 'center', padding: '18px 12px', borderRadius: 'var(--radius-md, 8px)', border: '2px dashed var(--brand)',
          background: 'var(--surface-2, var(--bg))', color: 'var(--text)', userSelect: 'all',
        }}
      >
        {pretty}
      </div>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '14px', fontWeight: 700, color: 'var(--warning, var(--text))' }}>
        <PhoneCall size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
        <span>{t('rf.act.codeInstr')}</span>
      </div>
      <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{t('rf.act.codeOnce')}</div>
    </div>
  );
}
