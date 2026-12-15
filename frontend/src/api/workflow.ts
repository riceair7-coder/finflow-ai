import { apiClient } from './client'

/** 결재 단계 — 사용자에게 보이는 유일한 상태 */
export type Stage = 'unclaimed' | 'requested' | 'returned' | 'confirmed' | 'paid' | 'prepaid' | 'cancelled'

export const STAGE_LABEL: Record<Stage, string> = {
  unclaimed: '청구 전',
  requested: '관재 확인 대기',
  returned: '반려',
  confirmed: '확인 완료',
  paid: '지급 완료',
  prepaid: '사전입금',
  cancelled: '취소',
}

/** 단계 배지 색 (Tailwind) */
export const STAGE_STYLE: Record<Stage, string> = {
  unclaimed: 'bg-slate-100 text-slate-600',
  requested: 'bg-amber-50 text-amber-700',
  returned: 'bg-rose-50 text-rose-700',
  confirmed: 'bg-emerald-50 text-emerald-700',
  paid: 'bg-blue-50 text-blue-700',
  prepaid: 'bg-violet-50 text-violet-700',
  cancelled: 'bg-gray-100 text-gray-400',
}

export interface TodoCounts {
  claim: number
  claim_tx: number
  returned: number
  in_review: number
  review: number
  intake: number
  total: number
  is_reviewer: boolean
  claim_departments: string[]
}

export interface WfTx {
  id: string
  transaction_date: string
  description?: string | null
  external_id?: string | null
  amount: number
  supply_amount?: number | null
  tax_amount?: number | null
}

export interface ClaimGroup {
  department_id: string | null
  department_name: string | null
  vendor_id: string
  vendor_name: string
  vendor_department_id?: string | null
  count: number
  total_amount: number
  earliest_date: string
  latest_date: string
  first_seen: string | null
  waiting_days: number
  transactions: WfTx[]
}

export interface CheckItem {
  key: 'amount' | 'tax' | 'evidence' | 'po'
  label: string
  state: 'ok' | 'warn' | 'fail' | 'todo'
  detail: string
}

export interface ClaimSummary {
  id: string
  settlement_no: string
  stage: Stage
  stage_label: string
  vendor_id: string
  vendor_name: string
  department_id: string | null
  department_name: string | null
  total_amount: number
  claimed_amount: number | null
  tx_count: number
  period_start: string | null
  period_end: string | null
  requested_at: string | null
  requested_by_name: string | null
  reviewed_at: string | null
  reviewer_name: string | null
  return_reason: string | null
  request_note: string | null
  attachment_count: number
  invoice_id: string | null
  waiting_days: number
  is_stale: boolean
  checklist?: CheckItem[]
  transactions?: WfTx[]
}

export interface ClaimDetail extends ClaimSummary {
  transactions: WfTx[]
  attachments: { id: string; filename: string; kind?: string | null; file_size: number; content_type?: string | null; uploaded_at?: string | null; uploaded_by_name?: string | null }[]
  events: { from_stage: string | null; to_stage: string; to_label: string; actor_name: string | null; memo: string | null; created_at: string | null }[]
}

export interface BoardItem {
  kind: 'group' | 'settlement'
  id?: string
  title: string
  sub: string
  department_id?: string | null
  stage?: Stage
  amount: number
  count: number
  waiting_days: number
  is_stale: boolean
}

export interface BoardColumn {
  key: 'intake' | 'claim' | 'review' | 'finance'
  label: string
  hint: string
  count: number
  amount: number
  stale: number
  items: BoardItem[]
}

type R<T> = { success: boolean; data: T }

export const workflowApi = {
  todoCounts: () => apiClient.get<R<TodoCounts>>('/api/v1/workflow/todo-counts'),

  claims: (department_id?: string) =>
    apiClient.get<R<{ departments: { id: string; name: string }[]; groups: ClaimGroup[]; returned: ClaimSummary[]; sent: ClaimSummary[] }>>(
      '/api/v1/workflow/claims', { params: { department_id } }),

  createClaim: (data: { vendor_id: string; transaction_ids: string[]; claimed_amount?: number | null; note?: string }) =>
    apiClient.post<R<ClaimSummary>>('/api/v1/workflow/claims', data),

  resubmit: (id: string, data: { transaction_ids?: string[]; claimed_amount?: number | null; note?: string }) =>
    apiClient.post<R<ClaimSummary>>(`/api/v1/workflow/claims/${id}/resubmit`, data),

  withdraw: (id: string) => apiClient.post<R<{ id: string }>>(`/api/v1/workflow/claims/${id}/withdraw`),

  detail: (id: string) => apiClient.get<R<ClaimDetail>>(`/api/v1/workflow/settlements/${id}`),

  review: (stage: 'requested' | 'returned' | 'confirmed', department_id?: string) =>
    apiClient.get<R<ClaimSummary[]>>('/api/v1/workflow/review', { params: { stage, department_id } }),

  confirm: (settlement_ids: string[], note?: string) =>
    apiClient.post<R<{ confirmed: number; skipped: number }>>('/api/v1/workflow/review/confirm', { settlement_ids, note }),

  returnClaim: (id: string, reason: string) =>
    apiClient.post<R<ClaimSummary>>(`/api/v1/workflow/review/${id}/return`, { reason }),

  reopen: (id: string) => apiClient.post<R<{ id: string }>>(`/api/v1/workflow/review/${id}/reopen`),

  intake: () => apiClient.get<R<ClaimGroup[]>>('/api/v1/workflow/intake'),

  assign: (data: { transaction_ids: string[]; department_id: string; remember_vendor: boolean }) =>
    apiClient.post<R<{ assigned: number }>>('/api/v1/workflow/intake/assign', data),

  board: (department_id?: string) =>
    apiClient.get<R<{ columns: BoardColumn[]; stale_days: number }>>('/api/v1/workflow/board', { params: { department_id } }),
}

export const won = (n: number | null | undefined) => `₩${Math.round(Number(n ?? 0)).toLocaleString()}`

/** API 에러 메시지 추출 */
export function errMsg(e: any, fallback = '처리 중 오류가 발생했습니다.') {
  const d = e?.response?.data
  if (Array.isArray(d?.detail)) return d.detail.map((x: any) => x?.msg).filter(Boolean).join(', ') || fallback
  if (typeof d?.detail === 'string') return d.detail
  if (typeof d?.error === 'string') return d.error
  return fallback
}
