"""선지급(사전 입금) 요청 API — 쿨메신저 쪽지 대신 쓰는 간편 입금 요청.

세 가지 경로:
    online  온라인 주문 — 가상계좌 무통장입금(네이버페이·쿠팡 등). 3만 원 넘으면 현금영수증(지출증빙) 신청 필수
    vendor  업체 입금 — 세금계산서 발행 전 선입금
    person  개인 지급 — 하역·일용 인부 등. 원천징수 대상이라 인적사항(주민번호)을 암호화해 보관

쪽지 형식(제목 / 구매품·사용내역 / 입금액 / 입금처: 은행 / 계좌 / 예금주 / 비고)과 같은 칸만 받는다.
받는 사람은 여러 명일 수 있다(payees). 근거 자료는 300만 원 이상이거나 미등록 업체일 때만 필수.

흐름: 요청(부서) → 관재 확인 → [사장님 승인] → 이체(재무팀) → 증빙 대기 → 종결(재무팀 증빙 확인)
사장님 승인 생략은 '월 온라인 구매 한도'(PREPAY_ONLINE_MONTHLY_LIMIT, 사장님 사전 승인) 안이면서
건당 300만 원 미만인 온라인 건뿐이다. 한도가 정해지지 않았으면(0) 모든 건이 사장님 승인으로 간다.
"""
from __future__ import annotations

import base64
import calendar
import hashlib
import json
import os
import re
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Optional

from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, ValidationError, field_validator
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database import get_db
from app.models.account import Department
from app.models.prepay import PrepayAttachment, PrepayEvent, PrepayRequest
from app.models.user import User, UserRole
from app.models.vendor import Vendor
from app.schemas.common import ApiResponse
from app.services.auth_service import current_user, sees_all
from app.services.workflow_service import can_access_department, claim_department_ids

router = APIRouter()

# ── 규칙 값 ──────────────────────────────────────────────────────────────────
CEO_THRESHOLD = 3_000_000  # 구매 결재 전결 기준 (12-16 확정)
ONLINE_MONTHLY_LIMIT = float(os.environ.get("PREPAY_ONLINE_MONTHLY_LIMIT", "0") or 0)  # 0 = 미정
ONLINE_EVIDENCE_DAYS = 7
QUALIFIED_EVIDENCE_MIN = 30_000  # 이 금액을 넘으면 적격증빙 필요

REQUESTED, CEO_PENDING, APPROVED, PAID, CLOSED, RETURNED, CANCELLED = (
    "requested", "ceo_pending", "approved", "paid", "closed", "returned", "cancelled",
)
STAGE_LABEL = {
    REQUESTED: "관재 확인 대기", CEO_PENDING: "사장님 승인 대기", APPROVED: "이체 대기",
    PAID: "증빙 대기", CLOSED: "종결", RETURNED: "반려", CANCELLED: "취소",
}
KIND_LABEL = {"online": "온라인 주문", "vendor": "업체 입금", "person": "개인 지급"}
EVIDENCE_TYPES = {"cash_receipt": "현금영수증(지출증빙)", "tax_invoice": "전자세금계산서",
                  "card": "카드전표", "withholding": "원천징수(인건비·용역)",
                  "invoice": "해외 인보이스", "receipt": "간이영수증(3만 원 이하)", "other": "기타",
                  "none": "증빙 없음(사유)"}   # none: 이체 완료 때 바로 종결
DEFAULT_EVIDENCE = {"online": "cash_receipt", "vendor": "tax_invoice", "person": "withholding"}

ATTACH_ROOT = Path(os.environ.get("PREPAY_ATTACHMENT_ROOT", "/app/storage/prepay-attachments")).resolve()
ATTACH_MAX = 20 * 1024 * 1024
ATTACH_EXT = {".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".xlsx", ".xls", ".csv",
              ".doc", ".docx", ".hwp", ".hwpx", ".zip"}
_SAFE = re.compile(r"[^\w가-힣.\-\s()]+")
_PAY_HOLDER = ("페이", "결제", "PG", "토스", "KG", "NHN", "나이스", "이니시스", "쿠팡", "네이버", "지마켓",
               "11번가", "카카오", "옥션", "SSG", "롯데", "다날", "KCP")

# 주민등록번호 암호화 — SECRET_KEY에서 파생한 별도 키
_fernet = Fernet(base64.urlsafe_b64encode(hashlib.sha256((settings.secret_key + "|prepay-rrn").encode()).digest()))


def _is(user: User, *roles: UserRole) -> bool:
    return user.role in roles or user.role == UserRole.admin


def _can_see_rrn(user: User) -> bool:
    return user.role in (UserRole.admin, UserRole.finance)


def next_pay_day(d: date) -> date:
    """다음 지급일(10일·25일·말일). 오늘이 지급일이면 오늘."""
    last = calendar.monthrange(d.year, d.month)[1]
    for day in (10, 25, last):
        if d.day <= day:
            return d.replace(day=day)
    return (d.replace(day=1) + timedelta(days=32)).replace(day=10)


def evidence_due_for(kind: str, paid: date) -> date:
    if kind == "online":
        return paid + timedelta(days=ONLINE_EVIDENCE_DAYS)
    return (paid.replace(day=1) + timedelta(days=32)).replace(day=10)  # 다음 달 10일 (원천세 신고기한과 같음)


def _digits(s: Optional[str]) -> str:
    return re.sub(r"\D", "", s or "")


# ── 입력 스키마 ──────────────────────────────────────────────────────────────
class PayeeIn(BaseModel):
    holder: str = Field(min_length=1, max_length=100)
    bank: str = Field(min_length=1, max_length=50)
    account: str = Field(min_length=4, max_length=50)
    amount: float = Field(gt=0, le=10_000_000_000)
    rrn: Optional[str] = Field(None, max_length=20)  # 개인 지급: 주민등록번호(저장 시 암호화)

    @field_validator("holder", "bank", "account", "rrn", mode="before")
    @classmethod
    def _strip(cls, v):
        return v.strip() if isinstance(v, str) else v


class PrepayIn(BaseModel):
    kind: str = Field(pattern="^(online|vendor|person)$")
    department_id: Optional[str] = None
    title: str = Field(min_length=2, max_length=300)
    item_desc: Optional[str] = Field(None, max_length=2000)
    reason: Optional[str] = Field(None, max_length=2000)
    work_date: Optional[date] = None
    payees: list[PayeeIn] = Field(min_length=1, max_length=30)
    desired_date: Optional[date] = None
    urgent: bool = False
    urgent_reason: Optional[str] = Field(None, max_length=1000)
    evidence_type: Optional[str] = None
    no_evidence_reason: Optional[str] = Field(None, max_length=300)
    # 온라인 (모두 선택)
    market: Optional[str] = Field(None, max_length=50)
    seller_name: Optional[str] = Field(None, max_length=200)
    order_no: Optional[str] = Field(None, max_length=100)
    product_url: Optional[str] = Field(None, max_length=2000)
    va_due: Optional[datetime] = None
    cash_receipt_requested: bool = False
    # 업체 (선택)
    vendor_id: Optional[str] = None

    @field_validator("*", mode="before")
    @classmethod
    def _blank_to_none(cls, v):
        if isinstance(v, str):
            v = v.strip()
            return v or None
        return v


