#!/usr/bin/env python3
"""SpaceX-grade, zero-loophole master verification harness for Orient Sleep.

Executes all 4 release gates cleanly with ZERO production D1 writes, ZERO real
Resend emails, and ZERO real Stripe traffic:
  - Gate 1: Static analysis, forbidden-leak scan, favicon & WASM/bundle budgets
  - Gate 2: Rust workspace unit/property tests & causal-engine offline eval SLAs
  - Gate 3: Adversarial isolated workerd + local D1 end-to-end invariant suite
  - Gate 4: Guaranteed process/temp-dir teardown and machine-readable METRIC output
"""
from __future__ import annotations

import base64
import csv
import gzip
import hashlib
import hmac
import html
import math
import http.client
import io
import json
import os
import re
import shutil
import signal
import socket
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

TEAM_SECRET = "harness-isolated-team-key-99"
WH_SECRET = "whsec_harness_isolated_test_secret_99"
RESEND_WH_SECRET = "whsec_" + base64.b64encode(b"orient-harness-resend-svix-key-99").decode("ascii")
STRIPE_KEY = "sk_test_harness_isolated_dummy_key_000"

WASM_RAW_BUDGET_BYTES = 1100 * 1024
WASM_GZIP_BUDGET_BYTES = 350 * 1024

WORKSPACE_CRATES = (
    "causal-engine",
    "orion-core",
    "orion-stats",
    "orion-wasm",
)

FORBIDDEN_TEXT_LEAKS = (
    "Dual-Zone",
    "50°F",
    "mattress topper",
    "$2,195",
    "$2,495",
    "Claude Code",
)

FORBIDDEN_EXACT_LEAKS = (
    'ellipse cx="11"',
    'viewBox="0 0 22 15"',
    'viewBox:"0 0 22 15"',
)

TEST_RESULT_RE = re.compile(
    r"test result:\s+(ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;"
)
METRIC_RE = re.compile(r"^METRIC\s+([A-Za-z0-9_]+)=([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$")
CSV_FORMULA_PREFIX_RE = re.compile(r"^[\t\r\n ]*[=+\-@]")
VALID_FRICTION_LABELS = frozenset(
    {
        "Top drop-off",
        "Slow hesitation",
        "High signal",
        "Low signal",
        "Healthy",
    }
)


def assert_proof_shape(proof: object, scope: str) -> None:
    """`proof` is present, never shows a number before its sample is ready, and never prices symptoms."""
    assert isinstance(proof, dict), f"[{scope}] missing proof: {proof!r}"
    assert proof["min_sample"] == 20 and proof["randomization"] in ("pending", "passed", "failed")
    failed = proof["randomization"] == "failed"
    assert bool(proof.get("randomization_reason")) == failed
    if failed:
        assert not proof["findings"] and not proof["combinations"]["top"]
        assert all(not r["result"] or r["result"]["verdict"] not in ("proven", "likely") for r in proof["answers"])
        assert all(not r["result"] or not r["result"]["gain_is_clear"] for r in proof["group_pricing"])
    assert all(f["kind"] != "combination_predicts_buying" for f in proof["findings"])
    for row in proof["discount_response"]:
        result = row["result"]
        if result and result["need"] in ("needs_discount", "lift_not_worth_it"):
            assert result["best_is_clear"] and not failed
    gated = [proof["clock"], proof["shortest_quiz"]]
    for key, size in (("answers", 40), ("discount_response", 16), ("group_pricing", 4), ("questions", 7)):
        assert len(proof[key]) == size, f"[{scope}] proof.{key}: expected {size} rows, got {len(proof[key])}"
        gated.extend(proof[key])
    for row in gated:
        assert isinstance(row["n"], int) and row["n"] >= 0
        if row["status"] == "pending":
            assert row["result"] is None and row["more_needed"] > 0, f"[{scope}] pending row shows numbers: {row}"
        else:
            assert row["status"] == "ready" and row["more_needed"] == 0, f"[{scope}] bad proof row: {row}"
            assert row["result"] is not None or row is proof["shortest_quiz"], f"[{scope}] ready row is empty: {row}"
    for row in proof["discount_response"] + proof["group_pricing"]:
        assert row["question_key"][:2] in ("q3", "q5", "q6", "q7"), f"[{scope}] symptom used for pricing: {row}"
    for row in proof["answers"] + proof["questions"]:
        assert row["used_for_pricing"] is (row["question_key"][:2] in ("q3", "q5", "q6", "q7"))
    combos = proof["combinations"]
    assert combos["survived"] <= combos["tested"] and len(combos["top"]) <= 5
    assert (combos["status"] == "ready") is (combos["tested"] > 0)
    order = {"proven": 0, "likely": 1, "suggestive": 2}
    ranks = [order[f["strength"]] for f in proof["findings"]]
    assert ranks == sorted(ranks), f"[{scope}] proof findings are not ordered by strength"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def run_checked(cmd: list[str], cwd: str, label: str) -> subprocess.CompletedProcess[str]:
    t0 = time.monotonic()
    res = subprocess.run(
        cmd,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    elapsed_s = time.monotonic() - t0
    if res.returncode != 0:
        tail_out = (res.stdout or "")[-2500:]
        tail_err = (res.stderr or "")[-2500:]
        raise AssertionError(
            f"{label} failed (exit {res.returncode} in {elapsed_s:.2f}s)\n"
            f"CMD: {' '.join(cmd)}\n"
            f"--- STDOUT ---\n{tail_out}\n"
            f"--- STDERR ---\n{tail_err}"
        )
    print(f"  [OK] {label} ({elapsed_s:.2f}s)")
    return res


def parse_cargo_test_totals(output: str) -> tuple[int, int, int, int]:
    matches = TEST_RESULT_RE.findall(output)
    if not matches:
        raise AssertionError(f"Could not parse any 'test result:' lines from cargo test output:\n{output[-2000:]}")
    passed = 0
    failed = 0
    ignored = 0
    failed_suites = 0
    for status, p_str, f_str, i_str in matches:
        if status != "ok":
            failed_suites += 1
        passed += int(p_str)
        failed += int(f_str)
        ignored += int(i_str)
    return passed, failed, ignored, failed_suites


def sign_stripe(secret: str, payload: str, ts: int | None = None) -> str:
    stamp = int(time.time()) if ts is None else int(ts)
    sig = hmac.new(
        secret.encode("utf-8"),
        f"{stamp}.{payload}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return f"t={stamp},v1={sig}"


def sign_svix(secret: str, svix_id: str, payload: str, ts: int | None = None) -> dict[str, str]:
    stamp = str(int(time.time()) if ts is None else int(ts))
    key_b64 = secret[6:] if secret.startswith("whsec_") else secret
    key_bytes = base64.b64decode(key_b64)
    mac = hmac.new(
        key_bytes,
        f"{svix_id}.{stamp}.{payload}".encode("utf-8"),
        hashlib.sha256,
    ).digest()
    sig_b64 = base64.b64encode(mac).decode("ascii")
    return {
        "svix-id": svix_id,
        "svix-timestamp": stamp,
        "svix-signature": f"v1,{sig_b64}",
    }


def set_local_d1_email_provider_id(persist_dir: str, offer_id: str, provider_msg_id: str) -> None:
    """Attach a deterministic provider_message_id on the isolated local D1 welcome job (zero real Resend calls)."""
    for root, dirs, files in os.walk(persist_dir):
        dirs.sort()
        for fname in sorted(files):
            if not fname.endswith(".sqlite"):
                continue
            db_path = os.path.join(root, fname)
            conn = sqlite3.connect(db_path, timeout=10.0)
            try:
                has_tbl = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_email_jobs'"
                ).fetchone()
                if not has_tbl:
                    continue
                cur = conn.execute(
                    "UPDATE v2_email_jobs SET provider_message_id = ? WHERE offer_id = ? AND job_type = 'welcome_code'",
                    (provider_msg_id, offer_id),
                )
                conn.commit()
                if cur.rowcount == 1:
                    return
            finally:
                conn.close()
    raise AssertionError(
        f"Could not attach provider_message_id={provider_msg_id!r} to welcome_code job for offer_id={offer_id!r}"
    )


def verify_local_d1_query_plans(persist_dir: str) -> None:
    """Assert SQLite EXPLAIN QUERY PLAN uses SEARCH / COVERING INDEX (zero SCAN) and duplicate index is dropped."""
    for root, dirs, files in os.walk(persist_dir):
        dirs.sort()
        for fname in sorted(files):
            if not fname.endswith(".sqlite"):
                continue
            db_path = os.path.join(root, fname)
            conn = sqlite3.connect(db_path, timeout=10.0)
            try:
                has_tbl = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_offers'"
                ).fetchone()
                if not has_tbl:
                    continue

                for dropped_idx in ("idx_v2_events_real_type", "idx_v2_offers_real_issued"):
                    dup_idx = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='index' AND name=?",
                        (dropped_idx,),
                    ).fetchone()
                    assert dup_idx is None, (
                        f"Duplicate index {dropped_idx} must be dropped by migration 0008"
                    )

                plan_specs: list[tuple[str, str, tuple[object, ...], tuple[str, ...], str, bool]] = [
                    (
                        "v2_offers(first_attempt_id, is_synthetic)",
                        "EXPLAIN QUERY PLAN SELECT id FROM v2_offers WHERE first_attempt_id = ? AND is_synthetic = 0",
                        ("att_plan_probe",),
                        ("idx_v2_offers_first_attempt", "idx_v2_offers_first_attempt_synth"),
                        "first_attempt_id=?",
                        False,
                    ),
                    (
                        "v2_email_jobs(is_synthetic, status)",
                        "EXPLAIN QUERY PLAN SELECT status, COUNT(*) AS cnt FROM v2_email_jobs WHERE is_synthetic = 0 GROUP BY status",
                        (),
                        ("idx_v2_email_jobs_synth_status",),
                        "is_synthetic=?",
                        True,
                    ),
                    (
                        "v2_events(visitor_id, event_type, is_synthetic)",
                        "EXPLAIN QUERY PLAN SELECT COUNT(*) FROM v2_events WHERE visitor_id = ? AND event_type = ? AND is_synthetic = 0",
                        ("vis_plan_probe", "result_heatmap_tapped"),
                        ("idx_v2_events_visitor_type",),
                        "visitor_id=?",
                        True,
                    ),
                    (
                        "v2_events(is_synthetic, event_type, attempt_id, occurred_at)",
                        "EXPLAIN QUERY PLAN SELECT 1 AS hit FROM v2_events WHERE is_synthetic = 0 AND event_type = ? AND attempt_id = ? AND detail_json = ? AND occurred_at >= ? LIMIT 1",
                        ("result_heatmap_tapped", "att_plan_probe", "{}", 0),
                        ("idx_v2_events_real_attempt_type",),
                        "attempt_id=?",
                        False,
                    ),
                    (
                        "v2_orders(payment_ref, is_synthetic)",
                        "EXPLAIN QUERY PLAN SELECT * FROM v2_orders WHERE payment_ref = ? AND is_synthetic = 0",
                        ("cs_test_probe",),
                        ("idx_v2_orders_payment_ref_synth",),
                        "payment_ref=?",
                        False,
                    ),
                ]
                for label, sql, params, expected_indexes, required_clause, require_covering in plan_specs:
                    rows = conn.execute(sql, params).fetchall()
                    details = " | ".join(str(r[3]) for r in rows if len(r) >= 4)
                    assert (
                        "SEARCH " in details
                        and any(idx in details for idx in expected_indexes)
                        and required_clause in details
                    ), (
                        f"EXPLAIN QUERY PLAN for {label} missing SEARCH via {expected_indexes} ({required_clause}): {details!r}"
                    )
                    if require_covering:
                        assert any(f"COVERING INDEX {idx}" in details for idx in expected_indexes), (
                            f"EXPLAIN QUERY PLAN for {label} expected COVERING INDEX {expected_indexes}: {details!r}"
                        )
                    assert "SCAN " not in details, (
                        f"EXPLAIN QUERY PLAN for {label} regressed to full table SCAN: {details!r}"
                    )
                print(
                    "  [OK 3.1] SQLite EXPLAIN QUERY PLAN verified (SEARCH/COVERING INDEX on v2_offers, "
                    "v2_email_jobs, v2_events; 0 SCAN; idx_v2_events_real_type dropped)"
                )
                return
            finally:
                conn.close()
    raise AssertionError(f"Could not locate local D1 sqlite DB in {persist_dir} for EXPLAIN QUERY PLAN verification")


