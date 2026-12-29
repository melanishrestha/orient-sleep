#!/usr/bin/env python3
"""
Orient Sleep — SpaceX-Grade Adversarial End-to-End Verification Suite.

Stdlib-only Python 3 verification harness that attacks a running local
Orient Sleep Rust server (BASE_URL, default http://127.0.0.1:8080) and proves
zero loopholes across security headers, adaptive branching, Sleep Brief
idempotency & non-diagnostic guardrails, anti-gaming stable codes, decline
survival, 20-way concurrent single-use checkout locking, reminder idempotency,
unsubscribe suppression, Visitor X-Ray attribution/timeline completeness,
synthetic-vs-real firewall isolation, and live bandit simulation steps.

Usage:
    python3 tools/verify_e2e.py
    BASE_URL=http://127.0.0.1:8080 python3 tools/verify_e2e.py
    python3 tools/verify_e2e.py http://127.0.0.1:8080
"""

from __future__ import annotations

import concurrent.futures
import dataclasses
import json
import os
import re
import statistics
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Tuple


DEFAULT_BASE_URL = "http://127.0.0.1:8080"
EXPECTED_DISCOUNT_TIERS = (300, 600, 1000)
EXPECTED_ARMS = ("random_holdout", "bandit")
EXPECTED_Q2_BRANCHES = ("heat_trap", "wake_3am", "sleep_onset", "morning_fog")
EXPECTED_CURVE_PROFILES = ("heat_spike", "rem_3am", "delayed_onset", "flat_recovery")
EXPECTED_RESULT_SOURCES = ("claude", "rules_fallback")
LIST_PRICE_CENTS = 2500

# Diagnostic-claim patterns that MUST NEVER appear in a non-diagnostic Sleep Brief.
# Carefully avoids false positives on disclaimers like "non-diagnostic" or "not a medical diagnosis".
DIAGNOSTIC_FORBIDDEN_PATTERNS = [
    re.compile(r"\byou (?:likely )?(?:have|suffer from)\s+(?:insomnia|sleep apnea|apnea|perimenopause|menopause|a hormone disorder|a sleep disorder)\b", re.I),
    re.compile(r"\b(?:we|this audit|orion)\s+diagnos(?:e|es|ed)\b", re.I),
    re.compile(r"\byou are diagnosed with\b", re.I),
    re.compile(r"\bclinical diagnosis:\b", re.I),
    re.compile(r"\bwe prescribe\b", re.I),
]


class CheckFailed(AssertionError):
    """Raised when an adversarial assertion fails."""


@dataclasses.dataclass
class HttpResponse:
    method: str
    path: str
    status: int
    headers: Dict[str, str]
    body: Any
    raw_text: str
    latency_ms: float


@dataclasses.dataclass
class SuiteResult:
    index: int
    name: str
    passed: bool
    duration_ms: float
    detail: str
    error: Optional[str] = None


class ApiClient:
    """Thread-safe stdlib-only HTTP client with per-request latency telemetry."""

    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self._lock = threading.Lock()
        self.latencies_ms: List[float] = []
        self.request_count = 0

    def request(
        self,
        method: str,
        path: str,
        json_body: Optional[Dict[str, Any]] = None,
        timeout: float = 15.0,
    ) -> HttpResponse:
        url = f"{self.base_url}{path}"
        data: Optional[bytes] = None
        headers: Dict[str, str] = {"Accept": "application/json"}
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url=url, data=data, headers=headers, method=method)
        t0 = time.perf_counter()
        status = 0
        resp_headers: Dict[str, str] = {}
        raw_bytes = b""

        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = resp.getcode()
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                raw_bytes = resp.read()
        except urllib.error.HTTPError as err:
            status = err.code
            resp_headers = {k.lower(): v for k, v in err.headers.items()} if err.headers else {}
            try:
                raw_bytes = err.read()
            except Exception:
                raw_bytes = b""
        except urllib.error.URLError as err:
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self._record(elapsed_ms)
            raise CheckFailed(f"{method} {path} transport error: {err.reason}") from err

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self._record(elapsed_ms)

        raw_text = raw_bytes.decode("utf-8", errors="replace")
        parsed: Any = None
        if raw_text.strip():
            try:
                parsed = json.loads(raw_text)
            except json.JSONDecodeError:
                parsed = raw_text

        return HttpResponse(
            method=method,
            path=path,
            status=status,
            headers=resp_headers,
            body=parsed,
            raw_text=raw_text,
            latency_ms=elapsed_ms,
        )

    def get(self, path: str, timeout: float = 15.0) -> HttpResponse:
        return self.request("GET", path, json_body=None, timeout=timeout)

    def post(
        self,
        path: str,
        json_body: Optional[Dict[str, Any]] = None,
        timeout: float = 15.0,
    ) -> HttpResponse:
        return self.request("POST", path, json_body=json_body, timeout=timeout)

    def _record(self, latency_ms: float) -> None:
        with self._lock:
            self.latencies_ms.append(latency_ms)
            self.request_count += 1


def require(condition: bool, message: str) -> None:
    if not condition:
        raise CheckFailed(message)


def require_status(resp: HttpResponse, expected: int, context: str = "") -> Dict[str, Any]:
    prefix = f"{context}: " if context else ""
    if resp.status != expected:
        snippet = resp.raw_text[:300].replace("\n", " ")
        raise CheckFailed(
            f"{prefix}{resp.method} {resp.path} expected HTTP {expected}, got {resp.status} ({snippet})"
        )
    if not isinstance(resp.body, dict):
        raise CheckFailed(
            f"{prefix}{resp.method} {resp.path} expected JSON object, got {type(resp.body).__name__}"
        )
    return resp.body


def extract_offer_fields(claim_body: Dict[str, Any]) -> Dict[str, Any]:
    """Supports both flattened ClaimOfferResponse and nested {'offer': ...}."""
    nested = claim_body.get("offer")
    if isinstance(nested, dict):
        merged = dict(claim_body)
        merged.update(nested)
        return merged
    return claim_body


def extract_brief(result_body: Dict[str, Any]) -> Dict[str, Any]:
    """Supports both ResultResponse {brief: {...}} and bare SleepBrief."""
    brief = result_body.get("brief")
    if isinstance(brief, dict):
        return brief
    return result_body


def extract_order_count(report: Dict[str, Any]) -> int:
    """Extract total orders from funnel_dropoff stages (counts all orders, not just >=7d mature)."""
    funnel = report.get("funnel_dropoff") or {}
    stages = funnel.get("stages") or []
    for stage in stages:
        if isinstance(stage, dict) and stage.get("stage_key") in ("order_completed", "purchased", "orders"):
            return int(stage.get("count", 0))
    # Fallback to summing ad_attribution orders
    ad_rows = report.get("ad_attribution") or []
    if isinstance(ad_rows, list) and ad_rows:
        return sum(int(r.get("orders", 0)) for r in ad_rows if isinstance(r, dict))
    kpis = report.get("kpis") or {}
    return int(kpis.get("orders_7d", 0))


