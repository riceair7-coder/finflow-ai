import { apiClient } from './client'

type R<T> = { success: boolean; data: T; error?: string }

export type PrepayKind = 'online' | 'vendor' | 'person'
export type PrepayStage = 'requested' | 'ceo_pending' | 'approved' | 'paid' | 'closed' | 'returned' | 'cancelled'

export const PREPAY_STAGE_STYLE: Record<PrepayStage, string> = {
  requested: 'bg-amber-50 text-amber-700',
  ceo_pending: 'bg-violet-50 text-violet-700',
  approved: 'bg-sky-50 text-sky-700',
  paid: 'bg-blue-50 text-blue-700',
  closed: 'bg-emerald-50 text-emerald-700',
  returned: 'bg-rose-50 text-rose-700',
  cancelled: 'bg-gray-100 text-gray-400',
}

export interface PrepayInboxItem {
  event_id: string
  request_id: string
  request_no: string
  stage: PrepayStage
  text: string
  title: string
  amount: number
  urgent: boolean
  resubmitted: boolean
  at: string | null
}

export const MARKETS = ['쿠팡', '네이버 스마트스토어', '11번가', 'G마켓·옥션', 'SSG', '자사몰', '기타'] as const

export interface PrepayMeta {
  evidence_types: Record<string, string>
  kind_labels: Record<PrepayKind, string>
  default_evidence: Record<PrepayKind, string>
  qualified_evidence_min: number
  can_see_rrn: boolean
  stage_labels: Record<PrepayStage, string>
  next_pay_day: string
  ceo_threshold: number
  online_monthly_limit: number
  online_month_used: number
  departments: { id: string; name: string }[]
  default_department_id: string | null
}

export interface PrepayCheck { key: string; label: string; state: 'ok' | 'warn' | 'fail'; detail: string }

export interface PrepayPayee { holder: string; bank: string; account: string; amount: number; has_rrn?: boolean; rrn?: string | null }

export interface PrepayItem {
  id: string
  request_no: string
  kind: PrepayKind
  kind_label: string
  stage: PrepayStage
  stage_label: string
  department_id: string | null
  department_name: string | null
  requested_by: string | null
  requested_by_name: string | null
  requested_at: string | null
  amount: number
  title: string | null
  item_desc: string | null
  reason: string | null
  work_date: string | null
  payees: PrepayPayee[]
  payee_summary: string | null
  desired_date: string | null
  urgent: boolean
  urgent_reason: string | null
  evidence_type: string
  evidence_label: string
  market: string | null
  seller_name: string | null
  order_no: string | null
  product_url: string | null
  va_due: string | null
  cash_receipt_requested: boolean
  vendor_id: string | null
  vendor_name: string | null
  ceo_required: boolean
  ceo_reason: string | null
  reviewed_by_name: string | null
  reviewed_at: string | null
  approved_by_name: string | null
  approved_at: string | null
  paid_by_name: string | null
  paid_date: string | null
  evidence_due: string | null
  evidence_overdue_days: number
  received_at: string | null
  closed_by_name: string | null
  closed_at: string | null
  evidence_note: string | null
  return_reason: string | null
  no_evidence_reason: string | null
}

export interface PrepayDetail extends PrepayItem {
  checks: PrepayCheck[]
  attachments: { id: string; filename: string; content_type: string | null; file_size: number; kind: string | null; uploaded_at: string | null }[]
  events: { from: string | null; to: string; to_label: string; actor: string | null; memo: string | null; at: string | null }[]
  can: { review: boolean; approve: boolean; pay: boolean; close: boolean; receive: boolean; resubmit: boolean; cancel: boolean }
}

export interface PayeeInput { holder: string; bank: string; account: string; amount: number; rrn?: string }

export interface PrepayInput {
  kind: PrepayKind
  department_id?: string | null
  title: string
  item_desc?: string
  reason?: string
  work_date?: string | null
  payees: PayeeInput[]
  desired_date?: string
  urgent: boolean
  urgent_reason?: string
  evidence_type: string
  no_evidence_reason?: string
  market?: string
  seller_name?: string
  order_no?: string
  product_url?: string
  va_due?: string
  cash_receipt_requested: boolean
  vendor_id?: string | null
}

const form = (data: PrepayInput, files: { file: File; kind: string }[]) => {
  const fd = new FormData()
  fd.append('data', JSON.stringify(data))
  files.forEach(f => { fd.append('files', f.file); fd.append('kinds', f.kind) })
  return fd
}
const multipart = { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 120_000 }

export const prepayApi = {
  meta: () => apiClient.get<R<PrepayMeta>>('/api/v1/prepay/meta'),
  inbox: (since?: string) => apiClient.get<R<{ cursor: string; items: PrepayInboxItem[] }>>('/api/v1/prepay/inbox', { params: since ? { since } : {} }),
  counts: () => apiClient.get<R<{ todo: number; returned: number; to_receive: number; total: number }>>('/api/v1/prepay/counts'),
  list: (params: { box: 'mine' | 'todo' | 'all'; stage?: string; kind?: string; q?: string }) =>
    apiClient.get<R<PrepayItem[]>>('/api/v1/prepay', { params }),
  get: (id: string) => apiClient.get<R<PrepayDetail>>(`/api/v1/prepay/${id}`),
  create: (data: PrepayInput, files: { file: File; kind: string }[]) =>
    apiClient.post<R<{ id: string; request_no: string }>>('/api/v1/prepay', form(data, files), multipart),
  resubmit: (id: string, data: PrepayInput, files: { file: File; kind: string }[]) =>
    apiClient.post<R<{ id: string }>>(`/api/v1/prepay/${id}/resubmit`, form(data, files), multipart),
  cancel: (id: string, reason: string) => apiClient.post(`/api/v1/prepay/${id}/cancel`, { reason }),
  received: (id: string) => apiClient.post(`/api/v1/prepay/${id}/received`),
  review: (ids: string[], memo?: string) =>
    apiClient.post<R<{ ceo_pending: number; approved: number }>>('/api/v1/prepay/review', { ids, memo }),
  returnTo: (id: string, reason: string) => apiClient.post(`/api/v1/prepay/${id}/return`, { reason }),
  approve: (ids: string[], memo?: string) => apiClient.post<R<{ approved: number }>>('/api/v1/prepay/approve', { ids, memo }),
  paid: (ids: string[], paid_date?: string) => apiClient.post<R<{ paid: number }>>('/api/v1/prepay/paid', { ids, paid_date }),
  close: (id: string, evidence_note: string) => apiClient.post(`/api/v1/prepay/${id}/close`, { evidence_note }),
  transferFile: (ids: string[]) =>
    apiClient.get('/api/v1/prepay/transfer-file', { params: { ids: ids.join(',') }, responseType: 'blob' }),
  attachment: (id: string, aid: string) =>
    apiClient.get(`/api/v1/prepay/${id}/attachments/${aid}`, { responseType: 'blob' }),
}