class HttpClient:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    def request_with_headers(
        self,
        method: str,
        path: str,
        body: object = None,
        headers: dict[str, str] | None = None,
        raw_body: str | bytes | None = None,
        timeout: float = 20.0,
    ) -> tuple[int, object, dict[str, str], float]:
        hdrs = dict(headers or {})
        data: bytes | None = None
        if raw_body is not None:
            data = raw_body.encode("utf-8") if isinstance(raw_body, str) else bytes(raw_body)
            hdrs.setdefault("Content-Type", "application/json")
        elif body is not None:
            if isinstance(body, (bytes, bytearray)):
                data = bytes(body)
            elif isinstance(body, str):
                data = body.encode("utf-8")
            else:
                data = json.dumps(body).encode("utf-8")
                hdrs.setdefault("Content-Type", "application/json")
        req_obj = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers=hdrs,
            method=method,
        )
        t0 = time.monotonic()
        try:
            with urllib.request.urlopen(req_obj, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                elapsed_ms = (time.monotonic() - t0) * 1000.0
                resp_hdrs = {k.lower(): v for k, v in resp.headers.items()}
                try:
                    return resp.status, json.loads(raw), resp_hdrs, elapsed_ms
                except Exception:
                    return resp.status, raw, resp_hdrs, elapsed_ms
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", errors="replace")
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            resp_hdrs = {k.lower(): v for k, v in err.headers.items()} if err.headers else {}
            try:
                return err.code, json.loads(raw), resp_hdrs, elapsed_ms
            except Exception:
                return err.code, raw, resp_hdrs, elapsed_ms

    def request_timed(
        self,
        method: str,
        path: str,
        body: object = None,
        headers: dict[str, str] | None = None,
        raw_body: str | bytes | None = None,
        timeout: float = 20.0,
    ) -> tuple[int, object, float]:
        st, payload, _, elapsed_ms = self.request_with_headers(
            method,
            path,
            body=body,
            headers=headers,
            raw_body=raw_body,
            timeout=timeout,
        )
        return st, payload, elapsed_ms

    def req(
        self,
        method: str,
        path: str,
        body: object = None,
        headers: dict[str, str] | None = None,
        raw_body: str | bytes | None = None,
    ) -> tuple[int, object]:
        st, payload, _ = self.request_timed(
            method,
            path,
            body=body,
            headers=headers,
            raw_body=raw_body,
        )
        return st, payload


def terminate_process_group(proc: subprocess.Popen[str] | None) -> None:
    if proc is None:
        return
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
        try:
            proc.wait(timeout=2)
        except Exception:
            pass


def read_workerd_log_tail(log_path: str, max_chars: int = 3500) -> str:
    try:
        with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()[-max_chars:]
    except OSError:
        return ""


def run_gate_1(repo: str, worker_dir: str, metrics: dict[str, float | int]) -> None:
    print("\n=== GATE 1: Static Analysis, Hygiene & Budgets ===")
    run_checked(
        ["cargo", "fmt", "--manifest-path", "crates/Cargo.toml", "--all", "--check"],
        cwd=repo,
        label="cargo fmt --check",
    )
    run_checked(
        [
            "cargo",
            "clippy",
            "--manifest-path",
            "crates/Cargo.toml",
            "--profile",
            "gate-test",
            "--all-targets",
            "--",
            "-D",
            "warnings",
        ],
        cwd=repo,
        label="cargo clippy --profile gate-test --all-targets -D warnings",
    )
    run_checked(
        ["npm", "--prefix", "apps/web", "run", "build"],
        cwd=repo,
        label="npm --prefix apps/web run build",
    )
    run_checked(
        ["npm", "--prefix", "apps/worker", "run", "typecheck"],
        cwd=repo,
        label="npm --prefix apps/worker run typecheck",
    )
    run_checked(
        ["npm", "--prefix", "apps/worker", "run", "dry-run"],
        cwd=repo,
        label="npm --prefix apps/worker run dry-run",
    )

    # Scan ALL files in apps/web/dist/ for forbidden legacy / branding / eye-SVG leaks.
    dist_dir = os.path.join(repo, "apps", "web", "dist")
    assert os.path.isdir(dist_dir), f"Missing web dist directory: {dist_dir}"
    favicon_path = os.path.join(dist_dir, "favicon.svg")
    assert os.path.isfile(favicon_path), f"Missing required favicon: {favicon_path}"

    scanned_files = 0
    leaks: list[str] = []
    lower_forbidden = [(tok, tok.lower()) for tok in FORBIDDEN_TEXT_LEAKS]
    for root, dirs, files in os.walk(dist_dir):
        dirs.sort()
        for fname in sorted(files):
            fpath = os.path.join(root, fname)
            rel = os.path.relpath(fpath, dist_dir)
            with open(fpath, "rb") as fh:
                raw_bytes = fh.read()
            scanned_files += 1
            text = raw_bytes.decode("utf-8", errors="ignore")
            text_lower = text.lower()
            for orig_tok, low_tok in lower_forbidden:
                if low_tok in text_lower:
                    leaks.append(f"{rel}: forbidden leak {orig_tok!r}")
            for exact_tok in FORBIDDEN_EXACT_LEAKS:
                if exact_tok in text:
                    leaks.append(f"{rel}: forbidden leak {exact_tok!r}")
    assert scanned_files > 0, "apps/web/dist/ contained zero files"
    assert not leaks, "Forbidden leaks detected in apps/web/dist/:\n  " + "\n  ".join(leaks)
    print(f"  [OK] Scanned {scanned_files} files in apps/web/dist/ (0 forbidden leaks; favicon.svg present)")

    raw_kib_budget = WASM_RAW_BUDGET_BYTES // 1024
    gzip_kib_budget = WASM_GZIP_BUDGET_BYTES // 1024
    # Assert WASM size budgets against configured constants.
    wasm_path = os.path.join(worker_dir, "src", "orion_wasm.wasm")
    assert os.path.isfile(wasm_path), f"Missing compiled WASM binary: {wasm_path}"
    with open(wasm_path, "rb") as fh:
        wasm_bytes = fh.read()
    wasm_raw_bytes = len(wasm_bytes)
    wasm_gzip_bytes = len(gzip.compress(wasm_bytes, compresslevel=9))
    assert wasm_raw_bytes <= WASM_RAW_BUDGET_BYTES, (
        f"orion_wasm.wasm raw size {wasm_raw_bytes} B exceeds {raw_kib_budget} KiB ({WASM_RAW_BUDGET_BYTES} B)"
    )
    assert wasm_gzip_bytes <= WASM_GZIP_BUDGET_BYTES, (
        f"orion_wasm.wasm gzip size {wasm_gzip_bytes} B exceeds {gzip_kib_budget} KiB ({WASM_GZIP_BUDGET_BYTES} B)"
    )
    print(
        f"  [OK] orion_wasm.wasm budgets: raw={wasm_raw_bytes / 1024:.1f} KiB (<={raw_kib_budget}), "
        f"gzip={wasm_gzip_bytes / 1024:.1f} KiB (<={gzip_kib_budget})"
    )

    # Assert Worker dry-run bundle exports inbound email() rejection handler.
    dry_js_path = os.path.join(worker_dir, "dist-dry-run", "index.js")
    assert os.path.isfile(dry_js_path), f"Missing worker dry-run bundle: {dry_js_path}"
    with open(dry_js_path, "r", encoding="utf-8") as fh:
        dry_js = fh.read()
    assert "setReject(" in dry_js and "This address does not accept replies." in dry_js, (
        "Worker dry-run bundle missing inbound email() setReject('This address does not accept replies.')"
    )
    print("  [OK] Worker dry-run bundle exports inbound email() rejection handler")

    metrics["gate1_dist_files_scanned"] = scanned_files
    metrics["gate1_wasm_raw_bytes"] = wasm_raw_bytes
    metrics["gate1_wasm_gzip_bytes"] = wasm_gzip_bytes
    print("[PASS GATE 1] Static analysis, forbidden-leak scan, favicon & WASM/bundle budgets verified")


def run_gate_2(repo: str, metrics: dict[str, float | int]) -> None:
    print("\n=== GATE 2: Formal Math Tests & Causal-Engine Eval ===")
    full_test = run_checked(
        ["cargo", "test", "--manifest-path", "crates/Cargo.toml", "--profile", "gate-test"],
        cwd=repo,
        label="cargo test --profile gate-test (workspace)",
    )
    total_passed, total_failed, total_ignored, failed_suites = parse_cargo_test_totals(
        full_test.stdout
    )
    assert failed_suites == 0 and total_failed == 0, (
        f"Rust test failures detected: failed={total_failed}, failed_suites={failed_suites}"
    )
    assert total_ignored == 0, f"Ignored Rust tests are forbidden: ignored={total_ignored}"
    assert total_passed >= 55, f"Expected >= 55 passing Rust tests, got {total_passed}"

    # Verify every library crate individually has > 0 passing tests (excluding eval bin / empty doc-tests).
    crate_counts: dict[str, int] = {}
    for crate in WORKSPACE_CRATES:
        crate_res = run_checked(
            [
                "cargo",
                "test",
                "--manifest-path",
                "crates/Cargo.toml",
                "--profile",
                "gate-test",
                "-p",
                crate,
                "--lib",
                "--tests",
            ],
            cwd=repo,
            label=f"cargo test -p {crate} --lib --tests",
        )
        c_passed, c_failed, c_ignored, c_bad = parse_cargo_test_totals(crate_res.stdout)
        assert c_bad == 0 and c_failed == 0 and c_ignored == 0, (
            f"Crate {crate} had non-passing tests: passed={c_passed}, failed={c_failed}, ignored={c_ignored}"
        )
        assert c_passed > 0, f"Crate {crate} must have > 0 passing tests (got 0)"
        crate_counts[crate] = c_passed
    summary_str = ", ".join(f"{k}={v}" for k, v in crate_counts.items())
    print(f"  [OK] Workspace tests passed: total={total_passed} ({summary_str}; 0 failed, 0 ignored)")

    # Run release causal-engine eval benchmark and enforce formal math SLAs.
    eval_res = run_checked(
        [
            "cargo",
            "run",
            "--manifest-path",
            "crates/Cargo.toml",
            "--release",
            "-p",
            "causal-engine",
            "--bin",
            "eval",
        ],
        cwd=repo,
        label="cargo run --release -p causal-engine --bin eval",
    )
    eval_metrics: dict[str, float] = {}
    for line in (eval_res.stdout or "").splitlines():
        match = METRIC_RE.match(line.strip())
        if match:
            eval_metrics[match.group(1)] = float(match.group(2))

    required_eval_keys = (
        "roc_auc",
        "brier_score",
        "ece",
        "bandit_lift_cents",
        "srm_gate_clean_pass",
        "srm_gate_skew_blocked",
        "primary_ms",
        "heavy_ranker_ndcg",
        "top_probe_info_gain_bits",
        "cadr_abs_error_cents",
        "sequential_srm_clean_p",
        "sequential_srm_skew_evalue",
        "laplace_ci_coverage",
        "top_probe_voi_cents_per_min",
        "media_fatigue_evalue",
        "calibration_bias",
        "beta_quadrature_max_err",
        "group_rerank_diverse",
    )
    for key in required_eval_keys:
        assert key in eval_metrics, f"Missing METRIC {key} in causal-engine eval output"

    assert eval_metrics["roc_auc"] >= 0.65, f"Expected roc_auc >= 0.65, got {eval_metrics['roc_auc']}"
    assert eval_metrics["brier_score"] <= 0.18, f"Expected brier_score <= 0.18, got {eval_metrics['brier_score']}"
    assert eval_metrics["ece"] <= 0.04, f"Expected 2D Platt calibrated ece <= 0.04, got {eval_metrics['ece']}"
    assert eval_metrics["bandit_lift_cents"] >= 25.0, (
        f"Expected bandit_lift_cents >= 25.0, got {eval_metrics['bandit_lift_cents']}"
    )
    assert int(round(eval_metrics["srm_gate_clean_pass"])) == 1, (
        f"Expected srm_gate_clean_pass == 1, got {eval_metrics['srm_gate_clean_pass']}"
    )
    assert int(round(eval_metrics["srm_gate_skew_blocked"])) == 1, (
        f"Expected srm_gate_skew_blocked == 1, got {eval_metrics['srm_gate_skew_blocked']}"
    )
    assert eval_metrics["primary_ms"] < 100.0, (
        f"Expected primary_ms < 100.0, got {eval_metrics['primary_ms']}"
    )
    assert eval_metrics["heavy_ranker_ndcg"] >= 0.85, (
        f"Expected heavy_ranker_ndcg >= 0.85, got {eval_metrics['heavy_ranker_ndcg']}"
    )
    assert eval_metrics["top_probe_info_gain_bits"] > 0.0, (
        f"Expected top_probe_info_gain_bits > 0.0, got {eval_metrics['top_probe_info_gain_bits']}"
    )
    assert eval_metrics["cadr_abs_error_cents"] <= 120.0, (
        f"Expected cadr_abs_error_cents <= 120.0, got {eval_metrics['cadr_abs_error_cents']}"
    )
    assert eval_metrics["sequential_srm_clean_p"] >= 0.05, (
        f"Expected sequential_srm_clean_p >= 0.05, got {eval_metrics['sequential_srm_clean_p']}"
    )
    assert eval_metrics["sequential_srm_skew_evalue"] >= 100.0, (
        f"Expected sequential_srm_skew_evalue >= 100.0, got {eval_metrics['sequential_srm_skew_evalue']}"
    )
    assert eval_metrics["laplace_ci_coverage"] >= 0.80, (
        f"Expected laplace_ci_coverage >= 0.80, got {eval_metrics['laplace_ci_coverage']}"
    )
    assert eval_metrics["top_probe_voi_cents_per_min"] > 0.0, (
        f"Expected top_probe_voi_cents_per_min > 0.0, got {eval_metrics['top_probe_voi_cents_per_min']}"
    )
    assert eval_metrics["media_fatigue_evalue"] >= 10.0, (
        f"Expected media_fatigue_evalue >= 10.0, got {eval_metrics['media_fatigue_evalue']}"
    )
    assert math.isfinite(eval_metrics["calibration_bias"]), (
        f"Expected finite calibration_bias, got {eval_metrics['calibration_bias']}"
    )
    assert eval_metrics["beta_quadrature_max_err"] <= 1e-6, (
        f"Expected beta_quadrature_max_err <= 1e-6, got {eval_metrics['beta_quadrature_max_err']}"
    )
    assert int(round(eval_metrics["group_rerank_diverse"])) == 1, (
        f"Expected group_rerank_diverse == 1, got {eval_metrics['group_rerank_diverse']}"
    )
    print(
        "  [OK] Eval SLAs: "
        f"AUC={eval_metrics['roc_auc']:.4f} (>=0.65), "
        f"Brier={eval_metrics['brier_score']:.4f} (<=0.18), "
        f"ECE={eval_metrics['ece']:.4f} (<=0.04), "
        f"BanditLift={eval_metrics['bandit_lift_cents']:.2f}c (>=25), "
        f"NDCG@10={eval_metrics['heavy_ranker_ndcg']:.4f} (>=0.85), "
        f"TopProbeIG={eval_metrics['top_probe_info_gain_bits']:.4f}b (>0), "
        f"CADRErr={eval_metrics['cadr_abs_error_cents']:.2f}c (<=120), "
        f"SeqSRM(clean_p={eval_metrics['sequential_srm_clean_p']:.4f}>=0.05, skew_e={eval_metrics['sequential_srm_skew_evalue']:.2e}>=100), "
        f"LaplaceCov={eval_metrics['laplace_ci_coverage']:.4f} (>=0.80), "
        f"VOI={eval_metrics['top_probe_voi_cents_per_min']:.2f}c/m (>0), "
        f"FatigueE={eval_metrics['media_fatigue_evalue']:.2f} (>=10), "
        f"QuadErr={eval_metrics['beta_quadrature_max_err']:.2e} (<=1e-6), "
        f"GroupDiverse=1, SRM=1/1, primary={eval_metrics['primary_ms']:.2f}ms (<100ms)"
    )

    metrics["gate2_rust_tests_passed"] = total_passed
    metrics["gate2_eval_primary_ms"] = round(eval_metrics["primary_ms"], 3)
    metrics["gate2_eval_roc_auc"] = round(eval_metrics["roc_auc"], 4)
    metrics["gate2_eval_brier_score"] = round(eval_metrics["brier_score"], 4)
    metrics["gate2_eval_ece"] = round(eval_metrics["ece"], 4)
    metrics["gate2_eval_bandit_lift_cents"] = round(eval_metrics["bandit_lift_cents"], 2)
    metrics["gate2_eval_heavy_ranker_ndcg"] = round(eval_metrics["heavy_ranker_ndcg"], 4)
    metrics["gate2_eval_top_probe_info_gain_bits"] = round(eval_metrics["top_probe_info_gain_bits"], 4)
    metrics["gate2_eval_cadr_abs_error_cents"] = round(eval_metrics["cadr_abs_error_cents"], 2)
    metrics["gate2_eval_sequential_srm_clean_p"] = round(eval_metrics["sequential_srm_clean_p"], 4)
    metrics["gate2_eval_sequential_srm_skew_evalue"] = round(eval_metrics["sequential_srm_skew_evalue"], 4)
    metrics["gate2_eval_laplace_ci_coverage"] = round(eval_metrics["laplace_ci_coverage"], 4)
    metrics["gate2_eval_top_probe_voi_cents_per_min"] = round(eval_metrics["top_probe_voi_cents_per_min"], 2)
    metrics["gate2_eval_media_fatigue_evalue"] = round(eval_metrics["media_fatigue_evalue"], 4)
    metrics["gate2_eval_calibration_bias"] = round(eval_metrics["calibration_bias"], 4)
    metrics["gate2_eval_beta_quadrature_max_err"] = eval_metrics["beta_quadrature_max_err"]
    metrics["gate2_eval_group_rerank_diverse"] = int(round(eval_metrics["group_rerank_diverse"]))
    print("[PASS GATE 2] Formal math tests & causal-engine offline eval verified")


def run_gate_3(
    worker_dir: str,
    persist_dir: str,
    workerd_log_path: str,
    metrics: dict[str, float | int],
) -> subprocess.Popen[str]:
    print("\n=== GATE 3: Adversarial Isolated workerd + Local D1 Proof ===")

    # 3.1 Clean isolated D1 + migration idempotency proof (apply 0004..0008 twice).
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0003_orient_v2.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0003_orient_v2.sql",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0004_hardening_indexes.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0004_hardening_indexes.sql (pass 1)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0004_hardening_indexes.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0004_hardening_indexes.sql (pass 2 idempotency)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0005_onboarding_and_offer_indexes.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0005_onboarding_and_offer_indexes.sql (pass 1)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0005_onboarding_and_offer_indexes.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0005_onboarding_and_offer_indexes.sql (pass 2 idempotency)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0006_landing_views.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0006_landing_views.sql (pass 1)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0006_landing_views.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0006_landing_views.sql (pass 2 idempotency)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0007_backend_intelligence_indexes.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0007_backend_intelligence_indexes.sql (pass 1)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0007_backend_intelligence_indexes.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0007_backend_intelligence_indexes.sql (pass 2 idempotency)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0008_covering_indexes_and_dedupe.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0008_covering_indexes_and_dedupe.sql (pass 1)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0008_covering_indexes_and_dedupe.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0008_covering_indexes_and_dedupe.sql (pass 2 idempotency)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0009_order_receipt_index.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0009_order_receipt_index.sql (pass 1)",
    )
    run_checked(
        [
            "npx",
            "wrangler",
            "d1",
            "execute",
            "DB",
            "--local",
            "--persist-to",
            persist_dir,
            "--file",
            "migrations/0009_order_receipt_index.sql",
        ],
        cwd=worker_dir,
        label="D1 migration 0009_order_receipt_index.sql (pass 2 idempotency)",
    )
    verify_local_d1_query_plans(persist_dir)

    # 3.2 Start local wrangler dev on free port with isolated dummy keys (ZERO real mail/Stripe).
    port = free_port()
    client = HttpClient(f"http://127.0.0.1:{port}")
    cmd = [
        "npx",
        "wrangler",
        "dev",
        "--local",
        "--port",
        str(port),
        "--persist-to",
        persist_dir,
        "--show-interactive-dev-session=false",
        "--var",
        "CHECKOUT_MODE:stripe-test",
        "--var",
        "MAIL_MODE:preview",
        "--var",
        "RESULT_WRITER:rules_fallback",
        "--var",
        f"TEAM_KEY:{TEAM_SECRET}",
        "--var",
        f"STRIPE_TEST_SECRET_KEY:{STRIPE_KEY}",
        "--var",
        f"STRIPE_TEST_WEBHOOK_SECRET:{WH_SECRET}",
        "--var",
        f"RESEND_WEBHOOK_SECRET:{RESEND_WH_SECRET}",
    ]
    with open(workerd_log_path, "w", encoding="utf-8") as log_fh:
        proc = subprocess.Popen(
            cmd,
            cwd=worker_dir,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )

    try:
        for _ in range(50):
            if proc.poll() is not None:
                raise AssertionError(f"wrangler dev exited prematurely with code {proc.returncode}")
            try:
                st, health = client.req("GET", "/api/health")
                if st == 200 and isinstance(health, dict) and health.get("ok") is True:
                    break
            except Exception:
                pass
            time.sleep(0.5)
        else:
            raise AssertionError("workerd did not become healthy within 25s")

        # Prime /api/health twice after readiness, then time 5 warm calls over a reused keep-alive socket.
        health_samples_ms: list[float] = []
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10.0)
        try:
            for prime_idx in range(2):
                conn.request("GET", "/api/health", headers={"Connection": "keep-alive"})
                prime_resp = conn.getresponse()
                prime_raw = prime_resp.read().decode("utf-8", errors="replace")
                assert prime_resp.status == 200, (
                    f"/api/health prime #{prime_idx + 1} returned {prime_resp.status}: {prime_raw}"
                )

            for sample_idx in range(5):
                t_h = time.monotonic()
                conn.request("GET", "/api/health", headers={"Connection": "keep-alive"})
                resp = conn.getresponse()
                raw = resp.read().decode("utf-8", errors="replace")
                sample_ms = (time.monotonic() - t_h) * 1000.0
                health = json.loads(raw)
                assert resp.status == 200 and isinstance(health, dict), (
                    f"Unexpected /api/health sample #{sample_idx + 1}: {resp.status} {health}"
                )
                assert (
                    health.get("ok") is True
                    and health.get("checkout") == "stripe-test"
                    and health.get("team_protected") is True
                    and health.get("db_connected") is True
                    and health.get("wasm_ready") is True
                ), f"Health payload invariant failed on sample #{sample_idx + 1}: {health}"
                health_samples_ms.append(sample_ms)
        finally:
            conn.close()

        health_min_ms = min(health_samples_ms)
        health_ms = float(statistics.median(health_samples_ms))
        health_max_ms = max(health_samples_ms)
        samples_fmt = ", ".join(f"{s:.1f}ms" for s in health_samples_ms)
        assert health_ms < 50.0, (
            f"Expected warm /api/health median < 50.0ms, got median={health_ms:.1f}ms "
            f"(min={health_min_ms:.1f}ms, max={health_max_ms:.1f}ms; samples=[{samples_fmt}])"
        )
        # Verify strict security headers on both SPA HTML (GET /) and API JSON (GET /api/health).
        st_root, root_body, root_hdrs, _ = client.request_with_headers("GET", "/")
        assert st_root == 200 and "Dual-Zone" not in str(root_body) and "50°F" not in str(root_body), (
            f"GET / failed or leaked legacy copy: status={st_root}"
        )
        st_h_hdr, _, api_hdrs, _ = client.request_with_headers("GET", "/api/health")
        assert st_h_hdr == 200
        for label, hmap, expected_csp_token in (
            ("GET /", root_hdrs, "default-src 'self'"),
            ("GET /api/health", api_hdrs, "default-src 'none'"),
        ):
            csp = hmap.get("content-security-policy", "")
            assert expected_csp_token in csp and "frame-ancestors 'none'" in csp, (
                f"{label} missing expected Content-Security-Policy ({expected_csp_token!r}): {csp!r}"
            )
            assert hmap.get("x-content-type-options", "").lower() == "nosniff", (
                f"{label} missing X-Content-Type-Options: nosniff ({hmap.get('x-content-type-options')!r})"
            )
            assert hmap.get("x-frame-options", "").upper() == "DENY", (
                f"{label} missing X-Frame-Options: DENY ({hmap.get('x-frame-options')!r})"
            )
            assert hmap.get("referrer-policy", "").lower() == "strict-origin-when-cross-origin", (
                f"{label} missing Referrer-Policy ({hmap.get('referrer-policy')!r})"
            )
            assert "camera=()" in hmap.get("permissions-policy", ""), (
                f"{label} missing Permissions-Policy ({hmap.get('permissions-policy')!r})"
            )

        st_miss, _ = client.req("GET", "/missing.js")
        assert st_miss == 404, f"Missing static file GET /missing.js must return 404 (not 200 HTML): {st_miss}"
        root_etag = root_hdrs.get("etag", "")
        assert root_etag, f"GET / missing ETag header: {root_hdrs}"
        assert client.req("GET", "/", headers={"If-None-Match": root_etag})[0] == 304, (
            f"GET / with matching If-None-Match {root_etag!r} must return 304"
        )
        assert client.req("GET", "/", headers={"If-None-Match": f'W/"other", {root_etag}'})[0] == 304, (
            f"GET / with comma-separated If-None-Match must return 304"
        )

        st_schema, schema, schema_hdrs, _ = client.request_with_headers("GET", "/api/quiz/schema")
        assert (
            st_schema == 200
            and isinstance(schema, dict)
            and schema.get("total_steps") == 7
            and schema.get("list_price_cents") == 2500
            and schema.get("discount_tiers_cents") == [300, 600, 1000]
            and isinstance(schema.get("q2_branches"), dict)
            and len(schema["q2_branches"]) == 4
            and isinstance(schema.get("shared_questions"), list)
            and len(schema["shared_questions"]) == 5
        ), f"Unexpected /api/quiz/schema payload: {st_schema} {schema}"
        schema_etag = schema_hdrs.get("etag", "")
        assert schema_etag, f"GET /api/quiz/schema missing ETag header: {schema_hdrs}"
        assert client.req("GET", "/api/quiz/schema", headers={"If-None-Match": schema_etag})[0] == 304, (
            f"GET /api/quiz/schema with matching If-None-Match {schema_etag!r} must return 304"
        )
        assert client.req("GET", "/api/quiz/schema", headers={"If-None-Match": f'W/"other", {schema_etag}'})[0] == 304, (
            "GET /api/quiz/schema with comma-separated If-None-Match must return 304"
        )

        st_cfg, cfg = client.req("GET", "/api/config")
        assert (
            st_cfg == 200
            and isinstance(cfg, dict)
            and cfg.get("list_price_cents") == 2500
            and cfg.get("discount_tiers_cents") == [300, 600, 1000]
            and cfg.get("checkout_mode") == "stripe-test"
            and cfg.get("team_key_required") is True
            and cfg.get("email_live") is False
            and cfg.get("ai_live") is False
        ), f"Unexpected /api/config payload: {st_cfg} {cfg}"
        st_head_cfg, head_cfg_body = client.req("HEAD", "/api/config")
        assert st_head_cfg == 200 and head_cfg_body == "", (
            f"HEAD /api/config must return 200 with empty body: {st_head_cfg} {head_cfg_body!r}"
        )

        print(
            f"  [OK 3.2] /api/health healthy (5 warm keep-alive calls: "
            f"min={health_min_ms:.1f}ms, median={health_ms:.1f}ms <50ms, max={health_max_ms:.1f}ms), "
            f"CSP/security headers, 404 /missing.js, 304 ETag, /api/quiz/schema & /api/config OK"
        )

        # 3.3 Fail-closed TEAM_KEY matrix across ALL team routes (missing auth + wrong Bearer -> 401).
        team_routes: list[tuple[str, str, object]] = [
            ("GET", "/api/team/report?scope=synthetic", None),
            ("GET", "/api/team/intelligence?scope=synthetic", None),
            ("POST", "/api/team/visitors", {"scope": "synthetic"}),
            ("POST", "/api/team/visitor", {"email": "test@example.invalid", "scope": "synthetic"}),
            ("GET", "/api/team/export?scope=synthetic&dataset=intent&format=csv", None),
            ("POST", "/api/team/refit", {}),
            ("POST", "/api/team/ai-memo", {"scope": "synthetic"}),
            ("POST", "/api/team/verdict", {"scope": "synthetic"}),
            ("POST", "/api/team/simulate-step", {}),
            ("POST", "/api/team/trigger-reminder", {"email": "test@example.invalid"}),
        ]
        bad_hdr = {"Authorization": "Bearer wrong-team-key"}
        for method, route, payload in team_routes:
            st_no_auth, _ = client.req(method, route, body=payload)
            assert st_no_auth == 401, f"Missing auth on {method} {route} returned {st_no_auth} (expected 401)"
            st_bad_auth, _ = client.req(method, route, body=payload, headers=bad_hdr)
            assert st_bad_auth == 401, f"Wrong Bearer on {method} {route} returned {st_bad_auth} (expected 401)"
        print(f"  [OK 3.3] TEAM_KEY fail-closed (401 missing + wrong Bearer) across all {len(team_routes)} team routes")

        # 3.4 Synthetic scope, CAC-to-Zero verdicts, AI memo, SRM refit & latency SLAs.
        hdr = {"Authorization": f"Bearer {TEAM_SECRET}"}
        st, syn1, cold_ms = client.request_timed("GET", "/api/team/report?scope=synthetic", headers=hdr)
        assert st == 200 and isinstance(syn1, dict), f"Synthetic report failed: {st} {syn1}"
        assert syn1.get("scope") == "synthetic", f"Unexpected scope: {syn1.get('scope')}"
        assert len(syn1["intent_leaderboard"]) == 40, (
            f"Expected 40 intent_leaderboard rows, got {len(syn1['intent_leaderboard'])}"
        )
        assert (
            syn1["model_calibration"]["roc_auc"] > 0.55
            and syn1["model_calibration"]["method"] == "l2_logistic_cv5_temp"
        ), f"Expected auto-calibrated l2_logistic_cv5_temp with AUC > 0.55, got: {syn1['model_calibration']}"

        assert_proof_shape(syn1.get("proof"), "synthetic")
        syn_clock = syn1["proof"]["clock"]["result"]
        assert syn_clock and 0 < syn_clock["percent"] <= 100 and syn1["proof"]["findings"], (
            f"Expected a running synthetic proof clock with findings, got: {syn1['proof']['clock']}"
        )

        ad_rows = syn1.get("ad_attribution")
        assert isinstance(ad_rows, list) and len(ad_rows) >= 6, f"Expected >=6 ad_attribution rows: {ad_rows}"
        assert any(
            r.get("is_zero_cac") is True and r.get("channel_action") == "organic"
            for r in ad_rows
        ), "Expected at least one zero-CAC organic/referral row in synthetic ad_attribution"
        assert all(
            isinstance(r.get("max_cac_cents"), int)
            and r["max_cac_cents"] >= 0
            and r.get("channel_action") in ("organic", "scale", "hold", "pause")
            for r in ad_rows
        ), f"Invalid max_cac_cents or channel_action in synthetic ad_attribution: {ad_rows}"

        sim_onb = syn1["onboarding"]
        assert len(sim_onb["findings"]) == 5 and all(f["status"] == "ready" for f in sim_onb["findings"]), (
            f"Simulated onboarding findings must all have enough data: {sim_onb['findings']}"
        )
        assert sim_onb["basis"]["people"] > 1000 and sim_onb["landing"]["recorded"] is True

        syn_funnel = syn1.get("funnel_dropoff")
        assert isinstance(syn_funnel, dict), f"Missing synthetic funnel_dropoff: {syn_funnel}"
        syn_onb = syn_funnel.get("onboarding_summary")
        assert isinstance(syn_onb, dict), f"Missing synthetic onboarding_summary: {syn_onb}"
        assert (
            isinstance(syn_onb.get("median_quiz_seconds"), (int, float))
            and not isinstance(syn_onb.get("median_quiz_seconds"), bool)
            and syn_onb["median_quiz_seconds"] > 0
        ), f"Expected synthetic median_quiz_seconds > 0, got: {syn_onb.get('median_quiz_seconds')}"
        assert (
            isinstance(syn_onb.get("highest_signal_bits"), (int, float))
            and not isinstance(syn_onb.get("highest_signal_bits"), bool)
            and syn_onb["highest_signal_bits"] > 0.0
        ), f"Expected synthetic highest_signal_bits > 0.0, got: {syn_onb.get('highest_signal_bits')}"
        assert (
            isinstance(syn_onb.get("plain_english_headline"), str)
            and bool(syn_onb["plain_english_headline"].strip())
        ), f"Expected non-empty synthetic plain_english_headline, got: {syn_onb.get('plain_english_headline')}"
        assert (
            isinstance(syn_onb.get("biggest_macro_leak_label"), str)
            and bool(syn_onb["biggest_macro_leak_label"].strip())
            and isinstance(syn_onb.get("biggest_macro_leak_drop_pct"), (int, float))
            and not isinstance(syn_onb.get("biggest_macro_leak_drop_pct"), bool)
            and syn_onb["biggest_macro_leak_drop_pct"] >= 0.0
        ), f"Expected valid synthetic biggest_macro_leak fields, got: {syn_onb}"
        assert (
            isinstance(syn_onb.get("partner_shares_count"), int)
            and not isinstance(syn_onb.get("partner_shares_count"), bool)
            and syn_onb["partner_shares_count"] > 0
        ), f"Expected synthetic partner_shares_count > 0, got: {syn_onb.get('partner_shares_count')}"
        assert (
            isinstance(syn_onb.get("heatmap_interactions_count"), int)
            and not isinstance(syn_onb.get("heatmap_interactions_count"), bool)
            and syn_onb["heatmap_interactions_count"] > 0
        ), f"Expected synthetic heatmap_interactions_count > 0, got: {syn_onb.get('heatmap_interactions_count')}"
        syn_steps = syn_funnel.get("steps")
        assert isinstance(syn_steps, list) and len(syn_steps) > 0, (
            f"Expected non-empty synthetic funnel_dropoff.steps: {syn_steps}"
        )
        for step_row in syn_steps:
            assert (
                isinstance(step_row, dict)
                and isinstance(step_row.get("info_gain_bits"), (int, float))
                and not isinstance(step_row.get("info_gain_bits"), bool)
                and step_row["info_gain_bits"] >= 0.0
                and step_row.get("friction_label") in VALID_FRICTION_LABELS
            ), f"Invalid info_gain_bits or friction_label in synthetic funnel step: {step_row}"

        st, syn2, warm_ms = client.request_timed("GET", "/api/team/report?scope=synthetic", headers=hdr)
        assert st == 200 and isinstance(syn2, dict) and warm_ms < 150.0, (
            f"Expected warm synthetic report < 150ms, got {warm_ms:.1f}ms (status={st})"
        )

        st, syn_vis, vis_ms = client.request_timed("POST", "/api/team/visitors", {"scope": "synthetic", "q": ""}, headers=hdr)
        assert (
            st == 200
            and isinstance(syn_vis, dict)
            and syn_vis.get("total", 0) >= 1000
            and len(syn_vis.get("matches", [])) >= 10
            and vis_ms < 80.0
        ), f"Synthetic visitors SLA failed: status={st}, ms={vis_ms:.1f}ms"

        lead_email = syn1["hot_leads"][0]["email"]
        st, syn_xr, xr_ms = client.request_timed(
            "POST",
            "/api/team/visitor",
            {"email": lead_email, "scope": "synthetic"},
            headers=hdr,
        )
        assert (
            st == 200
            and isinstance(syn_xr, dict)
            and syn_xr.get("email") == lead_email
            and len(syn_xr.get("exposures", [])) >= 7
            and syn_xr.get("ai_result", {}).get("headline")
            and isinstance(syn_xr.get("offer"), dict)
            and "unsubscribe_token" not in syn_xr["offer"]
            and xr_ms < 80.0
        ), f"Synthetic X-Ray SLA or token-redaction failed: status={st}, ms={xr_ms:.1f}ms, offer={syn_xr.get('offer') if isinstance(syn_xr, dict) else None}"

        st, memo = client.req("POST", "/api/team/ai-memo", body={"scope": "synthetic"}, headers=hdr)
        assert (
            st == 200
            and isinstance(memo, dict)
            and memo.get("ok") is True
            and isinstance(memo.get("bullets"), list)
            and len(memo["bullets"]) == 3
            and all(isinstance(b, str) and b.strip() for b in memo["bullets"])
            and memo.get("headline")
            and memo.get("next_action")
        ), f"Unexpected /api/team/ai-memo response: {st} {memo}"

        st, verdict = client.req("POST", "/api/team/verdict", body={"scope": "synthetic"}, headers=hdr)
        assert (
            st == 200
            and isinstance(verdict, dict)
            and verdict.get("ok") is True
            and verdict.get("scope") == "synthetic"
            and isinstance(verdict.get("headline"), str)
            and bool(verdict["headline"].strip())
            and isinstance(verdict.get("working"), list)
            and isinstance(verdict.get("not_working"), list)
            and isinstance(verdict.get("next"), list)
        ), f"Unexpected /api/team/verdict response: {st} {verdict}"

        st, refit = client.req("POST", "/api/team/refit", body={}, headers=hdr)
        assert (
            st == 200
            and isinstance(refit, dict)
            and refit.get("ok") is True
            and refit.get("promoted") is False
            and refit.get("policy_version") == "v1-prior"
            and refit.get("mature_observations") == 0
            and refit.get("srm_blocked") is False
        ), f"Unexpected /api/team/refit response: {st} {refit}"

        st, syn_intel = client.req("GET", "/api/team/intelligence?scope=synthetic", headers=hdr)
        assert st == 200 and isinstance(syn_intel, dict) and syn_intel.get("scope") == "synthetic", (
            f"Synthetic /api/team/intelligence failed: {st} {syn_intel}"
        )
        syn_intel_meta = syn_intel.get("intelligence")
        assert (
            isinstance(syn_intel_meta, dict)
            and isinstance(syn_intel_meta.get("engine_version"), str)
            and bool(syn_intel_meta["engine_version"].strip())
            and isinstance(syn_intel_meta.get("pricing_mode"), str)
            and bool(syn_intel_meta["pricing_mode"].strip())
            and isinstance(syn_intel_meta.get("cadr_best_policy_key"), str)
            and bool(syn_intel_meta["cadr_best_policy_key"].strip())
        ), f"Invalid synthetic intelligence summary: {syn_intel_meta}"
        syn_media = syn_intel.get("media_intelligence")
        assert (
            isinstance(syn_media, dict)
            and isinstance(syn_media.get("channels"), list)
            and len(syn_media["channels"]) > 0
            and isinstance(syn_media.get("zero_cac_share"), (int, float))
            and not isinstance(syn_media.get("zero_cac_share"), bool)
            and 0.0 <= float(syn_media["zero_cac_share"]) <= 1.0
            and isinstance(syn_media.get("organic_leverage_multiplier"), (int, float))
            and not isinstance(syn_media.get("organic_leverage_multiplier"), bool)
            and float(syn_media["organic_leverage_multiplier"]) >= 1.0
            and (syn_media.get("top_scale_channel") is None or isinstance(syn_media.get("top_scale_channel"), str))
            and any(
                isinstance(ch, dict)
                and ch.get("channel_id") == "referral"
                and ch.get("fatigue_status") == "fresh"
                for ch in syn_media["channels"]
            )
        ), f"Invalid synthetic media_intelligence: {syn_media}"
        syn_srm = syn_intel.get("srm")
        syn_arm_seq = syn_srm.get("arm_sequential") if isinstance(syn_srm, dict) else None
        assert (
            isinstance(syn_arm_seq, dict)
            and isinstance(syn_arm_seq.get("e_value"), (int, float))
            and not isinstance(syn_arm_seq.get("e_value"), bool)
            and math.isfinite(float(syn_arm_seq["e_value"]))
            and float(syn_arm_seq["e_value"]) > 0.0
            and isinstance(syn_arm_seq.get("always_valid_p"), (int, float))
            and not isinstance(syn_arm_seq.get("always_valid_p"), bool)
            and 0.0 <= float(syn_arm_seq["always_valid_p"]) <= 1.0
            and isinstance(syn_arm_seq.get("alert"), bool)
        ), f"Invalid synthetic srm.arm_sequential: {syn_srm}"
        syn_ope = syn_intel.get("off_policy_eval")
        syn_ope_policies = syn_ope.get("policies") if isinstance(syn_ope, dict) else None
        assert (
            isinstance(syn_ope_policies, list)
            and len(syn_ope_policies) > 0
            and isinstance(syn_ope_policies[0], dict)
            and isinstance(syn_ope_policies[0].get("cadr_ev_cents"), (int, float))
            and not isinstance(syn_ope_policies[0].get("cadr_ev_cents"), bool)
            and math.isfinite(float(syn_ope_policies[0]["cadr_ev_cents"]))
        ), f"Invalid synthetic off_policy_eval.policies[0].cadr_ev_cents: {syn_ope}"
        syn_proof_sum = syn_intel.get("proof_summary")
        assert (
            isinstance(syn_proof_sum, dict)
            and syn_proof_sum.get("randomization") == "passed"
            and isinstance(syn_proof_sum.get("findings_count"), int)
            and not isinstance(syn_proof_sum.get("findings_count"), bool)
            and syn_proof_sum["findings_count"] > 0
        ), f"Invalid synthetic proof_summary: {syn_proof_sum}"
        print(
            f"  [OK 3.4] Synthetic SLAs (cold={cold_ms:.0f}ms, warm={warm_ms:.1f}ms <150ms, "
            f"visitors={vis_ms:.1f}ms <80ms, xray={xr_ms:.1f}ms <80ms), CAC-to-Zero, AI memo (3 bullets), "
            f"refit & /api/team/intelligence (pricing={syn_intel_meta['pricing_mode']}, "
            f"cadr_best={syn_intel_meta['cadr_best_policy_key']}) OK"
        )

        # 3.5 Adversarial input & fuzz boundaries (never 500!).
        st, adv_v = client.req("POST", "/api/visit/start", body={})
        assert st == 200 and isinstance(adv_v, dict)
        adv_att = adv_v["attempt_id"]

        assert client.req("POST", "/api/quiz/result", body={"attempt_id": adv_att})[0] == 400, (
            "0-answer /api/quiz/result must return 400"
        )
        assert client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": adv_att, "email": "zero@example.invalid"},
        )[0] == 400, "0-answer /api/offer/claim must return 400"

        # Complete only 6 steps (0..5) -> claim must still return 400.
        for step in range(6):
            st_a, _ = client.req(
                "POST",
                "/api/quiz/answer",
                body={"attempt_id": adv_att, "step_index": step, "answer_index": 0},
            )
            assert st_a == 200, f"Step {step} on adversarial attempt failed: {st_a}"
        assert client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": adv_att, "email": "six@example.invalid"},
        )[0] == 400, "6-answer /api/offer/claim must return 400"

        # Out-of-range, negative, malformed JSON, and JSON array bodies must all return 400 (never 500).
        fuzz_cases: list[tuple[str, str, object, str | bytes | None]] = [
            ("step_index=99", "/api/quiz/answer", {"attempt_id": adv_att, "step_index": 99, "answer_index": 0}, None),
            ("answer_index=9", "/api/quiz/answer", {"attempt_id": adv_att, "step_index": 0, "answer_index": 9}, None),
            ("negative step_index", "/api/quiz/answer", {"attempt_id": adv_att, "step_index": -1, "answer_index": 0}, None),
            ("negative answer_index", "/api/quiz/answer", {"attempt_id": adv_att, "step_index": 0, "answer_index": -2}, None),
            ("malformed JSON", "/api/quiz/answer", None, "{not valid json"),
            ("JSON array body", "/api/quiz/answer", None, "[1, 2, 3]"),
            ("malformed JSON on visit", "/api/visit/start", None, "{broken"),
            ("JSON array on visit", "/api/visit/start", None, '["bad"]'),
        ]
        for label, route, payload, raw in fuzz_cases:
            st_f, body_f = client.req("POST", route, body=payload, raw_body=raw)
            assert st_f == 400, f"Fuzz case '{label}' on {route} returned {st_f} (expected 400): {body_f}"

        # Honeypot website field -> 400; scanner UA -> 403; path-traversal session_id -> 400.
        assert client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": adv_att, "email": "bot@example.invalid", "website": "https://spam.invalid"},
        )[0] == 400, "Honeypot website field must return 400"
        assert client.req(
            "POST",
            "/api/visit/start",
            body={},
            headers={"User-Agent": "sqlmap/1.7"},
        )[0] == 403, "Scanner User-Agent sqlmap/1.7 must return 403"
        assert client.req(
            "GET",
            f"/api/checkout/stripe-status?session_id={urllib.parse.quote('../../etc', safe='')}",
        )[0] == 400, "Invalid session_id=../../etc must return 400"

        # Cross-origin CSRF guard (403 origin_forbidden) vs same-origin (200) + oversized >4 KiB payload (413).
        st_csrf, body_csrf = client.req(
            "POST",
            "/api/event",
            body={"visitor_id": None, "attempt_id": None, "event_type": "preview_pattern_tapped"},
            headers={"Origin": "https://evil.example"},
        )
        assert (
            st_csrf == 403
            and isinstance(body_csrf, dict)
            and body_csrf.get("code") == "origin_forbidden"
        ), f"Cross-origin POST /api/event must return 403 origin_forbidden: {st_csrf} {body_csrf}"
        st_sfs, body_sfs = client.req(
            "POST",
            "/api/event",
            body={"visitor_id": None, "attempt_id": None, "event_type": "preview_pattern_tapped"},
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        assert (
            st_sfs == 403
            and isinstance(body_sfs, dict)
            and body_sfs.get("code") == "origin_forbidden"
        ), f"Sec-Fetch-Site: cross-site POST /api/event must return 403 origin_forbidden: {st_sfs} {body_sfs}"
        st_same, body_same = client.req(
            "POST",
            "/api/event",
            body={"visitor_id": None, "attempt_id": None, "event_type": "preview_pattern_tapped"},
            headers={"Origin": f"http://127.0.0.1:{port}"},
        )
        assert (
            st_same == 200
            and isinstance(body_same, dict)
            and body_same.get("ok") is True
            and body_same.get("recorded") is False
        ), f"Same-origin POST /api/event must return 200: {st_same} {body_same}"
        st_big, body_big = client.req(
            "POST",
            "/api/event",
            body={"event_type": "preview_pattern_tapped", "meta": {"pad": "x" * 4500}},
        )
        assert (
            st_big == 413
            and isinstance(body_big, dict)
            and body_big.get("code") == "payload_too_large"
        ), f"Oversized (>4 KiB) POST /api/event must return 413 payload_too_large: {st_big} {body_big}"
        utf8_payload = json.dumps(
            {"event_type": "preview_pattern_tapped", "meta": {"pad": "\u2603" * 1500}},
            ensure_ascii=False,
        )
        st_utf8, body_utf8 = client.req("POST", "/api/event", raw_body=utf8_payload)
        assert (
            st_utf8 == 413
            and isinstance(body_utf8, dict)
            and body_utf8.get("code") == "payload_too_large"
        ), f"3-byte UTF-8 (>4 KiB byte length, <4K code units) POST /api/event must return 413: {st_utf8} {body_utf8}"
        print(
            "  [OK 3.5] Adversarial fuzzing, 0/6-answer lockouts, honeypot (400), sqlmap (403), "
            "CSRF Origin (403/200), >4KiB ASCII/UTF-8 payloads (413) & session_id guard (400) OK"
        )

        # 3.6 End-to-end Zero-CAC referral + branch-switch + retake/incognito anti-gaming.
        formula_campaign = "=CMD|' /C calc'!A0"
        st, v1 = client.req(
            "POST",
            "/api/visit/start",
            body={
                "attribution": {
                    "utm_source": "referral",
                    "utm_medium": "partner_share",
                    "utm_campaign": formula_campaign,
                    "ad_id": "share_rem_3am",
                }
            },
        )
        assert st == 200 and isinstance(v1, dict)
        att1 = v1["attempt_id"]

        # Q1=0 (heat_trap), switch Back to Q1=1 (wake_3am), then complete Q2..Q7 (with oversized latency_ms clamp test on step 5).
        st, sw0 = client.req("POST", "/api/quiz/answer", body={"attempt_id": att1, "step_index": 0, "answer_index": 0})
        assert st == 200 and isinstance(sw0, dict) and sw0.get("branch_key") == "heat_trap"
        st, sw1 = client.req("POST", "/api/quiz/answer", body={"attempt_id": att1, "step_index": 0, "answer_index": 1})
        assert st == 200 and isinstance(sw1, dict) and sw1.get("branch_key") == "wake_3am"
        for step in range(1, 7):
            ans_body: dict[str, object] = {"attempt_id": att1, "step_index": step, "answer_index": 0}
            if step == 5:
                ans_body["latency_ms"] = 9_999_999
            assert client.req("POST", "/api/quiz/answer", body=ans_body)[0] == 200

        st, brief0 = client.req("POST", "/api/quiz/result", body={"attempt_id": att1})
        assert st == 200 and isinstance(brief0, dict), f"/api/quiz/result failed: {st} {brief0}"
        assert brief0.get("cached") is False and brief0.get("branch_key") == "wake_3am" and brief0["brief"]["headline"]
        assert isinstance(brief0.get("answers"), dict) and len(brief0["answers"]) == 7 and brief0["answers"].get("6") == 0, (
            f"Expected all 7 answers with Q7=0 in initial /api/quiz/result payload, got: {brief0.get('answers')}"
        )

        # Post-result answer edit must invalidate v2_ai_results (cached=False + updated answer).
        assert client.req(
            "POST",
            "/api/quiz/answer",
            body={"attempt_id": att1, "step_index": 6, "answer_index": 2},
        )[0] == 200
        st, brief_edit = client.req("POST", "/api/quiz/result", body={"attempt_id": att1})
        assert (
            st == 200
            and isinstance(brief_edit, dict)
            and brief_edit.get("cached") is False
            and isinstance(brief_edit.get("answers"), dict)
            and brief_edit["answers"].get("6") == 2
        ), f"Post-result Q7 edit must regenerate uncached brief with Q7=2: {st} {brief_edit}"

        # Immediate repeat without answer change hits cache (cached=True).
        st, brief_cached = client.req("POST", "/api/quiz/result", body={"attempt_id": att1})
        assert st == 200 and isinstance(brief_cached, dict) and brief_cached.get("cached") is True, (
            f"Repeat /api/quiz/result without edits should return cached=True: {st} {brief_cached}"
        )

        # Changing Q1 branch post-result clears Q2 -> /api/quiz/result must return 400 until Q2 is re-answered.
        st, sw_post = client.req("POST", "/api/quiz/answer", body={"attempt_id": att1, "step_index": 0, "answer_index": 2})
        assert st == 200 and isinstance(sw_post, dict) and sw_post.get("branch_key") == "sleep_onset"
        assert client.req("POST", "/api/quiz/result", body={"attempt_id": att1})[0] == 400, (
            "Q1 branch-switch post-result clears Q2 and must reject /api/quiz/result with 400 until Q2 is answered"
        )

        # Switch back to wake_3am + re-answer Q2 -> regenerates fresh uncached brief with all 7 answers.
        st, sw_back = client.req("POST", "/api/quiz/answer", body={"attempt_id": att1, "step_index": 0, "answer_index": 1})
        assert st == 200 and isinstance(sw_back, dict) and sw_back.get("branch_key") == "wake_3am"
        assert client.req("POST", "/api/quiz/answer", body={"attempt_id": att1, "step_index": 1, "answer_index": 0})[0] == 200
        st, brief = client.req("POST", "/api/quiz/result", body={"attempt_id": att1})
        assert st == 200 and isinstance(brief, dict), f"Post-rebranch /api/quiz/result failed: {st} {brief}"
        assert (
            brief.get("cached") is False
            and brief.get("branch_key") == "wake_3am"
            and brief["brief"]["headline"]
            and isinstance(brief.get("answers"), dict)
            and len(brief["answers"]) == 7
            and brief["answers"].get("6") == 2
        ), f"Unexpected post-rebranch /api/quiz/result payload: {brief}"

        # Onboarding micro-telemetry: adversarial rejection + null/null no-op + pre-quiz/post-quiz visitor collapse + tap cap + dedupe.
        assert client.req(
            "POST",
            "/api/event",
            body={"visitor_id": v1["visitor_id"], "attempt_id": att1, "event_type": "evil_event"},
        )[0] == 400, "Unknown onboarding event_type 'evil_event' must return 400"
        assert client.req(
            "POST",
            "/api/event",
            body={
                "visitor_id": v1["visitor_id"],
                "attempt_id": att1,
                "event_type": "result_heatmap_tapped",
                "meta": {f"k{i}": i for i in range(9)},
            },
        )[0] == 400, "POST /api/event meta with 9 keys (>8) must return 400"
        assert client.req(
            "POST",
            "/api/event",
            body={
                "visitor_id": v1["visitor_id"],
                "attempt_id": att1,
                "event_type": "result_heatmap_tapped",
                "meta": {"note": "x" * 121},
            },
        )[0] == 400, "POST /api/event meta string >120 chars must return 400"

        st_null, ev_null = client.req(
            "POST",
            "/api/event",
            body={"visitor_id": None, "attempt_id": None, "event_type": "preview_pattern_tapped"},
        )
        assert (
            st_null == 200
            and isinstance(ev_null, dict)
            and ev_null.get("ok") is True
            and ev_null.get("recorded") is False
        ), f"POST /api/event with null/null visitor must gracefully return recorded=False: {st_null} {ev_null}"

        # Two preview_pattern_tapped events from 1 visitor (one pre-quiz with attempt_id=None, one with att1) must collapse to preview_taps_count=1.
        st_pre, ev_pre = client.req(
            "POST",
            "/api/event",
            body={
                "visitor_id": v1["visitor_id"],
                "attempt_id": None,
                "event_type": "preview_pattern_tapped",
                "meta": {"pattern": "sleep_onset"},
            },
        )
        assert (
            st_pre == 200
            and isinstance(ev_pre, dict)
            and ev_pre.get("ok") is True
            and ev_pre.get("recorded") is True
        ), f"Pre-quiz preview_pattern_tapped event failed: {st_pre} {ev_pre}"

        st_prev, ev_prev = client.req(
            "POST",
            "/api/event",
            body={
                "visitor_id": v1["visitor_id"],
                "attempt_id": att1,
                "event_type": "preview_pattern_tapped",
                "meta": {"pattern": "rem_3am"},
            },
        )
        assert (
            st_prev == 200
            and isinstance(ev_prev, dict)
            and ev_prev.get("ok") is True
            and ev_prev.get("recorded") is True
        ), f"Valid preview_pattern_tapped event failed: {st_prev} {ev_prev}"

        # Interactive tap cap: first 10 result_heatmap_tapped calls record, 11th caps cleanly (recorded=False).
        for tap_idx in range(10):
            st_hm, ev_hm = client.req(
                "POST",
                "/api/event",
                body={
                    "visitor_id": v1["visitor_id"],
                    "attempt_id": att1,
                    "event_type": "result_heatmap_tapped",
                    "meta": {"slot": tap_idx},
                },
            )
            assert st_hm == 200 and isinstance(ev_hm, dict) and ev_hm.get("ok") is True and ev_hm.get("recorded") is True, (
                f"Valid result_heatmap_tapped #{tap_idx + 1} failed: {st_hm} {ev_hm}"
            )
        st_hm11, ev_hm11 = client.req(
            "POST",
            "/api/event",
            body={
                "visitor_id": v1["visitor_id"],
                "attempt_id": att1,
                "event_type": "result_heatmap_tapped",
                "meta": {"slot": 10},
            },
        )
        assert (
            st_hm11 == 200
            and isinstance(ev_hm11, dict)
            and ev_hm11.get("ok") is True
            and ev_hm11.get("recorded") is False
        ), f"11th result_heatmap_tapped for same visitor must cap (recorded=False): {st_hm11} {ev_hm11}"

        st_sh, ev_sh = client.req(
            "POST",
            "/api/event",
            body={
                "visitor_id": v1["visitor_id"],
                "attempt_id": att1,
                "event_type": "partner_link_shared",
                "meta": {"surface": "result"},
            },
        )
        assert st_sh == 200 and isinstance(ev_sh, dict) and ev_sh.get("ok") is True and ev_sh.get("recorded") is True, (
            f"Valid partner_link_shared event failed: {st_sh} {ev_sh}"
        )
        st_sh2, ev_sh2 = client.req(
            "POST",
            "/api/event",
            body={
                "visitor_id": v1["visitor_id"],
                "attempt_id": att1,
                "event_type": "partner_link_shared",
                "meta": {"surface": "offer"},
            },
        )
        assert st_sh2 == 200 and isinstance(ev_sh2, dict) and ev_sh2.get("ok") is True and ev_sh2.get("recorded") is False, (
            f"2nd partner_link_shared for same visitor must dedupe (recorded=False): {st_sh2} {ev_sh2}"
        )

        alice_email = "Alice.Test+ad1@Example.Invalid"
        st, c1 = client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": att1, "email": alice_email, "reminder_opt_in": True},
        )
        assert st == 200 and isinstance(c1, dict), f"Initial /api/offer/claim failed: {st} {c1}"
        assert (
            c1.get("code")
            and c1.get("discount_cents") in (300, 600, 1000)
            and c1.get("email") == alice_email.lower()
            and c1.get("email_status") == "preview"
            and c1.get("retake_count") == 0
            and c1.get("is_retake_return") is False
            and c1.get("unsubscribe_token")
        ), f"Unexpected initial offer payload: {c1}"
        assert brief["brief"]["tonight_experiment"] in html.unescape(c1["email_preview_html"]), (
            "Welcome email HTML must contain tonight_experiment from Sleep Brief"
        )
        assert "utm_source=referral" in c1["email_preview_html"], (
            "Welcome email HTML must contain zero-PII partner-share referral link"
        )

        # Double-submit same attempt -> identical code, retake_count remains 0.
        st, c2 = client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": att1, "email": alice_email, "reminder_opt_in": True},
        )
        assert (
            st == 200
            and isinstance(c2, dict)
            and c2.get("code") == c1["code"]
            and c2.get("discount_cents") == c1["discount_cents"]
            and c2.get("retake_count") == 0
        ), f"Double-submit invariant failed: {st} {c2}"

        # Duplicate first_attempt_id with a 2nd email -> 409 attempt_already_claimed; post-claim answer edit -> 409.
        st_hijack, body_hijack = client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": att1, "email": "other@example.invalid"},
        )
        assert (
            st_hijack == 409
            and isinstance(body_hijack, dict)
            and body_hijack.get("code") == "attempt_already_claimed"
        ), f"Duplicate first_attempt_id with 2nd email must return 409 attempt_already_claimed: {st_hijack} {body_hijack}"
        assert client.req(
            "POST",
            "/api/quiz/answer",
            body={"attempt_id": att1, "step_index": 2, "answer_index": 1},
        )[0] == 409, "Post-claim /api/quiz/answer mutation must return 409"

        # Brand-new 0-answer attempt trying to enumerate Alice's email -> 400.
        st, v_enum = client.req("POST", "/api/visit/start", body={})
        assert st == 200 and isinstance(v_enum, dict)
        assert client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": v_enum["attempt_id"], "email": alice_email},
        )[0] == 400, "0-answer attempt must NOT enumerate existing email's offer (expected 400)"

        # Brand-new incognito visitor + attempt with harsher answers claiming ALICE.TEST+AD1@EXAMPLE.INVALID.
        st, v_incog = client.req("POST", "/api/visit/start", body={})
        assert st == 200 and isinstance(v_incog, dict)
        att_incog = v_incog["attempt_id"]
        for step in range(7):
            assert client.req(
                "POST",
                "/api/quiz/answer",
                body={"attempt_id": att_incog, "step_index": step, "answer_index": 3},
            )[0] == 200
        st, c_retake = client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": att_incog, "email": alice_email.upper()},
        )
        assert st == 200 and isinstance(c_retake, dict), f"Incognito retake claim failed: {st} {c_retake}"
        assert (
            c_retake.get("code") == c1["code"]
            and c_retake.get("discount_cents") == c1["discount_cents"]
            and c_retake.get("is_retake_return") is True
            and "retake_count" not in c_retake
            and "reminder_opt_in" not in c_retake
        ), f"Incognito retake anti-gaming invariant failed: {c_retake}"
        assert (
            "unsubscribe_token" not in c_retake
            and "email_preview_html" not in c_retake
            and "email_preview_text" not in c_retake
        ), (
            "Retake response leaked unsubscribe_token or email preview HTML/text! "
            "(Check apps/worker/src/db.ts redactRetakeSecrets)"
        )
        print(
            f"  [OK 3.6] Referral E2E + branch switch + 7-answer brief + retake lock "
            f"(code={c1['code']}, discount={c1['discount_cents']}c, zero secret leak)"
        )

        # 3.7 Cryptographic Stripe Test webhook forgery & single-use burn.
        assert client.req(
            "POST",
            "/api/checkout/complete",
            body={"attempt_id": att1, "code": c1["code"], "test_card_last4": "4242"},
        )[0] == 400, "Built-in /api/checkout/complete must be locked (400) in stripe-test mode"
        assert client.req("GET", "/api/stripe/webhook")[0] == 405, "GET /api/stripe/webhook must return 405"
        assert client.req("POST", "/api/stripe/webhook", body={"type": "ping"})[0] == 401, (
            "Missing stripe-signature must return 401"
        )

        ping_raw = json.dumps({"type": "ping", "livemode": False})
        assert client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=ping_raw,
            headers={"stripe-signature": sign_stripe("whsec_wrong_secret", ping_raw)},
        )[0] == 401, "Wrong webhook secret must return 401"
        assert client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=ping_raw,
            headers={"stripe-signature": sign_stripe(WH_SECRET, ping_raw, ts=int(time.time()) - 600)},
        )[0] == 401, "Stale webhook timestamp (now-600s) must return 401"
        assert client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=ping_raw,
            headers={"stripe-signature": f"t={int(time.time())},v1={'a' * 4100}"},
        )[0] == 401, "Oversized (>4096B) stripe-signature header must return 401"
        assert client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=ping_raw,
            headers={"stripe-signature": "t=abc,v1=00"},
        )[0] == 401, "Non-numeric timestamp stripe-signature must return 401"

        def build_checkout_evt(
            session_id: str,
            *,
            livemode: bool = False,
            payment_status: str = "paid",
            amount_total: int = int(c1["final_price_cents"]),
            currency: str = "usd",
        ) -> str:
            return json.dumps(
                {
                    "type": "checkout.session.completed",
                    "livemode": livemode,
                    "data": {
                        "object": {
                            "id": session_id,
                            "livemode": livemode,
                            "payment_status": payment_status,
                            "amount_total": amount_total,
                            "currency": currency,
                            "client_reference_id": c1["offer_id"],
                            "metadata": {
                                "offer_id": c1["offer_id"],
                                "attempt_id": att1,
                                "code": c1["code"],
                                "checkout_mode": "stripe-test",
                            },
                        }
                    },
                }
            )

        live_ev = build_checkout_evt("cs_live_harness_001", livemode=True)
        assert client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=live_ev,
            headers={"stripe-signature": sign_stripe(WH_SECRET, live_ev)},
        )[0] == 403, "livemode=true Stripe event must return 403"

        eur_ev = build_checkout_evt("cs_test_bad_eur_001", currency="eur")
        assert client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=eur_ev,
            headers={"stripe-signature": sign_stripe(WH_SECRET, eur_ev)},
        )[0] == 400, "Wrong currency 'eur' must return 400"

        bad_amt_ev = build_checkout_evt("cs_test_bad_amt_001", amount_total=100)
        assert client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=bad_amt_ev,
            headers={"stripe-signature": sign_stripe(WH_SECRET, bad_amt_ev)},
        )[0] == 400, "Wrong amount_total must return 400"

        # payment_status="unpaid" must be ignored WITHOUT burning the single-use code.
        unpaid_ev = build_checkout_evt("cs_test_unpaid_0001", payment_status="unpaid")
        st_unp, body_unp = client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=unpaid_ev,
            headers={"stripe-signature": sign_stripe(WH_SECRET, unpaid_ev)},
        )
        assert st_unp == 200 and isinstance(body_unp, dict) and "order_id" not in body_unp, (
            f"Unpaid webhook should be ignored cleanly: {st_unp} {body_unp}"
        )
        st_ap0, ap0 = client.req("POST", "/api/checkout/apply", body={"code": c1["code"]})
        assert st_ap0 == 200 and isinstance(ap0, dict) and ap0.get("valid") is True and ap0.get("redeemed") is False, (
            f"Unpaid webhook must NOT burn code: {st_ap0} {ap0}"
        )

        # Valid signed cs_test_harness_000001 creates 1 order and burns code.
        ok_ev1 = build_checkout_evt("cs_test_harness_000001")
        ok_sig1 = sign_stripe(WH_SECRET, ok_ev1)
        st, w1 = client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=ok_ev1,
            headers={"stripe-signature": ok_sig1},
        )
        assert st == 200 and isinstance(w1, dict) and w1.get("created") is True and w1.get("order_id"), (
            f"Valid Stripe webhook failed: {st} {w1}"
        )

        st, ap1 = client.req("POST", "/api/checkout/apply", body={"code": c1["code"]})
        assert st == 200 and isinstance(ap1, dict) and ap1.get("redeemed") is True and ap1.get("valid") is False, (
            f"Code must be burned after order creation: {st} {ap1}"
        )

        st, rec = client.req("GET", "/api/checkout/stripe-status?session_id=cs_test_harness_000001")
        assert (
            st == 200
            and isinstance(rec, dict)
            and rec["receipt"]["order_id"] == w1["order_id"]
            and rec["receipt"]["payment_mode"] == "stripe_test"
        ), f"Unexpected /api/checkout/stripe-status receipt: {st} {rec}"

        # Exact replay -> idempotent (created=False, same order_id).
        st, w2 = client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=ok_ev1,
            headers={"stripe-signature": ok_sig1},
        )
        assert (
            st == 200
            and isinstance(w2, dict)
            and w2.get("created") is False
            and w2.get("order_id") == w1["order_id"]
        ), f"Exact webhook replay failed idempotency: {st} {w2}"

        # 2nd distinct session cs_test_harness_000002 on SAME burned offer_id must NOT create a 2nd order.
        ok_ev2 = build_checkout_evt("cs_test_harness_000002")
        st, w3 = client.req(
            "POST",
            "/api/stripe/webhook",
            raw_body=ok_ev2,
            headers={"stripe-signature": sign_stripe(WH_SECRET, ok_ev2)},
        )
        assert (
            st == 200
            and isinstance(w3, dict)
            and w3.get("created") is False
            and w3.get("order_id") == w1["order_id"]
        ), f"2nd distinct session on burned offer created duplicate order: {st} {w3}"

        # /api/checkout/stripe-session must reject unknown codes (404) and redeemed codes (409) before hitting Stripe.
        assert client.req(
            "POST",
            "/api/checkout/stripe-session",
            body={"code": "ORION-DOESNOTEXIST"},
        )[0] == 404, "Unknown code on /api/checkout/stripe-session must return 404"
        assert client.req(
            "POST",
            "/api/checkout/stripe-session",
            body={"code": c1["code"]},
        )[0] == 409, "Redeemed code on /api/checkout/stripe-session must return 409"
        print(
            "  [OK 3.7] Stripe cryptographic webhook matrix (400/405/401x5/403/400x2/unpaid-ignored) "
            "+ single-use burn + replay/2nd-session idempotency + stripe-session 404/409 guards OK"
        )

        # 3.8 CSV formula neutralization, Real Report (1 order, organic referral), Real X-Ray & Unsubscribe.
        st, csv_vis = client.req("GET", "/api/team/export?scope=real&dataset=visitors&format=csv", headers=hdr)
        assert st == 200 and isinstance(csv_vis, str), f"Real visitors CSV export failed: {st}"
        parsed_rows = list(csv.reader(io.StringIO(csv_vis)))
        assert len(parsed_rows) >= 2, f"Expected header + >=1 visitor row in real CSV export:\n{csv_vis}"
        for row_idx, row_cells in enumerate(parsed_rows):
            for cell in row_cells:
                assert not CSV_FORMULA_PREFIX_RE.match(cell), (
                    f"Unescaped CSV formula injection cell on row {row_idx}: {cell!r}"
                )
        dict_rows = list(csv.DictReader(io.StringIO(csv_vis)))
        alice_csv = next((r for r in dict_rows if r.get("email") == alice_email.lower()), None)
        assert alice_csv is not None, f"Alice row missing from real visitors CSV:\n{csv_vis}"
        assert alice_csv.get("campaign", "").startswith("'="), (
            f"Expected neutralized campaign starting with \"'=\", got {alice_csv.get('campaign')!r}"
        )

        st, vis_exp_json = client.req("GET", "/api/team/export?scope=real&dataset=visitors&format=json", headers=hdr)
        assert (
            st == 200
            and isinstance(vis_exp_json, dict)
            and isinstance(vis_exp_json.get("matches"), list)
            and len(vis_exp_json["matches"]) == len(dict_rows)
        ), f"Real visitors export JSON/CSV row count mismatch: json={vis_exp_json}, csv_rows={len(dict_rows)}"

        st, csv_intent = client.req("GET", "/api/team/export?scope=synthetic&dataset=intent&format=csv", headers=hdr)
        assert st == 200 and isinstance(csv_intent, str) and "deconfounded_rate" in csv_intent
        csv_intent_rows = list(csv.DictReader(io.StringIO(csv_intent)))
        st, json_intent = client.req("GET", "/api/team/export?scope=synthetic&dataset=intent&format=json", headers=hdr)
        assert (
            st == 200
            and isinstance(json_intent, dict)
            and json_intent.get("scope") == "synthetic"
            and isinstance(json_intent.get("intent_leaderboard"), list)
            and len(json_intent["intent_leaderboard"]) == 40
            and len(csv_intent_rows) == 40
        ), f"Synthetic intent export JSON/CSV parity failed (csv={len(csv_intent_rows)}, json={st})"

        st, real_rep = client.req("GET", "/api/team/report?scope=real", headers=hdr)
        assert st == 200 and isinstance(real_rep, dict), f"Real report failed: {st} {real_rep}"
        assert real_rep["kpis"]["total_orders"] == 1, (
            f"Expected exactly 1 real order, got {real_rep['kpis']['total_orders']}"
        )
        assert real_rep["kpis"]["total_net_revenue_cents"] == c1["final_price_cents"]
        assert_proof_shape(real_rep.get("proof"), "real")
        assert real_rep["proof"]["clock"]["status"] == "pending" and not real_rep["proof"]["findings"], (
            f"Live proof must stay pending on fresh visitors: {real_rep['proof']['clock']}"
        )
        assert any(
            s.get("branch_key") == "wake_3am" and s.get("answered", 0) >= 1
            for s in real_rep["funnel_dropoff"]["steps"]
        ), "Expected re-branched wake_3am step in real funnel_dropoff"
        real_onb = real_rep["funnel_dropoff"].get("onboarding_summary")
        assert isinstance(real_onb, dict), f"Missing real onboarding_summary: {real_onb}"
        assert (
            isinstance(real_onb.get("partner_shares_count"), int)
            and real_onb["partner_shares_count"] == 1
            and isinstance(real_onb.get("heatmap_interactions_count"), int)
            and real_onb["heatmap_interactions_count"] == 1
            and isinstance(real_onb.get("preview_taps_count"), int)
            and real_onb["preview_taps_count"] == 1
            and isinstance(real_onb.get("plain_english_headline"), str)
            and bool(real_onb["plain_english_headline"].strip())
            and isinstance(real_onb.get("biggest_macro_leak_label"), str)
            and bool(real_onb["biggest_macro_leak_label"].strip())
        ), f"Real onboarding_summary invariant failed: {real_onb}"
        assert any(
            r.get("source") == "referral"
            and r.get("is_zero_cac") is True
            and r.get("channel_action") == "organic"
            for r in real_rep["ad_attribution"]
        ), f"Expected zero-CAC organic referral row in real ad_attribution: {real_rep['ad_attribution']}"
        assert "telemetry" in real_rep
        onb = real_rep["onboarding"]
        assert onb["basis"]["claimed"] == real_rep["kpis"]["total_offers"], onb["basis"]
        assert all(f["status"] == "pending" and f["value"] is None for f in onb["findings"]), (
            f"A handful of real visitors must not produce findings: {onb['findings']}"
        )
        assert onb["second_thoughts"]["people"]["count"] >= 1, "The Q1 answer change was not counted"
        assert onb["landing"]["recorded"] is False and onb["landing"]["started"]["rate"] is None

        # Real-report cache hit + immediate invalidation on new real visit (/api/visit/start inserts v2_quiz_attempts).
        base_real_visits = int(real_rep["kpis"]["total_visits"])
        st, real_rep_cached = client.req("GET", "/api/team/report?scope=real", headers=hdr)
        assert (
            st == 200
            and isinstance(real_rep_cached, dict)
            and int(real_rep_cached.get("kpis", {}).get("total_visits", -1)) == base_real_visits
        ), f"2nd GET /api/team/report?scope=real failed or drifted: {st} {real_rep_cached}"
        st, v_cache = client.req("POST", "/api/visit/start", body={})
        assert st == 200 and isinstance(v_cache, dict) and v_cache.get("attempt_id"), (
            f"Cache-invalidation /api/visit/start failed: {st} {v_cache}"
        )
        st, real_rep_fresh = client.req("GET", "/api/team/report?scope=real", headers=hdr)
        assert (
            st == 200
            and isinstance(real_rep_fresh, dict)
            and int(real_rep_fresh.get("kpis", {}).get("total_visits", -1)) == base_real_visits + 1
        ), (
            f"Real report cache did not invalidate immediately after /api/visit/start "
            f"(expected total_visits={base_real_visits + 1}, got {real_rep_fresh.get('kpis') if isinstance(real_rep_fresh, dict) else real_rep_fresh})"
        )

        st_land, land_ok = client.req("POST", "/api/landing", body={"utm_source": "Google"})
        assert st_land == 200 and land_ok == {"ok": True, "recorded": True}, (
            f"Human POST /api/landing failed: {st_land} {land_ok}"
        )
        st_land_bot, land_bot = client.req(
            "POST",
            "/api/landing",
            body={"utm_source": "google"},
            headers={"User-Agent": "Googlebot/2.1"},
        )
        assert st_land_bot == 200 and land_bot == {"ok": True, "recorded": False}, (
            f"Crawler UA POST /api/landing must not record: {st_land_bot} {land_bot}"
        )
        st, real_rep_landed = client.req("GET", "/api/team/report?scope=real", headers=hdr)
        assert (
            st == 200
            and isinstance(real_rep_landed, dict)
            and real_rep_landed.get("onboarding", {}).get("landing", {}).get("recorded") is True
            and real_rep_landed.get("onboarding", {}).get("landing", {}).get("views") == 1
        ), f"Real report did not reflect POST /api/landing view: {st} {real_rep_landed.get('onboarding', {}).get('landing') if isinstance(real_rep_landed, dict) else real_rep_landed}"

        st, real_intel = client.req("GET", "/api/team/intelligence?scope=real", headers=hdr)
        assert st == 200 and isinstance(real_intel, dict) and real_intel.get("scope") == "real", (
            f"Real /api/team/intelligence failed: {st} {real_intel}"
        )
        real_intel_meta = real_intel.get("intelligence")
        assert (
            isinstance(real_intel_meta, dict)
            and isinstance(real_intel_meta.get("engine_version"), str)
            and bool(real_intel_meta["engine_version"].strip())
            and isinstance(real_intel_meta.get("pricing_mode"), str)
            and bool(real_intel_meta["pricing_mode"].strip())
            and isinstance(real_intel_meta.get("cadr_best_policy_key"), str)
        ), f"Invalid real intelligence summary: {real_intel_meta}"
        real_media = real_intel.get("media_intelligence")
        assert (
            isinstance(real_media, dict)
            and isinstance(real_media.get("channels"), list)
            and len(real_media["channels"]) > 0
            and isinstance(real_media.get("zero_cac_share"), (int, float))
            and not isinstance(real_media.get("zero_cac_share"), bool)
            and 0.0 <= float(real_media["zero_cac_share"]) <= 1.0
            and isinstance(real_media.get("organic_leverage_multiplier"), (int, float))
            and not isinstance(real_media.get("organic_leverage_multiplier"), bool)
            and float(real_media["organic_leverage_multiplier"]) >= 1.0
        ), f"Invalid real media_intelligence: {real_media}"
        real_tel = real_intel.get("telemetry")
        assert (
            isinstance(real_tel, dict)
            and isinstance(real_tel.get("email_counts"), dict)
            and isinstance(real_tel.get("policy_version"), str)
            and bool(real_tel["policy_version"].strip())
        ), f"Invalid real telemetry: {real_tel}"
        real_proof_sum = real_intel.get("proof_summary")
        assert (
            isinstance(real_proof_sum, dict)
            and real_proof_sum.get("randomization") == "pending"
            and real_proof_sum.get("findings_count") == 0
        ), f"Invalid real proof_summary: {real_proof_sum}"

        st, real_xr = client.req(
            "POST",
            "/api/team/visitor",
            {"email": alice_email.lower(), "scope": "real"},
            headers=hdr,
        )
        assert (
            st == 200
            and isinstance(real_xr, dict)
            and real_xr.get("visitor_id") == v1["visitor_id"]
            and real_xr.get("branch_key") == "wake_3am"
            and isinstance(real_xr.get("answers"), dict)
            and len(real_xr["answers"]) == 7
            and real_xr.get("offer", {}).get("code") == c1["code"]
            and real_xr.get("offer", {}).get("retake_count") == 1
            and real_xr.get("order", {}).get("order_id") == w1["order_id"]
            and real_xr.get("order", {}).get("payment_mode") == "stripe_test"
            and real_xr.get("attribution", {}).get("utm_source") == "referral"
            and real_xr.get("ai_result", {}).get("headline")
        ), f"Real Visitor X-Ray incomplete: {st} {real_xr}"
        step5_exp = next(
            (e for e in real_xr.get("exposures", []) if isinstance(e, dict) and e.get("step_index") == 5),
            None,
        )
        assert isinstance(step5_exp, dict) and step5_exp.get("latency_ms") == 1_800_000, (
            f"Expected clamped step 5 latency_ms == 1800000 in Real X-Ray exposures: {step5_exp}"
        )
        xray_event_types = {
            ev.get("event_type")
            for ev in real_xr.get("events", [])
            if isinstance(ev, dict)
        }
        assert (
            "preview_pattern_tapped" in xray_event_types
            and "result_heatmap_tapped" in xray_event_types
            and "partner_link_shared" in xray_event_types
        ), f"Real Visitor X-Ray timeline missing onboarding events: {sorted(str(x) for x in xray_event_types)}"

        unsub_tok = str(c1["unsubscribe_token"])
        unsub_path = f"/api/unsubscribe/{urllib.parse.quote(unsub_tok, safe='')}"
        st, u_get = client.req("GET", unsub_path)
        assert st == 200 and isinstance(u_get, dict) and u_get.get("unsubscribed") is False, (
            f"GET unsubscribe must be prefetch-safe read-only: {st} {u_get}"
        )
        st, u_post1 = client.req("POST", unsub_path)
        assert (
            st == 200
            and isinstance(u_post1, dict)
            and u_post1.get("ok") is True
            and u_post1.get("unsubscribed") is True
            and u_post1.get("already_unsubscribed") is False
        ), f"1st POST unsubscribe failed: {st} {u_post1}"
        st, u_post2 = client.req("POST", unsub_path)
        assert (
            st == 200
            and isinstance(u_post2, dict)
            and u_post2.get("ok") is True
            and u_post2.get("unsubscribed") is True
            and u_post2.get("already_unsubscribed") is True
        ), f"2nd POST unsubscribe must be idempotent: {st} {u_post2}"
        assert client.req("GET", "/api/unsubscribe/unsub_nonexistent_harness_000")[0] == 404, (
            "Bad unsubscribe token GET must return 404"
        )
        assert client.req("POST", "/api/unsubscribe/unsub_nonexistent_harness_000")[0] == 404, (
            "Bad unsubscribe token POST must return 404"
        )
        print("  [OK 3.8] CSV formula neutralization ('=CMD), Real Report (1 order + organic referral), Real X-Ray & Unsubscribe OK")

        # 3.9 Reminder trigger idempotency + Resend Svix HMAC webhook & bounce auto-suppression.
        # Redeemed + unsubscribed lead (Alice) must receive 0 reminders.
        st, rem_alice = client.req(
            "POST",
            "/api/team/trigger-reminder",
            body={"email": alice_email.lower()},
            headers=hdr,
        )
        assert (
            st == 200
            and isinstance(rem_alice, dict)
            and rem_alice.get("checked_eligible") == 0
            and rem_alice.get("sent") == 0
            and rem_alice.get("preview") == 0
        ), f"Redeemed/unsubscribed lead must not trigger reminders: {st} {rem_alice}"

        # Unredeemed opted-in lead Bob (9th and final /api/offer/claim call; strictly <= 9 under CLAIMS 10/60s cap).
        st, v_bob = client.req("POST", "/api/visit/start", body={})
        assert st == 200 and isinstance(v_bob, dict)
        att_bob = v_bob["attempt_id"]
        for step in range(7):
            assert client.req(
                "POST",
                "/api/quiz/answer",
                body={"attempt_id": att_bob, "step_index": step, "answer_index": 0},
            )[0] == 200
        bob_email = "bob.reminder@example.invalid"
        st, c_bob = client.req(
            "POST",
            "/api/offer/claim",
            body={"attempt_id": att_bob, "email": bob_email, "reminder_opt_in": True},
        )
        assert st == 200 and isinstance(c_bob, dict) and c_bob.get("offer_id"), (
            f"Bob /api/offer/claim failed: {st} {c_bob}"
        )

        # 1st reminder trigger emits 1 preview reminder; 2nd trigger is idempotent (0 duplicates).
        st, rem_b1 = client.req("POST", "/api/team/trigger-reminder", body={"email": bob_email}, headers=hdr)
        assert (
            st == 200
            and isinstance(rem_b1, dict)
            and rem_b1.get("checked_eligible") == 1
            and rem_b1.get("preview") == 1
            and rem_b1.get("sent") == 0
            and rem_b1.get("failed") == 0
            and rem_b1.get("skipped_already_queued") == 0
        ), f"1st reminder trigger for Bob failed: {st} {rem_b1}"
        st, rem_b2 = client.req("POST", "/api/team/trigger-reminder", body={"email": bob_email}, headers=hdr)
        assert (
            st == 200
            and isinstance(rem_b2, dict)
            and rem_b2.get("checked_eligible") == 1
            and rem_b2.get("preview") == 0
            and rem_b2.get("sent") == 0
            and rem_b2.get("skipped_already_queued") == 1
        ), f"2nd reminder trigger for Bob must be idempotent: {st} {rem_b2}"
        for blank in ({}, {"email": ""}, {"email": "   "}):
            st, rem_batch = client.req("POST", "/api/team/trigger-reminder", body=blank, headers=hdr)
            assert st == 400, f"A reminder with no named person must be refused, not sent to everyone: {st} {rem_batch}"

        # Resend Svix HMAC webhook matrix (missing/bad/stale/non-numeric -> 401; delivered & bounced -> 200 + auto-suppression).
        bob_msg_id = "re_harness_bob_001"
        set_local_d1_email_provider_id(persist_dir, str(c_bob["offer_id"]), bob_msg_id)
        deliv_raw = json.dumps({"type": "email.delivered", "data": {"email_id": bob_msg_id}})
        bounce_raw = json.dumps({"type": "email.bounced", "data": {"email_id": bob_msg_id}})

        assert client.req("POST", "/api/webhooks/resend", raw_body=deliv_raw)[0] == 401, (
            "Missing Svix headers on /api/webhooks/resend must return 401"
        )
        wrong_svix_secret = "whsec_" + base64.b64encode(b"wrong-resend-svix-secret").decode("ascii")
        assert client.req(
            "POST",
            "/api/webhooks/resend",
            raw_body=deliv_raw,
            headers=sign_svix(wrong_svix_secret, "msg_bad_secret", deliv_raw),
        )[0] == 401, "Wrong Svix secret on /api/webhooks/resend must return 401"
        assert client.req(
            "POST",
            "/api/webhooks/resend",
            raw_body=deliv_raw,
            headers=sign_svix(RESEND_WH_SECRET, "msg_stale_ts", deliv_raw, ts=int(time.time()) - 600),
        )[0] == 401, "Stale Svix timestamp (now-600s) on /api/webhooks/resend must return 401"
        assert client.req(
            "POST",
            "/api/webhooks/resend",
            raw_body=deliv_raw,
            headers={"svix-id": "msg_nan_ts", "svix-timestamp": "abc", "svix-signature": "v1,AAAA"},
        )[0] == 401, "Non-numeric Svix timestamp on /api/webhooks/resend must return 401"

        st, rw_deliv = client.req(
            "POST",
            "/api/webhooks/resend",
            raw_body=deliv_raw,
            headers=sign_svix(RESEND_WH_SECRET, "msg_harness_deliv_1", deliv_raw),
        )
        assert (
            st == 200
            and isinstance(rw_deliv, dict)
            and rw_deliv.get("matched") is True
            and rw_deliv.get("recorded_event") == "email_delivered"
        ), f"Valid Svix email.delivered webhook failed: {st} {rw_deliv}"

        st, rw_bounce = client.req(
            "POST",
            "/api/webhooks/resend",
            raw_body=bounce_raw,
            headers=sign_svix(RESEND_WH_SECRET, "msg_harness_bounce_1", bounce_raw),
        )
        assert (
            st == 200
            and isinstance(rw_bounce, dict)
            and rw_bounce.get("matched") is True
            and rw_bounce.get("recorded_event") == "email_bounced"
        ), f"Valid Svix email.bounced webhook failed: {st} {rw_bounce}"

        st, bob_xr = client.req(
            "POST",
            "/api/team/visitor",
            {"email": bob_email, "scope": "real"},
            headers=hdr,
        )
        assert (
            st == 200
            and isinstance(bob_xr, dict)
            and bob_xr.get("reminder_opt_in") is False
            and bob_xr.get("unsubscribed_at") is not None
        ), f"email.bounced must auto-suppress Bob in Real X-Ray: {st} {bob_xr}"
        bob_events = {ev.get("event_type") for ev in bob_xr.get("events", []) if isinstance(ev, dict)}
        assert "email_delivered" in bob_events and "email_bounced" in bob_events, (
            f"Bob X-Ray missing Resend webhook events: {sorted(str(x) for x in bob_events)}"
        )
        bob_welcome = next(
            (j for j in bob_xr.get("email_jobs", []) if isinstance(j, dict) and j.get("job_type") == "welcome_code"),
            None,
        )
        assert (
            bob_welcome is not None
            and bob_welcome.get("delivered_at") is not None
            and bob_welcome.get("status") == "failed"
            and bob_welcome.get("last_error") == "email.bounced"
        ), f"Bob welcome_code job not updated by delivered/bounced webhooks: {bob_welcome}"

        # Post-bounce trigger-reminder must yield 0 eligible (permanently suppressed).
        st, rem_b_after = client.req("POST", "/api/team/trigger-reminder", body={"email": bob_email}, headers=hdr)
        assert (
            st == 200
            and isinstance(rem_b_after, dict)
            and rem_b_after.get("checked_eligible") == 0
            and rem_b_after.get("sent") == 0
            and rem_b_after.get("preview") == 0
        ), f"Bounced lead must stay suppressed on subsequent reminder trigger: {st} {rem_b_after}"

        # Synthetic simulation step (run after warm-cache SLAs) must increment cohort visitor count cleanly.
        base_syn_visits = int(syn1["kpis"]["total_visits"])
        st, sim_rep = client.req("POST", "/api/team/simulate-step", body={}, headers=hdr)
        assert (
            st == 200
            and isinstance(sim_rep, dict)
            and sim_rep.get("scope") == "synthetic"
            and int(sim_rep.get("kpis", {}).get("total_visits", 0)) > base_syn_visits
        ), f"POST /api/team/simulate-step did not increment synthetic visits ({base_syn_visits}): {st} {sim_rep}"
        print(
            f"  [OK 3.9] Reminder trigger (0 redeemed/unsub, 1->0 idempotent) + Resend Svix HMAC "
            f"(401x4, delivered/bounced auto-suppress) + simulate-step ({base_syn_visits}->{sim_rep['kpis']['total_visits']}) OK"
        )

        metrics["gate3_health_ms"] = round(health_ms, 2)
        metrics["gate3_synthetic_cold_ms"] = round(cold_ms, 2)
        metrics["gate3_synthetic_warm_ms"] = round(warm_ms, 2)
        metrics["gate3_visitors_ms"] = round(vis_ms, 2)
        metrics["gate3_xray_ms"] = round(xr_ms, 2)
        print("[PASS GATE 3] Adversarial isolated workerd + local D1 proof verified")
        return proc
    except Exception:
        terminate_process_group(proc)
        logs = read_workerd_log_tail(workerd_log_path, 3500)
        if logs:
            print("\n--- WORKERD LOGS (tail) ---\n" + logs, file=sys.stderr)
        raise


