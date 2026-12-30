"""Independent team report calculations from raw visits, exposures, offers and orders."""
import math
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

DAY = 86_400_000
WEEK = 7 * DAY
FLOOR = 20
Z = 1.95996398454
LIST, KIT = 2500, 1100
TIERS = (300, 600, 1000)
BRANCHES = ("heat_trap", "wake_3am", "sleep_onset", "morning_fog")
Q2_KEYS = tuple(f"q2_{b}" for b in BRANCHES)
KEYS = ("q1_disruption", *Q2_KEYS, "q3_partner", "q4_frequency", "q5_tried", "q6_barrier", "q7_readiness")
SEGMENTS = ("high_intent_low_friction", "price_sensitive_ready", "moderate_intent_invested", "skeptical_comparing", "curious_browser")
P_TOL = 1e-6  # The engine's erfc is an approximation good to 1.5e-7.


# ---- Textbook statistics -------------------------------------------------------------------------

def wilson(k, n):
    """Both roots of (rate - p)^2 = z^2 p(1 - p) / n: the score test inverted, not the closed form."""
    if n == 0:
        return 0.0, 0.0, 0.0
    rate = k / n
    a, b, c = 1 + Z * Z / n, -(2 * rate + Z * Z / n), rate * rate
    root = math.sqrt(max(0.0, b * b - 4 * a * c))
    return rate, max(0.0, min(rate, (-b - root) / (2 * a))), min(1.0, max(rate, (-b + root) / (2 * a)))


def normal_p(z):
    return math.erfc(abs(z) / math.sqrt(2))


def fdr(p_values):
    """Benjamini-Hochberg by definition: the smallest p_j * m / rank_j over every p_j >= p."""
    m = len(p_values)
    scaled = [(p, p * m / sum(q <= p for q in p_values)) for p in p_values]
    return [min(1.0, min(s for q, s in scaled if q >= p)) for p in p_values]


def newcombe(a, b):
    """Difference in points of two (rate, low, high), with a Newcombe interval."""
    d = a[0] - b[0]
    return (100 * d, 100 * (d - math.hypot(a[0] - a[1], b[2] - b[0])), 100 * (d + math.hypot(a[2] - a[0], b[0] - b[1])))


def segment(answers):
    partner, tried, barrier, ready = answers.get(2, 0), answers.get(4, 3), answers.get(5, 1), answers.get(6, 2)
    invested = tried in (1, 2) or partner == 1
    if ready == 3 or (ready == 2 and tried == 3 and barrier not in (0, 3)):
        return "curious_browser"
    if barrier == 0:
        return "price_sensitive_ready"
    if ready == 0 or (ready == 1 and barrier == 3 and invested):
        return "high_intent_low_friction"
    return "moderate_intent_invested" if invested else "skeptical_comparing"


def slot_answers(answers):
    """The (question key, answer) pairs this person gave, with Q2 on their own branch only."""
    out = {}
    for step, answer in answers.items():
        if step == 1:
            if 0 in answers:
                out[Q2_KEYS[min(answers[0], 3)]] = answer
        else:
            out[KEYS[step if step == 0 else step + 3]] = answer
    return out


def enrich(rows, now):
    first_order = {}
    for o in sorted(rows["orders"], key=lambda o: o["at"]):
        first_order.setdefault(o["offer"], o)
    people = []
    for o in rows["offers"]:
        order = first_order.get(o["id"])
        in_week = order is not None and 0 <= order["at"] - o["at"] <= WEEK
        people.append({**o, "mature": now - o["at"] >= WEEK, "bought": in_week, "order": order if in_week else None,
                       "random": o["arm"] == "random_holdout", "segment": segment(o["answers"]), "slots": slot_answers(o["answers"])})
    return people


def tier_cells(people):
    return [(sum(p["bought"] for p in people if p["discount"] == t), sum(p["discount"] == t for p in people)) for t in TIERS]


def stratified(group, rest):
    """Equal-weight difference over the discounts both groups saw, and its pooled variance."""
    shared = [(g, r) for g, r in zip(tier_cells(group), tier_cells(rest)) if g[1] and r[1]]
    if not shared:
        return None
    diff = sum(g[0] / g[1] - r[0] / r[1] for g, r in shared) / len(shared)
    var = 0.0
    for g, r in shared:
        pool = (g[0] + r[0]) / (g[1] + r[1])
        var += pool * (1 - pool) * (1 / g[1] + 1 / r[1])
    return (diff, var / len(shared) ** 2) if var > 1e-12 else None


