#!/usr/bin/env python3
"""Minimal, maximum-coverage isolated invariant suite for the Orient Sleep Cloudflare Worker.
Verifies every production safeguard, regression fix, and performance invariant with ZERO real mail,
ZERO real Stripe traffic, and ZERO production D1 writes.
"""
import csv
import hashlib
import hmac
import html
import json
import os
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone

from verify_report_math import check_worker_fixture


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


PORT = int(os.environ.get("VERIFY_WORKER_PORT") or free_port())
BASE = f"http://127.0.0.1:{PORT}"
TEAM_SECRET = "isolated-team-key-99"
WH_SECRET = "whsec_isolated_test_secret_99"
STRIPE_KEY = "sk_test_isolated_dummy_key_000"


def req(method: str, path: str, body=None, headers=None):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        if isinstance(body, (bytes, bytearray)):
            data = bytes(body)
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(f"{BASE}{path}", data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(r, timeout=20) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, json.loads(raw)
            except Exception:
                return resp.status, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


DAILY_TOTALS = {
    "visits": "total_visits", "quiz_completed": "quiz_completed", "offers": "total_offers",
    "orders": "total_orders", "net_revenue_cents": "total_net_revenue_cents",
}


def check_daily(rep):
    """Daily series is gapless in UTC, ends on the report date, and adds up to the headline KPIs."""
    days = [date.fromisoformat(p["day"]) for p in rep["daily"]]
    assert days[-1] == datetime.fromtimestamp(rep["generated_at"] / 1000, timezone.utc).date(), f"Daily must end on the report date: {days[-1]}"
    assert all((b - a).days == 1 for a, b in zip(days, days[1:])), "Daily must have one entry per calendar day"
    for field, kpi in DAILY_TOTALS.items():
        total = sum(p[field] for p in rep["daily"])
        assert total == rep["kpis"][kpi], f"Daily {field}={total} must equal {kpi}={rep['kpis'][kpi]}"


def sign_stripe(secret: str, payload: str) -> str:
    ts = int(time.time())
    sig = hmac.new(secret.encode(), f"{ts}.{payload}".encode(), hashlib.sha256).hexdigest()
    return f"t={ts},v1={sig}"


def check_onboarding(onb: dict) -> None:
    """Shape and gating that must hold in both scopes, whatever the data."""
    kinds = ["quiz_leak", "stall", "best_question", "channel_leak", "behaviour_signal"]
    assert [f["kind"] for f in onb["findings"]] == kinds
    assert [len(onb[k]) for k in ("survival", "hesitation", "question_value", "gaps")] == [5, 10, 10, 3]
    assert [len(onb["arrivals"][k]) for k in ("hours", "days", "cells")] == [24, 7, 168]
    basis = onb["basis"]
    assert basis["attempts"] == basis["people"] + basis["extra_attempts_excluded"]
    floor = onb["minimums"]["group"]
    assert floor == 20

    def walk(node):
        if isinstance(node, list):
            for item in node:
                walk(item)
        elif isinstance(node, dict):
            if "ci_low" in node and "rate" in node:
                assert node["count"] <= node["n"], node
                assert node["status"] == ("ready" if node["n"] >= floor else "pending"), node
                assert (node["rate"] is None) == (node["status"] == "pending"), node
                if node["rate"] is not None:
                    assert 0 <= node["ci_low"] <= node["rate"] <= node["ci_high"] <= 1, node
            if node.get("status") == "pending":
                shown = [k for k in ("value", "median_ms", "diff_pp", "q_value", "signal_bits", "finish_rate") if node.get(k) is not None]
                assert not shown or (shown == ["median_ms"] and "question" in node), f"Pending row shows {shown}: {node}"
            for item in node.values():
                walk(item)

    walk(onb)
    assert all(row["count"] >= onb["minimums"]["path"] for k in ("nodes", "links", "top_paths") for row in onb["paths"][k])


def main(persist):
    os.environ.update(WRANGLER_SEND_METRICS="false", WRANGLER_HIDE_BANNER="true", CLOUDFLARE_CF_FETCH_ENABLED="false")
    repo = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    worker_dir = os.path.join(repo, "apps", "worker")
    wrangler = os.path.join(worker_dir, "node_modules", ".bin", "wrangler")

    # 1. Dry-run bundle exports inbound email() rejection handler
    dry_js_path = os.path.join(worker_dir, "dist-dry-run", "index.js")
    assert os.path.exists(dry_js_path), "Run npm --prefix apps/worker run dry-run first"
    dry_js = open(dry_js_path, encoding="utf-8").read()
    assert "setReject(" in dry_js and "This address does not accept replies." in dry_js
    print("[PASS 1/11] Worker bundle exports inbound email() rejection for noreply@orientsleep.com")

    # 2. Prepare clean isolated local D1
    schema = os.path.join(persist, "schema.sql")
    with open(schema, "w", encoding="utf-8") as out:
        for migration in ("0003_orient_v2.sql", "0004_hardening_indexes.sql", "0005_onboarding_and_offer_indexes.sql", "0006_landing_views.sql"):
            with open(os.path.join(worker_dir, "migrations", migration), encoding="utf-8") as src:
                print(src.read(), file=out)
    subprocess.run(
        [wrangler, "d1", "execute", "DB", "--local", "--persist-to", persist, "--file", schema],
        cwd=worker_dir, check=True, stdout=subprocess.DEVNULL,
    )

    cmd = [
        wrangler, "dev", "--local", "--port", str(PORT),
        "--persist-to", persist, "--show-interactive-dev-session=false",
        "--var", "CHECKOUT_MODE:stripe-test",
        "--var", "MAIL_MODE:preview",
        "--var", "TURNSTILE_SITE_KEY:",
        "--var", "TURNSTILE_SECRET_KEY:",
        "--var", "RESULT_WRITER:rules_fallback",
        "--var", f"TEAM_KEY:{TEAM_SECRET}",
        "--var", f"STRIPE_TEST_SECRET_KEY:{STRIPE_KEY}",
        "--var", f"STRIPE_TEST_WEBHOOK_SECRET:{WH_SECRET}",
    ]
    proc = subprocess.Popen(cmd, cwd=worker_dir, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    try:
        for _ in range(120):
            if proc.poll() is not None:
                raise AssertionError("wrangler exited before becoming healthy")
            try:
                st, health = req("GET", "/api/health")
                if st == 200 and isinstance(health, dict) and health.get("ok"):
                    break
            except Exception:
                pass
            time.sleep(0.5)
        else:
            raise AssertionError("workerd did not become healthy")
        assert health["checkout"] == "stripe-test" and health["team_protected"] is True
        print(f"[PASS 2/11] /api/health healthy (checkout=stripe-test, team_protected=True)")

        # 3. TEAM_KEY auth + synthetic cache speedup + export endpoint
        assert req("GET", "/api/team/report?scope=synthetic")[0] == 401
        assert req("GET", "/api/team/report?scope=synthetic", headers={"Authorization": "Bearer wrong"})[0] == 401
        hdr = {"Authorization": f"Bearer {TEAM_SECRET}"}
        t0 = time.monotonic()
        st, syn1 = req("GET", "/api/team/report?scope=synthetic", headers=hdr)
        cold_ms = (time.monotonic() - t0) * 1000
        assert st == 200 and syn1["scope"] == "synthetic" and len(syn1["intent_leaderboard"]) == 40
        assert any(r.get("is_zero_cac") is True and r.get("channel_action") == "organic" for r in syn1["ad_attribution"]), "Expected zero-CAC organic/referral row in synthetic ad_attribution"
        assert all("max_cac_cents" in r and r.get("channel_action") in ("organic", "scale", "hold", "pause") for r in syn1["ad_attribution"]), "Expected max_cac_cents and valid channel_action on all synthetic ad_attribution rows"
        sim_onb = syn1["onboarding"]
        check_onboarding(sim_onb)
        assert all(f["status"] == "ready" for f in sim_onb["findings"]) and sim_onb["landing"]["recorded"] is True
        assert next(q for q in sim_onb["question_value"] if q["question"]["question_key"] == "q7_readiness")["signal_proven"] is True
        assert sim_onb["paths"]["nodes"] and sim_onb["second_thoughts"]["people"]["count"] > 0
        check_daily(syn1)
        assert 30 <= len(syn1["daily"]) <= 32, f"Expected about 30 simulated days, got {len(syn1['daily'])}"
        assert req("GET", "/api/team/report?scope=real", headers=hdr)[1]["daily"] == [], "Live daily must be empty before any live traffic"
        t1 = time.monotonic()
        st, syn2 = req("GET", "/api/team/report?scope=synthetic", headers=hdr)
        warm_ms = (time.monotonic() - t1) * 1000
        assert st == 200 and warm_ms < 250, f"Expected cached synthetic report <250ms, got {warm_ms:.1f}ms"
        st, csv_out = req("GET", "/api/team/export?scope=synthetic&dataset=intent&format=csv", headers=hdr)
        assert st == 200 and "deconfounded_rate" in str(csv_out)
        intent_rows = list(csv.DictReader(csv_out.splitlines()))
        assert len(intent_rows) == 40 and all(r["is_synthetic"] == "true" for r in intent_rows)
        for check, min_n in (("arm_split", 20), ("random_price_split", 20), ("promotion_gate", 30)):
            gate = syn1["srm"][check]
            assert gate["min_n"] == min_n and gate["total_n"] >= min_n and gate["status"] == "passed", f"Unexpected {check}: {gate}"
        assert all(r["max_cac_cents"] < r["net_rev_per_visitor_cents"] for r in syn1["ad_attribution"] if r["orders"]), "Max CPA must exclude kit cost"
        assert syn1["telemetry"]["policy_version"] == syn1["bandit_comparison"]["policy_history"][-1]["policy_version"], "Simulated telemetry must describe the simulated policy"
        t_vis = time.monotonic()
        st, sv = req("POST", "/api/team/visitors", {"scope": "synthetic", "q": ""}, headers=hdr)
        vis_ms = (time.monotonic() - t_vis) * 1000
        assert st == 200 and sv["total"] >= 1000 and len(sv["matches"]) >= 10 and vis_ms < 80, f"Expected cached visitors <80ms, got {vis_ms:.1f}ms"
        st, vis_csv = req("GET", "/api/team/export?scope=synthetic&dataset=visitors&format=csv", headers=hdr)
        vis_rows = list(csv.DictReader(vis_csv.splitlines()))
        assert st == 200 and len(vis_rows) == sv["total"] and all(r["is_synthetic"] == "true" for r in vis_rows), f"Expected all {sv['total']} visitors exported, got {len(vis_rows)}"
        assert len(sv["matches"]) == 50
        lead_email = syn1["hot_leads"][0]["email"]
        t_xr = time.monotonic()
        st, sx = req("POST", "/api/team/visitor", {"email": lead_email, "scope": "synthetic"}, headers=hdr)
        xr_ms = (time.monotonic() - t_xr) * 1000
        assert st == 200 and sx["email"] == lead_email and len(sx["exposures"]) >= 7 and sx["ai_result"]["headline"] and xr_ms < 80, f"Expected cached xray <80ms, got {xr_ms:.1f}ms"
        print(f"[PASS 3/11] TEAM_KEY enforced (401/200), synthetic cache {cold_ms:.0f}ms -> {warm_ms:.1f}ms, visitors {vis_ms:.1f}ms, X-Ray {xr_ms:.1f}ms, CAC-to-Zero verdicts & CSV OK")

        # 4. Zero-answer lockout & Q1 branch-switch regression
        st, bare = req("GET", "/api/team/report?scope=real", headers=hdr)
        assert st == 200 and bare["onboarding"]["landing"]["recorded"] is False and bare["onboarding"]["basis"]["attempts"] == 0
        check_onboarding(bare["onboarding"])
        for source in ("Google", "google", None, "a@b.co"):
            st, seen = req("POST", "/api/landing", {"utm_source": source})
            assert st == 200 and seen == {"ok": True, "recorded": True}, f"Landing view not counted: {st} {seen}"
        st, bot = req("POST", "/api/landing", {"utm_source": "google"}, headers={"User-Agent": "Googlebot/2.1"})
        assert st == 200 and bot["recorded"] is False
        st, v = req("POST", "/api/visit/start", {"attribution": {"utm_source": "google", "utm_campaign": "sleep-test", "ad_id": "ad-1"}})
        assert st == 200
        att = v["attempt_id"]
        assert req("POST", "/api/quiz/result", {"attempt_id": att})[0] == 400, "Must reject 0-answer /quiz/result"
        assert req("POST", "/api/offer/claim", {"attempt_id": att, "email": "early@example.invalid"})[0] == 400, "Must reject 0-answer /offer/claim"

        # Answer Q1=0 (heat_trap), switch Back to Q1=1 (wake_3am), complete steps 1..6
        assert req("POST", "/api/quiz/answer", {"attempt_id": att, "step_index": 0, "answer_index": 0})[0] == 200
        st, sw = req("POST", "/api/quiz/answer", {"attempt_id": att, "step_index": 0, "answer_index": 1})
        assert st == 200 and sw["branch_key"] == "wake_3am"
        for step in range(1, 7):
            assert req("POST", "/api/quiz/answer", {"attempt_id": att, "step_index": step, "answer_index": 0})[0] == 200
        st, brief = req("POST", "/api/quiz/result", {"attempt_id": att})
        assert st == 200 and brief["branch_key"] == "wake_3am" and brief["brief"]["headline"]
        assert isinstance(brief.get("answers"), dict) and len(brief["answers"]) == 7, f"Expected 7 answers in brief payload, got: {brief.get('answers')}"
        print("[PASS 4/11] Zero-answer claim lockout + Q1 back-button branch-switch + 7-answer brief payload verified")

        # 5. Atomic stable code + double-submit retake guard + attempt reuse lockout
        email = "Jane.Doe+Tag@Example.Invalid"
        st, c1 = req("POST", "/api/offer/claim", {"attempt_id": att, "email": email, "reminder_opt_in": True})
        assert st == 200 and c1["code"] and c1["email_status"] == "preview" and c1["email_preview_subject"]
        assert brief["brief"]["tonight_experiment"] in html.unescape(c1["email_preview_html"]), "Welcome email must include Sleep Brief"
        # Double-submit same attempt must NOT bump retake_count
        st, c2 = req("POST", "/api/offer/claim", {"attempt_id": att, "email": email, "reminder_opt_in": True})
        assert st == 200 and c2["code"] == c1["code"] and c2["retake_count"] == 0
        # Farming a different email from the same attempt must be rejected (409)
        assert req("POST", "/api/offer/claim", {"attempt_id": att, "email": "other@example.invalid"})[0] == 409
        print(f"[PASS 5/11] Stable code ({c1['code']}), Sleep Brief in email, double-submit safe, attempt-farming blocked (409)")

        # 6. Built-in checkout lockout & Stripe Test webhook invariants
        assert req("POST", "/api/checkout/complete", {"attempt_id": att, "code": c1["code"], "test_card_last4": "4242"})[0] == 400
        assert req("GET", "/api/stripe/webhook")[0] == 405
        assert req("POST", "/api/stripe/webhook", {"type": "ping"})[0] == 401
        live_ev = json.dumps({"type": "checkout.session.completed", "livemode": True, "data": {"object": {"id": "cs_live_1", "livemode": True, "payment_status": "paid", "metadata": {"offer_id": c1["offer_id"]}}}})
        assert req("POST", "/api/stripe/webhook", live_ev, headers={"Content-Type": "application/json", "stripe-signature": sign_stripe(WH_SECRET, live_ev)})[0] == 403
        # Amount mismatch rejected
        bad_amt = json.dumps({"type": "checkout.session.completed", "livemode": False, "data": {"object": {"id": "cs_test_bad", "livemode": False, "payment_status": "paid", "amount_total": 100, "currency": "usd", "metadata": {"offer_id": c1["offer_id"]}}}})
        assert req("POST", "/api/stripe/webhook", bad_amt, headers={"Content-Type": "application/json", "stripe-signature": sign_stripe(WH_SECRET, bad_amt)})[0] == 400
        # Valid Stripe test fulfillment + idempotent replay + single-use code burn
        ok_ev = json.dumps({"type": "checkout.session.completed", "livemode": False, "data": {"object": {"id": "cs_test_ok_00000001", "livemode": False, "payment_status": "paid", "amount_total": c1["final_price_cents"], "currency": "usd", "client_reference_id": c1["offer_id"], "metadata": {"offer_id": c1["offer_id"], "attempt_id": att, "code": c1["code"], "checkout_mode": "stripe-test"}}}})
        ok_sig = sign_stripe(WH_SECRET, ok_ev)
        st, w1 = req("POST", "/api/stripe/webhook", ok_ev, headers={"Content-Type": "application/json", "stripe-signature": ok_sig})
        assert st == 200 and w1["created"] is True
        st, w2 = req("POST", "/api/stripe/webhook", ok_ev, headers={"Content-Type": "application/json", "stripe-signature": ok_sig})
        assert st == 200 and w2["created"] is False and w2["order_id"] == w1["order_id"]
        st, rec = req("GET", "/api/checkout/stripe-status?session_id=cs_test_ok_00000001")
        assert st == 200 and rec["receipt"]["payment_mode"] == "stripe_test"
        st, ap = req("POST", "/api/checkout/apply", {"code": c1["code"]})
        assert st == 200 and ap["redeemed"] is True and ap["valid"] is False
        # P0 regression: 0-answer attempt must NOT enumerate/leak existing email's code
        st_v2, v2 = req("POST", "/api/visit/start", {})
        assert st_v2 == 200 and req("POST", "/api/offer/claim", {"attempt_id": v2["attempt_id"], "email": email})[0] == 400
        print("[PASS 6/11] Stripe Test checkout/webhook: 400 builtin lock, 405 GET, 401 bad-sig, 403 live, 400 bad-amount, 200 idempotent + single-use + 0-answer enum locked")

        # 7. Real-time KPIs show Day-1 order + Q2 wake_3am branch visible + Visitor X-Ray complete
        st, real_rep = req("GET", "/api/team/report?scope=real", headers=hdr)
        assert st == 200 and real_rep["kpis"]["total_orders"] == 1 and real_rep["kpis"]["total_net_revenue_cents"] == c1["final_price_cents"]
        check_daily(real_rep)
        checks = check_worker_fixture(persist, real_rep)
        assert len(real_rep["daily"]) <= 2 and sum(p["orders"] for p in real_rep["daily"]) == 1, f"Unexpected live daily: {real_rep['daily']}"
        assert any(s["branch_key"] == "wake_3am" and s["answered"] == 1 for s in real_rep["funnel_dropoff"]["steps"])
        assert "telemetry" in real_rep
        onb = real_rep["onboarding"]
        check_onboarding(onb)
        # Two attempts were started; only the first got past Q1.
        assert onb["basis"] == {"attempts": 2, "people": 2, "extra_attempts_excluded": 0, "in_progress": 1, "finished": 1, "claimed": 1, "mature_offers": 0, "bought_7d": 0}, onb["basis"]
        assert all(f["status"] == "pending" and f["value"] is None for f in onb["findings"]), onb["findings"]
        assert onb["landing"]["recorded"] is True and onb["landing"]["views"] == 4 and onb["landing"]["started"]["rate"] is None
        assert onb["landing"]["started"]["n"] == 4
        assert real_rep["funnel_dropoff"]["stages"][1]["step_conversion_pct"] is None
        changed = [q["question"]["question_key"] for q in onb["second_thoughts"]["questions"] if q["changed"]["count"]]
        assert changed == ["q1_disruption"], f"Expected only the Q1 change (0 to 1), got {changed}"
        assert onb["paths"]["nodes"] == [] and "example.invalid" not in json.dumps(onb)
        st, xray = req("POST", "/api/team/visitor", {"email": email.lower(), "scope": "real"}, headers=hdr)
        assert st == 200 and xray["visitor_id"] and xray["order"]["payment_mode"] == "stripe_test"
        for check, min_n in (("arm_split", 20), ("random_price_split", 20), ("promotion_gate", 30)):
            gate = real_rep["srm"][check]
            assert gate["min_n"] == min_n and gate["total_n"] <= 1 and gate["status"] == "pending", f"Unexpected live {check}: {gate}"
        print("[PASS 7/11] Live Real Traffic shows Day-1 order, re-branched Q2 wake_3am, telemetry & full Visitor X-Ray")

        # 8. Unsubscribe GET is read-only; POST unsubscribes & suppresses reminders
        tok = c1["unsubscribe_token"]
        st, u_get = req("GET", f"/api/unsubscribe/{urllib.parse.quote(tok)}")
        assert st == 200 and u_get["unsubscribed"] is False, f"GET unsubscribe must be read-only: {u_get}"
        st, u_post = req("POST", f"/api/unsubscribe/{urllib.parse.quote(tok)}")
        assert st == 200 and u_post["ok"] is True and u_post["already_unsubscribed"] is False
        st, u_post2 = req("POST", f"/api/unsubscribe/{urllib.parse.quote(tok)}")
        assert st == 200 and u_post2["already_unsubscribed"] is True
        print("[PASS 8/11] Unsubscribe GET is prefetch-safe read-only; POST unsubscribes idempotently")

        # 9. Manual policy refit + AI executive memo endpoints protected by TEAM_KEY + SRM gate + bot/honeypot guards + calibration
        assert syn1["model_calibration"]["roc_auc"] > 0.55 and syn1["model_calibration"]["method"] == "l2_logistic_cv5_temp"
        assert req("POST", "/api/team/refit")[0] == 401
        st, refit = req("POST", "/api/team/refit", {}, headers=hdr)
        assert st == 200 and refit["ok"] is True and refit["srm_blocked"] is False
        assert refit["promoted"] is False and refit["policy_version"] == "v1-prior" and refit["srm_reason"], "A refit with no 7-day-old offers must change nothing"
        assert req("POST", "/api/team/ai-memo", {"scope": "synthetic"})[0] == 401
        assert req("POST", "/api/team/verdict", {"scope": "synthetic"})[0] == 401
        st, memo = req("POST", "/api/team/ai-memo", {"scope": "synthetic"}, headers=hdr)
        assert st == 200 and isinstance(memo, dict) and memo.get("ok") is True and isinstance(memo.get("bullets"), list) and len(memo["bullets"]) == 3 and memo.get("headline") and memo.get("next_action"), f"Unexpected /api/team/ai-memo response: {st} {memo}"
        assert req("POST", "/api/offer/claim", {"attempt_id": att, "email": "bot@example.invalid", "website": "https://spam.invalid"})[0] == 400
        assert req("POST", "/api/visit/start", {}, headers={"User-Agent": "sqlmap/1.7"})[0] == 403
        print(f"[PASS 9/11] SRM-gated refit ({refit['policy_version']}), AI memo (401/200), L2 CV5 AUC={syn1['model_calibration']['roc_auc']:.3f}, honeypot & bot UA blocked")

        leaks = ["a@b.co", "a%40b.co", "a%2540b.co", "a%252540b.co", "a\uff20b.co", "a%EF%BC%A0b.co"]
        keys = ("utm_source", "utm_medium", "utm_campaign", "utm_content", "ad_id", "referrer")
        st, leaked = req("POST", "/api/visit/start", {"attribution": dict(zip(keys, leaks))})
        st_long, long_visit = req("POST", "/api/visit/start", {"attribution": {k: "x" * 5000 for k in keys}})
        assert st == 200 and st_long == 200
        seed = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100)"
        columns = ", ".join(f"v.{k}" for k in keys)
        rows = json.loads(subprocess.run(
            [wrangler, "d1", "execute", "DB", "--local", "--persist-to", persist, "--json", "--command", f"""
             {seed} INSERT INTO v2_visitors (id, first_seen_at) SELECT 'bulk_v' || i, 1 FROM n;
             {seed} INSERT INTO v2_people (id, email_normalized, first_visitor_id, created_at) SELECT 'bulk_p' || i, 'bulk' || i || '@example.invalid', 'bulk_v' || i, 1 FROM n;
             {seed} INSERT INTO v2_quiz_attempts (id, visitor_id, started_at, last_active_at) SELECT 'bulk_a' || i, 'bulk_v' || i, 1, 1 FROM n;
             {seed} INSERT INTO v2_offers (id, person_id, email_normalized, first_attempt_id, first_visitor_id, code, discount_cents, arm, policy_version, propensity_score, unsubscribe_token, issued_at)
               SELECT 'bulk_o' || i, 'bulk_p' || i, 'bulk' || i || '@example.invalid', 'bulk_a' || i, 'bulk_v' || i, 'BULK-' || i, 600, 'bandit', 'v1', 0.5, 'bulk_t' || i, i / 700 FROM n;
             INSERT INTO v2_visitors (id, first_seen_at, is_synthetic) VALUES ('fake_v', 1, 1);
             INSERT INTO v2_quiz_attempts (id, visitor_id, started_at, last_active_at, is_synthetic) VALUES ('fake_a', 'fake_v', 1, 1, 1);
             SELECT v.id, {columns}, e.detail_json FROM v2_visitors v JOIN v2_events e ON e.visitor_id = v.id AND e.event_type = 'landing_viewed'
               WHERE v.id IN ('{leaked['visitor_id']}', '{long_visit['visitor_id']}')"""],
            cwd=worker_dir, check=True, capture_output=True, text=True,
        ).stdout)[-1]["results"]
        stored = {r["id"]: r for r in rows}
        clean = stored[leaked["visitor_id"]]
        assert all(clean[k] == "redacted" for k in keys) and "b.co" not in clean["detail_json"], f"Email leaked into attribution: {clean}"
        assert all(0 < len(stored[long_visit["visitor_id"]][k]) <= 240 for k in keys)
        # Seeded rows sit on 1970-01-01: every day since is present, and the is_synthetic row is not counted
        st, seeded = req("GET", "/api/team/report?scope=real", headers=hdr)
        assert st == 200
        check_daily(seeded)
        checks += check_worker_fixture(persist, seeded)
        print(f"Independent recount matched {checks} report values across fresh and mature offers")
        assert seeded["daily"][0] == {"day": "1970-01-01", "visits": 2100, "quiz_completed": 0, "offers": 2100, "orders": 0, "net_revenue_cents": 0}, f"Unexpected first live day: {seeded['daily'][0]}"
        assert not any(seeded["daily"][1][f] for f in DAILY_TOTALS), "Quiet days must be zeros"
        st, live = req("POST", "/api/team/visitors", {"scope": "real", "q": ""}, headers=hdr)
        assert st == 200 and live["total"] == 2101 and len(live["matches"]) == 50
        st, live_csv = req("GET", "/api/team/export?scope=real&dataset=visitors&format=csv", headers=hdr)
        live_rows = list(csv.DictReader(live_csv.splitlines()))
        assert st == 200 and len(live_rows) == len({r["email"] for r in live_rows}) == 2101 and all(r["is_synthetic"] == "false" for r in live_rows), f"Expected 2101 live visitors exported, got {len(live_rows)}"
        st, live_json = req("GET", "/api/team/export?scope=real&dataset=visitors&format=json", headers=hdr)
        assert st == 200 and live_json["total"] == len(live_json["matches"]) == 2101

        # Without migration 0006 the page still works and landing views are unknown, not zero.
        st, big = req("GET", "/api/team/report?scope=real", headers=hdr)
        assert st == 200 and big["onboarding"]["basis"]["claimed"] == 1, "Attempts without a question on screen are not journeys"
        check_onboarding(big["onboarding"])
        subprocess.run(
            [wrangler, "d1", "execute", "DB", "--local", "--persist-to", persist, "--command", "DROP TABLE v2_landing_views"],
            cwd=worker_dir, check=True, stdout=subprocess.DEVNULL,
        )
        st, seen = req("POST", "/api/landing", {"utm_source": "google"})
        assert st == 200 and seen == {"ok": True, "recorded": False}
        st, bare = req("GET", "/api/team/report?scope=real", headers=hdr)
        assert st == 200 and bare["onboarding"]["landing"]["recorded"] is False

        # 10. Landing page & index.html contain zero legacy bed-cooler leaks
        st, landing_html = req("GET", "/")
        assert st == 200 and "Dual-Zone" not in str(landing_html) and "50°F" not in str(landing_html)
        print("[PASS 10/11] Landing HTML strictly $25-only (zero Dual-Zone / 50°F leaks)")
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            out, _ = proc.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            out, _ = proc.communicate(timeout=2)
        print("\n--- WORKERD LOGS ---\n" + (out or "")[-3000:])
        raise
    finally:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=3)
        except Exception:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    subprocess.run(["node", os.path.join(repo, "infra", "verify_turnstile.mjs"), persist], cwd=worker_dir, check=True)
    subprocess.run(["node", os.path.join(repo, "infra", "verify_funnel_rules.mjs")], cwd=worker_dir, check=True)
    subprocess.run(["node", os.path.join(repo, "infra", "verify_web_session.mjs")], cwd=repo, check=True)
    print("[PASS 11/11] Turnstile config, token limits, Siteverify failures, both hosts, stable codes, partial keys & funnel rules")
    print("\nALL 11/11 ISOLATED WORKER INVARIANT TESTS PASSED!")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="orient_verify_worker_") as persist:
        main(persist)
