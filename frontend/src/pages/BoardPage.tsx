import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { seesAll } from '../api/auth'
import { departmentsApi } from '../api/departments'
import { errMsg, won, workflowApi, type BoardColumn } from '../api/workflow'
import { useAuthStore } from '../store/authStore'
import { ClaimDetailDrawer } from '../components/workflow/ClaimDetail'
import { Waiting } from '../components/workflow/shared'

const COL_STYLE: Record<BoardColumn['key'], { head: string; dot: string }> = {
  intake: { head: 'text-slate-700', dot: 'bg-slate-400' },
  claim: { head: 'text-blue-700', dot: 'bg-blue-500' },
  review: { head: 'text-amber-700', dot: 'bg-amber-500' },
  finance: { head: 'text-emerald-700', dot: 'bg-emerald-500' },
}

export function BoardPage() {
  const role = useAuthStore(s => s.user?.role)
  const [dept, setDept] = useState('')
  const depts = useQuery({ queryKey: ['departments', 'active'], queryFn: () => departmentsApi.list({ is_active: true }).then(r => r.data.data) })
  const q = useQuery({
    queryKey: ['wf-board', dept],
    queryFn: () => workflowApi.board(dept || undefined).then(r => r.data.data),
    refetchInterval: 60_000,
  })
  const [open, setOpen] = useState<string | null>(null)
  const cols = (q.data?.columns ?? []).filter(c => c.key !== 'intake' || seesAll(role))

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-bold text-gray-900">진행 현황</h1>
          <p className="mt-1 text-sm text-gray-500">
            세금계산서가 지금 어느 단계에 있는지 한눈에 봅니다. 빨간 띠는 {q.data?.stale_days ?? 3}영업일 넘게 한 단계에 머문 건입니다.
          </p>
        </div>
        {seesAll(role) && (
          <select value={dept} onChange={e => setDept(e.target.value)} aria-label="부서"
            className="rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm">
            <option value="">전체 부서</option>
            {(depts.data ?? []).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        )}
      </div>

      {/* 단계 흐름 요약 — 칸 사이 화살표 */}
      <div className="flex flex-wrap items-stretch gap-2">
        {cols.map((c, i) => (
          <div key={c.key} className="flex flex-1 items-center gap-2" style={{ minWidth: 150 }}>
            <div className="flex-1 rounded-2xl border border-gray-200 bg-white px-4 py-3">
              <p className={`flex items-center gap-2 text-sm font-semibold ${COL_STYLE[c.key].head}`}>
                <span className={`h-2 w-2 rounded-full ${COL_STYLE[c.key].dot}`} />{c.label}
              </p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-gray-900">{c.count}<span className="ml-1 text-sm font-medium text-gray-400">건</span></p>
              <p className="text-xs text-gray-500">{won(c.amount)}{c.stale ? <span className="ml-2 font-semibold text-rose-600">지연 {c.stale}</span> : null}</p>
            </div>
            {i < cols.length - 1 && <span className="hidden text-gray-300 sm:block" aria-hidden>→</span>}
          </div>
        ))}
      </div>

      {q.isLoading ? <p className="text-sm text-gray-400">불러오는 중…</p>
        : q.isError ? <p className="text-sm text-rose-600">{errMsg(q.error)}</p>
        : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {cols.map(c => (
              <section key={c.key} className="rounded-2xl bg-slate-100/70 p-3">
                <h2 className={`mb-2 flex items-center justify-between px-1 text-sm font-semibold ${COL_STYLE[c.key].head}`}>
                  {c.label} <span className="text-xs font-normal text-gray-400">{c.hint}</span>
                </h2>
                {c.items.length === 0 && <p className="px-1 py-6 text-center text-xs text-gray-400">없음</p>}
                <ul className="space-y-1.5">
                  {c.items.map((it, i) => {
                    const clickable = it.kind === 'settlement' && it.id
                    const body = (
                      <>
                        <span className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-gray-900">{it.title}</span>
                          <span className="shrink-0 text-sm font-bold tabular-nums">{won(it.amount)}</span>
                        </span>
                        <span className="mt-0.5 flex items-center gap-2 text-xs text-gray-500">
                          <span className="min-w-0 flex-1 truncate">{it.sub} · {it.count}건</span>
                          <Waiting days={it.waiting_days} stale={it.is_stale} />
                        </span>
                      </>
                    )
                    const cls = `block w-full rounded-xl bg-white px-3 py-2 text-left shadow-sm ${it.is_stale ? 'border-l-4 border-l-rose-500' : ''}`
                    return (
                      <li key={`${it.id ?? it.title}-${i}`}>
                        {clickable ? <button className={`${cls} hover:ring-2 hover:ring-blue-100`} onClick={() => setOpen(it.id!)}>{body}</button>
                          : <div className={cls}>{body}</div>}
                      </li>
                    )
                  })}
                </ul>
                {c.count > c.items.length && <p className="mt-2 px-1 text-xs text-gray-400">외 {c.count - c.items.length}건 (오래 기다린 순 상위 {c.items.length}건 표시)</p>}
              </section>
            ))}
          </div>
        )}
      {open && <ClaimDetailDrawer id={open} onClose={() => setOpen(null)} />}
    </div>
  )
}