def stratified_rate(cells):
    parts = [wilson(k, n) for k, n in cells if n]
    if not parts:
        return 0.0, 0.0, 0.0
    m = len(parts)
    rate = sum(p[0] for p in parts) / m
    return (rate, max(0.0, rate - math.sqrt(sum((p[0] - p[1]) ** 2 for p in parts)) / m),
            min(1.0, rate + math.sqrt(sum((p[2] - p[0]) ** 2 for p in parts)) / m))


def test_p(split):
    return 1.0 if split is None else normal_p(split[0] / math.sqrt(split[1]))


# ---- Report sections -----------------------------------------------------------------------------

class Out(list):
    def put(self, path, value, tol=1e-9):
        self.append((path, value, tol))


def complete_attempts(rows):
    first = defaultdict(dict)
    for e in rows["exposures"]:
        if e["answered"] is not None and 0 <= e["step"] < 7:
            times = first[e["attempt"]]
            times[e["step"]] = min(e["answered"], times.get(e["step"], math.inf))
    return {attempt: max(times.values()) for attempt, times in first.items() if len(times) == 7}


def headline(out, rows, people, now):
    orders, mature = rows["orders"], [p for p in people if p["mature"]]
    done = complete_attempts(rows)
    profit = lambda group: sum(p["order"]["net"] - p["order"]["kit"] for p in group if p["bought"])
    bandit = [p for p in mature if not p["random"]]
    holdout = [p for p in mature if p["random"]]
    k = ("kpis",)
    out.put((*k, "total_visits"), len(rows["visits"]))
    out.put((*k, "quiz_completed"), len(done))
    out.put((*k, "total_offers"), len(people))
    out.put((*k, "total_orders"), len(orders))
    out.put((*k, "total_net_revenue_cents"), sum(o["net"] for o in orders))
    out.put((*k, "total_net_contribution_cents"), sum(o["net"] - o["kit"] for o in orders))
    out.put((*k, "avg_discount_cents"), sum(p["discount"] for p in people) / max(1, len(people)))
    out.put((*k, "unsubscribed_count"), sum(p["unsubscribed"] for p in people))
    out.put((*k, "overall_conv_rate"), len(orders) / max(1, len(people)))
    out.put((*k, "mature_offers"), len(mature))
    out.put((*k, "immature_offers"), len(people) - len(mature))
    out.put((*k, "orders_7d"), sum(p["bought"] for p in mature))
    out.put((*k, "conv_rate_7d"), sum(p["bought"] for p in mature) / max(1, len(mature)))
    out.put((*k, "net_contribution_per_claimant_cents"), profit(mature) / max(1, len(mature)))
    per = lambda group: profit(group) / len(group) if group else 0.0
    out.put((*k, "bandit_lift_cents"), per(bandit) - per(holdout) if bandit and holdout else 0.0)

    days = defaultdict(Counter)
    utc_day = lambda at: datetime.fromtimestamp(at / 1000, timezone.utc).date()
    for v in rows["visits"]:
        days[utc_day(v["at"])]["visits"] += 1
    for at in done.values():
        days[utc_day(at)]["quiz_completed"] += 1
    for p in people:
        days[utc_day(p["at"])]["offers"] += 1
    for o in orders:
        days[utc_day(o["at"])]["orders"] += 1
        days[utc_day(o["at"])]["net_revenue_cents"] += o["net"]
    series, day = [], min(days, default=None)
    while day is not None and day <= utc_day(now):
        series.append({"day": day.isoformat(), **{f: days[day][f] for f in ("visits", "quiz_completed", "offers", "orders", "net_revenue_cents")}})
        day += timedelta(days=1)
    out.put(("daily",), series)

    for name, group in (("bandit", False), ("random_holdout", True)):
        arm, ready = [p for p in people if p["random"] is group], [p for p in mature if p["random"] is group]
        path = ("bandit_comparison", name)
        rate = wilson(sum(p["bought"] for p in ready), len(ready))
        base = ready or arm
        for field, value in {
            "total_offers": len(arm), "mature_offers": len(ready), "orders_7d": sum(p["bought"] for p in ready),
            "conv_rate_7d": rate[0], "conv_ci_low": rate[1], "conv_ci_high": rate[2],
            "avg_discount_cents": sum(p["discount"] for p in base) / max(1, len(base)),
            "net_revenue_cents": sum(p["order"]["net"] for p in ready if p["bought"]),
            "net_contribution_cents": profit(ready), "net_contribution_per_claimant_cents": per(ready),
            **{f"discount_share_{t}": sum(p["discount"] == t for p in base) / max(1, len(base)) for t in TIERS},
        }.items():
            out.put((*path, field), value)

    for i, tier in enumerate(TIERS):
        rand = [p for p in holdout if p["discount"] == tier]
        smart = [p for p in bandit if p["discount"] == tier]
        rate = wilson(sum(p["bought"] for p in rand), len(rand))
        for field, value in {
            "discount_cents": tier, "final_price_cents": LIST - tier, "margin_per_order_cents": LIST - KIT - tier,
            "random_mature_offers": len(rand), "random_orders_7d": sum(p["bought"] for p in rand),
            "deconfounded_conv_rate": rate[0], "ci_low": rate[1], "ci_high": rate[2],
            "expected_net_contribution_cents": rate[0] * (LIST - KIT - tier),
            "bandit_mature_offers": len(smart), "bandit_orders_7d": sum(p["bought"] for p in smart),
        }.items():
            out.put(("bandit_comparison", "price_tiers", i, field), value)

    for i, name in enumerate(SEGMENTS):
        rand = [p for p in holdout if p["segment"] == name]
        smart = [p for p in bandit if p["segment"] == name]
        cells, path = tier_cells(rand), ("bandit_comparison", "elasticity_segments", i)
        out.put((*path, "segment"), name)
        out.put((*path, "random_tier_offers"), [n for _, n in cells])
        out.put((*path, "mature_random_offers"), len(rand))
        out.put((*path, "mature_bandit_offers"), len(smart))
        profits = [k / n * (LIST - KIT - t) if n else 0.0 for (k, n), t in zip(cells, TIERS)]
        for (k_, n), t, value in zip(cells, TIERS, profits):
            out.put((*path, f"conv_{t}"), k_ / n if n else 0.0)
            out.put((*path, f"ev_{t}_cents"), value)
            out.put((*path, f"bandit_share_{t}"), sum(p["discount"] == t for p in smart) / max(1, len(smart)))
        clear = all(n for _, n in cells) and max(profits) > 0
        out.put((*path, "recommended_discount_cents"), TIERS[profits.index(max(profits))] if clear else 0)
        out.put((*path, "bandit_lift_vs_random_cents"), per(smart) - per(rand) if smart and rand else 0.0)

    counts = [sum(p["random"] for p in people), sum(not p["random"] for p in people)]
    drawn = Counter(p["discount"] for p in people if p["random"])
    statuses = []
    for name, seen, plan in (("arm_split", counts, (0.3, 0.7)), ("random_price_split", [drawn[t] for t in TIERS], (1 / 3,) * 3)):
        n = sum(seen)
        chi2 = sum((o - n * e) ** 2 / (n * e) for o, e in zip(seen, plan)) if n >= FLOOR else 0.0
        p = normal_p(math.sqrt(chi2)) if len(seen) == 2 else math.exp(-chi2 / 2)
        status = "pending" if n < FLOOR else "passed" if p >= 0.01 else "failed"
        statuses.append(status)
        for field, value, tol in (("observed", seen, 0), ("total_n", n, 0), ("min_n", FLOOR, 0), ("chi_square", chi2, 1e-7),
                                  ("p_value", p, P_TOL), ("status", status, 0), ("is_alert", status == "failed", 0)):
            out.put(("srm", name, field), value, tol)
    split = "failed" if "failed" in statuses else "pending" if "pending" in statuses else "passed"
    out.put(("srm", "promotion_gate", "status"), "pending" if len(people) < 30 else split)
    if any(p["random"] and (p["propensity"] != 1 / 3 or p["discount"] not in TIERS) for p in people):
        split, holdout = "failed", []
    out.put(("proof", "randomization"), split)
    return mature, holdout, split


