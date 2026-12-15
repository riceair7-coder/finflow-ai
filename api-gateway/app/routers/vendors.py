import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.models.account import Department
from app.models.transaction import Transaction
from app.models.vendor import Vendor
from app.models.user import User
from app.services.auth_service import require_admin
from app.schemas.common import ApiResponse, PaginatedResponse, PaginationMeta
from app.schemas.vendor import VendorBulkAssignDepartment, VendorCreate, VendorOut, VendorUpdate

router = APIRouter()


@router.get("", response_model=PaginatedResponse[VendorOut])
async def list_vendors(
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=200),
    department_id: str | None = None,
    is_active: bool | None = None,
    search: str | None = None,
    db: AsyncSession = Depends(get_db),
):
    q = select(Vendor)
    if department_id:
        q = q.where(Vendor.department_id == department_id)
    if is_active is not None:
        q = q.where(Vendor.is_active == is_active)
    if search:
        q = q.where(
            Vendor.name.ilike(f"%{search}%")
            | Vendor.business_registration_no.ilike(f"%{search}%")
        )

    total_r = await db.execute(select(func.count()).select_from(q.subquery()))
    total = total_r.scalar() or 0

    q = q.offset((page - 1) * limit).limit(limit).order_by(Vendor.name)
    result = await db.execute(q)
    items = result.scalars().all()

    return PaginatedResponse(
        success=True,
        data=[VendorOut.model_validate(v) for v in items],
        meta=PaginationMeta(total=total, page=page, limit=limit, pages=(total + limit - 1) // limit),
    )


@router.post("", response_model=ApiResponse[VendorOut], status_code=201)
async def create_vendor(body: VendorCreate, db: AsyncSession = Depends(get_db)):
    existing = await db.execute(
        select(Vendor).where(Vendor.business_registration_no == body.business_registration_no)
    )
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=409, detail="이미 등록된 사업자등록번호입니다.")

    vendor = Vendor(id=str(uuid.uuid4()), **body.model_dump())
    db.add(vendor)
    await db.commit()
    await db.refresh(vendor)
    return ApiResponse(success=True, data=VendorOut.model_validate(vendor))


@router.get("/{vendor_id}", response_model=ApiResponse[VendorOut])
async def get_vendor(vendor_id: str, db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(Vendor).where(Vendor.id == vendor_id))
    vendor = result.scalar_one_or_none()
    if not vendor:
        raise HTTPException(status_code=404, detail="공급자를 찾을 수 없습니다.")
    return ApiResponse(success=True, data=VendorOut.model_validate(vendor))


@router.patch("/{vendor_id}", response_model=ApiResponse[VendorOut])
async def update_vendor(vendor_id: str, body: VendorUpdate, db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(Vendor).where(Vendor.id == vendor_id))
    vendor = result.scalar_one_or_none()
    if not vendor:
        raise HTTPException(status_code=404, detail="공급자를 찾을 수 없습니다.")

    for key, value in body.model_dump(exclude_none=True).items():
        setattr(vendor, key, value)
    await db.commit()
    await db.refresh(vendor)
    return ApiResponse(success=True, data=VendorOut.model_validate(vendor))


@router.delete("/{vendor_id}", response_model=ApiResponse[dict])
async def delete_vendor(vendor_id: str, db: AsyncSession = Depends(get_db), _a: User = Depends(require_admin)):
    result = await db.execute(select(Vendor).where(Vendor.id == vendor_id))
    vendor = result.scalar_one_or_none()
    if not vendor:
        raise HTTPException(status_code=404, detail="공급자를 찾을 수 없습니다.")
    vendor.is_active = False
    await db.commit()
    return ApiResponse(success=True, data={"id": vendor_id})


@router.post("/bulk-assign-department", response_model=ApiResponse[dict])
async def bulk_assign_department(
    body: VendorBulkAssignDepartment,
    db: AsyncSession = Depends(get_db),
):
    """선택한 공급자들의 담당 부서를 일괄 변경한다.

    department_id=None 이면 미배정 상태로 되돌림.
    """
    if not body.vendor_ids:
        return ApiResponse(
            success=True,
            data={"updated": 0, "transactions_updated": 0, "department_id": None},
        )

    # 부서 존재 검증
    dept_id = body.department_id or None
    if dept_id:
        d_row = await db.execute(select(Department).where(Department.id == dept_id))
        if not d_row.scalar_one_or_none():
            raise HTTPException(status_code=400, detail="부서를 찾을 수 없습니다.")

    v_rows = await db.execute(select(Vendor).where(Vendor.id.in_(body.vendor_ids)))
    vendors = v_rows.scalars().all()

    for v in vendors:
        v.department_id = dept_id

    # 옵션: 해당 공급자들의 기존 거래에도 부서 적용 (이미 다른 부서로 분류된 것도 덮어씀)
    transactions_updated = 0
    if body.apply_to_existing_transactions and body.vendor_ids:
        tx_result = await db.execute(
            update(Transaction)
            .where(Transaction.vendor_id.in_(body.vendor_ids))
            .values(department_id=dept_id)
        )
        transactions_updated = tx_result.rowcount or 0

    await db.commit()
    return ApiResponse(
        success=True,
        data={
            "updated": len(vendors),
            "transactions_updated": transactions_updated,
            "department_id": dept_id,
        },
    )


@router.get("/lookup/by-brn/{brn}", response_model=ApiResponse[VendorOut])
async def lookup_by_business_registration_no(brn: str, db: AsyncSession = Depends(get_db)):
    """사업자등록번호로 공급자 조회 — 거래 자동분류 시 사용"""
    clean_brn = brn.replace("-", "")
    result = await db.execute(
        select(Vendor).where(Vendor.business_registration_no == clean_brn)
    )
    vendor = result.scalar_one_or_none()
    if not vendor:
        raise HTTPException(status_code=404, detail="등록되지 않은 사업자입니다.")
    return ApiResponse(success=True, data=VendorOut.model_validate(vendor))
