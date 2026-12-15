import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.models.account import Department
from app.schemas.common import ApiResponse
from app.schemas.department import DepartmentCreate, DepartmentOut, DepartmentUpdate
from app.models.user import User
from app.models.workflow import DepartmentAssignee
from app.services.auth_service import require_admin
from pydantic import BaseModel

router = APIRouter()


@router.get("", response_model=ApiResponse[list[DepartmentOut]])
async def list_departments(
    is_active: bool | None = None,
    db: AsyncSession = Depends(get_db),
):
    q = select(Department)
    if is_active is not None:
        q = q.where(Department.is_active == is_active)
    q = q.order_by(Department.code)
    result = await db.execute(q)
    items = result.scalars().all()
    return ApiResponse(success=True, data=[DepartmentOut.model_validate(d) for d in items])


@router.post("", response_model=ApiResponse[DepartmentOut], status_code=201)
async def create_department(body: DepartmentCreate, db: AsyncSession = Depends(get_db), _a: User = Depends(require_admin)):
    existing = await db.execute(select(Department).where(Department.code == body.code))
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=409, detail="이미 존재하는 부서 코드입니다.")

    dept = Department(id=str(uuid.uuid4()), **body.model_dump())
    db.add(dept)
    await db.commit()
    await db.refresh(dept)
    return ApiResponse(success=True, data=DepartmentOut.model_validate(dept))


class AssigneesUpdate(BaseModel):
    user_ids: list[str]


@router.get("/assignees", response_model=ApiResponse[dict])
async def list_assignees(db: AsyncSession = Depends(get_db)):
    """부서별 청구 담당자 {department_id: [{id, name, email}]}."""
    r = await db.execute(
        select(DepartmentAssignee.department_id, User.id, User.name, User.email, User.is_active)
        .join(User, User.id == DepartmentAssignee.user_id)
        .order_by(User.name)
    )
    out: dict[str, list[dict]] = {}
    for dept_id, uid, name, email, active in r.all():
        out.setdefault(dept_id, []).append({"id": uid, "name": name, "email": email, "is_active": active})
    return ApiResponse(success=True, data=out)


@router.put("/{dept_id}/assignees", response_model=ApiResponse[dict])
async def set_assignees(
    dept_id: str,
    body: AssigneesUpdate,
    db: AsyncSession = Depends(get_db),
    _a: User = Depends(require_admin),
):
    """부서 청구 담당자 전체 교체."""
    d = (await db.execute(select(Department).where(Department.id == dept_id))).scalar_one_or_none()
    if not d:
        raise HTTPException(status_code=404, detail="부서를 찾을 수 없습니다.")
    ids = list(dict.fromkeys(body.user_ids))
    if ids:
        found = {u for (u,) in (await db.execute(select(User.id).where(User.id.in_(ids)))).all()}
        missing = [i for i in ids if i not in found]
        if missing:
            raise HTTPException(status_code=404, detail="존재하지 않는 사용자가 포함되어 있습니다.")
    existing = (await db.execute(select(DepartmentAssignee).where(DepartmentAssignee.department_id == dept_id))).scalars().all()
    keep = set(ids)
    for a in existing:
        if a.user_id not in keep:
            await db.delete(a)
    have = {a.user_id for a in existing}
    for uid in ids:
        if uid not in have:
            db.add(DepartmentAssignee(department_id=dept_id, user_id=uid))
    await db.commit()
    return ApiResponse(success=True, data={"department_id": dept_id, "user_ids": ids})


@router.get("/{dept_id}", response_model=ApiResponse[DepartmentOut])
async def get_department(dept_id: str, db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(Department).where(Department.id == dept_id))
    dept = result.scalar_one_or_none()
    if not dept:
        raise HTTPException(status_code=404, detail="부서를 찾을 수 없습니다.")
    return ApiResponse(success=True, data=DepartmentOut.model_validate(dept))


@router.patch("/{dept_id}", response_model=ApiResponse[DepartmentOut])
async def update_department(dept_id: str, body: DepartmentUpdate, db: AsyncSession = Depends(get_db), _a: User = Depends(require_admin)):
    result = await db.execute(select(Department).where(Department.id == dept_id))
    dept = result.scalar_one_or_none()
    if not dept:
        raise HTTPException(status_code=404, detail="부서를 찾을 수 없습니다.")

    for key, value in body.model_dump(exclude_none=True).items():
        setattr(dept, key, value)
    await db.commit()
    await db.refresh(dept)
    return ApiResponse(success=True, data=DepartmentOut.model_validate(dept))


@router.delete("/{dept_id}", response_model=ApiResponse[dict])
async def delete_department(dept_id: str, db: AsyncSession = Depends(get_db), _a: User = Depends(require_admin)):
    result = await db.execute(select(Department).where(Department.id == dept_id))
    dept = result.scalar_one_or_none()
    if not dept:
        raise HTTPException(status_code=404, detail="부서를 찾을 수 없습니다.")
    dept.is_active = False
    await db.commit()
    return ApiResponse(success=True, data={"id": dept_id})