def extract_unsubscribe_token(
    claim_body: Optional[Dict[str, Any]] = None,
    xray_body: Optional[Dict[str, Any]] = None,
) -> Optional[str]:
    """Locate unsubscribe_token from claim response, email preview HTML, or Visitor X-Ray."""
    token_re = re.compile(r"/unsubscribe/([A-Za-z0-9_-]{8,})")

    def scan_obj(obj: Any) -> Optional[str]:
        if isinstance(obj, dict):
            direct = obj.get("unsubscribe_token")
            if isinstance(direct, str) and direct.strip():
                return direct.strip()
            for key in ("offer", "person", "lead", "summary", "visitor"):
                sub = obj.get(key)
                if isinstance(sub, dict):
                    found = scan_obj(sub)
                    if found:
                        return found
            for list_key in ("offers", "email_jobs"):
                items = obj.get(list_key)
                if isinstance(items, list):
                    for item in items:
                        found = scan_obj(item)
                        if found:
                            return found
            for html_key in ("email_preview_html", "preview_html", "unsubscribe_url"):
                val = obj.get(html_key)
                if isinstance(val, str):
                    m = token_re.search(val)
                    if m:
                        return m.group(1)
        return None

    for source in (claim_body, xray_body):
        found = scan_obj(source)
        if found:
            return found
    return None


def extract_xray_events(xray_body: Dict[str, Any]) -> List[Dict[str, Any]]:
    for key in ("events", "timeline", "event_timeline"):
        val = xray_body.get(key)
        if isinstance(val, list):
            return [e for e in val if isinstance(e, dict)]
    return []


def extract_event_type(ev: Dict[str, Any]) -> str:
    val = ev.get("event_type") or ev.get("type") or ""
    return str(val).strip()


def extract_xray_attribution(xray_body: Dict[str, Any], events: List[Dict[str, Any]]) -> Tuple[Optional[str], Optional[str]]:
    """Find first-touch (utm_source, ad_id) from Visitor X-Ray payload."""
    candidates: List[Dict[str, Any]] = [xray_body]
    for key in ("visitor", "first_visitor", "attribution", "first_attribution", "person", "summary"):
        sub = xray_body.get(key)
        if isinstance(sub, dict):
            candidates.append(sub)
            nested_attr = sub.get("attribution")
            if isinstance(nested_attr, dict):
                candidates.append(nested_attr)

    # Also inspect visitors list if present (first entry = first touch)
    visitors_list = xray_body.get("visitors")
    if isinstance(visitors_list, list) and visitors_list and isinstance(visitors_list[0], dict):
        candidates.append(visitors_list[0])

    utm_source: Optional[str] = None
    ad_id: Optional[str] = None

    for cand in candidates:
        if utm_source is None:
            v = cand.get("utm_source") or cand.get("source")
            if isinstance(v, str) and v.strip():
                utm_source = v.strip()
        if ad_id is None:
            v = cand.get("ad_id")
            if isinstance(v, str) and v.strip():
                ad_id = v.strip()
        if utm_source and ad_id:
            return utm_source, ad_id

    # Fallback: first landing_viewed or purchase_completed event detail
    for ev in events:
        if extract_event_type(ev) in ("landing_viewed", "purchase_completed"):
            detail = ev.get("detail")
            if detail is None and isinstance(ev.get("detail_json"), str):
                try:
                    detail = json.loads(ev["detail_json"])
                except json.JSONDecodeError:
                    detail = None
            if isinstance(detail, dict):
                if utm_source is None and isinstance(detail.get("utm_source"), str) and detail["utm_source"].strip():
                    utm_source = detail["utm_source"].strip()
                if ad_id is None and isinstance(detail.get("ad_id"), str) and detail["ad_id"].strip():
                    ad_id = detail["ad_id"].strip()
                if utm_source and ad_id:
                    return utm_source, ad_id

    return utm_source, ad_id


def is_subsequence(needle: List[str], haystack: List[str]) -> Tuple[bool, Optional[str]]:
    """Verify every item in needle appears in haystack in exact chronological order."""
    idx = 0
    for item in haystack:
        if idx < len(needle) and item == needle[idx]:
            idx += 1
            if idx == len(needle):
                return True, None
    return False, needle[idx] if idx < len(needle) else None


def reminder_sent_count(body: Any) -> int:
    """Count reminders actually dispatched (sent or preview) from trigger-reminder response."""
    if not isinstance(body, dict):
        return 0
    if "sent" in body or "preview" in body:
        return int(body.get("sent", 0)) + int(body.get("preview", 0))
    summary = body.get("summary")
    if isinstance(summary, dict):
        return int(summary.get("sent", 0)) + int(summary.get("preview", 0))
    status = str(body.get("status", "")).lower()
    if status in ("sent", "preview"):
        return 1
    if body.get("ok") is True and not body.get("skipped") and not body.get("suppressed"):
        return 1
    return 0


def run_complete_lead(
    client: ApiClient,
    email: str,
    answers: List[int],
    attribution: Dict[str, Any],
    reminder_opt_in: bool = True,
    query_string: str = "",
) -> Tuple[Dict[str, Any], Dict[str, Any], Dict[str, Any]]:
    """Execute start -> 7 answers -> claim offer for a visitor."""
    path = f"/api/visit/start{query_string}"
    start_resp = client.post(
        path,
        {"visitor_id": None, "attribution": attribution},
    )
    visit = require_status(start_resp, 200, f"start_visit({email})")
    attempt_id = visit.get("attempt_id")
    require(isinstance(attempt_id, str) and len(attempt_id) > 0, "Missing attempt_id")

    for step_index, ans_idx in enumerate(answers):
        ans_resp = client.post(
            "/api/quiz/answer",
            {
                "attempt_id": attempt_id,
                "step_index": step_index,
                "answer_index": ans_idx,
                "latency_ms": 950 + step_index * 130,
            },
        )
        require_status(ans_resp, 200, f"answer({email}, step={step_index})")

    claim_resp = client.post(
        "/api/offer/claim",
        {
            "attempt_id": attempt_id,
            "email": email,
            "reminder_opt_in": reminder_opt_in,
        },
    )
    claim_body = require_status(claim_resp, 200, f"claim_offer({email})")
    offer = extract_offer_fields(claim_body)
    return visit, offer, claim_body


