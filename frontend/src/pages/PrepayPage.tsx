import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { seesAll } from '../api/auth'
import { errMsg, won } from '../api/workflow'
import { vendorsApi, type Vendor } from '../api/vendors'
import {
  MARKETS, PREPAY_STAGE_STYLE, prepayApi,
  type PayeeInput, type PrepayDetail, type PrepayInput, type PrepayItem, type PrepayKind, type PrepayStage,
} from '../api/prepay'
import { parseMemo } from '../utils/parseMemo'
import { NotifyToggle } from '../components/prepay/PrepayNotifier'
import { useAuthStore } from '../store/authStore'
import { Badge, Btn, Drawer, Empty, fmtSize, useToast } from '../components/workflow/shared'

type Box = 'new' | 'mine' | 'todo' | 'all'
const fmtDT = (s?: string | null) => (s ? s.slice(0, 16).replace('T', ' ') : '-')
const fmtD = (s?: string | null) => (s ? s.slice(0, 10) : '-')

export function usePrepayCounts() {
  const user = useAuthStore(s => s.user)
  return useQuery({
    queryKey: ['prepay-counts'],
    queryFn: () => prepayApi.counts().then(r => r.data.data),
    enabled: !!user,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  })
}

const invalidate = (qc: ReturnType<typeof useQueryClient>) => {
  qc.invalidateQueries({ queryKey: ['prepay-list'] })
  qc.invalidateQueries({ queryKey: ['prepay-detail'] })
  qc.invalidateQueries({ queryKey: ['prepay-counts'] })
  qc.invalidateQueries({ queryKey: ['prepay-meta'] })
}

function StagePill({ stage, label }: { stage: PrepayStage; label: string }) {
  return <span className={`inline-flex shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${PREPAY_STAGE_STYLE[stage]}`}>{label}</span>
}

export function PrepayPage() {
  const user = useAuthStore(s => s.user)
  const role = user?.role
  const hasTodo = role === 'admin' || role === 'reviewer' || role === 'finance' || role === 'ceo'
  const { data: c } = usePrepayCounts()
  const [params, setParams] = useSearchParams()
  const tabs = useMemo(() => {
    const t: { key: Box; label: string; n?: number }[] = [{ key: 'new', label: '+ 새 요청' }]
    t.push({ key: 'mine', label: '내 요청', n: (c?.returned ?? 0) + (c?.to_receive ?? 0) })
    if (hasTodo) t.push({ key: 'todo', label: '처리할 요청', n: c?.todo })
    if (seesAll(role)) t.push({ key: 'all', label: '전체' })
    return t
  }, [c, hasTodo, role])
  const fromUrl = params.get('tab') as Box | null
  const box: Box = fromUrl && tabs.some(t => t.key === fromUrl) ? fromUrl : (hasTodo && (c?.todo ?? 0) > 0 ? 'todo' : 'mine')
  const go = (k: Box) => setParams({ tab: k }, { replace: true })
  const [openId, setOpenId] = useState<string | null>(params.get('id'))
  // 알림을 눌러 들어오면 주소의 id로 바로 연다
  const idInUrl = params.get('id')
  useEffect(() => { if (idInUrl) setOpenId(idInUrl) }, [idInUrl])

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-2xl font-bold text-gray-900">선지급 요청</h1>
          <NotifyToggle />
        </div>
        <p className="mt-1 text-sm text-gray-500">
          쿨메신저 쪽지 대신 여기서 입금을 요청하세요. 쪽지 내용을 붙여 넣으면 칸이 채워지고, 누가 언제 확인했는지와 지금 단계가 바로 보입니다.
        </p>
      </div>
      <nav className="flex flex-wrap gap-1.5">
        {tabs.map(t => (
          <button key={t.key} onClick={() => go(t.key)} aria-current={box === t.key ? 'page' : undefined}
            className={`flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition ${box === t.key
              ? 'bg-blue-600 text-white shadow-sm' : 'bg-white text-gray-600 ring-1 ring-gray-200 hover:bg-gray-50'}`}>
            {t.label}
            <Badge n={t.n} tone={box === t.key ? 'white' : 'rose'} />
          </button>
        ))}
      </nav>
      {box === 'new'
        ? <RequestForm onDone={id => { go('mine'); setOpenId(id) }} />
        : <RequestList box={box} onOpen={setOpenId} />}
      {openId && <DetailDrawer id={openId} onClose={() => setOpenId(null)} />}
    </div>
  )
}

// ── 입력 화면 ────────────────────────────────────────────────────────────────
const EMPTY_PAYEE = { holder: '', bank: '', account: '', amount: 0 }
const EMPTY: PrepayInput = {
  kind: 'vendor', title: '', payees: [{ ...EMPTY_PAYEE }], urgent: false, evidence_type: 'tax_invoice', cash_receipt_requested: false,
}
// '증빙 없음' 사유 빠른 선택 — 원래 증빙이 없는 지출만
const NO_EVIDENCE_REASONS = ['경조사비', '일용직 일당 — 원천징수 신고로 갈음', '공과금·과태료 — 고지서', '회비·기부금 — 영수증 별도']

const KIND_INFO: Record<PrepayKind, { t: string; d: string }> = {
  online: { t: '온라인 주문', d: '네이버페이·쿠팡 등 가상계좌' },
  vendor: { t: '업체 입금', d: '사업자에게 계좌이체' },
  person: { t: '개인 지급', d: '하역·인부 등 개인에게' },
}

function Field({ label, req, hint, children, wide }: { label: string; req?: boolean; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`block ${wide ? 'sm:col-span-2' : ''}`}>
      <span className="mb-1 block text-xs font-semibold text-gray-600">{label}{req && <span className="text-rose-500"> *</span>}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-gray-400">{hint}</span>}
    </label>
  )
}
const inp = 'w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-blue-400 focus:outline-none'

