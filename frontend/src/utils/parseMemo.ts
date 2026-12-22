/**
 * 쿨메신저 쪽지 형식의 입금 요청을 읽어 입력 칸을 채운다.
 *
 * 예)
 *   물류팀 오키 프린터 드럼 구매 입금 요청드립니다.
 *   구매품 : 정품드럼 1개
 *   입금액 : 245,000원
 *   입금처 : 기업 / 165-129144-04-014 / (주)온유앤커머스
 *   ※ 비고
 *
 * 받는 사람 여러 명("입금액 : 각 8만원씩", 입금처 여러 줄)과
 * 인적사항 줄("이름 / 주민번호 / 주소")도 읽는다. 주소는 읽지 않는다(저장하지 않음).
 */
export type ParsedKind = 'online' | 'vendor' | 'person'

export interface ParsedPayee { holder: string; bank: string; account: string; amount: number; rrn?: string }

export interface ParsedMemo {
  kind: ParsedKind
  title: string
  item_desc: string
  reason: string
  work_date: string | null
  payees: ParsedPayee[]
  found: string[]   // 알아낸 항목 이름 (화면 안내용)
  missing: string[] // 못 찾은 항목
}

const PAY_HOLDER = /(페이|결제|PG|토스|KG|NHN|나이스|이니시스|쿠팡|네이버|지마켓|11번가|카카오|옥션|SSG|다날|KCP)/i
const CORP = /(\(주\)|㈜|주식회사|\(유\)|유한회사|상사|산업|물산|커머스|코리아|컴퍼니|테크|솔루션|센터|기업|협회|조합|스토어|몰)/

/** "245,000원", "8만원", "1,200만 원", "3만5천원", "88000" → 숫자 */
export function parseWon(s: string): number | null {
  const t = s.replace(/[\s,]/g, '')
  const m = t.match(/(?:(\d+(?:\.\d+)?)억)?(?:(\d+(?:\.\d+)?)천만)?(?:(\d+(?:\.\d+)?)만)?(?:(\d+(?:\.\d+)?)천)?(\d+)?원?/)
  if (!m || !m[0] || !/\d/.test(m[0])) return null
  const [, eok, cheonman, man, cheon, rest] = m
  let n = 0
  if (eok) n += parseFloat(eok) * 1e8
  if (cheonman) n += parseFloat(cheonman) * 1e7
  if (man) n += parseFloat(man) * 1e4
  if (cheon) n += parseFloat(cheon) * 1e3
  if (rest) n += parseInt(rest, 10)
  return n > 0 ? Math.round(n) : null
}

const KEY = /^\s*([가-힣 ]{2,8})\s*[:：]\s*(.*)$/
const PERSON_LINE = /^\s*([가-힣]{2,5})\s*\/\s*(\d{6})\s*-?\s*(\d{7})\b/
const PAYEE_KEY = /^\s*(입금처|입금\s*계좌|계좌\s*번호|계좌|송금처|이체처|받는\s*분|받는\s*곳)\s*[:：]?\s*/
const BANKS = /(카카오\s*뱅크|토스\s*뱅크|케이\s*뱅크|국민|KB|기업|IBK|농협|NH|신한|우리|하나|SC\s*제일|제일|씨티|새마을|신협|우체국|수협|산업|부산|대구|경남|광주|전북|제주)(?:은행)?/i
const BANK_NAME: Record<string, string> = { KB: '국민', IBK: '기업', NH: '농협', 'SC제일': 'SC제일' }
// 금액만 있는 줄: "99,000원", "8만원", "금액 150,000원 입금 부탁드립니다"
const MONEY = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?\s*[억만천]|\d{4,})\s*원/
// 인사·요청 문구만 있는 줄은 버린다
const FILLER = /^(입금|송금|이체|지급|결제|처리)?\s*(요청|부탁)\s*(드립니다|드려요|합니다|바랍니다)?\.?$|^(감사합니다|확인\s*부탁드립니다|잘\s*부탁드립니다)\.?$/

/**
 * 한 줄에서 은행·계좌·예금주를 찾는다. 순서·구분자와 상관없이 읽는다.
 *   "기업 / 165-000000-00-000 / (주)○○"   "우리은행 1005000000000 / 예금주 : 홍길동(상호)"
 *   "국민 123-45-678901 홍길동"             "예금주 홍길동, 신한 110-000-000000"
 */
function extractPayee(raw: string): ParsedPayee | null {
  const line = raw.replace(PAYEE_KEY, '')
  const bankM = line.match(BANKS)
  const accM = line.match(/(\d[\d\- ]{6,}\d)/)
  if (!bankM || !accM || accM[1].replace(/\D/g, '').length < 8) return null
  let bank = bankM[1].replace(/\s/g, '')
  bank = BANK_NAME[bank.toUpperCase()] ?? bank
  const account = accM[1].replace(/\s/g, '')
  let holder = ''
  const hk = line.match(/예금주\s*[:：]?\s*([^/,]+)/)
  if (hk) holder = hk[1]
  else {
    holder = line.replace(bankM[0], ' ').replace(accM[1], ' ').replace(/[/,|·]/g, ' ')
  }
  holder = holder.replace(new RegExp(MONEY.source, 'g'), ' ').replace(/예금주|[:：]/g, ' ').replace(/\s+/g, ' ').trim()
  return { bank, account, holder, amount: 0 }
}

