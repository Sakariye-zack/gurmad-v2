import React, { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, UserPlus, MapPin, CheckCircle2, CloudOff, WifiOff, X } from 'lucide-react';
import { Button } from '../../components/ui/index.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useSyncQueueContext } from '../SyncQueueContext.jsx';
import { useRegistrationOptions } from '../hooks/useMyCustomers.js';
import { useLivePosition } from "../hooks/useLivePosition.js";
import { customerErrorKey } from '../lib/outcomeMessages.js';
import '../collectorMoney.css';
import './customerReg.css';

const EMPTY = { name: '', business_name: '', phone: '', alternate_phone: '', door_number: '', address_line: '', notes: '', route_id: '' };

// Somaliland mobile: 9 digits after the country code, with or without the
// leading 0 / +252 — the same shape the server canonicalises.
function validPhone(raw) {
  const d = String(raw || '').replace(/[\s\-().]/g, '');
  return /^(\+?252)?0?\d{9}$/.test(d);
}

function validate(form, { commercial, needRoute }) {
  const e = {};
  if (form.name.trim().length < 2) e.name = 'cr.v.name';
  if (commercial && form.business_name.trim().length < 2) e.business_name = 'cr.v.business';
  if (!validPhone(form.phone)) e.phone = 'cr.v.phone';
  if (form.alternate_phone.trim() && !validPhone(form.alternate_phone)) e.alternate_phone = 'cr.v.altPhone';
  if (!/^\d{1,10}$/.test(form.door_number.trim())) e.door_number = 'cr.v.door';
  if (form.address_line.trim().length < 3) e.address_line = 'cr.v.address';
  if (needRoute && !form.route_id) e.route_id = 'cr.v.subzone';
  return e;
}

