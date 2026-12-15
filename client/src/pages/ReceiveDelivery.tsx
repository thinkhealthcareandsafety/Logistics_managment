import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import clsx from 'clsx';
import { apiClient } from '../api/client';
import { Skeleton, SkeletonRegion } from '../components/ui/Loading';
import { BrandMark } from '../components/ui/BrandMark';
import { EMPTY_DRAFT, ReceiptForm, relationLabel, type ReceiptDraft, type ReceiptSubmission } from '../components/receipt/ReceiptForm';
import { blobToDataUrl, dataUrlToBlob } from '../utils/image';

interface Confirmed {
  receivedBy: string;
  relation: string;
  receivedAt: string;
  confirmedAt?: string | null;
  invoiceReceived?: boolean | null;
  challanReceived?: boolean | null;
  reference?: string;
}

interface PublicReceipt {
  trackingNumber: string;
  carrierName: string;
  productName: string;
  quantity: number | null;
  customerName: string;
  deliverTo: string;
  shippingDate: string | null;
  deliveredAt?: string | null;
  boxes?: number | null;
  invoiceNumber?: string;
  challanNumber?: string;
  orderNumber?: string;
  confirmed: Confirmed | null;
}

/** A submission kept on the phone until it can be sent - pictures as data URLs. */
type Queued = Omit<ReceiptSubmission, 'photos' | 'signature' | 'invoicePhoto' | 'challanPhoto'> & {
  photos: string[];
  signature: string;
  invoicePhoto?: string;
  challanPhoto?: string;
};

const queueKey = (t: string) => `th.receipt.queue.${t}`;
// v2: drafts from the older form (ticks, condition) aren't carried over.
const draftKey = (t: string) => `th.receipt.draft2.${t}`;
const RETRY_MS = 30_000;
const FILE_FIELDS = new Set(['photos', 'signature', 'invoicePhoto', 'challanPhoto', 'location']);

function load<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}
function store(key: string, value: unknown) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

async function toFormData(s: Queued) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(s)) {
    if (FILE_FIELDS.has(k) || v == null) continue;
    fd.append(k, String(v));
  }
  if (s.location) {
    fd.append('lat', String(s.location.lat));
    fd.append('lng', String(s.location.lng));
    fd.append('accuracy', String(s.location.accuracy));
  }
  for (const [i, p] of s.photos.entries()) fd.append('photos', await dataUrlToBlob(p), `photo-${i + 1}.jpg`);
  if (s.invoicePhoto) fd.append('invoicePhoto', await dataUrlToBlob(s.invoicePhoto), 'invoice.jpg');
  if (s.challanPhoto) fd.append('challanPhoto', await dataUrlToBlob(s.challanPhoto), 'challan.jpg');
  fd.append('signature', await dataUrlToBlob(s.signature), 'signature.png');
  return fd;
}

const when = (d?: string | null) => (d ? format(new Date(d), 'd MMM yyyy, h:mm a') : '');

function Fact({ label, children, mono, highlight }: { label: string; children: ReactNode; mono?: boolean; highlight?: boolean }) {
  return (
    <div className={clsx('rounded-xl px-3 py-2.5', highlight ? 'bg-brand-50 ring-1 ring-inset ring-brand-100' : 'bg-slate-50')}>
      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={clsx('mt-0.5 truncate text-[14px] font-semibold text-slate-900', mono && 'font-mono tracking-tight')}>{children}</p>
    </div>
  );
}

