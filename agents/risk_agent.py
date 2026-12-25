#!/usr/bin/env python3
"""
Phase 3: 독립 리스크·행동권고 에이전트 (agents/risk_agent.py)
- 매크로 브레이크 상태(진입 허용 ALLOW / 비중 축소 REDUCE / 보류 BLOCK),
  보유·관심 종목(파두 440110, 대덕전자 353200, 포스코퓨처엠 003670, 스피어 347700) 편중도,
  Phase 2 이상치 태그(EXTREME_GAP, HARD_FILTER_WARN, TURNAROUND_CHECK, DATA_ESTIMATED),
  Phase 3 수급·추세 시그널을 결합해 종목별 행동 권고(관찰 / 재검증 / 보류 / 분할 검토) 생성
- 결과 저장: reports/risk_agent_latest.json
"""

from __future__ import annotations

import json
import os
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

VALUATION_REPORT_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
FLOW_REPORT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
DEFAULT_OUTPUT_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")

DEFAULT_PORTFOLIO_TICKERS = ["440110", "353200", "003670", "347700"]

MACRO_RULES = {
    "ALLOW": {
        "label": "진입 허용",
        "weight_multiplier": 1.0,
        "base_max_weight_pct": 20.0,
        "guide": "유동성 양호 — 계획된 최대 비중 내 분할 진입 검토 가능",
    },
    "REDUCE": {
        "label": "비중 축소",
        "weight_multiplier": 0.5,
        "base_max_weight_pct": 10.0,
        "guide": "유동성 혼조 — 최대 비중 50% 축소 및 선별적 분할 접근 권고",
    },
    "BLOCK": {
        "label": "보류",
        "weight_multiplier": 0.0,
        "base_max_weight_pct": 0.0,
        "guide": "매크로 브레이크 작동 — 신규 매수 보류 및 보유 종목 리스크 점검 우선",
    },
}

SECTOR_LABELS = {
    "semi": "반도체",
    "battery": "2차전지",
    "ai_power": "AI·전력",
    "bio": "바이오",
    "defense_space": "방산·우주",
    "other": "기타",
}

KST = timezone(timedelta(hours=9))


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _normalize_macro_signal(raw: str | None) -> str:
    up = str(raw or "").strip().upper()
    if up in ("ALLOW", "진입 허용"):
        return "ALLOW"
    if up in ("REDUCE", "비중 축소"):
        return "REDUCE"
    if up in ("BLOCK", "HOLD_OFF", "보류", "신규 매수 보류"):
        return "BLOCK"
    return "REDUCE"


