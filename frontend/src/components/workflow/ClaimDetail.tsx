import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { errMsg, won, workflowApi, type ClaimDetail } from '../../api/workflow'
import { isReviewerRole } from '../../api/auth'
import { useAuthStore } from '../../store/authStore'
import { invalidateWorkflow } from './ClaimDrawer'
import { Btn, Checklist, Drawer, StagePill, Waiting, fmtSize, openAttachment, useToast } from './shared'

const dt = (s?: string | null) => (s ? s.replace('T', ' ').slice(0, 16) : '-')

/** 청구 건 본문: 체크리스트 → 금액 → 세금계산서 → 증빙 → 메모 → 이력 */
export function ClaimDetailBody({ d }: { d: ClaimDetail }) {
  const [showTx, setShowTx] = useState(d.transactions.length <= 6)
  return (
    <div className="space-y-6">
      {d.stage === 'returned' && d.return_reason && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3">
          <p className="text-xs font-semibold text-rose-700">반려 사유 · {d.reviewer_name ?? '관재팀'} · {dt(d.reviewed_at)}</p>
          <p className="mt-1 whitespace-pre-wrap text-sm text-rose-900">{d.return_reason}</p>
        </div>
      )}

      {d.checklist && (
        <section>
          <h3 className="mb-1 text-sm font-semibold text-gray-800">확인 항목</h3>
          <Checklist items={d.checklist} />
        </section>
      )}

      <section className="grid grid-cols-2 gap-3">
        <div className="rounded-xl bg-gray-50 px-4 py-3">
          <p className="text-xs text-gray-500">세금계산서 합계</p>
          <p className="text-lg font-bold tabular-nums text-gray-900">{won(d.total_amount)}</p>
        </div>
        <div className="rounded-xl bg-gray-50 px-4 py-3">
          <p className="text-xs text-gray-500">부서 청구금액 (거래명세서)</p>
          <p className={`text-lg font-bold tabular-nums ${d.claimed_amount == null ? 'text-gray-300'
            : Math.abs(d.claimed_amount - d.total_amount) >= 1 ? 'text-rose-600' : 'text-gray-900'}`}>
            {d.claimed_amount == null ? '미입력' : won(d.claimed_amount)}
          </p>
        </div>
      </section>

      <section>
        <button className="mb-2 flex w-full items-center justify-between text-sm font-semibold text-gray-800"
          onClick={() => setShowTx(v => !v)} aria-expanded={showTx}>
          세금계산서 {d.transactions.length}건 <span className="text-xs font-normal text-blue-600">{showTx ? '접기' : '펼치기'}</span>
        </button>
        {showTx && (
          <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100">
            {d.transactions.map(t => (
              <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="w-20 shrink-0 text-xs text-gray-500">{t.transaction_date}</span>
                <span className="min-w-0 flex-1 truncate text-gray-700" title={`${t.description ?? ''}\n승인번호 ${t.external_id ?? '-'}`}>{t.description || '-'}</span>
                <span className="shrink-0 font-semibold tabular-nums">{won(t.amount)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h3 className="mb-2 text-sm font-semibold text-gray-800">증빙 {d.attachments.length}개</h3>
        {d.attachments.length === 0 ? <p className="text-sm text-gray-400">첨부 없음</p> : (
          <ul className="space-y-1.5">
            {d.attachments.map(a => (
              <li key={a.id} className="flex items-center gap-2 rounded-lg bg-gray-50 px-3 py-2 text-sm">
                {a.kind && <span className="rounded bg-white px-1.5 py-0.5 text-xs text-gray-600">{a.kind}</span>}
                <button className="min-w-0 flex-1 truncate text-left text-blue-700 hover:underline"
                  onClick={() => openAttachment(d.id, a)}>{a.filename}</button>
                <span className="text-xs text-gray-400">{fmtSize(a.file_size)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {d.request_note && (
        <section>
          <h3 className="mb-1 text-sm font-semibold text-gray-800">부서 메모</h3>
          <p className="whitespace-pre-wrap rounded-xl bg-blue-50/60 px-4 py-3 text-sm text-gray-700">{d.request_note}</p>
        </section>
      )}

      {d.events.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold text-gray-800">이력</h3>
          <ol className="space-y-2 border-l-2 border-gray-100 pl-4">
            {d.events.map((e, i) => (
              <li key={i} className="text-sm">
                <span className="font-medium text-gray-800">{e.to_label}</span>
                <span className="text-gray-500"> · {e.actor_name ?? '-'} · {dt(e.created_at)}</span>
                {e.memo && <p className="mt-0.5 whitespace-pre-wrap text-xs text-gray-500">{e.memo}</p>}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  )
}

/** 관재팀 확인/반려 버튼 묶음 (반려는 사유 입력 후) */
export function ReviewActions({ d, onDone }: { d: ClaimDetail; onDone?: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const [returning, setReturning] = useState(false)
  const [reason, setReason] = useState('')
  const confirm = useMutation({
    mutationFn: () => workflowApi.confirm([d.id]),
    onSuccess: () => { invalidateWorkflow(qc); toast.ok('확인 완료', `${d.vendor_name} · ${won(d.total_amount)}`); onDone?.() },
    onError: e => toast.err('확인 실패', errMsg(e)),
  })
  const ret = useMutation({
    mutationFn: () => workflowApi.returnClaim(d.id, reason.trim()),
    onSuccess: () => { invalidateWorkflow(qc); toast.ok('반려했습니다', `${d.department_name ?? '부서'} 담당자의 할 일로 돌아갔습니다`); setReturning(false); setReason(''); onDone?.() },
    onError: e => toast.err('반려 실패', errMsg(e)),
  })
  const reopen = useMutation({
    mutationFn: () => workflowApi.reopen(d.id),
    onSuccess: () => { invalidateWorkflow(qc); toast.ok('확인을 취소했습니다', '다시 확인 대기로 돌아갔습니다'); onDone?.() },
    onError: e => toast.err('확인 취소 실패', errMsg(e)),
  })

  if (d.stage === 'confirmed') {
    return d.invoice_id ? <span className="text-xs text-gray-400">청구서 발행됨</span>
      : <Btn tone="ghost" onClick={() => reopen.mutate()} disabled={reopen.isPending}>확인 취소</Btn>
  }
  if (d.stage !== 'requested') return null
  if (returning) {
    return (
      <div className="flex w-full flex-col gap-2">
        <textarea autoFocus rows={3} value={reason} onChange={e => setReason(e.target.value)}
          placeholder="부서 담당자에게 보일 반려 사유 (예: 거래명세서 금액이 12,000원 다릅니다)"
          className="w-full rounded-xl border border-rose-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-rose-100" />
        <div className="flex justify-end gap-2">
          <Btn tone="ghost" onClick={() => setReturning(false)}>취소</Btn>
          <Btn tone="danger" onClick={() => ret.mutate()} disabled={!reason.trim() || ret.isPending}>반려 보내기</Btn>
        </div>
      </div>
    )
  }
  return (
    <>
      <Btn tone="danger" onClick={() => setReturning(true)}>반려</Btn>
      <Btn onClick={() => confirm.mutate()} disabled={confirm.isPending}>확인 완료 →</Btn>
    </>
  )
}

/** 어느 화면에서든 청구 건 하나를 여는 서랍 */
export function ClaimDetailDrawer({ id, onClose, onResubmit }: { id: string; onClose: () => void; onResubmit?: (d: ClaimDetail) => void }) {
  const role = useAuthStore(s => s.user?.role)
  const qc = useQueryClient()
  const toast = useToast()
  const q = useQuery({ queryKey: ['wf-detail', id], queryFn: () => workflowApi.detail(id).then(r => r.data.data) })
  const withdraw = useMutation({
    mutationFn: () => workflowApi.withdraw(id),
    onSuccess: () => { invalidateWorkflow(qc); toast.ok('청구를 철회했습니다', '거래가 청구할 건으로 돌아갔습니다'); onClose() },
    onError: e => toast.err('철회 실패', errMsg(e)),
  })
  const d = q.data
  const canWithdraw = d && (d.stage === 'requested' || d.stage === 'returned')
  return (
    <Drawer onClose={onClose} wide
      title={d ? d.vendor_name : '불러오는 중…'}
      sub={d && <span className="flex flex-wrap items-center gap-2">
        <StagePill stage={d.stage} /> {d.department_name} · {d.requested_by_name ?? '-'} 청구 · <Waiting days={d.waiting_days} stale={d.is_stale} />
      </span>}
      footer={d && <>
        {canWithdraw && <Btn tone="ghost" className="mr-auto" disabled={withdraw.isPending}
          onClick={() => { if (window.confirm('이 청구를 철회할까요? 거래는 청구할 건으로 돌아갑니다.')) withdraw.mutate() }}>청구 철회</Btn>}
        {d.stage === 'returned' && onResubmit && <Btn onClick={() => onResubmit(d)}>고쳐서 다시 청구 →</Btn>}
        {isReviewerRole(role) && <ReviewActions d={d} onDone={onClose} />}
      </>}
    >
      {q.isLoading && <p className="text-sm text-gray-400">불러오는 중…</p>}
      {q.isError && <p className="text-sm text-rose-600">{errMsg(q.error)}</p>}
      {d && <ClaimDetailBody d={d} />}
    </Drawer>
  )
}
