#!/usr/bin/env python3
"""
Phase 3: 독립 리스크·행동권고 에이전트 (agents/risk_agent.py)
- 매크로 브레이크 상태(진입 허용 ALLOW / 비중 축소 REDUCE / 보류 BLOCK),
  실보유 5종목(대덕전자 353200, 포스코퓨처엠 003670, KODEX AI전력핵심설비 487240, 삼성바이오로직스 207940, 삼성전자 005930) 편중도,
  Phase 2 이상치 태그(EXTREME_GAP, HARD_FILTER_WARN, TURNAROUND_CHECK, DATA_ESTIMATED),
  Phase 3 수급·추세 시그널을 결합해 종목별 행동 권고(관찰 / 재검증 / 보류 / 분할 검토) 생성
- 결과 저장: reports/risk_agent_latest.json
"""

from __future__ import annotations

import json
import math
import os
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENTS_DIR = os.path.dirname(os.path.abspath(__file__))
if AGENTS_DIR not in sys.path:
    sys.path.insert(0, AGENTS_DIR)

from portfolio_config import DEFAULT_PORTFOLIO_TICKERS  # type: ignore

REPORTS_DIR = os.path.join(ROOT_DIR, "reports")
DATA_DIR = os.path.join(ROOT_DIR, "data")

VALUATION_REPORT_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
FLOW_REPORT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
DART_EVENTS_SNAPSHOT_PATH = os.path.join(DATA_DIR, "dart_events_snapshots.json")
NEWS_EVENTS_SNAPSHOT_PATH = os.path.join(DATA_DIR, "news_events_snapshots.json")
LEARNED_WEIGHTS_SNAPSHOT_PATH = os.path.join(DATA_DIR, "learned_weights.json")
DEFAULT_OUTPUT_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")

OVEREXTENDED_DISP20_PCT = 12.0
LOW_CONFIDENCE_THRESHOLD = 60.0
LOW_CONFIDENCE_WEIGHT_CAP_PCT = 10.0
MIN_RISK_REWARD_RATIO = 1.5
DEFAULT_STOP_LOSS_PCT = 0.07
DILUTION_RISK_THRESHOLD_PCT = 10.0
BEAR_DILUTION_WARN_PCT = 5.0
HIGH_VOL_DAILY_SIGMA_PCT = 3.2
NEWS_NEG_RATIO_WARN = 0.35
MATERIAL_SHARE_CANCEL_THRESHOLD_PCT = 0.5
EARNINGS_SOON_MAX_DDAY = 7

# PROP-MACRO-CONCENTRATION 규칙 초안 (PROPOSAL_ONLY — 자동 매도/주문 실행 금지)
CONCENTRATION_POLICY_DRAFT = {
    "rule_id": "PROP-MACRO-CONCENTRATION",
    "mode": "PROPOSAL_ONLY",
    "auto_execute": False,
    "etf_separated": True,
    "by_macro": {
        "ALLOW": {"max_single_sector_pct": 45.0, "max_single_stock_pct": 25.0},
        "REDUCE": {"max_single_sector_pct": 35.0, "max_single_stock_pct": 20.0},
        "BLOCK": {"max_single_sector_pct": 25.0, "max_single_stock_pct": 10.0},
    },
}

