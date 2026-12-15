import { useEffect, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { settlementsApi } from '../../api/settlements'
import { STAGE_LABEL, STAGE_STYLE, workflowApi, type CheckItem, type Stage } from '../../api/workflow'
import { useAuthStore } from '../../store/authStore'
import { useNotificationStore } from '../../store/notificationStore'

/** 메뉴·탭 배지용 할 일 개수 — 30초마다 갱신 */
export function useTodoCounts() {
  const user = useAuthStore(s => s.user)
  return useQuery({
    queryKey: ['wf-todo-counts'],
    queryFn: () => workflowApi.todoCounts().then(r => r.data.data),
    enabled: !!user,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  })
}

export function useToast() {
  const add = useNotificationStore(s => s.add)
  return {
    ok: (title: string, message = '') => add({ type: 'success', title, message }),
    err: (title: string, message = '') => add({ type: 'error', title, message }),
  }
}

export function Badge({ n, tone = 'rose' }: { n?: number; tone?: 'rose' | 'gray' | 'white' }) {
  if (!n) return null
  const cls = tone === 'rose' ? 'bg-rose-600 text-white'
    : tone === 'white' ? 'bg-white text-blue-700'
    : 'bg-gray-200 text-gray-600'
  return (
    <span className={`ml-auto min-w-[1.4rem] rounded-full px-1.5 py-0.5 text-center text-[11px] font-bold leading-none ${cls}`}>
      {n > 99 ? '99+' : n}
    </span>
  )
}

export function StagePill({ stage }: { stage: Stage }) {
  return (
    <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-semibold ${STAGE_STYLE[stage] ?? 'bg-gray-100 text-gray-500'}`}>
      {STAGE_LABEL[stage] ?? stage}
    </span>
  )
}

export function Waiting({ days, stale }: { days: number; stale?: boolean }) {
  if (days <= 0) return <span className="text-xs text-gray-400">오늘</span>
  return (
    <span className={`text-xs ${stale ? 'font-semibold text-rose-600' : 'text-gray-400'}`}>
      {days}영업일째{stale ? ' · 지연' : ''}
    </span>
  )
}

const CHECK_BAR: Record<CheckItem['state'], string> = {
  ok: 'bg-emerald-500', warn: 'bg-amber-400', fail: 'bg-rose-500', todo: 'bg-gray-200',
}
const CHECK_ICON: Record<CheckItem['state'], { cls: string; t: string }> = {
  ok: { cls: 'bg-emerald-50 text-emerald-600', t: '✓' },
  warn: { cls: 'bg-amber-50 text-amber-600', t: '!' },
  fail: { cls: 'bg-rose-50 text-rose-600', t: '✕' },
  todo: { cls: 'bg-gray-100 text-gray-400', t: '–' },
}

/** 목록용 체크리스트 미니 막대 (초록=통과, 노랑=주의, 빨강=확인 필요, 회색=미연결) */
export function CheckBar({ items }: { items?: CheckItem[] }) {
  if (!items) return null
  return (
    <div className="flex gap-1" title={items.map(i => `${i.label}: ${i.detail}`).join('\n')}>
      {items.map(i => <span key={i.key} className={`h-1.5 w-6 rounded-full ${CHECK_BAR[i.state]}`} />)}
    </div>
  )
}

export function Checklist({ items }: { items: CheckItem[] }) {
  return (
    <ul className="divide-y divide-gray-100">
      {items.map(i => (
        <li key={i.key} className="flex items-start gap-3 py-2.5">
          <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${CHECK_ICON[i.state].cls}`}>
            {CHECK_ICON[i.state].t}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-gray-800">{i.label}</p>
            <p className="text-xs text-gray-500">{i.detail}</p>
          </div>
          {i.state === 'todo' && <span className="ml-auto rounded-full bg-gray-100 px-2 py-0.5 text-[11px] text-gray-500">예정</span>}
        </li>
      ))}
    </ul>
  )
}

/** 오른쪽에서 열리는 패널 */
export function Drawer({ title, sub, onClose, children, footer, wide }: {
  title: ReactNode; sub?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean
}) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-slate-900/30" onClick={onClose} />
      <aside role="dialog" aria-modal="true"
        className={`relative flex h-full w-full flex-col bg-white shadow-2xl ${wide ? 'max-w-3xl' : 'max-w-xl'}`}>
        <header className="flex items-start gap-3 border-b px-6 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lg font-bold text-gray-900">{title}</h2>
            {sub && <div className="mt-0.5 text-sm text-gray-500">{sub}</div>}
          </div>
          <button onClick={onClose} aria-label="닫기" className="rounded-lg p-2 text-gray-400 hover:bg-gray-100">✕</button>
        </header>
        <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>
        {footer && <footer className="flex flex-wrap items-center justify-end gap-2 border-t bg-gray-50 px-6 py-3">{footer}</footer>}
      </aside>
    </div>
  )
}

