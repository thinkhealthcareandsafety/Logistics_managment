import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { apiClient } from '../../api/client';
import type { Shipment } from '../../types/shipment';
import { Modal } from '../Modal';
import { Spinner } from '../ui/Loading';
import { deliveredOn } from '../../utils/logistics';
import { RECEIPT_CHECKS, ReceiptForm, conditionLabel, relationLabel, type ReceiptSubmission } from './ReceiptForm';

interface ReceiptInfo {
  link: string;
  receipt: {
    receivedBy: string;
    relation: string;
    relationNote: string;
    phone: string;
    condition: 'good' | 'damaged' | 'partial';
    checks: { parcel: boolean; invoice: boolean; challan: boolean } | null;
    remarks: string;
    receivedAt: string;
    confirmedAt: string;
    photoCount: number;
    hasInvoicePhoto?: boolean;
    hasChallanPhoto?: boolean;
    documents?: { invoiceNumber: string; challanNumber: string };
    ip?: string;
    userAgent?: string;
    location: { lat: number; lng: number; accuracy: number | null } | null;
    via: 'link' | 'staff';
    recordedByName: string;
  } | null;
}

const errorMessage = (err: unknown, fallback: string) =>
  (err as { response?: { data?: { message?: string } } })?.response?.data?.message || fallback;

function toFormData(s: ReceiptSubmission) {
  const fd = new FormData();
  for (const k of ['receivedBy', 'relation', 'relationNote', 'phone', 'receivedAt', 'parcelReceived', 'invoiceReceived', 'challanReceived'] as const)
    fd.append(k, String(s[k] ?? ''));
  if (s.invoicePhoto) fd.append('invoicePhoto', s.invoicePhoto, 'invoice.jpg');
  if (s.challanPhoto) fd.append('challanPhoto', s.challanPhoto, 'challan.jpg');
  if (s.location) {
    fd.append('lat', String(s.location.lat));
    fd.append('lng', String(s.location.lng));
  }
  s.photos.forEach((p, i) => fd.append('photos', p, `photo-${i + 1}.jpg`));
  fd.append('signature', s.signature, 'signature.png');
  return fd;
}

/** A receipt picture, fetched with the staff session (the endpoint needs sign-in). */
function ReceiptImage({ shipmentId, n, alt, className }: { shipmentId: string; n: string; alt: string; className: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let revoke = '';
    apiClient
      .get<Blob>(`/shipments/${shipmentId}/receipt/image`, { params: { n }, responseType: 'blob' })
      .then((r) => {
        revoke = URL.createObjectURL(r.data);
        setUrl(revoke);
      })
      .catch(() => setUrl(''));
    return () => {
      if (revoke) URL.revokeObjectURL(revoke);
    };
  }, [shipmentId, n]);
  if (!url) return <div className={clsx(className, 'shimmer bg-slate-100')} aria-label={`Loading ${alt}`} />;
  return (
    <a href={url} target="_blank" rel="noreferrer" title="Open full size">
      <img src={url} alt={alt} className={className} />
    </a>
  );
}

export interface ReceiptSettings {
  emailConfigured: boolean;
  /** RECEIPT_AUTO_SEND on the server: the link goes out by itself on delivery. */
  autoSend?: boolean;
}

export const receiptSettingsQuery = {
  queryKey: ['receipt-settings'],
  queryFn: () => apiClient.get<ReceiptSettings>('/shipments/receipt-settings').then((r) => r.data),
};

// ─────────────── Receipt emails: link -> reminder -> final reminder ───────────────
// Same schedule as the server (customerNotification.service.js). While automatic
// sending is off, it decides which deliveries are *suggested* for a click today.

export type ReceiptStage = 'first' | 'reminder' | 'final';
const DAY = 24 * 60 * 60 * 1000;
const REMINDER_AFTER = 2 * DAY;
const FINAL_AFTER = 5 * DAY;
const WINDOW = 10 * DAY;

export const STAGE_BUTTON: Record<ReceiptStage, string> = {
  first: 'Send link',
  reminder: 'Send reminder',
  final: 'Send final reminder',
};
const STAGE_NAME: Record<ReceiptStage, string> = {
  first: 'the receipt link',
  reminder: 'a reminder',
  final: 'the final reminder (sales in CC)',
};

