import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import clsx from 'clsx';
import { PAPER_PHOTO, PARCEL_PHOTO, compressImage } from '../../utils/image';
import { SignaturePad, type SignaturePadHandle } from './SignaturePad';
import { Spinner } from '../ui/Loading';

export type Relation = 'self' | 'security' | 'reception' | 'colleague' | 'family' | 'other';

export const RELATIONS: { value: Relation; label: string; hint: string }[] = [
  { value: 'self', label: 'The client (myself)', hint: 'I placed the order' },
  { value: 'security', label: 'Security / watchman', hint: 'At the gate' },
  { value: 'reception', label: 'Reception / front desk', hint: 'Front office' },
  { value: 'colleague', label: 'Colleague / staff', hint: 'Someone on the team' },
  { value: 'family', label: 'Family member', hint: 'At home' },
  { value: 'other', label: 'Someone else', hint: 'Driver, store keeper…' },
];

/** Receipts from before the condition question was dropped still show what was chosen. */
const CONDITION_LABELS: Record<string, string> = {
  good: 'Received in good condition',
  damaged: 'Box damaged',
  partial: 'Some items missing',
};

export const relationLabel = (r: string) => RELATIONS.find((x) => x.value === r)?.label || r;
export const conditionLabel = (c: string) => CONDITION_LABELS[c] || c;

export interface ReceiptDraft {
  receivedBy: string;
  relation: Relation | '';
  relationNote: string;
  phone: string;
  parcelReceived: boolean;
  /** null until the receiver answers - "No" is an answer, not a blank. */
  invoiceReceived: boolean | null;
  challanReceived: boolean | null;
}

export interface ReceiptSubmission extends ReceiptDraft {
  /** When they pressed submit - kept even if it's sent later, once there's internet. */
  receivedAt: string;
  photos: Blob[];
  signature: Blob;
  invoicePhoto?: Blob;
  challanPhoto?: Blob;
  location?: { lat: number; lng: number; accuracy: number };
}

export const EMPTY_DRAFT: ReceiptDraft = {
  receivedBy: '',
  relation: '',
  relationNote: '',
  phone: '',
  parcelReceived: false,
  invoiceReceived: null,
  challanReceived: null,
};

/** The three things the receiver confirms - shown the same way on the staff side. */
export const RECEIPT_CHECKS: { key: 'parcelReceived' | 'invoiceReceived' | 'challanReceived'; label: string }[] = [
  { key: 'parcelReceived', label: 'Parcel received' },
  { key: 'invoiceReceived', label: 'Invoice received' },
  { key: 'challanReceived', label: 'Delivery challan received' },
];

const MAX_PHOTOS = 3;
type Photo = { blob: Blob; url: string };
type Geo = NonNullable<ReceiptSubmission['location']>;
type GeoState = { status: 'idle' | 'locating' | 'denied' | 'unavailable' } | { status: 'done'; value: Geo };

const digits = (s: string) => s.replace(/\D/g, '');

// ─────────────────────────── Small pieces ───────────────────────────

function CameraIcon({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <path d="M4 8h3l2-3h6l2 3h3v11H4z" strokeLinejoin="round" />
      <circle cx="12" cy="13" r="3.5" />
    </svg>
  );
}