function guessDate(text: string): string | null {
  // '12/19' 또는 '12월 19일'만 날짜로 본다 ('3.3kg' 같은 숫자는 제외)
  const m = text.match(/(?:^|[^\d.])(\d{1,2})\s*(?:\/|월\s*)(\d{1,2})(?![\d.])/)
  if (!m) return null
  const mo = +m[1], d = +m[2]
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const now = new Date()
  const y = mo > now.getMonth() + 1 ? now.getFullYear() - 1 : now.getFullYear()
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

export function parseMemo(text: string): ParsedMemo {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const found: string[] = []
  let title = ''
  let item = ''
  const notes: string[] = []
  let amountText = ''
  const payees: ParsedPayee[] = []
  const persons: Record<string, string> = {}
  let inPayees = false

  for (const [i, line] of lines.entries()) {
    const person = line.match(PERSON_LINE)
    if (person) { persons[person[1]] = `${person[2]}-${person[3]}`; inPayees = false; continue }
    const kv = line.match(KEY)
    const pe = (inPayees || PAYEE_KEY.test(line) || !kv) ? extractPayee(line) : null
    if (pe) {
      payees.push(pe)
      inPayees = true
      // 같은 줄에 금액이 붙어 있으면 그것도 읽는다 ("… / 50,000원")
      const mm = line.replace(pe.account, '').match(MONEY)
      if (mm && !amountText) amountText = mm[0]
      continue
    }
    inPayees = false
    if (kv) {
      const [, k, v] = kv
      const key = k.replace(/\s/g, '')
      if (/^(구매품|사용내역|품목|내역|사용처|구매내역|작업내용)$/.test(key)) { item = item ? `${item} / ${v}` : v; continue }
      if (/^(입금액|금액|결제금액|청구금액)$/.test(key)) { amountText = v; continue }
      if (PAYEE_KEY.test(k + ':')) { inPayees = true; continue }
      if (/^인적사항$/.test(key)) continue
    }
    if (FILLER.test(line.replace(/\s+/g, ' '))) continue
    if (!amountText && i > 0 && MONEY.test(line) && line.replace(MONEY, '').replace(/[^가-힣A-Za-z]/g, '').length <= 12) {
      amountText = line.match(MONEY)![0]
      continue
    }
    if (/^※/.test(line)) {
      if (/인적사항/.test(line)) continue
      notes.push(line.replace(/^※\s*/, ''))
      continue
    }
    if (!title) {
      // 첫 줄: "○○ 입금 요청드립니다. (12/19, …)" → 제목 + 괄호는 비고
      let tl = line
      const tm = tl.match(MONEY)
      if (tm && !amountText) { amountText = tm[0]; tl = tl.replace(tm[0], ' ') }
      const paren = tl.match(/\(([^)]*)\)\s*$/)
      title = tl.replace(/\s+/g, ' ').replace(/\(([^)]*)\)\s*$/, '')
        .replace(/\s*(입금|구매|결제|지급|송금|이체)?\s*요청\s*(드립니다|합니다|드려요|바랍니다)?\.?\s*$/, '')
        .replace(/\s*(입니다|이에요|예요|임)\.?\s*$/, '')
        .replace(/[.。]\s*$/, '')
        .trim()
      if (paren) notes.unshift(paren[1])
      continue
    }
    notes.push(line)
  }

  // 사용내역 줄이 없으면 첫 줄 괄호 내용(작업 설명)을 사용내역으로
  if (!item && notes.length && /\(/.test(lines[0] ?? '')) item = notes.shift()!

  // 금액: "각 8만원씩 (총 24만원)" / "245,000원"
  if (amountText) {
    const each = amountText.match(/각\s*([^\s(]+)/)
    const total = amountText.match(/총\s*([^\s)]+)/)
    const eachN = each ? parseWon(each[1]) : null
    const totalN = total ? parseWon(total[1]) : parseWon(amountText.replace(/\(.*\)/, ''))
    if (payees.length > 1 && eachN) payees.forEach(p => { p.amount = eachN })
    else if (payees.length === 1 && (totalN || eachN)) payees[0].amount = (totalN || eachN)!
    else if (payees.length > 1 && totalN && totalN % payees.length === 0) payees.forEach(p => { p.amount = totalN / payees.length })
    found.push('입금액')
  }
  Object.entries(persons).forEach(([name, rrn]) => {
    const p = payees.find(x => x.holder.replace(/\s/g, '') === name)
    if (p) p.rrn = rrn
  })

  const holders = payees.map(p => p.holder)
  let kind: ParsedKind = 'vendor'
  if (holders.some(h => PAY_HOLDER.test(h))) kind = 'online'
  else if (Object.keys(persons).length) kind = 'person'
  else if (/업체|회사|상사|대행|센터|구매|구입/.test(title) || holders.some(h => CORP.test(h) || /\(.+\)/.test(h))) kind = 'vendor'
  else if (holders.length && holders.every(h => /^[가-힣]{2,4}$/.test(h))) kind = 'person'

  if (title) found.push('제목')
  if (item) found.push('구매품·사용내역')
  if (payees.length) found.push(`입금처 ${payees.length}곳`)
  if (Object.keys(persons).length) found.push(`인적사항 ${Object.keys(persons).length}명`)
  const missing: string[] = []
  if (!title) missing.push('제목')
  if (!payees.length) missing.push('입금처(은행 / 계좌 / 예금주)')
  if (payees.some(p => !p.amount)) missing.push('사람별 금액')
  const work_date = guessDate([title, item, ...notes].join(' '))

  return { kind, title, item_desc: item, reason: notes.join('\n'), work_date, payees, found, missing }
}
