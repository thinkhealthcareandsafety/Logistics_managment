import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { format, formatDistanceToNow } from 'date-fns';
import { trackingHealthApi, type TrackResult, type TrackingHealth } from '../api/credits';
import { Modal } from './Modal';
import { Spinner } from './ui/Loading';
import { CreditCostNote } from './TrackingCredits';

export function useTrackingHealth() {
  return useQuery({ queryKey: ['tracking-health'], queryFn: trackingHealthApi.get, staleTime: 60_000, refetchInterval: 5 * 60_000 });
}

const ago = (iso: string | null) => (iso ? formatDistanceToNow(new Date(iso), { addSuffix: true }) : 'never');

/** What's wrong with tracking right now, in plain words - or null when it's fine. */
function problemOf(h: TrackingHealth): { tone: 'red' | 'amber'; title: string; detail: string } | null {
  if (!h.keySet) {
    return { tone: 'red', title: 'Courier tracking is off - there is no TrackingMore API key on the server', detail: 'Add TRACKINGMORE_API_KEY in Render → Environment, then save and redeploy.' };
  }
  const failing = h.lastErrorAt && (!h.lastOkAt || new Date(h.lastErrorAt) > new Date(h.lastOkAt));
  if (failing) {
    return {
      tone: 'red',
      title: 'TrackingMore is refusing requests, so shipments are not being updated',
      detail: `TrackingMore said: “${h.lastError}” (${ago(h.lastErrorAt)}). Usually the key in Render is wrong, deleted, or its account's plan has run out. Key in use ends in “${h.keyEnding}”.`,
    };
  }
  if (h.untracked.length > 0) {
    return {
      tone: 'amber',
      title: `${h.untracked.length} active shipment${h.untracked.length === 1 ? ' isn’t' : 's aren’t'} being tracked`,
      detail:
        'TrackingMore doesn’t know these AWBs - they were never registered, or were registered with a different TrackingMore account than the key now in use. Choose which ones to track (1 credit each).',
    };
  }
  return null;
}

/** Banner on the shipments page - only when tracking needs attention. */
export function TrackingAlert() {
  const { data } = useTrackingHealth();
  const [open, setOpen] = useState(false);
  if (!data) return null;
  const problem = problemOf(data);
  // The red "key refused / no key" notice is hidden for now at the user's request (2026-11-28);
  // it still shows inside Tracking status (100/100 button → Tracking status & API key).
  if (!problem || problem.tone === 'red') return null;
  return (
    <>
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-200"
      >
        <div className="min-w-0">
          <p className="text-[14px] font-semibold">{problem.title}</p>
          <p className="mt-0.5 text-[13px] opacity-90">{problem.detail}</p>
        </div>
        <button type="button" className="btn-secondary shrink-0 text-[13px]" onClick={() => setOpen(true)}>
          Choose and track
        </button>
      </div>
      {open && <TrackingStatusDialog onClose={() => setOpen(false)} />}
    </>
  );
}

/** A small "Tracking status" link for places that always show it (the credits window). */
export function TrackingStatusLink() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn-secondary text-[13px]" onClick={() => setOpen(true)}>
        Tracking status &amp; API key
      </button>
      {open && <TrackingStatusDialog onClose={() => setOpen(false)} />}
    </>
  );
}