/** What's in the box and the papers that should be with it. */
function ShipmentCard({ data }: { data: PublicReceipt }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <div className="bg-gradient-to-br from-brand-900 to-brand-700 px-4 py-4 text-white sm:px-5">
        <p className="text-[12px] font-medium uppercase tracking-wider text-brand-100">Shipment for</p>
        <p className="mt-0.5 text-[19px] font-semibold leading-tight">{data.customerName || 'ThinkHealth customer'}</p>
        <p className="mt-1.5 text-[14px] text-brand-50">
          {data.productName}
          {data.quantity ? ` · ${data.quantity} unit${data.quantity === 1 ? '' : 's'}` : ''}
          {data.boxes ? ` · ${data.boxes} box${data.boxes === 1 ? '' : 'es'}` : ''}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-2 p-3 sm:p-4">
        <Fact label="Invoice no." mono highlight>
          {data.invoiceNumber || <span className="font-sans font-normal text-slate-400">Not on record</span>}
        </Fact>
        <Fact label="Delivery challan no." mono highlight>
          {data.challanNumber || <span className="font-sans font-normal text-slate-400">Not on record</span>}
        </Fact>
        <Fact label="AWB / tracking" mono>
          {data.trackingNumber}
        </Fact>
        <Fact label="Courier">{data.carrierName || '-'}</Fact>
        {data.orderNumber && (
          <Fact label="Order no." mono>
            {data.orderNumber}
          </Fact>
        )}
        {data.deliverTo && <Fact label="Delivered to">{data.deliverTo}</Fact>}
        {data.shippingDate && <Fact label="Shipped on">{format(new Date(data.shippingDate), 'd MMM yyyy')}</Fact>}
        {data.deliveredAt && <Fact label="Delivered on">{format(new Date(data.deliveredAt), 'd MMM yyyy')}</Fact>}
      </div>
    </section>
  );
}

