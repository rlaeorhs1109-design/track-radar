import json
import math
import subprocess
import sys
import types
from pathlib import Path

if "numpy" not in sys.modules:
    try:
        import numpy  # noqa: F401
    except ModuleNotFoundError:
        numpy_stub = types.ModuleType("numpy")
        numpy_stub.nan = float("nan")
        sys.modules["numpy"] = numpy_stub
if "pandas" not in sys.modules:
    try:
        import pandas  # noqa: F401
    except ModuleNotFoundError:
        sys.modules["pandas"] = types.ModuleType("pandas")

import valuation_engine as ve


ROOT = Path(__file__).resolve().parent.parent
JS_PATH = ROOT / "valuation.js"

SECTOR_CASES = [
    ("반도체", "MED", False),
    ("포스코퓨처엠", "HIGH", False),
    ("현대차", "MED", True),
    ("금융", "MED", False),
    ("바이오", "MED", False),
]

HARD_CASES = [
    {},
    {"bps": "", "price": "", "market_cap_eok": "", "consecutive_loss_years": ""},
    {"bps": 0, "capital_impairment_pct": 60, "price": 500, "market": "KOSDAQ", "market_cap_eok": 100},
    {"audit_risk": True, "is_managed": True, "delist_risk": True, "name": "상장폐지"},
    {"name": "테스트", "price": 1500, "bps": 1000, "market": "KOSPI", "market_cap_eok": 300, "consecutive_loss_years": 3},
]

RERATING_CASES = [
    {"upside_pct": 20, "roe_pct": 12, "eps": 100, "hit_rate": 60, "div_pct": 2, "hard_filter_passed": True, "driver_strength": 55, "macro_signal": "ALLOW"},
    {"upside_pct": -30, "roe_pct": 0, "eps": 0, "hit_rate": None, "div_pct": None, "hard_filter_passed": False, "driver_strength": None, "macro_signal": "BLOCK"},
    {"upside_pct": None, "roe_pct": None, "eps": None, "hit_rate": None, "div_pct": None, "hard_filter_passed": True, "driver_strength": None, "macro_signal": "REDUCE"},
]

FORWARD_CASES = [
    (
        "naver consensus isConsensus Y",
        {"price": 10000, "eps": 800, "bps": 5000, "roe": 16, "target_per": 12, "isConsensus": "Y", "consensus_roe_1y": 18, "consensus_eps_growth_2y": 12, "revision_trend": "UP", "backlog_to_mcap": None},
        {"fair_price": 12000, "bias_factor": 1.0, "weights_used_pct": {"srim": 45, "per": 35, "pbr": 20}},
    ),
    (
        "trend fallback",
        {"price": 10000, "eps": 800, "bps": 5000, "roe": 12, "target_per": 12, "rev_accel_pct": 15, "opm_improve_pp": 2, "eps_growth_pct": 10},
        {"fair_price": 11000, "bias_factor": 1.0, "weights_used_pct": {"srim": 45, "per": 35, "pbr": 20}},
    ),
    (
        "backlog weight",
        {"price": 10000, "eps": 800, "bps": 5000, "roe": 16, "target_per": 12, "backlog_to_mcap": 2.5},
        {"fair_price": 12000, "bias_factor": 1.0, "weights_used_pct": {"srim": 45, "per": 35, "pbr": 20}},
    ),
    (
        "revision trend flat",
        {"price": 10000, "eps": 800, "bps": 5000, "roe": 16, "target_per": 12, "revision_trend": "FLAT"},
        {"fair_price": 12000, "bias_factor": 1.0, "weights_used_pct": {"srim": 45, "per": 35, "pbr": 20}},
    ),
    (
        "revision trend down",
        {"price": 10000, "eps": 800, "bps": 5000, "roe": 16, "target_per": 12, "revision_trend": "DOWN"},
        {"fair_price": 12000, "bias_factor": 1.0, "weights_used_pct": {"srim": 45, "per": 35, "pbr": 20}},
    ),
    (
        "peak cycle SK Hynix guardrail",
        {"price": 1170000, "eps": 261625, "bps": 433826, "roe": 60.3, "target_per": 7.0, "rev_accel_pct": 36.0, "opm_improve_pp": 7.4, "weights_pct": {"srim": 60, "per": 25, "pbr": 15}},
        {"fair_price": 1448460, "bias_factor": 1.0, "weights_used_pct": {"srim": 60, "per": 25, "pbr": 15}},
    ),
    (
        "extreme upside Samsung softcap",
        {"price": 177600, "eps": 31809, "bps": 92903, "roe": 34.2, "target_per": 13.8, "rev_accel_pct": 19.2, "opm_improve_pp": 3.8, "weights_pct": {"srim": 50, "per": 15, "pbr": 35}},
        {"fair_price": 313220, "bias_factor": 1.0, "weights_used_pct": {"srim": 50, "per": 15, "pbr": 35}},
    ),
]

FORWARD_MISSING_CASES = [
    ("roe null / eps null", None, None),
    ("roe empty / eps empty", "", "",),
    ("roe zero / eps zero", 0, 0),
    ("roe negative / eps negative", -5, -800),
]