class ReasonBody(BaseModel):
    reason: str = Field(min_length=1, max_length=1000)


class IdsBody(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=200)
    memo: Optional[str] = Field(None, max_length=1000)


class PaidBody(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=200)
    paid_date: Optional[date] = None


class CloseBody(BaseModel):
    evidence_note: str = Field(min_length=1, max_length=1000)


# ── 공통 ─────────────────────────────────────────────────────────────────────
def _need(cond: bool, msg: str) -> None:
    if not cond:
        raise HTTPException(422, msg)


def _rrn_pack(rrn: str) -> dict:
    d = _digits(rrn)
    _need(len(d) == 13, "주민등록번호는 숫자 13자리입니다.")
    return {"rrn_enc": _fernet.encrypt(d.encode()).decode(), "rrn_mask": f"{d[:6]}-{d[6]}******"}


def _rrn_plain(p: dict) -> Optional[str]:
    try:
        d = _fernet.decrypt(p["rrn_enc"].encode()).decode()
        return f"{d[:6]}-{d[6:]}"
    except (KeyError, InvalidToken):
        return None


async def _match_vendor(db: AsyncSession, accounts: set[str]) -> Optional[Vendor]:
    """입금 계좌가 거래처에 등록된 계좌와 같으면 그 거래처."""
    if not accounts:
        return None
    rows = (await db.execute(select(Vendor).where(Vendor.bank_info.isnot(None), Vendor.is_active.is_(True)))).scalars().all()
    for v in rows:
        if _digits(str((v.bank_info or {}).get("account_no") or "")) in accounts:
            return v
    return None


async def _validate(db: AsyncSession, body: PrepayIn, old: Optional[PrepayRequest] = None) -> dict:
    """필수값 검사 + 값 정리. 반환: 모델에 넣을 필드."""
    d = body.model_dump(exclude={"payees"})
    d["new_vendor_name"] = None
    if body.urgent:
        _need(bool(body.urgent_reason), "긴급 요청은 사유를 적어 주세요.")
    total = round(sum(p.amount for p in body.payees), 2)
    d["amount"] = total
    d["evidence_type"] = body.evidence_type or DEFAULT_EVIDENCE[body.kind]
    _need(d["evidence_type"] in EVIDENCE_TYPES, "증빙 유형이 올바르지 않습니다.")
    if d["evidence_type"] == "none":
        _need(bool(body.no_evidence_reason), "'증빙 없음'은 사유를 적어 주세요(예: 경조사비, 일용직 일당).")
    else:
        d["no_evidence_reason"] = None

    # 받는 사람 — 주민번호는 암호화. 다시 올릴 때 비워 두면 같은 계좌의 기존 값을 유지
    prev = {(_digits(p.get("account")), p.get("holder")): p for p in ((old.payees or []) if old else [])}
    payees = []
    for p in body.payees:
        item = {"holder": p.holder, "bank": re.sub(r"은행$", "", p.bank) or p.bank,
                "account": p.account, "amount": p.amount}
        if p.rrn:
            item.update(_rrn_pack(p.rrn))
        else:
            o = prev.get((_digits(p.account), p.holder))
            if o and o.get("rrn_enc"):
                item.update({"rrn_enc": o["rrn_enc"], "rrn_mask": o.get("rrn_mask")})
        payees.append(item)
    d["payees"] = payees

    if body.kind == "online":
        if d["evidence_type"] == "cash_receipt" and total > QUALIFIED_EVIDENCE_MIN:
            _need(body.cash_receipt_requested,
                  "3만 원이 넘는 온라인 주문은 주문할 때 현금영수증(지출증빙, 회사 사업자번호)을 신청하고 체크해 주세요. "
                  "판매자가 세금계산서를 발행하면 증빙 유형을 '전자세금계산서'로 바꿔 주세요.")
        if body.order_no:
            dup = (await db.execute(select(PrepayRequest.request_no).where(
                PrepayRequest.kind == "online",
                func.lower(PrepayRequest.order_no) == body.order_no.lower(),
                PrepayRequest.stage != CANCELLED,
                *([PrepayRequest.id != old.id] if old else []),
            ))).scalars().first()
            if dup:
                raise HTTPException(409, f"같은 주문번호로 이미 요청된 건이 있습니다({dup}). 중복 입금을 막기 위해 접수하지 않습니다.")
        d["vendor_id"] = None
    else:
        for k in ("market", "order_no", "product_url", "va_due"):
            d[k] = None
        d["cash_receipt_requested"] = False
        if body.kind == "vendor":
            if body.vendor_id:
                v = (await db.execute(select(Vendor).where(Vendor.id == body.vendor_id))).scalar_one_or_none()
                _need(v is not None, "선택한 거래처를 찾을 수 없습니다.")
            else:
                v = await _match_vendor(db, {_digits(p["account"]) for p in payees})
                d["vendor_id"] = v.id if v else None
            if not d["vendor_id"]:
                d["new_vendor_name"] = body.seller_name or payees[0]["holder"]
        else:
            d["vendor_id"] = None
        if not body.desired_date and not body.urgent:
            d["desired_date"] = next_pay_day(date.today())
    d.pop("seller_name", None) if body.kind == "person" else None
    if body.kind != "person":
        for p in payees:
            p.pop("rrn_enc", None); p.pop("rrn_mask", None)
    return d


def _attach_required(r: PrepayRequest) -> Optional[str]:
    if float(r.amount) >= CEO_THRESHOLD:
        return f"{CEO_THRESHOLD // 10000:,}만 원 이상은 견적서·주문 화면 등 근거 자료를 첨부해 주세요."
    if r.kind == "vendor" and not r.vendor_id:
        return "등록되지 않은 업체는 사업자등록증 또는 통장사본을 첨부해 주세요."
    return None


async def _online_month_total(db: AsyncSession, month_of: date, exclude_id: Optional[str]) -> float:
    start = month_of.replace(day=1)
    end = (start + timedelta(days=32)).replace(day=1)
    q = select(func.coalesce(func.sum(PrepayRequest.amount), 0)).where(
        PrepayRequest.kind == "online",
        PrepayRequest.stage.in_((APPROVED, PAID, CLOSED)),
        PrepayRequest.approved_at >= start, PrepayRequest.approved_at < end,
    )
    if exclude_id:
        q = q.where(PrepayRequest.id != exclude_id)
    return float((await db.execute(q)).scalar() or 0)