/** The next email in the sequence, due or not; null once all three have gone. */
export function nextReceiptStage(s: Shipment): ReceiptStage | null {
  if (!s.receiptEmailSentAt) return 'first';
  if (!s.receiptReminderSentAt) return 'reminder';
  if (!s.receiptFinalReminderSentAt) return 'final';
  return null;
}

/** Which email is due today by the schedule, if any - the "suggested to send" list. */
export function suggestedReceiptStage(s: Shipment, now = Date.now()): ReceiptStage | null {
  if (s.receipt?.confirmedAt || s.status !== 'delivered' || s.direction === 'inbound') return null;
  const on = deliveredOn(s)?.getTime();
  if (!on || now - on > WINDOW) return null;
  if (!s.receiptEmailSentAt) return 'first';
  if (!s.receiptReminderSentAt) return now - new Date(s.receiptEmailSentAt).getTime() >= REMINDER_AFTER ? 'reminder' : null;
  if (!s.receiptFinalReminderSentAt) {
    return now - on >= FINAL_AFTER && now - new Date(s.receiptReminderSentAt).getTime() >= DAY ? 'final' : null;
  }
  return null;
}

/** Emails the client the next receipt email now; asks for an address when the shipment has none. */
export function useEmailReceiptLink() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, to, stage }: { id: string; to?: string; stage?: ReceiptStage }) =>
      apiClient
        .post<{ sent: boolean; to: string; stage: ReceiptStage; sentAt: string }>(`/shipments/${id}/receipt/email`, { ...(to ? { to } : {}), ...(stage ? { stage } : {}) })
        .then((r) => r.data),
    onSuccess: (d, v) => {
      toast.success(`Sent ${STAGE_NAME[d.stage] || 'the email'} to ${d.to}`);
      queryClient.invalidateQueries({ queryKey: ['shipment', v.id] });
      queryClient.invalidateQueries({ queryKey: ['shipments'] });
    },
    onError: (err) => toast.error(errorMessage(err, 'Could not send the email')),
  });
}

/** "Send all suggested" - every delivery whose next email is due today, in one go. */
export function useSendSuggestedReceipts() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiClient
        .post<{ first: number; reminder: number; final: number; failed: string[] }>('/shipments/receipts/send-suggested')
        .then((r) => r.data),
    onSuccess: (d) => {
      const sent = d.first + d.reminder + d.final;
      const parts = [d.first && `${d.first} link${d.first > 1 ? 's' : ''}`, d.reminder && `${d.reminder} reminder${d.reminder > 1 ? 's' : ''}`, d.final && `${d.final} final`].filter(Boolean);
      if (sent) toast.success(`Sent ${sent} email${sent > 1 ? 's' : ''}: ${parts.join(', ')}`);
      else if (!d.failed.length) toast('Nothing due to send right now');
      if (d.failed.length) toast.error(`Could not send to ${d.failed.length}: ${d.failed.slice(0, 5).join(', ')}${d.failed.length > 5 ? '…' : ''}`);
      queryClient.invalidateQueries({ queryKey: ['shipments'] });
      queryClient.invalidateQueries({ queryKey: ['shipment'] });
    },
    onError: (err) => toast.error(errorMessage(err, 'Could not send the emails')),
  });
}

/**
 * Sends the next email to the client's address after a confirm, or asks for an address
 * first (it's then saved on the shipment). After all three, it offers the link again.
 */
export function sendReceiptEmail(shipment: Shipment, mutate: ReturnType<typeof useEmailReceiptLink>['mutate']) {
  const stage = nextReceiptStage(shipment) ?? 'first';
  const email = shipment.customerInfo?.email?.trim();
  if (email) {
    const what = nextReceiptStage(shipment) ? STAGE_NAME[stage] : 'the receipt link again (all 3 emails have already gone)';
    if (window.confirm(`Email ${what} to ${email}?`)) mutate({ id: shipment._id, stage });
    return;
  }
  const typed = window.prompt('This shipment has no client email. Enter the email to send the receipt link to (it will be saved on the shipment):', '');
  if (typed?.trim()) mutate({ id: shipment._id, to: typed.trim(), stage });
}

