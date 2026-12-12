import React from 'react';
import { Wallet, Banknote } from 'lucide-react';
import { Button } from '../../components/ui/index.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { fmtAmount, fmtPair } from '../lib/money.js';
import '../collectorMoney.css';

// "Amount due" card on the customer screen: open invoices and open debts of
// THIS customer (server money block from /my-assignments), the total per
// currency, and the Collect payment action. Pure render of cached data.
export default function AmountDueCard({ money, onCollect, collectDisabled, paidToday }) {
  const { t } = useI18n();
  const invoices = money?.invoices || [];
  const debts = money?.debts || [];
  const total = money?.customer_total_due || { USD: 0, SLSH: 0 };
  const nothingDue = invoices.length === 0 && debts.length === 0;

  return (
    <section className="cm-card" aria-labelledby="cm-due-title">
      <div className="cm-card-head">
        <h3 id="cm-due-title" className="cm-card-title"><Wallet size={15} aria-hidden="true" /> {t('cm.due.title')}</h3>
        {paidToday && <span className="cm-chip cm-chip--paid">{t('cm.paidToday')}</span>}
      </div>
      {nothingDue ? (
        <div className="cm-muted" role="status">{t('cm.due.nothing')}</div>
      ) : (
        <>
          <div className="cm-total" aria-live="polite">{fmtPair(total, fmtAmount(0, 'USD'))}</div>
          <div className="cm-total-sub" style={{ marginBottom: '10px' }}>{t('cm.due.totalHint')}</div>
          <div>
            {invoices.map((inv) => (
              <div key={`i${inv.id}`} className="cm-row">
                <div className="cm-label">
                  {t('cm.invoiceN', undefined, { n: inv.invoice_number })}
                  <div className="cm-sub">{t('cm.issued', undefined, { d: String(inv.created_at || '').slice(0, 10) })}</div>
                </div>
                <span className="cm-amt">{fmtAmount(inv.outstanding, inv.currency)}</span>
              </div>
            ))}
            {debts.map((d) => (
              <div key={`d${d.id}`} className="cm-row">
                <div className="cm-label">
                  {d.invoice_number ? t('cm.debtOnInvoice', undefined, { n: d.invoice_number }) : t('cm.debtN', undefined, { n: d.id })}
                  <div className="cm-sub">{d.source === 'auto_invoice' ? t('cm.debt.auto') : t('cm.debt.standalone')}</div>
                </div>
                <span className="cm-amt">{fmtAmount(d.remaining, d.currency)}</span>
              </div>
            ))}
          </div>
          <Button
            icon={Banknote}
            onClick={onCollect}
            disabled={collectDisabled}
            style={{ width: '100%', minHeight: '52px', fontSize: '16px', marginTop: '12px' }}
          >
            {t('cm.collect')}
          </Button>
        </>
      )}
    </section>
  );
}
