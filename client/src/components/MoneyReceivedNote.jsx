import React from 'react';
import { Info } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext.jsx';

// Risk fix 6 — the ONE definition of "money received" (server:
// lib/moneyReceived.js), shown as a footnote under every summary that
// reports collected / received money (Transactions, Reports, Dashboard).
export default function MoneyReceivedNote({ style }) {
  const { t } = useI18n();
  return (
    <div role="note" title={t('rf.received.body')}
      style={{ display: 'flex', gap: '6px', alignItems: 'flex-start', fontSize: '12px', color: 'var(--text-muted)', lineHeight: 1.45, ...style }}>
      <Info size={13} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
      <span><strong>{t('rf.received.label')}</strong> {t('rf.received.body')}</span>
    </div>
  );
}
