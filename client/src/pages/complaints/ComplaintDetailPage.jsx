import React, { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, MessageSquareWarning, Flag, Undo2, CheckCircle2, PlayCircle, MessageSquarePlus } from 'lucide-react';
import { PageHeader, Button, Card, DetailGrid, StatusBadge, LoadingState, ErrorState, useToast } from '../../components/ui/index.js';
import RoleGate from '../../components/RoleGate.jsx';
import { apiClient } from '../../lib/apiClient.js';
import {
  useComplaint, useUpdateComplaintStatus, useAssignComplaint, useSetComplaintPriority, useReplyToComplaint,
  useEscalateComplaint, useReturnComplaint, useComplaintNote, useComplaintProgress,
} from '../../hooks/useComplaints.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import { useI18n } from '../../i18n/I18nContext.jsx';
import ComplaintNoteDialog from './ComplaintNoteDialog.jsx';
import ComplaintTimeline from './ComplaintTimeline.jsx';
import './complaints.css';

const STATUS_MAP = { pending: 'warning', in_progress: 'info', escalated: 'danger', resolved: 'success', closed: 'info' };
const PRIORITY_MAP = { low: 'info', medium: 'warning', high: 'danger' };

// Approved linear lifecycle (Implementation Spec §7) — mirrored here ONLY
// for the "what's the next legal transition" UI affordance; the actual
// enforcement is server-side (updateComplaintStatus()), this is not a
// second source of truth, just knowing which single button to show next.
// An escalated complaint has no "next" button: the manager resolves it (note
// required) or returns it to the leader, both via a dialog.
const NEXT_STATUS = { pending: 'in_progress', in_progress: 'resolved', escalated: null, resolved: 'closed', closed: null };
const NEXT_LABEL_KEY = { in_progress: 'ca.act.startProgress', resolved: 'ca.act.markResolved', closed: 'ca.act.close' };

