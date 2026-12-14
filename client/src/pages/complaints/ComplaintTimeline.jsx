import React from 'react';
import { MessageSquarePlus, ArrowRightLeft, Flag, Undo2, CheckCircle2, Lock, Sparkles } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext.jsx';
import './complaints.css';

const ICON = { created: Sparkles, note: MessageSquarePlus, status_change: ArrowRightLeft, escalated: Flag, returned: Undo2, resolved: CheckCircle2, closed: Lock };
const TONE = { escalated: 'danger', returned: 'warning', resolved: 'success', closed: 'success' };

// The complaint's append-only timeline (server: complaint_events). Every label
// is translated text — no raw event codes, no raw role keys.
export default function ComplaintTimeline({ events }) {
  const { t } = useI18n();
  if (!events || events.length === 0) return <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>{t('ca.timeline.empty')}</div>;
  return (
    <ol className="cx-timeline" aria-label={t('ca.timeline.title')}>
      {events.map((e) => {
        const Icon = ICON[e.event_type] || ArrowRightLeft;
        const who = e.actor_name ? `${e.actor_name}${e.actor_role ? ` · ${t(`ca.role.${e.actor_role}`, e.actor_role)}` : ''}` : t(`ca.role.${e.actor_role || 'customer'}`, '');
        return (
          <li key={e.id}>
            <span className={`cx-dot ${TONE[e.event_type] || ''}`} aria-hidden="true"><Icon size={13} /></span>
            <div>
              <div className="cx-ev-title">{t(`ca.ev.${e.event_type}`)}{e.event_type === 'status_change' && e.to_status ? ` · ${t(`status.${e.to_status}`, e.to_status)}` : ''}</div>
              <div className="cx-ev-sub">{[who, new Date(e.created_at).toLocaleString()].filter(Boolean).join(' · ')}</div>
              {e.note && <p className="cx-ev-note">{e.note}</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