function Check({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.6" aria-hidden>
      <path d="M4.5 10.5l3.5 3.5 7.5-8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A numbered step with a tick once it's complete. */
function Step({
  n,
  title,
  hint,
  done,
  optional,
  children,
}: {
  n: number;
  title: string;
  hint?: string;
  done: boolean;
  optional?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)] sm:p-5">
      <header className="mb-4 flex items-start gap-3">
        <span
          className={clsx(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold transition',
            done ? 'bg-emerald-600 text-white' : 'bg-brand-50 text-brand-800 ring-1 ring-inset ring-brand-200'
          )}
          aria-hidden
        >
          {done ? <Check /> : n}
        </span>
        <div>
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold leading-7 text-slate-900">
            {title}
            <span
              className={clsx(
                'rounded-full px-2 py-px text-[11px] font-semibold leading-5',
                optional ? 'bg-slate-100 text-slate-500' : 'bg-red-50 text-red-700 ring-1 ring-inset ring-red-200'
              )}
            >
              {optional ? 'Optional' : 'Required'}
            </span>
          </h2>
          {hint && <p className="text-[13px] leading-snug text-slate-500">{hint}</p>}
        </div>
      </header>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function FieldLabel({ htmlFor, children, optional }: { htmlFor?: string; children: ReactNode; optional?: boolean }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block text-[13px] font-medium text-slate-800">
      {children}
      {optional ? <span className="ml-1 font-normal text-slate-400">(optional)</span> : <span className="ml-0.5 text-red-600">*</span>}
    </label>
  );
}

/** One picture: a big camera target until taken, then the picture with Retake. */
function PhotoSlot({
  photo,
  onPick,
  onRemove,
  label,
  camera,
  tall,
}: {
  photo: Photo | null;
  onPick: (file: File) => void;
  onRemove: () => void;
  label: string;
  camera: boolean;
  tall?: boolean;
}) {
  if (photo)
    return (
      <div className="relative overflow-hidden rounded-xl border border-emerald-200 bg-emerald-50/40">
        <img src={photo.url} alt={label} className={clsx('w-full object-contain', tall ? 'h-56' : 'h-40')} />
        <div className="flex items-center justify-between gap-2 border-t border-emerald-200 bg-white px-3 py-2 text-[12px]">
          <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
            <Check /> Photo added
          </span>
          <button type="button" onClick={onRemove} className="font-medium text-slate-600 hover:text-red-700">
            Retake
          </button>
        </div>
      </div>
    );
  return (
    <label
      className={clsx(
        'flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-brand-200 bg-brand-50/40 px-4 text-center text-brand-800 transition hover:border-brand-400 hover:bg-brand-50',
        tall ? 'h-40' : 'h-28'
      )}
    >
      <CameraIcon className="h-7 w-7" />
      <span className="text-[13px] font-semibold">{label}</span>
      <span className="text-[12px] text-brand-700/80">Tap to open the camera</span>
      <input
        type="file"
        accept="image/*"
        capture={camera ? 'environment' : undefined}
        className="sr-only"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) onPick(f);
        }}
      />
    </label>
  );
}

