"""Inbox for outside tools (Muse, iPhone Shortcuts): send spending with an API token.

Authenticate with ``Authorization: Bearer bb_...`` (create tokens in Settings).
Everything sent here waits on the Review page until someone approves it.
"""

import base64
import binascii
from datetime import date as DateType
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import ApiToken
from app.services import assistant
from app.services.ai_parser import _get_llm_provider
from app.services.spending import (
    SpendingError, check_api_token, find_category, find_entity, record_spending, store_receipt,
    token_has_scope,
)

router = APIRouter(prefix="/api/ingest", tags=["ingest"])


def require_api_token(authorization: Optional[str] = Header(default=None),
                      db: Session = Depends(get_db)) -> ApiToken:
    raw = (authorization or "").removeprefix("Bearer ").strip()
    token = check_api_token(db, raw)
    if token is None:
        raise HTTPException(status_code=401, detail="Missing or invalid API token",
                            headers={"WWW-Authenticate": "Bearer"})
    return token


class IngestSpending(BaseModel):
    amount: float
    merchant: Optional[str] = None
    description: Optional[str] = None
    date: Optional[DateType] = None
    category: Optional[str] = None     # matched to an existing expense line by name
    business: Optional[str] = None     # matched to an entity by name; default if omitted
    notes: Optional[str] = None
    external_id: Optional[str] = None  # your own ID; resending it never duplicates
    receipt_base64: Optional[str] = None
    receipt_filename: Optional[str] = None
    receipt_content_type: Optional[str] = None


@router.post("/spending")
def ingest_spending(data: IngestSpending, db: Session = Depends(get_db),
                    token: ApiToken = Depends(require_api_token)):
    notes = data.notes
    cat = find_category(db, data.category)
    if data.category and cat is None:
        notes = ((notes + "\n") if notes else "") + f"Suggested category: {data.category}"
    ent = find_entity(db, data.business)
    if data.business and ent is None:
        notes = ((notes + "\n") if notes else "") + f"Suggested business: {data.business}"
    try:
        receipt_id = None
        if data.receipt_base64:
            try:
                raw = base64.b64decode(data.receipt_base64, validate=True)
            except (binascii.Error, ValueError):
                raise SpendingError("receipt_base64 isn't valid base64")
            receipt_id = store_receipt(db, raw, data.receipt_filename, data.receipt_content_type).id
        txn, created = record_spending(
            db, amount=data.amount, description=data.description or data.merchant or "",
            merchant=data.merchant, on_date=data.date, category_id=cat.id if cat else None,
            entity_id=ent.id if ent else None, notes=(notes or "") + f"\nSent by: {token.name}",
            receipt_id=receipt_id, source="api", pending=True, external_id=data.external_id,
        )
    except SpendingError as e:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(e))
    reason = None
    if not created:
        reason = ("external_id already received" if data.external_id and txn.dedup_hash and txn.dedup_hash.startswith("ext:")
                  else "this receipt was already recorded")
    return {"id": txn.id, "status": txn.review_status, "duplicate": not created, "duplicate_reason": reason,
            "category_matched": cat.name if cat else None, "business_matched": ent.name if ent else None}


class IngestTell(BaseModel):
    text: str
    apply: bool = False            # False: just say what would change. True: save it.
    year_month: Optional[str] = None


def _money(v: Optional[float]) -> str:
    return "—" if v is None else f"${v:,.2f}"


@router.post("/tell")
def ingest_tell(data: IngestTell, db: Session = Depends(get_db), token: ApiToken = Depends(require_api_token)):
    """Tell Budget Buddy for voice assistants (Siri, Shortcuts).

    Call once with apply=false to get a summary to confirm, then again with
    apply=true. Needs a token with "Allow budget updates" turned on.
    """
    if not token_has_scope(token, "budget"):
        raise HTTPException(status_code=403, detail="This token can't update budget amounts. "
                            "Create one with 'Allow budget updates' in Settings.")
    res = assistant.parse(db, data.text, year_month=data.year_month, provider=_get_llm_provider(db))
    ready = [p for p in res.proposals if p.category_id]
    unmatched = [p.text for p in res.proposals if not p.category_id] + res.unparsed
    month = lambda ym: __import__("calendar").month_abbr[int(ym[5:7])]  # noqa: E731
    lines = [f"{p.line} {month(p.year_month)} {'budget' if p.field == 'expected' else 'actual'}: "
             f"{_money(p.current)} → {_money(p.amount)}" for p in ready]
    summary = "; ".join(lines) if lines else "Nothing I could match."
    if unmatched:
        summary += f" Couldn't match: {', '.join(dict.fromkeys(unmatched))}."
    applied = None
    if data.apply and ready:
        applied = assistant.apply(db, [{"category_id": p.category_id, "year_month": p.year_month,
                                        "amount": p.amount, "field": p.field, "entity_id": p.entity_id}
                                       for p in ready])
        summary = "Saved. " + summary
    return {"summary": summary, "applied": applied, "matched": len(ready), "unmatched": unmatched,
            "proposals": res.to_dict()["proposals"], "warnings": res.warnings}