def leaderboard(out, mature, holdout, failed):
    """Forty rows: discount-balanced buying rate of each answer against everyone who answered differently."""
    rows = []
    for key in KEYS:
        asked = [p for p in holdout if key in p["slots"]]
        for answer in range(4):
            group = [p for p in asked if p["slots"][key] == answer]
            rest = [p for p in asked if p["slots"][key] != answer]
            everyone = [p for p in mature if p["slots"].get(key) == answer]
            smart = [p for p in everyone if not p["random"]]
            shared = [(g, r) for g, r in zip(tier_cells(group), tier_cells(rest)) if g[1] and r[1]]
            lift = newcombe(stratified_rate([g for g, _ in shared]), stratified_rate([r for _, r in shared])) if shared else (0.0,) * 3
            rows.append({"key": (key, answer), "group": group, "rest": rest, "all_n": len(everyone),
                         "naive": sum(p["bought"] for p in everyone) / max(1, len(everyone)), "rate": stratified_rate(tier_cells(group))[0],
                         "lift": lift, "p": test_p(stratified(group, rest)), "q": 1.0,
                         "discount": sum(p["discount"] for p in smart) / len(smart) if smart else sum(TIERS) / 3})
    judged = [r for r in rows if len(r["group"]) >= FLOOR and len(r["rest"]) >= FLOOR]
    for r, q in zip(judged, fdr([r["p"] for r in judged])):
        r["q"] = q
    naive_order = sorted(range(len(rows)), key=lambda i: -rows[i]["naive"])
    fair_order = sorted(range(len(rows)), key=lambda i: -rows[i]["rate"])
    for i, r in enumerate(rows):
        gap, skew = 100 * (r["naive"] - r["rate"]), r["discount"] - sum(TIERS) / 3
        shift = abs(naive_order.index(i) - fair_order.index(i))
        r["skewed"] = not failed and gap * skew > 0 and r in judged and r["all_n"] >= 30 and (
            (abs(gap) >= 2.2 and abs(skew) >= 75) or (shift >= 4 and abs(gap) >= 1.5 and abs(skew) >= 60))
        path = ("intent_leaderboard", r["key"])
        for field, value, tol in (("sample_n", r["all_n"], 0), ("mature_random_n", len(r["group"]), 0), ("naive_rate", r["naive"], 1e-9),
                                  ("deconfounded_rate", r["rate"], 1e-9), ("lift_pp", r["lift"][0], 1e-7), ("ci_low_pp", r["lift"][1], 1e-7),
                                  ("ci_high_pp", r["lift"][2], 1e-7), ("p_value", r["p"], P_TOL), ("fdr_q_value", r["q"], 1e-5),
                                  ("fdr_significant", not failed and r["q"] <= 0.05, 0), ("avg_discount_bandit_cents", r["discount"], 1e-7), ("naive_misleading", r["skewed"], 0)):
            out.put((*path, field), value, tol)
    return rows