export function TrackingStatusDialog({ onClose }: { onClose: () => void }) {
  const { data, isLoading } = useTrackingHealth();
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [result, setResult] = useState<TrackResult | null>(null);
  // Everything is ticked to start with; untick what shouldn't use a credit.
  const chosen = useMemo(() => picked ?? new Set((data?.untracked || []).map((s) => s._id)), [picked, data]);

  const track = useMutation({
    mutationFn: () => trackingHealthApi.track([...chosen]),
    onSuccess: (r) => {
      setResult(r);
      setPicked(null);
      for (const key of ['tracking-health', 'tracking-credits', 'shipments', 'analytics']) queryClient.invalidateQueries({ queryKey: [key] });
      if (r.registered || r.alreadyThere) toast.success(`Now tracking ${r.registered + r.alreadyThere} shipment(s)`);
      else toast.error(r.stopped || r.errors[0] || 'Nothing was registered');
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || 'Could not start tracking'),
  });

  function toggle(id: string) {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  }

  const problem = data ? problemOf(data) : null;

  return (
    <Modal title="Tracking status" description="Is TrackingMore answering, which key is in use, and which shipments it doesn't know." onClose={onClose}>
      {isLoading || !data ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : (
        <div className="space-y-5 text-[13px]">
          <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 rounded-lg bg-slate-50 px-4 py-3">
            <dt className="text-slate-500">API key</dt>
            <dd className="font-medium text-slate-900">
              {data.keySet ? (
                <>
                  set · ends in <span className="font-mono">{data.keyEnding}</span>
                </>
              ) : (
                <span className="text-red-700">not set</span>
              )}
            </dd>
            <dt className="text-slate-500">Last good answer</dt>
            <dd className="text-slate-900">{data.lastOkAt ? `${ago(data.lastOkAt)} (${format(new Date(data.lastOkAt), 'd MMM, h:mm a')})` : 'none recorded yet'}</dd>
            <dt className="text-slate-500">Last error</dt>
            <dd className={clsx(data.lastError ? 'text-red-700' : 'text-slate-900')}>{data.lastError ? `${data.lastError} · ${ago(data.lastErrorAt)}` : 'none'}</dd>
            <dt className="text-slate-500">Last courier check</dt>
            <dd className="text-slate-900">
              {data.lastPoll
                ? `${ago(data.lastPoll.at)} · ${data.lastPoll.error ? `failed: ${data.lastPoll.error}` : `${data.lastPoll.answered} of ${data.lastPoll.asked} found, ${data.lastPoll.unknown} unknown to TrackingMore`}`
                : 'not since this update'}
            </dd>
          </dl>
          <p className="text-[12px] leading-relaxed text-slate-500">
            <b>Which TrackingMore account?</b> Sign in to each TrackingMore account → Developer / API key. The account whose key ends in{' '}
            <span className="font-mono">{data.keyEnding || '----'}</span> is the one SureShip uses - its plan and credits are the ones being spent. Each account only knows the
            AWBs registered in it, so after switching keys the shipments below must be registered again.
          </p>

          {problem?.tone === 'red' && <p className="rounded-lg bg-red-50 px-3 py-2 font-medium text-red-800 ring-1 ring-red-200">{problem.detail}</p>}

          <div>
            <h3 className="font-semibold text-slate-900">Not being tracked ({data.untracked.length})</h3>
            {data.untracked.length === 0 ? (
              <p className="mt-1 text-slate-500">Every active courier shipment is known to TrackingMore.</p>
            ) : (
              <>
                <div className="mt-2 flex items-center justify-between text-[12px]">
                  <span className="text-slate-500">{chosen.size} chosen</span>
                  <span className="space-x-3">
                    <button type="button" className="font-medium text-brand-700 hover:underline" onClick={() => setPicked(new Set(data.untracked.map((s) => s._id)))}>
                      All
                    </button>
                    <button type="button" className="font-medium text-brand-700 hover:underline" onClick={() => setPicked(new Set())}>
                      None
                    </button>
                  </span>
                </div>
                <ul className="mt-1 max-h-64 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200">
                  {data.untracked.map((s) => (
                    <li key={s._id}>
                      <label className="flex cursor-pointer items-start gap-3 px-3 py-2 hover:bg-slate-50">
                        <input type="checkbox" className="mt-1" checked={chosen.has(s._id)} onChange={() => toggle(s._id)} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-slate-900">
                            <span className="font-mono">{s.trackingNumber}</span> · {s.carrierName}
                          </span>
                          <span className="block truncate text-[12px] text-slate-500">
                            {s.customer || 'No customer name'} · sent {format(new Date(s.shippedAt), 'd MMM')}
                            {s.fromZoho && ' · from Zoho'}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                <div className="mt-3 space-y-2">
                  <CreditCostNote count={Math.max(1, chosen.size)} />
                  <p className="text-[12px] text-slate-500">An AWB already registered in this account uses no credit.</p>
                  <button
                    type="button"
                    className="btn-primary text-[13px]"
                    disabled={chosen.size === 0 || track.isPending || !data.keySet}
                    aria-busy={track.isPending}
                    onClick={() => track.mutate()}
                  >
                    {track.isPending && <Spinner />}
                    Track {chosen.size} shipment{chosen.size === 1 ? '' : 's'}
                  </button>
                </div>
              </>
            )}
          </div>

          {result && (
            <div className="rounded-lg bg-slate-50 px-4 py-3 text-[13px] text-slate-700">
              <p>
                <b>{result.registered}</b> registered (1 credit each) · <b>{result.alreadyThere}</b> already in this account (free) · <b>{result.refreshed}</b> updated
                {result.failed > 0 && (
                  <>
                    {' '}
                    · <b className="text-red-700">{result.failed} failed</b>
                  </>
                )}
              </p>
              {result.stopped && <p className="mt-1 font-medium text-red-700">Stopped: {result.stopped}</p>}
              {result.lookupError && <p className="mt-1 text-red-700">Fetching scans failed: {result.lookupError}</p>}
              {result.errors.length > 0 && (
                <ul className="mt-1 list-disc pl-5 text-[12px] text-red-700">
                  {result.errors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
