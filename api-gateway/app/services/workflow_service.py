"""결재 흐름: 접수 → 부서 청구 → 관재 확인 → (재무 지급) → 완료.

'청구 건' = 정산(Settlement). 사용자에게 보이는 상태는 settlements.stage 하나뿐이다.

    (정산에 안 묶인 거래)  부서 차례 — '청구할 건'
    requested            관재팀 차례 — 확인 대기
    returned             부서 차례 — 반려됨(거래는 묶인 채, 고쳐서 다시 청구)
    confirmed            관재 확인완료 → 재무 지급 대기 (status=approved)
    paid                 지급 완료
    cancelled            취소(기존 정산관리 '반려') — 거래는 미정산으로 풀림

기존 settlements.status 와의 대응: requested/returned=pending, confirmed=approved, paid=paid, cancelled=rejected.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from typing import Iterable, Optional

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.account import Department
from app.models.attachment import SettlementAttachment
from app.models.settlement import Settlement, SettlementStatus
from app.models.transaction import Transaction, TransactionStatus
from app.models.user import User, UserRole
from app.models.vendor import Vendor
from app.models.workflow import DepartmentAssignee, SettlementEvent

REQUESTED, RETURNED, CONFIRMED, PAID, CANCELLED = "requested", "returned", "confirmed", "paid", "cancelled"
STAGE_LABEL = {
    REQUESTED: "관재 확인 대기",
    RETURNED: "반려",
    CONFIRMED: "확인 완료",
    PAID: "지급 완료",
    CANCELLED: "취소",
}
STALE_BUSINESS_DAYS = 3  # 한 단계에 이보다 오래 머물면 '지연'


def now_naive() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def is_reviewer(user: User) -> bool:
    return user.role in (UserRole.admin, UserRole.reviewer)


def record_event(db: AsyncSession, settlement_id: str, from_stage: Optional[str], to_stage: str,
                 actor_id: Optional[str], memo: Optional[str] = None) -> None:
    db.add(SettlementEvent(
        settlement_id=str(settlement_id), from_stage=from_stage, to_stage=to_stage,
        actor_id=actor_id, memo=(memo or None),
    ))


def business_days_since(d: Optional[datetime | date]) -> int:
    """d 다음 날부터 오늘까지의 평일 수 (공휴일은 무시)."""
    if d is None:
        return 0
    start = d.date() if isinstance(d, datetime) else d
    today = (datetime.now(timezone.utc) + timedelta(hours=9)).date()  # KST
    if start >= today:
        return 0
    n, cur = 0, start
    while cur < today:
        cur += timedelta(days=1)
        if cur.weekday() < 5:
            n += 1
    return n


async def claim_department_ids(db: AsyncSession, user: User) -> set[str]:
    """이 사용자가 '청구 담당'인 부서들 = 지정된 담당 부서 ∪ 본인 소속 부서."""
    r = await db.execute(select(DepartmentAssignee.department_id).where(DepartmentAssignee.user_id == user.id))
    ids = {d for (d,) in r.all()}
    if user.department_id:
        ids.add(user.department_id)
    return ids


async def can_access_department(db: AsyncSession, user: User, department_id: Optional[str]) -> bool:
    from app.services.auth_service import sees_all
    if sees_all(user):
        return True
    if not department_id:
        return False
    return department_id in await claim_department_ids(db, user)


async def matched_map(db: AsyncSession) -> dict[str, tuple[str, str]]:
    """거래 id → (정산 id, 단계). 취소된 정산은 제외(거래가 풀린 상태)."""
    r = await db.execute(
        select(Settlement.id, Settlement.stage, Settlement.matched_transactions)
        .where(Settlement.status != SettlementStatus.rejected)
    )
    out: dict[str, tuple[str, str]] = {}
    for sid, stage, ids in r.all():
        for tid in ids or []:
            out[str(tid)] = (sid, stage or REQUESTED)
    return out


async def name_maps(db: AsyncSession) -> tuple[dict[str, str], dict[str, str], dict[str, str]]:
    depts = {d.id: d.name for d in (await db.execute(select(Department))).scalars().all()}
    vendors = {vid: vname for vid, vname in (await db.execute(select(Vendor.id, Vendor.name))).all()}
    users = {uid: (uname or email) for uid, uname, email in (await db.execute(select(User.id, User.name, User.email))).all()}
    return depts, vendors, users


def tx_dict(t: Transaction) -> dict:
    return {
        "id": t.id,
        "transaction_date": t.transaction_date.isoformat(),
        "description": t.description,
        "external_id": t.external_id,
        "amount": float(t.amount),
        "supply_amount": float(t.supply_amount) if t.supply_amount is not None else None,
        "tax_amount": float(t.tax_amount) if t.tax_amount is not None else None,
        "created_at": t.created_at.isoformat() if t.created_at else None,
    }


async def unclaimed_groups(db: AsyncSession, department_ids: Optional[Iterable[str]], unassigned: bool = False) -> list[dict]:
    """정산에 안 묶인(사전입금 제외) 거래를 (부서, 공급자)별로 묶는다.

    department_ids=None 이면 전 부서. unassigned=True 면 부서 미배정만.
    """
    q = select(Transaction).where(
        Transaction.is_prepaid.is_(False),
        Transaction.status != TransactionStatus.rejected,
        Transaction.vendor_id.isnot(None),
    )
    if unassigned:
        q = q.where(Transaction.department_id.is_(None))
    elif department_ids is not None:
        ids = list(department_ids)
        if not ids:
            return []
        q = q.where(Transaction.department_id.in_(ids))
    else:
        q = q.where(Transaction.department_id.isnot(None))
    matched = await matched_map(db)
    txs = [t for t in (await db.execute(q.order_by(Transaction.transaction_date))).scalars().all() if t.id not in matched]
    depts, vendors, _ = await name_maps(db)
    groups: dict[tuple, dict] = {}
    for t in txs:
        key = (t.department_id, t.vendor_id)
        g = groups.get(key)
        if g is None:
            g = groups[key] = {
                "department_id": t.department_id,
                "department_name": depts.get(t.department_id) if t.department_id else None,
                "vendor_id": t.vendor_id,
                "vendor_name": vendors.get(t.vendor_id, "-"),
                "count": 0, "total_amount": 0.0,
                "earliest_date": None, "latest_date": None, "first_seen": None,
                "transactions": [],
            }
        g["count"] += 1
        g["total_amount"] += float(t.amount)
        d = t.transaction_date
        g["earliest_date"] = d if g["earliest_date"] is None or d < g["earliest_date"] else g["earliest_date"]
        g["latest_date"] = d if g["latest_date"] is None or d > g["latest_date"] else g["latest_date"]
        c = t.created_at
        if c and (g["first_seen"] is None or c < g["first_seen"]):
            g["first_seen"] = c
        g["transactions"].append(tx_dict(t))
    items = sorted(groups.values(), key=lambda g: g["latest_date"], reverse=True)
    for g in items:
        g["waiting_days"] = business_days_since(g["first_seen"])
        g["earliest_date"] = g["earliest_date"].isoformat()
        g["latest_date"] = g["latest_date"].isoformat()
        g["first_seen"] = g["first_seen"].isoformat() if g["first_seen"] else None
        g["total_amount"] = round(g["total_amount"], 2)
    return items


def build_checklist(s: Settlement, txs: list[Transaction], att_count: int) -> list[dict]:
    total = float(s.total_amount or 0)
    items: list[dict] = []
    # 1) 청구금액(거래명세서) ↔ 세금계산서 합계
    if s.claimed_amount is None:
        items.append({"key": "amount", "label": "청구금액 대조", "state": "warn",
                      "detail": "부서가 청구금액을 입력하지 않았습니다"})
    else:
        diff = float(s.claimed_amount) - total
        if abs(diff) < 1:
            items.append({"key": "amount", "label": "청구금액 일치", "state": "ok",
                          "detail": f"청구 ₩{float(s.claimed_amount):,.0f} = 세금계산서 ₩{total:,.0f}"})
        else:
            items.append({"key": "amount", "label": "청구금액 불일치", "state": "fail",
                          "detail": f"청구 ₩{float(s.claimed_amount):,.0f} / 세금계산서 ₩{total:,.0f} (차이 ₩{diff:+,.0f})"})
    # 2) 세금계산서 자체 정합성: 승인번호 존재 + 공급가액+세액=합계
    no_id = [t for t in txs if not (t.external_id or "").strip()]
    bad_sum = [t for t in txs if t.supply_amount is not None and t.tax_amount is not None
               and abs(float(t.supply_amount) + float(t.tax_amount) - float(t.amount)) >= 1]
    if not txs:
        items.append({"key": "tax", "label": "세금계산서", "state": "fail", "detail": "묶인 세금계산서가 없습니다"})
    elif no_id or bad_sum:
        parts = []
        if no_id:
            parts.append(f"승인번호 없음 {len(no_id)}건")
        if bad_sum:
            parts.append(f"공급가액+세액≠합계 {len(bad_sum)}건")
        items.append({"key": "tax", "label": "세금계산서 확인 필요", "state": "warn", "detail": ", ".join(parts)})
    else:
        items.append({"key": "tax", "label": "세금계산서 정상", "state": "ok",
                      "detail": f"{len(txs)}건 · 합계 ₩{total:,.0f}"})
    # 3) 증빙
    if att_count > 0:
        items.append({"key": "evidence", "label": "증빙 첨부", "state": "ok", "detail": f"{att_count}개 파일"})
    else:
        items.append({"key": "evidence", "label": "증빙 없음", "state": "fail", "detail": "거래명세서 등 첨부가 없습니다"})
    # 4) 발주서 대조 — materialerp 연동 예정
    items.append({"key": "po", "label": "발주서 대조", "state": "todo", "detail": "materialerp 연동 예정"})
    return items


async def summarize(db: AsyncSession, settlements: list[Settlement], with_checklist: bool = True,
                    with_transactions: bool = False) -> list[dict]:
    if not settlements:
        return []
    depts, vendors, users = await name_maps(db)
    sids = [s.id for s in settlements]
    att_counts = dict((await db.execute(
        select(SettlementAttachment.settlement_id, func.count())
        .where(SettlementAttachment.settlement_id.in_(sids))
        .group_by(SettlementAttachment.settlement_id)
    )).all())
    all_tx_ids = {str(t) for s in settlements for t in (s.matched_transactions or [])}
    tx_by_id: dict[str, Transaction] = {}
    if all_tx_ids and (with_checklist or with_transactions):
        for t in (await db.execute(select(Transaction).where(Transaction.id.in_(list(all_tx_ids))))).scalars().all():
            tx_by_id[t.id] = t
    out = []
    for s in settlements:
        txs = [tx_by_id[str(t)] for t in (s.matched_transactions or []) if str(t) in tx_by_id]
        stage = s.stage or REQUESTED
        since = {REQUESTED: s.requested_at or s.created_at, RETURNED: s.reviewed_at or s.updated_at,
                 CONFIRMED: s.reviewed_at or s.approved_at or s.updated_at}.get(stage, s.updated_at)
        waiting = business_days_since(since) if stage in (REQUESTED, RETURNED, CONFIRMED) else 0
        d = {
            "id": s.id,
            "settlement_no": s.settlement_no,
            "stage": stage,
            "stage_label": STAGE_LABEL.get(stage, stage),
            "vendor_id": s.vendor_id,
            "vendor_name": vendors.get(s.vendor_id, "-"),
            "department_id": s.department_id,
            "department_name": depts.get(s.department_id) if s.department_id else None,
            "total_amount": float(s.total_amount or 0),
            "claimed_amount": float(s.claimed_amount) if s.claimed_amount is not None else None,
            "tx_count": len(s.matched_transactions or []),
            "period_start": s.period_start.isoformat() if s.period_start else None,
            "period_end": s.period_end.isoformat() if s.period_end else None,
            "requested_at": s.requested_at.isoformat() if s.requested_at else None,
            "requested_by_name": users.get(s.requested_by) if s.requested_by else None,
            "reviewed_at": s.reviewed_at.isoformat() if s.reviewed_at else None,
            "reviewer_name": users.get(s.reviewer_id) if s.reviewer_id else None,
            "return_reason": s.return_reason,
            "request_note": s.request_note,
            "attachment_count": int(att_counts.get(s.id, 0)),
            "invoice_id": s.invoice_id,
            "waiting_days": waiting,
            # 지연 표시는 사람이 처리해야 하는 단계(관재 확인 대기·반려)만 — 재무 지급은 아직 미연결
            "is_stale": stage in (REQUESTED, RETURNED) and waiting > STALE_BUSINESS_DAYS,
        }
        if with_checklist:
            d["checklist"] = build_checklist(s, txs, d["attachment_count"])
        if with_transactions:
            d["transactions"] = sorted((tx_dict(t) for t in txs), key=lambda x: x["transaction_date"])
        out.append(d)
    return out
