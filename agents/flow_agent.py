#!/usr/bin/env python3
"""
Phase 3: 독립 수급·유동성·추세 에이전트 (agents/flow_agent.py)
- data/driver_signals.json, data/driver_map.json, data/valuation_data.json,
  reports/valuation_agent_latest.json을 읽어 종목별 수급·유동성·거래량 시그널과
  '역배열→정배열 · 기준선(20일선) · 60일선' 후보 요약을 JSON으로 산출
- 결과 저장: reports/flow_agent_latest.json
"""

from __future__ import annotations

import json
import math
import os
import sys
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENTS_DIR = os.path.dirname(os.path.abspath(__file__))
if AGENTS_DIR not in sys.path:
    sys.path.insert(0, AGENTS_DIR)

from portfolio_config import DEFAULT_PORTFOLIO_TICKERS  # type: ignore

DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

DRIVER_SIGNALS_PATH = os.path.join(DATA_DIR, "driver_signals.json")
DRIVER_MAP_PATH = os.path.join(DATA_DIR, "driver_map.json")
VALUATION_DATA_PATH = os.path.join(DATA_DIR, "valuation_data.json")
MA_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "ma_snapshots.json")
INVESTOR_FLOW_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "investor_flow_snapshots.json")
VALUATION_REPORT_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
LOCAL_MARKET_DATA_PATH = os.path.join(DATA_DIR, "market_data.json")
DEFAULT_OUTPUT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")

# 매크로 신호등 히스테리시스(완충 구간) 컷오프 상수
# - 이전 상태가 없으면 단일 70/50 호환 기준 적용
# - 이전 상태가 있으면 진입 72/52, 이탈 67/47 완충 구간 적용
MACRO_HYSTERESIS_THRESHOLDS = {
    "allow_enter": 72.0,
    "allow_exit": 67.0,
    "reduce_enter": 52.0,
    "reduce_exit": 47.0,
    "single_allow": 70.0,
    "single_reduce": 50.0,
}

# 추격매수 과열 판정 임계치
OVEREXTENDED_DISP20_PCT = 12.0
OVEREXTENDED_DISP60_PCT = 20.0
OVEREXTENDED_RET5D_PCT = 15.0

KNOWN_ETF_DRIVERS = {
    "487240": {
        "driver_id": "power_grid_ai",
        "driver_name": "AI 데이터센터 전력망 · 변압기",
        "role_type": "ETF",
        "role": "AI전력 핵심설비 테마 ETF",
    }
}

KST = timezone(timedelta(hours=9))


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _to_float(val, default=None):
    if val is None or val == "":
        return default
    try:
        v = float(val)
        return default if math.isnan(v) or math.isinf(v) else v
    except Exception:
        return default