def _load_json(path: str, default=None):
    if not os.path.exists(path):
        return default if default is not None else {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default if default is not None else {}


def _analyze_concentration(portfolio_rows: list[dict]) -> dict:
    total = len(portfolio_rows)
    if total == 0:
        return {
            "holding_count": 0,
            "sector_distribution": [],
            "market_distribution": {},
            "hhi": 0.0,
            "max_sector_share_pct": 0.0,
            "concentration_level": "NONE",
            "concentration_flags": [],
            "anomaly_density_pct": 0.0,
        }

    sec_counts = Counter(row.get("screener_sector") or "other" for row in portfolio_rows)
    mkt_counts = Counter(row.get("market") or "KOSPI" for row in portfolio_rows)

    sector_dist = []
    hhi = 0.0
    max_share = 0.0
    concentrated_sectors = []
    for sec_k, cnt in sec_counts.most_common():
        share = round((cnt / total) * 100.0, 1)
        hhi += (cnt / total) ** 2
        if share > max_share:
            max_share = share
        label = SECTOR_LABELS.get(sec_k, sec_k)
        sector_dist.append(
            {
                "sector_key": sec_k,
                "sector_label": label,
                "count": cnt,
                "share_pct": share,
                "tickers": [r["ticker"] for r in portfolio_rows if (r.get("screener_sector") or "other") == sec_k],
            }
        )
        if share >= 40.0 and cnt >= 2:
            concentrated_sectors.append(f"{label}({cnt}/{total}, {share:.0f}%)")

    anomaly_tagged = sum(1 for r in portfolio_rows if r.get("anomaly_tags"))
    anomaly_density = round((anomaly_tagged / total) * 100.0, 1)

    flags = []
    if concentrated_sectors:
        flags.append("SECTOR_CONCENTRATION_WARN")
    if anomaly_density >= 50.0:
        flags.append("HIGH_ANOMALY_EXPOSURE")
    if (mkt_counts.get("KOSDAQ", 0) / total) >= 0.5:
        flags.append("KOSDAQ_VOLATILITY_EXPOSURE")

    if max_share >= 50.0 or anomaly_density >= 50.0:
        level = "HIGH"
    elif max_share >= 40.0 or anomaly_density >= 25.0:
        level = "MEDIUM"
    else:
        level = "LOW"

    return {
        "holding_count": total,
        "sector_distribution": sector_dist,
        "market_distribution": {k: round((v / total) * 100.0, 1) for k, v in mkt_counts.items()},
        "hhi": round(hhi, 3),
        "max_sector_share_pct": max_share,
        "concentrated_sectors": concentrated_sectors,
        "anomaly_tagged_count": anomaly_tagged,
        "anomaly_density_pct": anomaly_density,
        "concentration_level": level,
        "concentration_flags": flags,
    }


def _evaluate_single_risk(
    val_row: dict,
    flow_row: dict | None,
    macro_signal: str,
    sector_share_pct: float,
) -> dict:
    macro_cfg = MACRO_RULES[macro_signal]
    tags = list(val_row.get("anomaly_tags") or [])
    t1 = val_row.get("tier1_current") or {}
    t1_upside = float(t1.get("upside_pct") or 0.0)
    t1_fair = int(t1.get("fair_value") or 0)
    t2_3y_exp = ((val_row.get("tier2_projection") or {}).get("3Y") or {}).get("explosive")
    price = int(val_row.get("current_price") or 0)

    has_hf_warn = "HARD_FILTER_WARN" in tags
    has_ext_gap = "EXTREME_GAP" in tags
    has_turnaround = "TURNAROUND_CHECK" in tags
    has_estimated = "DATA_ESTIMATED" in tags

    flow_score = int((flow_row or {}).get("flow_score") or 50)
    flow_grade = (flow_row or {}).get("flow_grade") or "NO_DRIVER_FLOW"
    trend_state = ((flow_row or {}).get("technical") or {}).get("trend_alignment_state") or "MA_DATA_UNAVAILABLE"

    # 리스크 점수(0~100, 높을수록 고위험)
    risk_score = 20
    if macro_signal == "BLOCK":
        risk_score += 25
    elif macro_signal == "REDUCE":
        risk_score += 12
    if has_hf_warn:
        risk_score += 30
    if has_ext_gap:
        risk_score += 22
    if has_turnaround:
        risk_score += 15
    if has_estimated:
        risk_score += 8
    if sector_share_pct >= 50.0:
        risk_score += 10
    if flow_grade == "WEAK_OUTFLOW":
        risk_score += 10
    elif flow_grade == "STRONG_INFLOW":
        risk_score -= 6
    if trend_state == "REVERSE_ALIGNED":
        risk_score += 8
    risk_score = max(5, min(99, risk_score))

    if risk_score >= 75:
        risk_level = "CRITICAL"
    elif risk_score >= 55:
        risk_level = "HIGH"
    elif risk_score >= 35:
        risk_level = "MEDIUM"
    else:
        risk_level = "LOW"

    # 행동 권고 판정: 보류 / 재검증 / 분할 검토 / 관찰
    reasons: list[str] = []
    if has_hf_warn:
        action_code, action_label = "HOLD_OFF", "보류"
        reasons.append("HARD_FILTER_WARN(적자·재무이상치) 감지 — 펀더멘털 정상화 전 신규 진입 보류")
    elif has_ext_gap and has_turnaround:
        action_code, action_label = "REVERIFY", "재검증"
        reasons.append(
            f"1층 괴리율 극단치({t1_upside:+.1f}%) + 2층 3Y 턴어라운드 괴리 동시 발생 — 실적 추정치 재검증 필요"
        )
    elif has_ext_gap or has_turnaround or has_estimated:
        action_code, action_label = "REVERIFY", "재검증"
        reasons.append(f"이상치 태그({', '.join(tags)}) 확인 — 재무·컨센서스 전제 재검증 필요")
    elif macro_signal == "BLOCK":
        action_code, action_label = "HOLD_OFF", "보류"
        reasons.append("매크로 브레이크(보류) 작동 — 신규 매수 보류 및 신호등 전환 대기")
    elif t1_upside > 0:
        action_code, action_label = "STAGED_REVIEW", "분할 검토"
        if macro_signal == "REDUCE":
            reasons.append(
                f"이상치 없음 + 1층 저평가({t1_upside:+.1f}%) — 매크로 비중 축소(REDUCE) 기준 50% 축소 분할 검토"
            )
        else:
            reasons.append(f"이상치 없음 + 1층 저평가({t1_upside:+.1f}%) — 계획 비중 내 분할 검토")
    else:
        action_code, action_label = "WATCH", "관찰"
        reasons.append(f"이상치 없으나 1층 고평가 구간({t1_upside:+.1f}%) — 눌림목·실적 상향 확인까지 관찰")

    if sector_share_pct >= 40.0:
        sec_lbl = SECTOR_LABELS.get(val_row.get("screener_sector") or "other", "동일섹터")
        reasons.append(f"{sec_lbl} 편중({sector_share_pct:.0f}%) — 동일 섹터 합산 비중 상한 관리")
    if flow_grade == "WEAK_OUTFLOW":
        reasons.append(f"소속 드라이버 수급 약세(flow {flow_score}점)")
    elif trend_state == "REVERSE_ALIGNED":
        reasons.append("20일·60일 이동평균 역배열 구간 — 추세 전환 확인 병행")

    # 권고 최대 비중(%) 계산
    if action_code == "HOLD_OFF":
        weight_cap = 0.0
    elif action_code == "REVERIFY":
        weight_cap = round(min(5.0, macro_cfg["base_max_weight_pct"] * 0.5), 1)
    elif action_code == "WATCH":
        weight_cap = round(macro_cfg["base_max_weight_pct"] * 0.5, 1)
    else:
        base_cap = macro_cfg["base_max_weight_pct"]
        if sector_share_pct >= 40.0:
            base_cap *= 0.8
        weight_cap = round(base_cap, 1)

    return {
        "ticker": val_row["ticker"],
        "name": val_row["name"],
        "market": val_row.get("market") or "KOSPI",
        "screener_sector": val_row.get("screener_sector") or "other",
        "sector_label": SECTOR_LABELS.get(val_row.get("screener_sector") or "other", "기타"),
        "current_price": price,
        "tier1_fair_value": t1_fair,
        "tier1_upside_pct": t1_upside,
        "tier2_3y_explosive": t2_3y_exp,
        "anomaly_tags": tags,
        "flow_score": flow_score,
        "flow_grade": flow_grade,
        "trend_alignment_state": trend_state,
        "risk_score": risk_score,
        "risk_level": risk_level,
        "action_code": action_code,
        "action_label": action_label,
        "suggested_weight_cap_pct": weight_cap,
        "reasons": reasons,
    }


def assess_portfolio_risk(
    macro_signal: str | None = None,
    valuation_report_path: str = VALUATION_REPORT_PATH,
    flow_report_path: str = FLOW_REPORT_PATH,
) -> dict:
    val_rep = _load_json(valuation_report_path, {})
    flow_rep = _load_json(flow_report_path, {})

    flow_macro = (flow_rep.get("macro_liquidity") or {}).get("macro_signal")
    resolved_macro = _normalize_macro_signal(macro_signal or flow_macro or "REDUCE")
    macro_cfg = MACRO_RULES[resolved_macro]

    portfolio_vals = val_rep.get("portfolio_diagnostics") or []
    flow_by_ticker = {
        _pad_ticker(r.get("ticker", "")): r
        for r in (
            (flow_rep.get("all_tracked_flow_signals") or [])
            + (flow_rep.get("portfolio_flow_signals") or [])
        )
        if isinstance(r, dict) and r.get("ticker")
    }

    concentration = _analyze_concentration(portfolio_vals)
    sector_share_map = {
        d["sector_key"]: d["share_pct"] for d in concentration.get("sector_distribution") or []
    }

    recommendations = []
    for row in portfolio_vals:
        tk = _pad_ticker(row.get("ticker", ""))
        sec_k = row.get("screener_sector") or "other"
        rec = _evaluate_single_risk(
            val_row=row,
            flow_row=flow_by_ticker.get(tk),
            macro_signal=resolved_macro,
            sector_share_pct=sector_share_map.get(sec_k, 0.0),
        )
        recommendations.append(rec)

    action_counts = Counter(r["action_label"] for r in recommendations)
    return {
        "schema_version": "track-radar-risk-agent/1.0",
        "generated_at": _now_kst_str(),
        "market_close_date": val_rep.get("market_close_date") or "",
        "macro_brake": {
            "signal": resolved_macro,
            "label": macro_cfg["label"],
            "weight_multiplier": macro_cfg["weight_multiplier"],
            "liquidity_score": (flow_rep.get("macro_liquidity") or {}).get("liquidity_score"),
            "source": "override" if macro_signal else ((flow_rep.get("macro_liquidity") or {}).get("source") or "fallback"),
            "guide": macro_cfg["guide"],
        },
        "portfolio_concentration": concentration,
        "action_summary": dict(action_counts),
        "stock_recommendations": recommendations,
    }


def run_risk_agent(
    macro_signal: str | None = None,
    output_path: str = DEFAULT_OUTPUT_PATH,
) -> dict:
    report = assess_portfolio_risk(macro_signal=macro_signal)
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_path = f"{output_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, output_path)
    return report


if __name__ == "__main__":
    cli_macro = sys.argv[1] if len(sys.argv) > 1 else None
    rep = run_risk_agent(macro_signal=cli_macro, output_path=DEFAULT_OUTPUT_PATH)
    summary = {
        "generated_at": rep["generated_at"],
        "output_path": DEFAULT_OUTPUT_PATH,
        "macro_brake": rep["macro_brake"],
        "concentration": {
            "level": rep["portfolio_concentration"]["concentration_level"],
            "max_sector_share_pct": rep["portfolio_concentration"]["max_sector_share_pct"],
            "concentrated_sectors": rep["portfolio_concentration"]["concentrated_sectors"],
            "anomaly_density_pct": rep["portfolio_concentration"]["anomaly_density_pct"],
            "flags": rep["portfolio_concentration"]["concentration_flags"],
        },
        "recommendations": [
            {
                "ticker": r["ticker"],
                "name": r["name"],
                "action": r["action_label"],
                "risk": f"{r['risk_score']}({r['risk_level']})",
                "weight_cap_pct": r["suggested_weight_cap_pct"],
                "tags": r["anomaly_tags"],
                "reason": r["reasons"][0] if r["reasons"] else "",
            }
            for r in rep["stock_recommendations"]
        ],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
