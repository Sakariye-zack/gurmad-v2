import React, { useState } from 'react';
import { ShieldCheck, ShieldAlert, RefreshCw, ExternalLink } from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, Button, Modal, useToast } from '../components/ui/index.js';
import { apiClient } from '../lib/apiClient.js';
import { useI18n } from '../i18n/I18nContext.jsx';

// Risk fix 8 — compact "Money integrity" card on the admin Dashboard.
// GET /v2/admin/integrity (latest stored run) / POST to re-run. Read-only:
// it lists violations with links to the record; it never changes money.
export default function MoneyIntegrityCard({ navigate }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const { data, isLoading, error } = useQuery({
    queryKey: ['v2', 'admin', 'integrity'],
    queryFn: () => apiClient.get('/v2/admin/integrity'),
    staleTime: 5 * 60 * 1000,
  });
  const rerun = useMutation({
    mutationFn: () => apiClient.post('/v2/admin/integrity', {}),
    onSuccess: (res) => qc.setQueryData(['v2', 'admin', 'integrity'], res),
    onError: (err) => toast.error(err.message || t('common.somethingWrong')),
  });
  const r = data?.data;
  const ok = r && r.count === 0;
  const tone = !r ? 'var(--text-muted)' : ok ? 'var(--success)' : 'var(--danger)';
  const Icon = ok || !r ? ShieldCheck : ShieldAlert;

  const groups = {};
  for (const v of r?.violations || []) (groups[v.check] = groups[v.check] || []).push(v);

  return (
    <>
      <Card style={{ padding: '14px 16px', marginBottom: '16px', borderLeft: `3px solid ${tone}`, display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <Icon size={20} color={tone} aria-hidden="true" />
        <div style={{ flex: '1 1 220px', minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: '14px' }}>{t('rf.int.title')}</div>
          <div style={{ fontSize: '13px', color: tone, fontWeight: 700 }}>
            {isLoading ? t('common.loading') : error ? error.message : !r ? t('rf.int.running') : ok ? t('rf.int.ok') : t('rf.int.issues', undefined, { n: r.total ?? r.count })}
          </div>
          {r?.checked_at && <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{t('rf.int.checkedAt', undefined, { when: new Date(r.checked_at).toLocaleString() })}</div>}
        </div>
        {r && !ok && <Button variant="secondary" onClick={() => setOpen(true)}>{t('rf.int.details')}</Button>}
        <Button variant="secondary" icon={RefreshCw} onClick={() => rerun.mutate()} disabled={rerun.isPending}>
          {rerun.isPending ? t('rf.int.running') : t('rf.int.rerun')}
        </Button>
      </Card>

      <Modal open={open} onClose={() => setOpen(false)} title={t('rf.int.title')} maxWidth="760px"
        footer={<Button variant="secondary" onClick={() => setOpen(false)}>{t('common.close')}</Button>}>
        <p style={{ marginTop: 0, fontSize: '13px', color: 'var(--text-muted)' }}>{t('rf.int.sub')}</p>
        {Object.keys(groups).length === 0 && <p>{t('rf.int.none')}</p>}
        {Object.entries(groups).map(([check, list]) => (
          <div key={check} style={{ marginBottom: '14px' }}>
            <div style={{ fontWeight: 700, fontSize: '13px', marginBottom: '6px' }}>
              {t(`rf.int.check.${check}`, check)} <span style={{ color: 'var(--danger)' }}>({list.length})</span>
            </div>
            <ul style={{ margin: 0, paddingLeft: '18px', display: 'grid', gap: '4px' }}>
              {list.map((v) => (
                <li key={`${v.check}:${v.entity}:${v.id}`} style={{ fontSize: '13px' }}>
                  {v.message}{' '}
                  {v.link && (
                    <button type="button" onClick={() => { setOpen(false); navigate(v.link); }}
                      style={{ background: 'none', border: 'none', color: 'var(--brand-ink)', cursor: 'pointer', padding: 0, fontSize: '12px', fontWeight: 700 }}>
                      {t('rf.int.open')} <ExternalLink size={11} style={{ verticalAlign: '-1px' }} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </Modal>
    </>
  );
}