def main() -> int:
    base_url = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("BASE_URL", DEFAULT_BASE_URL)).rstrip("/")
    client = ApiClient(base_url)

    ts = int(time.time() * 1000)
    qa_email = f"qa-{ts}@example.test"
    qa_unsub_email = f"qa-unsub-{ts}@example.test"
    qa_optout_email = f"qa-optout-{ts}@example.test"

    ctx: Dict[str, Any] = {
        "qa_email": qa_email,
        "qa_unsub_email": qa_unsub_email,
        "qa_optout_email": qa_optout_email,
    }

    suite_t0 = time.perf_counter()
    results: List[SuiteResult] = []

    def run_suite(index: int, name: str, fn: Callable[[], str]) -> None:
        t0 = time.perf_counter()
        try:
            detail = fn()
            dur_ms = (time.perf_counter() - t0) * 1000.0
            results.append(SuiteResult(index, name, True, dur_ms, detail))
        except Exception as exc:
            dur_ms = (time.perf_counter() - t0) * 1000.0
            results.append(SuiteResult(index, name, False, dur_ms, "", str(exc)))

    # ------------------------------------------------------------------
    # 1. Health & Security Headers
    # ------------------------------------------------------------------
    def test_1_health_and_headers() -> str:
        endpoints = ("/api/health", "/api/config", "/api/quiz/schema")
        bodies: Dict[str, Dict[str, Any]] = {}

        for ep in endpoints:
            resp = client.get(ep)
            body = require_status(resp, 200, f"security headers check {ep}")
            robots = resp.headers.get("x-robots-tag", "")
            nosniff = resp.headers.get("x-content-type-options", "")
            require(
                robots.lower() == "noindex, nofollow, noarchive",
                f"{ep}: expected X-Robots-Tag='noindex, nofollow, noarchive', got {robots!r}",
            )
            require(
                nosniff.lower() == "nosniff",
                f"{ep}: expected X-Content-Type-Options='nosniff', got {nosniff!r}",
            )
            bodies[ep] = body

        health = bodies["/api/health"]
        require(health.get("ok") is True, f"/api/health ok != true: {health}")
        require(health.get("db_connected") is True, f"/api/health db_connected != true: {health}")

        config = bodies["/api/config"]
        require(config.get("list_price_cents") == LIST_PRICE_CENTS, f"Unexpected list_price_cents: {config}")
        require(
            tuple(config.get("discount_tiers_cents") or ()) == EXPECTED_DISCOUNT_TIERS,
            f"Unexpected discount_tiers_cents: {config.get('discount_tiers_cents')}",
        )

        schema = bodies["/api/quiz/schema"]
        require(schema.get("total_steps") == 7, f"Expected total_steps=7, got {schema.get('total_steps')}")
        q2_branches = schema.get("q2_branches") or {}
        require(
            set(q2_branches.keys()) == set(EXPECTED_Q2_BRANCHES),
            f"Expected q2_branches={set(EXPECTED_Q2_BRANCHES)}, got {set(q2_branches.keys())}",
        )
        shared_q = schema.get("shared_questions") or []
        require(len(shared_q) == 5, f"Expected 5 shared_questions (Q3..Q7), got {len(shared_q)}")

        # Capture baseline real counts before creating QA data (best-effort for delta assertions)
        base_real_resp = client.get("/api/team/report?scope=real")
        if base_real_resp.status == 200 and isinstance(base_real_resp.body, dict):
            ctx["baseline_real_visits"] = int((base_real_resp.body.get("kpis") or {}).get("total_visits", 0))
            ctx["baseline_real_offers"] = int((base_real_resp.body.get("kpis") or {}).get("total_offers", 0))
            ctx["baseline_real_orders"] = extract_order_count(base_real_resp.body)

        return "3/3 endpoints 200 OK; X-Robots-Tag & X-Content-Type-Options verified; 7-step schema intact"

    # ------------------------------------------------------------------
    # 2. Full Stranger Journey + UTM Ad Attribution
    # ------------------------------------------------------------------
    def test_2_stranger_journey() -> str:
        utm_qs = "?utm_source=google&utm_medium=cpc&utm_campaign=sleep-disruption-test&ad_id=search-hsat-01"
        attribution = {
            "utm_source": "google",
            "utm_medium": "cpc",
            "utm_campaign": "sleep-disruption-test",
            "utm_content": "exact-overnight-temp-test",
            "ad_id": "search-hsat-01",
            "referrer": "https://www.google.com/",
        }

        start_resp = client.post(
            f"/api/visit/start{utm_qs}",
            {"visitor_id": None, "attribution": attribution},
        )
        visit = require_status(start_resp, 200, "stranger start_visit")
        visitor_id = visit.get("visitor_id")
        attempt_id = visit.get("attempt_id")
        require(isinstance(visitor_id, str) and len(visitor_id) > 0, f"Invalid visitor_id: {visit}")
        require(isinstance(attempt_id, str) and len(attempt_id) > 0, f"Invalid attempt_id: {visit}")
        require(visit.get("is_returning_visitor") is False, "Brand-new visit marked as returning visitor")

        # Answer all 7 questions: Q1=1 -> adaptive Q2 branch 'wake_3am'
        stranger_answers = [1, 0, 1, 3, 1, 3, 0]
        latencies = [1150, 1420, 1280, 990, 1610, 1340, 1100]

        for step_idx, (ans_idx, lat_ms) in enumerate(zip(stranger_answers, latencies)):
            ans_resp = client.post(
                "/api/quiz/answer",
                {
                    "attempt_id": attempt_id,
                    "step_index": step_idx,
                    "answer_index": ans_idx,
                    "latency_ms": lat_ms,
                },
            )
            ans_body = require_status(ans_resp, 200, f"stranger answer step {step_idx}")
            require(ans_body.get("step_index") == step_idx, f"step_index mismatch at step {step_idx}")
            require(ans_body.get("answer_index") == ans_idx, f"answer_index mismatch at step {step_idx}")

            if step_idx == 0:
                require(
                    ans_body.get("branch_key") == "wake_3am",
                    f"Q1=1 must route to branch_key='wake_3am', got {ans_body.get('branch_key')!r}",
                )
                next_q = ans_body.get("next_question")
                require(isinstance(next_q, dict), "Q1 did not return adaptive Q2 next_question")
                require(
                    next_q.get("step_index") == 1
                    and next_q.get("branch_key") == "wake_3am"
                    and next_q.get("key") == "q2_wake_3am",
                    f"Adaptive Q2 mismatch after Q1=1: {next_q}",
                )
            elif step_idx == 1:
                require(
                    ans_body.get("question_key") == "q2_wake_3am",
                    f"Step 1 question_key expected 'q2_wake_3am', got {ans_body.get('question_key')!r}",
                )
            elif step_idx == 6:
                require(ans_body.get("completed") is True, f"Quiz not marked completed at step 6: {ans_body}")
                require(ans_body.get("answered_count") == 7, f"answered_count != 7: {ans_body}")
                require(ans_body.get("next_question") is None, "next_question should be null after step 6")

        # Fetch AI / Fallback Sleep Brief — call #1
        res1_resp = client.post("/api/quiz/result", {"attempt_id": attempt_id}, timeout=25.0)
        res1 = require_status(res1_resp, 200, "quiz result #1")
        brief1 = extract_brief(res1)

        required_text_fields = (
            "headline",
            "pattern_summary",
            "physiology_insight",
            "patch_value",
            "tonight_experiment",
            "advisor_question",
        )
        for field in required_text_fields:
            val = brief1.get(field)
            require(
                isinstance(val, str) and len(val.strip()) > 0,
                f"Sleep Brief field '{field}' is missing or empty: {brief1}",
            )

        require(
            brief1.get("curve_profile") in EXPECTED_CURVE_PROFILES,
            f"Invalid curve_profile: {brief1.get('curve_profile')!r}",
        )
        require(
            brief1.get("result_source") in EXPECTED_RESULT_SOURCES,
            f"Invalid result_source: {brief1.get('result_source')!r}",
        )

        combined_text = " ".join(str(brief1[f]) for f in required_text_fields)
        for pat in DIAGNOSTIC_FORBIDDEN_PATTERNS:
            require(
                pat.search(combined_text) is None,
                f"Sleep Brief violated non-diagnostic guardrail (matched {pat.pattern!r}): {combined_text[:240]}",
            )

        # Fetch AI / Fallback Sleep Brief — call #2 (idempotency check)
        res2_resp = client.post("/api/quiz/result", {"attempt_id": attempt_id}, timeout=25.0)
        res2 = require_status(res2_resp, 200, "quiz result #2")
        brief2 = extract_brief(res2)
        if "cached" in res2:
            require(res2["cached"] is True, f"Second /api/quiz/result call should return cached=true: {res2}")
        for field in required_text_fields + ("curve_profile", "result_source"):
            require(
                brief2.get(field) == brief1.get(field),
                f"Sleep Brief not idempotent on field '{field}': {brief1.get(field)!r} != {brief2.get(field)!r}",
            )

        # Claim offer
        claim_resp = client.post(
            "/api/offer/claim",
            {
                "attempt_id": attempt_id,
                "email": qa_email,
                "reminder_opt_in": True,
            },
        )
        claim_body = require_status(claim_resp, 200, "stranger claim_offer")
        offer = extract_offer_fields(claim_body)

        code = offer.get("code")
        discount_cents = offer.get("discount_cents")
        final_price_cents = offer.get("final_price_cents")
        arm = offer.get("arm")
        propensity = offer.get("propensity_score")

        require(
            isinstance(code, str) and re.fullmatch(r"ORION-[A-Z0-9]{4,16}", code) is not None,
            f"Invalid offer code format: {code!r}",
        )
        require(
            discount_cents in EXPECTED_DISCOUNT_TIERS,
            f"Invalid discount_cents {discount_cents!r}, expected one of {EXPECTED_DISCOUNT_TIERS}",
        )
        require(
            final_price_cents == LIST_PRICE_CENTS - discount_cents,
            f"final_price_cents mismatch: {final_price_cents} != {LIST_PRICE_CENTS - discount_cents}",
        )
        require(arm in EXPECTED_ARMS, f"Invalid arm {arm!r}, expected one of {EXPECTED_ARMS}")
        require(
            isinstance(propensity, (int, float)) and 0.0 < float(propensity) <= 1.0,
            f"Invalid propensity_score: {propensity!r} (must satisfy 0 < p <= 1)",
        )
        require(offer.get("is_retake_return") is False, f"First claim had is_retake_return={offer.get('is_retake_return')!r}")
        require(offer.get("redeemed") is False, "Freshly claimed code already marked redeemed")

        ctx["primary_visit"] = visit
        ctx["primary_attempt_id"] = attempt_id
        ctx["primary_offer"] = offer
        ctx["primary_code"] = code
        ctx["primary_claim_body"] = claim_body

        return (
            f"code={code} discount=${discount_cents // 100} arm={arm} "
            f"p={float(propensity):.3f} brief={brief1['result_source']} (idempotent)"
        )

    # ------------------------------------------------------------------
    # 3. Anti-Gaming / Stable Code Invariant
    # ------------------------------------------------------------------
    def test_3_anti_gaming_stable_code() -> str:
        first_offer = ctx.get("primary_offer")
        require(isinstance(first_offer, dict), "Prerequisite Test 2 failed; no primary offer available")

        # Brand-new visit from a different ad source & completely different answers across ALL 7 steps
        start_resp = client.post(
            "/api/visit/start?utm_source=tiktok&utm_medium=paid_social&utm_campaign=retake-gaming&ad_id=gaming-01",
            {
                "visitor_id": None,
                "attribution": {
                    "utm_source": "tiktok",
                    "utm_medium": "paid_social",
                    "utm_campaign": "retake-gaming",
                    "ad_id": "gaming-01",
                },
            },
        )
        retake_visit = require_status(start_resp, 200, "retake start_visit")
        retake_attempt_id = retake_visit["attempt_id"]
        require(
            retake_visit["visitor_id"] != ctx["primary_visit"]["visitor_id"],
            "Retake test must use a brand-new visitor_id",
        )

        # Every single answer differs from [1, 0, 1, 3, 1, 3, 0]
        retake_answers = [0, 3, 0, 0, 3, 0, 3]
        for step_idx, ans_idx in enumerate(retake_answers):
            ans_resp = client.post(
                "/api/quiz/answer",
                {
                    "attempt_id": retake_attempt_id,
                    "step_index": step_idx,
                    "answer_index": ans_idx,
                    "latency_ms": 600 + step_idx * 80,
                },
            )
            ans_body = require_status(ans_resp, 200, f"retake answer step {step_idx}")
            if step_idx == 0:
                require(
                    ans_body.get("branch_key") == "heat_trap",
                    f"Retake Q1=0 must route to 'heat_trap', got {ans_body.get('branch_key')!r}",
                )

        # Submit exact same email with mixed case + leading/trailing whitespace
        mangled_email = f"  {qa_email.upper()}  "
        claim_resp = client.post(
            "/api/offer/claim",
            {
                "attempt_id": retake_attempt_id,
                "email": mangled_email,
                "reminder_opt_in": False,
            },
        )
        retake_body = require_status(claim_resp, 200, "retake claim_offer")
        retake_offer = extract_offer_fields(retake_body)

        require(
            retake_offer.get("code") == first_offer["code"],
            f"GAMING LOOPHOLE: code changed from {first_offer['code']!r} to {retake_offer.get('code')!r}",
        )
        require(
            retake_offer.get("discount_cents") == first_offer["discount_cents"],
            f"GAMING LOOPHOLE: discount changed from {first_offer['discount_cents']} to {retake_offer.get('discount_cents')}",
        )
        require(
            retake_offer.get("arm") == first_offer["arm"],
            f"GAMING LOOPHOLE: arm changed from {first_offer['arm']!r} to {retake_offer.get('arm')!r}",
        )
        require(
            retake_offer.get("is_retake_return") is True,
            f"Expected is_retake_return=true on repeat email, got {retake_offer.get('is_retake_return')!r}",
        )

        # Attempting to mutate answers on the already-claimed attempt MUST return 409 Conflict.
        tamper_resp = client.post(
            "/api/quiz/answer",
            {
                "attempt_id": ctx["primary_attempt_id"],
                "step_index": 6,
                "answer_index": 3,
                "latency_ms": 250,
            },
        )
        require(
            tamper_resp.status == 409,
            f"TAMPER LOOPHOLE: mutating claimed attempt returned HTTP {tamper_resp.status} instead of 409",
        )

        return (
            f"mangled email {mangled_email!r} locked to original {retake_offer['code']} "
            f"(${retake_offer['discount_cents'] // 100}, {retake_offer['arm']}, is_retake_return=true, post-claim tamper=409)"
        )

    # ------------------------------------------------------------------
    # 4. Declined Test Card Does NOT Burn Code
    # ------------------------------------------------------------------
    def test_4_declined_card_preserves_code() -> str:
        code = ctx.get("primary_code")
        attempt_id = ctx.get("primary_attempt_id")
        first_offer = ctx.get("primary_offer")
        require(bool(code and attempt_id and first_offer), "Prerequisite Test 2 failed; no code available")

        # Apply code before payment
        apply1_resp = client.post("/api/checkout/apply", {"attempt_id": attempt_id, "code": code})
        apply1 = require_status(apply1_resp, 200, "apply before decline")
        require(apply1.get("valid") is True, f"Expected valid=true before decline: {apply1}")
        require(apply1.get("redeemed") is False, f"Expected redeemed=false before decline: {apply1}")
        require(
            apply1.get("discount_cents") == first_offer["discount_cents"],
            f"Applied discount mismatch: {apply1}",
        )

        # Attempt checkout with declined test card 4000
        decline_resp = client.post(
            "/api/checkout/complete",
            {
                "attempt_id": attempt_id,
                "code": code,
                "test_card_last4": "4000",
            },
        )
        require(
            decline_resp.status in (200, 402, 400),
            f"Declined card returned unexpected HTTP {decline_resp.status}: {decline_resp.raw_text[:200]}",
        )
        require(isinstance(decline_resp.body, dict), f"Declined response not JSON: {decline_resp.raw_text[:200]}")
        dec = decline_resp.body
        require(dec.get("ok") is False, f"Declined card must return ok=false, got: {dec}")
        require(dec.get("redeemed") is not True, f"Declined card must NOT mark redeemed=true: {dec}")
        require(dec.get("order_id") is None, f"Declined card must NOT mint order_id: {dec}")

        # Re-apply code — MUST still be valid & unredeemed
        apply2_resp = client.post("/api/checkout/apply", {"attempt_id": attempt_id, "code": code})
        apply2 = require_status(apply2_resp, 200, "apply after decline")
        require(apply2.get("valid") is True, f"CODE BURNED ON DECLINE: valid={apply2.get('valid')!r}, body={apply2}")
        require(apply2.get("redeemed") is False, f"CODE BURNED ON DECLINE: redeemed={apply2.get('redeemed')!r}, body={apply2}")

        return f"card 4000 declined cleanly (status={dec.get('status')}); code {code} survived valid=true, redeemed=false"

    # ------------------------------------------------------------------
    # 5. Race-Proof Single-Use Checkout Concurrency Hammer (20 threads)
    # ------------------------------------------------------------------
    def test_5_concurrency_hammer() -> str:
        code = ctx.get("primary_code")
        attempt_id = ctx.get("primary_attempt_id")
        first_offer = ctx.get("primary_offer")
        require(bool(code and attempt_id and first_offer), "Prerequisite Test 2 failed; no code available")

        n_workers = 20
        barrier = threading.Barrier(n_workers)

        def fire_checkout(_worker_idx: int) -> HttpResponse:
            barrier.wait(timeout=10.0)
            return client.post(
                "/api/checkout/complete",
                {
                    "attempt_id": attempt_id,
                    "code": code,
                    "test_card_last4": "4242",
                },
                timeout=20.0,
            )

        responses: List[HttpResponse] = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=n_workers) as pool:
            futures = [pool.submit(fire_checkout, i) for i in range(n_workers)]
            for fut in concurrent.futures.as_completed(futures):
                responses.append(fut.result())

        successes: List[HttpResponse] = []
        clean_rejects: List[HttpResponse] = []
        unexpected: List[HttpResponse] = []

        for resp in responses:
            body = resp.body if isinstance(resp.body, dict) else {}
            if resp.status == 200 and body.get("ok") is True:
                successes.append(resp)
            elif resp.status == 409 or (resp.status < 500 and body.get("ok") is False):
                clean_rejects.append(resp)
            else:
                unexpected.append(resp)

        require(
            len(unexpected) == 0,
            f"Concurrency hammer hit {len(unexpected)} server/unexpected errors: "
            + ", ".join(f"HTTP {r.status} ({r.raw_text[:80]})" for r in unexpected[:3]),
        )
        require(
            len(successes) == 1,
            f"RACE CONDITION DETECTED: expected EXACTLY 1 winner out of {n_workers}, got {len(successes)} "
            f"(clean_rejects={len(clean_rejects)})",
        )
        require(
            len(clean_rejects) == n_workers - 1,
            f"Expected {n_workers - 1} clean rejections, got {len(clean_rejects)}",
        )

        winner = successes[0].body
        require(isinstance(winner.get("order_id"), str) and len(winner["order_id"]) > 0, f"Winner missing order_id: {winner}")
        require(winner.get("redeemed") is True, f"Winner missing redeemed=true: {winner}")
        expected_net = LIST_PRICE_CENTS - first_offer["discount_cents"]
        require(winner.get("net_cents") == expected_net, f"Winner net_cents={winner.get('net_cents')} != {expected_net}")
        ctx["primary_order"] = winner

        # Re-apply code afterwards — MUST be redeemed=true and valid=false
        reapply_resp = client.post("/api/checkout/apply", {"attempt_id": attempt_id, "code": code})
        reapply = require_status(reapply_resp, 200, "apply after redemption")
        require(reapply.get("redeemed") is True, f"Post-purchase apply expected redeemed=true: {reapply}")
        require(reapply.get("valid") is False, f"Post-purchase apply expected valid=false: {reapply}")

        conflict_409s = sum(1 for r in clean_rejects if r.status == 409)
        hammer_p50 = statistics.median(r.latency_ms for r in responses)
        return (
            f"20 simultaneous charges -> 1 winner ({winner['order_id']}, ${expected_net / 100:.2f}), "
            f"19 rejected ({conflict_409s} HTTP 409), 0 errors, p50={hammer_p50:.1f}ms"
        )

    # ------------------------------------------------------------------
    # 6. Follow-Up Reminder & Working Unsubscribe Invariant
    # ------------------------------------------------------------------
    def test_6_reminder_and_unsubscribe() -> str:
        # Second unpurchased opted-in lead: test reminder trigger + idempotency
        _v2, offer2, _c2 = run_complete_lead(
            client,
            email=qa_unsub_email,
            answers=[0, 1, 1, 2, 0, 0, 1],
            attribution={"utm_source": "instagram", "utm_medium": "paid_social", "utm_campaign": "cooler-nights", "ad_id": "reel-04"},
            reminder_opt_in=True,
        )
        ctx["lead2_offer"] = offer2

        rem1_resp = client.post("/api/team/trigger-reminder", {"email": qa_unsub_email})
        rem1 = require_status(rem1_resp, 200, "trigger-reminder #1")
        sent_1 = reminder_sent_count(rem1)
        require(
            sent_1 == 1,
            f"Expected 1 reminder sent/previewed on first trigger for {qa_unsub_email}, got {sent_1} ({rem1})",
        )

        # Trigger again -> MUST be idempotent / zero double-sends
        rem2_resp = client.post("/api/team/trigger-reminder", {"email": qa_unsub_email})
        require(
            rem2_resp.status in (200, 409),
            f"Second trigger-reminder returned unexpected HTTP {rem2_resp.status}: {rem2_resp.raw_text[:200]}",
        )
        sent_2 = 0 if rem2_resp.status == 409 else reminder_sent_count(rem2_resp.body)
        require(
            sent_2 == 0,
            f"DOUBLE-SEND BUG: second trigger-reminder dispatched {sent_2} reminder(s): {rem2_resp.body}",
        )

        # Third unpurchased opted-in lead: unsubscribe first, then verify reminder is suppressed
        _v3, offer3, claim3_body = run_complete_lead(
            client,
            email=qa_optout_email,
            answers=[2, 1, 0, 2, 2, 1, 1],
            attribution={"utm_source": "youtube", "utm_medium": "video", "utm_campaign": "sleep-science", "ad_id": "yt-02"},
            reminder_opt_in=True,
        )
        ctx["lead3_offer"] = offer3

        unsub_token = extract_unsubscribe_token(claim_body=claim3_body)
        if not unsub_token:
            xray3_resp = client.get(
                f"/api/team/visitor/{urllib.parse.quote(qa_optout_email, safe='')}?scope=real"
            )
            if xray3_resp.status == 200 and isinstance(xray3_resp.body, dict):
                unsub_token = extract_unsubscribe_token(xray_body=xray3_resp.body)

        require(
            isinstance(unsub_token, str) and len(unsub_token) > 0,
            f"Could not obtain unsubscribe_token for {qa_optout_email} from claim or Visitor X-Ray",
        )

        unsub_resp = client.post(f"/api/unsubscribe/{urllib.parse.quote(unsub_token, safe='')}", {})
        unsub_body = require_status(unsub_resp, 200, "unsubscribe opt-out lead")
        require(unsub_body.get("ok") is True, f"Unsubscribe failed: {unsub_body}")

        # Verify unsubscribe idempotency too
        unsub_again_resp = client.post(f"/api/unsubscribe/{urllib.parse.quote(unsub_token, safe='')}", {})
        unsub_again = require_status(unsub_again_resp, 200, "unsubscribe idempotent repeat")
        require(unsub_again.get("ok") is True, f"Second unsubscribe failed: {unsub_again}")

        # Now attempt to trigger reminder on unsubscribed lead -> MUST be blocked/suppressed
        suppressed_resp = client.post("/api/team/trigger-reminder", {"email": qa_optout_email})
        require(
            suppressed_resp.status in (200, 400, 409, 422),
            f"Suppressed trigger-reminder returned unexpected HTTP {suppressed_resp.status}: {suppressed_resp.raw_text[:200]}",
        )
        suppressed_sent = (
            0
            if suppressed_resp.status >= 400
            else reminder_sent_count(suppressed_resp.body)
        )
        require(
            suppressed_sent == 0,
            f"UNSUBSCRIBE LOOPHOLE: reminder dispatched to unsubscribed lead {qa_optout_email}: {suppressed_resp.body}",
        )

        # Bonus adversarial check: purchased primary lead must also NEVER receive a reminder
        if ctx.get("primary_order"):
            purch_rem = client.post("/api/team/trigger-reminder", {"email": qa_email})
            purch_sent = 0 if purch_rem.status >= 400 else reminder_sent_count(purch_rem.body)
            require(
                purch_sent == 0,
                f"PURCHASED LEAD LOOPHOLE: reminder dispatched to already-purchased {qa_email}: {purch_rem.body}",
            )

        return (
            f"reminder sent once then idempotently skipped (0); "
            f"unsubscribe token suppressed future reminder (0 sent); purchased lead suppressed (0)"
        )

    # ------------------------------------------------------------------
    # 7. Tracking X-Ray Completeness + Strict Synthetic vs. Real Firewall
    # ------------------------------------------------------------------
    def test_7_xray_and_firewall() -> str:
        # 7a. Synthetic report completeness & integrity
        synth_resp = client.get("/api/team/report?scope=synthetic", timeout=20.0)
        synth = require_status(synth_resp, 200, "team report synthetic")
        require(synth.get("scope") == "synthetic", f"Expected scope='synthetic', got {synth.get('scope')!r}")

        synth_kpis = synth.get("kpis") or {}
        synth_visits = int(synth_kpis.get("total_visits", 0))
        require(synth_visits >= 3600, f"Expected >= 3,600 synthetic visits, got {synth_visits}")

        srm = synth.get("srm") or {}
        arm_split = srm.get("arm_split") or {}
        price_split = srm.get("random_price_split") or {}
        require(arm_split.get("passed") is True, f"Synthetic SRM arm_split failed: {arm_split}")
        require(price_split.get("passed") is True, f"Synthetic SRM random_price_split failed: {price_split}")

        leaderboard = synth.get("intent_leaderboard") or []
        require(isinstance(leaderboard, list) and len(leaderboard) >= 40, f"Expected >= 40 intent_leaderboard rows, got {len(leaderboard)}")
        steps_covered = {int(r["step_index"]) for r in leaderboard if isinstance(r, dict) and "step_index" in r}
        require(steps_covered == set(range(7)), f"Intent leaderboard missing quiz steps: got {sorted(steps_covered)}")
        q2_branches_covered = {
            r.get("branch_key")
            for r in leaderboard
            if isinstance(r, dict) and r.get("step_index") == 1
        }
        require(
            q2_branches_covered == set(EXPECTED_Q2_BRANCHES),
            f"Intent leaderboard missing Q2 branches: got {q2_branches_covered}",
        )
        populated_rows = sum(1 for r in leaderboard if isinstance(r, dict) and int(r.get("sample_n", 0)) > 0)
        require(populated_rows == len(leaderboard), f"Only {populated_rows}/{len(leaderboard)} intent rows have sample_n > 0")
        fdr_sig_rows = sum(
            1
            for r in leaderboard
            if isinstance(r, dict) and r.get("fdr_significant") is True and float(r.get("fdr_q_value", 1.0)) <= 0.05
        )
        require(fdr_sig_rows >= 2, f"Expected >= 2 BH-FDR significant rows, got {fdr_sig_rows}")

        bandit_cmp = synth.get("bandit_comparison") or {}
        policy_history = bandit_cmp.get("policy_history") or []
        require(isinstance(policy_history, list) and len(policy_history) > 0, "Synthetic policy_history is empty")
        ope_policies = (bandit_cmp.get("off_policy_eval") or {}).get("policies") or []
        require(len(ope_policies) == 4, f"Expected 4 off_policy_eval rows, got {len(ope_policies)}")
        require(
            all(isinstance(p.get("dr_ev_cents"), (int, float)) for p in ope_policies),
            f"Missing Doubly Robust dr_ev_cents in off_policy_eval: {ope_policies}",
        )

        synth_hot_leads = synth.get("hot_leads") or []
        require(isinstance(synth_hot_leads, list) and len(synth_hot_leads) > 0, "Synthetic hot_leads is empty")
        real_leaks_in_synth = [
            hl.get("email")
            for hl in synth_hot_leads
            if isinstance(hl, dict)
            and (
                hl.get("is_synthetic") is False
                or str(hl.get("email", "")) in (qa_email, qa_unsub_email, qa_optout_email)
            )
        ]
        require(len(real_leaks_in_synth) == 0, f"FIREWALL BREACH: real leads leaked into synthetic scope: {real_leaks_in_synth}")

        # 7b. Real report strict firewall + QA order verification
        real_resp = client.get("/api/team/report?scope=real", timeout=20.0)
        real = require_status(real_resp, 200, "team report real")
        require(real.get("scope") == "real", f"Expected scope='real', got {real.get('scope')!r}")

        real_kpis = real.get("kpis") or {}
        real_visits = int(real_kpis.get("total_visits", 0))
        real_offers = int(real_kpis.get("total_offers", 0))
        real_orders = extract_order_count(real)

        require(
            real_visits < synth_visits and real_visits < 3600,
            f"FIREWALL BREACH: real scope has {real_visits} visits (contaminated by synthetic {synth_visits})",
        )
        if "baseline_real_visits" in ctx:
            require(
                real_visits == ctx["baseline_real_visits"] + 4,
                f"Expected real visits delta +4 ({ctx['baseline_real_visits']} -> {ctx['baseline_real_visits'] + 4}), got {real_visits}",
            )
            require(
                real_offers == ctx["baseline_real_offers"] + 3,
                f"Expected real offers delta +3 ({ctx['baseline_real_offers']} -> {ctx['baseline_real_offers'] + 3}), got {real_offers}",
            )
            require(
                real_orders == ctx["baseline_real_orders"] + 1,
                f"Expected real orders delta +1 ({ctx['baseline_real_orders']} -> {ctx['baseline_real_orders'] + 1}), got {real_orders}",
            )
        else:
            require(real_visits >= 4, f"Expected >= 4 real visits, got {real_visits}")
            require(real_orders >= 1, f"Expected >= 1 real order, got {real_orders}")

        # Verify our exact Google / search-hsat-01 order is attributed in real ad_attribution
        real_ads = real.get("ad_attribution") or []
        matching_ad = next(
            (
                row
                for row in real_ads
                if isinstance(row, dict)
                and row.get("source") == "google"
                and row.get("campaign") == "sleep-disruption-test"
                and row.get("ad_id") == "search-hsat-01"
            ),
            None,
        )
        require(
            matching_ad is not None and int(matching_ad.get("orders", 0)) >= 1,
            f"Real ad_attribution missing attributed QA order for google/sleep-disruption-test/search-hsat-01: {real_ads}",
        )

        # Verify real hot_leads contain zero synthetic rows and exclude purchased/unsubscribed leads
        real_hot_leads = real.get("hot_leads") or []
        synth_leaks_in_real = [hl for hl in real_hot_leads if isinstance(hl, dict) and hl.get("is_synthetic") is True]
        require(len(synth_leaks_in_real) == 0, f"FIREWALL BREACH: synthetic rows in real hot_leads: {len(synth_leaks_in_real)}")
        real_hot_emails = {str(hl.get("email", "")).lower() for hl in real_hot_leads if isinstance(hl, dict)}
        require(qa_email not in real_hot_emails, f"Purchased lead {qa_email} must not appear in real hot_leads")
        require(qa_optout_email not in real_hot_emails, f"Unsubscribed lead {qa_optout_email} must not appear in real hot_leads")

        # 7c. Visitor X-Ray chronological event chain & preserved UTM attribution
        xray_resp = client.get(
            f"/api/team/visitor/{urllib.parse.quote(qa_email, safe='')}?scope=real",
            timeout=15.0,
        )
        xray = require_status(xray_resp, 200, "visitor X-Ray")
        events = extract_xray_events(xray)
        require(len(events) >= 15, f"Expected full event chain (>=15 events), got {len(events)}")

        # Check timestamps are chronologically ordered
        timestamps = [int(ev["occurred_at"]) for ev in events if isinstance(ev.get("occurred_at"), (int, float))]
        require(
            timestamps == sorted(timestamps),
            "Visitor X-Ray events are not in chronological order",
        )

        event_types = [extract_event_type(ev) for ev in events]
        expected_chain = [
            "landing_viewed",
            "question_answered",
            "question_answered",
            "question_answered",
            "question_answered",
            "question_answered",
            "question_answered",
            "question_answered",
            "result_viewed",
            "email_submitted",
            "discount_assigned",
            "retake_detected",
            "code_applied",
            "checkout_declined",
            "purchase_completed",
        ]
        ok_chain, missing_ev = is_subsequence(expected_chain, event_types)
        require(
            ok_chain,
            f"Visitor X-Ray missing or out-of-order event '{missing_ev}' in chain; observed={event_types}",
        )

        # Verify first-touch UTM attribution was preserved (NOT overwritten by retake's tiktok UTM)
        utm_source, ad_id = extract_xray_attribution(xray, events)
        require(
            utm_source == "google",
            f"Visitor X-Ray lost first-touch utm_source='google', got {utm_source!r}",
        )
        require(
            ad_id == "search-hsat-01",
            f"Visitor X-Ray lost first-touch ad_id='search-hsat-01', got {ad_id!r}",
        )

        ctx["pre_sim_synth_visits"] = synth_visits
        ctx["pre_sim_policy_len"] = len(policy_history)
        ctx["pre_sim_real_visits"] = real_visits
        ctx["pre_sim_real_offers"] = real_offers
        ctx["pre_sim_real_orders"] = real_orders

        return (
            f"synth={synth_visits} visits (SRM pass, {len(leaderboard)} intent rows, {len(policy_history)} policies, "
            f"{len(synth_hot_leads)} hot leads); real={real_visits} visits/{real_orders} orders (0 leaks); "
            f"X-Ray {len(events)} events + google/search-hsat-01 intact"
        )

    # ------------------------------------------------------------------
    # 8. Live Bandit Simulation Step
    # ------------------------------------------------------------------
    def test_8_simulate_step() -> str:
        if "pre_sim_synth_visits" not in ctx:
            synth_pre = require_status(client.get("/api/team/report?scope=synthetic", timeout=20.0), 200, "pre-sim synthetic")
            real_pre = require_status(client.get("/api/team/report?scope=real", timeout=20.0), 200, "pre-sim real")
            ctx["pre_sim_synth_visits"] = int((synth_pre.get("kpis") or {}).get("total_visits", 0))
            ctx["pre_sim_policy_len"] = len((synth_pre.get("bandit_comparison") or {}).get("policy_history") or [])
            ctx["pre_sim_real_visits"] = int((real_pre.get("kpis") or {}).get("total_visits", 0))
            ctx["pre_sim_real_offers"] = int((real_pre.get("kpis") or {}).get("total_offers", 0))
            ctx["pre_sim_real_orders"] = extract_order_count(real_pre)

        pre_synth = ctx["pre_sim_synth_visits"]
        pre_policy_len = ctx["pre_sim_policy_len"]
        pre_real_visits = ctx["pre_sim_real_visits"]
        pre_real_offers = ctx["pre_sim_real_offers"]
        pre_real_orders = ctx["pre_sim_real_orders"]

        sim_resp = client.post("/api/team/simulate-step", {}, timeout=25.0)
        require_status(sim_resp, 200, "simulate-step")

        synth_post = require_status(client.get("/api/team/report?scope=synthetic", timeout=20.0), 200, "post-sim synthetic")
        real_post = require_status(client.get("/api/team/report?scope=real", timeout=20.0), 200, "post-sim real")

        post_synth = int((synth_post.get("kpis") or {}).get("total_visits", 0))
        post_policy_len = len((synth_post.get("bandit_comparison") or {}).get("policy_history") or [])
        post_real_visits = int((real_post.get("kpis") or {}).get("total_visits", 0))
        post_real_offers = int((real_post.get("kpis") or {}).get("total_offers", 0))
        post_real_orders = extract_order_count(real_post)

        require(
            post_synth == pre_synth + 500,
            f"Expected synthetic visits +500 ({pre_synth} -> {pre_synth + 500}), got {post_synth}",
        )
        require(
            post_policy_len > pre_policy_len,
            f"Expected policy_history to grow ({pre_policy_len} -> >{pre_policy_len}), got {post_policy_len}",
        )
        require(
            post_real_visits == pre_real_visits
            and post_real_offers == pre_real_offers
            and post_real_orders == pre_real_orders,
            f"FIREWALL BREACH: simulate-step mutated real scope! "
            f"visits {pre_real_visits}->{post_real_visits}, "
            f"offers {pre_real_offers}->{post_real_offers}, "
            f"orders {pre_real_orders}->{post_real_orders}",
        )

        return (
            f"synthetic visits {pre_synth} -> {post_synth} (+500), "
            f"policy_history {pre_policy_len} -> {post_policy_len}; "
            f"real scope 100% untouched ({post_real_visits}v/{post_real_offers}off/{post_real_orders}ord)"
        )

    # Execute all 8 adversarial verification suites
    suites: List[Tuple[int, str, Callable[[], str]]] = [
        (1, "Health & Security Headers", test_1_health_and_headers),
        (2, "Full Stranger Journey + UTM Attribution", test_2_stranger_journey),
        (3, "Anti-Gaming / Stable Code Invariant", test_3_anti_gaming_stable_code),
        (4, "Declined Card Preserves Discount Code", test_4_declined_card_preserves_code),
        (5, "20-Way Concurrent Checkout Race Hammer", test_5_concurrency_hammer),
        (6, "Reminder Idempotency & Unsubscribe Lock", test_6_reminder_and_unsubscribe),
        (7, "Tracking X-Ray & Synthetic/Real Firewall", test_7_xray_and_firewall),
        (8, "Live Bandit Simulation Step (+500)", test_8_simulate_step),
    ]

    for idx, name, fn in suites:
        run_suite(idx, name, fn)

    total_ms = (time.perf_counter() - suite_t0) * 1000.0
    passed_count = sum(1 for r in results if r.passed)
    failed_count = len(results) - passed_count

    p50_ms = statistics.median(client.latencies_ms) if client.latencies_ms else 0.0
    p95_ms = (
        sorted(client.latencies_ms)[max(0, int(len(client.latencies_ms) * 0.95) - 1)]
        if client.latencies_ms
        else 0.0
    )
    max_ms = max(client.latencies_ms) if client.latencies_ms else 0.0

    # Clean, scannable SpaceX-grade scorecard
    bar = "=" * 88
    print(f"\n{bar}")
    print(f"  ORIENT SLEEP — ADVERSARIAL E2E VERIFICATION SCORECARD  ({base_url})")
    print(bar)
    for r in results:
        badge = "PASS" if r.passed else "FAIL"
        print(f"  [{badge}] #{r.index} {r.name:<42} {r.duration_ms:7.1f} ms")
        if r.passed and r.detail:
            print(f"         -> {r.detail}")
        elif not r.passed and r.error:
            print(f"         !! {r.error}")
    print("-" * 88)
    print(
        f"  SUMMARY : {passed_count}/{len(results)} PASSED, {failed_count} FAILED  |  "
        f"HTTP calls={client.request_count}  p50={p50_ms:.1f}ms  p95={p95_ms:.1f}ms  "
        f"max={max_ms:.1f}ms  total_ms={total_ms:.1f}ms"
    )
    print(f"{bar}\n")

    return 0 if failed_count == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