export default function ComplaintDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { t } = useI18n();
  const { user } = useAuth();
  const role = String(user?.role || '').toLowerCase();
  const isManager = role === 'admin' || role === 'gudoomiye';
  const isLeader = role === 'cashier';
  const [dialog, setDialog] = useState(null); // 'escalate' | 'return' | 'resolve' | 'leaderResolve' | 'note'
  const [dialogError, setDialogError] = useState('');
  const { data, isLoading, error, refetch } = useComplaint(id);
  const [employeeId, setEmployeeId] = useState('');
  const [replyText, setReplyText] = useState('');
  const statusMut = useUpdateComplaintStatus(id);
  const assignMut = useAssignComplaint(id);
  const priorityMut = useSetComplaintPriority(id);
  const replyMut = useReplyToComplaint(id);
  const escalateMut = useEscalateComplaint(id);
  const returnMut = useReturnComplaint(id);
  const noteMut = useComplaintNote(id);
  const progressMut = useComplaintProgress(id);
  const toast = useToast();
  const complaint = data?.data;

  if (isLoading) return <LoadingState label={t('common.loading')} />;
  if (error) return <ErrorState message={error.message} onRetry={refetch} />;
  if (!complaint) return null;

  const nextStatus = NEXT_STATUS[complaint.status];
  const status = complaint.status;
  const isOpenForLeader = status === 'pending' || status === 'in_progress';
  const canNote = (isLeader || isManager) && status !== 'resolved' && status !== 'closed';
  const closeDialog = () => { setDialog(null); setDialogError(''); };
  const pendingAny = escalateMut.isPending || returnMut.isPending || statusMut.isPending || progressMut.isPending || noteMut.isPending;

  // One handler per dialog; the server decides everything (scope, state, note rules).
  async function confirmDialog(note) {
    setDialogError('');
    try {
      if (dialog === 'escalate') { await escalateMut.mutateAsync(note); toast.success(t('ca.toast.escalated')); }
      else if (dialog === 'return') { await returnMut.mutateAsync(note); toast.success(t('ca.toast.returned')); }
      else if (dialog === 'resolve') { await statusMut.mutateAsync({ status: 'resolved', note }); toast.success(t('ca.toast.resolved')); }
      else if (dialog === 'leaderResolve') { await progressMut.mutateAsync({ status: 'resolved', note }); toast.success(t('ca.toast.resolved')); }
      else if (dialog === 'note') { await noteMut.mutateAsync(note); toast.success(t('ca.toast.noted')); }
      closeDialog();
    } catch (err) {
      setDialogError(err.message || t('ca.toast.failed'));
    }
  }
  async function handleStart() {
    try { await progressMut.mutateAsync({ status: 'in_progress' }); toast.success(t('ca.toast.started')); } catch (err) { toast.error(err.message || t('ca.toast.failed')); }
  }
  const dialogCfg = {
    escalate: { title: t('ca.dlg.escalate.title'), intro: t('ca.dlg.escalate.intro'), label: t('ca.dlg.escalate.label'), confirm: t('ca.act.escalate') },
    return: { title: t('ca.dlg.return.title'), intro: t('ca.dlg.return.intro'), label: t('ca.dlg.return.label'), confirm: t('ca.act.return') },
    resolve: { title: t('ca.dlg.resolve.title'), intro: t('ca.dlg.resolve.intro'), label: t('ca.dlg.resolve.label'), confirm: t('ca.act.resolve') },
    leaderResolve: { title: t('ca.dlg.resolve.title'), intro: t('ca.dlg.resolve.introLeader'), label: t('ca.dlg.resolve.label'), confirm: t('ca.act.resolve') },
    note: { title: t('ca.dlg.note.title'), intro: t('ca.dlg.note.intro'), label: t('ca.dlg.note.label'), confirm: t('ca.act.addNote') },
  }[dialog] || {};

  async function handleAdvance() {
    try {
      await statusMut.mutateAsync(nextStatus);
      toast.success(t('ca.toast.moved', undefined, { status: t(`status.${nextStatus}`, nextStatus) }));
    } catch (err) {
      toast.error(err.message || 'Something went wrong.');
    }
  }

  async function handleAssign() {
    if (!employeeId) return;
    try {
      await assignMut.mutateAsync(Number(employeeId));
      toast.success('Complaint assigned.');
      setEmployeeId('');
    } catch (err) {
      toast.error(err.message || 'Assignment failed.');
    }
  }

  async function handlePriority(p) {
    try {
      await priorityMut.mutateAsync(p);
      toast.success('Priority updated.');
    } catch (err) {
      toast.error(err.message || 'Something went wrong.');
    }
  }

  async function handleReply() {
    if (!replyText.trim()) return;
    try {
      await replyMut.mutateAsync(replyText.trim());
      toast.success('Reply sent — the customer has been notified.');
      setReplyText('');
    } catch (err) {
      toast.error(err.message || 'Failed to send reply.');
    }
  }

  return (
    <div>
      <button onClick={() => navigate('/complaints')} style={backLinkStyle}>
        <ArrowLeft size={14} /> {t('ca.back')}
      </button>
      <PageHeader
        icon={MessageSquareWarning}
        title={complaint.title}
        subtitle={`${complaint.customer_name} (${complaint.customer_number}) · ${new Date(complaint.created_at).toLocaleString()}`}
        actions={
          <div className="cx-actions">
            {isManager && nextStatus && (
              <Button onClick={handleAdvance} disabled={statusMut.isPending}>{t(NEXT_LABEL_KEY[nextStatus])}</Button>
            )}
            {isManager && status === 'escalated' && (
              <>
                <Button icon={CheckCircle2} onClick={() => setDialog('resolve')}>{t('ca.act.resolve')}</Button>
                <Button icon={Undo2} variant="secondary" onClick={() => setDialog('return')}>{t('ca.act.return')}</Button>
              </>
            )}
            {isLeader && status === 'pending' && <Button icon={PlayCircle} variant="secondary" onClick={handleStart} disabled={pendingAny}>{t('ca.act.startProgress')}</Button>}
            {isLeader && status === 'in_progress' && <Button icon={CheckCircle2} onClick={() => setDialog('leaderResolve')} disabled={pendingAny}>{t('ca.act.resolve')}</Button>}
            {isLeader && isOpenForLeader && <Button icon={Flag} variant="danger" onClick={() => setDialog('escalate')} disabled={pendingAny}>{t('ca.act.escalate')}</Button>}
            {canNote && <Button icon={MessageSquarePlus} variant="secondary" onClick={() => setDialog('note')} disabled={pendingAny}>{t('ca.act.addNote')}</Button>}
          </div>
        }
      />

      {status === 'escalated' && (
        <div className="cx-banner danger" role="status">
          <Flag size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <b>{isLeader ? t('ca.banner.escalatedLeader') : t('ca.banner.escalatedManager', undefined, { name: complaint.escalated_by_name || '—' })}</b>
            {complaint.escalated_at && <span>{new Date(complaint.escalated_at).toLocaleString()}</span>}
            {complaint.escalation_note && <p className="cx-quote">{complaint.escalation_note}</p>}
          </div>
        </div>
      )}
      {status !== 'escalated' && complaint.return_note && isOpenForLeader && (
        <div className="cx-banner warn" role="status">
          <Undo2 size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <b>{t('ca.banner.returned', undefined, { name: complaint.returned_by_name || '—' })}</b>
            <p className="cx-quote">{complaint.return_note}</p>
          </div>
        </div>
      )}

      <DetailGrid items={[
        { label: t('common.status'), value: <StatusBadge status={complaint.status} map={STATUS_MAP} /> },
        { label: t('common.priority'), value: <StatusBadge status={complaint.priority} map={PRIORITY_MAP} /> },
        { label: t('ca.col.source'), value: <span style={{ textTransform: 'capitalize' }}>{complaint.source}</span> },
        { label: t('ca.col.assigned'), value: complaint.assigned_to_name || '—' },
        ...(complaint.customer_status && complaint.customer_status !== 'active' ? [{ label: t('ca.customerStatus'), value: <StatusBadge status={complaint.customer_status} /> }] : []),
        { label: t('ca.resolvedAt'), value: complaint.resolved_at ? new Date(complaint.resolved_at).toLocaleString() : '—' },
        { label: t('ca.closedAt'), value: complaint.closed_at ? new Date(complaint.closed_at).toLocaleString() : '—' },
      ]} />

      <Card style={{ padding: '16px', marginTop: '16px' }}>
        <h3 style={{ margin: '0 0 8px', fontSize: '14px' }}>{t('ca.description')}</h3>
        <p style={{ margin: 0, fontSize: '13px', whiteSpace: 'pre-wrap' }}>{complaint.description}</p>
      </Card>

      {complaint.attachments && complaint.attachments.length > 0 && (
        <Card style={{ padding: '16px', marginTop: '16px' }}>
          <h3 style={{ margin: '0 0 8px', fontSize: '14px' }}>Attachments</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {complaint.attachments.map((a) => (
              <button
                key={a.id}
                onClick={() => apiClient.downloadAuthorizedFile(`/v2/complaints/${id}/attachments/${a.id}`, a.original_filename)}
                style={attachmentLinkStyle}
              >
                {a.original_filename} ({a.mime_type})
              </button>
            ))}
          </div>
        </Card>
      )}

      <RoleGate roles={['admin', 'gudoomiye']}>
        <Card style={{ padding: '16px', marginTop: '16px' }}>
          <h3 style={{ margin: '0 0 12px', fontSize: '14px' }}>Manage</h3>

          <div style={{ marginBottom: '14px' }}>
            <label style={labelStyle}>Priority</label>
            <div style={{ display: 'flex', gap: '8px' }}>
              {['low', 'medium', 'high'].map((p) => (
                <Button key={p} variant={complaint.priority === p ? 'primary' : 'secondary'} onClick={() => handlePriority(p)} disabled={priorityMut.isPending}>
                  {p.charAt(0).toUpperCase() + p.slice(1)}
                </Button>
              ))}
            </div>
          </div>

          <div style={{ marginBottom: '14px' }}>
            <label style={labelStyle}>Assign to Employee (office staff, same zone, active)</label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                type="number" placeholder="Employee ID" value={employeeId}
                onChange={(e) => setEmployeeId(e.target.value)} style={inputStyle}
              />
              <Button onClick={handleAssign} disabled={assignMut.isPending || !employeeId}>Assign</Button>
            </div>
          </div>

          <div>
            <label style={labelStyle}>Reply to Customer</label>
            <textarea
              value={replyText} onChange={(e) => setReplyText(e.target.value)}
              rows={3} style={{ ...inputStyle, width: '100%', boxSizing: 'border-box', resize: 'vertical' }}
              placeholder="Write a reply — the customer will be notified."
            />
            <Button onClick={handleReply} disabled={replyMut.isPending || !replyText.trim()} style={{ marginTop: '8px' }}>Send Reply</Button>
          </div>
        </Card>
      </RoleGate>

      {complaint.events && (isLeader || isManager || role === 'zone_accountant' || role === 'head_of_cashiers') && (
        <Card style={{ padding: '16px', marginTop: '16px' }}>
          <h3 style={{ margin: '0 0 12px', fontSize: '14px' }}>{t('ca.timeline.title')}</h3>
          <ComplaintTimeline events={complaint.events} />
        </Card>
      )}

      {complaint.admin_reply && (
        <Card style={{ padding: '16px', marginTop: '16px' }}>
          <h3 style={{ margin: '0 0 8px', fontSize: '14px' }}>Staff Reply</h3>
          <p style={{ margin: 0, fontSize: '13px', whiteSpace: 'pre-wrap' }}>{complaint.admin_reply}</p>
          <p style={{ margin: '8px 0 0', fontSize: '11px', color: 'var(--text-muted)' }}>{new Date(complaint.replied_at).toLocaleString()}</p>
        </Card>
      )}
      <ComplaintNoteDialog
        key={dialog || 'closed'} open={!!dialog} title={dialogCfg.title} intro={dialogCfg.intro} label={dialogCfg.label} confirmLabel={dialogCfg.confirm}
        tone={dialog === 'escalate' ? 'danger' : 'primary'} pending={pendingAny} error={dialogError}
        min={dialog === 'note' ? 3 : undefined} max={dialog === 'note' ? 1000 : undefined}
        onConfirm={confirmDialog} onClose={closeDialog}
      />
    </div>
  );
}

const backLinkStyle = {
  display: 'inline-flex', alignItems: 'center', gap: '6px', background: 'none', border: 'none',
  color: 'var(--text-muted)', fontWeight: 700, fontSize: '12px', cursor: 'pointer', padding: 0, marginBottom: '16px',
};
const labelStyle = { display: 'block', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.03em', color: 'var(--text-muted)', marginBottom: '6px' };
const inputStyle = { padding: '9px 12px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', fontSize: '14px', fontFamily: 'inherit' };
const attachmentLinkStyle = { display: 'block', textAlign: 'left', background: 'none', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', fontSize: '13px', color: 'var(--brand-ink)', cursor: 'pointer' };