/** "Did the invoice come with the parcel?" - Yes / No, and on Yes a photo of it. */
function DocumentQuestion({
  title,
  number,
  value,
  onAnswer,
  photo,
  onPhoto,
  onRemovePhoto,
  photoRequired,
  camera,
}: {
  title: string;
  number?: string;
  value: boolean | null;
  onAnswer: (v: boolean) => void;
  photo: Photo | null;
  onPhoto: (f: File) => void;
  onRemovePhoto: () => void;
  photoRequired: boolean;
  camera: boolean;
}) {
  const lower = title.toLowerCase();
  return (
    <div className={clsx('rounded-xl border p-3.5 transition', value === null ? 'border-slate-200' : value ? 'border-emerald-200 bg-emerald-50/30' : 'border-amber-200 bg-amber-50/40')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[14px] font-semibold text-slate-900">
          {title}
          <span className="ml-0.5 text-red-600">*</span>
        </p>
        {number ? (
          <span className="rounded-md bg-slate-900 px-2 py-0.5 font-mono text-[12px] font-medium tracking-wide text-white">No. {number}</span>
        ) : (
          <span className="text-[12px] text-slate-400">Number not on record</span>
        )}
      </div>
      <p className="mt-1 text-[13px] text-slate-600">Did the {lower} come with the parcel?</p>
      <div className="mt-2.5 grid grid-cols-2 gap-2" role="radiogroup" aria-label={`${title} received?`}>
        {[
          { v: true, label: 'Yes, received' },
          { v: false, label: 'No, not received' },
        ].map((o) => (
          <button
            key={String(o.v)}
            type="button"
            role="radio"
            aria-checked={value === o.v}
            onClick={() => onAnswer(o.v)}
            className={clsx(
              'h-10 rounded-lg border text-[13px] font-semibold transition',
              value === o.v
                ? o.v
                  ? 'border-emerald-600 bg-emerald-600 text-white'
                  : 'border-amber-500 bg-amber-500 text-white'
                : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
      {value === true && (
        <div className="mt-3">
          <p className="mb-1.5 text-[12px] font-medium text-slate-700">
            Photo of the {lower}
            {photoRequired ? <span className="ml-0.5 text-red-600">*</span> : <span className="ml-1 font-normal text-slate-400">(optional)</span>}
          </p>
          <PhotoSlot photo={photo} onPick={onPhoto} onRemove={onRemovePhoto} label={`Take photo of the ${lower}`} camera={camera} />
        </div>
      )}
      {value === false && <p className="mt-2.5 text-[12px] text-amber-800">No problem - we’ll send you a copy of the {lower}.</p>}
    </div>
  );
}

// ─────────────────────────── The form ───────────────────────────

/**
 * Proof of delivery: who received the parcel, whether the invoice and delivery challan
 * came with it (with a photo of each), a photo, a signature and the phone's location.
 *
 * `receiver` is the public receipt link - every field required, camera-first.
 * `staff` records a receipt the client sent some other way: no location (staff aren't
 * at the door), and photos of the papers / mobile / details are optional.
 */
export function ReceiptForm({
  mode,
  documents,
  initial = EMPTY_DRAFT,
  onDraft,
  onSubmit,
  submitLabel,
}: {
  mode: 'receiver' | 'staff';
  documents?: { invoiceNumber?: string; challanNumber?: string };
  initial?: ReceiptDraft;
  onDraft?: (draft: ReceiptDraft) => void;
  onSubmit: (submission: ReceiptSubmission) => Promise<void>;
  submitLabel: string;
}) {
  const strict = mode === 'receiver';
  const [draft, setDraft] = useState<ReceiptDraft>(() => ({ ...EMPTY_DRAFT, ...initial }));
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [invoicePhoto, setInvoicePhoto] = useState<Photo | null>(null);
  const [challanPhoto, setChallanPhoto] = useState<Photo | null>(null);
  const [signed, setSigned] = useState(false);
  // Staff only: a picture of the signature the client sent, instead of drawing it.
  const [signatureFile, setSignatureFile] = useState<Photo | null>(null);
  const [geo, setGeo] = useState<GeoState>({ status: 'idle' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const signature = useRef<SignaturePadHandle>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const set = <K extends keyof ReceiptDraft>(key: K, value: ReceiptDraft[K]) =>
    setDraft((d) => {
      const next = { ...d, [key]: value };
      onDraft?.(next);
      return next;
    });

  // Free every preview picture when the form goes away.
  const urls = useRef<string[]>([]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);
  const toPhoto = (blob: Blob): Photo => {
    const url = URL.createObjectURL(blob);
    urls.current.push(url);
    return { blob, url };
  };

  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [error]);

  async function pick(file: File, apply: (p: Photo) => void, readable = false) {
    setError('');
    try {
      // Papers are read later - keep them sharper than a parcel photo.
      apply(toPhoto(await compressImage(file, readable ? PAPER_PHOTO : PARCEL_PHOTO)));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function addPhotos(files: FileList | null) {
    if (!files?.length) return;
    setError('');
    try {
      const room = MAX_PHOTOS - photos.length;
      const added = await Promise.all([...files].slice(0, room).map((f) => compressImage(f, PARCEL_PHOTO)));
      setPhotos((p) => [...p, ...added.map(toPhoto)]);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function locate() {
    if (!navigator.geolocation) return setGeo({ status: 'unavailable' });
    setGeo({ status: 'locating' });
    navigator.geolocation.getCurrentPosition(
      (p) => setGeo({ status: 'done', value: { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy) } }),
      (err) => setGeo({ status: err.code === err.PERMISSION_DENIED ? 'denied' : 'unavailable' }),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 120_000 }
    );
  }

  // What's complete - drives the step ticks and the progress bar.
  const detailsDone =
    draft.receivedBy.trim().length >= 2 &&
    !!draft.relation &&
    (!strict || draft.relation === 'self' || draft.relationNote.trim().length >= 2) &&
    (!strict || digits(draft.phone).length >= 10);
  const papersDone = draft.parcelReceived && draft.invoiceReceived !== null && draft.challanReceived !== null;
  const photoDone = photos.length > 0;
  const signDone = signed || !!signatureFile;
  const locationDone = !strict || geo.status === 'done';
  // Photos are optional for now, so they don't count towards "done".
  const steps = [detailsDone, papersDone, signDone, ...(strict ? [locationDone] : [])];
  const doneCount = steps.filter(Boolean).length;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (draft.receivedBy.trim().length < 2) return setError('Enter the name of the person receiving the parcel');
    if (!draft.relation) return setError('Choose who is receiving it');
    if (strict && draft.relation !== 'self' && draft.relationNote.trim().length < 2)
      return setError(draft.relation === 'other' ? 'Say who is receiving it (e.g. driver, store keeper)' : 'Add a few words about who is receiving it (e.g. Gate 2, 3rd floor)');
    if (strict && digits(draft.phone).length < 10) return setError('Enter a valid 10-digit mobile number');
    if (!draft.parcelReceived) return setError('Tick “Parcel received” to confirm the delivery');
    if (draft.invoiceReceived === null) return setError('Answer whether the invoice came with the parcel');
    if (draft.challanReceived === null) return setError('Answer whether the delivery challan came with the parcel');
    const sig = signatureFile?.blob || (await signature.current?.toBlob());
    if (!sig) return setError('Please sign in the box');
    if (strict && geo.status !== 'done') return setError('Share your location - it is part of the proof of delivery');
    setBusy(true);
    try {
      await onSubmit({
        ...draft,
        receivedAt: new Date().toISOString(),
        photos: photos.map((p) => p.blob),
        signature: sig,
        invoicePhoto: draft.invoiceReceived ? invoicePhoto?.blob : undefined,
        challanPhoto: draft.challanReceived ? challanPhoto?.blob : undefined,
        location: geo.status === 'done' ? geo.value : undefined,
      });
    } catch (err) {
      setError((err as Error).message || 'Could not submit - please try again');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {/* Progress */}
      <div className="rounded-2xl border border-slate-200 bg-white px-4 py-3">
        <div className="flex items-center justify-between text-[12px] font-medium">
          <span className="text-slate-700">
            {doneCount === steps.length ? 'All done - ready to confirm' : `${doneCount} of ${steps.length} steps done`}
          </span>
          <span className="text-slate-400">Photos are optional</span>
        </div>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100">
          <div
            className={clsx('h-full rounded-full transition-all duration-500', doneCount === steps.length ? 'bg-emerald-500' : 'bg-brand-600')}
            style={{ width: `${(doneCount / steps.length) * 100}%` }}
          />
        </div>
      </div>

      <Step n={1} title="Who is receiving the parcel?" hint="Anyone who takes it in can fill this - the client, security, reception or a colleague." done={detailsDone}>
        <div>
          <FieldLabel htmlFor="rc-name">Full name</FieldLabel>
          <input
            id="rc-name"
            className="input h-11"
            placeholder="e.g. Ramesh Kumar"
            value={draft.receivedBy}
            onChange={(e) => set('receivedBy', e.target.value)}
            maxLength={80}
            autoComplete="name"
          />
        </div>

        <fieldset>
          <legend className="mb-1.5 text-[13px] font-medium text-slate-800">
            Your role<span className="ml-0.5 text-red-600">*</span>
          </legend>
          <div className="grid grid-cols-2 gap-2">
            {RELATIONS.map((r) => {
              const on = draft.relation === r.value;
              return (
                <label
                  key={r.value}
                  className={clsx(
                    'relative flex cursor-pointer flex-col rounded-xl border px-3 py-2.5 transition',
                    on ? 'border-brand-600 bg-brand-50 ring-1 ring-brand-600' : 'border-slate-200 hover:border-slate-300'
                  )}
                >
                  <input type="radio" name="relation" value={r.value} checked={on} onChange={() => set('relation', r.value)} className="sr-only" />
                  <span className="pr-5 text-[13px] font-semibold text-slate-800">{r.label}</span>
                  <span className="text-[12px] text-slate-500">{r.hint}</span>
                  {on && (
                    <span className="absolute right-2 top-2 flex h-4 w-4 items-center justify-center rounded-full bg-brand-700 text-white">
                      <Check className="h-2.5 w-2.5" />
                    </span>
                  )}
                </label>
              );
            })}
          </div>
          {draft.relation && draft.relation !== 'self' && (
            <div className="mt-3">
              <FieldLabel htmlFor="rc-note" optional={!strict}>
                {draft.relation === 'other' ? 'Who are you?' : 'Where / which desk?'}
              </FieldLabel>
              <input
                id="rc-note"
                className="input h-11"
                placeholder={draft.relation === 'other' ? 'e.g. driver, store keeper' : 'e.g. Gate 2, 3rd floor reception'}
                value={draft.relationNote}
                onChange={(e) => set('relationNote', e.target.value)}
                maxLength={80}
              />
            </div>
          )}
        </fieldset>

        <div>
          <FieldLabel htmlFor="rc-phone" optional={!strict}>
            Mobile number
          </FieldLabel>
          <div className="flex">
            <span className="inline-flex items-center rounded-l-lg border border-r-0 border-slate-300 bg-slate-50 px-3 text-[14px] text-slate-500">+91</span>
            <input
              id="rc-phone"
              className="input h-11 rounded-l-none"
              inputMode="tel"
              placeholder="10-digit mobile"
              value={draft.phone}
              onChange={(e) => set('phone', e.target.value.replace(/[^\d+ -]/g, ''))}
              maxLength={15}
              autoComplete="tel-national"
            />
          </div>
        </div>
      </Step>

      <Step n={2} title="What did you receive?" hint="Our main check: did the invoice and the delivery challan reach you with the goods?" done={papersDone}>
        <label
          className={clsx(
            'flex cursor-pointer items-center gap-3 rounded-xl border p-3.5 transition',
            draft.parcelReceived ? 'border-emerald-200 bg-emerald-50/40' : 'border-slate-200 hover:border-slate-300'
          )}
        >
          <input type="checkbox" checked={draft.parcelReceived} onChange={(e) => set('parcelReceived', e.target.checked)} className="h-5 w-5 accent-emerald-600" />
          <span>
            <span className="block text-[14px] font-semibold text-slate-900">
              Parcel received<span className="ml-0.5 text-red-600">*</span>
            </span>
            <span className="block text-[12px] text-slate-500">I have the goods in hand</span>
          </span>
        </label>
        <DocumentQuestion
          title="Invoice"
          number={documents?.invoiceNumber}
          value={draft.invoiceReceived}
          onAnswer={(v) => set('invoiceReceived', v)}
          photo={invoicePhoto}
          onPhoto={(f) => pick(f, setInvoicePhoto, true)}
          onRemovePhoto={() => setInvoicePhoto(null)}
          photoRequired={false}
          camera={strict}
        />
        <DocumentQuestion
          title="Delivery challan"
          number={documents?.challanNumber}
          value={draft.challanReceived}
          onAnswer={(v) => set('challanReceived', v)}
          photo={challanPhoto}
          onPhoto={(f) => pick(f, setChallanPhoto, true)}
          onRemovePhoto={() => setChallanPhoto(null)}
          photoRequired={false}
          camera={strict}
        />
      </Step>

      <Step n={3} title="Photo of the parcel" hint="The parcel, or the person holding it. Up to 3 photos." done={photoDone} optional>
        <div className="grid grid-cols-3 gap-2">
          {photos.map((p, i) => (
            <div key={p.url} className="relative">
              <img src={p.url} alt={`Photo ${i + 1}`} className="aspect-square w-full rounded-xl border border-slate-200 object-cover" />
              <button
                type="button"
                onClick={() => setPhotos((list) => list.filter((x) => x !== p))}
                aria-label={`Remove photo ${i + 1}`}
                className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-slate-900 text-[13px] text-white shadow"
              >
                ×
              </button>
            </div>
          ))}
          {photos.length < MAX_PHOTOS && (
            <label
              className={clsx(
                'flex aspect-square cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-brand-200 bg-brand-50/40 text-center text-[12px] font-semibold text-brand-800 transition hover:border-brand-400 hover:bg-brand-50',
                !photos.length && 'col-span-3 aspect-auto h-36'
              )}
            >
              <CameraIcon className="h-7 w-7" />
              {photos.length ? 'Add another' : 'Take photo of the parcel'}
              <input
                type="file"
                accept="image/*"
                capture={strict ? 'environment' : undefined}
                multiple={!strict}
                className="sr-only"
                onChange={(e) => {
                  addPhotos(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          )}
        </div>
      </Step>

      <Step n={4} title="Signature" hint="The person receiving must sign with a finger - the confirmation can’t be sent without it." done={signDone}>
        {signatureFile ? (
          <div className="flex items-end gap-3">
            <img src={signatureFile.url} alt="Signature picture" className="h-24 rounded-lg border border-slate-200 bg-white object-contain" />
            <button type="button" onClick={() => setSignatureFile(null)} className="text-[12px] font-medium text-brand-700 hover:text-brand-900">
              Draw instead
            </button>
          </div>
        ) : (
          <SignaturePad ref={signature} label="Sign here with your finger" onChange={setSigned} />
        )}
        {!strict && !signatureFile && (
          <label className="inline-block cursor-pointer text-[12px] font-medium text-brand-700 hover:text-brand-900">
            Or upload a picture of the signature the client sent
            <input
              type="file"
              accept="image/*"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) pick(f, setSignatureFile);
              }}
            />
          </label>
        )}
      </Step>

      {strict && (
        <Step n={5} title="Your location" hint="Must be shared - it confirms where the parcel was received." done={locationDone}>
          {geo.status === 'done' ? (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/50 px-3.5 py-3">
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-600 text-white">
                  <Check className="h-4 w-4" />
                </span>
                <div>
                  <p className="text-[13px] font-semibold text-emerald-900">Location added</p>
                  <p className="font-mono text-[12px] text-emerald-800">
                    {geo.value.lat.toFixed(5)}, {geo.value.lng.toFixed(5)} · ±{geo.value.accuracy} m
                  </p>
                </div>
              </div>
              <button type="button" onClick={locate} className="text-[12px] font-medium text-slate-600 hover:text-slate-900">
                Refresh
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={locate}
                disabled={geo.status === 'locating'}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-xl border-2 border-brand-700 bg-white text-[14px] font-semibold text-brand-800 transition hover:bg-brand-50 disabled:opacity-60"
              >
                {geo.status === 'locating' ? (
                  <>
                    <Spinner /> Finding your location…
                  </>
                ) : (
                  <>
                    <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden>
                      <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 1113 0c0 5.4-6.5 11-6.5 11z" strokeLinejoin="round" />
                      <circle cx="12" cy="10" r="2.4" />
                    </svg>
                    Share my location
                  </>
                )}
              </button>
              {geo.status === 'denied' && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] leading-relaxed text-amber-900">
                  Location is blocked for this page. Tap the lock or settings icon next to the web address, allow <strong>Location</strong>, then tap “Share my
                  location” again.
                </p>
              )}
              {geo.status === 'unavailable' && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] leading-relaxed text-amber-900">
                  Couldn’t get a location fix. Turn on Location (GPS) on the phone and try again.
                </p>
              )}
            </>
          )}
        </Step>
      )}

      {strict && (
        <p className="flex items-start gap-2 px-1 text-[12px] leading-relaxed text-slate-500">
          <svg className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
            <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" strokeLinejoin="round" />
          </svg>
          As proof of delivery we record the time, your location, the device used and its IP address along with this confirmation.
        </p>
      )}

      {error && (
        <p ref={errorRef} role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] font-medium text-red-700">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        aria-busy={busy}
        className="btn-primary inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl text-[15px] shadow-lg shadow-brand-900/15"
      >
        {busy && <Spinner />}
        {submitLabel}
      </button>
      {!signed && <span className="sr-only">Signature not drawn yet</span>}
    </form>
  );
}
