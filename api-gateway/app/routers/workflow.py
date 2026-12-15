"""결재 흐름 API — '할 일' 화면, 단계 배지, 관재 확인함, 진행 현황.

단계 정의는 app.services.workflow_service 참고.
"""
from __future__ import annotations

import shutil
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.models.account import Department
from app.models.attachment import SettlementAttachment
from app.models.settlement import Settlement, SettlementStatus
from app.models.transaction import Transaction, TransactionStatus
from app.models.user import User
from app.models.vendor import Vendor
from app.models.workflow import SettlementEvent
from app.schemas.common import ApiResponse
from app.services.auth_service import current_user, require_reviewer, sees_all
from app.services import workflow_service as wf

router = APIRouter()


# ── 스키마 ───────────────────────────────────────────────────────────────────
class ClaimCreate(BaseModel):
    vendor_id: str
    transaction_ids: list[str] = Field(min_length=1)
    claimed_amount: Optional[float] = None
    note: Optional[str] = None


class ClaimResubmit(BaseModel):
    transaction_ids: Optional[list[str]] = None
    claimed_amount: Optional[float] = None
    note: Optional[str] = None


class ConfirmBody(BaseModel):
    settlement_ids: list[str] = Field(min_length=1)
    note: Optional[str] = None


class ReturnBody(BaseModel):
    reason: str = Field(min_length=1, max_length=1000)


class IntakeAssign(BaseModel):
    transaction_ids: list[str] = Field(min_length=1)
    department_id: str
    remember_vendor: bool = False


# ── 공통 ─────────────────────────────────────────────────────────────────────
async def _load(db: AsyncSession, settlement_id: str, user: User) -> Settlement:
    s = (await db.execute(select(Settlement).where(Settlement.id == settlement_id))).scalar_one_or_none()
    if not s:
        raise HTTPException(404, "청구 건을 찾을 수 없습니다.")
    if not await wf.can_access_department(db, user, s.department_id):
        raise HTTPException(403, "다른 부서의 청구 건입니다.")
    return s


async def _validate_txs(db: AsyncSession, ids: list[str], vendor_id: str,
                        allowed_in_settlement: Optional[str] = None) -> list[Transaction]:
    """청구에 넣을 거래 검증: 존재, 같은 공급자, 같은 부서(미배정 불가), 사전입금·반려 아님, 다른 청구에 안 묶임."""
    ids = list(dict.fromkeys(str(i) for i in ids))
    txs = (await db.execute(select(Transaction).where(Transaction.id.in_(ids)))).scalars().all()
    if len(txs) != len(ids):
        raise HTTPException(404, "선택한 거래 중 찾을 수 없는 건이 있습니다.")
    matched = await wf.matched_map(db)
    dept_ids = {t.department_id for t in txs}
    if None in dept_ids:
        raise HTTPException(409, "부서가 배정되지 않은 거래가 있습니다. 관재팀 접수에서 먼저 배정해야 합니다.")
    if len(dept_ids) != 1:
        raise HTTPException(409, "한 번에 한 부서의 거래만 청구할 수 있습니다.")
    for t in txs:
        if t.vendor_id != vendor_id:
            raise HTTPException(409, "공급자가 다른 거래가 섞여 있습니다.")
        if t.is_prepaid:
            raise HTTPException(409, "사전입금 거래는 청구할 수 없습니다.")
        if t.status == TransactionStatus.rejected:
            raise HTTPException(409, "반려된 거래가 포함되어 있습니다.")
        m = matched.get(t.id)
        if m and m[0] != allowed_in_settlement:
            raise HTTPException(409, "이미 다른 청구에 포함된 거래가 있습니다. 새로고침 후 다시 시도하세요.")
    return list(txs)


def _apply_txs(s: Settlement, txs: list[Transaction]) -> None:
    dates = [t.transaction_date for t in txs]
    s.matched_transactions = [t.id for t in txs]
    s.total_amount = round(sum(float(t.amount) for t in txs), 2)
    s.period_start, s.period_end = min(dates), max(dates)


