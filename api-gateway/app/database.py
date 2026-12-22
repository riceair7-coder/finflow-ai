from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from app.config import settings

# SQLite는 check_same_thread=False 필요
connect_args = {"check_same_thread": False} if settings.database_url.startswith("sqlite") else {}

engine = create_async_engine(
    settings.database_url,
    echo=False,
    connect_args=connect_args,
)

AsyncSessionLocal = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
)


class Base(DeclarativeBase):
    pass


async def get_db() -> AsyncSession:
    async with AsyncSessionLocal() as session:
        try:
            yield session
        except Exception:
            await session.rollback()
            raise
        finally:
            await session.close()


async def create_tables() -> None:
    """SQLite 로컬 개발용 테이블 자동 생성"""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


async def migrate_schema() -> None:
    """기존 배포 환경의 누락 컬럼을 idempotent하게 추가한다.

    create_tables()는 신규 테이블만 만들고 컬럼은 추가하지 않으므로,
    여기서 ALTER TABLE IF NOT EXISTS로 점진적 변경을 적용한다.
    PostgreSQL >= 9.6 및 SQLite >= 3.35에서 IF NOT EXISTS 지원.
    """
    statements = [
        "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS supply_amount NUMERIC(15,2)",
        "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(15,2)",
        "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS is_prepaid BOOLEAN NOT NULL DEFAULT false",
        "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS paid_at DATE",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS department_id VARCHAR(36)",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS invoice_id VARCHAR(36)",
        "ALTER TABLE settlements ADD CONSTRAINT settlements_invoice_id_fkey "
        "FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE SET NULL",
        "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS department_id VARCHAR(36)",
        "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS settlement_id VARCHAR(36)",
        # 발급 정산-청구서 (legacy 1:1 컬럼은 호환용으로 유지; 새 코드는 settlements.invoice_id 사용)
        "ALTER TABLE invoices ADD CONSTRAINT invoices_settlement_id_key UNIQUE (settlement_id)",
        "ALTER TABLE invoices ADD CONSTRAINT invoices_settlement_id_fkey "
        "FOREIGN KEY (settlement_id) REFERENCES settlements(id) ON DELETE SET NULL",
        # 정산 첨부파일 테이블 (006) — 거래명세서/영수증/견적서 등
        """CREATE TABLE IF NOT EXISTS settlement_attachments (
            id VARCHAR(36) PRIMARY KEY,
            settlement_id VARCHAR(36) NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
            filename VARCHAR(255) NOT NULL,
            stored_path VARCHAR(500) NOT NULL,
            content_type VARCHAR(100),
            file_size BIGINT NOT NULL DEFAULT 0,
            kind VARCHAR(40),
            uploaded_by VARCHAR(36),
            uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        "CREATE INDEX IF NOT EXISTS ix_settlement_attachments_settlement_id "
        "ON settlement_attachments (settlement_id)",
        # 공급받는자 이메일 → 부서 매칭 (007)
        "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS buyer_email1 VARCHAR(200)",
        "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS buyer_email2 VARCHAR(200)",
        # 사용자 보조 이메일 테이블 (008)
        """CREATE TABLE IF NOT EXISTS user_secondary_emails (
            id VARCHAR(36) PRIMARY KEY,
            user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            email VARCHAR(200) NOT NULL UNIQUE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        "CREATE INDEX IF NOT EXISTS ix_user_secondary_emails_user_id "
        "ON user_secondary_emails (user_id)",
        # 결재 흐름 (009) — 역할 추가, 정산 단계/처리자, 부서 담당자, 단계 이력
        "ALTER TYPE userrole ADD VALUE IF NOT EXISTS 'reviewer'",
        "ALTER TYPE userrole ADD VALUE IF NOT EXISTS 'finance'",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS stage VARCHAR(20)",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS requested_by VARCHAR(36)",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS requested_at TIMESTAMP",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS return_reason TEXT",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS claimed_amount NUMERIC(15,2)",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS request_note TEXT",
        "CREATE INDEX IF NOT EXISTS ix_settlements_stage ON settlements (stage)",
        # 단계가 비어 있는 기존 정산을 status 기준으로 채운다 (idempotent — stage IS NULL만)
        """UPDATE settlements SET stage = CASE status::text
            WHEN 'paid' THEN 'paid'
            WHEN 'approved' THEN 'confirmed'
            WHEN 'rejected' THEN 'cancelled'
            ELSE 'requested' END
           WHERE stage IS NULL""",
        """CREATE TABLE IF NOT EXISTS department_assignees (
            id VARCHAR(36) PRIMARY KEY,
            department_id VARCHAR(36) NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
            user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT uq_department_assignee UNIQUE (department_id, user_id)
        )""",
        "CREATE INDEX IF NOT EXISTS ix_department_assignees_user_id ON department_assignees (user_id)",
        """CREATE TABLE IF NOT EXISTS settlement_events (
            id VARCHAR(36) PRIMARY KEY,
            settlement_id VARCHAR(36) NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
            from_stage VARCHAR(20),
            to_stage VARCHAR(20) NOT NULL,
            actor_id VARCHAR(36),
            memo TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        "CREATE INDEX IF NOT EXISTS ix_settlement_events_settlement_id ON settlement_events (settlement_id)",
        # 결재 흐름 (009) — 역할 추가, 정산 단계/처리자, 부서 담당자, 단계 이력
        "ALTER TYPE userrole ADD VALUE IF NOT EXISTS 'reviewer'",
        "ALTER TYPE userrole ADD VALUE IF NOT EXISTS 'finance'",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS stage VARCHAR(20)",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS requested_by VARCHAR(36)",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS requested_at TIMESTAMP",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS return_reason TEXT",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS claimed_amount NUMERIC(15,2)",
        "ALTER TABLE settlements ADD COLUMN IF NOT EXISTS request_note TEXT",
        "CREATE INDEX IF NOT EXISTS ix_settlements_stage ON settlements (stage)",
        # 단계가 비어 있는 기존 정산을 status 기준으로 채운다 (idempotent — stage IS NULL만)
        """UPDATE settlements SET stage = CASE status::text
            WHEN 'paid' THEN 'paid'
            WHEN 'approved' THEN 'confirmed'
            WHEN 'rejected' THEN 'cancelled'
            ELSE 'requested' END
           WHERE stage IS NULL""",
        """CREATE TABLE IF NOT EXISTS department_assignees (
            id VARCHAR(36) PRIMARY KEY,
            department_id VARCHAR(36) NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
            user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT uq_department_assignee UNIQUE (department_id, user_id)
        )""",
        "CREATE INDEX IF NOT EXISTS ix_department_assignees_user_id ON department_assignees (user_id)",
        """CREATE TABLE IF NOT EXISTS settlement_events (
            id VARCHAR(36) PRIMARY KEY,
            settlement_id VARCHAR(36) NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
            from_stage VARCHAR(20),
            to_stage VARCHAR(20) NOT NULL,
            actor_id VARCHAR(36),
            memo TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        "CREATE INDEX IF NOT EXISTS ix_settlement_events_settlement_id ON settlement_events (settlement_id)",
        # 선지급 요청 (010) — 사장님 역할. 테이블은 create_tables()가 만든다
        "ALTER TYPE userrole ADD VALUE IF NOT EXISTS 'ceo'",
        # 선지급 간편 요청 (011) — 받는 사람 여러 명, 개인 지급, 제목·작업일. 계좌는 payees로 옮김
        "ALTER TABLE prepay_requests ADD COLUMN IF NOT EXISTS title VARCHAR(300)",
        "ALTER TABLE prepay_requests ADD COLUMN IF NOT EXISTS work_date DATE",
        "ALTER TABLE prepay_requests ADD COLUMN IF NOT EXISTS payees JSON",
        "ALTER TABLE prepay_requests ALTER COLUMN reason DROP NOT NULL",
        "ALTER TABLE prepay_requests ADD COLUMN IF NOT EXISTS no_evidence_reason VARCHAR(300)",
        "ALTER TABLE prepay_requests DROP COLUMN IF EXISTS va_bank",
        "ALTER TABLE prepay_requests DROP COLUMN IF EXISTS va_account",
        "ALTER TABLE prepay_requests DROP COLUMN IF EXISTS va_holder",
        "ALTER TABLE prepay_requests DROP COLUMN IF EXISTS bank_name",
        "ALTER TABLE prepay_requests DROP COLUMN IF EXISTS bank_account",
        "ALTER TABLE prepay_requests DROP COLUMN IF EXISTS bank_holder",
    ]
    # 각 statement를 별도 트랜잭션으로 — 하나가 실패해도(이미 존재 등) 후속은 진행
    for sql in statements:
        try:
            async with engine.begin() as conn:
                await conn.exec_driver_sql(sql)
        except Exception:
            pass