export function Btn({ children, onClick, tone = 'primary', disabled, type = 'button', className = '' }: {
  children: ReactNode; onClick?: () => void; tone?: 'primary' | 'ghost' | 'danger' | 'soft'; disabled?: boolean; type?: 'button' | 'submit'; className?: string
}) {
  const cls = {
    primary: 'bg-blue-600 text-white hover:bg-blue-700 shadow-sm',
    ghost: 'border border-gray-200 bg-white text-gray-700 hover:bg-gray-50',
    danger: 'border border-rose-200 bg-white text-rose-600 hover:bg-rose-50',
    soft: 'bg-blue-50 text-blue-700 hover:bg-blue-100',
  }[tone]
  return (
    <button type={type} onClick={onClick} disabled={disabled}
      className={`rounded-xl px-4 py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${cls} ${className}`}>
      {children}
    </button>
  )
}

export function Empty({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="rounded-2xl border border-dashed border-gray-200 bg-white px-6 py-14 text-center">
      <p className="text-base font-semibold text-gray-700">{title}</p>
      {sub && <p className="mt-1 text-sm text-gray-400">{sub}</p>}
    </div>
  )
}

export function fmtSize(n: number) {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

/** 첨부 열기 — 인증 헤더가 필요해 blob 으로 받아 새 탭(미리보기 가능 형식) 또는 저장 */
export async function openAttachment(settlementId: string, att: { id: string; filename: string; content_type?: string | null }) {
  const previewable = /^(image\/|application\/pdf)/.test(att.content_type || '') || /\.(pdf|png|jpe?g|gif|webp)$/i.test(att.filename)
  const res = await settlementsApi.downloadAttachment(settlementId, att.id)
  const blob = res.data as Blob
  const url = URL.createObjectURL(previewable && att.content_type ? new Blob([blob], { type: att.content_type }) : blob)
  if (previewable) {
    window.open(url, '_blank', 'noopener')
  } else {
    const a = document.createElement('a')
    a.href = url
    a.download = att.filename
    a.click()
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

export const ATTACHMENT_KINDS = ['거래명세서', '영수증', '견적서', '계약서', '기타'] as const

/** 파일 끌어다 놓기 + 종류 선택 */
export function FilePicker({ files, onChange }: {
  files: { file: File; kind: string }[]
  onChange: (f: { file: File; kind: string }[]) => void
}) {
  const addFiles = (list: FileList | null) => {
    if (!list) return
    onChange([...files, ...Array.from(list).map(file => ({ file, kind: '거래명세서' }))])
  }
  return (
    <div>
      <label
        onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); addFiles(e.dataTransfer.files) }}
        className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-gray-200 bg-gray-50 px-4 py-6 text-center hover:border-blue-300 hover:bg-blue-50/40"
      >
        <span className="text-sm font-medium text-gray-700">거래명세서·영수증을 끌어다 놓거나 클릭</span>
        <span className="mt-1 text-xs text-gray-400">PDF·이미지·엑셀·한글, 파일당 20MB</span>
        <input type="file" multiple className="hidden" onChange={e => { addFiles(e.target.files); e.target.value = '' }} />
      </label>
      {files.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {files.map((f, i) => (
            <li key={i} className="flex items-center gap-2 rounded-lg border border-gray-100 bg-white px-3 py-2 text-sm">
              <select value={f.kind}
                onChange={e => onChange(files.map((x, j) => j === i ? { ...x, kind: e.target.value } : x))}
                className="rounded-md border border-gray-200 px-1.5 py-1 text-xs">
                {ATTACHMENT_KINDS.map(k => <option key={k}>{k}</option>)}
              </select>
              <span className="min-w-0 flex-1 truncate">{f.file.name}</span>
              <span className="text-xs text-gray-400">{fmtSize(f.file.size)}</span>
              <button onClick={() => onChange(files.filter((_, j) => j !== i))} className="px-1 text-gray-400 hover:text-rose-600" aria-label="빼기">✕</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
