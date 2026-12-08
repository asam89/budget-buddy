"""Tell Budget Buddy: turn a sentence into grid updates.

"enbridge is 66.08 and elexicon is 120.01" becomes: set this month's actual
for the line matching "enbridge" to 66.08, and for "elexicon" to 120.01.

1. A deterministic reader handles the common shapes ("<name> is <amount>",
   "<name> <amount>", "<amount> for <name>", "<name> budget 70") and month
   words ("last month", "for november").
2. Names are matched to existing lines by fuzzy similarity, so typos like
   "elexicon" still find "Elexicon Energy".
3. Only when that isn't enough (no amounts found, or a name doesn't match)
   is the active AI provider asked, with the list of line names, to map the
   sentence onto lines. With Ollama this stays on the machine.

Nothing is written here: parse() returns proposals with the current value
next to the new one, and apply() writes the ones the person confirmed.
"""

import difflib
import logging
import re
from dataclasses import asdict, dataclass, field
from datetime import date, datetime
from typing import Optional

from sqlalchemy.orm import Session

from app.models import Budget, Category, Entity, ManualActual
from app.services.aggregation import year_grid

logger = logging.getLogger(__name__)

MATCH_THRESHOLD = 0.62
MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august",
          "september", "october", "november", "december"]
_MONTH_ABBR = {m[:3]: i + 1 for i, m in enumerate(MONTHS)}
_FILLER = re.compile(
    r"\b(?:is|was|were|are|=|paid|pay|spent|cost|costs|came to|bill|bills|the|my|our|for|of|at|to|"
    r"this month|last month|next month|month|actual|actuals|expected|budget|budgeted|set|put|"
    r"in|on|amount|total|about|around|approx|approximately)\b",
    re.I,
)
_AMOUNT = re.compile(r"(?<![\w.])\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?![\w%])")
# Commas split items, except inside numbers like 1,095.50.
_SPLIT = re.compile(r"\s*(?:,(?!\d{3}(?!\d))|;|\n|\band\b|\balso\b|\bplus\b|&)\s*", re.I)

AI_PROMPT = """Map this sentence about household bills and budget amounts onto the user's budget lines.
Lines (use these exact names): {lines}
Sentence: "{text}"
Return ONLY JSON: {{"items": [{{"line": <exact line name from the list, or null if none fits>,
"name_in_text": <the words the user used>, "amount": <number>, "field": "actual" or "expected",
"month": <1-12 if the sentence names a month, else null>}}]}}
"expected" only when the user says budget/expected/plan. Never invent amounts."""


@dataclass
class Proposal:
    text: str                       # the words this came from
    amount: float
    field: str                      # "actual" | "expected"
    year_month: str
    category_id: Optional[int] = None
    line: Optional[str] = None
    kind: Optional[str] = None
    entity_id: Optional[int] = None
    entity: Optional[str] = None
    current: Optional[float] = None  # what the grid shows now for that cell
    confidence: float = 0.0
    source: str = "rules"           # "rules" | "ai"
    note: Optional[str] = None


@dataclass
class ParseResult:
    proposals: list[Proposal] = field(default_factory=list)
    unparsed: list[str] = field(default_factory=list)
    used_ai: bool = False
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {"proposals": [asdict(p) for p in self.proposals], "unparsed": self.unparsed,
                "used_ai": self.used_ai, "warnings": self.warnings}


# ---------------------------------------------------------------------------
# Reading the sentence
# ---------------------------------------------------------------------------

def _month_in(text: str, base: date) -> Optional[str]:
    t = text.lower()
    if "last month" in t or "previous month" in t:
        y, m = (base.year - 1, 12) if base.month == 1 else (base.year, base.month - 1)
        return f"{y:04d}-{m:02d}"
    if "next month" in t:
        y, m = (base.year + 1, 1) if base.month == 12 else (base.year, base.month + 1)
        return f"{y:04d}-{m:02d}"
    for word in re.findall(r"[a-z]+", t):
        m = _MONTH_ABBR.get(word[:3]) if (word in MONTHS or (len(word) >= 3 and word in _MONTH_ABBR)) else None
        if m:
            # A month after the current one is assumed to be last year's.
            y = base.year if m <= base.month else base.year - 1
            return f"{y:04d}-{m:02d}"
    return None


def _strip_months(text: str) -> str:
    out = re.sub(r"\b(?:" + "|".join(MONTHS) + r")\b", " ", text, flags=re.I)
    return re.sub(r"\b(?:" + "|".join(_MONTH_ABBR) + r")\b\.?", " ", out, flags=re.I)


