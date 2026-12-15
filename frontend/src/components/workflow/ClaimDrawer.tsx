import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { settlementsApi } from '../../api/settlements'
import { errMsg, won, workflowApi, type ClaimGroup, type ClaimSummary, type WfTx } from '../../api/workflow'
import { Btn, Drawer, FilePicker, fmtSize, openAttachment, useToast } from './shared'

type Props =
  | { mode: 'create'; group: ClaimGroup; initial: string[]; onClose: () => void }
  | { mode: 'resubmit'; claim: ClaimSummary; extra: WfTx[]; onClose: () => void }

export function invalidateWorkflow(qc: ReturnType<typeof useQueryClient>) {
  for (const k of ['wf-claims', 'wf-todo-counts', 'wf-board', 'wf-review', 'wf-intake', 'wf-detail', 'transactions', 'settlements'])
    qc.invalidateQueries({ queryKey: [k] })
}

export function ClaimDrawer(props: Props) {
  const qc = useQueryClient()
  const toast = useToast()
  const isCreate = props.mode === 'create'
  const vendorName = isCreate ? props.group.vendor_name : props.claim.vendor_name
  const deptName = isCreate ? props.group.department_name : props.claim.department_name

  const txs: WfTx[] = useMemo(() => {
    if (props.mode === 'create') return props.group.transactions
    const cur = props.claim.transactions ?? []
    return [...cur, ...props.extra.filter(t => !cur.some(c => c.id === t.id))]
  }, [props])

  const [sel, setSel] = useState<Set<string>>(() => new Set(
    props.mode === 'create' ? props.initial : (props.claim.transactions ?? []).map(t => t.id)))
  const selTotal = txs.filter(t => sel.has(t.id)).reduce((a, t) => a + t.amount, 0)
  const [amountTouched, setAmountTouched] = useState(props.mode === 'resubmit' && props.claim.claimed_amount != null)
  const [amount, setAmount] = useState<string>(
    props.mode === 'resubmit' && props.claim.claimed_amount != null ? String(Math.round(props.claim.claimed_amount)) : '')
  const shownAmount = amountTouched ? amount : String(Math.round(selTotal))
  const [note, setNote] = useState(props.mode === 'resubmit' ? (props.claim.request_note ?? '') : '')
  const [files, setFiles] = useState<{ file: File; kind: string }[]>([])

  const detail = useQuery({
    queryKey: ['wf-detail', props.mode === 'resubmit' ? props.claim.id : ''],
    queryFn: () => workflowApi.detail((props as any).claim.id).then(r => r.data.data),
    enabled: props.mode === 'resubmit',
  })
  const delAtt = useMutation({
    mutationFn: (attId: string) => settlementsApi.deleteAttachment((props as any).claim.id, attId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['wf-detail'] }),
    onError: (e) => toast.err('첨부 삭제 실패', errMsg(e)),
  })

  const submit = useMutation({
    mutationFn: async () => {
      const ids = txs.filter(t => sel.has(t.id)).map(t => t.id)
      const claimed = shownAmount.trim() === '' ? null : Number(shownAmount.replace(/[^\d.-]/g, ''))
      const res = props.mode === 'create'
        ? await workflowApi.createClaim({ vendor_id: props.group.vendor_id, transaction_ids: ids, claimed_amount: claimed, note: note.trim() || undefined })
        : await workflowApi.resubmit(props.claim.id, { transaction_ids: ids, claimed_amount: claimed, note: note.trim() })
      const sid = res.data.data.id
      const failed: string[] = []
      for (const f of files) {
        try { await settlementsApi.uploadAttachment(sid, f.file, f.kind) } catch (e) { failed.push(`${f.file.name} (${errMsg(e)})`) }
      }
      return { failed }
    },
    onSuccess: ({ failed }) => {
      invalidateWorkflow(qc)
      toast.ok(isCreate ? '청구했습니다' : '다시 청구했습니다', `${vendorName} · 관재팀 확인 대기로 넘어갔습니다`)
      if (failed.length) toast.err('일부 첨부 업로드 실패', failed.join(', '))
      props.onClose()
    },
    onError: (e) => toast.err('청구 실패', errMsg(e)),
  })

  const allOn = txs.length > 0 && txs.every(t => sel.has(t.id))
  const existingAtt = detail.data?.attachments ?? []
  const hasEvidence = files.length + existingAtt.length > 0

  return (
    <Drawer
      onClose={props.onClose}
      title={isCreate ? `${vendorName} 청구` : `${vendorName} 다시 청구`}
      sub={<>{deptName} · 세금계산서 {sel.size}건 선택</>}
      footer={<>
        {!hasEvidence && <span className="mr-auto text-xs text-amber-600">증빙 없이 청구하면 관재팀 체크리스트에 ‘증빙 없음’으로 표시됩니다</span>}
        <Btn tone="ghost" onClick={props.onClose}>취소</Btn>
        <Btn onClick={() => submit.mutate()} disabled={sel.size === 0 || submit.isPending}>
          {submit.isPending ? '보내는 중…' : `관재팀에 ${isCreate ? '청구' : '다시 청구'} →`}
        </Btn>
      </>}
    >
      {props.mode === 'resubmit' && props.claim.return_reason && (
        <div className="mb-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3">
          <p className="text-xs font-semibold text-rose-700">반려 사유 · {props.claim.reviewer_name ?? '관재팀'}</p>
          <p className="mt-1 whitespace-pre-wrap text-sm text-rose-900">{props.claim.return_reason}</p>
        </div>
      )}

      <section>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-800">세금계산서</h3>
          <button className="text-xs text-blue-600 hover:underline"
            onClick={() => setSel(allOn ? new Set() : new Set(txs.map(t => t.id)))}>
            {allOn ? '모두 해제' : '모두 선택'}
          </button>
        </div>
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100">
          {txs.map(t => (
            <li key={t.id}>
              <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-gray-50">
                <input type="checkbox" checked={sel.has(t.id)} className="h-4 w-4 accent-blue-600"
                  onChange={() => setSel(s => { const n = new Set(s); n.has(t.id) ? n.delete(t.id) : n.add(t.id); return n })} />
                <span className="w-20 shrink-0 text-xs text-gray-500">{t.transaction_date.slice(5).replace('-', '/')}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-gray-700" title={t.description ?? ''}>{t.description || '-'}</span>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-gray-900">{won(t.amount)}</span>
              </label>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-right text-sm text-gray-500">세금계산서 합계 <b className="text-gray-900">{won(selTotal)}</b></p>
      </section>

      <section className="mt-6">
        <label className="text-sm font-semibold text-gray-800" htmlFor="claimed">거래명세서 금액</label>
        <p className="text-xs text-gray-500">받은 거래명세서의 합계를 적어 주세요. 세금계산서 합계와 다르면 관재팀 화면에 표시됩니다.</p>
        <div className="mt-2 flex items-center gap-2">
          <span className="text-gray-400">₩</span>
          <input id="claimed" inputMode="numeric" value={shownAmount ? Number(shownAmount).toLocaleString() : ''}
            onChange={e => { setAmountTouched(true); setAmount(e.target.value.replace(/[^\d]/g, '')) }}
            className="w-48 rounded-xl border border-gray-200 px-3 py-2 text-right text-base tabular-nums focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100" />
          {amountTouched && Math.round(Number(amount || 0)) !== Math.round(selTotal) && (
            <span className="text-xs font-semibold text-amber-600">차이 {won(Number(amount || 0) - selTotal)}</span>
          )}
        </div>
      </section>

      <section className="mt-6">
        <h3 className="mb-2 text-sm font-semibold text-gray-800">증빙</h3>
        {existingAtt.length > 0 && (
          <ul className="mb-2 space-y-1.5">
            {existingAtt.map(a => (
              <li key={a.id} className="flex items-center gap-2 rounded-lg bg-gray-50 px-3 py-2 text-sm">
                {a.kind && <span className="rounded bg-white px-1.5 py-0.5 text-xs text-gray-600">{a.kind}</span>}
                <button className="min-w-0 flex-1 truncate text-left text-blue-700 hover:underline"
                  onClick={() => openAttachment((props as any).claim.id, a)}>{a.filename}</button>
                <span className="text-xs text-gray-400">{fmtSize(a.file_size)}</span>
                <button onClick={() => delAtt.mutate(a.id)} className="px-1 text-gray-400 hover:text-rose-600" aria-label="삭제">✕</button>
              </li>
            ))}
          </ul>
        )}
        <FilePicker files={files} onChange={setFiles} />
      </section>

      <section className="mt-6">
        <label htmlFor="note" className="text-sm font-semibold text-gray-800">관재팀에 남길 말 <span className="font-normal text-gray-400">(선택)</span></label>
        <textarea id="note" rows={3} value={note} onChange={e => setNote(e.target.value)}
          placeholder={isCreate ? '예: 11월분 포장재, 단가 인상 반영' : '무엇을 고쳤는지 적어 주세요'}
          className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2 text-sm focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100" />
      </section>
    </Drawer>
  )
}
