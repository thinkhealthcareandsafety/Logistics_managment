import { apiClient } from './client';

export interface CreditUse {
  _id: string;
  at: string;
  trackingNumber: string;
  carrierCode: string;
  /** new-shipment | refresh | background | delivery-dates */
  source: string;
  byName: string;
}

export interface TrackingCredits {
  allowance: number;
  used: number;
  left: number;
  periodStart: string;
  /** Next refill - null on a plan that doesn't refill (the free one). */
  renewsAt: string | null;
  resetsMonthly: boolean;
  autoRegister: boolean;
  updatedByName: string;
  recent?: CreditUse[];
}

export interface CreditSettingsPatch {
  allowance?: number;
  periodStart?: string;
  resetsMonthly?: boolean;
  /** What TrackingMore's own dashboard says is used - corrects the app's count. */
  usedSoFar?: number;
  autoRegister?: boolean;
}

export interface TrackingHealth {
  keySet: boolean;
  /** Last 4 characters of the key on the server - compare with each TrackingMore account's API key page. */
  keyEnding: string;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string;
  lastErrorStatus: number | null;
  lastPoll: { at: string; asked: number; answered: number; unknown: number; error: string } | null;
  untracked: { _id: string; trackingNumber: string; carrierName: string; customer: string; shippedAt: string; status: string; fromZoho: boolean }[];
}

export interface TrackResult {
  registered: number;
  alreadyThere: number;
  failed: number;
  stopped: string;
  errors: string[];
  refreshed: number;
  lookupError: string;
}

export const trackingHealthApi = {
  get: () => apiClient.get<TrackingHealth>('/system/tracking-health').then((r) => r.data),
  track: (ids: string[]) => apiClient.post<TrackResult>('/system/tracking-health/track', { ids }).then((r) => r.data),
};

export const creditsApi = {
  get: () => apiClient.get<TrackingCredits>('/system/tracking-credits').then((r) => r.data),
  update: (patch: CreditSettingsPatch) => apiClient.patch<TrackingCredits>('/system/tracking-credits', patch).then((r) => r.data),
};