def proof(out, holdout, board, split):
    """The proof family always has 40 slots. Missing tiers cannot count as evidence."""
    out.put(("proof", "clock", "n"), len(holdout))
    tests = []
    for row in board:
        cells = [tier_cells(row[side] if holdout else []) for side in ("group", "rest")]
        needed = sum(max(FLOOR - sum(n for _, n in side), sum(n == 0 for _, n in side)) for side in cells)
        path = ("proof", "answers", row["key"])
        out.put((*path, "n"), sum(n for _, n in cells[0]))
        out.put((*path, "more_needed"), needed)
        out.put((*path, "status"), "pending" if needed else "ready")
        if needed:
            out.put((*path, "result"), None)
        tests.append((path, row, cells, needed))

    adjusted = fdr([1.0 if missing else row["p"] for _, row, _, missing in tests])
    proven = likely = 0
    for (path, row, cells, missing), q in zip(tests, adjusted):
        if missing:
            continue
        result = (*path, "result")
        for field, value in zip(("lift_pp", "ci_low_pp", "ci_high_pp"), row["lift"]):
            out.put((*result, field), value, 0.000051)
        out.put((*result, "q_value"), q, 1e-5)
        # Invert the simultaneous normal-mixture bound over six binary cells.
        sizes = [n for side in cells for _, n in side]
        variance = sum((n + 25) / n**2 for n in sizes) / 36
        penalty = math.prod(1 + n / 25 for n in sizes)
        effect = row["lift"][0] / 100
        daily = min(1.0, 40 * math.sqrt(penalty) * math.exp(-effect**2 / (2 * variance)))
        out.put((*result, "daily_q_value"), daily)
        if split == "passed" and q <= 0.05:
            out.put((*result, "verdict"), "proven" if daily <= 0.05 else "likely")
            proven += daily <= 0.05
            likely += daily > 0.05
    if len(holdout) >= FLOOR:
        out.put(("proof", "clock", "result", "proven"), proven)
        out.put(("proof", "clock", "result", "likely"), likely)

    ready = []
    for key in ("q3_partner", "q5_tried", "q6_barrier", "q7_readiness"):
        for answer in range(4):
            cells = tier_cells([p for p in holdout if p["slots"].get(key) == answer])
            path, missing = ("proof", "discount_response", (key, answer)), sum(max(0, FLOOR - m) for _, m in cells)
            out.put((*path, "more_needed"), missing)
            if missing:
                out.put((*path, "result"), None)
                continue
            (k3, n3), (k6, n6), (k10, n10) = cells
            pool = (k3 + k10) / (n3 + n10)
            var = pool * (1 - pool) * (1 / n3 + 1 / n10)
            ready.append((path, normal_p((k10 / n10 - k3 / n3) / math.sqrt(var)) if var > 1e-12 else 1.0))
            values = [k / m * (LIST - KIT - t) for (k, m), t in zip(cells, TIERS)]
            for field, value in zip(("buy_rate_300", "buy_rate_600", "buy_rate_1000", "uplift_pp", "ci_low_pp", "ci_high_pp"),
                                    (k3 / n3, k6 / n6, k10 / n10, *newcombe(wilson(k10, n10), wilson(k3, n3)))):
                out.put((*path, "result", field), value, 0.000051)
            best = values.index(max(values))
            out.put((*path, "result", "best_discount_cents"), TIERS[best])
            uncertainty = [(LIST - KIT - t)**2 / (4 * m) for (_, m), t in zip(cells, TIERS)]
            clear = split != "failed" and all(
                values[best] - values[i] > math.sqrt(2 * math.log(96 / 0.05) * (uncertainty[i] + uncertainty[best]))
                for i in range(3) if i != best
            )
            out.put((*path, "result", "best_is_clear"), clear)
    for (path, _), q in zip(ready, fdr([p for _, p in ready])):
        out.put((*path, "result", "q_value"), q, 1e-5)


