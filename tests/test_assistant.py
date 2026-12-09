"""Tell Budget Buddy: sentence -> proposals -> apply."""

from datetime import date
from unittest.mock import patch

import pytest

from app.models import Budget, Category, Entity, ManualActual
from app.services.assistant import match_line, parse

TODAY = date(2026, 12, 8)


@pytest.fixture
def books(db_session):
    personal = Entity(name="Personal", entity_type="personal", is_default=True)
    realesam = Entity(name="Realesam", entity_type="business")
    db_session.add_all([personal, realesam])
    db_session.commit()
    cats = {n: Category(name=n, kind="expense", entity_id=e) for n, e in [
        ("Enbridge Gas", None), ("Elexicon Energy", None), ("Bell Internet", None),
        ("Property Tax - Grayson", realesam.id), ("Groceries", None)]}
    db_session.add_all(cats.values())
    db_session.commit()
    return {"personal": personal, "realesam": realesam, **cats}


def _by_line(res):
    return {p.line: p for p in res.proposals}


def test_the_example_sentence(db_session, books):
    res = parse(db_session, "enbridge is 66.08 and elexicon is 120.01", today=TODAY)
    got = _by_line(res)
    assert set(got) == {"Enbridge Gas", "Elexicon Energy"}
    assert got["Enbridge Gas"].amount == 66.08 and got["Elexicon Energy"].amount == 120.01
    assert all(p.year_month == "2026-12" and p.field == "actual" for p in res.proposals)
    assert all(p.entity == "Personal" for p in res.proposals)   # shared lines -> default business
    assert res.used_ai is False and res.unparsed == []


@pytest.mark.parametrize("text,line,amount", [
    ("Enbridge: $66.08", "Enbridge Gas", 66.08),
    ("paid elexcon 120", "Elexicon Energy", 120.0),
    ("66.08 for enbridge", "Enbridge Gas", 66.08),
    ("bell internet was $1,095.50", "Bell Internet", 1095.50),
    ("groceries 412.3", "Groceries", 412.30),
])
def test_sentence_shapes(db_session, books, text, line, amount):
    res = parse(db_session, text, today=TODAY)
    assert len(res.proposals) == 1
    p = res.proposals[0]
    assert (p.line, p.amount) == (line, amount)


def test_months_budgets_and_owned_lines(db_session, books):
    res = parse(db_session, "enbridge was 80 last month", today=TODAY)
    assert res.proposals[0].year_month == "2026-11"
    res = parse(db_session, "elexicon 99 for march", today=TODAY)
    assert res.proposals[0].year_month == "2026-03"
    res = parse(db_session, "set enbridge budget to 70", today=TODAY)
    assert res.proposals[0].field == "expected" and res.proposals[0].amount == 70
    res = parse(db_session, "property tax 310", today=TODAY, entity_id=books["personal"].id)
    assert res.proposals[0].entity == "Realesam"                 # owned line keeps its owner
    res = parse(db_session, "enbridge 50", year_month="2026-10", entity_id=books["realesam"].id, today=TODAY)
    assert res.proposals[0].year_month == "2026-10" and res.proposals[0].entity == "Realesam"


def test_shows_current_value(db_session, books):
    db_session.add(ManualActual(category_id=books["Enbridge Gas"].id, entity_id=books["personal"].id,
                                year_month="2026-12", amount=61.0))
    db_session.commit()
    assert parse(db_session, "enbridge 66.08", today=TODAY).proposals[0].current == 61.0


def test_unmatched_names_ask_the_user_or_the_ai(db_session, books):
    res = parse(db_session, "netflix 18.99", today=TODAY)
    p = res.proposals[0]
    assert p.category_id is None and "No line matches" in p.note and res.unparsed == ["netflix 18.99"]

    class FakeAI:
        def complete_json(self, prompt, schema=None, max_tokens=4096):
            assert "Enbridge Gas" in prompt
            return {"items": [{"line": "Enbridge Gas", "name_in_text": "the gas bill", "amount": 66.08,
                               "field": "actual", "month": 11}]}

    res = parse(db_session, "the gas bill came in at sixty six oh eight, 66.08, for november", today=TODAY,
                provider=FakeAI())
    assert res.used_ai and len(res.proposals) == 1
    p = res.proposals[0]
    assert (p.line, p.amount, p.year_month, p.source) == ("Enbridge Gas", 66.08, "2026-11", "ai")

    class BrokenAI:
        def complete_json(self, *a, **k):
            raise RuntimeError("down")
    res = parse(db_session, "netflix 18.99", today=TODAY, provider=BrokenAI())
    assert res.proposals[0].category_id is None and any("AI" in w for w in res.warnings)


