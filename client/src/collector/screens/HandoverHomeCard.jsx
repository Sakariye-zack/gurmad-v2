import React from 'react';
import { useNavigate } from 'react-router-dom';
import { HandCoins, ChevronRight } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useHandovers } from '../hooks/useHandovers.js';
import { fmtAmount, fmtPair } from '../lib/money.js';
import '../collectorMoney.css';

// Home: only shown while at least one handover waits for his answer, so the
// collector can never miss money he must confirm.
export default function HandoverHomeCard() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { data } = useHandovers();
  const pending = (data?.pending || []).filter((h) => h.ack_status === 'pending');
  if (!pending.length) return null;
  const totals = { USD: 0, SLSH: 0 };
  for (const h of pending) { totals.USD += h.totals.USD.counted; totals.SLSH += h.totals.SLSH.counted; }
  return (
    <section className="cm-card cm-handover-home" aria-labelledby="ho-home-title">
      <h3 id="ho-home-title" className="cm-card-title"><HandCoins size={15} aria-hidden="true" /> {t('ho.app.homeTitle')}</h3>
      <p className="cm-muted" style={{ margin: '6px 0 10px' }}>{t('ho.app.homeBody', undefined, { n: pending.length, amt: fmtPair(totals, fmtAmount(0, 'USD')) })}</p>
      <button type="button" className="cm-list-btn" style={{ minHeight: 48 }} onClick={() => navigate('/collector/handovers')}>
        <strong>{t('ho.app.review')}</strong><ChevronRight size={18} aria-hidden="true" />
      </button>
    </section>
  );
}