def _read_chunk(chunk: str) -> Optional[tuple[str, float, str]]:
    """One "<name> ... <amount>" piece -> (name, amount, field), or None."""
    amounts = list(_AMOUNT.finditer(chunk))
    if len(amounts) != 1:
        return None
    m = amounts[0]
    whole = m.group(1).replace(",", "")
    value = round(float(whole + ("." + m.group(2) if m.group(2) else "")), 2)
    field_ = "expected" if re.search(r"\b(budget|budgeted|expected|plan|planned)\b", chunk, re.I) else "actual"
    name = (chunk[:m.start()] + " " + chunk[m.end():])
    name = _FILLER.sub(" ", _strip_months(name))
    name = re.sub(r"[^\w&' -]", " ", name)
    name = re.sub(r"\s+", " ", name).strip(" -'")
    if not name or value <= 0:
        return None
    return name, value, field_


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9 ]", "", s.lower()).strip()


def match_line(name: str, lines: list[dict]) -> tuple[Optional[dict], float]:
    """Best line for a typed name: containment wins, else fuzzy similarity."""
    n = _norm(name)
    if not n:
        return None, 0.0
    best, best_score = None, 0.0
    for line in lines:
        ln = _norm(line["category_name"])
        if not ln:
            continue
        if n == ln:
            return line, 1.0
        words = ln.split()
        score = difflib.SequenceMatcher(None, n, ln).ratio()
        # "enbridge" vs "enbridge gas", "elexicon" vs "elexicon energy"
        if any(difflib.SequenceMatcher(None, n, w).ratio() >= 0.85 for w in words) or ln.startswith(n) or n in ln:
            score = max(score, 0.9)
        if score > best_score:
            best, best_score = line, score
    return (best, round(best_score, 2)) if best_score >= MATCH_THRESHOLD else (None, round(best_score, 2))


# ---------------------------------------------------------------------------
# Building proposals
# ---------------------------------------------------------------------------

def _grid_lines(db: Session, year: int, entity_id: Optional[int]) -> list[dict]:
    return year_grid(db, year, entity_id)


def _entity_for(db: Session, line: dict, entity_id: Optional[int]) -> Optional[Entity]:
    """Owned lines record under their owner; shared lines under the chosen or default business."""
    if line.get("entity_id"):
        return db.get(Entity, line["entity_id"])
    if entity_id:
        return db.get(Entity, entity_id)
    return db.query(Entity).filter(Entity.is_default == True).first()  # noqa: E712


def _fill(db: Session, p: Proposal, line: dict, entity_id: Optional[int]) -> None:
    ent = _entity_for(db, line, entity_id)
    p.category_id = line["category_id"]
    p.line = line["category_name"]
    p.kind = line["kind"]
    p.entity_id = ent.id if ent else None
    p.entity = ent.name if ent else None
    # Current value in that business's view of the grid.
    year, month = int(p.year_month[:4]), int(p.year_month[5:7])
    view = next((ln for ln in year_grid(db, year, p.entity_id) if ln["category_id"] == p.category_id), None)
    if view:
        cell = view["cells"][month - 1]
        p.current = cell["budget"] if p.field == "expected" else cell["effective"]


def parse(db: Session, text: str, *, year_month: Optional[str] = None,
          entity_id: Optional[int] = None, provider=None, today: Optional[date] = None) -> ParseResult:
    text = (text or "").strip()
    result = ParseResult()
    if not text:
        result.warnings.append("Type something like: enbridge is 66.08 and elexicon is 120.01")
        return result
    if len(text) > 1000:
        result.warnings.append("That's a lot of text. Try a few items at a time.")
        return result
    today = today or date.today()
    base = date(int(year_month[:4]), int(year_month[5:7]), 1) if year_month else today
    ym = _month_in(text, base) or base.strftime("%Y-%m")
    # Match against every line (not just the business on screen); each line
    # then records under its owner, or the chosen/default business if shared.
    lines = _grid_lines(db, int(ym[:4]), None)

    pending: list[str] = []
    for chunk in [c for c in _SPLIT.split(text) if c and c.strip()]:
        read = _read_chunk(chunk)
        if read is None:
            if _AMOUNT.search(chunk) or len(chunk.split()) > 1:
                pending.append(chunk.strip())
            continue
        name, value, field_ = read
        line, score = match_line(name, lines)
        p = Proposal(text=chunk.strip(), amount=value, field=field_, year_month=ym, confidence=score)
        if line:
            _fill(db, p, line, entity_id)
        else:
            p.note = f'No line matches "{name}". Pick one below.'
            pending.append(chunk.strip())
        result.proposals.append(p)

    if pending and provider is not None and lines:
        _ask_ai(db, result, text, ym, lines, entity_id, provider, base)
    result.unparsed = [c for c in pending if not any(p.text == c and p.category_id for p in result.proposals)
                       and not any(c in p.text or p.text in c for p in result.proposals if p.source == "ai")]
    if not result.proposals:
        result.warnings.append("Couldn't find any amounts to record. Try: enbridge is 66.08")
    return result