payload = {
    "sectors": [{"sector": sector, "volatility": volatility, "one_off": one_off} for sector, volatility, one_off in SECTOR_CASES],
    "hard": HARD_CASES,
    "rerating": RERATING_CASES,
    "forward": [
        {
            "name": name,
            "stock": stock,
            "trailing": trailing,
        }
        for name, stock, trailing in FORWARD_CASES
    ] + [
        {
            "name": name,
            "stock": {"price": 10000, "eps": eps, "bps": 5000, "roe": roe, "target_per": 12},
            "trailing": {"fair_price": 12000, "bias_factor": 1.0, "weights_used_pct": {"srim": 45, "per": 35, "pbr": 20}},
        }
        for name, roe, eps in FORWARD_MISSING_CASES
    ],
}

node_code = r"""
const fs = require('fs');
const vm = require('vm');
const payload = JSON.parse(process.argv[1]);
const context = { window: {}, console };
vm.createContext(context);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8'), context);
const api = context.window.TrackRadarValuation;
const sectors = payload.sectors.map(x => ({
  sector: x.sector,
  weights: api.resolveAdaptiveWeights(x.sector, x.volatility, x.one_off)
}));
const hard = payload.hard.map(x => api.evaluateHardFilter(x));
const rerating = payload.rerating.map(x => api.computeReratingScore({
  roe: x.roe_pct,
  eps: x.eps,
  upside_pct: x.upside_pct,
  model_backtest_hit: x.hit_rate,
  div: x.div_pct,
  hard_filter: { excluded: !x.hard_filter_passed }
}, x.driver_strength === null ? 55 : x.driver_strength, x.macro_signal).score);
const forward = payload.forward.map(x => api.computeForwardValuation(x.stock, x.trailing, 8.5));
process.stdout.write(JSON.stringify({ sectors, hard, rerating, forward }));
"""

completed = subprocess.run(
    ["node", "-e", node_code, json.dumps(payload, ensure_ascii=False), str(JS_PATH)],
    check=True,
    capture_output=True,
    text=True,
    encoding="utf-8",
)
js = json.loads(completed.stdout)

failures = []

for case, js_case in zip(SECTOR_CASES, js["sectors"]):
    sector, volatility, one_off = case
    py_weights = ve.resolve_adaptive_weights(sector, volatility, one_off)
    if tuple(js_case["weights"]) != tuple(py_weights):
        failures.append(f"adaptive weights {sector}: JS={js_case['weights']} PY={py_weights}")

for index, (stock, js_hard) in enumerate(zip(HARD_CASES, js["hard"])):
    py_hard = ve.evaluate_hard_filter(stock)
    keys = ("passed", "excluded", "safety_pass", "exclusion_reasons", "reasons", "checks", "badge_label")
    mismatches = {key: (js_hard[key], py_hard[key]) for key in keys if js_hard.get(key) != py_hard.get(key)}
    if mismatches:
        failures.append(f"hard filter {index}: {mismatches}")

for index, (case, js_score) in enumerate(zip(RERATING_CASES, js["rerating"])):
    py_score = ve.compute_rerating_score(
        upside_pct=case["upside_pct"],
        roe_pct=case["roe_pct"],
        eps=case["eps"],
        hit_rate=case["hit_rate"],
        div_pct=case["div_pct"],
        hard_filter_passed=case["hard_filter_passed"],
        driver_strength=case["driver_strength"],
        macro_signal=case["macro_signal"],
    )
    if js_score != py_score:
        failures.append(f"rerating {index}: JS={js_score} PY={py_score}")

forward_keys = (
    "forward_fair_value",
    "forward_upside_pct",
    "forward_srim_price",
    "forward_per_price",
    "forward_pbr_price",
    "forward_cap_applied",
    "forward_vs_trailing_gap_pct",
    "forward_roe_1y",
    "forward_eps_growth_2y",
    "revision_trend",
    "backlog_to_mcap",
    "forward_basis",
)
for index, (case, js_forward) in enumerate(zip(payload["forward"], js["forward"])):
    py_forward = ve.compute_forward_valuation(case["stock"], trailing_calc=case["trailing"], req_return_pct=8.5)
    mismatches = {key: (js_forward.get(key), py_forward.get(key)) for key in forward_keys if js_forward.get(key) != py_forward.get(key)}
    if mismatches:
        failures.append(f"forward {case['name']}: {mismatches} JS_ALL={js_forward} PY_ALL={py_forward}")
    if py_forward["forward_upside_pct"] > 70.0:
        failures.append(f"forward soft-cap exceeded on {case['name']}: {py_forward['forward_upside_pct']}%")
    wt = case["stock"].get("weights_pct") or case["trailing"].get("weights_used_pct") or {"srim": 45, "per": 35, "pbr": 20}
    parts = [
        (py_forward.get("forward_srim_price"), wt["srim"]),
        (py_forward.get("forward_per_price"), wt["per"]),
        (py_forward.get("forward_pbr_price"), wt["pbr"]),
    ]
    valid_parts = [(v, w) for v, w in parts if v is not None and v > 0]
    if valid_parts:
        weighted = sum(v * w for v, w in valid_parts) / sum(w for _, w in valid_parts)
        if abs(weighted - py_forward["forward_fair_value"]) > max(20.0, py_forward["forward_fair_value"] * 0.002):
            failures.append(f"3-model mismatch on {case['name']}: weighted={weighted} fair={py_forward['forward_fair_value']}")

if failures:
    print("\n".join(failures))
    raise SystemExit(1)

print("valuation parity OK: adaptive weights, hard filter, rerating, forward valuation")
