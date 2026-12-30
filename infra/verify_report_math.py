#!/usr/bin/env python3
"""Check newline-delimited {payload, report} pairs, or the isolated Worker fixture."""
import json
from pathlib import Path
import sqlite3
import sys

import report_math as rm


def raw_rows(payload):
    """Project only the fields needed for the recount. No emails or codes."""
    return {
        "visits": [{"at": v["started_at"], "id": v["visit_id"],
                    "channel": (v.get("utm_source") or "direct", v.get("utm_campaign") or "organic", v.get("ad_id") or "none")}
                   for v in payload["visits"]],
        "exposures": [{"attempt": e["attempt_id"], "step": e["step_index"], "answered": e["answered_at"]}
                      for e in payload["exposures"]],
        "offers": [{"id": o["offer_id"], "visit": o["visit_id"], "at": o["offered_at"], "discount": o["discount_cents"],
                    "arm": o["arm"], "propensity": o["propensity_score"], "unsubscribed": o["unsubscribed"],
                    "answers": {int(k): v for k, v in o["answers"].items()}} for o in payload["offers"]],
        "orders": [{"offer": o["offer_id"], "visit": o["visit_id"], "at": o["ordered_at"], "net": o["net_paid_cents"],
                    "kit": o["cogs_cents"]} for o in payload["orders"]],
    }


def check(report, rows, withheld=False):
    """`withheld`: the Worker serves null for a rate on fewer than 20 people, so a null there is not compared."""
    results = rm.compare(report, rows)
    if withheld:
        results = [r for r in results if not (r[1] is None and r[2] is not None)]
    bad = [(path, str(got)[:150], str(want)[:150]) for path, got, want, ok in results if not ok]
    proof = report["proof"]
    if bool(proof.get("randomization_reason")) != (proof["randomization"] == "failed"):
        bad.append("missing or unexpected randomization reason")
    if proof["randomization"] != "passed" and proof["findings"]:
        bad.append("headlines before randomization passed")
    for row in proof["discount_response"]:
        result = row["result"]
        if result and not result["best_is_clear"] and result["need"] != "not_clear_yet":
            bad.append("discount verdict without a clear profit winner")
    for finding in proof["findings"]:
        if finding["kind"] == "combination_predicts_buying":
            bad.append("exploratory pair in headlines")
        if finding["strength"] == "proven" and finding["kind"] != "answer_predicts_buying":
            bad.append("proof label outside a predictive association")
    if bad:
        raise AssertionError(f"{len(bad)} discrepancies in {len(results)} comparisons (path, engine, recount): {bad[:8]}")
    return len(results)


def check_worker_fixture(persist, report):
    """Read the verifier's temporary D1 before or after its bulk seed."""
    for path in Path(persist).resolve().rglob("*.sqlite"):
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='v2_offers'").fetchone():
                continue
            db.row_factory = sqlite3.Row
            # These fixtures have no repeat attempts. Never count the synthetic sentinel.
            rows = {
                "visits": [{"id": v["id"], "at": v["started_at"],
                            "channel": (v["utm_source"] or "direct", v["utm_campaign"] or "organic", v["ad_id"] or "none")}
                           for v in db.execute("""
                    SELECT a.id, a.started_at, v.utm_source, v.utm_campaign, v.ad_id
                    FROM v2_quiz_attempts a JOIN v2_visitors v ON a.visitor_id=v.id
                    WHERE a.is_synthetic=0 AND v.is_synthetic=0
                """)],
                "exposures": db.execute("""
                    SELECT attempt_id AS attempt, step_index AS step, answered_at AS answered
                    FROM v2_question_exposures WHERE is_synthetic=0 AND state='answered'
                """).fetchall(),
                "offers": [{**o, "answers": {int(k): v for k, v in json.loads(o["answers_json"]).items()}}
                           for o in db.execute("""
                    SELECT o.id, o.first_attempt_id AS visit, o.arm, o.propensity_score AS propensity, o.discount_cents AS discount,
                           o.issued_at AS at, p.unsubscribed_at IS NOT NULL AS unsubscribed, a.answers_json
                    FROM v2_offers o JOIN v2_quiz_attempts a ON a.id=o.first_attempt_id
                    JOIN v2_people p ON p.id=o.person_id WHERE o.is_synthetic=0
                """)],
                "orders": db.execute("""
                    SELECT offer_id AS offer, attempt_id AS visit, purchased_at AS at, net_cents AS net, cogs_cents AS kit
                    FROM v2_orders WHERE is_synthetic=0
                """).fetchall(),
            }
            return check(report, rows, withheld=True)
        finally:
            db.close()
    raise AssertionError("isolated D1 database not found")


if __name__ == "__main__":
    total = 0
    for line in sys.stdin:
        pair = json.loads(line)
        report, payload = pair["report"], pair["payload"]
        if payload.get("now_ms", report["generated_at"]) != report["generated_at"]:
            raise AssertionError("report and source rows have different observation times")
        if any(row.get("is_synthetic", False) != (report["scope"] == "synthetic")
               for table in ("visits", "exposures", "offers", "orders") for row in payload[table]):
            raise AssertionError("source rows from a different scope")
        total += check(report, raw_rows(payload))
    if not total:
        sys.exit("Provide newline-delimited JSON {payload, report} pairs on stdin.")
    print(f"PASS: {total} report values independently recomputed")