# ── 배지 ─────────────────────────────────────────────────────────────────────
@router.get("/todo-counts", response_model=ApiResponse[dict])
async def todo_counts(db: AsyncSession = Depends(get_db), user: User = Depends(current_user)):
    """메뉴·탭 배지. total = 이 사용자가 지금 처리해야 할 묶음 수."""
    my_depts = await wf.claim_department_ids(db, user)
    groups = await wf.unclaimed_groups(db, my_depts)
    stage_rows = (await db.execute(
        select(Settlement.stage, Settlement.department_id)
        .where(Settlement.stage.in_([wf.REQUESTED, wf.RETURNED, wf.CONFIRMED]))
    )).all()
    returned = sum(1 for st, d in stage_rows if st == wf.RETURNED and d in my_depts)
    mine_in_review = sum(1 for st, d in stage_rows if st == wf.REQUESTED and d in my_depts)
    out = {
        "claim": len(groups),
        "claim_tx": sum(g["count"] for g in groups),
        "returned": returned,
        "in_review": mine_in_review,
        "review": 0,
        "intake": 0,
        "is_reviewer": wf.is_reviewer(user),
        "claim_departments": sorted(my_depts),
    }
    if wf.is_reviewer(user):
        out["review"] = sum(1 for st, _ in stage_rows if st == wf.REQUESTED)
        out["intake"] = len(await wf.unclaimed_groups(db, None, unassigned=True))
    out["total"] = out["claim"] + out["returned"] + out["review"] + out["intake"]
    return ApiResponse(success=True, data=out)


# ── 부서 담당자: 청구 ────────────────────────────────────────────────────────
@router.get("/claims", response_model=ApiResponse[dict])
async def my_claims(
    department_id: Optional[str] = None,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(current_user),
):
    """부서 담당자의 할 일: 청구할 건(공급자별 묶음), 반려됨, 청구한 건(진행 중 + 최근 완료)."""
    my_depts = await wf.claim_department_ids(db, user)
    if department_id:
        if department_id not in my_depts and not sees_all(user):
            raise HTTPException(403, "담당 부서가 아닙니다.")
        my_depts = {department_id}
    depts, _, _ = await wf.name_maps(db)
    groups = await wf.unclaimed_groups(db, my_depts)
    rows = (await db.execute(
        select(Settlement).where(
            Settlement.department_id.in_(list(my_depts) or ["-"]),
            Settlement.stage.in_([wf.REQUESTED, wf.RETURNED, wf.CONFIRMED, wf.PAID]),
        ).order_by(Settlement.updated_at.desc())
    )).scalars().all()
    returned = [s for s in rows if s.stage == wf.RETURNED]
    # 청구한 건: 확인 대기 전부 + 확인/지급은 최근 60일 요청분만
    cutoff = datetime.now(timezone.utc).replace(tzinfo=None).timestamp() - 60 * 86400
    sent = [s for s in rows if s.stage == wf.REQUESTED or (
        s.stage in (wf.CONFIRMED, wf.PAID) and s.requested_by and s.requested_at
        and s.requested_at.timestamp() >= cutoff)]
    return ApiResponse(success=True, data={
        "departments": [{"id": d, "name": depts.get(d, "-")} for d in sorted(my_depts, key=lambda x: depts.get(x, ""))],
        "groups": groups,
        "returned": await wf.summarize(db, returned, with_transactions=True),
        "sent": await wf.summarize(db, sent[:100]),
    })


@router.post("/claims", response_model=ApiResponse[dict], status_code=201)
async def create_claim(body: ClaimCreate, db: AsyncSession = Depends(get_db), user: User = Depends(current_user)):
    txs = await _validate_txs(db, body.transaction_ids, body.vendor_id)
    dept_id = txs[0].department_id
    if not await wf.can_access_department(db, user, dept_id):
        raise HTTPException(403, "담당 부서의 거래만 청구할 수 있습니다.")
    now = wf.now_naive()
    s = Settlement(
        settlement_no=f"CLM-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S%f')}-{uuid.uuid4().hex[:4].upper()}",
        vendor_id=body.vendor_id,
        department_id=dept_id,
        status=SettlementStatus.pending,
        stage=wf.REQUESTED,
        requested_by=user.id,
        requested_at=now,
        claimed_amount=body.claimed_amount,
        request_note=(body.note or None),
        period_start=now.date(), period_end=now.date(), total_amount=0,
    )
    _apply_txs(s, txs)
    db.add(s)
    await db.flush()
    wf.record_event(db, s.id, None, wf.REQUESTED, user.id, body.note)
    await db.commit()
    await db.refresh(s)
    return ApiResponse(success=True, data=(await wf.summarize(db, [s]))[0])