function RequestForm({ initial, editId, onDone }: { initial?: PrepayInput; editId?: string; onDone: (id: string) => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { data: meta } = useQuery({ queryKey: ['prepay-meta'], queryFn: () => prepayApi.meta().then(r => r.data.data) })
  const [f, setF] = useState<PrepayInput>(initial ?? EMPTY)
  const [files, setFiles] = useState<{ file: File; kind: string }[]>([])
  const [memo, setMemo] = useState('')
  const [parsed, setParsed] = useState<{ found: string[]; missing: string[] } | null>(null)
  const [more, setMore] = useState(!!editId)
  const [vq, setVq] = useState('')
  const [vendorName, setVendorName] = useState<string | null>(null)
  const set = <K extends keyof PrepayInput>(k: K, v: PrepayInput[K]) => setF(p => ({ ...p, [k]: v }))
  const online = f.kind === 'online'
  const person = f.kind === 'person'
  const total = f.payees.reduce((a, p) => a + (Number(p.amount) || 0), 0)

  useEffect(() => {
    if (meta && !f.department_id && !editId) set('department_id', meta.default_department_id ?? meta.departments[0]?.id ?? null)
  }, [meta]) // eslint-disable-line react-hooks/exhaustive-deps

  const switchKind = (k: PrepayKind) => setF(p => ({ ...p, kind: k, evidence_type: meta?.default_evidence[k] ?? p.evidence_type }))

  const applyMemo = () => {
    const r = parseMemo(memo)
    setF(p => ({
      ...p, kind: r.kind, evidence_type: meta?.default_evidence[r.kind] ?? p.evidence_type,
      title: r.title || p.title, item_desc: r.item_desc || p.item_desc, reason: r.reason || p.reason,
      work_date: r.work_date ?? p.work_date,
      payees: r.payees.length ? r.payees.map(x => ({ ...x })) : p.payees,
    }))
    setParsed({ found: r.found, missing: r.missing })
    // 주민번호가 담긴 원문은 화면에 남기지 않는다
    setMemo('')
  }

  const setPayee = (i: number, k: keyof PayeeInput, v: string | number) =>
    setF(p => ({ ...p, payees: p.payees.map((x, j) => (j === i ? { ...x, [k]: v } : x)) }))

  const { data: vendors } = useQuery({
    queryKey: ['prepay-vendor-search', vq],
    queryFn: () => vendorsApi.list({ search: vq, limit: 10, is_active: true }).then(r => r.data.data as Vendor[]),
    enabled: f.kind === 'vendor' && vq.trim().length >= 2,
  })

  const m = useMutation({
    mutationFn: () => {
      const body = { ...f, payees: f.payees.map(p => ({ ...p, amount: Number(p.amount) || 0, rrn: person ? p.rrn : undefined })) }
      return editId ? prepayApi.resubmit(editId, body, files) : prepayApi.create(body, files)
    },
    onSuccess: r => {
      invalidate(qc)
      const d: any = r.data.data
      toast.ok(editId ? '다시 올렸습니다' : `${d.request_no} 요청했습니다`, '관재팀 확인 대기로 넘어갔습니다.')
      onDone(d.id)
    },
    onError: e => toast.err('요청 실패', errMsg(e)),
  })

  const limit = meta?.online_monthly_limit ?? 0
  const threshold = meta?.ceo_threshold ?? 3_000_000
  const needCeo = online ? (total >= threshold || limit <= 0 || (meta?.online_month_used ?? 0) + total > limit) : true
  const needAttach = total >= threshold
  const needReceipt = online && f.evidence_type === 'cash_receipt' && total > (meta?.qualified_evidence_min ?? 30000)
  const fileKinds = online ? ['주문 화면', '상품 페이지', '기타'] : person ? ['작업 확인', '신분증 사본', '기타'] : ['견적서', '주문서', '사업자등록증', '통장사본', '기타']

  return (
    <form onSubmit={e => { e.preventDefault(); m.mutate() }} className="space-y-4">
      {!editId && (
        <section className="rounded-2xl border border-blue-100 bg-blue-50/40 p-4">
          <p className="text-sm font-bold text-gray-800">쪽지에 쓰던 내용을 그대로 붙여 넣으세요</p>
          <p className="mb-2 text-xs text-gray-500">제목, 구매품·사용내역, 입금액, 입금처(은행 / 계좌 / 예금주), ※ 비고를 읽어 아래 칸을 채웁니다. 채워진 내용을 확인하고 요청하기를 누르면 됩니다.</p>
          <textarea rows={5} className={inp} value={memo} onChange={e => setMemo(e.target.value)}
            placeholder={'예)\n물류팀 프린터 드럼 구매 입금 요청드립니다.\n구매품 : 정품드럼 1개\n입금액 : 245,000원\n입금처 : 기업 / 000-000000-00-000 / (주)○○커머스'} />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Btn tone="soft" disabled={!memo.trim()} onClick={applyMemo}>칸 채우기</Btn>
            {parsed && (
              <span className="text-xs text-gray-600">
                {parsed.found.length > 0 && <>읽음: {parsed.found.join(', ')}</>}
                {parsed.missing.length > 0 && <span className="ml-2 font-semibold text-rose-600">직접 입력: {parsed.missing.join(', ')}</span>}
              </span>
            )}
          </div>
        </section>
      )}

      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="mb-4 grid grid-cols-3 gap-2">
          {(['online', 'vendor', 'person'] as PrepayKind[]).map(k => (
            <button type="button" key={k} disabled={!!editId} onClick={() => switchKind(k)}
              className={`rounded-xl border-2 px-3 py-2 text-left transition disabled:cursor-default ${f.kind === k ? 'border-blue-500 bg-blue-50/60' : 'border-gray-200 hover:border-gray-300'}`}>
              <p className="text-sm font-bold text-gray-900">{KIND_INFO[k].t}</p>
              <p className="text-[11px] text-gray-500">{KIND_INFO[k].d}</p>
            </button>
          ))}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="제목" req wide><input className={inp} value={f.title} onChange={e => set('title', e.target.value)} placeholder="예) 2층 회의실 소화기 구매" /></Field>
          <Field label={person ? '사용내역' : '구매품'} wide>
            <input className={inp} value={f.item_desc ?? ''} onChange={e => set('item_desc', e.target.value)} placeholder={person ? '예) 지게차 하역 9파레트' : '예) 분말소화기 3.3kg 1개'} />
          </Field>
        </div>

        <div className="mt-4">
          <p className="mb-1 text-xs font-semibold text-gray-600">입금처 <span className="text-rose-500">*</span>
            {person && <span className="ml-2 font-normal text-gray-400">주민번호는 원천징수 신고용으로 암호화해 보관하고, 재무팀만 볼 수 있습니다</span>}
          </p>
          <div className="space-y-2">
            {f.payees.map((p, i) => (
              <div key={i} className="grid grid-cols-2 gap-2 rounded-xl bg-gray-50 p-2 sm:grid-cols-12">
                <input className={`${inp} sm:col-span-2`} placeholder="은행" value={p.bank} onChange={e => setPayee(i, 'bank', e.target.value)} />
                <input className={`${inp} sm:col-span-3`} placeholder="계좌번호" value={p.account} onChange={e => setPayee(i, 'account', e.target.value)} />
                <input className={`${inp} sm:col-span-3`} placeholder="예금주" value={p.holder} onChange={e => setPayee(i, 'holder', e.target.value)} />
                <input className={`${inp} ${person ? 'sm:col-span-2' : 'sm:col-span-3'} text-right`} type="number" min={1} placeholder="금액" value={p.amount || ''} onChange={e => setPayee(i, 'amount', Number(e.target.value))} />
                {person && (
                  <input className={`${inp} sm:col-span-1`} placeholder={editId ? '(기존 유지)' : '주민번호'} autoComplete="off" value={p.rrn ?? ''} onChange={e => setPayee(i, 'rrn', e.target.value)} />
                )}
                <button type="button" disabled={f.payees.length === 1} onClick={() => setF(q => ({ ...q, payees: q.payees.filter((_, j) => j !== i) }))}
                  className="text-sm text-gray-400 hover:text-rose-600 disabled:opacity-30 sm:col-span-1">✕</button>
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-between">
            <button type="button" className="text-xs font-semibold text-blue-600" onClick={() => setF(q => ({ ...q, payees: [...q.payees, { ...EMPTY_PAYEE, amount: q.payees[0]?.amount || 0 }] }))}>+ 받는 사람 추가</button>
            <span className="text-sm">합계 <b className="text-lg">{won(total)}</b></span>
          </div>
        </div>

        {online && f.evidence_type !== 'none' && (
          <label className={`mt-4 flex items-start gap-2 rounded-xl p-3 text-sm ${!needReceipt ? 'bg-gray-50 text-gray-600' : f.cash_receipt_requested ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800'}`}>
            <input type="checkbox" className="mt-0.5" checked={f.cash_receipt_requested} onChange={e => set('cash_receipt_requested', e.target.checked)} />
            <span>주문할 때 <b>현금영수증(지출증빙)</b>을 회사 사업자번호로 신청했습니다{needReceipt ? ' (3만 원 초과 — 필수)' : ' (3만 원 이하는 선택)'}</span>
          </label>
        )}

        <div className={`mt-4 rounded-xl p-3 text-sm ${f.evidence_type === 'none' ? 'bg-violet-50' : 'bg-gray-50'}`}>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={f.evidence_type === 'none'}
              onChange={e => setF(p => ({ ...p, evidence_type: e.target.checked ? 'none' : (meta?.default_evidence[p.kind] ?? 'other') }))} />
            <span><b>증빙이 원래 없는 지출</b>입니다 (경조사비 등) — 이체가 끝나면 증빙 대기 없이 바로 종결됩니다</span>
          </label>
          {f.evidence_type === 'none' && (
            <div className="mt-2 space-y-2 pl-6">
              <div className="flex flex-wrap gap-1.5">
                {NO_EVIDENCE_REASONS.map(x => (
                  <button key={x} type="button" onClick={() => set('no_evidence_reason', x)}
                    className={`rounded-full px-2.5 py-1 text-xs ring-1 ${f.no_evidence_reason === x ? 'bg-violet-600 text-white ring-violet-600' : 'bg-white text-gray-600 ring-gray-200'}`}>{x}</button>
                ))}
              </div>
              <input className={inp} placeholder="증빙이 없는 이유 (필수)" value={f.no_evidence_reason ?? ''} onChange={e => set('no_evidence_reason', e.target.value)} />
              {total > (meta?.qualified_evidence_min ?? 30000) && (
                <p className="text-xs text-amber-700">3만 원이 넘는 지출에 세금계산서·카드전표·현금영수증이 없으면 가산세(2%)가 붙을 수 있습니다. 받을 수 있는 증빙이 있으면 체크를 풀어 주세요.</p>
              )}
            </div>
          )}
        </div>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field label="비고"><textarea rows={2} className={inp} value={f.reason ?? ''} onChange={e => set('reason', e.target.value)} placeholder="예) 소방점검 지적사항" /></Field>
          <div className="space-y-2">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={f.urgent} onChange={e => set('urgent', e.target.checked)} />
              <span>급해요 — {online ? '입금기한이 임박했습니다' : `다음 지급일(${meta?.next_pay_day?.slice(5) ?? ''}) 전에 필요합니다`}</span>
            </label>
            {f.urgent && <input className={inp} placeholder="급한 이유" value={f.urgent_reason ?? ''} onChange={e => set('urgent_reason', e.target.value)} />}
          </div>
        </div>

        <button type="button" onClick={() => setMore(!more)} className="mt-4 text-xs font-semibold text-gray-500">{more ? '▾' : '▸'} 더 적을 것 (선택)</button>
        {more && (
          <div className="mt-3 grid gap-4 border-t pt-4 sm:grid-cols-2">
            <Field label="사용일·작업일"><input type="date" className={inp} value={f.work_date ?? ''} onChange={e => set('work_date', e.target.value || null)} /></Field>
            <Field label="증빙 유형">
              <select className={inp} value={f.evidence_type} onChange={e => set('evidence_type', e.target.value)}>
                {Object.entries(meta?.evidence_types ?? {}).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </Field>
            {meta && meta.departments.length > 1 && !editId && (
              <Field label="부서">
                <select className={inp} value={f.department_id ?? ''} onChange={e => set('department_id', e.target.value)}>
                  {meta.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </Field>
            )}
            {online && (
              <>
                <Field label="구매처">
                  <select className={inp} value={f.market ?? ''} onChange={e => set('market', e.target.value)}>
                    <option value="">선택</option>{MARKETS.map(x => <option key={x}>{x}</option>)}
                  </select>
                </Field>
                <Field label="판매자"><input className={inp} value={f.seller_name ?? ''} onChange={e => set('seller_name', e.target.value)} /></Field>
                <Field label="주문번호" hint="적으면 같은 주문의 중복 입금을 막습니다"><input className={inp} value={f.order_no ?? ''} onChange={e => set('order_no', e.target.value)} /></Field>
                <Field label="입금기한"><input type="datetime-local" className={inp} value={f.va_due ?? ''} onChange={e => set('va_due', e.target.value)} /></Field>
                <Field label="상품 링크" wide><input className={inp} value={f.product_url ?? ''} onChange={e => set('product_url', e.target.value)} placeholder="https://" /></Field>
              </>
            )}
            {f.kind === 'vendor' && (
              <Field label="거래처" wide hint="비워 두면 입금 계좌로 등록 거래처를 자동으로 찾습니다">
                {f.vendor_id ? (
                  <div className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm">
                    <span className="flex-1">{vendorName ?? '선택된 거래처'}</span>
                    <button type="button" className="text-xs text-gray-500" onClick={() => { set('vendor_id', null); setVendorName(null) }}>지우기</button>
                  </div>
                ) : (
                  <div className="relative">
                    <input className={inp} value={vq} onChange={e => setVq(e.target.value)} placeholder="상호 또는 사업자번호 2자 이상" />
                    {!!vendors?.length && (
                      <ul className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border bg-white shadow-lg">
                        {vendors.map(v => (
                          <li key={v.id}><button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-blue-50"
                            onClick={() => { set('vendor_id', v.id); setVendorName(v.name); setVq('') }}>
                            {v.name} <span className="text-xs text-gray-400">{v.business_registration_no}</span></button></li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </Field>
            )}
            {!online && (
              <Field label="지급 희망일" hint={`비워 두면 다음 지급일(${meta?.next_pay_day ?? ''})`}>
                <input type="date" className={inp} value={f.desired_date ?? ''} onChange={e => set('desired_date', e.target.value)} />
              </Field>
            )}
          </div>
        )}
      </section>

      <section className="rounded-2xl border border-gray-100 bg-white p-4 shadow-sm">
        <p className="mb-2 text-sm font-bold text-gray-800">
          근거 자료 {needAttach ? <span className="text-rose-500">* ({(threshold / 10000).toLocaleString()}만 원 이상 필수)</span> : <span className="text-xs font-normal text-gray-400">(선택 — {online ? '주문 화면 캡처' : person ? '작업 확인' : '견적서·주문서'}가 있으면 확인이 빨라집니다)</span>}
        </p>
        <label onDragOver={e => e.preventDefault()}
          onDrop={e => { e.preventDefault(); setFiles([...files, ...Array.from(e.dataTransfer.files).map(file => ({ file, kind: fileKinds[0] }))]) }}
          className="flex cursor-pointer items-center justify-center rounded-xl border-2 border-dashed border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-600 hover:border-blue-300">
          캡처·사진을 끌어다 놓거나 클릭
          <input type="file" multiple accept="image/*,.pdf,.xlsx,.xls,.doc,.docx,.hwp,.hwpx,.zip" className="hidden"
            onChange={e => { setFiles([...files, ...Array.from(e.target.files ?? []).map(file => ({ file, kind: fileKinds[0] }))]); e.target.value = '' }} />
        </label>
        {files.length > 0 && (
          <ul className="mt-2 space-y-1.5">
            {files.map((x, i) => (
              <li key={i} className="flex items-center gap-2 rounded-lg border border-gray-100 px-3 py-1.5 text-sm">
                <select value={x.kind} onChange={e => setFiles(files.map((y, j) => j === i ? { ...y, kind: e.target.value } : y))} className="rounded-md border border-gray-200 px-1.5 py-1 text-xs">
                  {fileKinds.map(k => <option key={k}>{k}</option>)}
                </select>
                <span className="min-w-0 flex-1 truncate">{x.file.name}</span>
                <span className="text-xs text-gray-400">{fmtSize(x.file.size)}</span>
                <button type="button" onClick={() => setFiles(files.filter((_, j) => j !== i))} className="px-1 text-gray-400 hover:text-rose-600">✕</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="flex flex-wrap items-center justify-end gap-3 rounded-2xl bg-slate-100 px-5 py-3">
        <p className="mr-auto text-xs text-gray-600">
          관재팀 확인 → {needCeo ? <b>사장님 승인</b> : '사장님 사전 승인(월 한도 안)'} → 재무팀 이체
          {!online && ` · 지급일 ${f.urgent ? '긴급' : (f.desired_date || meta?.next_pay_day || '')}`}
        </p>
        <Btn type="submit" disabled={m.isPending || !f.title.trim() || total <= 0 || (needAttach && !editId && files.length === 0) || (needReceipt && !f.cash_receipt_requested)}>
          {m.isPending ? '올리는 중…' : editId ? '다시 올리기' : `${won(total)} 요청하기`}
        </Btn>
      </div>
    </form>
  )
}

// ── 목록 ─────────────────────────────────────────────────────────────────────
function dueText(r: PrepayItem) {
  if (r.stage === 'paid') return r.evidence_overdue_days > 0
    ? <span className="font-semibold text-rose-600">증빙 {r.evidence_overdue_days}일 지남</span>
    : <span className="text-gray-500">증빙 {fmtD(r.evidence_due)}까지</span>
  if (r.kind === 'online' && r.va_due && ['requested', 'ceo_pending', 'approved'].includes(r.stage)) {
    const h = (new Date(r.va_due).getTime() - Date.now()) / 36e5
    return <span className={h < 24 ? 'font-semibold text-rose-600' : 'text-gray-500'}>입금 {fmtDT(r.va_due).slice(5)}{h < 0 ? ' 지남' : ''}</span>
  }
  if (r.desired_date && ['requested', 'ceo_pending', 'approved'].includes(r.stage)) return <span className="text-gray-500">희망 {r.desired_date.slice(5)}</span>
  return null
}

/** 은행 대량이체 엑셀 내려받기. 목록·상세 창에서 같이 쓴다. */
async function downloadTransferFile(ids: string[]) {
  const res = await prepayApi.transferFile(ids)
  const cd = String(res.headers['content-disposition'] ?? '')
  const name = /filename="?([^"]+)"?/.exec(cd)?.[1] ?? 'prepay-transfer.xlsx'
  const url = URL.createObjectURL(res.data as Blob)
  const a = document.createElement('a'); a.href = url; a.download = name; a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return { n: Number(res.headers['x-transfer-count'] ?? 0), unknown: Number(res.headers['x-unknown-bank'] ?? 0) }
}

async function blobErr(e: any) {
  let msg = errMsg(e)
  try { const t = await (e?.response?.data as Blob).text(); msg = JSON.parse(t).detail ?? msg } catch { /* 그대로 */ }
  return msg
}

const transferDoneText = (unknown: number) => unknown
  ? `은행 코드를 모르는 ${unknown}줄은 노란색입니다. 확인 후 은행에 올리세요.`
  : '은행 대량이체에 올리고, 이체가 끝나면 "이체 완료"를 누르세요.'

function RequestList({ box, onOpen }: { box: 'mine' | 'todo' | 'all'; onOpen: (id: string) => void }) {
  const user = useAuthStore(s => s.user)
  const qc = useQueryClient()
  const toast = useToast()
  const [stage, setStage] = useState('')
  const [q, setQ] = useState('')
  const [sel, setSel] = useState<Set<string>>(new Set())
  const { data: rows, isLoading } = useQuery({
    queryKey: ['prepay-list', box, stage, q],
    queryFn: () => prepayApi.list({ box, stage: stage || undefined, q: q || undefined }).then(r => r.data.data),
    refetchInterval: 30_000,
  })
  useEffect(() => setSel(new Set()), [box, stage, q])

  const role = user?.role
  const bulk = useMemo((): { label: string; run: () => Promise<unknown> } | null => {
    const items = (rows ?? []).filter(r => sel.has(r.id))
    const st = new Set(items.map(r => r.stage))
    if (st.size !== 1) return null
    const s = [...st][0]
    if (s === 'requested' && (role === 'reviewer' || role === 'admin')) return { label: `관재 확인 (${items.length}건)`, run: () => prepayApi.review(items.map(r => r.id)) }
    if (s === 'ceo_pending' && (role === 'ceo' || role === 'admin')) return { label: `지급 승인 (${items.length}건 · ${won(items.reduce((a, r) => a + r.amount, 0))})`, run: () => prepayApi.approve(items.map(r => r.id)) }
    if (s === 'approved' && (role === 'finance' || role === 'admin')) return { label: `이체 완료 (${items.length}건)`, run: () => prepayApi.paid(items.map(r => r.id)) }
    return null
  }, [rows, sel, role])
  const bm = useMutation({
    mutationFn: () => bulk!.run(),
    onSuccess: () => { invalidate(qc); setSel(new Set()); toast.ok('처리했습니다') },
    onError: e => toast.err('처리 실패', errMsg(e)),
  })
  const selectable = box !== 'mine'

  // 재무팀: 고른 이체 대기 건을 은행 대량이체 엑셀로
  const transferItems = useMemo(() => {
    const items = (rows ?? []).filter(r => sel.has(r.id))
    return items.length && items.every(r => r.stage === 'approved') && (role === 'finance' || role === 'admin') ? items : null
  }, [rows, sel, role])
  const tf = useMutation({
    mutationFn: () => downloadTransferFile(transferItems!.map(r => r.id)),
    onSuccess: ({ n, unknown }) => {
      qc.invalidateQueries({ queryKey: ['prepay-detail'] })
      toast.ok(`이체 파일을 받았습니다 (${n}명)`, transferDoneText(unknown))
    },
    onError: async (e: any) => toast.err('이체 파일 실패', await blobErr(e)),
  })
  // 재무팀: 아무것도 안 골랐을 때 이체 대기 건을 한 번에 고르는 버튼
  const approvedRows = (rows ?? []).filter(r => r.stage === 'approved')
  const canTransfer = (role === 'finance' || role === 'admin') && approvedRows.length > 0 && sel.size === 0

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <select className="rounded-lg border border-gray-200 px-3 py-2 text-sm" value={stage} onChange={e => setStage(e.target.value)}>
          <option value="">전체 단계</option>
          {(['requested', 'ceo_pending', 'approved', 'paid', 'closed', 'returned', 'cancelled'] as PrepayStage[]).map(s =>
            <option key={s} value={s}>{({ requested: '관재 확인 대기', ceo_pending: '사장님 승인 대기', approved: '이체 대기', paid: '증빙 대기', closed: '종결', returned: '반려', cancelled: '취소' })[s]}</option>)}
        </select>
        <input className="w-56 rounded-lg border border-gray-200 px-3 py-2 text-sm" placeholder="번호·제목·주문번호" value={q} onChange={e => setQ(e.target.value)} />
        {canTransfer && (
          <Btn tone="soft" className="ml-auto" onClick={() => setSel(new Set(approvedRows.map(r => r.id)))}>
            이체 대기 {approvedRows.length}건 모두 선택 → 이체 파일
          </Btn>
        )}
        {transferItems && (
          <Btn tone="ghost" className="ml-auto" onClick={() => tf.mutate()} disabled={tf.isPending}>
            ⬇ 이체 파일 받기 ({transferItems.length}건 · {won(transferItems.reduce((a, r) => a + r.amount, 0))})
          </Btn>
        )}
        {bulk && <Btn className={transferItems ? '' : 'ml-auto'} onClick={() => bm.mutate()} disabled={bm.isPending}>{bulk.label}</Btn>}
      </div>
      {isLoading ? <div className="h-40 animate-pulse rounded-2xl bg-gray-100" />
        : !rows?.length ? <Empty title={box === 'todo' ? '지금 처리할 선지급 요청이 없습니다' : '요청이 없습니다'} />
        : (
          <div className="overflow-x-auto rounded-2xl border border-gray-100 bg-white shadow-sm">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-xs text-gray-500">
                <tr>
                  {selectable && <th className="w-8 px-3 py-2.5" />}
                  <th className="px-3 py-2.5">번호</th><th className="px-3 py-2.5">구분</th><th className="px-3 py-2.5">제목·받는 사람</th>
                  <th className="px-3 py-2.5">요청</th><th className="px-3 py-2.5 text-right">금액</th><th className="px-3 py-2.5">단계</th><th className="px-3 py-2.5">기한</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map(r => (
                  <tr key={r.id} className="cursor-pointer hover:bg-blue-50/40" onClick={() => onOpen(r.id)}>
                    {selectable && (
                      <td className="px-3 py-2.5" onClick={e => e.stopPropagation()}>
                        <input type="checkbox" checked={sel.has(r.id)} onChange={e => {
                          const n = new Set(sel); if (e.target.checked) n.add(r.id); else n.delete(r.id); setSel(n)
                        }} />
                      </td>
                    )}
                    <td className="whitespace-nowrap px-3 py-2.5 font-mono text-xs">{r.request_no}{r.urgent && <span className="ml-1 rounded bg-rose-600 px-1 text-[10px] font-bold text-white">긴급</span>}</td>
                    <td className="px-3 py-2.5 text-xs">{r.kind_label}</td>
                    <td className="max-w-xs px-3 py-2.5"><p className="truncate font-medium text-gray-800">{r.title ?? r.item_desc ?? '-'}</p><p className="truncate text-xs text-gray-400">{r.vendor_name ?? r.payee_summary}</p></td>
                    <td className="px-3 py-2.5 text-xs text-gray-500">{r.department_name}<br />{r.requested_by_name}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">{won(r.amount)}</td>
                    <td className="px-3 py-2.5"><StagePill stage={r.stage} label={r.stage_label} /></td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-xs">{dueText(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      {selectable && <p className="text-xs text-gray-400">같은 단계의 건을 여러 개 골라 한 번에 처리할 수 있습니다(사장님 지급일 일괄 승인, 재무팀 이체 파일 받기·일괄 이체 완료).</p>}
    </div>
  )
}

// ── 상세 ─────────────────────────────────────────────────────────────────────
const CHECK = { ok: 'bg-emerald-50 text-emerald-600', warn: 'bg-amber-50 text-amber-600', fail: 'bg-rose-50 text-rose-600' }
const CHECK_T = { ok: '✓', warn: '!', fail: '✕' }

function Row({ k, v }: { k: string; v: ReactNode }) {
  if (v === null || v === undefined || v === '') return null
  return <div className="flex gap-3 py-1.5 text-sm"><dt className="w-28 shrink-0 text-gray-500">{k}</dt><dd className="min-w-0 flex-1 break-all text-gray-800">{v}</dd></div>
}

function toInput(d: PrepayDetail): PrepayInput {
  return {
    kind: d.kind, title: d.title ?? '', item_desc: d.item_desc ?? undefined, reason: d.reason ?? undefined, work_date: d.work_date,
    payees: d.payees.map(p => ({ holder: p.holder, bank: p.bank, account: p.account, amount: p.amount })),
    desired_date: d.desired_date ?? undefined, urgent: d.urgent, urgent_reason: d.urgent_reason ?? undefined, evidence_type: d.evidence_type, no_evidence_reason: d.no_evidence_reason ?? undefined,
    market: d.market ?? undefined, seller_name: d.seller_name ?? undefined, order_no: d.order_no ?? undefined, product_url: d.product_url ?? undefined,
    va_due: d.va_due ? d.va_due.slice(0, 16) : undefined, cash_receipt_requested: d.cash_receipt_requested, vendor_id: d.vendor_id,
  }
}

function DetailDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { data: d } = useQuery({ queryKey: ['prepay-detail', id], queryFn: () => prepayApi.get(id).then(r => r.data.data) })
  const [mode, setMode] = useState<null | 'return' | 'cancel' | 'close' | 'edit'>(null)
  const [text, setText] = useState('')
  const [paidDate, setPaidDate] = useState(new Date().toISOString().slice(0, 10))
  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => { invalidate(qc); setMode(null); setText(''); toast.ok('처리했습니다') },
    onError: e => toast.err('처리 실패', errMsg(e)),
  })
  const open = async (aid: string, name: string, ct: string | null) => {
    const res = await prepayApi.attachment(id, aid)
    const url = URL.createObjectURL(new Blob([res.data as Blob], ct ? { type: ct } : undefined))
    if (/^(image\/|application\/pdf)/.test(ct || '')) window.open(url, '_blank', 'noopener')
    else { const a = document.createElement('a'); a.href = url; a.download = name; a.click() }
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  const tf = useMutation({
    mutationFn: () => downloadTransferFile([id]),
    onSuccess: ({ n, unknown }) => {
      qc.invalidateQueries({ queryKey: ['prepay-detail'] })
      toast.ok(`이체 파일을 받았습니다 (${n}명)`, transferDoneText(unknown))
    },
    onError: async (e: any) => toast.err('이체 파일 실패', await blobErr(e)),
  })
  if (!d) return <Drawer title="불러오는 중…" onClose={onClose}><div className="h-40 animate-pulse rounded-xl bg-gray-100" /></Drawer>
  if (mode === 'edit') return (
    <Drawer title={`${d.request_no} 고쳐서 다시 올리기`} onClose={() => setMode(null)} wide>
      {d.return_reason && <p className="mb-4 rounded-xl bg-rose-50 p-3 text-sm text-rose-700">반려 사유: {d.return_reason}</p>}
      <RequestForm initial={toInput(d)} editId={d.id} onDone={() => setMode(null)} />
    </Drawer>
  )

  const c = d.can
  const footer = (
    <>
      {mode && (
        <div className="flex w-full flex-col gap-2">
          <textarea rows={2} autoFocus className={inp} value={text} onChange={e => setText(e.target.value)}
            placeholder={mode === 'close' ? '확인한 증빙 — 예) 현금영수증 승인번호 123456789, 12/22 홈택스 확인' : '사유 (요청자에게 그대로 보입니다)'} />
          <div className="flex justify-end gap-2">
            <Btn tone="ghost" onClick={() => setMode(null)}>닫기</Btn>
            <Btn tone={mode === 'close' ? 'primary' : 'danger'} disabled={!text.trim() || act.isPending} onClick={() => act.mutate(() =>
              mode === 'return' ? prepayApi.returnTo(d.id, text) : mode === 'cancel' ? prepayApi.cancel(d.id, text) : prepayApi.close(d.id, text))}>
              {mode === 'return' ? '반려' : mode === 'cancel' ? '요청 취소' : '증빙 확인·종결'}
            </Btn>
          </div>
        </div>
      )}
      {!mode && (
        <>
          {c.cancel && <Btn tone="ghost" onClick={() => setMode('cancel')}>요청 취소</Btn>}
          {(c.review || c.approve) && <Btn tone="danger" onClick={() => setMode('return')}>반려</Btn>}
          {c.resubmit && <Btn onClick={() => setMode('edit')}>고쳐서 다시 올리기</Btn>}
          {c.receive && <Btn tone="soft" onClick={() => act.mutate(() => prepayApi.received(d.id))}>물품 받았음</Btn>}
          {c.review && <Btn onClick={() => act.mutate(() => prepayApi.review([d.id]))}>관재 확인</Btn>}
          {c.approve && <Btn onClick={() => act.mutate(() => prepayApi.approve([d.id]))}>지급 승인</Btn>}
          {c.pay && (
            <Btn tone="ghost" disabled={tf.isPending} onClick={() => tf.mutate()}>⬇ 이체 파일</Btn>
          )}
          {c.pay && (
            <span className="flex items-center gap-2">
              <input type="date" className="rounded-lg border border-gray-200 px-2 py-1.5 text-sm" value={paidDate} max={new Date().toISOString().slice(0, 10)} onChange={e => setPaidDate(e.target.value)} />
              <Btn onClick={() => act.mutate(() => prepayApi.paid([d.id], paidDate))}>{d.evidence_type === 'none' ? '이체 완료·종결' : '이체 완료'}</Btn>
            </span>
          )}
          {c.close && <Btn onClick={() => setMode('close')}>증빙 확인·종결</Btn>}
        </>
      )}
    </>
  )

  const steps: { k: PrepayStage[]; label: string; who: string; at?: string | null; by?: string | null }[] = [
    { k: ['requested'], label: '접수', who: d.requested_by_name ?? '', at: d.requested_at },
    { k: ['ceo_pending'], label: '관재 확인', who: '관재팀', at: d.reviewed_at, by: d.reviewed_by_name },
    ...(d.ceo_required || d.stage === 'ceo_pending' ? [{ k: ['approved'] as PrepayStage[], label: '사장님 승인', who: '사장님', at: d.approved_at, by: d.approved_by_name }] : []),
    { k: ['paid'], label: '이체', who: '재무팀', at: d.paid_date, by: d.paid_by_name },
    { k: ['closed'], label: d.evidence_type === 'none' ? '종결(증빙 없음)' : '증빙 확인', who: d.evidence_type === 'none' ? '이체 완료 때 자동' : '관재팀', at: d.closed_at, by: d.closed_by_name },
  ]

  return (
    <Drawer wide onClose={onClose} footer={footer}
      title={<span className="flex items-center gap-2">{d.request_no} <StagePill stage={d.stage} label={d.stage_label} />{d.urgent && <span className="rounded bg-rose-600 px-1.5 text-xs text-white">긴급</span>}</span>}
      sub={`${d.kind_label} · ${d.title ?? ''} · ${d.department_name ?? ''} ${d.requested_by_name ?? ''} · ${won(d.amount)}`}>
      <ol className="mb-5 flex flex-wrap gap-2">
        {steps.map((s, i) => {
          const done = !!s.at
          return (
            <li key={i} className={`flex-1 rounded-xl border px-3 py-2 text-xs ${done ? 'border-emerald-200 bg-emerald-50' : 'border-gray-200 bg-white'}`}>
              <p className="font-bold text-gray-800">{done ? '✓ ' : ''}{s.label}</p>
              <p className="text-gray-500">{s.by ?? s.who}</p>
              {s.at && <p className="text-gray-400">{fmtDT(s.at).slice(5)}</p>}
            </li>
          )
        })}
      </ol>
      {d.stage === 'returned' && d.return_reason && <p className="mb-4 rounded-xl bg-rose-50 p-3 text-sm text-rose-700">반려 사유: {d.return_reason}</p>}
      {d.ceo_reason && <p className="mb-4 rounded-xl bg-violet-50 p-3 text-xs text-violet-700">결재: {d.ceo_reason}</p>}

      <h3 className="mb-1 text-sm font-bold text-gray-800">자동 점검</h3>
      <ul className="mb-5 divide-y divide-gray-100">
        {d.checks.map(x => (
          <li key={x.key} className="flex items-start gap-3 py-2">
            <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${CHECK[x.state]}`}>{CHECK_T[x.state]}</span>
            <div><p className="text-sm font-medium text-gray-800">{x.label}</p><p className="text-xs text-gray-500">{x.detail}</p></div>
          </li>
        ))}
      </ul>

      <h3 className="mb-1 text-sm font-bold text-gray-800">입금처</h3>
      <table className="mb-5 w-full text-sm">
        <tbody className="divide-y divide-gray-100">
          {d.payees.map((p, i) => (
            <tr key={i}>
              <td className="py-1.5 pr-2 text-gray-500">{p.bank}</td>
              <td className="py-1.5 pr-2 font-mono">{p.account}</td>
              <td className="py-1.5 pr-2">{p.holder}{d.kind === 'person' && <span className="ml-2 text-xs text-gray-400">{p.rrn ?? '주민번호 없음'}</span>}</td>
              <td className="py-1.5 text-right font-semibold">{won(p.amount)}</td>
            </tr>
          ))}
          {d.payees.length > 1 && <tr><td colSpan={3} className="py-1.5 text-right text-gray-500">합계</td><td className="py-1.5 text-right font-bold">{won(d.amount)}</td></tr>}
        </tbody>
      </table>

      <h3 className="mb-1 text-sm font-bold text-gray-800">요청 내용</h3>
      <dl className="mb-5 divide-y divide-gray-50">
        <Row k="제목" v={<b>{d.title}</b>} />
        <Row k={d.kind === 'person' ? '사용내역' : '구매품'} v={d.item_desc} />
        <Row k="사용일" v={d.work_date} />
        <Row k="비고" v={d.reason} />
        {d.urgent && <Row k="급한 이유" v={d.urgent_reason} />}
        <Row k="거래처" v={d.vendor_name} />
        {d.kind === 'online' && (
          <>
            <Row k="구매처" v={[d.market, d.seller_name].filter(Boolean).join(' · ')} />
            <Row k="주문번호" v={d.order_no} />
            <Row k="상품 링크" v={d.product_url && /^https?:\/\//.test(d.product_url) ? <a className="text-blue-600 underline" href={d.product_url} target="_blank" rel="noopener noreferrer">{d.product_url}</a> : d.product_url} />
            <Row k="입금기한" v={d.va_due && fmtDT(d.va_due)} />
          </>
        )}
        {d.kind !== 'online' && <Row k="지급 희망일" v={d.urgent ? '긴급' : d.desired_date} />}
        <Row k="증빙" v={d.evidence_type === 'none' ? `증빙 없음 — ${d.no_evidence_reason ?? ''}` : d.evidence_label + (d.kind === 'online' && d.evidence_type === 'cash_receipt' ? (d.cash_receipt_requested ? ' — 신청함' : ' — 미신청') : '')} />
        <Row k="이체일" v={d.paid_date} />
        <Row k="증빙 기한" v={d.evidence_due && <span className={d.evidence_overdue_days ? 'font-semibold text-rose-600' : ''}>{d.evidence_due}{d.evidence_overdue_days ? ` (${d.evidence_overdue_days}일 지남)` : ''}</span>} />
        <Row k="수령" v={d.received_at && fmtDT(d.received_at)} />
        <Row k="확인한 증빙" v={d.evidence_note} />
      </dl>

      <h3 className="mb-1 text-sm font-bold text-gray-800">근거 자료</h3>
      <ul className="mb-5 space-y-1">
        {d.attachments.map(a => (
          <li key={a.id}><button onClick={() => open(a.id, a.filename, a.content_type)} className="flex w-full items-center gap-2 rounded-lg border border-gray-100 px-3 py-2 text-left text-sm hover:bg-gray-50">
            <span className="rounded bg-gray-100 px-1.5 text-[11px] text-gray-600">{a.kind ?? '파일'}</span>
            <span className="min-w-0 flex-1 truncate">{a.filename}</span><span className="text-xs text-gray-400">{fmtSize(a.file_size)}</span>
          </button></li>
        ))}
      </ul>

      <h3 className="mb-1 text-sm font-bold text-gray-800">이력 (열람 포함)</h3>
      <ol className="space-y-1.5 text-xs">
        {d.events.map((e, i) => (
          <li key={i} className="flex gap-2">
            <span className="w-28 shrink-0 text-gray-400">{fmtDT(e.at).slice(5)}</span>
            <span className={e.to === 'viewed' ? 'text-gray-400' : 'text-gray-700'}><b>{e.actor ?? '-'}</b> · {e.to_label}{e.memo ? ` — ${e.memo}` : ''}</span>
          </li>
        ))}
      </ol>
    </Drawer>
  )
}