def attribution(out, rows, people, now):
    """Recount settled visits separately from all-time orders and margins."""
    visits = defaultdict(set)
    settled = defaultdict(set)
    waiting = {p["visit"] for p in people if not p["mature"]}
    for v in rows["visits"]:
        visits[v["channel"]].add(v["id"])
        if v["id"] not in waiting and now - v["at"] >= WEEK:
            settled[v["channel"]].add(v["id"])
    for channel, ids in visits.items():
        path = ("ad_attribution", channel)
        orders = [o for o in rows["orders"] if o["visit"] in ids]
        base = settled[channel]
        converted = [p for p in people if p["visit"] in base and p["bought"]]
        buyers = {p["visit"] for p in converted}
        margin = sum(p["order"]["net"] - p["order"]["kit"] for p in converted) / max(1, len(base))
        low = wilson(len(buyers), len(base))[1]
        if channel[0].strip().lower() in ("direct", "referral", "organic"):
            action = "organic"
        elif len(base) >= 30 and margin >= 150 and low >= 0.06:
            action = "scale"
        elif len(base) >= 40 and margin < 50:
            action = "pause"
        else:
            action = "hold"
        out.put((*path, "visits"), len(ids))
        out.put((*path, "settled_visits"), len(base))
        out.put((*path, "settled_contribution_per_visitor_cents"), margin)
        out.put((*path, "max_cac_cents"), max(0, math.floor(margin + 0.5)))
        out.put((*path, "channel_action"), action)
        out.put((*path, "net_contribution_per_visitor_cents"), sum(o["net"] - o["kit"] for o in orders) / len(ids))


def recompute(rows, now):
    out = Out()
    people = enrich(rows, now)
    mature, holdout, split = headline(out, rows, people, now)
    board = leaderboard(out, mature, [p for p in mature if p["random"]], split == "failed")
    proof(out, holdout, board, split)
    attribution(out, rows, people, now)
    return out


NAMED = {
    "ad_attribution": lambda r: (r["source"], r["campaign"], r["ad_id"]),
    "intent_leaderboard": lambda r: (r["question_key"], r["answer_index"]), "answers": lambda r: (r["question_key"], r["answer_index"]),
    "discount_response": lambda r: (r["question_key"], r["answer_index"]),
}


def lookup(report, path):
    node, parent = report, None
    for part in path:
        if isinstance(node, list) and parent in NAMED and not isinstance(part, int):
            node = next((r for r in node if NAMED[parent](r) == part), KeyError(part))
        else:
            node = node[part]
        if isinstance(node, KeyError):
            raise node
        parent = part
    return node


def same(a, b, tol):
    number = lambda x: isinstance(x, (int, float)) and not isinstance(x, bool)
    return abs(a - b) <= max(tol, 1e-12 * abs(b)) if number(a) and number(b) else type(a) is type(b) and a == b


def compare(report, rows):
    """Every recomputed number as (path, engine, mine, agrees)."""
    found = []
    for path, mine, tol in recompute(rows, report["generated_at"]):
        try:
            engine = lookup(report, path)
        except (KeyError, IndexError, TypeError):
            engine = "absent"
        found.append((path, engine, mine, same(engine, mine, tol)))
    return found