@router.post("/claims/{settlement_id}/resubmit", response_model=ApiResponse[dict])
async def resubmit_claim(settlement_id: str, body: ClaimResubmit,
                         db: AsyncSession = Depends(get_db), user: User = Depends(current_user)):
    """반려된 건을 고쳐서 다시 청구 (같은 건 유지 — 첨부·이력이 이어진다)."""
    s = await _load(db, settlement_id, user)
    if s.stage != wf.RETURNED:
        raise HTTPException(409, "반려된 건만 다시 청구할 수 있습니다.")
    if body.transaction_ids is not None:
        txs = await _validate_txs(db, body.transaction_ids, s.vendor_id, allowed_in_settlement=s.id)
        if txs[0].department_id != s.department_id:
            raise HTTPException(409, "같은 부서의 거래만 넣을 수 있습니다.")
        _apply_txs(s, txs)
    if body.claimed_amount is not None:
        s.claimed_amount = body.claimed_amount
    if body.note is not None:
        s.request_note = body.note or None
    prev_reason = s.return_reason
    s.stage = wf.REQUESTED
    s.status = SettlementStatus.pending
    s.requested_by = user.id
    s.requested_at = wf.now_naive()
    s.return_reason = None
    memo = body.note or ""
    if prev_reason:
        memo = (memo + f" (이전 반려 사유: {prev_reason})").strip()
    wf.record_event(db, s.id, wf.RETURNED, wf.REQUESTED, user.id, memo)
    await db.commit()
    await db.refresh(s)
    return ApiResponse(success=True, data=(await wf.summarize(db, [s]))[0])


@router.post("/claims/{settlement_id}/withdraw", response_model=ApiResponse[dict])
async def withdraw_claim(settlement_id: str, db: AsyncSession = Depends(get_db), user: User = Depends(current_user)):
    """청구 철회 — 건을 지우고 거래를 '청구할 건'으로 되돌린다. 확인 전(대기·반려)만 가능."""
    s = await _load(db, settlement_id, user)
    if s.stage not in (wf.REQUESTED, wf.RETURNED) or s.invoice_id:
        raise HTTPException(409, "관재 확인 전인 건만 철회할 수 있습니다.")
    from app.routers.settlements import ATTACHMENT_ROOT
    sid = s.id
    await db.delete(s)
    await db.commit()
    shutil.rmtree(ATTACHMENT_ROOT / sid, ignore_errors=True)
    return ApiResponse(success=True, data={"id": sid})


# ── 공통 상세 ────────────────────────────────────────────────────────────────
@router.get("/settlements/{settlement_id}", response_model=ApiResponse[dict])
async def claim_detail(settlement_id: str, db: AsyncSession = Depends(get_db), user: User = Depends(current_user)):
    s = await _load(db, settlement_id, user)
    data = (await wf.summarize(db, [s], with_transactions=True))[0]
    atts = (await db.execute(
        select(SettlementAttachment).where(SettlementAttachment.settlement_id == s.id)
        .order_by(SettlementAttachment.uploaded_at)
    )).scalars().all()
    _, _, users = await wf.name_maps(db)
    data["attachments"] = [{
        "id": a.id, "filename": a.filename, "kind": a.kind, "file_size": a.file_size,
        "content_type": a.content_type,
        "uploaded_at": a.uploaded_at.isoformat() if a.uploaded_at else None,
        "uploaded_by_name": users.get(a.uploaded_by) if a.uploaded_by else None,
    } for a in atts]
    evs = (await db.execute(
        select(SettlementEvent).where(SettlementEvent.settlement_id == s.id).order_by(SettlementEvent.created_at)
    )).scalars().all()
    data["events"] = [{
        "from_stage": e.from_stage, "to_stage": e.to_stage,
        "to_label": wf.STAGE_LABEL.get(e.to_stage, e.to_stage),
        "actor_name": users.get(e.actor_id) if e.actor_id else None,
        "memo": e.memo, "created_at": e.created_at.isoformat() if e.created_at else None,
    } for e in evs]
    return ApiResponse(success=True, data=data)