async def _ceo_rule(db: AsyncSession, r: PrepayRequest) -> tuple[bool, str]:
    """사장님 승인이 필요한지와 그 이유."""
    amt = float(r.amount)
    if r.kind == "vendor":
        if not r.vendor_id:
            return True, "미등록 업체"
        return True, "업체 입금은 지급일 일괄 승인 대상" + (" · 긴급" if r.urgent else "")
    if r.kind == "person":
        return True, "개인 지급은 지급일 일괄 승인 대상" + (" · 긴급" if r.urgent else "")
    if amt >= CEO_THRESHOLD:
        return True, f"건당 {CEO_THRESHOLD // 10000:,}만 원 이상"
    if ONLINE_MONTHLY_LIMIT <= 0:
        return True, "월 온라인 구매 한도 미정 — 한도가 정해지기 전까지 모든 건 사장님 승인"
    used = await _online_month_total(db, date.today(), r.id)
    if used + amt > ONLINE_MONTHLY_LIMIT:
        return True, f"이번 달 온라인 구매 한도 초과 ({used + amt:,.0f} / {ONLINE_MONTHLY_LIMIT:,.0f}원)"
    return False, f"월 한도 안 ({used + amt:,.0f} / {ONLINE_MONTHLY_LIMIT:,.0f}원) — 사장님 사전 승인"


async def _event(db: AsyncSession, r: PrepayRequest, to: str, user: User, memo: Optional[str] = None,
                 frm: Optional[str] = "__same__") -> None:
    db.add(PrepayEvent(request_id=r.id, from_stage=r.stage if frm == "__same__" else frm,
                       to_stage=to, actor_id=user.id, memo=memo))


async def _changed() -> None:
    """화면 새로고침 신호만 보낸다. 웹소켓은 로그인 구분 없이 모두에게 가므로 내용은 싣지 않는다."""
    try:
        from app.websocket.manager import manager
        await manager.broadcast("prepay_changed", {})
    except Exception:
        pass


async def _load(db: AsyncSession, rid: str, user: User) -> PrepayRequest:
    r = (await db.execute(select(PrepayRequest).where(PrepayRequest.id == rid))).scalar_one_or_none()
    if not r:
        raise HTTPException(404, "요청을 찾을 수 없습니다.")
    if r.requested_by != user.id and not await can_access_department(db, user, r.department_id):
        raise HTTPException(403, "다른 부서의 요청입니다.")
    return r


def _require_stage(r: PrepayRequest, *stages: str) -> None:
    if r.stage not in stages:
        raise HTTPException(409, f"{r.request_no}: 지금 단계({STAGE_LABEL.get(r.stage, r.stage)})에서는 할 수 없는 처리입니다. 새로고침해 주세요.")


async def _new_no(db: AsyncSession) -> str:
    prefix = f"PP-{date.today():%Y%m}-"
    last = (await db.execute(
        select(PrepayRequest.request_no).where(PrepayRequest.request_no.like(prefix + "%"))
        .order_by(PrepayRequest.request_no.desc()).limit(1)
    )).scalar()
    n = int(last.rsplit("-", 1)[1]) + 1 if last else 1
    return f"{prefix}{n:04d}"


async def _save_files(r: PrepayRequest, files: list[UploadFile], kinds: list[str], user: User,
                      db: AsyncSession) -> int:
    saved = 0
    dest_dir = ATTACH_ROOT / r.id
    for i, f in enumerate(files):
        if not f or not f.filename:
            continue
        name = _SAFE.sub("_", os.path.basename(f.filename).strip() or "file")[:200]
        ext = Path(name).suffix.lower()
        if ext not in ATTACH_EXT:
            raise HTTPException(415, f"허용되지 않는 파일 형식입니다: {name}")
        dest_dir.mkdir(parents=True, exist_ok=True)
        att_id = str(uuid.uuid4())
        path = dest_dir / f"{att_id}_{name}"
        total = 0
        with path.open("wb") as fp:
            while chunk := await f.read(1024 * 1024):
                total += len(chunk)
                if total > ATTACH_MAX:
                    fp.close()
                    path.unlink(missing_ok=True)
                    raise HTTPException(413, f"{name}: 파일당 20MB까지 올릴 수 있습니다.")
                fp.write(chunk)
        db.add(PrepayAttachment(id=att_id, request_id=r.id, filename=name, stored_path=str(path),
                                content_type=f.content_type, file_size=total,
                                kind=(kinds[i] if i < len(kinds) and kinds[i] else None), uploaded_by=user.id))
        saved += 1
    return saved


def _parse(data: str) -> PrepayIn:
    try:
        return PrepayIn.model_validate(json.loads(data))
    except ValidationError as e:
        err = e.errors()[0]
        loc = ".".join(str(x) for x in err.get("loc", []))
        label = {"title": "제목", "payees": "입금처", "holder": "예금주", "bank": "은행", "account": "계좌번호",
                 "amount": "금액"}
        name = next((label[k] for k in reversed(loc.split(".")) if k in label), loc)
        raise HTTPException(422, f"{name}: 입력을 확인해 주세요. ({err['msg']})")
    except ValueError:
        raise HTTPException(422, "입력 형식이 올바르지 않습니다.")


async def _names(db: AsyncSession, rows: list[PrepayRequest]) -> tuple[dict, dict, dict]:
    uids = {x for r in rows for x in (r.requested_by, r.reviewed_by, r.approved_by, r.paid_by, r.closed_by) if x}
    dids = {r.department_id for r in rows if r.department_id}
    vids = {r.vendor_id for r in rows if r.vendor_id}
    users = dict((await db.execute(select(User.id, func.coalesce(User.name, User.email)).where(User.id.in_(uids)))).all()) if uids else {}
    depts = dict((await db.execute(select(Department.id, Department.name).where(Department.id.in_(dids)))).all()) if dids else {}
    vends = dict((await db.execute(select(Vendor.id, Vendor.name).where(Vendor.id.in_(vids)))).all()) if vids else {}
    return users, depts, vends


def _payees_out(r: PrepayRequest, reveal: bool) -> list[dict]:
    out = []
    for p in r.payees or []:
        item = {k: p.get(k) for k in ("holder", "bank", "account", "amount")}
        item["has_rrn"] = bool(p.get("rrn_enc"))
        item["rrn"] = (_rrn_plain(p) if reveal else p.get("rrn_mask")) if p.get("rrn_enc") else None
        out.append(item)
    return out