def main() -> int:
    t_start = time.monotonic()
    repo = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    worker_dir = os.path.join(repo, "apps", "worker")
    dry_run_dir = os.path.join(worker_dir, "dist-dry-run")
    persist_dir = tempfile.mkdtemp(prefix="orient_harness_d1_")
    workerd_log_path = os.path.join(persist_dir, "workerd.log")

    metrics: dict[str, float | int] = {}
    proc: subprocess.Popen[str] | None = None

    try:
        run_gate_1(repo, worker_dir, metrics)
        run_gate_2(repo, metrics)
        proc = run_gate_3(worker_dir, persist_dir, workerd_log_path, metrics)

        total_s = round(time.monotonic() - t_start, 2)
        metrics["harness_total_seconds"] = total_s
        metrics["harness_all_gates_passed"] = 1

        print("\n=== GATE 4: Clean Teardown & METRIC Summary ===")
        print("---")
        for k, v in metrics.items():
            print(f"METRIC {k}={v}")
        print("\nALL 4/4 ZERO-LOOPHOLE VERIFICATION GATES PASSED!")
        return 0
    except Exception as exc:
        print(f"\n[FAIL] Harness failed: {exc}", file=sys.stderr)
        return 1
    finally:
        terminate_process_group(proc)
        shutil.rmtree(persist_dir, ignore_errors=True)
        shutil.rmtree(dry_run_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