def _ask_ai(db, result: ParseResult, text, ym, lines, entity_id, provider, base) -> None:
    names = [ln["category_name"] for ln in lines]
    try:
        out = provider.complete_json(AI_PROMPT.format(lines=", ".join(names), text=text), max_tokens=600)
    except Exception as e:
        logger.warning("Assistant AI fallback failed: %s", e)
        result.warnings.append("The AI couldn't help with part of that; pick the lines yourself.")
        return
    items = out.get("items") if isinstance(out, dict) else out
    if not isinstance(items, list):
        return
    result.used_ai = True
    by_name = {ln["category_name"]: ln for ln in lines}
    for it in items:
        if not isinstance(it, dict):
            continue
        try:
            value = round(float(str(it.get("amount")).replace("$", "").replace(",", "")), 2)
        except (TypeError, ValueError):
            continue
        if value <= 0:
            continue
        said = str(it.get("name_in_text") or it.get("line") or "").strip()
        # Don't duplicate something the rules already matched.
        if any(p.category_id and abs(p.amount - value) < 0.005 and (said.lower() in p.text.lower())
               for p in result.proposals):
            continue
        field_ = "expected" if it.get("field") == "expected" else "actual"
        month = it.get("month")
        item_ym = ym
        if isinstance(month, int) and 1 <= month <= 12:
            y = base.year if month <= base.month else base.year - 1
            item_ym = f"{y:04d}-{month:02d}"
        line = by_name.get(it.get("line"))
        # Replace an unmatched rules proposal for the same words/amount.
        result.proposals = [p for p in result.proposals
                            if not (p.category_id is None and abs(p.amount - value) < 0.005)]
        p = Proposal(text=said or text, amount=value, field=field_, year_month=item_ym,
                     confidence=0.7 if line else 0.0, source="ai")
        if line:
            _fill(db, p, line, entity_id)
        else:
            p.note = f'No line matches "{said}". Pick one below.' if said else "Pick a line below."
        result.proposals.append(p)


# ---------------------------------------------------------------------------
# Writing confirmed changes
# ---------------------------------------------------------------------------

class AssistantError(ValueError):
    pass


def apply(db: Session, changes: list[dict]) -> dict:
    """Write confirmed changes: manual actuals and month budgets. All or nothing."""
    if not changes:
        raise AssistantError("Nothing to apply")
    written = {"actual": 0, "expected": 0}
    for ch in changes:
        cat = db.get(Category, ch.get("category_id"))
        if cat is None:
            raise AssistantError("Pick a line for every item")
        ym = str(ch.get("year_month") or "")
        if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", ym):
            raise AssistantError("Bad month")
        try:
            value = round(float(ch.get("amount")), 2)
        except (TypeError, ValueError):
            raise AssistantError("Bad amount")
        if value < 0:
            raise AssistantError("Amounts can't be negative")
        ent_id = ch.get("entity_id")
        if cat.entity_id is not None:
            ent_id = cat.entity_id  # owned lines always record under their owner
        if ent_id is None or db.get(Entity, ent_id) is None:
            default = db.query(Entity).filter(Entity.is_default == True).first()  # noqa: E712
            ent_id = default.id if default else None
        if ch.get("field") == "expected":
            row = db.query(Budget).filter(Budget.category_id == cat.id, Budget.is_active == True,  # noqa: E712
                                          Budget.year_month == ym, Budget.entity_id == ent_id).first()
            if row is None:
                db.add(Budget(category_id=cat.id, monthly_limit=value, year_month=ym, entity_id=ent_id))
            else:
                row.monthly_limit = value
            written["expected"] += 1
        else:
            row = db.query(ManualActual).filter(ManualActual.category_id == cat.id, ManualActual.year_month == ym,
                                                ManualActual.entity_id == ent_id).first()
            if row is None:
                db.add(ManualActual(category_id=cat.id, year_month=ym, amount=value, entity_id=ent_id,
                                    note="Entered with Tell Budget Buddy"))
            else:
                row.amount = value
                row.updated_at = datetime.utcnow()
            written["actual"] += 1
    db.commit()
    return {"actuals_written": written["actual"], "budgets_written": written["expected"]}