def _out(r: PrepayRequest, users: dict, depts: dict, vends: dict, reveal: bool = False) -> dict:
    today = date.today()
    payees = _payees_out(r, reveal)
    first = payees[0] if payees else {}
    return {
        "id": r.id, "request_no": r.request_no, "kind": r.kind, "kind_label": KIND_LABEL.get(r.kind, r.kind),
        "stage": r.stage, "stage_label": STAGE_LABEL.get(r.stage, r.stage),
        "department_id": r.department_id, "department_name": depts.get(r.department_id),
        "requested_by": r.requested_by, "requested_by_name": users.get(r.requested_by),
        "requested_at": r.requested_at.isoformat() if r.requested_at else None,
        "amount": float(r.amount), "title": r.title, "item_desc": r.item_desc, "reason": r.reason,
        "work_date": r.work_date.isoformat() if r.work_date else None,
        "payees": payees,
        "payee_summary": (f"{first.get('holder')}" + (f" 외 {len(payees) - 1}명" if len(payees) > 1 else "")) if payees else None,
        "desired_date": r.desired_date.isoformat() if r.desired_date else None,
        "urgent": r.urgent, "urgent_reason": r.urgent_reason,
        "evidence_type": r.evidence_type, "evidence_label": EVIDENCE_TYPES.get(r.evidence_type, r.evidence_type),
        "market": r.market, "seller_name": r.seller_name, "order_no": r.order_no, "product_url": r.product_url,
        "va_due": r.va_due.isoformat() if r.va_due else None,
        "cash_receipt_requested": r.cash_receipt_requested,
        "vendor_id": r.vendor_id, "vendor_name": vends.get(r.vendor_id) or r.new_vendor_name,
        "ceo_required": r.ceo_required, "ceo_reason": r.ceo_reason,
        "reviewed_by_name": users.get(r.reviewed_by), "reviewed_at": r.reviewed_at.isoformat() if r.reviewed_at else None,
        "approved_by_name": users.get(r.approved_by), "approved_at": r.approved_at.isoformat() if r.approved_at else None,
        "paid_by_name": users.get(r.paid_by), "paid_date": r.paid_date.isoformat() if r.paid_date else None,
        "evidence_due": r.evidence_due.isoformat() if r.evidence_due else None,
        "evidence_overdue_days": (today - r.evidence_due).days if r.stage == PAID and r.evidence_due and r.evidence_due < today else 0,
        "received_at": r.received_at.isoformat() if r.received_at else None,
        "closed_by_name": users.get(r.closed_by), "closed_at": r.closed_at.isoformat() if r.closed_at else None,
        "evidence_note": r.evidence_note, "return_reason": r.return_reason,
        "no_evidence_reason": r.no_evidence_reason,
    }


async def _checks(db: AsyncSession, r: PrepayRequest) -> list[dict]:
    """관재팀·사장님·재무팀이 볼 자동 점검."""
    out: list[dict] = []
    now = datetime.now()
    payees = r.payees or []
    if r.kind == "online":
        if r.va_due:
            hrs = (r.va_due - now).total_seconds() / 3600
            st = "fail" if hrs < 0 else "warn" if hrs < 24 else "ok"
            out.append({"key": "va_due", "label": "가상계좌 입금기한", "state": st,
                        "detail": f"{r.va_due:%m/%d %H:%M}까지" + (" — 지났습니다. 재주문 필요할 수 있음" if hrs < 0 else f" (약 {int(hrs)}시간 남음)")})
        else:
            out.append({"key": "va_due", "label": "가상계좌 입금기한", "state": "warn", "detail": "입력 안 됨 — 주문 화면에서 확인"})
        holders = [p.get("holder") or "" for p in payees]
        ok = all(any(k.lower() in h.lower() for k in _PAY_HOLDER) or (r.seller_name and r.seller_name.replace(" ", "") in h.replace(" ", "")) for h in holders)
        out.append({"key": "holder", "label": "예금주", "state": "ok" if ok else "warn",
                    "detail": ", ".join(holders) + (" — 결제대행사·판매자로 보임" if ok else " — 결제대행사 이름이 아닙니다. 가상계좌가 맞는지 주문 화면에서 확인")})
        need_ev = float(r.amount) > QUALIFIED_EVIDENCE_MIN
        out.append({"key": "evidence", "label": "증빙 신청",
                    "state": "ok" if (r.cash_receipt_requested or r.evidence_type != "cash_receipt" or not need_ev) else "fail",
                    "detail": "현금영수증(지출증빙) 신청함" if r.cash_receipt_requested
                    else ("3만 원 이하 — 간이영수증 가능" if not need_ev else EVIDENCE_TYPES.get(r.evidence_type, ""))})
    elif r.kind == "vendor":
        if r.vendor_id:
            v = (await db.execute(select(Vendor).where(Vendor.id == r.vendor_id))).scalar_one_or_none()
            reg = _digits(str(((v.bank_info or {}) if v else {}).get("account_no") or ""))
            accs = {_digits(p.get("account")) for p in payees}
            if not reg:
                out.append({"key": "bank", "label": "등록 계좌", "state": "warn", "detail": f"{v.name if v else ''} — 등록된 계좌 없음. 통장사본 확인 후 거래처 정보에 등록"})
            elif accs == {reg}:
                out.append({"key": "bank", "label": "등록 계좌", "state": "ok", "detail": f"{v.name} 등록 계좌와 같습니다"})
            else:
                out.append({"key": "bank", "label": "등록 계좌", "state": "fail", "detail": f"{v.name} 등록 계좌와 다릅니다 — 계좌 변경 확인 필요(사기 주의)"})
        else:
            out.append({"key": "vendor", "label": "거래처", "state": "warn",
                        "detail": "등록되지 않은 업체(입금 계좌로 찾지 못함) — 사업자등록증·통장사본 확인, 사장님 승인"})
    else:  # person
        miss = [p.get("holder") for p in payees if not p.get("rrn_enc")]
        out.append({"key": "rrn", "label": "인적사항(원천징수 신고용)", "state": "warn" if miss else "ok",
                    "detail": ("주민번호 없음: " + ", ".join(miss) + " — 일용근로·사업소득 신고에 필요. 사업자라면 세금계산서·현금영수증으로 증빙") if miss
                    else f"{len(payees)}명 모두 입력됨(암호화 보관)"})
    # 같은 계좌가 다른 예금주 이름으로 쓰였는지 (최근 요청)
    recent = (await db.execute(select(PrepayRequest.request_no, PrepayRequest.payees).where(
        PrepayRequest.id != r.id, PrepayRequest.stage != CANCELLED).order_by(PrepayRequest.requested_at.desc()).limit(500))).all()
    mine = {_digits(p.get("account")): (p.get("holder") or "").replace(" ", "") for p in payees}
    clash = [no for no, ps in recent for p in (ps or [])
             if _digits(p.get("account")) in mine and (p.get("holder") or "").replace(" ", "") != mine[_digits(p.get("account"))]]
    if clash:
        out.append({"key": "account_holder", "label": "계좌·예금주", "state": "fail",
                    "detail": f"같은 계좌가 다른 예금주 이름으로 요청된 적 있습니다({', '.join(clash[:3])})"})
    # 같은 요청자·거래처의 미증빙 선지급
    cond = [PrepayRequest.stage == PAID, PrepayRequest.id != r.id, PrepayRequest.evidence_due < date.today()]
    who = or_(PrepayRequest.requested_by == r.requested_by, *([PrepayRequest.vendor_id == r.vendor_id] if r.vendor_id else []))
    n = (await db.execute(select(func.count()).where(*cond, who))).scalar() or 0
    if r.evidence_type == "none":
        big = float(r.amount) > QUALIFIED_EVIDENCE_MIN
        out.append({"key": "no_evidence", "label": "증빙 없음", "state": "warn" if big else "ok",
                    "detail": f"사유: {r.no_evidence_reason or '-'} — 이체 완료 때 바로 종결"
                    + (". 3만 원 초과라 적격증빙이 없으면 가산세(2%)가 붙을 수 있다. 경조사비처럼 원래 증빙이 없는 경우인지 확인" if big else "")})
    out.append({"key": "overdue", "label": "미증빙 선지급", "state": "fail" if n else "ok",
                "detail": f"같은 요청자·거래처에 증빙 기한이 지난 선지급 {n}건" if n else "기한 지난 미증빙 없음"})
    att = (await db.execute(select(func.count()).where(PrepayAttachment.request_id == r.id))).scalar() or 0
    need = _attach_required(r)
    out.append({"key": "attach", "label": "근거 자료", "state": "ok" if att else ("fail" if need else "warn"),
                "detail": f"첨부 {att}개" if att else ("첨부 없음 — " + need if need else "첨부 없음(소액이라 선택)")})
    return out