def _load_json(path: str, default=None):
    if not os.path.exists(path):
        return default if default is not None else {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default if default is not None else {}


def _score_to_macro_signal(
    score: float | None,
    phase: str | None = None,
    prev_signal: str | None = None,
) -> str:
    if score is not None:
        prev_up = str(prev_signal or "").strip().upper()
        if prev_up in ("ALLOW", "REDUCE", "BLOCK"):
            th = MACRO_HYSTERESIS_THRESHOLDS
            if prev_up == "ALLOW":
                if score >= th["allow_exit"]:
                    return "ALLOW"
                if score < th["reduce_exit"]:
                    return "BLOCK"
                return "REDUCE"
            if prev_up == "REDUCE":
                if score >= th["allow_enter"]:
                    return "ALLOW"
                if score < th["reduce_exit"]:
                    return "BLOCK"
                return "REDUCE"
            # prev_up == "BLOCK"
            if score >= th["allow_enter"]:
                return "ALLOW"
            if score >= th["reduce_enter"]:
                return "REDUCE"
            return "BLOCK"

        # 이전 상태 없으면 기존 단일 70/50 호환 유지
        if score >= MACRO_HYSTERESIS_THRESHOLDS["single_allow"]:
            return "ALLOW"
        if score >= MACRO_HYSTERESIS_THRESHOLDS["single_reduce"]:
            return "REDUCE"
        return "BLOCK"
    ph = str(phase or "").upper()
    if ph == "BULL":
        return "ALLOW"
    if ph == "TRANSITION":
        return "REDUCE"
    return "BLOCK"


def _derive_macro_liquidity(
    driver_signals_doc: dict,
    local_market_doc: dict,
    prev_macro_signal: str | None = None,
) -> dict:
    """
    로컬 market_data.json 스냅샷이 있으면 우선 사용하고,
    없으면 driver_signals.json의 드라이버 강도·외인/기관 유입 폭으로 유동성 상태를 안전 추정.
    prev_macro_signal이 있으면 히스테리시스(진입 72/52, 이탈 67/47) 적용, 없으면 단일 70/50 호환 유지.
    """
    prev_norm = str(prev_macro_signal or "").strip().upper()
    if prev_norm not in ("ALLOW", "REDUCE", "BLOCK"):
        prev_norm = None

    briefing = local_market_doc.get("briefing") if isinstance(local_market_doc, dict) else None
    if isinstance(briefing, dict) and _to_float(briefing.get("score")) is not None:
        score = round(float(briefing["score"]), 1)
        phase = briefing.get("phase")
        sig = _score_to_macro_signal(score, phase, prev_signal=prev_norm)
        return {
            "source": "local_market_data",
            "trade_date": local_market_doc.get("latest_trade_date") or "",
            "liquidity_score": score,
            "phase": phase or "",
            "macro_signal": sig,
            "macro_label": {"ALLOW": "진입 허용", "REDUCE": "비중 축소", "BLOCK": "신규 매수 보류"}[sig],
            "prev_macro_signal": prev_norm,
            "hysteresis_applied": prev_norm is not None,
            "hysteresis_thresholds": MACRO_HYSTERESIS_THRESHOLDS,
            "summary": briefing.get("verdict_title") or f"유동성 {score}점 기준 {sig}",
        }

    signals = driver_signals_doc.get("signals") if isinstance(driver_signals_doc, dict) else []
    if not isinstance(signals, list) or not signals:
        return {
            "source": "fallback_default",
            "trade_date": "",
            "liquidity_score": 50.0,
            "phase": "TRANSITION",
            "macro_signal": "REDUCE",
            "macro_label": "비중 축소",
            "prev_macro_signal": prev_norm,
            "hysteresis_applied": False,
            "hysteresis_thresholds": MACRO_HYSTERESIS_THRESHOLDS,
            "summary": "수급 스냅샷 부재 — 보수적 비중 축소(REDUCE) 폴백 적용",
        }

    strengths = [_to_float(s.get("strength"), 50.0) for s in signals]
    avg_str = sum(strengths) / len(strengths)
    f_in = sum(1 for s in signals if str(s.get("foreign_flow_dir") or "").upper() == "INFLOW")
    i_in = sum(1 for s in signals if str(s.get("inst_flow_dir") or "").upper() == "INFLOW")
    f_out = sum(1 for s in signals if str(s.get("foreign_flow_dir") or "").upper() == "OUTFLOW")

    # 드라이버 평균 강도 + 외인/기관 유입 폭 기반 추정 유동성 점수(0~100)
    breadth_adj = (f_in - f_out) * 3.0 + (i_in / max(1, len(signals))) * 8.0
    derived_score = round(max(10.0, min(95.0, avg_str + breadth_adj)), 1)
    sig = _score_to_macro_signal(derived_score, prev_signal=prev_norm)
    return {
        "source": "derived_from_driver_signals",
        "trade_date": str(driver_signals_doc.get("updated_at") or "")[:10],
        "liquidity_score": derived_score,
        "phase": "BULL" if sig == "ALLOW" else ("TRANSITION" if sig == "REDUCE" else "BEAR"),
        "macro_signal": sig,
        "macro_label": {"ALLOW": "진입 허용", "REDUCE": "비중 축소", "BLOCK": "신규 매수 보류"}[sig],
        "prev_macro_signal": prev_norm,
        "hysteresis_applied": prev_norm is not None,
        "hysteresis_thresholds": MACRO_HYSTERESIS_THRESHOLDS,
        "avg_driver_strength": round(avg_str, 1),
        "foreign_inflow_drivers": f_in,
        "inst_inflow_drivers": i_in,
        "total_drivers": len(signals),
        "summary": f"드라이버 {len(signals)}개 평균 강도 {avg_str:.1f}점 (외인 유입 {f_in} · 기관 유입 {i_in}) → {sig}",
    }


def _classify_trend_alignment(
    price: float | None,
    ma20: float | None,
    ma60: float | None,
    disp20: float | None,
    disp60: float | None,
) -> tuple[str, bool, str]:
    """
    역배열→정배열 · 기준선(20일선) · 60일선 추세 상태 분류.
    반환: (alignment_state, is_reversal_or_breakout_candidate, note)
    """
    if price is None or price <= 0:
        return "MA_DATA_UNAVAILABLE", False, "종가 데이터 미확보"

    if ma20 is not None and ma20 > 0 and ma60 is not None and ma60 > 0:
        d20 = round(((price / ma20) - 1.0) * 100.0, 1)
        d60 = round(((price / ma60) - 1.0) * 100.0, 1)
        if price >= ma20 and ma20 >= ma60:
            if d60 <= 12.0:
                return "ALIGNED_UP_EARLY", True, f"정배열 초기(20일선 {d20:+.1f}% · 60일선 {d60:+.1f}%)"
            return "ALIGNED_UP", False, f"정배열 진행(20일선 {d20:+.1f}% · 60일선 {d60:+.1f}%)"
        if price >= ma20 and ma20 < ma60:
            if price >= ma60 or d60 >= -5.0:
                return "REVERSAL_TO_ALIGNED", True, f"역배열→정배열 전환 시도(기준선 회복 {d20:+.1f}% · 60일선 {d60:+.1f}%)"
            return "BASE_LINE_RECOVERY", False, f"기준선(20일) 회복({d20:+.1f}%) · 60일선 하회({d60:+.1f}%)"
        if price >= ma60 and price < ma20:
            return "PULLBACK_ON_MA60", True, f"60일선 지지 눌림목(20일선 {d20:+.1f}% · 60일선 {d60:+.1f}%)"
        return "REVERSE_ALIGNED", False, f"역배열 구간(20일선 {d20:+.1f}% · 60일선 {d60:+.1f}%)"

    # ma20/ma60 원시 가격이 없고 이격률만 있는 경우 (driver_signals.leader_top3/derivatives)
    if disp20 is not None and disp60 is not None:
        if disp20 >= 0 and disp60 >= 0:
            if disp60 <= 12.0:
                return "ALIGNED_UP_EARLY", True, f"기준선·60일선 상회(이격 20D {disp20:+.1f}% · 60D {disp60:+.1f}%)"
            return "ALIGNED_UP", False, f"정배열 진행(이격 20D {disp20:+.1f}% · 60D {disp60:+.1f}%)"
        if disp20 >= 0 and disp60 >= -5.0:
            return "REVERSAL_TO_ALIGNED", True, f"역배열→정배열 전환 시도(20D {disp20:+.1f}% · 60D {disp60:+.1f}%)"
        if disp20 >= -2.0 and disp60 < -5.0:
            return "BASE_LINE_RECOVERY", False, f"기준선(20일) 근접({disp20:+.1f}%) · 60일선 하회({disp60:+.1f}%)"
        return "REVERSE_ALIGNED", False, f"역배열 구간(20D {disp20:+.1f}% · 60D {disp60:+.1f}%)"

    return "MA_DATA_UNAVAILABLE", False, "20일/60일 이동평균 스냅샷 미확보 (일봉 수집 대기)"


def _to_int(val, default=None):
    v = _to_float(val, None)
    if v is None:
        return default
    return int(round(v))


def _compute_accumulation_metrics(
    up_down_vol_ratio_20d: float | None,
    vcp_contraction_ratio: float | None,
    obv_trend_20d: str | None,
    stock_foreign_5d_net: float | None,
    stock_inst_5d_net: float | None,
) -> tuple[int | None, bool]:
    """
    Phase 2 매집 점수(0~100 또는 None) 및 매집 플래그 산출.
    - 유효 지표가 1개 이상일 때만 산출하며, 전무하면 가짜 추정 없이 (None, False) 반환.
    """
    obv_norm = str(obv_trend_20d).strip().upper() if obv_trend_20d is not None else None
    if obv_norm not in ("UP", "FLAT", "DOWN"):
        obv_norm = None

    has_vol_ratio = up_down_vol_ratio_20d is not None
    has_vcp = vcp_contraction_ratio is not None
    has_obv = obv_norm is not None
    has_stock_flow = stock_foreign_5d_net is not None or stock_inst_5d_net is not None

    if not (has_vol_ratio or has_vcp or has_obv or has_stock_flow):
        return None, False

    score = 40.0
    if has_vol_ratio:
        vr = float(up_down_vol_ratio_20d)
        if vr >= 1.50:
            score += 25.0
        elif vr >= 1.25:
            score += 18.0
        elif vr >= 1.05:
            score += 6.0
        elif vr < 0.85:
            score -= 12.0

    if has_vcp:
        vcp = float(vcp_contraction_ratio)
        if vcp <= 0.65:
            score += 20.0
        elif vcp <= 0.80:
            score += 12.0
        elif vcp >= 1.25:
            score -= 8.0

    if has_obv:
        if obv_norm == "UP":
            score += 18.0
        elif obv_norm == "FLAT":
            score += 4.0
        elif obv_norm == "DOWN":
            score -= 12.0

    if has_stock_flow:
        f_pos = stock_foreign_5d_net is not None and stock_foreign_5d_net > 0
        i_pos = stock_inst_5d_net is not None and stock_inst_5d_net > 0
        f_neg = stock_foreign_5d_net is not None and stock_foreign_5d_net < 0
        i_neg = stock_inst_5d_net is not None and stock_inst_5d_net < 0
        if f_pos and i_pos:
            score += 17.0
        elif f_pos or i_pos:
            score += 8.0
        elif f_neg and i_neg:
            score -= 18.0
        elif f_neg or i_neg:
            score -= 8.0

    score_int = max(0, min(100, int(round(score))))
    return score_int, bool(score_int >= 65)


def _compute_flow_score(
    driver_sig: dict | None,
    turnover_surge: bool,
    volume_ratio_20d: float | None,
    trend_state: str,
    ma_stale_fallback: bool = False,
    ma_source: str = "",
    stock_foreign_5d_net: float | None = None,
    stock_inst_5d_net: float | None = None,
    foreign_consec_buy_days: int | None = None,
    inst_consec_buy_days: int | None = None,
    slope_warning: bool = False,
) -> tuple[int, str]:
    ma_bonus_blocked = bool(ma_stale_fallback or ma_source == "driver_signals" or slope_warning)
    has_stock_level = any(
        x is not None
        for x in (stock_foreign_5d_net, stock_inst_5d_net, foreign_consec_buy_days, inst_consec_buy_days)
    )

    if has_stock_level:
        # Phase 2: 종목 자체 실수급(STOCK_LEVEL) 최우선 반영, 드라이버 강도는 보조(0.25x)로 완화
        drv_str = _to_float((driver_sig or {}).get("strength"), 50.0) if driver_sig else 50.0
        score = 48.0 + ((drv_str if drv_str is not None else 50.0) - 50.0) * 0.25

        f_pos = stock_foreign_5d_net is not None and stock_foreign_5d_net > 0
        f_neg = stock_foreign_5d_net is not None and stock_foreign_5d_net < 0
        i_pos = stock_inst_5d_net is not None and stock_inst_5d_net > 0
        i_neg = stock_inst_5d_net is not None and stock_inst_5d_net < 0

        if f_pos:
            score += 16.0
        elif f_neg:
            score -= 16.0
        if i_pos:
            score += 14.0
        elif i_neg:
            score -= 14.0
        if f_pos and i_pos:
            score += 6.0
        elif f_neg and i_neg:
            score -= 6.0

        if foreign_consec_buy_days is not None:
            if foreign_consec_buy_days >= 5:
                score += 8.0
            elif foreign_consec_buy_days >= 3:
                score += 5.0
            elif foreign_consec_buy_days >= 1:
                score += 2.0
        if inst_consec_buy_days is not None:
            if inst_consec_buy_days >= 5:
                score += 6.0
            elif inst_consec_buy_days >= 3:
                score += 4.0
            elif inst_consec_buy_days >= 1:
                score += 2.0

        if turnover_surge:
            score += 6.0
        if not ma_bonus_blocked and trend_state in ("REVERSAL_TO_ALIGNED", "ALIGNED_UP_EARLY"):
            score += 5.0
        elif trend_state == "REVERSE_ALIGNED":
            score -= 4.0

        score_int = max(5, min(99, int(round(score))))
        if score_int >= 72:
            grade = "STRONG_INFLOW"
        elif score_int >= 50:
            grade = "MIXED"
        else:
            grade = "WEAK_OUTFLOW"
        return score_int, grade

    if not driver_sig:
        base = 50
        if turnover_surge:
            base += 15
        elif volume_ratio_20d and volume_ratio_20d >= 1.3:
            base += 8
        if not ma_bonus_blocked and trend_state in ("REVERSAL_TO_ALIGNED", "ALIGNED_UP_EARLY", "ALIGNED_UP"):
            base += 10
        elif trend_state == "REVERSE_ALIGNED":
            base -= 10
        score = max(10, min(95, int(round(base))))
        return score, "NO_DRIVER_FLOW"

    # DRIVER_PROXY: driver strength의 과도한 지배력(매크로 중복 반영) 완화 (0.65 -> 0.45 + 10.0)
    strength = _to_float(driver_sig.get("strength"), 50.0) or 50.0
    f_dir = str(driver_sig.get("foreign_flow_dir") or "MIXED").upper()
    i_dir = str(driver_sig.get("inst_flow_dir") or "MIXED").upper()
    score = 10.0 + strength * 0.45
    score += 18 if f_dir == "INFLOW" else (8 if f_dir == "MIXED" else 0)
    score += 12 if i_dir == "INFLOW" else (6 if i_dir == "MIXED" else 0)
    if turnover_surge:
        score += 8
    if not ma_bonus_blocked and trend_state in ("REVERSAL_TO_ALIGNED", "ALIGNED_UP_EARLY"):
        score += 5
    score_int = max(5, min(99, int(round(score))))
    if score_int >= 72:
        grade = "STRONG_INFLOW"
    elif score_int >= 50:
        grade = "MIXED"
    else:
        grade = "WEAK_OUTFLOW"
    return score_int, grade


def _build_lookup_tables():
    drv_sig_doc = _load_json(DRIVER_SIGNALS_PATH, {})
    drv_map_doc = _load_json(DRIVER_MAP_PATH, {})
    val_data_doc = _load_json(VALUATION_DATA_PATH, {})
    ma_snap_doc = _load_json(MA_SNAPSHOTS_PATH, {})
    inv_flow_doc = _load_json(INVESTOR_FLOW_SNAPSHOTS_PATH, {})
    val_rep_doc = _load_json(VALUATION_REPORT_PATH, {})
    mkt_doc = _load_json(LOCAL_MARKET_DATA_PATH, {})

    sig_by_driver: dict[str, dict] = {}
    for s in drv_sig_doc.get("signals") or []:
        if isinstance(s, dict) and s.get("driver_id"):
            sig_by_driver[s["driver_id"]] = s

    # ticker -> driver mapping (driver_map.json 기준)
    ticker_to_driver: dict[str, dict] = {}
    for drv in drv_map_doc.get("drivers") or []:
        if not isinstance(drv, dict):
            continue
        did = drv.get("driver_id", "")
        for ld in drv.get("leaders") or []:
            tk = _pad_ticker(ld.get("ticker", ""))
            if tk:
                ticker_to_driver[tk] = {
                    "driver_id": did,
                    "driver_name": drv.get("name", ""),
                    "role_type": "LEADER",
                    "role": ld.get("role", "대장주"),
                }
        for dv in drv.get("derivatives") or []:
            tk = _pad_ticker(dv.get("ticker", ""))
            if tk and tk not in ticker_to_driver:
                ticker_to_driver[tk] = {
                    "driver_id": did,
                    "driver_name": drv.get("name", ""),
                    "role_type": "DERIVATIVE",
                    "role": dv.get("role", "파생주"),
                }

    # ETF 전용 드라이버 매핑 병합 (예: 487240 KODEX AI전력핵심설비 -> power_grid_ai)
    for etf_tk, etf_info in KNOWN_ETF_DRIVERS.items():
        if etf_tk not in ticker_to_driver:
            ticker_to_driver[etf_tk] = dict(etf_info)

    # ticker -> leader_top3 / derivative snapshot metrics in driver_signals.json
    drv_stock_snap: dict[str, dict] = {}
    for ld in drv_sig_doc.get("leader_top3") or []:
        if not isinstance(ld, dict):
            continue
        tk = _pad_ticker(ld.get("ticker", ""))
        if tk:
            drv_stock_snap[tk] = ld
        for dv in ld.get("derivatives") or []:
            dtk = _pad_ticker(dv.get("ticker", ""))
            if dtk and dtk not in drv_stock_snap:
                drv_stock_snap[dtk] = {
                    **dv,
                    "driver_id": ld.get("driver_id"),
                    "driver_name": ld.get("driver_name"),
                }

    # ticker -> valuation_data.json snapshot (ma20, ma60, high_52w, ret_60d_pct, chg_pct)
    val_stock_snap: dict[str, dict] = {}
    for st in ((val_data_doc.get("valuation") or {}).get("stocks") or []):
        if isinstance(st, dict) and st.get("ticker"):
            val_stock_snap[_pad_ticker(st["ticker"])] = st

    # Phase 2 valuation_agent_latest.json portfolio + sector top10 stocks
    p2_by_ticker: dict[str, dict] = {}
    for row in val_rep_doc.get("portfolio_diagnostics") or []:
        if isinstance(row, dict) and row.get("ticker"):
            p2_by_ticker[_pad_ticker(row["ticker"])] = row
    for arr in ((val_rep_doc.get("sector_undervalued_top10") or {}).get("by_sector") or {}).values():
        if not isinstance(arr, list):
            continue
        for row in arr:
            if isinstance(row, dict) and row.get("ticker"):
                tk = _pad_ticker(row["ticker"])
                if tk not in p2_by_ticker:
                    p2_by_ticker[tk] = row

    # ticker -> ma_snapshots.json (20MA/60MA 전용 일봉 스냅샷)
    ma_stock_snap: dict[str, dict] = {}
    for raw_tk, row in (ma_snap_doc.get("tickers") or {}).items():
        if isinstance(row, dict):
            tk = _pad_ticker(row.get("ticker") or raw_tk)
            if tk:
                ma_stock_snap[tk] = row

    # ticker -> 선택적 investor_flow_snapshots.json (종목별 실수급 스냅샷)
    inv_flow_snap: dict[str, dict] = {}
    inv_source = inv_flow_doc.get("tickers") if isinstance(inv_flow_doc.get("tickers"), dict) else inv_flow_doc
    if isinstance(inv_source, dict):
        for raw_tk, row in inv_source.items():
            if isinstance(row, dict):
                tk = _pad_ticker(row.get("ticker") or raw_tk)
                if tk:
                    inv_flow_snap[tk] = row

    return {
        "drv_sig_doc": drv_sig_doc,
        "drv_map_doc": drv_map_doc,
        "val_data_doc": val_data_doc,
        "ma_snap_doc": ma_snap_doc,
        "inv_flow_doc": inv_flow_doc,
        "val_rep_doc": val_rep_doc,
        "mkt_doc": mkt_doc,
        "sig_by_driver": sig_by_driver,
        "ticker_to_driver": ticker_to_driver,
        "drv_stock_snap": drv_stock_snap,
        "val_stock_snap": val_stock_snap,
        "ma_stock_snap": ma_stock_snap,
        "inv_flow_snap": inv_flow_snap,
        "p2_by_ticker": p2_by_ticker,
    }


def _first_present(sources: list[dict], key: str):
    for src in sources:
        if isinstance(src, dict) and src.get(key) is not None and src.get(key) != "":
            return src.get(key)
    return None


def analyze_ticker_flow(ticker: str, tables: dict | None = None) -> dict:
    tb = tables or _build_lookup_tables()
    tk = _pad_ticker(ticker)

    p2 = tb["p2_by_ticker"].get(tk) or {}
    v_snap = tb["val_stock_snap"].get(tk) or {}
    m_snap = tb["ma_stock_snap"].get(tk) or {}
    inv_snap = (tb.get("inv_flow_snap") or {}).get(tk) or {}
    d_snap = tb["drv_stock_snap"].get(tk) or {}
    d_map = tb["ticker_to_driver"].get(tk) or {}

    driver_id = d_map.get("driver_id") or d_snap.get("driver_id") or ""
    driver_sig = tb["sig_by_driver"].get(driver_id) if driver_id else None

    name = str(p2.get("name") or v_snap.get("name") or d_snap.get("name") or tk)
    price = _to_float(p2.get("current_price") or m_snap.get("close_price") or v_snap.get("price") or d_snap.get("price"))

    # 20MA / 60MA 우선순위: data/ma_snapshots.json -> data/valuation_data.json -> data/driver_signals.json
    m_ma20 = _to_float(m_snap.get("ma20_price"))
    m_ma60 = _to_float(m_snap.get("ma60_price"))
    v_ma20 = _to_float(v_snap.get("ma20_price"))
    v_ma60 = _to_float(v_snap.get("ma60_price"))

    if m_ma20 and m_ma20 > 0 and m_ma60 and m_ma60 > 0:
        ma20, ma60 = m_ma20, m_ma60
        ma_source = "ma_snapshots"
        ma_as_of = m_snap.get("ma_as_of") or tb["ma_snap_doc"].get("ma_as_of") or ""
        ma_stale = bool(m_snap.get("stale_fallback"))
        ma_fallback_reason = str(m_snap.get("fallback_reason") or "")
    elif v_ma20 and v_ma20 > 0 and v_ma60 and v_ma60 > 0:
        ma20, ma60 = v_ma20, v_ma60
        ma_source = "valuation_data"
        ma_as_of = str(v_snap.get("updated_at") or tb["val_data_doc"].get("updated_at") or "")[:10]
        ma_stale = bool(v_snap.get("stale_fallback"))
        ma_fallback_reason = ""
    else:
        ma20 = m_ma20 or v_ma20
        ma60 = m_ma60 or v_ma60
        ma_source = "driver_signals" if (_to_float(d_snap.get("disparity_20d_pct")) is not None and _to_float(d_snap.get("disparity_60d_pct")) is not None) else "unavailable"
        ma_as_of = m_snap.get("ma_as_of") or tb["val_rep_doc"].get("market_close_date") or ""
        ma_stale = True
        ma_fallback_reason = str(m_snap.get("fallback_reason") or "20일/60일 일봉 스냅샷 미확보")

    high_52w = _to_float(m_snap.get("high_52w") or v_snap.get("high_52w"))
    disp20 = round(((price / ma20) - 1.0) * 100.0, 1) if (price and ma20 and ma20 > 0) else _to_float(d_snap.get("disparity_20d_pct"))
    disp60 = round(((price / ma60) - 1.0) * 100.0, 1) if (price and ma60 and ma60 > 0) else _to_float(d_snap.get("disparity_60d_pct"))

    ret_60d = _to_float(
        m_snap.get("ret_60d_pct")
        if m_snap.get("ret_60d_pct") is not None
        else (v_snap.get("ret_60d_pct") if v_snap.get("ret_60d_pct") is not None else d_snap.get("ret_60d_pct"))
    )
    ret_5d = _to_float(
        m_snap.get("ret_5d_pct")
        if m_snap.get("ret_5d_pct") is not None
        else (v_snap.get("ret_5d_pct") if v_snap.get("ret_5d_pct") is not None else d_snap.get("ret_5d_pct"))
    )
    turnover_surge = bool(m_snap.get("turnover_surge_flag") or d_snap.get("turnover_surge_flag") or v_snap.get("turnover_surge_flag"))
    vol_ratio_20d = _to_float(m_snap.get("volume_ratio_20d") or v_snap.get("volume_ratio_20d") or d_snap.get("volume_ratio_20d"))

    # Phase 2: 종목별 실수급 옵셔널 필드 (결측 시 None 유지, 합성 금지)
    flow_sources_order = [inv_snap, m_snap, v_snap]
    stock_foreign_5d_net = _to_float(_first_present(flow_sources_order, "stock_foreign_5d_net"))
    stock_inst_5d_net = _to_float(_first_present(flow_sources_order, "stock_inst_5d_net"))
    foreign_consec_buy_days = _to_int(_first_present(flow_sources_order, "foreign_consec_buy_days"))
    inst_consec_buy_days = _to_int(_first_present(flow_sources_order, "inst_consec_buy_days"))

    inv_has_flow = any(
        inv_snap.get(k) is not None and inv_snap.get(k) != ""
        for k in ("stock_foreign_5d_net", "stock_inst_5d_net", "foreign_consec_buy_days", "inst_consec_buy_days")
    )
    has_stock_level_flow = any(
        x is not None
        for x in (stock_foreign_5d_net, stock_inst_5d_net, foreign_consec_buy_days, inst_consec_buy_days)
    )
    if has_stock_level_flow:
        flow_source = "STOCK_LEVEL"
        flow_stale_fallback = bool(inv_snap.get("stale_fallback")) if inv_has_flow else bool(m_snap.get("stale_fallback"))
        flow_as_of_date = (
            inv_snap.get("as_of_date")
            or (tb["inv_flow_doc"].get("as_of_date") if inv_has_flow else None)
            or None
        )
    elif driver_sig:
        flow_source = "DRIVER_PROXY"
        flow_stale_fallback = bool(inv_snap.get("stale_fallback")) if isinstance(inv_snap, dict) and inv_snap else False
        flow_as_of_date = None
    else:
        flow_source = "UNAVAILABLE"
        flow_stale_fallback = bool(inv_snap.get("stale_fallback")) if isinstance(inv_snap, dict) and inv_snap else False
        flow_as_of_date = None

    # Phase 2: 상승 초입·매집 기술지표 옵셔널 필드 (결측 시 None 유지)
    tech_sources_order = [m_snap, v_snap, d_snap]
    ma20_slope_5d_pct = _to_float(_first_present(tech_sources_order, "ma20_slope_5d_pct"))
    up_down_vol_ratio_20d = _to_float(_first_present(tech_sources_order, "up_down_vol_ratio_20d"))
    vcp_contraction_ratio = _to_float(_first_present(tech_sources_order, "vcp_contraction_ratio"))
    raw_obv = _first_present(tech_sources_order, "obv_trend_20d")
    obv_trend_20d = str(raw_obv).strip().upper() if raw_obv is not None else None
    if obv_trend_20d not in ("UP", "FLAT", "DOWN"):
        obv_trend_20d = None

    slope_data_available = ma20_slope_5d_pct is not None
    slope_warning = False

    # 데이터 품질 플래그 (추세 가산점 신뢰성 구분)
    if ma_source == "unavailable":
        data_quality_flag = "MA_UNAVAILABLE"
    elif ma_source == "driver_signals":
        data_quality_flag = "PROXY_STALE_DRIVER_SIGNALS" if ma_stale else "PROXY_DRIVER_SIGNALS"
    elif ma_stale:
        data_quality_flag = "STALE_FALLBACK"
    else:
        data_quality_flag = "VERIFIED_OHLCV"

    # 추격매수 방지 과열 플래그
    overextended_flag = bool(
        (disp20 is not None and disp20 > OVEREXTENDED_DISP20_PCT)
        or (disp60 is not None and disp60 > OVEREXTENDED_DISP60_PCT)
        or (ret_5d is not None and ret_5d > OVEREXTENDED_RET5D_PCT)
    )

    trend_state, trend_cand, trend_note = _classify_trend_alignment(price, ma20, ma60, disp20, disp60)

    # 상승 초입 정밀화: price >= ma20이더라도 20MA 기울기 하락(< -1.0%) + 매수/매도 거래량비 < 1.0이면 가짜 반등 주의
    if (
        ma20_slope_5d_pct is not None
        and ma20_slope_5d_pct < -1.0
        and up_down_vol_ratio_20d is not None
        and up_down_vol_ratio_20d < 1.0
        and (
            (price is not None and ma20 is not None and price >= ma20)
            or trend_state in ("REVERSAL_TO_ALIGNED", "ALIGNED_UP_EARLY", "BASE_LINE_RECOVERY")
        )
    ):
        slope_warning = True
        if trend_state == "REVERSAL_TO_ALIGNED":
            trend_state = "BASE_LINE_RECOVERY"
        trend_cand = False
        trend_note = (
            f"{trend_note} · 가짜 반등 주의(20MA 5일 기울기 {ma20_slope_5d_pct:+.1f}%, 상승/하락 거래량비 {up_down_vol_ratio_20d:.2f})"
        )

    if overextended_flag:
        if trend_cand:
            trend_note = f"{trend_note} · 단기 이격 과열(추격매수 제외)"
        trend_cand = False
    if trend_state == "MA_DATA_UNAVAILABLE":
        as_of_tag = f"기준일 {ma_as_of}" if ma_as_of else "기준일 미확인"
        trend_note = f"{ma_fallback_reason} ({as_of_tag})"

    accumulation_score, accumulation_flag = _compute_accumulation_metrics(
        up_down_vol_ratio_20d=up_down_vol_ratio_20d,
        vcp_contraction_ratio=vcp_contraction_ratio,
        obv_trend_20d=obv_trend_20d,
        stock_foreign_5d_net=stock_foreign_5d_net,
        stock_inst_5d_net=stock_inst_5d_net,
    )

    flow_score, flow_grade = _compute_flow_score(
        driver_sig,
        turnover_surge,
        vol_ratio_20d,
        trend_state,
        ma_stale_fallback=ma_stale,
        ma_source=ma_source,
        stock_foreign_5d_net=stock_foreign_5d_net,
        stock_inst_5d_net=stock_inst_5d_net,
        foreign_consec_buy_days=foreign_consec_buy_days,
        inst_consec_buy_days=inst_consec_buy_days,
        slope_warning=slope_warning,
    )

    if flow_source == "STOCK_LEVEL":
        f_txt = (
            "순매수" if (stock_foreign_5d_net is not None and stock_foreign_5d_net > 0)
            else ("순매도" if (stock_foreign_5d_net is not None and stock_foreign_5d_net < 0) else "보합/미확인")
        )
        i_txt = (
            "순매수" if (stock_inst_5d_net is not None and stock_inst_5d_net > 0)
            else ("순매도" if (stock_inst_5d_net is not None and stock_inst_5d_net < 0) else "보합/미확인")
        )
        stale_suffix = " (직전 보존)" if flow_stale_fallback else ""
        flow_summary_str = f"종목 실수급(STOCK_LEVEL{stale_suffix}): 외인 {f_txt} · 기관 {i_txt}"
    elif driver_sig:
        flow_summary_str = driver_sig.get("flow_summary") or "드라이버 수급 추정(DRIVER_PROXY)"
    else:
        flow_summary_str = "드라이버 매핑 없음 (개별 수급·거래량 스냅샷 기준)"

    if turnover_surge:
        volume_signal = "SURGE"
    elif vol_ratio_20d is not None and vol_ratio_20d >= 1.3:
        volume_signal = "EXPANDING"
    elif vol_ratio_20d is not None and vol_ratio_20d <= 0.7:
        volume_signal = "DRY"
    else:
        volume_signal = "NORMAL_OR_UNAVAILABLE"

    return {
        "ticker": tk,
        "name": name,
        "current_price": int(round(price)) if price and price > 0 else 0,
        "driver_id": driver_id or None,
        "driver_name": (driver_sig or {}).get("name") or d_map.get("driver_name") or None,
        "driver_role": d_map.get("role") or d_snap.get("role") or None,
        "driver_strength": _to_float((driver_sig or {}).get("strength")),
        "flow_source": flow_source,
        "stale_fallback": flow_stale_fallback,
        "flow_stale_fallback": flow_stale_fallback,
        "foreign_flow_dir": (driver_sig or {}).get("foreign_flow_dir") or "UNAVAILABLE",
        "inst_flow_dir": (driver_sig or {}).get("inst_flow_dir") or "UNAVAILABLE",
        "stock_flow": {
            "stock_foreign_5d_net": stock_foreign_5d_net,
            "stock_inst_5d_net": stock_inst_5d_net,
            "foreign_consec_buy_days": foreign_consec_buy_days,
            "inst_consec_buy_days": inst_consec_buy_days,
            "as_of_date": flow_as_of_date,
            "stale_fallback": flow_stale_fallback,
        },
        "flow_summary": flow_summary_str,
        "flow_score": flow_score,
        "flow_grade": flow_grade,
        "accumulation_score": accumulation_score,
        "accumulation_flag": accumulation_flag,
        "slope_warning": slope_warning,
        "volume_signal": volume_signal,
        "volume_ratio_20d": vol_ratio_20d,
        "turnover_surge_flag": turnover_surge,
        "technical": {
            "ma20_price": int(round(ma20)) if ma20 and ma20 > 0 else None,
            "ma60_price": int(round(ma60)) if ma60 and ma60 > 0 else None,
            "high_52w": int(round(high_52w)) if high_52w and high_52w > 0 else None,
            "disparity_20d_pct": disp20,
            "disparity_60d_pct": disp60,
            "ret_60d_pct": ret_60d,
            "ret_5d_pct": ret_5d,
            "ma20_slope_5d_pct": ma20_slope_5d_pct,
            "slope_data_available": slope_data_available,
            "slope_warning": slope_warning,
            "up_down_vol_ratio_20d": up_down_vol_ratio_20d,
            "vcp_contraction_ratio": vcp_contraction_ratio,
            "obv_trend_20d": obv_trend_20d,
            "accumulation_score": accumulation_score,
            "accumulation_flag": accumulation_flag,
            "ma_source": ma_source,
            "ma_as_of": ma_as_of,
            "ma_stale_fallback": ma_stale,
            "ma_fallback_reason": ma_fallback_reason,
            "data_quality_flag": data_quality_flag,
            "overextended_flag": overextended_flag,
            "trend_alignment_state": trend_state,
            "trend_candidate_flag": trend_cand,
            "trend_note": trend_note,
        },
    }


def run_flow_agent(
    portfolio_tickers: list[str] | None = None,
    output_path: str = DEFAULT_OUTPUT_PATH,
    prev_macro_signal: str | None = None,
) -> dict:
    tb = _build_lookup_tables()
    resolved_prev_macro = prev_macro_signal
    if resolved_prev_macro is None and os.path.exists(output_path):
        prev_doc = _load_json(output_path, {})
        resolved_prev_macro = (prev_doc.get("macro_liquidity") or {}).get("macro_signal")
    macro_summary = _derive_macro_liquidity(
        tb["drv_sig_doc"],
        tb["mkt_doc"],
        prev_macro_signal=resolved_prev_macro,
    )

    targets = [
        _pad_ticker(t)
        for t in (
            portfolio_tickers
            or tb["val_rep_doc"].get("portfolio_targets")
            or DEFAULT_PORTFOLIO_TICKERS
        )
    ]

    # 전체 분석 대상: 포트폴리오 + 드라이버 매핑 종목 + valuation_data 스냅샷 + valuation_agent 후보 종목
    universe_tickers: list[str] = []
    seen: set[str] = set()
    for tk in (
        targets
        + list(tb["ticker_to_driver"].keys())
        + list(tb["val_stock_snap"].keys())
        + list(tb["p2_by_ticker"].keys())
    ):
        ptk = _pad_ticker(tk)
        if ptk and ptk not in seen:
            seen.add(ptk)
            universe_tickers.append(ptk)

    all_flow_signals = [analyze_ticker_flow(tk, tables=tb) for tk in universe_tickers]
    by_ticker = {row["ticker"]: row for row in all_flow_signals}
    portfolio_flow = [by_ticker[tk] for tk in targets if tk in by_ticker]

    # 역배열→정배열 · 기준선(20일) · 60일선 후보 추출
    trend_candidates = [
        {
            "ticker": row["ticker"],
            "name": row["name"],
            "current_price": row["current_price"],
            "driver_name": row["driver_name"],
            "flow_source": row["flow_source"],
            "stale_fallback": row["stale_fallback"],
            "flow_score": row["flow_score"],
            "flow_grade": row["flow_grade"],
            "foreign_flow_dir": row["foreign_flow_dir"],
            "inst_flow_dir": row["inst_flow_dir"],
            "accumulation_flag": row["accumulation_flag"],
            "accumulation_score": row["accumulation_score"],
            "slope_warning": row["slope_warning"],
            "trend_alignment_state": row["technical"]["trend_alignment_state"],
            "disparity_20d_pct": row["technical"]["disparity_20d_pct"],
            "disparity_60d_pct": row["technical"]["disparity_60d_pct"],
            "trend_note": row["technical"]["trend_note"],
        }
        for row in all_flow_signals
        if row["technical"]["trend_candidate_flag"]
    ]
    trend_candidates.sort(
        key=lambda x: (
            -x["flow_score"],
            999 if x["disparity_60d_pct"] is None else x["disparity_60d_pct"],
        )
    )

    ma_unavailable_count = sum(
        1 for row in all_flow_signals if row["technical"]["trend_alignment_state"] == "MA_DATA_UNAVAILABLE"
    )
    if trend_candidates:
        cand_status = "CANDIDATES_FOUND"
        cand_msg = (
            f"역배열→정배열·기준선·60일선 조건 충족 후보 {len(trend_candidates)}종목 탐지 "
            f"(이동평균 미확보 {ma_unavailable_count}종목 제외)"
        )
    else:
        cand_status = "NO_CANDIDATES"
        cand_msg = (
            f"현재 스냅샷 기준 역배열→정배열·기준선·60일선 충족 후보 0건 "
            f"(전체 {len(all_flow_signals)}종목 점검, 이동평균 미확보 {ma_unavailable_count}종목)"
        )

    driver_signals_clean = [
        {
            "driver_id": s.get("driver_id"),
            "name": s.get("name"),
            "strength": s.get("strength"),
            "driver_confidence": s.get("driver_confidence"),
            "regime": s.get("regime"),
            "momentum_5d": s.get("momentum_5d"),
            "foreign_flow_dir": s.get("foreign_flow_dir"),
            "inst_flow_dir": s.get("inst_flow_dir"),
            "flow_summary": s.get("flow_summary"),
            "derivative_match_status": s.get("derivative_match_status"),
        }
        for s in (tb["drv_sig_doc"].get("signals") or [])
        if isinstance(s, dict)
    ]

    flow_coverage = {
        "total_tracked": len(all_flow_signals),
        "stock_level_count": sum(1 for r in all_flow_signals if r.get("flow_source") == "STOCK_LEVEL"),
        "stock_level_stale_count": sum(
            1 for r in all_flow_signals if r.get("flow_source") == "STOCK_LEVEL" and r.get("stale_fallback")
        ),
        "driver_proxy_count": sum(1 for r in all_flow_signals if r.get("flow_source") == "DRIVER_PROXY"),
        "unavailable_count": sum(1 for r in all_flow_signals if r.get("flow_source") == "UNAVAILABLE"),
    }

    report = {
        "schema_version": "track-radar-flow-agent/1.0",
        "generated_at": _now_kst_str(),
        "source_driver_updated_at": tb["drv_sig_doc"].get("updated_at") or "",
        "source_valuation_close_date": tb["val_rep_doc"].get("market_close_date") or "",
        "flow_coverage": flow_coverage,
        "macro_liquidity": macro_summary,
        "driver_flow_signals": driver_signals_clean,
        "portfolio_flow_signals": portfolio_flow,
        "trend_reversal_summary": {
            "criteria": "역배열→정배열 전환 / 기준선(20일선) 회복 / 60일선 지지·초기 돌파",
            "status": cand_status,
            "status_message": cand_msg,
            "scanned_count": len(all_flow_signals),
            "ma_unavailable_count": ma_unavailable_count,
            "candidate_count": len(trend_candidates),
            "candidates": trend_candidates,
        },
        "all_tracked_flow_signals": all_flow_signals,
    }

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_path = f"{output_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, output_path)
    return report


if __name__ == "__main__":
    cli_tickers = sys.argv[1:] if len(sys.argv) > 1 else None
    rep = run_flow_agent(portfolio_tickers=cli_tickers, output_path=DEFAULT_OUTPUT_PATH)
    summary = {
        "generated_at": rep["generated_at"],
        "output_path": DEFAULT_OUTPUT_PATH,
        "macro_liquidity": rep["macro_liquidity"],
        "portfolio_flow": [
            {
                "ticker": p["ticker"],
                "name": p["name"],
                "flow_score": p["flow_score"],
                "flow_grade": p["flow_grade"],
                "trend_state": p["technical"]["trend_alignment_state"],
                "trend_note": p["technical"]["trend_note"],
            }
            for p in rep["portfolio_flow_signals"]
        ],
        "trend_reversal_summary": {
            "status": rep["trend_reversal_summary"]["status"],
            "status_message": rep["trend_reversal_summary"]["status_message"],
            "top_candidates": [
                f"{c['name']}({c['ticker']}, {c['trend_alignment_state']}, flow {c['flow_score']})"
                for c in rep["trend_reversal_summary"]["candidates"][:5]
            ],
        },
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