function ConfirmedCard({ confirmed, data }: { confirmed: Confirmed; data?: PublicReceipt }) {
  const paper = (label: string, v?: boolean | null) =>
    v == null ? null : (
      <li className={clsx('flex items-center justify-between rounded-lg px-3 py-2 text-[13px]', v ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900')}>
        <span>{label}</span>
        <span className="font-semibold">{v ? 'Received' : 'Not received - we’ll send a copy'}</span>
      </li>
    );
  return (
    <section className="overflow-hidden rounded-2xl border border-emerald-200 bg-white text-center shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <div className="bg-gradient-to-b from-emerald-50 to-white px-5 pb-4 pt-7">
        <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-600 text-white shadow-lg shadow-emerald-600/25">
          <svg className="h-7 w-7" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
            <path d="M4.5 10.5l3.5 3.5 7.5-8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <h1 className="mt-3 text-[19px] font-semibold text-emerald-900">Delivery confirmed</h1>
        <p className="mt-1 text-[14px] text-slate-600">
          Received by <strong className="text-slate-900">{confirmed.receivedBy}</strong> ({relationLabel(confirmed.relation)})
          {confirmed.receivedAt && <> on {when(confirmed.receivedAt)}</>}.
        </p>
      </div>
      <div className="space-y-3 px-5 pb-5 text-left">
        {(confirmed.invoiceReceived != null || confirmed.challanReceived != null) && (
          <ul className="space-y-1.5">
            {paper(`Invoice${data?.invoiceNumber ? ` ${data.invoiceNumber}` : ''}`, confirmed.invoiceReceived)}
            {paper(`Delivery challan${data?.challanNumber ? ` ${data.challanNumber}` : ''}`, confirmed.challanReceived)}
          </ul>
        )}
        {confirmed.reference && (
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-center text-[12px] text-slate-500">
            Reference <span className="font-mono font-semibold text-slate-800">{confirmed.reference}</span>
          </p>
        )}
        <p className="text-center text-[13px] text-slate-500">Thank you - you can close this page.</p>
      </div>
    </section>
  );
}

/**
 * The delivery receipt, opened from the link emailed on delivery or the QR on the
 * delivery slip. Whoever takes the parcel in confirms who they are, whether the invoice
 * and delivery challan came (with a photo of each), a photo, a signature and their
 * location. No sign-in. With no internet, it's kept on the phone and sent by itself
 * when the connection is back.
 */
export function ReceiveDelivery() {
  const { token = '' } = useParams<{ token: string }>();
  const { data, isLoading, error } = useQuery({
    queryKey: ['public-receipt', token],
    queryFn: () => apiClient.get<PublicReceipt>(`/public/receipts/${token}`).then((r) => r.data),
    // A wrong link stays wrong; anything else (busy, slow network) is worth retrying.
    retry: (n, err) => (err as { response?: { status?: number } })?.response?.status !== 404 && n < 3,
    retryDelay: (n) => 1500 * (n + 1),
    // Loaded once is enough - a failed background re-check must never replace the form.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const errorStatus = (error as { response?: { status?: number } } | null)?.response?.status;
  const [queued, setQueued] = useState<Queued | null>(() => load<Queued>(queueKey(token)));
  const [done, setDone] = useState<Confirmed | null>(null);
  const [sending, setSending] = useState(false);
  const [laterError, setLaterError] = useState('');
  /** Why the last try didn't go through - shown small, so a report can say what happened. */
  const [failReason, setFailReason] = useState('');

  /** Sends a saved receipt. Resolves true when it reached the server (or was already confirmed). */
  const send = useCallback(
    async (s: Queued) => {
      try {
        const res = await apiClient.post<{ confirmed: Confirmed }>(`/public/receipts/${token}`, await toFormData(s), {
          timeout: 90_000,
        });
        store(queueKey(token), null);
        store(draftKey(token), null);
        setQueued(null);
        setDone(res.data.confirmed);
        return true;
      } catch (err) {
        const status = (err as { response?: { status?: number; data?: { message?: string } } }).response?.status;
        if (status === 409) {
          // Someone already confirmed it - nothing more to send.
          store(queueKey(token), null);
          setQueued(null);
          setDone({ receivedBy: s.receivedBy, relation: s.relation, receivedAt: s.receivedAt });
          return true;
        }
        if (status && status < 500) {
          store(queueKey(token), null);
          setQueued(null);
          throw new Error((err as { response?: { data?: { message?: string } } }).response?.data?.message || 'Could not submit');
        }
        const e = err as { code?: string; message?: string };
        setFailReason(
          !navigator.onLine ? 'no internet' : status ? `server error ${status}` : e.code === 'ECONNABORTED' ? 'the server took too long to answer' : e.message || 'network error'
        );
        return false; // no connection / server busy - keep it and try again
      }
    },
    [token]
  );

  async function retryNow() {
    if (!queued || sending) return;
    setSending(true);
    try {
      await send(queued);
    } catch (err) {
      setLaterError((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  // Keep trying a saved receipt: when the phone comes back online, and every 30 s.
  useEffect(() => {
    if (!queued) return;
    let stopped = false;
    const attempt = async () => {
      if (stopped || sending || !navigator.onLine) return;
      setSending(true);
      try {
        await send(queued);
      } catch (err) {
        // Refused when it finally went through - show why, with the form to try again.
        setLaterError((err as Error).message);
      } finally {
        setSending(false);
      }
    };
    attempt();
    window.addEventListener('online', attempt);
    const timer = window.setInterval(attempt, RETRY_MS);
    return () => {
      stopped = true;
      window.removeEventListener('online', attempt);
      window.clearInterval(timer);
    };
  }, [queued]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(sub: ReceiptSubmission) {
    const q: Queued = {
      ...sub,
      photos: await Promise.all(sub.photos.map(blobToDataUrl)),
      signature: await blobToDataUrl(sub.signature),
      invoicePhoto: sub.invoicePhoto ? await blobToDataUrl(sub.invoicePhoto) : undefined,
      challanPhoto: sub.challanPhoto ? await blobToDataUrl(sub.challanPhoto) : undefined,
    };
    if (navigator.onLine && (await send(q))) return;
    // Offline (or the upload failed): keep it on this phone and send it later.
    if (!store(queueKey(token), q)) throw new Error('No internet, and this phone has no room to save it - please try again when online');
    setQueued(q);
  }

  const confirmed = done || data?.confirmed || null;
  const draft = load<ReceiptDraft>(draftKey(token)) || EMPTY_DRAFT;

  return (
    <div className="min-h-screen bg-gradient-to-b from-brand-50/70 via-slate-50 to-slate-50">
      <header className="sticky top-0 z-10 border-b border-slate-200/80 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <BrandMark size={34} />
            <div>
              <p className="text-[15px] font-semibold leading-tight text-slate-900">Delivery confirmation</p>
              <p className="text-[12px] text-slate-500">ThinkHealth · Proof of delivery</p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-200">
            <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
              <rect x="5" y="11" width="14" height="9" rx="2" />
              <path d="M8 11V8a4 4 0 118 0v3" />
            </svg>
            Secure
          </span>
        </div>
      </header>

      <main className="mx-auto max-w-xl space-y-4 px-4 py-5 pb-10">
        {isLoading && !queued ? (
          <SkeletonRegion label="Loading the shipment">
            <Skeleton className="h-44 w-full rounded-2xl" />
            <Skeleton className="mt-4 h-72 w-full rounded-2xl" />
          </SkeletonRegion>
        ) : confirmed ? (
          <>
            <ConfirmedCard confirmed={confirmed} data={data} />
            {data && <ShipmentCard data={data} />}
          </>
        ) : queued ? (
          <section className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-center">
            <h1 className="text-[17px] font-semibold text-amber-900">Saved on this phone</h1>
            <p className="mt-2 text-[14px] leading-relaxed text-amber-900">
              {navigator.onLine
                ? 'We couldn’t reach our server just now. Your confirmation is saved and we’ll keep trying every 30 seconds - keep this page open, or open the same link again later.'
                : 'There’s no internet right now. Your confirmation is saved and will be sent by itself as soon as the connection is back - keep this page open, or open the same link again later.'}
            </p>
            <p className="mt-3 inline-flex items-center gap-2 text-[12px] font-medium text-amber-700">
              <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" aria-hidden />
              {sending ? 'Sending…' : navigator.onLine ? 'Trying again shortly…' : 'Waiting for internet…'}
            </p>
            {navigator.onLine && (
              <div>
                <button type="button" onClick={retryNow} disabled={sending} className="btn-primary mt-4 h-9 px-4 py-0 text-[13px]">
                  {sending ? 'Sending…' : 'Try now'}
                </button>
              </div>
            )}
            {failReason && <p className="mt-3 text-[11px] text-amber-700/80">Last try: {failReason}</p>}
          </section>
        ) : !data ? (
          <section className="rounded-2xl border border-slate-200 bg-white p-6 text-center">
            {errorStatus === 404 ? (
              <>
                <h1 className="text-[16px] font-semibold text-slate-900">This confirmation link has been replaced</h1>
                <p className="mt-1 text-[14px] text-slate-600">Please ask ThinkHealth for the new link.</p>
              </>
            ) : (
              <>
                <h1 className="text-[16px] font-semibold text-slate-900">Couldn’t open the page just now</h1>
                <p className="mt-1 text-[14px] text-slate-600">
                  {errorStatus === 429 ? 'Too many tries in a short time - wait a few minutes,' : 'Check the internet,'} then try again.
                </p>
                <button type="button" onClick={() => window.location.reload()} className="btn-primary mt-4 h-9 px-4 py-0 text-[13px]">
                  Try again
                </button>
              </>
            )}
          </section>
        ) : (
          <>
            <div className="px-1">
              <h1 className="text-[21px] font-semibold leading-tight text-slate-900">Confirm you received this parcel</h1>
              <p className="mt-1 text-[14px] leading-relaxed text-slate-600">
                Please check that the <strong className="text-slate-800">invoice</strong> and the <strong className="text-slate-800">delivery challan</strong>{' '}
                came with the goods. It takes about two minutes.
              </p>
            </div>
            <ShipmentCard data={data} />
            {laterError && (
              <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700">
                The saved confirmation couldn’t be sent: {laterError}
              </p>
            )}
            <ReceiptForm
              mode="receiver"
              documents={{ invoiceNumber: data.invoiceNumber, challanNumber: data.challanNumber }}
              initial={draft}
              onDraft={(d) => store(draftKey(token), d)}
              onSubmit={submit}
              submitLabel="Confirm delivery"
            />
          </>
        )}
      </main>
    </div>
  );
}