MACRO_RULES = {
    "ALLOW": {
        "label": "진입 허용",
        "weight_multiplier": 1.0,
        "base_max_weight_pct": 25.0,
        "guide": "유동성 양호 — 계획된 최대 비중 내 분할 진입 검토 가능",
    },
    "REDUCE": {
        "label": "비중 축소",
        "weight_multiplier": 0.5,
        "base_max_weight_pct": 20.0,
        "guide": "유동성 혼조 — REDUCE 규칙 초안(단일 섹터 상한 35% · 단일 종목 상한 20%) 기준 선별 분할 접근",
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
    "etf": "ETF(분산바스켓)",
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


def _is_etf_row(row: dict) -> bool:
    return bool(
        row.get("is_etf")
        or str(row.get("asset_type") or "").upper() == "ETF"
        or str(row.get("screener_sector") or "").lower() == "etf"
        or "ETF_ASSET" in (row.get("anomaly_tags") or [])
    )


def _to_float_or_none(val) -> float | None:
    if val is None or val == "":
        return None
    try:
        v = float(val)
        return None if (math.isnan(v) or math.isinf(v)) else v
    except Exception:
        return None


def _to_int_or_none(val) -> int | None:
    v = _to_float_or_none(val)
    return int(round(v)) if v is not None else None


def _resolve_portfolio_weights(portfolio_rows: list[dict]) -> tuple[dict[str, float], str]:
    """
    Phase 2 실제 평가금액/비중 기반 가중치 산출.
    - 전체 보유 종목에 position_weight_pct 또는 market_value가 모두 유효(>0)하면 ACTUAL_VALUE.
    - 일부 또는 전체가 결측이면 기존 개수 동일비중(EQUAL_COUNT_FALLBACK) 유지.
    """
    n = len(portfolio_rows)
    if n == 0:
        return {}, "EQUAL_COUNT_FALLBACK"

    pos_weights: list[tuple[str, float]] = []
    for r in portfolio_rows:
        tk = _pad_ticker(r.get("ticker", ""))
        w = _to_float_or_none(r.get("position_weight_pct"))
        if w is None and isinstance(r.get("position"), dict):
            w = _to_float_or_none(r["position"].get("position_weight_pct"))
        if w is not None and w > 0:
            pos_weights.append((tk, w))
    if len(pos_weights) == n:
        total_w = sum(w for _, w in pos_weights)
        if total_w > 0:
            return {tk: (w / total_w) * 100.0 for tk, w in pos_weights}, "ACTUAL_VALUE"

    mvals: list[tuple[str, float]] = []
    for r in portfolio_rows:
        tk = _pad_ticker(r.get("ticker", ""))
        mv = _to_float_or_none(r.get("market_value"))
        if mv is None and isinstance(r.get("position"), dict):
            mv = _to_float_or_none(r["position"].get("market_value"))
        if mv is not None and mv > 0:
            mvals.append((tk, mv))
    if len(mvals) == n:
        total_mv = sum(mv for _, mv in mvals)
        if total_mv > 0:
            return {tk: (mv / total_mv) * 100.0 for tk, mv in mvals}, "ACTUAL_VALUE"

    eq_w = 100.0 / n
    return {_pad_ticker(r.get("ticker", "")): eq_w for r in portfolio_rows}, "EQUAL_COUNT_FALLBACK"


def _analyze_concentration(portfolio_rows: list[dict], macro_signal: str = "REDUCE") -> dict:
    total = len(portfolio_rows)
    policy = CONCENTRATION_POLICY_DRAFT["by_macro"].get(macro_signal, CONCENTRATION_POLICY_DRAFT["by_macro"]["REDUCE"])
    max_sec_cap = float(policy["max_single_sector_pct"])
    max_stk_cap = float(policy["max_single_stock_pct"])

    if total == 0:
        return {
            "holding_count": 0,
            "equity_count": 0,
            "etf_count": 0,
            "etf_holdings": [],
            "weighting_mode": "EQUAL_COUNT_FALLBACK",
            "sector_distribution": [],
            "market_distribution": {},
            "hhi": 0.0,
            "max_sector_share_pct": 0.0,
            "concentrated_sectors": [],
            "concentration_level": "NONE",
            "concentration_flags": [],
            "anomaly_density_pct": 0.0,
            "policy_draft_evaluation": {
                "rule_id": CONCENTRATION_POLICY_DRAFT["rule_id"],
                "mode": "PROPOSAL_ONLY",
                "weighting_mode": "EQUAL_COUNT_FALLBACK",
                "macro_signal": macro_signal,
                "max_single_sector_pct": max_sec_cap,
                "max_single_stock_pct": max_stk_cap,
                "sector_limit_breached": False,
                "breached_sectors": [],
            },
        }

    weights_by_tk, weighting_mode = _resolve_portfolio_weights(portfolio_rows)

    # ETF는 개별주 섹터 편중 집계에서 별도 태그("ETF(분산바스켓)")로 분리해 과대집계 방지
    etf_rows = [r for r in portfolio_rows if _is_etf_row(r)]
    equity_rows = [r for r in portfolio_rows if not _is_etf_row(r)]

    sec_counts = Counter(row.get("screener_sector") or "other" for row in equity_rows)
    sec_weights: dict[str, float] = {}
    for row in equity_rows:
        sk = row.get("screener_sector") or "other"
        sec_weights[sk] = sec_weights.get(sk, 0.0) + weights_by_tk.get(_pad_ticker(row.get("ticker", "")), 0.0)

    mkt_weights: dict[str, float] = {}
    for row in portfolio_rows:
        mk = row.get("market") or "KOSPI"
        mkt_weights[mk] = mkt_weights.get(mk, 0.0) + weights_by_tk.get(_pad_ticker(row.get("ticker", "")), 0.0)

    sector_dist = []
    hhi = 0.0
    max_share = 0.0
    concentrated_sectors = []
    breached_sectors = []
    ordered_sectors = sorted(sec_counts.keys(), key=lambda sk: (-sec_weights.get(sk, 0.0), -sec_counts[sk], sk))
    for sec_k in ordered_sectors:
        cnt = sec_counts[sec_k]
        raw_share = sec_weights.get(sec_k, 0.0)
        share = round(raw_share, 1)
        hhi += (raw_share / 100.0) ** 2
        if share > max_share:
            max_share = share
        label = SECTOR_LABELS.get(sec_k, sec_k)
        breached = share > max_sec_cap
        sector_dist.append(
            {
                "sector_key": sec_k,
                "sector_label": label,
                "asset_class": "EQUITY",
                "count": cnt,
                "share_pct": share,
                "limit_pct": max_sec_cap,
                "limit_breached": breached,
                "tickers": [r["ticker"] for r in equity_rows if (r.get("screener_sector") or "other") == sec_k],
            }
        )
        if breached:
            excess = round(share - max_sec_cap, 1)
            msg = f"{label}({cnt}/{total}, {share:.0f}% > 상한 {max_sec_cap:.0f}%, 초과 +{excess:.1f}%p)"
            concentrated_sectors.append(msg)
            breached_sectors.append(msg)

    # ETF는 별도 분리 버킷으로 기록 (단일 섹터 편중 초과 판정에서 제외)
    etf_holdings = []
    if etf_rows:
        etf_share = round(
            sum(weights_by_tk.get(_pad_ticker(r.get("ticker", "")), 0.0) for r in etf_rows),
            1,
        )
        sector_dist.append(
            {
                "sector_key": "etf",
                "sector_label": SECTOR_LABELS["etf"],
                "asset_class": "ETF_SEPARATED",
                "count": len(etf_rows),
                "share_pct": etf_share,
                "limit_pct": None,
                "limit_breached": False,
                "tickers": [r["ticker"] for r in etf_rows],
            }
        )
        etf_holdings = [
            {"ticker": r["ticker"], "name": r["name"], "sector": r.get("sector") or "ETF"}
            for r in etf_rows
        ]

    # 정보성 ETF_ASSET 태그는 리스크 이상치 밀도 집계에서 제외
    def _risk_tags(row: dict) -> list[str]:
        return [t for t in (row.get("anomaly_tags") or []) if t != "ETF_ASSET"]

    anomaly_tagged = sum(1 for r in portfolio_rows if _risk_tags(r))
    anomaly_density = round((anomaly_tagged / total) * 100.0, 1)

    flags = []
    if breached_sectors:
        flags.append("SECTOR_CONCENTRATION_WARN")
    if anomaly_density >= 40.0:
        flags.append("HIGH_ANOMALY_EXPOSURE")
    if (mkt_weights.get("KOSDAQ", 0.0) / 100.0) >= 0.5:
        flags.append("KOSDAQ_VOLATILITY_EXPOSURE")
    if etf_rows:
        flags.append("ETF_SECTOR_SEPARATED")

    if breached_sectors or anomaly_density >= 50.0:
        level = "HIGH"
    elif max_share >= max_sec_cap * 0.85 or anomaly_density >= 20.0:
        level = "MEDIUM"
    else:
        level = "LOW"

    return {
        "holding_count": total,
        "equity_count": len(equity_rows),
        "etf_count": len(etf_rows),
        "etf_holdings": etf_holdings,
        "weighting_mode": weighting_mode,
        "sector_distribution": sector_dist,
        "market_distribution": {k: round(v, 1) for k, v in mkt_weights.items()},
        "hhi": round(hhi, 3),
        "max_sector_share_pct": max_share,
        "concentrated_sectors": concentrated_sectors,
        "anomaly_tagged_count": anomaly_tagged,
        "anomaly_density_pct": anomaly_density,
        "concentration_level": level,
        "concentration_flags": flags,
        "policy_draft_evaluation": {
            "rule_id": CONCENTRATION_POLICY_DRAFT["rule_id"],
            "mode": "PROPOSAL_ONLY",
            "auto_execute": False,
            "weighting_mode": weighting_mode,
            "macro_signal": macro_signal,
            "max_single_sector_pct": max_sec_cap,
            "max_single_stock_pct": max_stk_cap,
            "equal_weight_per_position_pct": round(100.0 / total, 1),
            "sector_limit_breached": bool(breached_sectors),
            "breached_sectors": breached_sectors,
            "etf_separated_tickers": [r["ticker"] for r in etf_rows],
        },
    }


def _build_bear_case_reasons(
    *,
    is_etf: bool,
    price: int,
    t1_fair: int,
    t1_upside: float | None,
    has_hf_warn: bool,
    has_ext_gap: bool,
    has_turnaround: bool,
    action_code: str,
    risk_tags: list[str],
    sector_label: str,
    sector_share_pct: float,
    max_sec_cap: float,
    macro_signal: str,
    flow_source: str,
    stock_foreign_5d_net: float | None,
    stock_inst_5d_net: float | None,
    stock_dual_sell: bool,
    slope_warning: bool,
    overextended_flag: bool,
    disp20_val: float | None,
    trend_state: str,
    cb_bw_dilution_pct: float | None,
    earnings_soon: bool,
    next_earnings_dday: int | None,
    sigma_daily_pct: float | None,
    news_row: dict | None,
) -> list[str]:
    """
    확증편향 방지용 '지금 이 종목을 사면 안 되는 이유' (최대 3가지, 실제 수치 기반).
    일반론 상투구 금지 — 근거 수치 미감지 시 '근거 데이터 축적 중' 반환.
    """
    candidates: list[tuple[int, str]] = []

    if has_hf_warn:
        candidates.append((100, "하드필터 경고(HARD_FILTER_WARN) 감지 — 재무·감사 안전판 정상화 전 매수 금지"))

    if cb_bw_dilution_pct is not None and cb_bw_dilution_pct >= BEAR_DILUTION_WARN_PCT:
        tag_lbl = "DILUTION_RISK" if cb_bw_dilution_pct >= DILUTION_RISK_THRESHOLD_PCT else "희석 주의"
        candidates.append((95, f"{tag_lbl}: CB/BW·유상증자 희석률 {cb_bw_dilution_pct:.1f}% (경고 기준 ≥ {BEAR_DILUTION_WARN_PCT:.0f}%)"))

    if not is_etf and t1_upside is not None and t1_upside <= 0.0:
        if t1_fair > 0 and price > 0:
            candidates.append((90, f"1층 선행 적정가 대비 고평가 구간 ({t1_upside:+.1f}%, 적정 {t1_fair:,}원 vs 현재 {price:,}원)"))
        else:
            candidates.append((90, f"1층 선행 적정가 대비 고평가 구간 ({t1_upside:+.1f}%)"))

    if not is_etf and (action_code == "REVERIFY" or has_ext_gap or has_turnaround):
        flag_str = ", ".join(risk_tags) if risk_tags else action_code
        candidates.append((84, f"밸류에이션 이상치 재검증 구간({flag_str}) — 실적·컨센서스 전제 확정 전 진입 경계"))

    if not is_etf and sector_share_pct > max_sec_cap:
        candidates.append((80, f"동일 섹터 편중 초과: {sector_label} {sector_share_pct:.1f}% > {macro_signal} 상한 {max_sec_cap:.0f}%"))

    if stock_dual_sell and stock_foreign_5d_net is not None and stock_inst_5d_net is not None:
        candidates.append((78, f"실수급(STOCK_LEVEL) 외인({int(round(stock_foreign_5d_net)):+,}주)·기관({int(round(stock_inst_5d_net)):+,}주) 5일 동반 순매도"))
    elif flow_source == "STOCK_LEVEL" and stock_inst_5d_net is not None and stock_inst_5d_net < 0 and (stock_foreign_5d_net is None or stock_foreign_5d_net <= 0):
        candidates.append((66, f"실수급(STOCK_LEVEL) 기관 5일 순매도({int(round(stock_inst_5d_net)):+,}주) 지속"))

    if overextended_flag:
        if disp20_val is not None:
            candidates.append((76, f"단기 이격 과열(20일선 이격 {disp20_val:+.1f}% > +{OVEREXTENDED_DISP20_PCT:.0f}%) — 추격매수 리스크"))
        else:
            candidates.append((76, "단기 이격 과열(overextended_flag) 감지 — 눌림목 확인 전 추격매수 리스크"))

    if slope_warning:
        candidates.append((74, "가짜 반등 주의(slope_warning) — 20일 이동평균선 하락 기울기·거래량 지지 미흡"))

    if earnings_soon and next_earnings_dday is not None:
        candidates.append((72, f"실적 발표 임박(EARNINGS_SOON, D-{next_earnings_dday}) — 발표 직후 변동성 리스크"))

    if sigma_daily_pct is not None and sigma_daily_pct >= HIGH_VOL_DAILY_SIGMA_PCT:
        candidates.append((68, f"초고변동성 구간: 실측 일 변동성 σ {sigma_daily_pct:.2f}% (≥ {HIGH_VOL_DAILY_SIGMA_PCT:.1f}%)"))

    if isinstance(news_row, dict) and not news_row.get("stale", True):
        n_cnt = int(news_row.get("news_count") or 0)
        neg_cnt = int(news_row.get("neg_count") or 0)
        neg_ratio = (neg_cnt / n_cnt) if n_cnt > 0 else 0.0
        if (n_cnt >= 3 and neg_ratio >= NEWS_NEG_RATIO_WARN) or bool(news_row.get("news_overheat_flag")):
            candidates.append((64, f"뉴스 부정 비중 경계: 최근 {n_cnt}건 중 부정 {neg_cnt}건 ({neg_ratio * 100.0:.0f}%)"))

    if trend_state == "REVERSE_ALIGNED":
        if disp20_val is not None:
            candidates.append((60, f"이동평균 역배열 구간(20일선 이격 {disp20_val:+.1f}%) — 하락 추세 전환 미확인"))
        else:
            candidates.append((60, "20일·60일 이동평균 역배열 구간 — 추세 전환 미확인"))

    if macro_signal == "BLOCK":
        candidates.append((58, "매크로 브레이크 BLOCK 작동 — 시장 유동성 위축으로 신규 진입 보류"))

    candidates.sort(key=lambda item: -item[0])
    reasons: list[str] = []
    for _, msg in candidates:
        if msg not in reasons:
            reasons.append(msg)
        if len(reasons) >= 3:
            break

    if not reasons:
        return ["근거 데이터 축적 중"]
    return reasons


def _build_thesis_break_exit_rules(
    *,
    is_etf: bool,
    val_row: dict,
    t1_upside: float | None,
    has_hf_warn: bool,
    has_ext_gap: bool,
    has_turnaround: bool,
    macro_signal: str,
    flow_source: str,
    stock_foreign_5d_net: float | None,
    stock_inst_5d_net: float | None,
    stock_dual_sell: bool,
    slope_warning: bool,
    trend_state: str,
    cb_bw_dilution_pct: float | None,
    dart_event_row: dict | None,
    debt_ratio: float | None,
    interest_coverage: float | None,
    sigma_daily_pct: float | None,
    news_row: dict | None,
) -> list[dict]:
    """
    주가 단순 하락이 아닌 실적·재무·공시·수급 구조 기준 논리 훼손 매도/재검증 체크리스트 (최대 3개, PROPOSAL_ONLY).
    결측 지표는 추측 금지 -> current_status="DATA_NEEDED" 명시.
    """
    rules: list[dict] = []

    if is_etf:
        # 1) 매크로·추세 레짐 이탈
        if trend_state == "MA_DATA_UNAVAILABLE":
            etf_st, etf_ev = "DATA_NEEDED", "이동평균 스냅샷 미확보"
        elif macro_signal == "BLOCK" and trend_state == "REVERSE_ALIGNED":
            etf_st, etf_ev = "TRIGGERED", f"매크로 {macro_signal} + 역배열 동시 발생"
        elif macro_signal == "BLOCK" or trend_state == "REVERSE_ALIGNED":
            etf_st, etf_ev = "WARN", f"매크로 {macro_signal} · 추세 {trend_state}"
        else:
            etf_st, etf_ev = "OK", f"매크로 {macro_signal} · 추세 {trend_state}"
        rules.append(
            {
                "condition_type": "ETF_TREND_MACRO",
                "metric_name": "매크로·추세 레짐",
                "trigger_rule": "매크로 BLOCK 전환 + 이동평균 역배열(REVERSE_ALIGNED) 동시 발생 시 비중 축소·보류 검토",
                "current_status": etf_st,
                "current_evidence": etf_ev,
                "mode": "PROPOSAL_ONLY",
            }
        )

        # 2) 실수급·추세 붕괴
        if flow_source == "UNAVAILABLE":
            fl_st, fl_ev = "DATA_NEEDED", "ETF 실수급 데이터 미확보"
        elif stock_dual_sell and trend_state == "REVERSE_ALIGNED":
            fl_st, fl_ev = "TRIGGERED", "역배열 + 외인·기관 5일 동반 순매도"
        elif stock_dual_sell or slope_warning:
            fl_st, fl_ev = "WARN", "실수급 동반 매도 또는 가짜 반등(slope_warning) 감지"
        else:
            fl_st = "OK"
            fl_ev = f"{flow_source} · 외인 {int(round(stock_foreign_5d_net)):+,}주 / 기관 {int(round(stock_inst_5d_net)):+,}주" if (stock_foreign_5d_net is not None and stock_inst_5d_net is not None) else f"{flow_source} 정상"
        rules.append(
            {
                "condition_type": "FLOW_TREND_BREAK",
                "metric_name": "실수급·기울기 구조",
                "trigger_rule": "실수급(STOCK_LEVEL) 외인·기관 5일 동반 순매도 + 역배열/기울기 훼손 시 청산·축소 검토",
                "current_status": fl_st,
                "current_evidence": fl_ev,
                "mode": "PROPOSAL_ONLY",
            }
        )

        # 3) 변동성·뉴스 과열 방어
        n_stale = not isinstance(news_row, dict) or bool(news_row.get("stale", True))
        n_cnt = int((news_row or {}).get("news_count") or 0)
        neg_cnt = int((news_row or {}).get("neg_count") or 0)
        neg_ratio = (neg_cnt / n_cnt) if n_cnt > 0 else 0.0
        if sigma_daily_pct is None and n_stale:
            vn_st, vn_ev = "DATA_NEEDED", "실측 변동성·뉴스 스냅샷 미확보"
        elif (sigma_daily_pct is not None and sigma_daily_pct >= HIGH_VOL_DAILY_SIGMA_PCT) and (not n_stale and n_cnt >= 3 and neg_ratio >= NEWS_NEG_RATIO_WARN):
            vn_st, vn_ev = "TRIGGERED", f"일σ {sigma_daily_pct:.2f}% + 부정 뉴스 {neg_ratio * 100:.0f}%"
        elif (sigma_daily_pct is not None and sigma_daily_pct >= HIGH_VOL_DAILY_SIGMA_PCT) or (not n_stale and n_cnt >= 3 and neg_ratio >= NEWS_NEG_RATIO_WARN):
            vn_st = "WARN"
            vn_ev = f"일σ {sigma_daily_pct:.2f}% · 부정 뉴스 {neg_cnt}/{n_cnt}건" if sigma_daily_pct is not None else f"부정 뉴스 {neg_cnt}/{n_cnt}건"
        else:
            vn_st = "OK"
            vn_ev = f"일σ {sigma_daily_pct:.2f}% · 부정 뉴스 {neg_cnt}/{n_cnt}건" if sigma_daily_pct is not None else f"부정 뉴스 {neg_cnt}/{n_cnt}건"
        rules.append(
            {
                "condition_type": "VOLATILITY_NEWS_GUARD",
                "metric_name": "변동성·테마 뉴스 방어",
                "trigger_rule": "실측 일 변동성 σ ≥ 3.2% + 부정 뉴스 비중 ≥ 35% 동시 발생 시 비중 축소 검토",
                "current_status": vn_st,
                "current_evidence": vn_ev,
                "mode": "PROPOSAL_ONLY",
            }
        )
        return rules[:3]

    # --- 개별 주식 (EQUITY): 실적/적정가 · 희석 공시 · 수급붕괴/재무안전판 (최대 3개) ---
    fundamentals = val_row.get("fundamentals") if isinstance(val_row.get("fundamentals"), dict) else {}
    rev_trend = str(fundamentals.get("revision_trend") or "").strip().upper()

    # 1) 1층 적정주가·실적 리비전 훼손
    if has_hf_warn or has_ext_gap or rev_trend == "DOWN":
        v_st = "TRIGGERED"
        v_parts = []
        if has_hf_warn:
            v_parts.append("HARD_FILTER_WARN")
        if has_ext_gap and t1_upside is not None:
            v_parts.append(f"EXTREME_GAP({t1_upside:+.1f}%)")
        if rev_trend == "DOWN":
            v_parts.append("리비전 DOWN")
        v_ev = " · ".join(v_parts) or "기준 훼손 감지"
    elif t1_upside is None:
        v_st, v_ev = "DATA_NEEDED", "1층 선행 적정가 결측"
    elif t1_upside <= 0.0 or has_turnaround:
        v_st = "WARN"
        v_ev = f"1층 괴리 {t1_upside:+.1f}% · 리비전 {rev_trend or 'FLAT'}"
    else:
        v_st = "OK"
        v_ev = f"1층 괴리 {t1_upside:+.1f}% · 리비전 {rev_trend or 'FLAT'}"

    rules.append(
        {
            "condition_type": "VALUATION_THESIS",
            "metric_name": "선행 1층 적정가 · 실적 리비전",
            "trigger_rule": "실적 리비전 DOWN 전환 또는 1층 괴리율 ≤ -60%(EXTREME_GAP) · 하드필터 경고 시 재검증/매도 검토",
            "current_status": v_st,
            "current_evidence": v_ev,
            "mode": "PROPOSAL_ONLY",
        }
    )

    # 2) 희석 공시 누적 (CB/BW·유상증자 >= 10%)
    dart_src = str((dart_event_row or {}).get("source") or "UNAVAILABLE").upper()
    dart_stale = bool((dart_event_row or {}).get("stale_fallback", True))
    if cb_bw_dilution_pct is not None and cb_bw_dilution_pct >= DILUTION_RISK_THRESHOLD_PCT:
        d_st, d_ev = "TRIGGERED", f"누적 희석률 {cb_bw_dilution_pct:.1f}% ≥ {DILUTION_RISK_THRESHOLD_PCT:.0f}%"
    elif cb_bw_dilution_pct is not None and cb_bw_dilution_pct >= BEAR_DILUTION_WARN_PCT:
        d_st, d_ev = "WARN", f"누적 희석률 {cb_bw_dilution_pct:.1f}% (경계 ≥ 5%)"
    elif dart_src != "OPENDART_LIVE" and dart_stale and cb_bw_dilution_pct is None:
        d_st, d_ev = "DATA_NEEDED", f"DART 공시 미조회({dart_src})"
    else:
        d_st, d_ev = "OK", f"최근 90일 유의미 희석 공시 없음 ({dart_src})"

    rules.append(
        {
            "condition_type": "DILUTION_DISCLOSURE",
            "metric_name": "DART 희석 공시 누적 (CB/BW·유증)",
            "trigger_rule": "최근 90일 CB/BW·유상증자 합산 희석률 ≥ 10.0% 공시 시 투자 논리 훼손 재검증",
            "current_status": d_st,
            "current_evidence": d_ev,
            "mode": "PROPOSAL_ONLY",
        }
    )

    # 3) 재무 안전판 vs 수급·추세 붕괴 (재무 결측/이상 시 또는 수급 붕괴 시 우선 노출)
    if debt_ratio is not None or interest_coverage is not None:
        fin_trig = (debt_ratio is not None and debt_ratio >= 200.0) or (interest_coverage is not None and interest_coverage < 1.5)
        fin_warn = (debt_ratio is not None and debt_ratio >= 150.0) or (interest_coverage is not None and interest_coverage < 3.0)
        f_st = "TRIGGERED" if fin_trig else ("WARN" if fin_warn else "OK")
        f_ev = f"부채비율 {debt_ratio:.1f}%" if debt_ratio is not None else ""
        if interest_coverage is not None:
            f_ev = (f"{f_ev} · " if f_ev else "") + f"이자보상배율 {interest_coverage:.2f}x"
        rules.append(
            {
                "condition_type": "FINANCIAL_SAFETY",
                "metric_name": "재무 안전판 (부채비율·이자보상배율)",
                "trigger_rule": "부채비율 ≥ 200% 또는 이자보상배율 < 1.5x 하락 시 펀더멘털 훼손 매도 검토",
                "current_status": f_st,
                "current_evidence": f_ev,
                "mode": "PROPOSAL_ONLY",
            }
        )
    elif trend_state == "REVERSE_ALIGNED" or stock_dual_sell or slope_warning:
        if trend_state == "REVERSE_ALIGNED" and stock_dual_sell:
            ft_st, ft_ev = "TRIGGERED", "역배열 + 외인·기관 5일 동반 순매도"
        else:
            ft_st = "WARN"
            ft_ev = f"추세 {trend_state}" + (" · 동반 순매도" if stock_dual_sell else (" · 기울기 경고" if slope_warning else ""))
        rules.append(
            {
                "condition_type": "FLOW_TREND_BREAK",
                "metric_name": "수급·추세 구조 붕괴",
                "trigger_rule": "이동평균 역배열(REVERSE_ALIGNED) + 실수급 외인·기관 5일 동반 순매도 시 축소·청산 검토",
                "current_status": ft_st,
                "current_evidence": ft_ev,
                "mode": "PROPOSAL_ONLY",
            }
        )
    else:
        rules.append(
            {
                "condition_type": "FINANCIAL_SAFETY",
                "metric_name": "재무 안전판 (부채비율·이자보상배율)",
                "trigger_rule": "부채비율 ≥ 200% 또는 이자보상배율 < 1.5x 하락 시 펀더멘털 훼손 매도 검토",
                "current_status": "DATA_NEEDED",
                "current_evidence": "부채비율·이자보상배율 원천 스냅샷 결측",
                "mode": "PROPOSAL_ONLY",
            }
        )

    return rules[:3]


def _evaluate_single_risk(
    val_row: dict,
    flow_row: dict | None,
    macro_signal: str,
    sector_share_pct: float,
    dart_event_row: dict | None = None,
    news_row: dict | None = None,
    learned_weight_row: dict | None = None,
) -> dict:
    macro_cfg = MACRO_RULES[macro_signal]
    policy = CONCENTRATION_POLICY_DRAFT["by_macro"].get(macro_signal, CONCENTRATION_POLICY_DRAFT["by_macro"]["REDUCE"])
    max_sec_cap = float(policy["max_single_sector_pct"])
    max_stk_cap = float(policy["max_single_stock_pct"])

    is_etf = _is_etf_row(val_row)
    tags = list(val_row.get("anomaly_tags") or [])
    risk_tags = [t for t in tags if t != "ETF_ASSET"]
    t1 = val_row.get("tier1_current") or {}
    raw_upside = t1.get("upside_pct")
    t1_upside: float | None = None
    if raw_upside is not None and raw_upside != "":
        try:
            v_up = float(raw_upside)
            if not (math.isnan(v_up) or math.isinf(v_up)):
                t1_upside = v_up
        except Exception:
            t1_upside = None
    t1_fair = int(t1.get("fair_value") or 0)
    t2_proj = val_row.get("tier2_projection") or {}
    t2_3y_exp = (t2_proj.get("3Y") or {}).get("explosive")
    t2_detail = t2_proj.get("explosive_3y_detail") or {}
    raw_conf = t2_detail.get("confidence_score")
    valuation_confidence: float | None = None
    if raw_conf is not None and raw_conf != "":
        try:
            v_conf = float(raw_conf)
            if not (math.isnan(v_conf) or math.isinf(v_conf)):
                valuation_confidence = v_conf
        except Exception:
            valuation_confidence = None
    price = int(val_row.get("current_price") or 0)

    has_hf_warn = "HARD_FILTER_WARN" in risk_tags
    has_ext_gap = "EXTREME_GAP" in risk_tags
    has_turnaround = "TURNAROUND_CHECK" in risk_tags
    has_estimated = "DATA_ESTIMATED" in risk_tags

    flow_score = int((flow_row or {}).get("flow_score") or 50)
    flow_grade = (flow_row or {}).get("flow_grade") or "NO_DRIVER_FLOW"
    flow_source = (flow_row or {}).get("flow_source") or "UNAVAILABLE"
    stock_flow = (flow_row or {}).get("stock_flow") or {}
    stock_foreign_5d_net = _to_float_or_none(stock_flow.get("stock_foreign_5d_net"))
    stock_inst_5d_net = _to_float_or_none(stock_flow.get("stock_inst_5d_net"))
    stock_dual_sell = bool(
        flow_source == "STOCK_LEVEL"
        and stock_foreign_5d_net is not None
        and stock_inst_5d_net is not None
        and stock_foreign_5d_net < 0
        and stock_inst_5d_net < 0
    )

    flow_tech = (flow_row or {}).get("technical") or {}
    trend_state = flow_tech.get("trend_alignment_state") or "MA_DATA_UNAVAILABLE"
    ma_stale_fallback = bool(flow_tech.get("ma_stale_fallback"))
    accumulation_flag = bool((flow_row or {}).get("accumulation_flag") or flow_tech.get("accumulation_flag"))
    accumulation_score = (
        (flow_row or {}).get("accumulation_score")
        if (flow_row or {}).get("accumulation_score") is not None
        else flow_tech.get("accumulation_score")
    )
    raw_disp20 = flow_tech.get("disparity_20d_pct")
    disp20_val = _to_float_or_none(raw_disp20)
    overextended_flag = bool(
        flow_tech.get("overextended_flag")
        or (disp20_val is not None and disp20_val > OVEREXTENDED_DISP20_PCT)
    )

    # Phase 2/4 옵셔널 리스크/일정/DART 공시 이벤트 필드 (결측 시 None 유지, 경고 미발동)
    risk_meta = val_row.get("risk_events") if isinstance(val_row.get("risk_events"), dict) else {}
    dart_ev = dart_event_row if isinstance(dart_event_row, dict) else (
        val_row.get("dart_events") if isinstance(val_row.get("dart_events"), dict) else {}
    )
    cb_bw_dilution_pct = _to_float_or_none(
        val_row.get("cb_bw_dilution_pct")
        if val_row.get("cb_bw_dilution_pct") is not None
        else risk_meta.get("cb_bw_dilution_pct")
    )
    # Phase 4: 종목에 cb_bw_dilution_pct가 없으면 DART 공시 스냅샷 값 자동 주입
    if cb_bw_dilution_pct is None:
        snap_dil = _to_float_or_none(dart_ev.get("cb_bw_dilution_pct"))
        if snap_dil is not None and snap_dil > 0:
            cb_bw_dilution_pct = round(snap_dil, 2)

    share_cancel_pct = _to_float_or_none(dart_ev.get("share_cancel_pct"))
    net_share_change_pct = _to_float_or_none(dart_ev.get("net_share_change_pct"))
    dart_material_events = [
        ev for ev in (dart_ev.get("material_events") or [])
        if isinstance(ev, dict) and ev.get("material", True)
    ]

    # 유의미한 자사주 소각(>= 0.5%) 분류: 신규 취득 후 소각 vs 기취득 자기주식 소각
    new_buyback_cancel_pct = _to_float_or_none(dart_ev.get("new_buyback_cancel_pct"))
    existing_treasury_cancel_pct = _to_float_or_none(dart_ev.get("existing_treasury_cancel_pct"))
    if new_buyback_cancel_pct is None and existing_treasury_cancel_pct is None and dart_material_events:
        nb_sum = 0.0
        ex_sum = 0.0
        for ev in dart_material_events:
            if ev.get("event_type") != "SHARE_CANCEL":
                continue
            pct_v = _to_float_or_none(ev.get("abs_impact_pct"))
            if pct_v is None:
                raw_imp = _to_float_or_none(ev.get("impact_pct"))
                pct_v = abs(raw_imp) if raw_imp is not None else None
            if pct_v is None or pct_v < MATERIAL_SHARE_CANCEL_THRESHOLD_PCT:
                continue
            if ev.get("is_existing_treasury") is False:
                nb_sum += pct_v
            elif ev.get("is_existing_treasury") is True:
                ex_sum += pct_v
        if nb_sum > 0:
            new_buyback_cancel_pct = round(nb_sum, 2)
        if ex_sum > 0:
            existing_treasury_cancel_pct = round(ex_sum, 2)

    has_material_share_cancel = bool(
        share_cancel_pct is not None and share_cancel_pct >= MATERIAL_SHARE_CANCEL_THRESHOLD_PCT
    )
    adjusted_eps_factor: float | None = None
    adjusted_fair_value_hint: int | None = None
    dart_event_hint: dict | None = None

    if has_material_share_cancel:
        if "SHARE_CANCEL_EVENT" not in tags:
            tags.append("SHARE_CANCEL_EVENT")
        if new_buyback_cancel_pct is not None and 0.0 < new_buyback_cancel_pct < 90.0:
            adjusted_eps_factor = round(1.0 / (1.0 - (new_buyback_cancel_pct / 100.0)), 4)
            if not is_etf and t1_fair > 0:
                adjusted_fair_value_hint = int(round((t1_fair * adjusted_eps_factor) / 10.0) * 10)
            note = (
                f"신규 취득 후 소각 {new_buyback_cancel_pct:.2f}% 반영 참고 "
                f"(EPS 보정배수 {adjusted_eps_factor:.4f}x · PROPOSAL_ONLY)"
            )
        elif existing_treasury_cancel_pct is not None and existing_treasury_cancel_pct > 0:
            note = "기취득 자사주 소각 (유통주식수 변화 제한 · 과대 보정 금지)"
        else:
            note = f"주식소각 {share_cancel_pct:.2f}% 공시 감지 (취득방식 확인 필요 · 보정 미적용)"
        dart_event_hint = {
            "mode": "PROPOSAL_ONLY",
            "auto_execute": False,
            "share_cancel_pct": round(share_cancel_pct, 2),
            "new_buyback_cancel_pct": new_buyback_cancel_pct,
            "existing_treasury_cancel_pct": existing_treasury_cancel_pct,
            "adjusted_eps_factor": adjusted_eps_factor,
            "adjusted_fair_value_hint": adjusted_fair_value_hint,
            "note": note,
        }

    debt_ratio = _to_float_or_none(
        val_row.get("debt_ratio") if val_row.get("debt_ratio") is not None else risk_meta.get("debt_ratio")
    )
    interest_coverage = _to_float_or_none(
        val_row.get("interest_coverage")
        if val_row.get("interest_coverage") is not None
        else risk_meta.get("interest_coverage")
    )
    next_earnings_dday = _to_int_or_none(
        val_row.get("next_earnings_dday")
        if val_row.get("next_earnings_dday") is not None
        else risk_meta.get("next_earnings_dday")
    )

    earnings_soon = bool(next_earnings_dday is not None and 0 <= next_earnings_dday <= EARNINGS_SOON_MAX_DDAY)
    dilution_warn = bool(cb_bw_dilution_pct is not None and cb_bw_dilution_pct >= DILUTION_RISK_THRESHOLD_PCT)
    if earnings_soon and "EARNINGS_SOON" not in tags:
        tags.append("EARNINGS_SOON")
    if dilution_warn and "DILUTION_RISK" not in tags:
        tags.append("DILUTION_RISK")

    # 손절가·손익비 제안 (PROPOSAL_ONLY · 자동 주문 금지)
    ma20_p = _to_float_or_none(flow_tech.get("ma20_price"))
    ma60_p = _to_float_or_none(flow_tech.get("ma60_price"))
    suggested_stop_loss_price: int | None = None
    stop_loss_basis: str | None = None
    if price > 0:
        support_candidates: list[tuple[float, str]] = []
        for ma_v, lbl in ((ma60_p, "MA60_SUPPORT"), (ma20_p, "MA20_SUPPORT")):
            if ma_v is not None and 0 < ma_v < price:
                drop_pct = (price - ma_v) / price
                if 0.02 <= drop_pct <= 0.12:
                    support_candidates.append((ma_v * 0.99, lbl))
        if support_candidates:
            # 현재가에 가장 가까운 유효 지지선 선택
            support_candidates.sort(key=lambda item: -item[0])
            raw_sl, stop_loss_basis = support_candidates[0]
        else:
            raw_sl = price * (1.0 - DEFAULT_STOP_LOSS_PCT)
            stop_loss_basis = "DEFAULT_MINUS_7PCT"
        suggested_stop_loss_price = max(10, int(round(raw_sl / 10.0) * 10))
        if suggested_stop_loss_price >= price:
            suggested_stop_loss_price = max(10, int(round((price * (1.0 - DEFAULT_STOP_LOSS_PCT)) / 10.0) * 10))
            stop_loss_basis = "DEFAULT_MINUS_7PCT"

    risk_reward_ratio: float | None = None
    if not is_etf and price > 0 and t1_fair > 0 and suggested_stop_loss_price is not None and price > suggested_stop_loss_price:
        risk_reward_ratio = round((t1_fair - price) / (price - suggested_stop_loss_price), 2)

    if risk_reward_ratio is None:
        risk_reward_label = "UNAVAILABLE"
    elif risk_reward_ratio < 0:
        risk_reward_label = "OVERVALUED_NA"
    else:
        risk_reward_label = "VALID"

    # 리스크 점수(0~100, 높을수록 고위험)
    risk_score = 18 if is_etf else 20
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
    if not is_etf and sector_share_pct > max_sec_cap:
        risk_score += 10
    if flow_grade == "WEAK_OUTFLOW":
        risk_score += 10
    elif flow_grade == "STRONG_INFLOW":
        risk_score -= 6
    if stock_dual_sell:
        risk_score += 12
    if earnings_soon:
        risk_score += 6
    if dilution_warn:
        risk_score += 12
    if trend_state == "REVERSE_ALIGNED":
        risk_score += 8
    elif not ma_stale_fallback and trend_state in ("ALIGNED_UP", "ALIGNED_UP_EARLY", "REVERSAL_TO_ALIGNED"):
        risk_score -= 4
    risk_score = max(5, min(99, risk_score))

    if risk_score >= 75:
        risk_level = "CRITICAL"
    elif risk_score >= 55:
        risk_level = "HIGH"
    elif risk_score >= 35:
        risk_level = "MEDIUM"
    else:
        risk_level = "LOW"

    # 행동 권고 판정: 보류 / 재검증 / 분할 검토 / 관찰 (제안 전용, 자동 주문 없음)
    reasons: list[str] = []
    if is_etf:
        if macro_signal == "BLOCK":
            action_code, action_label = "HOLD_OFF", "보류"
            reasons.append("ETF 분산바스켓이나 매크로 브레이크(보류) 작동 — 신규 진입 대기")
        elif overextended_flag:
            action_code, action_label = "WATCH", "관찰"
            reasons.append("추격 금지 · 눌림목 대기 (ETF 단기 이격 과열)")
        elif trend_state in ("ALIGNED_UP", "ALIGNED_UP_EARLY", "REVERSAL_TO_ALIGNED") and flow_score >= 55:
            action_code, action_label = "STAGED_REVIEW", "분할 검토"
            reasons.append(
                f"ETF(섹터 분리 집계) · 추세 양호({trend_state}) + 전력망 수급({flow_score}점) — 단일 종목 상한 {max_stk_cap:.0f}% 이내 분할 검토"
            )
        else:
            action_code, action_label = "WATCH", "관찰"
            reasons.append(f"ETF(섹터 분리 집계) · 추세/수급({trend_state}, flow {flow_score}점) 확인 구간 — 관찰")
    elif has_hf_warn:
        action_code, action_label = "HOLD_OFF", "보류"
        reasons.append("HARD_FILTER_WARN(적자·재무이상치) 감지 — 펀더멘털 정상화 전 신규 진입 보류")
    elif t1_upside is None:
        action_code, action_label = "REVERIFY", "재검증"
        reasons.append("적정주가 산출 데이터 부족 — 1층 괴리율 결측으로 재검증 필요")
    elif has_ext_gap and has_turnaround:
        action_code, action_label = "REVERIFY", "재검증"
        reasons.append(
            f"1층 괴리율 극단치({t1_upside:+.1f}%) + 2층 3Y 턴어라운드 괴리 동시 발생 — 실적 추정치 재검증 필요"
        )
    elif has_ext_gap or has_turnaround or has_estimated:
        action_code, action_label = "REVERIFY", "재검증"
        reasons.append(f"이상치 태그({', '.join(risk_tags)}) 확인 — 재무·컨센서스 전제 재검증 필요")
    elif macro_signal == "BLOCK":
        action_code, action_label = "HOLD_OFF", "보류"
        reasons.append("매크로 브레이크(보류) 작동 — 신규 매수 보류 및 신호등 전환 대기")
    elif t1_upside > 0 and overextended_flag:
        action_code, action_label = "WATCH", "관찰"
        reasons.append(
            f"추격 금지 · 눌림목 대기 (1층 저평가 {t1_upside:+.1f}%이나 단기 이격 과열 감지)"
        )
    elif t1_upside > 0:
        action_code, action_label = "STAGED_REVIEW", "분할 검토"
        if macro_signal == "REDUCE":
            reasons.append(
                f"이상치 없음 + 1층 저평가({t1_upside:+.1f}%) — REDUCE 규칙 초안(단일 종목 상한 {max_stk_cap:.0f}%) 내 분할 검토"
            )
        else:
            reasons.append(f"이상치 없음 + 1층 저평가({t1_upside:+.1f}%) — 계획 비중 내 분할 검토")
    else:
        action_code, action_label = "WATCH", "관찰"
        reasons.append(f"이상치 없으나 1층 고평가 구간({t1_upside:+.1f}%) — 눌림목·실적 상향 확인까지 관찰")

    if not is_etf and sector_share_pct > max_sec_cap:
        sec_lbl = SECTOR_LABELS.get(val_row.get("screener_sector") or "other", "동일섹터")
        reasons.append(
            f"[PROP-MACRO-CONCENTRATION 제안] {sec_lbl} 편중({sector_share_pct:.0f}% > {macro_signal} 상한 {max_sec_cap:.0f}%) — 동일 섹터 합산 비중 조정 검토"
        )
    if flow_grade == "WEAK_OUTFLOW":
        reasons.append(f"소속 드라이버 수급 약세(flow {flow_score}점)")
    elif trend_state == "REVERSE_ALIGNED":
        reasons.append("20일·60일 이동평균 역배열 구간 — 추세 전환 확인 병행")
    if stock_dual_sell:
        reasons.append("종목 실수급(STOCK_LEVEL) 외인·기관 동반 순매도 감지 — 리스크 가산")
    if accumulation_flag and not (has_hf_warn or has_ext_gap or has_turnaround) and (is_etf or (t1_upside is not None and t1_upside > 0)):
        reasons.append(
            f"매집 신호 동반 (accumulation_score {accumulation_score})"
            if accumulation_score is not None
            else "매집 신호 동반"
        )
    if earnings_soon:
        reasons.append(f"EARNINGS_SOON: 실적 발표 D-{next_earnings_dday} 임박 — 단기 변동성 주의")
    if dilution_warn:
        reasons.append(f"DILUTION_RISK: CB/BW 희석 우려({cb_bw_dilution_pct:.1f}% ≥ {DILUTION_RISK_THRESHOLD_PCT:.0f}%) 경고")
    if has_material_share_cancel and dart_event_hint is not None:
        if adjusted_eps_factor is not None:
            fv_txt = f" · 참고 적정가 {adjusted_fair_value_hint:,}원" if adjusted_fair_value_hint else ""
            reasons.append(
                f"SHARE_CANCEL_EVENT: 신규 취득 소각 {new_buyback_cancel_pct:.2f}% "
                f"(EPS 보정배수 {adjusted_eps_factor:.4f}x{fv_txt} · PROPOSAL_ONLY)"
            )
        else:
            reasons.append(f"SHARE_CANCEL_EVENT: {dart_event_hint['note']}")
    if risk_reward_ratio is not None and risk_reward_ratio < MIN_RISK_REWARD_RATIO:
        reasons.append(
            f"손익비 열위 경고 (R:R {risk_reward_ratio:.2f} < {MIN_RISK_REWARD_RATIO:.1f}, 제안 손절가 {suggested_stop_loss_price:,}원 · PROPOSAL_ONLY)"
        )

    # 권고 최대 비중(%) 계산 — REDUCE 단일 종목 상한(20%) 준수 + 섹터 초과 시 보수적 축소
    if action_code == "HOLD_OFF":
        weight_cap = 0.0
    elif action_code == "REVERIFY":
        weight_cap = round(min(5.0, max_stk_cap * 0.25), 1)
    elif action_code == "WATCH":
        weight_cap = round(min(10.0, max_stk_cap * 0.5), 1)
    else:
        base_cap = min(max_stk_cap, macro_cfg["base_max_weight_pct"])
        if not is_etf and sector_share_pct > max_sec_cap:
            # 섹터 상한 35% 초과 시 해당 섹터 개별 종목 권고 상한 보수적 조정 (예: 17.5%)
            base_cap = min(base_cap, round(max_sec_cap / 2.0, 1))
        weight_cap = round(base_cap, 1)

    # ma_stale_fallback == True 또는 valuation_confidence < 60 시 최대 10.0% 캡 적용
    low_conf_capped = bool(
        ma_stale_fallback
        or (valuation_confidence is not None and valuation_confidence < LOW_CONFIDENCE_THRESHOLD)
    )
    if low_conf_capped and weight_cap > LOW_CONFIDENCE_WEIGHT_CAP_PCT:
        weight_cap = LOW_CONFIDENCE_WEIGHT_CAP_PCT
        cap_parts = []
        if ma_stale_fallback:
            cap_parts.append("일봉 MA 폴백(stale)")
        if valuation_confidence is not None and valuation_confidence < LOW_CONFIDENCE_THRESHOLD:
            cap_parts.append(f"신뢰도 {valuation_confidence:.0f}점 < 60")
        reasons.append(f"데이터 신뢰도 보수 캡({' · '.join(cap_parts)}) — 권고 비중 최대 {LOW_CONFIDENCE_WEIGHT_CAP_PCT:.1f}% 제한")

    # BLOCK / HOLD_OFF 시 신규 진입 상한(new_entry_cap_pct)과 기존 보유 방어 상한(existing_hold_max_pct) 분리
    if risk_level == "CRITICAL" or has_hf_warn:
        defensive_hold_cap = 5.0
    elif risk_level == "HIGH":
        defensive_hold_cap = 10.0
    else:
        defensive_hold_cap = 15.0

    if macro_signal == "BLOCK" or action_code == "HOLD_OFF":
        new_entry_cap_pct = 0.0
        existing_hold_max_pct = defensive_hold_cap
    else:
        new_entry_cap_pct = weight_cap
        existing_hold_max_pct = round(max(weight_cap, defensive_hold_cap), 1)

    slope_warning = bool((flow_row or {}).get("slope_warning") or flow_tech.get("slope_warning"))
    sigma_daily_pct = _to_float_or_none((learned_weight_row or {}).get("sigma_daily_pct"))
    resolved_sector_label = (
        SECTOR_LABELS["etf"]
        if is_etf
        else SECTOR_LABELS.get(val_row.get("screener_sector") or "other", "기타")
    )
    bear_case_reasons = _build_bear_case_reasons(
        is_etf=is_etf,
        price=price,
        t1_fair=t1_fair,
        t1_upside=t1_upside,
        has_hf_warn=has_hf_warn,
        has_ext_gap=has_ext_gap,
        has_turnaround=has_turnaround,
        action_code=action_code,
        risk_tags=risk_tags,
        sector_label=resolved_sector_label,
        sector_share_pct=sector_share_pct,
        max_sec_cap=max_sec_cap,
        macro_signal=macro_signal,
        flow_source=flow_source,
        stock_foreign_5d_net=stock_foreign_5d_net,
        stock_inst_5d_net=stock_inst_5d_net,
        stock_dual_sell=stock_dual_sell,
        slope_warning=slope_warning,
        overextended_flag=overextended_flag,
        disp20_val=disp20_val,
        trend_state=trend_state,
        cb_bw_dilution_pct=cb_bw_dilution_pct,
        earnings_soon=earnings_soon,
        next_earnings_dday=next_earnings_dday,
        sigma_daily_pct=sigma_daily_pct,
        news_row=news_row,
    )
    thesis_break_exit_rules = _build_thesis_break_exit_rules(
        is_etf=is_etf,
        val_row=val_row,
        t1_upside=t1_upside,
        has_hf_warn=has_hf_warn,
        has_ext_gap=has_ext_gap,
        has_turnaround=has_turnaround,
        macro_signal=macro_signal,
        flow_source=flow_source,
        stock_foreign_5d_net=stock_foreign_5d_net,
        stock_inst_5d_net=stock_inst_5d_net,
        stock_dual_sell=stock_dual_sell,
        slope_warning=slope_warning,
        trend_state=trend_state,
        cb_bw_dilution_pct=cb_bw_dilution_pct,
        dart_event_row=dart_ev,
        debt_ratio=debt_ratio,
        interest_coverage=interest_coverage,
        sigma_daily_pct=sigma_daily_pct,
        news_row=news_row,
    )

    return {
        "ticker": val_row["ticker"],
        "name": val_row["name"],
        "market": val_row.get("market") or "KOSPI",
        "asset_type": "ETF" if is_etf else "EQUITY",
        "is_etf": is_etf,
        "screener_sector": "etf" if is_etf else (val_row.get("screener_sector") or "other"),
        "sector_label": resolved_sector_label,
        "current_price": price,
        "tier1_fair_value": t1_fair,
        "tier1_upside_pct": t1_upside,
        "tier2_3y_explosive": t2_3y_exp,
        "anomaly_tags": tags,
        "flow_source": flow_source,
        "flow_score": flow_score,
        "flow_grade": flow_grade,
        "accumulation_flag": accumulation_flag,
        "accumulation_score": accumulation_score,
        "trend_alignment_state": trend_state,
        "ma_stale_fallback": ma_stale_fallback,
        "overextended_flag": overextended_flag,
        "valuation_confidence_score": valuation_confidence,
        "cb_bw_dilution_pct": cb_bw_dilution_pct,
        "share_cancel_pct": share_cancel_pct,
        "net_share_change_pct": net_share_change_pct,
        "adjusted_eps_factor": adjusted_eps_factor,
        "adjusted_fair_value_hint": adjusted_fair_value_hint,
        "dart_event_hint": dart_event_hint,
        "debt_ratio": debt_ratio,
        "interest_coverage": interest_coverage,
        "next_earnings_dday": next_earnings_dday,
        "suggested_stop_loss_price": suggested_stop_loss_price,
        "stop_loss_basis": stop_loss_basis,
        "risk_reward_ratio": risk_reward_ratio,
        "risk_reward_label": risk_reward_label,
        "risk_score": risk_score,
        "risk_level": risk_level,
        "action_code": action_code,
        "action_label": action_label,
        "suggested_weight_cap_pct": weight_cap,
        "new_entry_cap_pct": new_entry_cap_pct,
        "existing_hold_max_pct": existing_hold_max_pct,
        "single_stock_limit_pct": max_stk_cap,
        "reasons": reasons,
        "bear_case_reasons": bear_case_reasons,
        "thesis_break_exit_rules": thesis_break_exit_rules,
    }


def _build_rebalance_priority_hints(
    concentration: dict,
    recommendations: list[dict],
    macro_signal: str,
) -> list[dict]:
    """
    PROP-MACRO-CONCENTRATION (제안 전용):
    초과 섹터(예: REDUCE 상한 35% 초과 반도체 40%) 내에서
    1층 저평가·관찰 유지 우선 후보 vs 1층 고평가·역배열 축소 검토 우선 후보를 산출.
    (실제 자동 매도·리밸런싱 실행 절대 금지)
    """
    hints: list[dict] = []
    rec_by_tk = {_pad_ticker(r["ticker"]): r for r in recommendations}

    for sec in concentration.get("sector_distribution") or []:
        if sec.get("asset_class") == "ETF_SEPARATED" or not sec.get("limit_breached"):
            continue
        members = [rec_by_tk[tk] for tk in (sec.get("tickers") or []) if tk in rec_by_tk]
        if len(members) < 2:
            continue

        # 유지/관찰 우선(1층 상승여력 높고, 리스크 낮고, 추세 양호할수록 상위; 결측치는 최하위)
        ranked = sorted(
            members,
            key=lambda m: (
                1 if m.get("tier1_upside_pct") is None else 0,
                -float(m.get("tier1_upside_pct") if m.get("tier1_upside_pct") is not None else -999.0),
                1 if m.get("trend_alignment_state") == "REVERSE_ALIGNED" else 0,
                int(m.get("risk_score") or 50),
            ),
        )
        hold_candidates = []
        trim_candidates = []
        for idx, m in enumerate(ranked):
            raw_up = m.get("tier1_upside_pct")
            up = float(raw_up) if raw_up is not None else None
            tr = str(m.get("trend_alignment_state") or "")
            entry = {
                "ticker": m["ticker"],
                "name": m["name"],
                "tier1_upside_pct": up,
                "trend_alignment_state": tr,
                "action_label": m.get("action_label"),
                "suggested_weight_cap_pct": m.get("suggested_weight_cap_pct"),
            }
            if up is not None and up > 0 and idx == 0:
                entry["role_hint"] = "1층 저평가·유지/관찰 우선 후보"
                hold_candidates.append(entry)
            elif up is None or up <= 0 or tr == "REVERSE_ALIGNED":
                entry["role_hint"] = (
                    "적정주가 결측·재검증 우선 후보"
                    if up is None
                    else (
                        "1층 고평가·역배열 축소 검토 우선 후보"
                        if (up <= 0 and tr == "REVERSE_ALIGNED")
                        else "상대 매력 열위·축소 검토 후보"
                    )
                )
                trim_candidates.append(entry)
            else:
                entry["role_hint"] = "유지·관찰 후보"
                hold_candidates.append(entry)

        # 만약 전원 동등 분류로 한쪽이 비면 상대 순위 기준 최상위=유지, 최하위=축소검토로 보완
        if not hold_candidates and ranked:
            top = ranked[0]
            hold_candidates.append(
                {
                    "ticker": top["ticker"],
                    "name": top["name"],
                    "tier1_upside_pct": top.get("tier1_upside_pct"),
                    "trend_alignment_state": top.get("trend_alignment_state"),
                    "action_label": top.get("action_label"),
                    "suggested_weight_cap_pct": top.get("suggested_weight_cap_pct"),
                    "role_hint": "상대 우선 유지/관찰 후보",
                }
            )
        if not trim_candidates and len(ranked) >= 2:
            tail = ranked[-1]
            trim_candidates.append(
                {
                    "ticker": tail["ticker"],
                    "name": tail["name"],
                    "tier1_upside_pct": tail.get("tier1_upside_pct"),
                    "trend_alignment_state": tail.get("trend_alignment_state"),
                    "action_label": tail.get("action_label"),
                    "suggested_weight_cap_pct": tail.get("suggested_weight_cap_pct"),
                    "role_hint": "상대 우선 축소 검토 후보",
                }
            )

        def _fmt_up(u):
            return f"{float(u):+.1f}%" if u is not None else "N/A"

        hold_names = ", ".join(f"{x['name']}({_fmt_up(x['tier1_upside_pct'])})" for x in hold_candidates)
        trim_names = ", ".join(
            f"{x['name']}({_fmt_up(x['tier1_upside_pct'])}·{x['trend_alignment_state']})" for x in trim_candidates
        )
        excess = round(float(sec.get("share_pct") or 0.0) - float(sec.get("limit_pct") or 35.0), 1)
        hints.append(
            {
                "rule_id": "PROP-MACRO-CONCENTRATION",
                "mode": "PROPOSAL_ONLY",
                "auto_execute": False,
                "macro_signal": macro_signal,
                "sector_key": sec.get("sector_key"),
                "sector_label": sec.get("sector_label"),
                "current_share_pct": sec.get("share_pct"),
                "limit_pct": sec.get("limit_pct"),
                "excess_pct": excess,
                "hold_or_watch_priority": hold_candidates,
                "trim_review_priority": trim_candidates,
                "summary_hint": (
                    f"[{sec.get('sector_label')} {sec.get('share_pct'):.0f}% > 상한 {sec.get('limit_pct'):.0f}% (+{excess:.1f}%p)] "
                    f"유지 우선: {hold_names} / 축소 검토 우선: {trim_names} (수동 검토 제안 · 자동매도 금지)"
                ),
            }
        )
    return hints


def assess_portfolio_risk(
    macro_signal: str | None = None,
    valuation_report_path: str = VALUATION_REPORT_PATH,
    flow_report_path: str = FLOW_REPORT_PATH,
    dart_events_path: str = DART_EVENTS_SNAPSHOT_PATH,
    news_events_path: str = NEWS_EVENTS_SNAPSHOT_PATH,
    learned_weights_path: str = LEARNED_WEIGHTS_SNAPSHOT_PATH,
) -> dict:
    val_rep = _load_json(valuation_report_path, {})
    flow_rep = _load_json(flow_report_path, {})
    dart_rep = _load_json(dart_events_path, {})
    news_rep = _load_json(news_events_path, {})
    lw_rep = _load_json(learned_weights_path, {})
    dart_by_ticker = {
        _pad_ticker(tk): ev
        for tk, ev in (dart_rep.get("tickers") or {}).items()
        if isinstance(ev, dict) and _pad_ticker(tk)
    }
    news_by_ticker = {
        _pad_ticker(tk): ev
        for tk, ev in (news_rep.get("tickers") or {}).items()
        if isinstance(ev, dict) and _pad_ticker(tk)
    }
    lw_by_ticker = {
        _pad_ticker(tk): ev
        for tk, ev in (lw_rep.get("tickers") or {}).items()
        if isinstance(ev, dict) and _pad_ticker(tk)
    }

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

    concentration = _analyze_concentration(portfolio_vals, macro_signal=resolved_macro)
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
            dart_event_row=dart_by_ticker.get(tk),
            news_row=news_by_ticker.get(tk),
            learned_weight_row=lw_by_ticker.get(tk),
        )
        recommendations.append(rec)

    rebalance_hints = _build_rebalance_priority_hints(concentration, recommendations, resolved_macro)
    concentration["policy_draft_evaluation"]["rebalance_priority_hint"] = rebalance_hints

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
        "concentration_policy_draft": CONCENTRATION_POLICY_DRAFT,
        "portfolio_concentration": concentration,
        "rebalance_priority_hint": rebalance_hints,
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
                "new_entry_cap_pct": r["new_entry_cap_pct"],
                "existing_hold_max_pct": r["existing_hold_max_pct"],
                "tags": r["anomaly_tags"],
                "reason": r["reasons"][0] if r["reasons"] else "",
            }
            for r in rep["stock_recommendations"]
        ],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