/** Whether, and when, the client has been emailed the link - automatic on delivery, or by hand. */
function EmailStatus({ shipment, settings, onPreview }: { shipment: Shipment; settings?: ReceiptSettings; onPreview: () => void }) {
  const email = shipment.customerInfo?.email;
  const sentOn = (d?: string | null) => (d ? format(new Date(d), 'd MMM yyyy, h:mm a') : '');
  const lines: string[] = [];
  if (shipment.receiptEmailSentAt) lines.push(`Last emailed to ${email || 'the client'} on ${sentOn(shipment.receiptEmailSentAt)}.`);
  if (shipment.receiptReminderSentAt) lines.push(`Reminder sent ${sentOn(shipment.receiptReminderSentAt)}.`);
  if (shipment.receiptFinalReminderSentAt) lines.push(`Final reminder sent ${sentOn(shipment.receiptFinalReminderSentAt)} - no more emails; follow up by phone.`);
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-[12px] leading-relaxed">
      <p className="font-medium text-slate-800">
        {settings?.autoSend === false ? 'Not sent automatically right now' : 'Emailed to the client automatically when it’s delivered'}
      </p>
      <p className="text-slate-500">
        {settings?.autoSend === false
          ? `Automatic sending is switched off for now - use the Send button to email it.${lines.length ? ' ' + lines.join(' ') : ''}`
          : settings && !settings.emailConfigured
          ? 'Email isn’t set up on the server yet (SMTP settings), so nothing is going out - ask whoever manages the server to add it.'
          : !email
            ? 'No client email on this shipment - add one (Edit) so the link goes out on delivery, or use the Send button.'
            : lines.length
              ? lines.join(' ')
              : `Goes to ${email} with the thank-you + feedback email as soon as the courier marks it delivered.`}
      </p>
      <button type="button" onClick={onPreview} className="mt-1 font-medium text-brand-700 hover:text-brand-900">
        Preview the email →
      </button>
    </div>
  );
}

/** The "Delivered" email exactly as the server would build it. Sends nothing. */
function DeliveredPreview({ shipmentId, onClose }: { shipmentId: string; onClose: () => void }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['delivered-preview', shipmentId],
    queryFn: () =>
      apiClient
        .get<{ receiptUrl: string; feedbackUrl: string; email: { subject: string; html: string } }>(`/shipments/${shipmentId}/receipt/delivered-preview`)
        .then((r) => r.data),
  });
  return (
    <Modal size="lg" title="The email the client gets on delivery" description="Preview only - nothing is sent." onClose={onClose}>
      {isLoading ? (
        <Spinner />
      ) : isError || !data ? (
        <p className="text-[13px] text-red-700">Could not build the preview.</p>
      ) : (
        <div className="space-y-4 text-[13px]">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
            <p className="mb-3 text-[12px] text-slate-500">
              Subject: <span className="font-medium text-slate-800">{data.email.subject}</span>
            </p>
            <div className="rounded-lg bg-white p-2" dangerouslySetInnerHTML={{ __html: data.email.html }} />
          </div>
          <p className="text-[12px] text-slate-500">
            Want to see the pages the links open?{' '}
            <a href={data.receiptUrl} target="_blank" rel="noreferrer" className="font-medium text-brand-700 hover:text-brand-900">
              Receipt form
            </a>{' '}
            (look only - submitting it records a real receipt) ·{' '}
            <a href={data.feedbackUrl} target="_blank" rel="noreferrer" className="font-medium text-brand-700 hover:text-brand-900">
              Feedback form
            </a>
          </p>
        </div>
      )}
    </Modal>
  );
}

/**
 * Proof of delivery on the shipment page: who received it, their photo and signature -
 * or, until then, the ways to get it: the delivery slip with its QR (in the box), the
 * link by email (automatic on delivery, or sent now), or recording it here.
 */
