"""결재 흐름(부서 청구 → 관재 확인 → 재무 지급) 보조 테이블."""
import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class DepartmentAssignee(Base):
    """부서 청구 담당자. 한 부서에 여러 명, 한 사람이 여러 부서를 맡을 수 있다.

    계정이 없는 부서(AP·BP 등)도 다른 부서 사람을 담당자로 지정하면 그 사람의 '할 일'에 뜬다.
    """
    __tablename__ = "department_assignees"
    __table_args__ = (UniqueConstraint("department_id", "user_id", name="uq_department_assignee"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    department_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("departments.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, default=func.now())


class SettlementEvent(Base):
    """청구 건의 단계 이동 이력 (누가, 어느 단계에서 어느 단계로, 메모)."""
    __tablename__ = "settlement_events"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    settlement_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("settlements.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    from_stage: Mapped[str | None] = mapped_column(String(20))
    to_stage: Mapped[str] = mapped_column(String(20), nullable=False)
    actor_id: Mapped[str | None] = mapped_column(String(36))
    memo: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=func.now())
