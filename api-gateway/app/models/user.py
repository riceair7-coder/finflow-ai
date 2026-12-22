"""User 모델 — finflow 자체 인증.

역할(role):
    - admin: 전체 권한 + 사용자/부서 관리
    - reviewer: 관재팀 — 전 부서 열람, 부서 청구 확인/반려, 미배정 거래 부서 배정
    - finance: 재무팀 — 전 부서 열람, (예정) 지급 처리
    - ceo: 사장님 — 전 부서 열람, 지급승인
    - member: 부서 담당자 — 자기 부서(+지정된 담당 부서) 거래 청구
"""
import enum
import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, Enum, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


class UserRole(str, enum.Enum):
    admin = "admin"
    reviewer = "reviewer"
    finance = "finance"
    ceo = "ceo"
    member = "member"


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    email: Mapped[str] = mapped_column(String(200), unique=True, nullable=False)
    hashed_password: Mapped[str] = mapped_column(String(255), nullable=False)
    name: Mapped[str | None] = mapped_column(String(100))
    department_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    role: Mapped[UserRole] = mapped_column(Enum(UserRole), default=UserRole.member, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=func.now(), onupdate=func.now())