export function DeliveryReceiptCard({ shipment }: { shipment: Shipment }) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['receipt', shipment._id],
    queryFn: () => apiClient.get<ReceiptInfo>(`/shipments/${shipment._id}/receipt`).then((r) => r.data),
  });
  const [recording, setRecording] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const { data: settings } = useQuery(receiptSettingsQuery);
  const emailLink = useEmailReceiptLink();

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['receipt', shipment._id] });
    queryClient.invalidateQueries({ queryKey: ['shipment', shipment._id] });
    queryClient.invalidateQueries({ queryKey: ['shipments'] });
  };

  const reset = useMutation({
    mutationFn: () => apiClient.delete(`/shipments/${shipment._id}/receipt`),
    onSuccess: () => {
      toast.success('Receipt removed - share the new link to collect it again');
      refresh();
    },
    onError: (err) => toast.error(errorMessage(err, 'Could not remove the receipt')),
  });

  const r = data?.receipt;

  return (
    <section className="rounded-xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-3">
        <h2 className="text-[15px] font-semibold text-slate-950">Delivery receipt</h2>
        {r ? (
          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[12px] font-medium text-emerald-700">Confirmed</span>
        ) : (
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[12px] font-medium text-slate-600">Waiting</span>
        )}
      </div>

      <div className="p-5 text-[13px]">
        {isLoading || !data ? (
          <Spinner />
        ) : r ? (
          <div className="space-y-4">
            <div>
              <p className="text-[15px] font-semibold text-slate-900">
                {r.receivedBy}
                <span className="ml-2 text-[13px] font-normal text-slate-500">
                  {relationLabel(r.relation)}
                  {r.relationNote ? ` · ${r.relationNote}` : ''}
                </span>
              </p>
              <p className="mt-0.5 text-slate-600">
                Received {format(new Date(r.receivedAt), 'd MMM yyyy, h:mm a')}
                {r.phone && <> · {r.phone}</>}
              </p>
              {/* Older receipts still asked about the box's condition - show it only when something was wrong. */}
              {r.condition && r.condition !== 'good' && (
                <p className="mt-1 font-medium text-red-700">
                  {conditionLabel(r.condition)}
                  {r.remarks && <span className="font-normal text-slate-700"> - {r.remarks}</span>}
                </p>
              )}
              <ReceiptChecks checks={r.checks} documents={r.documents} />
            </div>

            {(r.hasInvoicePhoto || r.hasChallanPhoto) && (
              <div className="flex flex-wrap gap-3">
                {r.hasInvoicePhoto && (
                  <div>
                    <p className="mb-1 text-[12px] text-slate-500">Invoice{r.documents?.invoiceNumber ? ` ${r.documents.invoiceNumber}` : ''}</p>
                    <ReceiptImage shipmentId={shipment._id} n="invoice" alt="Invoice received" className="h-32 w-28 rounded-lg border border-slate-200 bg-white object-cover" />
                  </div>
                )}
                {r.hasChallanPhoto && (
                  <div>
                    <p className="mb-1 text-[12px] text-slate-500">Delivery challan{r.documents?.challanNumber ? ` ${r.documents.challanNumber}` : ''}</p>
                    <ReceiptImage shipmentId={shipment._id} n="challan" alt="Delivery challan received" className="h-32 w-28 rounded-lg border border-slate-200 bg-white object-cover" />
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-end gap-3">
              {Array.from({ length: r.photoCount }, (_, i) => (
                <ReceiptImage key={i} shipmentId={shipment._id} n={String(i)} alt={`Receipt photo ${i + 1}`} className="h-28 w-28 rounded-lg border border-slate-200 object-cover" />
              ))}
              <div>
                <p className="mb-1 text-[12px] text-slate-500">Signature</p>
                <ReceiptImage shipmentId={shipment._id} n="signature" alt="Receiver's signature" className="h-20 w-48 rounded-lg border border-slate-200 bg-white object-contain" />
              </div>
            </div>

            <p className="text-[12px] text-slate-500">
              {r.via === 'link' ? 'Confirmed by the receiver on the receipt link' : `Recorded by ${r.recordedByName || 'staff'}`} ·{' '}
              {format(new Date(r.confirmedAt), 'd MMM yyyy, h:mm a')}
              {r.location && (
                <>
                  {' · '}
                  <a
                    href={`https://www.google.com/maps?q=${r.location.lat},${r.location.lng}`}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-brand-700 hover:text-brand-900"
                  >
                    Where it was signed
                  </a>
                </>
              )}
            </p>
            {(r.ip || r.userAgent) && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-lg bg-slate-50 px-3 py-2 text-[12px]">
                {r.ip && (
                  <>
                    <dt className="text-slate-500">IP address</dt>
                    <dd className="font-mono text-slate-800">{r.ip}</dd>
                  </>
                )}
                {r.location && (
                  <>
                    <dt className="text-slate-500">Location</dt>
                    <dd className="font-mono text-slate-800">
                      {r.location.lat.toFixed(5)}, {r.location.lng.toFixed(5)}
                      {r.location.accuracy != null && ` (±${r.location.accuracy} m)`}
                    </dd>
                  </>
                )}
                {r.userAgent && (
                  <>
                    <dt className="text-slate-500">Device</dt>
                    <dd className="truncate text-slate-700" title={r.userAgent}>
                      {r.userAgent}
                    </dd>
                  </>
                )}
              </dl>
            )}
            <button
              type="button"
              onClick={() => window.confirm('Remove this receipt? The old link stops working and a new one is made.') && reset.mutate()}
              className="text-[12px] font-medium text-slate-500 hover:text-red-700"
            >
              Remove receipt (wrong person or photo)
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="leading-relaxed text-slate-600">
              Whoever receives the parcel - the client, security, reception or a colleague - confirms it with their name, a photo and a signature on
              their own phone. No app or sign-in, and it saves itself if their internet is off.
            </p>
            <div className="flex flex-wrap gap-2">
              <Link to={`/shipments/${shipment._id}/slip`} target="_blank" className="btn-primary inline-flex h-8 items-center px-3 py-0 text-[13px]">
                Print QR sticker
              </Link>
              <button
                type="button"
                className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 py-0 text-[13px]"
                disabled={emailLink.isPending || settings?.emailConfigured === false}
                title={settings?.emailConfigured === false ? 'Email isn’t set up on the server yet' : `Email the receipt link to ${shipment.customerInfo?.email || 'the client'} now`}
                onClick={() => sendReceiptEmail(shipment, emailLink.mutate)}
              >
                {emailLink.isPending && <Spinner className="h-3.5 w-3.5" />}
                {emailLink.isPending ? 'Sending…' : (() => { const st = nextReceiptStage(shipment); return st ? STAGE_BUTTON[st] : 'Send link again'; })()}
              </button>
              <button
                type="button"
                className="btn-secondary h-8 px-3 py-0 text-[13px]"
                onClick={() =>
                  navigator.clipboard.writeText(data.link).then(
                    () => toast.success('Receipt link copied'),
                    () => toast.error('Could not copy - the link is ' + data.link)
                  )
                }
              >
                Copy link
              </button>
              <button type="button" className="btn-secondary h-8 px-3 py-0 text-[13px]" onClick={() => setRecording(true)}>
                Record receipt
              </button>
            </div>
            <p className="text-[12px] text-slate-500">
              Client busy or offline? There’s no deadline - they can do it later, or send you a photo and signature any way they like and you record it
              here.
            </p>
            <EmailStatus shipment={shipment} settings={settings} onPreview={() => setPreviewing(true)} />
            {previewing && <DeliveredPreview shipmentId={shipment._id} onClose={() => setPreviewing(false)} />}
          </div>
        )}
      </div>

      {recording && (
        <Modal title="Record delivery receipt" description="From the photo and signature the client sent you." onClose={() => setRecording(false)}>
          <ReceiptForm
            mode="staff"
            documents={{ invoiceNumber: shipment.zohoInvoice?.number || shipment.booking?.invoiceNumber, challanNumber: shipment.booking?.challanNumber }}
            submitLabel="Save receipt"
            onSubmit={async (s) => {
              try {
                await apiClient.post(`/shipments/${shipment._id}/receipt`, toFormData(s), { timeout: 60_000 });
              } catch (err) {
                throw new Error(errorMessage(err, 'Could not save the receipt'));
              }
              toast.success('Receipt saved');
              setRecording(false);
              refresh();
            }}
          />
        </Modal>
      )}
    </section>
  );
}

/** The receiver's answers: parcel, invoice, delivery challan - a missing paper stands out. */
export function ReceiptChecks({
  checks,
  documents,
}: {
  checks?: { parcel: boolean; invoice: boolean; challan: boolean } | null;
  documents?: { invoiceNumber: string; challanNumber: string };
}) {
  if (!checks) return null;
  const value = { parcelReceived: checks.parcel, invoiceReceived: checks.invoice, challanReceived: checks.challan };
  const number = { parcelReceived: '', invoiceReceived: documents?.invoiceNumber || '', challanReceived: documents?.challanNumber || '' };
  return (
    <ul className="mt-2 space-y-1">
      {RECEIPT_CHECKS.map((c) => (
        <li key={c.key} className={clsx('flex items-center gap-1.5 text-[13px]', value[c.key] ? 'text-emerald-700' : 'font-medium text-amber-700')}>
          <span aria-hidden>{value[c.key] ? '✓' : '✗'}</span>
          {value[c.key] ? c.label : `${c.label.replace(' received', '')} - not received`}
          {number[c.key] && <span className="font-mono text-[12px] font-normal text-slate-500">({number[c.key]})</span>}
        </li>
      ))}
    </ul>
  );
}