// Collector "Add customer": the customer is queued in the encrypted offline
// queue and sent for approval; the collector never sets a price.
export default function AddCustomerScreen() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { queueCustomer, dismissTerminalEntry } = useSyncQueueContext();
  const { options, state: optState, reload: reloadOptions } = useRegistrationOptions();
  const [form, setForm] = useState(EMPTY);
  const [touched, setTouched] = useState({});
  const [gpsOn, setGpsOn] = useState(false);
  const [coords, setCoords] = useState(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [result, setResult] = useState(null); // { kind: 'sent' | 'saved', name }
  const submitting = useRef(false);
  const { pos, error: gpsError } = useLivePosition(gpsOn);

  const routes = useMemo(() => options?.routes || [], [options]);
  const commercial = options?.allowed_type === 'commercial';
  const needRoute = routes.length > 1;
  const routeIdForValidation = form.route_id || (routes.length === 1 ? String(routes[0].id) : "");
  const errors = useMemo(() => validate({ ...form, route_id: routeIdForValidation }, { commercial, needRoute }), [form, routeIdForValidation, commercial, needRoute]);

  // Take the first good fix after the button was pressed, then stop the GPS
  // (state adjusted during render, not in an effect).
  if (gpsOn && pos && !coords) {
    setCoords({ lat: Number(pos.lat.toFixed(6)), lng: Number(pos.lng.toFixed(6)), accuracy: pos.accuracy });
    setGpsOn(false);
  }
  // A collector with exactly one Sub Zone never has to pick it.
  const routeId = form.route_id || (routes.length === 1 ? String(routes[0].id) : "");

  const set = (key) => (ev) => { setForm((f) => ({ ...f, [key]: ev.target.value })); setFormError(''); };
  const blur = (key) => () => setTouched((x) => ({ ...x, [key]: true }));
  const selectedRoute = routes.find((r) => String(r.id) === String(routeId));

  async function submit(ev) {
    ev.preventDefault();
    if (submitting.current) return;
    setTouched({ name: true, business_name: true, phone: true, alternate_phone: true, door_number: true, address_line: true, route_id: true });
    if (Object.keys(errors).length) { setFormError(t('cr.form.fixErrors')); return; }
    submitting.current = true; setBusy(true); setFormError('');
    try {
      const entry = await queueCustomer({
        name: form.name.trim(),
        phone: form.phone.trim(),
        door_number: form.door_number.trim(),
        address_line: form.address_line.trim(),
        alternate_phone: form.alternate_phone.trim() || null,
        business_name: commercial ? form.business_name.trim() : null,
        notes: form.notes.trim() || null,
        route_id: routeId ? Number(routeId) : null,
        lat: coords ? coords.lat : null,
        lng: coords ? coords.lng : null,
      });
      if (entry.sync_state === 'synced_terminal' && (entry.last_outcome === 'accepted' || entry.last_outcome === 'already_applied')) {
        await dismissTerminalEntry(entry.action_uuid);
        setResult({ kind: 'sent', name: form.name.trim() });
      } else if (entry.sync_state === 'synced_terminal') {
        // The server refused it: show why, drop the queued copy and let him fix the form.
        await dismissTerminalEntry(entry.action_uuid);
        setFormError(t(customerErrorKey(entry.last_code)));
      } else if (entry.last_code === 'NO_APPROVER' || entry.last_code === 'RATE_LIMITED') {
        // Kept in the queue (retried later) — say why, and that it is saved.
        setResult({ kind: 'saved', name: form.name.trim(), note: t(customerErrorKey(entry.last_code)) });
      } else {
        setResult({ kind: 'saved', name: form.name.trim() });
      }
    } catch {
      setFormError(t('cr.err.generic'));
    } finally {
      submitting.current = false; setBusy(false);
    }
  }

  if (result) {
    const sent = result.kind === 'sent';
    return (
      <div className="cr-result" role="status">
        {sent ? <CheckCircle2 size={44} color="var(--success)" aria-hidden="true" /> : <CloudOff size={44} color="var(--info)" aria-hidden="true" />}
        <h2>{t(sent ? 'cr.sent.title' : 'cr.saved.title')}</h2>
        <p>{t(sent ? 'cr.sent.body' : 'cr.saved.body', undefined, { name: result.name })}</p>
        {result.note && <p className="cm-muted">{result.note}</p>}
        <div className="cr-result-actions">
          <Button onClick={() => { setForm({ ...EMPTY, route_id: form.route_id }); setTouched({}); setCoords(null); setResult(null); reloadOptions(); }} style={{ minHeight: 48 }}>{t('cr.sent.another')}</Button>
          <Button variant="secondary" onClick={() => navigate('/collector/customers')} style={{ minHeight: 48 }}>{t('cr.sent.mine')}</Button>
        </div>
      </div>
    );
  }

  const blocked = optState === 'ready' && options && !options.ready;
  const limitReached = optState === 'ready' && options && options.remaining_today <= 0;
  const err = (key) => (touched[key] && errors[key] ? t(errors[key]) : '');

  return (
    <div className="cr-page">
      <button type="button" className="cr-back" onClick={() => navigate('/collector/customers')}><ArrowLeft size={16} aria-hidden="true" /> {t('cr.form.back')}</button>
      <h2 className="cr-title"><UserPlus size={20} aria-hidden="true" /> {t('cr.form.title')}</h2>
      <p className="cm-muted">{t('cr.form.subtitle')}</p>

      {optState === 'loading' && <div aria-busy="true" aria-label={t('common.loading')}><div className="cm-skel" style={{ height: 56, marginBottom: 10 }} /><div className="cm-skel" style={{ height: 56 }} /></div>}
      {optState === 'failed' && <div className="cm-banner cm-banner--warning" role="alert">{t('cr.loadFailed')} <button type="button" className="cr-link" onClick={reloadOptions}>{t('cr.retry')}</button></div>}
      {blocked && <div className="cm-banner cm-banner--danger" role="alert">{t('cr.form.notReady')}</div>}
      {limitReached && <div className="cm-banner cm-banner--warning" role="alert">{t('cr.err.rateLimit')}</div>}
      {optState === 'offline' && <div className="cm-banner cm-banner--info" role="status"><WifiOff size={16} aria-hidden="true" /> {t('cr.form.subzoneOffline')}</div>}

      {!blocked && !limitReached && optState !== 'loading' && (
        <form onSubmit={submit} noValidate className="cr-form" aria-busy={busy}>
          <Field id="cr-name" label={t('cr.form.name')} error={err('name')}>
            <input id="cr-name" className="cr-input" value={form.name} onChange={set('name')} onBlur={blur('name')} autoComplete="off" maxLength={100} aria-invalid={!!err('name')} aria-describedby={err('name') ? 'cr-name-e' : undefined} />
          </Field>
          {commercial && (
            <Field id="cr-business" label={t('cr.form.business')} hint={t('cr.form.businessHint')} error={err('business_name')}>
              <input id="cr-business" className="cr-input" value={form.business_name} onChange={set('business_name')} onBlur={blur('business_name')} maxLength={120} aria-invalid={!!err('business_name')} />
            </Field>
          )}
          <Field id="cr-phone" label={t('cr.form.phone')} hint={t('cr.form.phoneHint')} error={err('phone')}>
            <input id="cr-phone" className="cr-input" type="tel" inputMode="tel" value={form.phone} onChange={set('phone')} onBlur={blur('phone')} autoComplete="off" maxLength={20} aria-invalid={!!err('phone')} />
          </Field>
          <Field id="cr-alt" label={t('cr.form.altPhone')} error={err('alternate_phone')}>
            <input id="cr-alt" className="cr-input" type="tel" inputMode="tel" value={form.alternate_phone} onChange={set('alternate_phone')} onBlur={blur('alternate_phone')} autoComplete="off" maxLength={20} aria-invalid={!!err('alternate_phone')} />
          </Field>
          <Field id="cr-door" label={t('cr.form.door')} hint={t('cr.form.doorHint')} error={err('door_number')}>
            <input id="cr-door" className="cr-input" inputMode="numeric" value={form.door_number} onChange={set('door_number')} onBlur={blur('door_number')} autoComplete="off" maxLength={10} aria-invalid={!!err('door_number')} />
          </Field>
          {needRoute && (
            <Field id="cr-route" label={t('cr.form.subzone')} hint={t('cr.form.subzoneHint')} error={err('route_id')}>
              <select id="cr-route" className="cr-input" value={routeId} onChange={set('route_id')} onBlur={blur('route_id')} aria-invalid={!!err('route_id')}>
                <option value="">{t('cr.form.subzoneChoose')}</option>
                {routes.map((r) => <option key={r.id} value={r.id}>{r.group_name ? `${r.group_name} / ${r.name}` : r.name}</option>)}
              </select>
            </Field>
          )}
          {selectedRoute && !selectedRoute.has_approver && <div className="cm-banner cm-banner--warning" role="status">{t('cr.form.noApproverRoute')}</div>}
          <Field id="cr-address" label={t('cr.form.address')} hint={t('cr.form.addressHint')} error={err('address_line')}>
            <input id="cr-address" className="cr-input" value={form.address_line} onChange={set('address_line')} onBlur={blur('address_line')} maxLength={200} aria-invalid={!!err('address_line')} />
          </Field>
          <Field id="cr-notes" label={t('cr.form.notes')}>
            <textarea id="cr-notes" className="cr-input" rows={2} value={form.notes} onChange={set('notes')} maxLength={500} />
          </Field>

          <fieldset className="cr-gps">
            <legend>{t('cr.gps.title')}</legend>
            {coords ? (
              <div className="cr-gps-row">
                <span className="cr-gps-ok"><MapPin size={16} aria-hidden="true" /> {Number.isFinite(coords.accuracy) ? t('cr.gps.captured', undefined, { m: Math.round(coords.accuracy) }) : t('cr.gps.capturedNoAcc')}</span>
                <button type="button" className="cr-link" onClick={() => setCoords(null)}><X size={14} aria-hidden="true" /> {t('cr.gps.clear')}</button>
              </div>
            ) : (
              <>
                <Button type="button" variant="secondary" icon={MapPin} onClick={() => setGpsOn(true)} disabled={gpsOn} style={{ minHeight: 48, width: '100%', justifyContent: 'center' }}>
                  {gpsOn ? t('cr.gps.waiting') : t('cr.gps.use')}
                </Button>
                <div className="cm-muted" style={{ marginTop: 6 }} aria-live="polite">
                  {gpsOn && (gpsError === 'denied' || gpsError === 'unsupported' || gpsError === 'unavailable')
                    ? t(gpsError === 'denied' ? 'cr.gps.denied' : 'cr.gps.unavailable')
                    : t('cr.gps.optional')}
                </div>
              </>
            )}
          </fieldset>

          <p className="cm-muted">{t('cr.form.noPrice')}{options ? ` ${t('cr.form.remaining', undefined, { n: options.remaining_today })}` : ''}</p>
          {formError && <div className="cm-banner cm-banner--danger" role="alert">{formError}</div>}
          <Button type="submit" disabled={busy} style={{ minHeight: 52, width: '100%', justifyContent: 'center' }}>{busy ? t('cr.form.sending') : t('cr.form.submit')}</Button>
        </form>
      )}
    </div>
  );
}

function Field({ id, label, hint, error, children }) {
  return (
    <div className="cr-field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && !error && <small className="cm-muted">{hint}</small>}
      {error && <small id={`${id}-e`} className="cr-err" role="alert">{error}</small>}
    </div>
  );
}
