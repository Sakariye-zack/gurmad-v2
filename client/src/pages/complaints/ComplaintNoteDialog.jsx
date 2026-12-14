import React, { useEffect, useId, useRef, useState } from 'react';
import { Modal, Button } from '../../components/ui/index.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import './complaints.css';

// State resets because the parent remounts this dialog (key) for every open.
// A modal that asks for ONE required note (escalate, return to the leader,
// resolve). The length rule mirrors the server's (5-500 characters, trimmed);
// the server stays the authority and its message is shown if it disagrees.
export const NOTE_MIN = 5;
export const NOTE_MAX = 500;

export default function ComplaintNoteDialog({ open, title, intro, label, confirmLabel, tone = 'primary', pending, error, onConfirm, onClose, min = NOTE_MIN, max = NOTE_MAX }) {
  const { t } = useI18n();
  const [value, setValue] = useState('');
  const [touched, setTouched] = useState(false);
  const ref = useRef(null);
  const hintId = useId();
  const trimmed = value.trim();
  const invalid = trimmed.length < min || trimmed.length > max;

  useEffect(() => {
    if (open) { const id = setTimeout(() => ref.current && ref.current.focus(), 30); return () => clearTimeout(id); }
    return undefined;
  }, [open]);

  function submit(e) {
    e.preventDefault();
    setTouched(true);
    if (invalid || pending) return;
    onConfirm(trimmed);
  }

  return (
    <Modal
      open={open}
      onClose={pending ? () => {} : onClose}
      title={title}
      footer={<>
        <Button variant="secondary" onClick={onClose} disabled={pending}>{t('common.cancel')}</Button>
        <Button type="submit" form="cx-note-form" variant={tone === 'danger' ? 'danger' : 'primary'} disabled={pending}>{pending ? t('ca.saving') : confirmLabel}</Button>
      </>}
    >
      <form id="cx-note-form" className="cx-note-form" onSubmit={submit} noValidate>
        {intro && <p>{intro}</p>}
        <label htmlFor="cx-note-input" style={{ fontSize: 12, fontWeight: 800 }}>{label}</label>
        <textarea
          id="cx-note-input" ref={ref} className="cx-textarea" value={value} maxLength={max + 200}
          onChange={(e) => setValue(e.target.value)} onBlur={() => setTouched(true)}
          aria-invalid={touched && invalid} aria-describedby={hintId} aria-required="true"
        />
        <div className="cx-meta" id={hintId}>
          <span>{t('ca.note.rule', undefined, { min, max })}</span>
          <span aria-live="polite">{trimmed.length} / {max}</span>
        </div>
        {touched && invalid && <div className="cx-err" role="alert">{t('ca.note.invalid', undefined, { min, max })}</div>}
        {error && <div className="cx-err" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}