# ── 관재팀: 확인함 ───────────────────────────────────────────────────────────
@router.get("/review", response_model=ApiResponse[list[dict]])
async def review_list(
    stage: str = Query(wf.REQUESTED, pattern="^(requested|returned|confirmed)$"),
    department_id: Optional[str] = None,
    limit: int = Query(200, ge=1, le=500),
    db: AsyncSession = Depends(get_db),
    _u: User = Depends(require_reviewer),
):
    q = select(Settlement).where(Settlement.stage == stage)
    if department_id:
        q = q.where(Settlement.department_id == department_id)
    # 확인 대기는 오래된 것부터(먼저 온 건 먼저), 나머지는 최근 처리 순
    q = q.order_by(Settlement.requested_at.asc().nullsfirst()) if stage == wf.REQUESTED else \
        q.order_by(Settlement.reviewed_at.desc().nullslast(), Settlement.updated_at.desc())
    rows = (await db.execute(q.limit(limit))).scalars().all()
    return ApiResponse(success=True, data=await wf.summarize(db, list(rows)))


@router.post("/review/confirm", response_model=ApiResponse[dict])
async def review_confirm(body: ConfirmBody, db: AsyncSession = Depends(get_db), user: User = Depends(require_reviewer)):
    rows = (await db.execute(select(Settlement).where(Settlement.id.in_(body.settlement_ids)))).scalars().all()
    now = wf.now_naive()
    done, skipped = [], []
    for s in rows:
        if s.stage != wf.REQUESTED:
            skipped.append(s.id)
            continue
        s.stage = wf.CONFIRMED
        s.status = SettlementStatus.approved
        s.approved_at = now
        s.reviewed_at = now
        s.reviewer_id = user.id
        s.return_reason = None
        wf.record_event(db, s.id, wf.REQUESTED, wf.CONFIRMED, user.id, body.note)
        done.append(s.id)
    await db.commit()
    return ApiResponse(success=True, data={"confirmed": len(done), "skipped": len(skipped)})


@router.post("/review/{settlement_id}/return", response_model=ApiResponse[dict])
async def review_return(settlement_id: str, body: ReturnBody,
                        db: AsyncSession = Depends(get_db), user: User = Depends(require_reviewer)):
    s = await _load(db, settlement_id, user)
    if s.stage != wf.REQUESTED:
        raise HTTPException(409, "확인 대기 중인 건만 반려할 수 있습니다.")
    s.stage = wf.RETURNED
    s.status = SettlementStatus.pending
    s.return_reason = body.reason.strip()
    s.reviewer_id = user.id
    s.reviewed_at = wf.now_naive()
    wf.record_event(db, s.id, wf.REQUESTED, wf.RETURNED, user.id, s.return_reason)
    await db.commit()
    await db.refresh(s)
    return ApiResponse(success=True, data=(await wf.summarize(db, [s]))[0])


@router.post("/review/{settlement_id}/reopen", response_model=ApiResponse[dict])
async def review_reopen(settlement_id: str, db: AsyncSession = Depends(get_db), user: User = Depends(require_reviewer)):
    """확인완료를 되돌려 다시 확인 대기로 (청구서 발행 전만)."""
    s = await _load(db, settlement_id, user)
    if s.stage != wf.CONFIRMED or s.invoice_id:
        raise HTTPException(409, "청구서 발행 전의 확인완료 건만 되돌릴 수 있습니다.")
    s.stage = wf.REQUESTED
    s.status = SettlementStatus.pending
    s.approved_at = None
    wf.record_event(db, s.id, wf.CONFIRMED, wf.REQUESTED, user.id, "확인 취소")
    await db.commit()
    return ApiResponse(success=True, data={"id": s.id})


# ── 관재팀: 접수(부서 미배정) ────────────────────────────────────────────────
@router.get("/intake", response_model=ApiResponse[list[dict]])
async def intake(db: AsyncSession = Depends(get_db), _u: User = Depends(require_reviewer)):
    groups = await wf.unclaimed_groups(db, None, unassigned=True)
    vids = [g["vendor_id"] for g in groups]
    vdept = dict((await db.execute(select(Vendor.id, Vendor.department_id).where(Vendor.id.in_(vids or ["-"])))).all())
    for g in groups:
        g["vendor_department_id"] = vdept.get(g["vendor_id"])
    return ApiResponse(success=True, data=groups)


