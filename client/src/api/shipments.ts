import { apiClient } from './client';
import type { BulkImportResult, CreateShipmentInput, LabelDraft, Shipment, ShipmentUpdate } from '../types/shipment';

export interface ShipmentFilters {
  status?: string;
  search?: string;
  archived?: boolean;
}

export interface ExistingAwb {
  id: string;
  trackingNumber: string;
  carrierName: string;
  customer: string;
  status: string;
  isArchived: boolean;
}

export const shipmentsApi = {
  /** The shipment already holding this AWB, or null. */
  checkAwb: (awb: string) => apiClient.get<{ existing: ExistingAwb | null }>('/shipments/check-awb', { params: { awb } }).then((r) => r.data.existing),

  list: (filters: ShipmentFilters = {}) =>
    apiClient
      .get<{ shipments: Shipment[] }>('/shipments', {
        params: { ...filters, archived: String(!!filters.archived) },
      })
      .then((r) => r.data.shipments),

  get: (id: string) => apiClient.get<{ shipment: Shipment }>(`/shipments/${id}`).then((r) => r.data.shipment),

  /** `warning` is set when it was saved but not tracked (no TrackingMore credits left). */
  create: (data: CreateShipmentInput) =>
    apiClient.post<{ shipment: Shipment; warning?: string }>('/shipments', data).then((r) => r.data),

  update: (id: string, data: ShipmentUpdate) =>
    apiClient.patch<{ shipment: Shipment }>(`/shipments/${id}`, data).then((r) => r.data.shipment),

  remove: (id: string) => apiClient.delete(`/shipments/${id}`),

  /** Wrong courier or AWB picked when adding - re-tracks it (1 TrackingMore credit). */
  changeCourier: (id: string, data: { carrierCode: string; trackingNumber: string }) =>
    apiClient.post<{ shipment: Shipment; warning?: string }>(`/shipments/${id}/courier`, data).then((r) => r.data),

  refresh: (id: string) =>
    apiClient.post<{ shipment: Shipment }>(`/shipments/${id}/refresh`).then((r) => r.data.shipment),

  /** Status set by hand (courier's site ahead of the tracking feed). */
  setStatus: (id: string, body: { status: string; location?: string; note?: string; at?: string }) =>
    apiClient.post<{ shipment: Shipment }>(`/shipments/${id}/status`, body).then((r) => r.data.shipment),

  addNote: (id: string, text: string) =>
    apiClient.post<{ shipment: Shipment }>(`/shipments/${id}/notes`, { text }).then((r) => r.data.shipment),

  refreshAll: () =>
    apiClient
      .post<{ refreshed: number; failed: number; unknown?: number; total: number }>('/shipments/refresh-all')
      .then((r) => r.data),

  bulkArchive: (ids: string[], isArchived: boolean) =>
    apiClient
      .patch<{ matched: number; modified: number }>('/shipments/bulk', { ids, isArchived })
      .then((r) => r.data),

  /** Reads a label photo into a draft - saves nothing. */
  extractFromLabel: (file: Blob, filename: string) => {
    const formData = new FormData();
    formData.append('file', file, filename);
    return apiClient
      .post<{ draft: LabelDraft }>('/shipments/extract', formData, { timeout: 120_000 })
      .then((r) => r.data.draft);
  },

  bulkImport: (file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return apiClient.post<BulkImportResult>('/shipments/bulk-import', formData).then((r) => r.data);
  },
};
