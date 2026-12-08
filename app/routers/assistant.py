"""Tell Budget Buddy: preview and apply updates written as a sentence."""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import User
from app.services import assistant
from app.services.ai_parser import _get_llm_provider
from app.utils.auth import get_current_user

router = APIRouter(prefix="/api/assistant", tags=["assistant"])


class ParseRequest(BaseModel):
    text: str
    year_month: Optional[str] = None   # the month on screen; month words in the text win
    entity_id: Optional[int] = None    # business on screen, for shared lines
    use_ai: bool = True


@router.post("/parse")
def parse_text(data: ParseRequest, db: Session = Depends(get_db), _user: User = Depends(get_current_user)):
    """Read the sentence and propose changes. Writes nothing."""
    provider = _get_llm_provider(db) if data.use_ai else None
    return assistant.parse(db, data.text, year_month=data.year_month, entity_id=data.entity_id,
                           provider=provider).to_dict()


class Change(BaseModel):
    category_id: Optional[int] = None
    year_month: str
    amount: float
    field: str = "actual"
    entity_id: Optional[int] = None


class ApplyRequest(BaseModel):
    changes: list[Change]


@router.post("/apply")
def apply_changes(data: ApplyRequest, db: Session = Depends(get_db), _user: User = Depends(get_current_user)):
    try:
        return assistant.apply(db, [c.model_dump() for c in data.changes])
    except assistant.AssistantError as e:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(e))
