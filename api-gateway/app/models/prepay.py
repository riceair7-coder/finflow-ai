"""선지급(사전 입금) 요청 — 온라인 주문(가상계좌), 업체 입금, 개인 지급(하역·인부 등).

단계(stage):
    requested   관재 확인 대기
    ceo_pending 사장님 승인 대기
    approved    이체 대기 (재무팀)
    paid        이체 완료 → 증빙 대기
    closed      증빙 확인 완료(종결)
    returned    반려 (요청자가 고쳐서 다시 올림)
    cancelled   취소
"""
import uuid
from datetime import date, datetime

from sqlalchemy import BigInteger, Boolean, Date, DateTime, ForeignKey, Numeric, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.types import JSON

from app.database import Base


class PrepayRequest(Base):
    __tablename__ = "prepay_requests"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    request_no: Mapped[str] = mapped_column(String(20), unique=True, nullable=False)
    kind: Mapped[str] = mapped_column(String(10), nullable=False)  # online | vendor | person
    stage: Mapped[str] = mapped_column(String(20), nullable=False, default="requested", index=True)

    department_id: Mapped[str | None] = mapped_column(String(36), index=True)
    requested_by: Mapped[str | None] = mapped_column(String(36), index=True)
    requested_at: Mapped[datetime | None] = mapped_column(DateTime)

    amount: Mapped[float] = mapped_column(Numeric(15, 2), nullable=False)
    title: Mapped[str | None] = mapped_column(String(300))       # 무엇을 (쪽지 첫 줄)
    item_desc: Mapped[str | None] = mapped_column(Text)          # 구매품·사용내역
    reason: Mapped[str | None] = mapped_column(Text)             # 비고
    work_date: Mapped[date | None] = mapped_column(Date)         # 사용일·작업일
    # 받는 사람(여러 명 가능): [{holder, bank, account, amount, rrn_enc?, rrn_mask?}]
    # 주민등록번호는 암호화(rrn_enc)해 두고 재무팀·관리자만 원문을 본다
    payees: Mapped[list | None] = mapped_column(JSON)
    desired_date: Mapped[date | None] = mapped_column(Date)
    urgent: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    urgent_reason: Mapped[str | None] = mapped_column(Text)
    evidence_type: Mapped[str] = mapped_column(String(20), nullable=False)

    # 온라인 구매(가상계좌)
    market: Mapped[str | None] = mapped_column(String(50))
    seller_name: Mapped[str | None] = mapped_column(String(200))
    order_no: Mapped[str | None] = mapped_column(String(100), index=True)
    product_url: Mapped[str | None] = mapped_column(Text)
    va_due: Mapped[datetime | None] = mapped_column(DateTime)
    cash_receipt_requested: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    # 업체 입금
    vendor_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("vendors.id", ondelete="SET NULL"))
    new_vendor_name: Mapped[str | None] = mapped_column(String(200))
    new_vendor_brn: Mapped[str | None] = mapped_column(String(12))

    # 결재·지급·증빙
    ceo_required: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    ceo_reason: Mapped[str | None] = mapped_column(Text)
    reviewed_by: Mapped[str | None] = mapped_column(String(36))
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime)
    approved_by: Mapped[str | None] = mapped_column(String(36))
    approved_at: Mapped[datetime | None] = mapped_column(DateTime)
    paid_by: Mapped[str | None] = mapped_column(String(36))
    paid_date: Mapped[date | None] = mapped_column(Date)
    evidence_due: Mapped[date | None] = mapped_column(Date, index=True)
    received_at: Mapped[datetime | None] = mapped_column(DateTime)
    closed_by: Mapped[str | None] = mapped_column(String(36))
    closed_at: Mapped[datetime | None] = mapped_column(DateTime)
    evidence_note: Mapped[str | None] = mapped_column(Text)
    no_evidence_reason: Mapped[str | None] = mapped_column(String(300))   # 증빙 없음일 때 사유(경조사비 등)
    return_reason: Mapped[str | None] = mapped_column(Text)

    created_at: Mapped[datetime] = mapped_column(DateTime, default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=func.now(), onupdate=func.now())


class PrepayEvent(Base):
    """단계 이동·열람 이력. to_stage='viewed'는 담당자가 처음 열어 본 기록."""
    __tablename__ = "prepay_events"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    request_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("prepay_requests.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    from_stage: Mapped[str | None] = mapped_column(String(20))
    to_stage: Mapped[str] = mapped_column(String(20), nullable=False)
    actor_id: Mapped[str | None] = mapped_column(String(36))
    memo: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=func.now())


class PrepayAttachment(Base):
    __tablename__ = "prepay_attachments"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    request_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("prepay_requests.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    stored_path: Mapped[str] = mapped_column(String(500), nullable=False)
    content_type: Mapped[str | None] = mapped_column(String(100))
    file_size: Mapped[int] = mapped_column(BigInteger, default=0)
    kind: Mapped[str | None] = mapped_column(String(40))
    uploaded_by: Mapped[str | None] = mapped_column(String(36))
    uploaded_at: Mapped[datetime] = mapped_column(DateTime, default=func.now())