@router.post("/intake/assign", response_model=ApiResponse[dict])
async def intake_assign(body: IntakeAssign, db: AsyncSession = Depends(get_db), _u: User = Depends(require_reviewer)):
    d = (await db.execute(select(Department).where(Department.id == body.department_id))).scalar_one_or_none()
    if not d:
        raise HTTPException(404, "부서를 찾을 수 없습니다.")
    txs = (await db.execute(select(Transaction).where(Transaction.id.in_(body.transaction_ids)))).scalars().all()
    matched = await wf.matched_map(db)
    vendor_ids = set()
    n = 0
    for t in txs:
        if t.id in matched:
            continue  # 이미 청구된 건은 부서를 바꾸지 않는다
        t.department_id = d.id
        vendor_ids.add(t.vendor_id)
        n += 1
    if body.remember_vendor and vendor_ids:
        for v in (await db.execute(select(Vendor).where(Vendor.id.in_(list(vendor_ids))))).scalars().all():
            v.department_id = d.id
    await db.commit()
    return ApiResponse(success=True, data={"assigned": n})


# ── 진행 현황 보드 ───────────────────────────────────────────────────────────
@router.get("/board", response_model=ApiResponse[dict])
async def board(
    department_id: Optional[str] = None,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(current_user),
):
    """단계별 칸 4개. 각 칸: count, amount, items(최대 40, 오래 기다린 순)."""
    scope = None if sees_all(user) else await wf.claim_department_ids(db, user)
    if department_id:
        if scope is not None and department_id not in scope:
            raise HTTPException(403, "담당 부서가 아닙니다.")
        scope = {department_id}

    def col(items: list[dict]) -> dict:
        items = sorted(items, key=lambda x: x.get("waiting_days", 0), reverse=True)
        return {"count": len(items), "amount": round(sum(i["amount"] for i in items), 2),
                "stale": sum(1 for i in items if i.get("is_stale")), "items": items[:40]}

    intake_items = []
    if scope is None:
        for g in await wf.unclaimed_groups(db, None, unassigned=True):
            intake_items.append({"kind": "group", "title": g["vendor_name"], "sub": "부서 미배정",
                                 "amount": g["total_amount"], "count": g["count"],
                                 "waiting_days": g["waiting_days"], "is_stale": g["waiting_days"] > wf.STALE_BUSINESS_DAYS})
    claim_items = []
    for g in await wf.unclaimed_groups(db, scope):
        claim_items.append({"kind": "group", "title": g["vendor_name"], "sub": g["department_name"] or "-",
                            "department_id": g["department_id"],
                            "amount": g["total_amount"], "count": g["count"],
                            "waiting_days": g["waiting_days"], "is_stale": g["waiting_days"] > wf.STALE_BUSINESS_DAYS})
    q = select(Settlement).where(Settlement.stage.in_([wf.REQUESTED, wf.RETURNED, wf.CONFIRMED]))
    if scope is not None:
        q = q.where(Settlement.department_id.in_(list(scope) or ["-"]))
    rows = (await db.execute(q)).scalars().all()
    summaries = await wf.summarize(db, list(rows), with_checklist=False)
    review_items, finance_items = [], []
    for s in summaries:
        item = {"kind": "settlement", "id": s["id"], "title": s["vendor_name"], "sub": s["department_name"] or "-",
                "department_id": s["department_id"], "stage": s["stage"],
                "amount": s["total_amount"], "count": s["tx_count"],
                "waiting_days": s["waiting_days"], "is_stale": s["is_stale"]}
        if s["stage"] == wf.RETURNED:
            item["sub"] += " · 반려"
            claim_items.append(item)
        elif s["stage"] == wf.REQUESTED:
            review_items.append(item)
        else:
            finance_items.append(item)
    return ApiResponse(success=True, data={
        "columns": [
            {"key": "intake", "label": "접수", "hint": "부서 미배정", **col(intake_items)},
            {"key": "claim", "label": "부서 청구", "hint": "부서 담당자 차례", **col(claim_items)},
            {"key": "review", "label": "관재 확인", "hint": "관재팀 차례", **col(review_items)},
            {"key": "finance", "label": "재무 지급", "hint": "재무팀 연결 예정", **col(finance_items)},
        ],
        "stale_days": wf.STALE_BUSINESS_DAYS,
    })
