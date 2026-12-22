/**
 * 선지급 새 요청 알림.
 * - 서버가 "prepay_changed" 신호(내용 없음)를 보내거나 1분이 지나면 /prepay/inbox를 묻는다.
 * - 내 차례가 된 건(관재: 새 요청, 사장님: 승인 요청, 재무: 이체 요청)과
 *   내 요청의 반려·이체 완료를 화면 오른쪽 아래 토스트와 바탕화면 알림으로 띄운다.
 * - 탭 제목 앞에 처리할 건수를 붙여, 다른 탭에 있어도 보이게 한다.
 * finflow 탭이 하나라도 열려 있어야 동작한다(브라우저를 닫으면 알림 없음).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { prepayApi, type PrepayInboxItem } from '../../api/prepay'
import { won } from '../../api/workflow'
import { useAuthStore } from '../../store/authStore'
import { useNotificationStore } from '../../store/notificationStore'

const POLL_MS = 60_000
const supported = () => typeof window !== 'undefined' && 'Notification' in window
const cursorKey = (uid: string) => `prepay-inbox-cursor:${uid}`
const seenKey = (uid: string) => `prepay-inbox-seen:${uid}`

/** 이미 띄운 알림 id(최근 200개). 커서가 10초 겹치므로 같은 건을 두 번 띄우지 않게 거른다. */
function takeUnseen(uid: string, items: PrepayInboxItem[]) {
  let seen: string[] = []
  try { seen = JSON.parse(localStorage.getItem(seenKey(uid)) ?? '[]') } catch { /* 깨진 값은 버린다 */ }
  const fresh = items.filter(i => !seen.includes(i.event_id))
  localStorage.setItem(seenKey(uid), JSON.stringify([...seen, ...fresh.map(i => i.event_id)].slice(-200)))
  return fresh
}

function line(i: PrepayInboxItem) {
  return `${i.urgent ? '[긴급] ' : ''}${i.title || i.request_no} · ${won(i.amount)}`
}

export function PrepayNotifier({ pending }: { pending: number }) {
  const user = useAuthStore(s => s.user)
  const add = useNotificationStore(s => s.add)
  const navigate = useNavigate()
  const busy = useRef(false)

  // 탭 제목: "(3) FinFlow"
  const baseTitle = useRef(document.title.replace(/^\(\d+\)\s*/, ''))
  useEffect(() => {
    document.title = pending > 0 ? `(${pending}) ${baseTitle.current}` : baseTitle.current
  }, [pending])

  const show = useCallback((items: PrepayInboxItem[]) => {
    const open = (i: PrepayInboxItem) => {
      const tab = i.stage === 'returned' || i.stage === 'paid' ? 'mine' : 'todo'
      window.focus()
      navigate(`/prepay?tab=${tab}&id=${i.request_id}`)
    }
    if (items.length > 3) {
      const sum = items.reduce((a, i) => a + i.amount, 0)
      add({ type: 'info', title: `선지급 알림 ${items.length}건`, message: `합계 ${won(sum)} — 선지급 요청 메뉴에서 확인하세요` })
      if (supported() && Notification.permission === 'granted') {
        const n = new Notification(`선지급 알림 ${items.length}건`, { body: `합계 ${won(sum)}`, tag: 'prepay-batch' })
        n.onclick = () => { window.focus(); navigate('/prepay'); n.close() }
      }
      return
    }
    for (const i of items) {
      const title = i.resubmitted ? '다시 올라온 선지급 요청' : i.text
      add({ type: i.stage === 'returned' ? 'warning' : i.urgent ? 'warning' : 'info', title: `${title} ${i.request_no}`, message: line(i) })
      if (supported() && Notification.permission === 'granted') {
        // tag가 같으면 탭을 여러 개 열어 두어도 바탕화면 알림은 한 번만 뜬다
        const n = new Notification(`${title} — ${i.request_no}`, { body: line(i), tag: i.event_id, requireInteraction: i.urgent })
        n.onclick = () => { open(i); n.close() }
      }
    }
  }, [add, navigate])

  const check = useCallback(async () => {
    if (!user || busy.current) return
    busy.current = true
    try {
      const key = cursorKey(user.id)
      const since = localStorage.getItem(key) ?? undefined
      const r = await prepayApi.inbox(since)
      const { cursor, items } = r.data.data
      // 다른 탭이 먼저 가져간 건은 다시 띄우지 않는다
      if (localStorage.getItem(key) !== (since ?? null)) return
      localStorage.setItem(key, cursor)
      const fresh = takeUnseen(user.id, items)
      if (since && fresh.length) show(fresh)
    } catch {
      /* 네트워크 오류는 다음 주기에 다시 */
    } finally {
      busy.current = false
    }
  }, [user, show])

  useEffect(() => {
    check()
    const t = setInterval(check, POLL_MS)
    const onSignal = () => setTimeout(check, 500)   // 저장이 끝난 뒤 묻도록 약간 늦춘다
    window.addEventListener('prepay-changed', onSignal)
    window.addEventListener('focus', check)
    return () => {
      clearInterval(t)
      window.removeEventListener('prepay-changed', onSignal)
      window.removeEventListener('focus', check)
    }
  }, [check])

  return null
}

/** 바탕화면 알림 허용 버튼. 브라우저는 사용자가 누른 뒤에만 허용 창을 띄운다. */
export function NotifyToggle() {
  const [perm, setPerm] = useState<NotificationPermission | 'unsupported'>(
    supported() ? Notification.permission : 'unsupported')
  if (perm === 'unsupported') return null
  if (perm === 'granted') {
    return <span className="rounded-full bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-700">🔔 바탕화면 알림 켜짐</span>
  }
  if (perm === 'denied') {
    return (
      <span className="rounded-full bg-gray-100 px-3 py-1.5 text-xs text-gray-500"
        title="주소창 왼쪽 자물쇠 → 사이트 설정 → 알림을 '허용'으로 바꾸면 켜집니다">
        🔕 알림이 차단됨 — 주소창 자물쇠에서 허용
      </span>
    )
  }
  return (
    <button
      onClick={() => Notification.requestPermission().then(p => {
        setPerm(p)
        if (p === 'granted') new Notification('선지급 알림이 켜졌습니다', { body: '새 요청이 오면 이렇게 알려 드립니다.', tag: 'prepay-test' })
      })}
      className="rounded-full bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-amber-600">
      🔔 바탕화면 알림 켜기
    </button>
  )
}
