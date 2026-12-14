import React, { useRef, useState } from 'react';
import { Settings2, Eye, EyeOff } from 'lucide-react';
import { Button, useToast } from '../../components/ui/index.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useFinanceSettings, useSaveThreshold, useFinanceCategories, useSaveCategory } from '../../hooks/useFinanceLedger.js';
import { Skeleton } from './FinanceBits.jsx';
import '../financial/cashout.css';
import './finance3.css';

// Admin only (the server enforces it): the second-confirmation limit and the
// expense categories (hidden, never deleted).
export default function FinanceSettingsCard() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const settings = useFinanceSettings();
  const save = useSaveThreshold();
  const cats = useFinanceCategories(true);
  const saveCat = useSaveCategory();
  const [edited, setEdited] = useState(null);
  const [editedAdmin, setEditedAdmin] = useState(null);
  const [err, setErr] = useState('');
  const [nc, setNc] = useState({ name_en: '', name_so: '' });
  const [catErr, setCatErr] = useState('');
  const busy = useRef(false);
  const current = settings.data?.data?.dual_threshold_usd;
  const value = edited ?? (current !== undefined ? String(current) : '');
  const setValue = setEdited;
  const currentAdmin = settings.data?.data?.admin_threshold_usd;
  const adminValue = editedAdmin ?? (currentAdmin !== undefined ? String(currentAdmin) : '');

  async function saveThreshold(e) {
    e.preventDefault();
    if (busy.current) return;
    const n = Number(value);
    const a = Number(adminValue);
    const bad = (x, raw) => raw.trim() === '' || !Number.isFinite(x) || x < 0 || x > 1000000 || Math.abs(x * 100 - Math.round(x * 100)) > 1e-6;
    if (bad(n, value) || bad(a, adminValue)) { setErr(t('fin3.set.invalid')); return; }
    if (a < n) { setErr(t('fin3.set.adminBelow')); return; }
    busy.current = true; setErr('');
    try { await save.mutateAsync({ dual_threshold_usd: n, admin_threshold_usd: a }); toast.success(t('fin3.set.saved')); } catch (ex) { setErr(ex.message); } finally { busy.current = false; }
  }
  async function addCat(e) {
    e.preventDefault();
    if (busy.current || nc.name_en.trim().length < 2 || nc.name_so.trim().length < 2) return;
    busy.current = true; setCatErr('');
    try { await saveCat.mutateAsync({ name_en: nc.name_en.trim(), name_so: nc.name_so.trim() }); setNc({ name_en: '', name_so: '' }); toast.success(t('fin3.cat.saved')); } catch (ex) { setCatErr(ex.message); } finally { busy.current = false; }
  }
  async function toggle(c) {
    if (busy.current) return;
    busy.current = true;
    try { await saveCat.mutateAsync({ id: c.id, active: !c.active }); toast.success(t('fin3.cat.saved')); } catch (ex) { toast.error(ex.message); } finally { busy.current = false; }
  }

  return (
    <div className="co-card" style={{ marginTop: 18 }}>
      <div className="co-card-head"><h3><Settings2 size={16} aria-hidden="true" /> {t('fin3.set.title')}</h3></div>
      <div className="co-card-body">
        {settings.isLoading ? <Skeleton h={40} /> : (
          <form className="co-form" onSubmit={saveThreshold} noValidate>
            <label className="co-field"><span>{t('fin3.set.threshold')}</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input className="co-input" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} aria-invalid={!!err} style={{ maxWidth: 200 }} />
                <Button type="submit" disabled={save.isPending}>{save.isPending ? t('common.working') : t('fin3.form.save')}</Button>
              </div>
              <span className="hint">{t('fin3.set.thresholdHint')}</span>
            </label>
            <label className="co-field"><span>{t('fin3.set.adminThreshold')}</span>
              <input className="co-input" inputMode="decimal" value={adminValue} onChange={(e) => setEditedAdmin(e.target.value)} aria-invalid={!!err} style={{ maxWidth: 200 }} />
              <span className="hint">{t('fin3.set.adminThresholdHint')}</span>
              {err && <span className="co-err" role="alert">{err}</span>}
            </label>
          </form>
        )}
        <h4 style={{ margin: '18px 0 4px' }}>{t('fin3.cat.title')}</h4>
        <div className="co-note" style={{ marginBottom: 8 }}>{t('fin3.cat.hint')}</div>
        {cats.isLoading ? <Skeleton h={40} /> : (cats.data?.data || []).map((c) => (
          <div className="f3-cat-row" key={c.id} style={{ opacity: c.active ? 1 : 0.6 }}>
            <span>{lang === 'so' ? c.name_so : c.name_en} <span className="co-muted">· {lang === 'so' ? c.name_en : c.name_so}</span></span>
            <Button variant="secondary" icon={c.active ? EyeOff : Eye} onClick={() => toggle(c)} style={{ padding: '4px 10px' }}>{c.active ? t('fin3.cat.hide') : t('fin3.cat.show')}</Button>
          </div>
        ))}
        <form className="co-grid2" onSubmit={addCat} style={{ marginTop: 12, alignItems: 'end' }}>
          <label className="co-field"><span>{t('fin3.cat.nameEn')}</span><input className="co-input" maxLength={100} value={nc.name_en} onChange={(e) => setNc({ ...nc, name_en: e.target.value })} /></label>
          <label className="co-field"><span>{t('fin3.cat.nameSo')}</span><input className="co-input" maxLength={100} value={nc.name_so} onChange={(e) => setNc({ ...nc, name_so: e.target.value })} /></label>
          <div style={{ gridColumn: '1 / -1' }}><Button type="submit" variant="secondary" disabled={saveCat.isPending}>{t('fin3.cat.add')}</Button></div>
        </form>
        {catErr && <div className="co-err" role="alert" style={{ marginTop: 6 }}>{catErr}</div>}
      </div>
    </div>
  );
}
