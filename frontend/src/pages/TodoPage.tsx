import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isReviewerRole } from '../api/auth'
import { departmentsApi } from '../api/departments'
import { transactionsApi } from '../api/transactions'
import { errMsg, won, workflowApi, type ClaimDetail, type ClaimGroup, type ClaimSummary } from '../api/workflow'
import { useAuthStore } from '../store/authStore'
import { ClaimDrawer, invalidateWorkflow } from '../components/workflow/ClaimDrawer'
import { ClaimDetailBody, ClaimDetailDrawer, ReviewActions } from '../components/workflow/ClaimDetail'
import { Badge, Btn, CheckBar, Empty, StagePill, Waiting, useTodoCounts, useToast } from '../components/workflow/shared'

type TabKey = 'claim' | 'returned' | 'sent' | 'review' | 'intake' | 'confirmed'
const OLD_DAYS = 60
const md = (s: string) => s.slice(5).replace('-', '/')
const period = (a: string, b: string) => (a === b ? md(a) : `${md(a)} ~ ${md(b)}`)

export function TodoPage() {
  const user = useAuthStore(s => s.user)
  const isRev = isReviewerRole(user?.role)
  const { data: c } = useTodoCounts()
  const hasDepts = (c?.claim_departments.length ?? 0) > 0
  const [params, setParams] = useSearchParams()

  const tabs = useMemo(() => {
    const t: { key: TabKey; label: string; n?: number; tone?: 'rose' | 'gray'; group: string }[] = []
    if (isRev) {
      t.push({ key: 'review', label: '확인 대기', n: c?.review, group: '관재팀' })
      t.push({ key: 'intake', label: '접수·미배정', n: c?.intake, group: '관재팀' })
      t.push({ key: 'confirmed', label: '확인 완료', group: '관재팀' })
    }
    if (hasDepts || !isRev) {
      t.push({ key: 'claim', label: '청구할 건', n: c?.claim, group: '부서' })
      t.push({ key: 'returned', label: '반려됨', n: c?.returned, group: '부서' })
      t.push({ key: 'sent', label: '청구한 건', n: c?.in_review, tone: 'gray', group: '부서' })
    }
    return t
  }, [isRev, hasDepts, c])

  const fromUrl = params.get('tab') as TabKey | null
  const fallback = (['returned', 'review', 'claim', 'intake'] as TabKey[])
    .find(k => tabs.some(t => t.key === k && (t.n ?? 0) > 0)) ?? tabs[0]?.key ?? 'claim'
  const tab: TabKey = fromUrl && tabs.some(t => t.key === fromUrl) ? fromUrl : fallback
  const go = (k: TabKey) => setParams({ tab: k }, { replace: true })

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">할 일</h1>
        <p className="mt-1 text-sm text-gray-500">
          {user?.name ?? user?.email}님 차례인 건만 모았습니다. 처리하면 다음 담당자에게 넘어가고 배지가 줄어듭니다.
        </p>
      </div>

      <nav className="flex flex-wrap items-center gap-1.5" aria-label="할 일 구분">
        {tabs.map((t, i) => (
          <span key={t.key} className="contents">
            {i > 0 && tabs[i - 1].group !== t.group && <span className="mx-1 h-6 w-px bg-gray-200" aria-hidden />}
            <button onClick={() => go(t.key)} aria-current={tab === t.key ? 'page' : undefined}
              className={`flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition ${tab === t.key
                ? 'bg-gray-900 text-white' : 'border border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}>
              {t.label}
              <Badge n={t.n} tone={tab === t.key ? 'white' : (t.tone ?? 'rose')} />
            </button>
          </span>
        ))}
      </nav>

      {tab === 'claim' && <ClaimTab />}
      {tab === 'returned' && <ReturnedTab />}
      {tab === 'sent' && <SentTab />}
      {tab === 'review' && <ReviewTab />}
      {tab === 'intake' && <IntakeTab />}
      {tab === 'confirmed' && <ConfirmedTab />}
    </div>
  )
}

// ── 부서: 청구할 건 ─────────────────────────────────────────────────────────
function useClaims(dept?: string) {
  return useQuery({
    queryKey: ['wf-claims', dept ?? ''],
    queryFn: () => workflowApi.claims(dept).then(r => r.data.data),
  })
}

function DeptChips({ depts, value, onChange }: { depts: { id: string; name: string }[]; value?: string; onChange: (v?: string) => void }) {
  if (depts.length < 2) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {[{ id: '', name: '전체 담당 부서' }, ...depts].map(d => (
        <button key={d.id} onClick={() => onChange(d.id || undefined)}
          className={`rounded-full px-3 py-1 text-xs font-medium ${(value ?? '') === d.id ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 ring-1 ring-gray-200 hover:bg-gray-50'}`}>
          {d.name}
        </button>
      ))}
    </div>
  )
}

function ClaimTab() {
  const [dept, setDept] = useState<string>()
  const q = useClaims(dept)
  const qc = useQueryClient()
  const toast = useToast()
  const [open, setOpen] = useState<ClaimGroup | null>(null)
  const prepaid = useMutation({
    mutationFn: (g: ClaimGroup) => transactionsApi.bulkSetPrepaid({ tx_ids: g.transactions.map(t => t.id), is_prepaid: true }),
    onSuccess: (_r, g) => { invalidateWorkflow(qc); toast.ok('사전입금으로 처리했습니다', `${g.vendor_name} ${g.count}건 — 청구 대상에서 빠집니다`) },
    onError: e => toast.err('처리 실패', errMsg(e)),
  })

  const cutoff = new Date(Date.now() - OLD_DAYS * 86400_000).toISOString().slice(0, 10)
  const groups = q.data?.groups ?? []
  const recent = groups.filter(g => g.latest_date >= cutoff)
  const old = groups.filter(g => g.latest_date < cutoff)

  const card = (g: ClaimGroup) => (
    <GroupCard key={`${g.department_id}-${g.vendor_id}`} g={g}
      actions={<>
        <Btn tone="ghost" className="!px-3 !py-1.5 text-xs" disabled={prepaid.isPending}
          onClick={() => { if (window.confirm(`${g.vendor_name} ${g.count}건을 사전입금(이미 지급)으로 처리할까요?`)) prepaid.mutate(g) }}>
          사전입금
        </Btn>
        <Btn className="!px-3 !py-1.5 text-xs" onClick={() => setOpen(g)}>청구 →</Btn>
      </>} />
  )

  return (
    <div className="space-y-4">
      <DeptChips depts={q.data?.departments ?? []} value={dept} onChange={setDept} />
      {q.isLoading ? <p className="text-sm text-gray-400">불러오는 중…</p>
        : q.isError ? <p className="text-sm text-rose-600">{errMsg(q.error)}</p>
        : (q.data?.departments.length ?? 0) === 0 ? <Empty title="담당 부서가 없습니다" sub="관리자에게 부서 관리 화면에서 청구 담당자로 지정해 달라고 요청하세요." />
        : groups.length === 0 ? <Empty title="청구할 건이 없습니다" sub="새 세금계산서가 들어오면 여기에 공급자별로 모입니다." />
        : <>
          <p className="text-sm text-gray-500">세금계산서가 공급자별로 묶여 있습니다. 확인하고 <b>청구 →</b>를 누르면 관재팀으로 넘어갑니다.</p>
          <div className="space-y-2">{recent.map(card)}</div>
          {recent.length === 0 && <Empty title="최근 60일 안에 들어온 건이 없습니다" />}
          {old.length > 0 && (
            <details className="rounded-2xl border border-gray-200 bg-white">
              <summary className="cursor-pointer select-none px-5 py-3 text-sm font-semibold text-gray-600">
                오래된 미처리 {old.length}묶음 · {won(old.reduce((a, g) => a + g.total_amount, 0))}
                <span className="ml-2 font-normal text-gray-400">마지막 세금계산서가 {OLD_DAYS}일 넘게 지난 건 — 이미 지급했다면 사전입금으로 정리하세요</span>
              </summary>
              <div className="space-y-2 border-t px-3 py-3">{old.map(card)}</div>
            </details>
          )}
        </>}
      {open && <ClaimDrawer mode="create" group={open} initial={open.transactions.map(t => t.id)} onClose={() => setOpen(null)} />}
    </div>
  )
}

function GroupCard({ g, actions, extra }: { g: ClaimGroup; actions: React.ReactNode; extra?: React.ReactNode }) {
  const [exp, setExp] = useState(false)
  return (
    <div className="rounded-2xl border border-gray-200 bg-white shadow-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
        <button onClick={() => setExp(v => !v)} aria-expanded={exp} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <span className={`text-gray-400 transition ${exp ? 'rotate-90' : ''}`}>▸</span>
          <span className="min-w-0">
            <span className="block truncate font-semibold text-gray-900">{g.vendor_name}</span>
            <span className="block text-xs text-gray-500">
              {g.department_name ?? '부서 미배정'} · 세금계산서 {g.count}건 · {period(g.earliest_date, g.latest_date)}
            </span>
          </span>
        </button>
        <span className="w-32 text-right text-base font-bold tabular-nums text-gray-900">{won(g.total_amount)}</span>
        <span className="w-24 text-right"><Waiting days={g.waiting_days} stale={g.waiting_days > 3} /></span>
        <span className="flex items-center gap-1.5">{actions}</span>
      </div>
      {extra}
      {exp && (
        <ul className="divide-y divide-gray-100 border-t bg-gray-50/50 px-5">
          {g.transactions.map(t => (
            <li key={t.id} className="flex items-center gap-3 py-2 text-sm">
              <span className="w-20 shrink-0 text-xs text-gray-500">{t.transaction_date}</span>
              <span className="min-w-0 flex-1 truncate text-gray-700">{t.description || '-'}</span>
              <span className="shrink-0 tabular-nums">{won(t.amount)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ── 부서: 반려됨 / 청구한 건 ────────────────────────────────────────────────
function ReturnedTab() {
  const q = useClaims()
  const [detail, setDetail] = useState<string | null>(null)
  const [fix, setFix] = useState<ClaimSummary | ClaimDetail | null>(null)
  const items = q.data?.returned ?? []
  const extraFor = (s: ClaimSummary) =>
    (q.data?.groups ?? []).find(g => g.vendor_id === s.vendor_id && g.department_id === s.department_id)?.transactions ?? []
  if (q.isLoading) return <p className="text-sm text-gray-400">불러오는 중…</p>
  if (!items.length) return <Empty title="반려된 건이 없습니다" sub="관재팀이 반려하면 사유와 함께 여기로 돌아옵니다." />
  return (
    <div className="space-y-2">
      {items.map(s => (
        <div key={s.id} className="rounded-2xl border border-rose-200 bg-rose-50/40 px-5 py-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button className="min-w-0 flex-1 text-left" onClick={() => setDetail(s.id)}>
              <span className="block truncate font-semibold text-gray-900">{s.vendor_name}</span>
              <span className="block text-xs text-gray-500">{s.department_name} · 세금계산서 {s.tx_count}건 · 증빙 {s.attachment_count}개</span>
            </button>
            <span className="text-base font-bold tabular-nums">{won(s.total_amount)}</span>
            <Btn className="!px-3 !py-1.5 text-xs" onClick={() => setFix(s)}>고쳐서 다시 청구 →</Btn>
          </div>
          <p className="mt-2 whitespace-pre-wrap rounded-lg bg-white px-3 py-2 text-sm text-rose-800">
            <b className="mr-2 text-xs text-rose-600">{s.reviewer_name ?? '관재팀'} 반려</b>{s.return_reason}
          </p>
        </div>
      ))}
      {detail && <ClaimDetailDrawer id={detail} onClose={() => setDetail(null)} onResubmit={d => { setDetail(null); setFix(d) }} />}
      {fix && <ClaimDrawer mode="resubmit" claim={fix} extra={extraFor(fix)} onClose={() => setFix(null)} />}
    </div>
  )
}

function ClaimRows({ items, onOpen, empty }: { items: ClaimSummary[]; onOpen: (id: string) => void; empty: React.ReactNode }) {
  if (!items.length) return <>{empty}</>
  return (
    <div className="overflow-hidden rounded-2xl border border-gray-200 bg-white">
      <ul className="divide-y divide-gray-100">
        {items.map(s => (
          <li key={s.id}>
            <button onClick={() => onOpen(s.id)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-left hover:bg-gray-50">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold text-gray-900">{s.vendor_name}</span>
                <span className="block text-xs text-gray-500">
                  {s.department_name} · {s.tx_count}건 · {s.requested_at?.slice(0, 10) ?? '-'} 청구{s.requested_by_name ? ` (${s.requested_by_name})` : ''}
                </span>
              </span>
              <StagePill stage={s.stage} />
              <span className="w-32 text-right font-bold tabular-nums">{won(s.total_amount)}</span>
              <span className="w-24 text-right"><Waiting days={s.waiting_days} stale={s.is_stale} /></span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function SentTab() {
  const q = useClaims()
  const [detail, setDetail] = useState<string | null>(null)
  const [fix, setFix] = useState<ClaimDetail | null>(null)
  if (q.isLoading) return <p className="text-sm text-gray-400">불러오는 중…</p>
  return (
    <>
      <p className="mb-3 text-sm text-gray-500">관재팀 확인을 기다리는 건과 최근 60일 안에 확인된 건입니다.</p>
      <ClaimRows items={q.data?.sent ?? []} onOpen={setDetail} empty={<Empty title="청구한 건이 없습니다" />} />
      {detail && <ClaimDetailDrawer id={detail} onClose={() => setDetail(null)} onResubmit={d => { setDetail(null); setFix(d) }} />}
      {fix && <ClaimDrawer mode="resubmit" claim={fix} extra={[]} onClose={() => setFix(null)} />}
    </>
  )
}

// ── 관재팀: 확인 대기 ───────────────────────────────────────────────────────
function useDepartments() {
  return useQuery({ queryKey: ['departments', 'active'], queryFn: () => departmentsApi.list({ is_active: true }).then(r => r.data.data) })
}

function ReviewTab() {
  const depts = useDepartments()
  const [dept, setDept] = useState<string>()
  const q = useQuery({ queryKey: ['wf-review', 'requested', dept ?? ''], queryFn: () => workflowApi.review('requested', dept).then(r => r.data.data) })
  const items = q.data ?? []
  const [cur, setCur] = useState<string | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const qc = useQueryClient()
  const toast = useToast()

  useEffect(() => {
    if (!items.length) { setCur(null); return }
    if (!cur || !items.some(i => i.id === cur)) setCur(items[0].id)
    setChecked(s => new Set([...s].filter(id => items.some(i => i.id === id))))
  }, [items]) // eslint-disable-line react-hooks/exhaustive-deps

  const detail = useQuery({ queryKey: ['wf-detail', cur], queryFn: () => workflowApi.detail(cur!).then(r => r.data.data), enabled: !!cur })
  const clean = (s: ClaimSummary) => (s.checklist ?? []).every(i => i.state === 'ok' || i.state === 'todo')
  const bulk = useMutation({
    mutationFn: () => workflowApi.confirm([...checked]),
    onSuccess: r => { invalidateWorkflow(qc); setChecked(new Set()); toast.ok(`${r.data.data.confirmed}건 확인 완료`) },
    onError: e => toast.err('일괄 확인 실패', errMsg(e)),
  })

  return (
    <div className="space-y-3">
      <DeptChips depts={(depts.data ?? []).map(d => ({ id: d.id, name: d.name }))} value={dept} onChange={setDept} />
      {q.isLoading ? <p className="text-sm text-gray-400">불러오는 중…</p>
        : !items.length ? <Empty title="확인할 청구가 없습니다" sub="부서 담당자가 청구하면 먼저 온 순서대로 여기에 쌓입니다." />
        : (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-white px-3 py-2 ring-1 ring-gray-200">
                <button className="text-xs font-medium text-blue-600 hover:underline"
                  onClick={() => setChecked(new Set(items.filter(clean).map(i => i.id)))}>
                  문제없는 건 모두 선택 ({items.filter(clean).length})
                </button>
                <span className="ml-auto text-xs text-gray-500">{checked.size}건 선택</span>
                <Btn className="!px-3 !py-1.5 text-xs" disabled={!checked.size || bulk.isPending} onClick={() => bulk.mutate()}>
                  선택 건 확인 완료
                </Btn>
              </div>
              <ul className="space-y-2">
                {items.map(s => (
                  <li key={s.id}>
                    <div className={`flex items-center gap-3 rounded-xl border bg-white px-3 py-3 ${cur === s.id ? 'border-blue-400 ring-2 ring-blue-100' : 'border-gray-200'}`}>
                      <input type="checkbox" aria-label={`${s.vendor_name} 선택`} className="h-4 w-4 accent-blue-600"
                        checked={checked.has(s.id)}
                        onChange={() => setChecked(c => { const n = new Set(c); n.has(s.id) ? n.delete(s.id) : n.add(s.id); return n })} />
                      <button className="min-w-0 flex-1 text-left" onClick={() => setCur(s.id)}>
                        <span className="flex items-center gap-2">
                          <span className="truncate font-semibold text-gray-900">{s.vendor_name}</span>
                        </span>
                        <span className="block text-xs text-gray-500">{s.department_name} · {s.requested_by_name ?? '-'} · <Waiting days={s.waiting_days} stale={s.is_stale} /></span>
                        <span className="mt-1.5 block"><CheckBar items={s.checklist} /></span>
                      </button>
                      <span className="text-right font-bold tabular-nums">{won(s.total_amount)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
            <div className="lg:sticky lg:top-4 lg:self-start">
              <div className="rounded-2xl border border-gray-200 bg-white">
                {detail.data ? (
                  <>
                    <div className="flex flex-wrap items-start gap-2 border-b px-5 py-4">
                      <div className="min-w-0 flex-1">
                        <h2 className="truncate text-lg font-bold text-gray-900">{detail.data.vendor_name}</h2>
                        <p className="text-sm text-gray-500">{detail.data.department_name} · {detail.data.requested_by_name} · {detail.data.requested_at?.slice(0, 10)}</p>
                      </div>
                      <span className="text-xl font-bold tabular-nums">{won(detail.data.total_amount)}</span>
                    </div>
                    <div className="max-h-[60vh] overflow-y-auto px-5 py-4"><ClaimDetailBody d={detail.data} /></div>
                    <div className="flex flex-wrap justify-end gap-2 border-t bg-gray-50 px-5 py-3 rounded-b-2xl">
                      <ReviewActions d={detail.data} />
                    </div>
                  </>
                ) : <p className="px-5 py-10 text-center text-sm text-gray-400">불러오는 중…</p>}
              </div>
            </div>
          </div>
        )}
    </div>
  )
}

// ── 관재팀: 접수(부서 미배정) ───────────────────────────────────────────────
function IntakeTab() {
  const q = useQuery({ queryKey: ['wf-intake'], queryFn: () => workflowApi.intake().then(r => r.data.data) })
  const depts = useDepartments()
  if (q.isLoading) return <p className="text-sm text-gray-400">불러오는 중…</p>
  const items = q.data ?? []
  if (!items.length) return <Empty title="부서가 비어 있는 세금계산서가 없습니다" sub="홈택스에서 받는 쪽 이메일로 부서를 못 찾은 건이 여기에 모입니다." />
  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-500">받는 쪽 이메일로 부서를 찾지 못한 세금계산서입니다. 부서를 정하면 그 부서 담당자의 ‘청구할 건’으로 넘어갑니다.</p>
      {items.map(g => <IntakeCard key={g.vendor_id} g={g} depts={depts.data ?? []} />)}
    </div>
  )
}

function IntakeCard({ g, depts }: { g: ClaimGroup; depts: { id: string; name: string }[] }) {
  const qc = useQueryClient()
  const toast = useToast()
  const [dept, setDept] = useState(g.vendor_department_id ?? '')
  const [remember, setRemember] = useState(true)
  const assign = useMutation({
    mutationFn: () => workflowApi.assign({ transaction_ids: g.transactions.map(t => t.id), department_id: dept, remember_vendor: remember }),
    onSuccess: r => { invalidateWorkflow(qc); toast.ok('부서를 배정했습니다', `${g.vendor_name} ${r.data.data.assigned}건 → ${depts.find(d => d.id === dept)?.name}`) },
    onError: e => toast.err('배정 실패', errMsg(e)),
  })
  return (
    <GroupCard g={g} actions={<>
      <select value={dept} onChange={e => setDept(e.target.value)} aria-label="배정할 부서"
        className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs">
        <option value="">부서 선택…</option>
        {depts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
      </select>
      <label className="flex items-center gap-1 text-xs text-gray-500" title="이 공급자의 다음 세금계산서도 이 부서로">
        <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} className="accent-blue-600" /> 기억
      </label>
      <Btn className="!px-3 !py-1.5 text-xs" disabled={!dept || assign.isPending} onClick={() => assign.mutate()}>배정</Btn>
    </>} />
  )
}

// ── 관재팀: 확인 완료 ───────────────────────────────────────────────────────
function ConfirmedTab() {
  const q = useQuery({ queryKey: ['wf-review', 'confirmed'], queryFn: () => workflowApi.review('confirmed').then(r => r.data.data) })
  const [detail, setDetail] = useState<string | null>(null)
  if (q.isLoading) return <p className="text-sm text-gray-400">불러오는 중…</p>
  return (
    <>
      <p className="mb-3 text-sm text-gray-500">확인을 마치고 재무 지급을 기다리는 건입니다 (최근 처리 순). 청구서 발행 전이면 확인을 취소할 수 있습니다.</p>
      <ClaimRows items={q.data ?? []} onOpen={setDetail} empty={<Empty title="확인 완료된 건이 없습니다" />} />
      {detail && <ClaimDetailDrawer id={detail} onClose={() => setDetail(null)} />}
    </>
  )
}