def test_nothing_to_read(db_session, books):
    assert parse(db_session, "", today=TODAY).warnings
    assert "Couldn't find any amounts" in parse(db_session, "hello there", today=TODAY).warnings[0]


def test_match_line_threshold():
    lines = [{"category_name": "Enbridge Gas"}, {"category_name": "Groceries"}]
    assert match_line("enbrige", lines)[0]["category_name"] == "Enbridge Gas"
    assert match_line("mortgage", lines)[0] is None


def test_endpoints_preview_then_apply(client, db_session, books):
    with patch("app.routers.assistant._get_llm_provider", return_value=None):
        body = client.post("/api/assistant/parse", json={"text": "enbridge is 66.08 and elexicon is 120.01",
                                                         "year_month": "2026-12"}).json()
    assert db_session.query(ManualActual).count() == 0          # preview writes nothing
    changes = [{k: p[k] for k in ("category_id", "year_month", "amount", "field", "entity_id")} for p in body["proposals"]]
    r = client.post("/api/assistant/apply", json={"changes": changes})
    assert r.json() == {"actuals_written": 2, "budgets_written": 0}
    rows = {r.category_id: r.amount for r in db_session.query(ManualActual).all()}
    assert rows == {books["Enbridge Gas"].id: 66.08, books["Elexicon Energy"].id: 120.01}
    # applying again updates in place
    changes[0]["amount"] = 70
    client.post("/api/assistant/apply", json={"changes": changes})
    assert db_session.query(ManualActual).count() == 2

    budget = client.post("/api/assistant/apply", json={"changes": [
        {"category_id": books["Enbridge Gas"].id, "year_month": "2026-12", "amount": 75, "field": "expected"}]})
    assert budget.json()["budgets_written"] == 1 and db_session.query(Budget).one().monthly_limit == 75
    # owned line is written under its owner even if another business is sent
    client.post("/api/assistant/apply", json={"changes": [
        {"category_id": books["Property Tax - Grayson"].id, "year_month": "2026-12", "amount": 310,
         "entity_id": books["personal"].id}]})
    row = db_session.query(ManualActual).filter_by(category_id=books["Property Tax - Grayson"].id).one()
    assert row.entity_id == books["realesam"].id

    assert client.post("/api/assistant/apply", json={"changes": [{"year_month": "2026-12", "amount": 5}]}).status_code == 422
    assert client.post("/api/assistant/apply", json={"changes": []}).status_code == 422


def test_voice_endpoint_needs_budget_permission_and_confirms_first(client, db_session, books):
    from fastapi.testclient import TestClient
    from app.main import app
    from app.models import User
    from app.utils.auth import get_current_user
    u = db_session.query(User).first()
    u.is_admin = True
    db_session.commit()
    plain = client.post("/api/spending/tokens", json={"name": "Muse"}).json()
    siri = client.post("/api/spending/tokens", json={"name": "Siri", "allow_budget_updates": True}).json()
    assert plain["scopes"] == "spending" and siri["scopes"] == "spending,budget"
    saved = app.dependency_overrides.pop(get_current_user)
    try:
        c = TestClient(app)
        body = {"text": "enbridge is 66.08 and elexicon is 120.01 and netflix 18", "year_month": "2026-12"}
        assert c.post("/api/ingest/tell", json=body, headers={"Authorization": f"Bearer {plain['token']}"}).status_code == 403
        h = {"Authorization": f"Bearer {siri['token']}"}
        with patch("app.routers.ingest._get_llm_provider", return_value=None):
            preview = c.post("/api/ingest/tell", json=body, headers=h).json()
            assert preview["applied"] is None and preview["matched"] == 2
            assert "Enbridge Gas Dec actual: — → $66.08" in preview["summary"]
            assert "Couldn't match: netflix 18" in preview["summary"]
            assert db_session.query(ManualActual).count() == 0
            done = c.post("/api/ingest/tell", json={**body, "apply": True}, headers=h).json()
        assert done["applied"] == {"actuals_written": 2, "budgets_written": 0} and done["summary"].startswith("Saved.")
        assert db_session.query(ManualActual).count() == 2
    finally:
        app.dependency_overrides[get_current_user] = saved