# ── 조회 ─────────────────────────────────────────────────────────────────────
def _todo_filter(user: User):
    stages = []
    if _is(user, UserRole.reviewer):
        stages += [REQUESTED]
    if _is(user, UserRole.ceo):
        stages += [CEO_PENDING]
    if _is(user, UserRole.finance):
        stages += [APPROVED, PAID]   # 이체, 증빙 확인·종결
    return stages


@router.get("/meta", response_model=ApiResponse[dict])
async def meta(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """입력 화면용: 증빙 유형, 다음 지급일, 한도, 내 부서들."""
    depts = await claim_department_ids(db, user)
    rows = (await db.execute(select(Department.id, Department.name).where(
        Department.is_active.is_(True), *( [] if sees_all(user) else [Department.id.in_(depts or {"-"})] )
    ).order_by(Department.name))).all()
    used = await _online_month_total(db, date.today(), None)
    return ApiResponse(success=True, data={
        "evidence_types": EVIDENCE_TYPES, "stage_labels": STAGE_LABEL, "kind_labels": KIND_LABEL,
        "default_evidence": DEFAULT_EVIDENCE, "qualified_evidence_min": QUALIFIED_EVIDENCE_MIN,
        "can_see_rrn": _can_see_rrn(user),
        "next_pay_day": next_pay_day(date.today()).isoformat(),
        "ceo_threshold": CEO_THRESHOLD, "online_monthly_limit": ONLINE_MONTHLY_LIMIT,
        "online_month_used": used,
        "departments": [{"id": i, "name": n} for i, n in rows],
        "default_department_id": user.department_id,
    })


@router.get("/counts", response_model=ApiResponse[dict])
async def counts(user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    stages = _todo_filter(user)
    todo = 0
    if stages:
        todo = (await db.execute(select(func.count()).where(PrepayRequest.stage.in_(stages)))).scalar() or 0
    mine = (await db.execute(select(PrepayRequest.stage, PrepayRequest.received_at, PrepayRequest.kind)
                             .where(PrepayRequest.requested_by == user.id, PrepayRequest.stage.in_((RETURNED, PAID))))).all()
    returned = sum(1 for s, _, _ in mine if s == RETURNED)
    to_receive = sum(1 for s, rec, k in mine if s == PAID and k == "online" and not rec)
    return ApiResponse(success=True, data={"todo": todo, "returned": returned, "to_receive": to_receive,
                                           "total": todo + returned + to_receive})


INBOX_TEXT = {
    REQUESTED: "새 선지급 요청", CEO_PENDING: "사장님 승인 요청", APPROVED: "이체 요청",
    RETURNED: "내 요청이 반려됨", PAID: "내 요청 이체 완료",
}


@router.get("/inbox", response_model=ApiResponse[dict])
async def inbox(since: Optional[str] = Query(None, max_length=40),
                user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """알림용: since 이후 내가 처리하거나 알아야 할 단계 이동. 내가 한 일은 빼고, 내용은 번호·제목·금액만."""
    now = (await db.execute(select(func.now()))).scalar()
    now = now.replace(tzinfo=None) if now else datetime.now()
    # created_at은 트랜잭션 시작 시각이라, 저장 중인 건을 놓치지 않도록 커서를 10초 겹친다(중복은 화면에서 거른다)
    cursor = (now - timedelta(seconds=10)).isoformat()
    try:
        start = datetime.fromisoformat(since).replace(tzinfo=None) if since else None
    except ValueError:
        start = None
    if start is None or start > now:
        return ApiResponse(success=True, data={"cursor": cursor, "items": []})
    start = max(start, now - timedelta(days=1))   # 오래 꺼 두었다 켜도 하루치까지만

    conds = []
    if _is(user, UserRole.reviewer):
        conds.append(PrepayEvent.to_stage == REQUESTED)
    if _is(user, UserRole.ceo):
        conds.append(PrepayEvent.to_stage == CEO_PENDING)
    if _is(user, UserRole.finance):
        conds.append(PrepayEvent.to_stage == APPROVED)
    conds.append((PrepayRequest.requested_by == user.id) & (
        (PrepayEvent.to_stage == RETURNED)
        | ((PrepayEvent.to_stage == PAID) & (PrepayEvent.from_stage == APPROVED))))

    rows = (await db.execute(
        select(PrepayEvent, PrepayRequest)
        .join(PrepayRequest, PrepayRequest.id == PrepayEvent.request_id)
        .where(PrepayEvent.created_at > start, PrepayEvent.created_at <= now,
               or_(PrepayEvent.actor_id.is_(None), PrepayEvent.actor_id != user.id), or_(*conds))
        .order_by(PrepayEvent.created_at).limit(50))).all()
    items = [{
        "event_id": e.id, "request_id": r.id, "request_no": r.request_no, "stage": e.to_stage,
        "text": INBOX_TEXT.get(e.to_stage, STAGE_LABEL.get(e.to_stage, e.to_stage)),
        "title": r.title or r.item_desc or "", "amount": float(r.amount or 0), "urgent": bool(r.urgent),
        "resubmitted": e.to_stage == REQUESTED and e.from_stage is not None,
        "at": e.created_at.isoformat() if e.created_at else None,
    } for e, r in rows]
    return ApiResponse(success=True, data={"cursor": cursor, "items": items})


# ── 은행 대량이체 파일 ────────────────────────────────────────────────────────
# 금융결제원 표준 은행 코드. 입력은 자유 글자라 공백·"은행"을 떼고 별칭도 받는다.
BANK_CODES = {
    "산업": "002", "기업": "003", "국민": "004", "수협": "007", "농협": "011", "지역농축협": "012",
    "우리": "020", "SC제일": "023", "씨티": "027", "대구": "031", "iM뱅크": "031", "부산": "032",
    "광주": "034", "제주": "035", "전북": "037", "경남": "039", "새마을": "045", "신협": "048",
    "저축": "050", "산림조합": "064", "우체국": "071", "하나": "081", "신한": "088",
    "케이뱅크": "089", "카카오뱅크": "090", "토스뱅크": "092",
}
BANK_ALIAS = {
    "KB": "국민", "KB국민": "국민", "IBK": "기업", "IBK기업": "기업", "NH": "농협", "NH농협": "농협",
    "농협중앙회": "농협", "단위농협": "지역농축협", "지역농협": "지역농축협", "축협": "지역농축협",
    "제일": "SC제일", "SC": "SC제일", "한국씨티": "씨티", "KEB하나": "하나", "외환": "하나",
    "새마을금고": "새마을", "MG새마을금고": "새마을", "신용협동조합": "신협", "저축은행": "저축",
    "우체국예금": "우체국", "카카오": "카카오뱅크", "토스": "토스뱅크", "케이": "케이뱅크", "K뱅크": "케이뱅크",
    "아이엠뱅크": "iM뱅크", "IM뱅크": "iM뱅크", "대구은행": "대구",
}
SENDER_LABEL = os.environ.get("PREPAY_SENDER_LABEL", "")   # 받는 분 통장에 찍힐 이름(비우면 은행 기본값=회사명)


def _bank_code(name: Optional[str]) -> tuple[str, str]:
    """(표준 은행명, 코드). 모르면 (입력값, "")."""
    raw = re.sub(r"\s+", "", name or "")
    key = re.sub(r"(은행|銀行)$", "", raw) or raw
    for k in (key, raw):
        if k in BANK_CODES:
            return k, BANK_CODES[k]
        for alias, std in BANK_ALIAS.items():
            if k.upper() == alias.upper():
                return std, BANK_CODES[std]
    return (name or "").strip(), ""


@router.get("/transfer-file")
async def transfer_file(ids: str = Query(..., max_length=8000),
                        user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """재무팀: 이체 대기 건을 은행 대량이체 엑셀로. 받는 사람 한 명이 한 줄. 단계는 바꾸지 않는다(이체 후 '이체 완료')."""
    import io
    from fastapi.responses import StreamingResponse
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill

    if not _is(user, UserRole.finance):
        raise HTTPException(403, "이체 파일은 재무팀만 받을 수 있습니다.")
    id_list = [x for x in (i.strip() for i in ids.split(",")) if x][:200]
    rows = (await db.execute(select(PrepayRequest).where(PrepayRequest.id.in_(id_list))
                             .order_by(PrepayRequest.urgent.desc(), PrepayRequest.requested_at))).scalars().all()
    rows = [r for r in rows if r.stage == APPROVED]
    if not rows:
        raise HTTPException(404, "이체 대기 단계인 건이 없습니다.")
    users_, depts, _ = await _names(db, rows)

    wb = Workbook()
    ws = wb.active
    ws.title = "대량이체"
    head = ["입금은행코드", "입금은행", "입금계좌번호", "이체금액", "예금주(확인용)", "받는분 통장표시", "내 통장표시"]
    ws.append(head)
    chk = wb.create_sheet("확인용")
    chk.append(["요청번호", "구분", "제목", "요청 부서", "요청자", "은행", "계좌번호", "예금주", "금액",
                "가상계좌 입금기한", "긴급", "확인할 것"])
    bold, hfill = Font(bold=True, color="FFFFFF"), PatternFill("solid", fgColor="2563EB")
    warn = PatternFill("solid", fgColor="FEF3C7")
    for sh in (ws, chk):
        for c in sh[1]:
            c.font, c.fill, c.alignment = bold, hfill, Alignment(horizontal="center")

    total, n, unknown = 0, 0, 0
    for r in rows:
        for p in (r.payees or []):
            bank, code = _bank_code(p.get("bank"))
            acct = re.sub(r"\D", "", str(p.get("account") or ""))
            amt = int(round(float(p.get("amount") or 0)))
            holder = (p.get("holder") or "").strip()
            mine = re.sub(r"\s+", "", holder)[:10]
            ws.append([code, bank, acct, amt, holder, SENDER_LABEL, mine])
            notes = []
            if not code:
                notes.append("은행 코드 모름 — 은행명 확인"); unknown += 1
            if len(acct) < 8:
                notes.append("계좌번호 자릿수 확인")
            if r.kind == "online" and r.va_due and r.va_due < datetime.now():
                notes.append("가상계좌 입금기한 지남")
            chk.append([r.request_no, KIND_LABEL.get(r.kind, r.kind), r.title or r.item_desc or "",
                        depts.get(r.department_id, ""), users_.get(r.requested_by, ""), bank, acct, holder, amt,
                        r.va_due.strftime("%Y-%m-%d %H:%M") if r.va_due else "", "긴급" if r.urgent else "",
                        " · ".join(notes)])
            for sh in (ws, chk):
                sh.cell(row=sh.max_row, column=3 if sh is ws else 7).number_format = "@"   # 앞자리 0 보존
                sh.cell(row=sh.max_row, column=4 if sh is ws else 9).number_format = "#,##0"
            if notes:
                for c in ws[ws.max_row]:
                    c.fill = warn
                for c in chk[chk.max_row]:
                    c.fill = warn
            total += amt; n += 1
    chk.append([]); chk.append(["합계", f"{len(rows)}건 · {n}명", "", "", "", "", "", "", total])
    chk.cell(row=chk.max_row, column=9).number_format = "#,##0"
    chk.cell(row=chk.max_row, column=1).font = Font(bold=True)
    for sh, widths in ((ws, [12, 12, 20, 14, 16, 16, 14]), (chk, [16, 10, 30, 14, 10, 12, 20, 16, 14, 18, 6, 30])):
        for i, w in enumerate(widths):
            sh.column_dimensions[chr(65 + i)].width = w

    for r in rows:
        await _event(db, r, "exported", user, f"이체 파일 받음 ({len(rows)}건 묶음)")
    await db.commit()

    buf = io.BytesIO(); wb.save(buf); buf.seek(0)
    fname = f"prepay-transfer-{datetime.now():%Y%m%d-%H%M}.xlsx"
    return StreamingResponse(buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"',
                                      "X-Transfer-Count": str(n), "X-Transfer-Total": str(total),
                                      "X-Unknown-Bank": str(unknown),
                                      "Access-Control-Expose-Headers": "X-Transfer-Count, X-Transfer-Total, X-Unknown-Bank"})


@router.get("", response_model=ApiResponse[list[dict]])
async def list_requests(
    box: str = Query("mine", pattern="^(mine|todo|all)$"),
    stage: Optional[str] = None,
    kind: Optional[str] = Query(None, pattern="^(online|vendor)$"),
    q: Optional[str] = Query(None, max_length=100),
    user: User = Depends(current_user), db: AsyncSession = Depends(get_db),
):
    query = select(PrepayRequest)
    if box == "mine":
        depts = await claim_department_ids(db, user)
        query = query.where(or_(PrepayRequest.requested_by == user.id,
                                PrepayRequest.department_id.in_(depts or {"-"})))
    elif box == "todo":
        stages = _todo_filter(user)
        if not stages:
            return ApiResponse(success=True, data=[])
        query = query.where(PrepayRequest.stage.in_(stages))
    else:
        if not sees_all(user):
            raise HTTPException(403, "전체 목록은 관재팀·재무팀·사장님만 볼 수 있습니다.")
    if stage:
        query = query.where(PrepayRequest.stage == stage)
    if kind:
        query = query.where(PrepayRequest.kind == kind)
    if q:
        like = f"%{q}%"
        query = query.where(or_(PrepayRequest.request_no.ilike(like), PrepayRequest.reason.ilike(like),
                                PrepayRequest.title.ilike(like),
                                PrepayRequest.seller_name.ilike(like), PrepayRequest.order_no.ilike(like),
                                PrepayRequest.new_vendor_name.ilike(like), PrepayRequest.item_desc.ilike(like)))
    rows = (await db.execute(query.order_by(PrepayRequest.urgent.desc(), PrepayRequest.requested_at.desc()).limit(300))).scalars().all()
    users, depts, vends = await _names(db, list(rows))
    return ApiResponse(success=True, data=[_out(r, users, depts, vends) for r in rows])


@router.get("/{rid}", response_model=ApiResponse[dict])
async def detail(rid: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    r = await _load(db, rid, user)
    # 담당자가 처음 열어 본 시각을 남긴다 (쪽지와 달리 '봤는지'가 기록된다)
    if r.stage in _todo_filter(user):
        seen = (await db.execute(select(func.count()).where(
            PrepayEvent.request_id == r.id, PrepayEvent.to_stage == "viewed",
            PrepayEvent.actor_id == user.id, PrepayEvent.from_stage == r.stage))).scalar()
        if not seen:
            await _event(db, r, "viewed", user)
            await db.commit()
    users, depts, vends = await _names(db, [r])
    data = _out(r, users, depts, vends, reveal=_can_see_rrn(user))
    data["checks"] = await _checks(db, r)
    atts = (await db.execute(select(PrepayAttachment).where(PrepayAttachment.request_id == r.id)
                             .order_by(PrepayAttachment.uploaded_at))).scalars().all()
    data["attachments"] = [{"id": a.id, "filename": a.filename, "content_type": a.content_type,
                            "file_size": int(a.file_size or 0), "kind": a.kind,
                            "uploaded_at": a.uploaded_at.isoformat() if a.uploaded_at else None} for a in atts]
    evs = (await db.execute(select(PrepayEvent).where(PrepayEvent.request_id == r.id)
                            .order_by(PrepayEvent.created_at))).scalars().all()
    actor = dict((await db.execute(select(User.id, func.coalesce(User.name, User.email))
                                   .where(User.id.in_({e.actor_id for e in evs if e.actor_id} or {"-"})))).all())
    data["events"] = [{"from": e.from_stage, "to": e.to_stage,
                       "to_label": {"viewed": "열람", "exported": "이체 파일 받음"}.get(e.to_stage) or STAGE_LABEL.get(e.to_stage, e.to_stage),
                       "actor": actor.get(e.actor_id), "memo": e.memo,
                       "at": e.created_at.isoformat() if e.created_at else None} for e in evs]
    data["can"] = {
        "review": r.stage == REQUESTED and _is(user, UserRole.reviewer),
        "approve": r.stage == CEO_PENDING and _is(user, UserRole.ceo),
        "pay": r.stage == APPROVED and _is(user, UserRole.finance),
        "close": r.stage == PAID and _is(user, UserRole.finance),
        "receive": r.stage == PAID and r.kind == "online" and not r.received_at
                   and (r.requested_by == user.id or user.role == UserRole.admin),
        "resubmit": r.stage == RETURNED and (r.requested_by == user.id or user.role == UserRole.admin),
        "cancel": r.stage in (REQUESTED, RETURNED, CEO_PENDING, APPROVED)
                  and (r.requested_by == user.id or _is(user, UserRole.reviewer)),
    }
    return ApiResponse(success=True, data=data)


@router.get("/{rid}/attachments/{aid}")
async def attachment(rid: str, aid: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    await _load(db, rid, user)
    a = (await db.execute(select(PrepayAttachment).where(PrepayAttachment.id == aid,
                                                          PrepayAttachment.request_id == rid))).scalar_one_or_none()
    if not a or not Path(a.stored_path).exists():
        raise HTTPException(404, "첨부파일을 찾을 수 없습니다.")
    return FileResponse(a.stored_path, media_type=a.content_type or "application/octet-stream", filename=a.filename)


# ── 요청자 ───────────────────────────────────────────────────────────────────
@router.post("", response_model=ApiResponse[dict], status_code=201)
async def create(
    data: str = Form(...),
    files: list[UploadFile] = File(default=[]),
    kinds: list[str] = Form(default=[]),
    user: User = Depends(current_user), db: AsyncSession = Depends(get_db),
):
    """선지급 요청 등록 — multipart: data(JSON) + files[] + kinds[]. 근거 자료는 300만 원 이상·미등록 업체만 필수."""
    body = _parse(data)
    d = await _validate(db, body)
    dept = d.pop("department_id") or user.department_id
    if not dept:
        raise HTTPException(422, "부서를 선택해 주세요.")
    if not await can_access_department(db, user, dept):
        raise HTTPException(403, "내 부서(또는 담당 부서)로만 요청할 수 있습니다.")
    r = PrepayRequest(id=str(uuid.uuid4()), request_no=await _new_no(db), stage=REQUESTED,
                      department_id=dept, requested_by=user.id, requested_at=datetime.now(), **d)
    need = _attach_required(r)
    if need and not [f for f in files if f and f.filename]:
        raise HTTPException(422, need)
    db.add(r)
    await db.flush()
    try:
        await _save_files(r, files, kinds, user, db)
        await _event(db, r, REQUESTED, user, frm=None)
        await db.commit()
        await _changed()
    except Exception:
        await db.rollback()
        import shutil
        shutil.rmtree(ATTACH_ROOT / r.id, ignore_errors=True)
        raise
    return ApiResponse(success=True, data={"id": r.id, "request_no": r.request_no})


@router.post("/{rid}/resubmit", response_model=ApiResponse[dict])
async def resubmit(
    rid: str, data: str = Form(...),
    files: list[UploadFile] = File(default=[]), kinds: list[str] = Form(default=[]),
    user: User = Depends(current_user), db: AsyncSession = Depends(get_db),
):
    """반려된 요청을 고쳐서 다시 올린다(첨부는 추가만)."""
    r = await _load(db, rid, user)
    _require_stage(r, RETURNED)
    if r.requested_by != user.id and user.role != UserRole.admin:
        raise HTTPException(403, "요청한 사람만 다시 올릴 수 있습니다.")
    body = _parse(data)
    if body.kind != r.kind:
        raise HTTPException(422, "요청 구분(온라인 주문·업체 입금·개인 지급)은 바꿀 수 없습니다. 취소 후 새로 요청해 주세요.")
    d = await _validate(db, body, old=r)
    d.pop("department_id", None)
    for k, v in d.items():
        setattr(r, k, v)
    need = _attach_required(r)
    has = (await db.execute(select(func.count()).where(PrepayAttachment.request_id == r.id))).scalar() or 0
    if need and not has and not [f for f in files if f and f.filename]:
        raise HTTPException(422, need)
    await _save_files(r, files, kinds, user, db)
    await _event(db, r, REQUESTED, user, "다시 올림")
    r.stage, r.return_reason, r.requested_at = REQUESTED, None, datetime.now()
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data={"id": r.id})


@router.post("/{rid}/cancel", response_model=ApiResponse[dict])
async def cancel(rid: str, body: ReasonBody, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    r = await _load(db, rid, user)
    _require_stage(r, REQUESTED, RETURNED, CEO_PENDING, APPROVED)
    if r.requested_by != user.id and not _is(user, UserRole.reviewer):
        raise HTTPException(403, "요청자 또는 관재팀만 취소할 수 있습니다.")
    await _event(db, r, CANCELLED, user, body.reason)
    r.stage = CANCELLED
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data={"id": r.id})


@router.post("/{rid}/received", response_model=ApiResponse[dict])
async def received(rid: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    r = await _load(db, rid, user)
    _require_stage(r, PAID)
    if r.requested_by != user.id and user.role != UserRole.admin:
        raise HTTPException(403, "요청한 사람만 수령 확인할 수 있습니다.")
    r.received_at = datetime.now()
    await _event(db, r, PAID, user, "물품 수령")
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data={"id": r.id})


# ── 관재팀 ───────────────────────────────────────────────────────────────────
@router.post("/review", response_model=ApiResponse[dict])
async def review(body: IdsBody, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """관재 확인 — 사장님 승인이 필요한 건은 ceo_pending, 아니면(월 한도 안 온라인 건) approved."""
    if not _is(user, UserRole.reviewer):
        raise HTTPException(403, "관재팀 권한이 필요합니다.")
    rows = (await db.execute(select(PrepayRequest).where(PrepayRequest.id.in_(body.ids)))).scalars().all()
    out = {"ceo_pending": 0, "approved": 0}
    for r in rows:
        _require_stage(r, REQUESTED)
        need, why = await _ceo_rule(db, r)
        r.ceo_required, r.ceo_reason = need, why
        r.reviewed_by, r.reviewed_at = user.id, datetime.now()
        to = CEO_PENDING if need else APPROVED
        await _event(db, r, to, user, (body.memo + " · " if body.memo else "") + why)
        if not need:
            r.approved_at = datetime.now()  # 사전 승인된 월 한도 안 — 승인자는 비워 둔다
        r.stage = to
        out[to] += 1
        await db.flush()  # 같은 묶음 안에서 한도 사용액이 누적되도록
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data=out)


@router.post("/{rid}/return", response_model=ApiResponse[dict])
async def return_(rid: str, body: ReasonBody, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """반려 — 관재팀(확인 대기)·사장님(승인 대기). 사유 필수."""
    r = await _load(db, rid, user)
    if r.stage == REQUESTED and _is(user, UserRole.reviewer):
        pass
    elif r.stage == CEO_PENDING and _is(user, UserRole.ceo):
        pass
    else:
        raise HTTPException(403, "지금 단계에서 반려할 권한이 없습니다.")
    await _event(db, r, RETURNED, user, body.reason)
    r.stage, r.return_reason = RETURNED, body.reason
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data={"id": r.id})


@router.post("/{rid}/close", response_model=ApiResponse[dict])
async def close(rid: str, body: CloseBody, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """증빙 확인 후 종결 — 재무팀. 어떤 증빙(승인번호·세금계산서 번호 등)인지 메모 필수."""
    if not _is(user, UserRole.finance):
        raise HTTPException(403, "증빙 확인은 재무팀 업무입니다.")
    r = await _load(db, rid, user)
    _require_stage(r, PAID)
    await _event(db, r, CLOSED, user, body.evidence_note)
    r.stage, r.evidence_note, r.closed_by, r.closed_at = CLOSED, body.evidence_note, user.id, datetime.now()
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data={"id": r.id})


# ── 사장님 ───────────────────────────────────────────────────────────────────
@router.post("/approve", response_model=ApiResponse[dict])
async def approve(body: IdsBody, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """지급승인 — 여러 건을 한 번에(지급일 일괄 승인)."""
    if not _is(user, UserRole.ceo):
        raise HTTPException(403, "사장님 승인 권한이 필요합니다.")
    rows = (await db.execute(select(PrepayRequest).where(PrepayRequest.id.in_(body.ids)))).scalars().all()
    for r in rows:
        _require_stage(r, CEO_PENDING)
        await _event(db, r, APPROVED, user, body.memo)
        r.stage, r.approved_by, r.approved_at = APPROVED, user.id, datetime.now()
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data={"approved": len(rows)})


# ── 재무팀 ───────────────────────────────────────────────────────────────────
@router.post("/paid", response_model=ApiResponse[dict])
async def paid(body: PaidBody, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """이체 완료 — 이체일 기록, 증빙 기한 시작."""
    if not _is(user, UserRole.finance):
        raise HTTPException(403, "재무팀 권한이 필요합니다.")
    pd = body.paid_date or date.today()
    if pd > date.today():
        raise HTTPException(422, "이체일은 오늘 이후일 수 없습니다.")
    rows = (await db.execute(select(PrepayRequest).where(PrepayRequest.id.in_(body.ids)))).scalars().all()
    closed = 0
    for r in rows:
        _require_stage(r, APPROVED)
        if r.evidence_type == "none":
            # 증빙이 원래 없는 건: 증빙 대기를 건너뛰고 바로 종결. 사유는 요청 때 받고 관재 확인 때 봤다.
            await _event(db, r, PAID, user, f"이체일 {pd:%Y-%m-%d}")
            note = f"증빙 없음 — {r.no_evidence_reason}"
            r.stage, r.paid_by, r.paid_date, r.evidence_due = PAID, user.id, pd, None
            await _event(db, r, CLOSED, user, note + " (이체 완료로 자동 종결)")
            r.stage, r.evidence_note, r.closed_by, r.closed_at = CLOSED, note, user.id, datetime.now()
            closed += 1
            continue
        r.evidence_due = evidence_due_for(r.kind, pd)
        await _event(db, r, PAID, user, f"이체일 {pd:%Y-%m-%d} · 증빙 기한 {r.evidence_due:%Y-%m-%d}")
        r.stage, r.paid_by, r.paid_date = PAID, user.id, pd
    await db.commit()
    await _changed()
    return ApiResponse(success=True, data={"paid": len(rows), "closed": closed})
