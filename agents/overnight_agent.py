#!/usr/bin/env python3
"""
장전 글로벌 오버나이트 판정 & 학습 에이전트 (agents/overnight_agent.py)
- 입력:
  · data/overnight_global_snapshots.json (scripts/sync_overnight_global.py 산출물)
  · reports/flow_agent_latest.json / data/market_data.json (기존 매크로 브레이크 읽기 전용)
- 출력:
  · reports/overnight_latest.json (장전 결론, 섹터별 풍향 힌트, 매크로 보정 제안, 학습 요약)
  · reports/overnight_ledger.jsonl (record_key 중복 방지 원장 + 장마감 후 국내장 실측 매칭)
- [절대 가드레일]
  · PROPOSAL_ONLY / auto_execute: False / auto_apply_weights: False
  · 본체 매크로 브레이크(flow_agent / market_data) 직접 덮어쓰기 금지 (overlay_hint 제안만 출력)
  · 야간선물 미확보(null) 시 EWY 프록시 안전 전환
  · 검증 가능 표본 < 20거래일이면 learning_status = "INSUFFICIENT_HISTORY" (허위 적중률 금지)
  · 0.0 falsy 방지: 모든 수치 검사에 is None / is not None 명시 사용
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from datetime import date, datetime, timedelta, timezone
from typing import Any

import numpy as np

AGENTS_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(AGENTS_DIR)
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

DEFAULT_SNAPSHOT_PATH = os.path.join(DATA_DIR, "overnight_global_snapshots.json")
DEFAULT_MARKET_DATA_PATH = os.path.join(DATA_DIR, "market_data.json")
DEFAULT_FLOW_REPORT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
DEFAULT_VALUATION_DATA_PATH = os.path.join(DATA_DIR, "valuation_data.json")
DEFAULT_OUTPUT_JSON_PATH = os.path.join(REPORTS_DIR, "overnight_latest.json")
DEFAULT_LEDGER_PATH = os.path.join(REPORTS_DIR, "overnight_ledger.jsonl")

KST = timezone(timedelta(hours=9))
MIN_LEARNING_SAMPLES = 20
RISK_ON_THRESHOLD = 60.0
RISK_OFF_THRESHOLD = 40.0
SECTOR_TAILWIND_THRESHOLD = 0.50
SECTOR_HEADWIND_THRESHOLD = -0.50

GUARDRAIL_POLICY = {
    "mode": "PROPOSAL_ONLY",
    "auto_execute": False,
    "auto_apply_weights": False,
    "overrides_base_macro": False,
}

SECTOR_META: dict[str, dict[str, Any]] = {
    "semiconductor": {
        "label": "반도체",
        "drivers": ["^SOX", "^IXIC", "USD/KRW"],
        "rep_tickers": ["005930", "000660"],
    },
    "battery": {
        "label": "2차전지",
        "drivers": ["TSLA/LIT", "^IXIC", "USD/KRW"],
        "rep_tickers": ["373220", "003670"],
    },
    "bio_growth": {
        "label": "바이오/성장",
        "drivers": ["XBI", "^TNX", "^VIX"],
        "rep_tickers": ["207940", "068270"],
    },
    "fin_value": {
        "label": "금융/가치",
        "drivers": ["^TNX", "USD/KRW", "EWY"],
        "rep_tickers": ["105560", "055550"],
    },
}


def _now_kst() -> datetime:
    return datetime.now(KST)


def _now_kst_str(now_dt: datetime | None = None) -> str:
    dt = now_dt if now_dt is not None else _now_kst()
    return dt.strftime("%Y-%m-%d %H:%M KST")


def _to_float(val: Any) -> float | None:
    if val is None or val == "" or isinstance(val, bool):
        return None
    try:
        f = float(val)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except Exception:
        return None


def _clip(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def _load_json(path: str, default: Any = None) -> Any:
    if not path or not os.path.exists(path):
        return {} if default is None else default
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {} if default is None else default


def _write_text_atomic(path: str, content: str) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(content)
    os.replace(tmp_path, path)


def _write_json_atomic(path: str, payload: dict[str, Any]) -> None:
    _write_text_atomic(path, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def _next_weekday_str(us_date_str: str | None, fallback_today_kst: str) -> str:
    """
    미국 거래일(us_trade_date) 종가가 반영되는 다음 한국 영업일(평일 기준) 산출.
    - 미국 월~목 종가 -> 다음날 화~금 (KST)
    - 미국 금요일 종가 -> 다음주 월요일 (KST)
    """
    if not us_date_str:
        return fallback_today_kst
    try:
        d = date.fromisoformat(str(us_date_str)[:10])
    except Exception:
        return fallback_today_kst
    nxt = d + timedelta(days=1)
    while nxt.weekday() >= 5:  # 5=Sat, 6=Sun
        nxt += timedelta(days=1)
    return nxt.isoformat()


def _get_symbol_metric(snapshot: dict[str, Any], key: str, field: str = "change_pct") -> float | None:
    symbols = snapshot.get("symbols") if isinstance(snapshot.get("symbols"), dict) else {}
    rec = symbols.get(key)
    if not isinstance(rec, dict):
        return None
    return _to_float(rec.get(field))


def evaluate_global_sentiment(snapshot: dict[str, Any]) -> dict[str, Any]:
    """
    글로벌 오버나이트 심리 점수(0~100) 및 국면(RISK_ON / NEUTRAL / RISK_OFF) 산출.
    모든 산출 근거를 trace[]에 명시하고, 결측 지표는 추정하지 않고 스킵한다.
    """
    trace: list[dict[str, Any]] = []
    score = 50.0
    valid_signals = 0

    # 1) S&P 500
    sp_pct = _get_symbol_metric(snapshot, "SP500", "change_pct")
    if sp_pct is not None:
        delta = round(_clip(sp_pct * 8.0, -14.0, 14.0), 2)
        score += delta
        valid_signals += 1
        trace.append({
            "factor": "SP500",
            "symbol": "^GSPC",
            "value": sp_pct,
            "unit": "%",
            "score_delta": delta,
            "note": f"S&P500 {sp_pct:+.2f}% -> {delta:+.2f}pt",
        })
    else:
        trace.append({"factor": "SP500", "symbol": "^GSPC", "value": None, "score_delta": 0.0, "note": "데이터 결측(스킵)"})

    # 2) NASDAQ
    nq_pct = _get_symbol_metric(snapshot, "NASDAQ", "change_pct")
    if nq_pct is not None:
        delta = round(_clip(nq_pct * 6.0, -14.0, 14.0), 2)
        score += delta
        valid_signals += 1
        trace.append({
            "factor": "NASDAQ",
            "symbol": "^IXIC",
            "value": nq_pct,
            "unit": "%",
            "score_delta": delta,
            "note": f"나스닥 {nq_pct:+.2f}% -> {delta:+.2f}pt",
        })
    else:
        trace.append({"factor": "NASDAQ", "symbol": "^IXIC", "value": None, "score_delta": 0.0, "note": "데이터 결측(스킵)"})

    # 3) SOX (반도체 선행)
    sox_pct = _get_symbol_metric(snapshot, "SOX", "change_pct")
    if sox_pct is not None:
        delta = round(_clip(sox_pct * 4.5, -14.0, 14.0), 2)
        score += delta
        valid_signals += 1
        trace.append({
            "factor": "SOX",
            "symbol": "^SOX",
            "value": sox_pct,
            "unit": "%",
            "score_delta": delta,
            "note": f"필라델피아 반도체 {sox_pct:+.2f}% -> {delta:+.2f}pt",
        })
    else:
        trace.append({"factor": "SOX", "symbol": "^SOX", "value": None, "score_delta": 0.0, "note": "데이터 결측(스킵)"})

    # 4) 한국 야간 프록시: KOSPI200 야간선물 우선, null 시 EWY 프록시 안전 전환
    futures_obj = snapshot.get("kospi200_night_futures") if isinstance(snapshot.get("kospi200_night_futures"), dict) else {}
    futures_pct = _to_float(futures_obj.get("change_pct"))
    futures_source = str(snapshot.get("futures_source") or futures_obj.get("futures_source") or "UNAVAILABLE_USE_EWY_PROXY")
    ewy_pct = _get_symbol_metric(snapshot, "EWY", "change_pct")

    kr_proxy_used = "UNAVAILABLE"
    kr_proxy_pct: float | None = None
    if futures_pct is not None and futures_source != "UNAVAILABLE_USE_EWY_PROXY":
        kr_proxy_used = "KOSPI200_NIGHT_FUTURES"
        kr_proxy_pct = futures_pct
        delta = round(_clip(futures_pct * 8.0, -15.0, 15.0), 2)
        score += delta
        valid_signals += 1
        trace.append({
            "factor": "KR_NIGHT_PROXY",
            "symbol": "KOSPI200_NIGHT_FUTURES",
            "value": futures_pct,
            "unit": "%",
            "score_delta": delta,
            "note": f"KOSPI200 야간선물 {futures_pct:+.2f}% -> {delta:+.2f}pt",
        })
    elif ewy_pct is not None:
        kr_proxy_used = "EWY_PROXY"
        kr_proxy_pct = ewy_pct
        delta = round(_clip(ewy_pct * 7.5, -15.0, 15.0), 2)
        score += delta
        valid_signals += 1
        trace.append({
            "factor": "KR_NIGHT_PROXY",
            "symbol": "EWY",
            "value": ewy_pct,
            "unit": "%",
            "score_delta": delta,
            "note": f"야간선물 미확보({futures_source}) -> EWY 프록시 {ewy_pct:+.2f}% -> {delta:+.2f}pt",
        })
    else:
        trace.append({
            "factor": "KR_NIGHT_PROXY",
            "symbol": "EWY",
            "value": None,
            "score_delta": 0.0,
            "note": f"야간선물({futures_source}) 및 EWY 모두 결측(스킵)",
        })

    # 5) USD/KRW 환율 (환율 상승 = 원화 약세 = 국내 증시 부담)
    fx_pct = _get_symbol_metric(snapshot, "USDKRW", "change_pct")
    fx_close = _get_symbol_metric(snapshot, "USDKRW", "close")
    if fx_pct is not None:
        delta = round(_clip(-fx_pct * 10.0, -10.0, 10.0), 2)
        score += delta
        valid_signals += 1
        close_txt = f" ({fx_close:,.2f}원)" if fx_close is not None else ""
        trace.append({
            "factor": "USDKRW",
            "symbol": "KRW=X",
            "value": fx_pct,
            "unit": "%",
            "score_delta": delta,
            "note": f"원/달러 환율 {fx_pct:+.2f}%{close_txt} -> {delta:+.2f}pt",
        })
    else:
        trace.append({"factor": "USDKRW", "symbol": "KRW=X", "value": None, "score_delta": 0.0, "note": "데이터 결측(스킵)"})

    # 6) VIX (변동성 상승·고수위 = 위험회피)
    vix_pct = _get_symbol_metric(snapshot, "VIX", "change_pct")
    vix_close = _get_symbol_metric(snapshot, "VIX", "close")
    if vix_pct is not None or vix_close is not None:
        delta = 0.0
        if vix_pct is not None:
            delta += _clip(-vix_pct * 0.75, -9.0, 6.0)
        if vix_close is not None:
            if vix_close >= 28.0:
                delta -= 8.0
            elif vix_close >= 22.0:
                delta -= 4.0
            elif vix_close <= 14.0:
                delta += 2.0
        delta = round(_clip(delta, -12.0, 7.0), 2)
        score += delta
        valid_signals += 1
        v_close_txt = f"{vix_close:.2f}" if vix_close is not None else "null"
        v_pct_txt = f"{vix_pct:+.2f}%" if vix_pct is not None else "null"
        trace.append({
            "factor": "VIX",
            "symbol": "^VIX",
            "value": vix_pct,
            "level": vix_close,
            "unit": "%",
            "score_delta": delta,
            "note": f"VIX {v_close_txt} ({v_pct_txt}) -> {delta:+.2f}pt",
        })
    else:
        trace.append({"factor": "VIX", "symbol": "^VIX", "value": None, "score_delta": 0.0, "note": "데이터 결측(스킵)"})

    # 7) 미국 10년물 국채금리 (급등 시 밸류에이션·신흥국 부담)
    us10y_bp = _get_symbol_metric(snapshot, "US10Y", "change_bp")
    us10y_close = _get_symbol_metric(snapshot, "US10Y", "close")
    if us10y_bp is not None:
        delta = round(_clip(-us10y_bp * 0.45, -8.0, 6.0), 2)
        score += delta
        valid_signals += 1
        y_close_txt = f"{us10y_close:.3f}%" if us10y_close is not None else "null"
        trace.append({
            "factor": "US10Y",
            "symbol": "^TNX",
            "value": us10y_bp,
            "level": us10y_close,
            "unit": "bp",
            "score_delta": delta,
            "note": f"미10년물 {y_close_txt} ({us10y_bp:+.1f}bp) -> {delta:+.2f}pt",
        })
    else:
        trace.append({"factor": "US10Y", "symbol": "^TNX", "value": None, "score_delta": 0.0, "note": "데이터 결측(스킵)"})

    if valid_signals == 0:
        return {
            "sentiment_score": None,
            "regime": "NEUTRAL",
            "regime_label": "데이터 부족 (중립 폴백)",
            "data_quality": "UNAVAILABLE",
            "valid_signal_count": 0,
            "futures_source": futures_source,
            "kr_proxy_used": kr_proxy_used,
            "kr_proxy_change_pct": kr_proxy_pct,
            "trace": trace,
        }

    final_score = round(_clip(score, 0.0, 100.0), 2)
    if final_score >= RISK_ON_THRESHOLD:
        regime = "RISK_ON"
        regime_label = "위험선호 (RISK_ON)"
    elif final_score <= RISK_OFF_THRESHOLD:
        regime = "RISK_OFF"
        regime_label = "위험회피 (RISK_OFF)"
    else:
        regime = "NEUTRAL"
        regime_label = "중립 · 혼조 (NEUTRAL)"

    data_quality = "PARTIAL_STALE" if snapshot.get("stale") else "LIVE_OK"
    return {
        "sentiment_score": final_score,
        "regime": regime,
        "regime_label": regime_label,
        "data_quality": data_quality,
        "valid_signal_count": valid_signals,
        "futures_source": futures_source,
        "kr_proxy_used": kr_proxy_used,
        "kr_proxy_change_pct": kr_proxy_pct,
        "trace": trace,
    }


def _weighted_sector_score(components: list[tuple[str, float | None, float, str]]) -> dict[str, Any]:
    """
    components: [(name, signed_pct_equiv_value, weight, detail_text), ...]
    결측(None) 항목은 제외하고 가용 가중치를 재정규화. 모두 결측이면 DATA_NEEDED.
    """
    usable = [(n, v, w, d) for (n, v, w, d) in components if v is not None]
    trace = [
        {
            "input": n,
            "signed_signal": round(v, 3) if v is not None else None,
            "weight": w,
            "detail": d,
        }
        for (n, v, w, d) in components
    ]
    if not usable:
        return {
            "score": None,
            "direction": "DATA_NEEDED",
            "direction_label": "데이터 부족",
            "trace": trace,
        }
    total_w = sum(w for (_, _, w, _) in usable)
    weighted = sum(v * w for (_, v, w, _) in usable) / total_w if total_w > 0 else 0.0
    score = round(weighted, 3)
    if score >= SECTOR_TAILWIND_THRESHOLD:
        direction = "TAILWIND"
        direction_label = "순풍 (우호)"
    elif score <= SECTOR_HEADWIND_THRESHOLD:
        direction = "HEADWIND"
        direction_label = "역풍 (경계)"
    else:
        direction = "NEUTRAL"
        direction_label = "중립 (혼조)"
    return {
        "score": score,
        "direction": direction,
        "direction_label": direction_label,
        "trace": trace,
    }


def evaluate_sector_hints(snapshot: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """
    국내 4대 섹터별 장전 예상 풍향 힌트 산출 (PROPOSAL_ONLY):
    - 반도체: ^SOX + ^IXIC + USD/KRW
    - 2차전지: TSLA/LIT + ^IXIC + USD/KRW
    - 바이오/성장: XBI + ^TNX + ^VIX
    - 금융/가치: ^TNX + USD/KRW + EWY
    """
    sox_pct = _get_symbol_metric(snapshot, "SOX", "change_pct")
    nq_pct = _get_symbol_metric(snapshot, "NASDAQ", "change_pct")
    fx_pct = _get_symbol_metric(snapshot, "USDKRW", "change_pct")
    tsla_pct = _get_symbol_metric(snapshot, "TSLA", "change_pct")
    lit_pct = _get_symbol_metric(snapshot, "LIT", "change_pct")
    xbi_pct = _get_symbol_metric(snapshot, "XBI", "change_pct")
    us10y_bp = _get_symbol_metric(snapshot, "US10Y", "change_bp")
    vix_pct = _get_symbol_metric(snapshot, "VIX", "change_pct")
    ewy_pct = _get_symbol_metric(snapshot, "EWY", "change_pct")

    # 환율 상승(+) = 원화 약세 -> 국내 증시 역풍(-), 환율 하락(-) = 순풍(+)
    fx_inv = round(-fx_pct * 1.5, 3) if fx_pct is not None else None
    # 금리 변동(bp)을 % 등가 단위로 변환 (예: +5bp -> +1.0% 등가)
    rate_up_equiv = round(_clip(us10y_bp / 5.0, -3.0, 3.0), 3) if us10y_bp is not None else None
    rate_down_equiv = round(-rate_up_equiv, 3) if rate_up_equiv is not None else None
    # VIX 변동(%)을 % 등가 단위로 변환 (VIX +5% -> -1.0% 등가)
    vix_inv_equiv = round(_clip(-vix_pct / 5.0, -3.0, 3.0), 3) if vix_pct is not None else None

    # 2차전지: TSLA & LIT 가용 평균
    bat_vals = [v for v in (tsla_pct, lit_pct) if v is not None]
    bat_proxy = round(sum(bat_vals) / len(bat_vals), 3) if bat_vals else None
    bat_detail = (
        f"TSLA {tsla_pct:+.2f}% · LIT {lit_pct:+.2f}% 평균 {bat_proxy:+.2f}%"
        if (tsla_pct is not None and lit_pct is not None and bat_proxy is not None)
        else (f"TSLA {tsla_pct:+.2f}%" if tsla_pct is not None else (f"LIT {lit_pct:+.2f}%" if lit_pct is not None else "TSLA/LIT 결측"))
    )

    specs: dict[str, list[tuple[str, float | None, float, str]]] = {
        "semiconductor": [
            ("SOX", sox_pct, 0.55, f"^SOX {sox_pct:+.2f}%" if sox_pct is not None else "^SOX 결측"),
            ("NASDAQ", nq_pct, 0.30, f"^IXIC {nq_pct:+.2f}%" if nq_pct is not None else "^IXIC 결측"),
            ("USDKRW_INV", fx_inv, 0.15, f"USD/KRW {fx_pct:+.2f}% (역방향 반영)" if fx_pct is not None else "USD/KRW 결측"),
        ],
        "battery": [
            ("TSLA_LIT", bat_proxy, 0.55, bat_detail),
            ("NASDAQ", nq_pct, 0.25, f"^IXIC {nq_pct:+.2f}%" if nq_pct is not None else "^IXIC 결측"),
            ("USDKRW_INV", fx_inv, 0.20, f"USD/KRW {fx_pct:+.2f}% (역방향 반영)" if fx_pct is not None else "USD/KRW 결측"),
        ],
        "bio_growth": [
            ("XBI", xbi_pct, 0.50, f"XBI {xbi_pct:+.2f}%" if xbi_pct is not None else "XBI 결측"),
            ("US10Y_INV", rate_down_equiv, 0.30, f"미10년물 {us10y_bp:+.1f}bp (금리 하락 우호)" if us10y_bp is not None else "^TNX 결측"),
            ("VIX_INV", vix_inv_equiv, 0.20, f"VIX {vix_pct:+.2f}% (변동성 하락 우호)" if vix_pct is not None else "^VIX 결측"),
        ],
        "fin_value": [
            ("US10Y_POS", rate_up_equiv, 0.35, f"미10년물 {us10y_bp:+.1f}bp (금리 상승 NIM 우호)" if us10y_bp is not None else "^TNX 결측"),
            ("USDKRW_INV", fx_inv, 0.30, f"USD/KRW {fx_pct:+.2f}% (원화 안정 우호)" if fx_pct is not None else "USD/KRW 결측"),
            ("EWY", ewy_pct, 0.35, f"EWY {ewy_pct:+.2f}%" if ewy_pct is not None else "EWY 결측"),
        ],
    }

    out: dict[str, dict[str, Any]] = {}
    for sec_key, comps in specs.items():
        res = _weighted_sector_score(comps)
        meta = SECTOR_META[sec_key]
        out[sec_key] = {
            "sector_key": sec_key,
            "sector_label": meta["label"],
            "drivers": meta["drivers"],
            "rep_tickers": meta["rep_tickers"],
            "score": res["score"],
            "direction": res["direction"],
            "direction_label": res["direction_label"],
            "trace": res["trace"],
            "mode": "PROPOSAL_ONLY",
        }
    return out


def build_macro_overlay_hint(
    sentiment: dict[str, Any],
    sector_hints: dict[str, dict[str, Any]],
    flow_report: dict[str, Any],
    market_data: dict[str, Any],
) -> dict[str, Any]:
    """
    기존 매크로 브레이크(ALLOW / REDUCE / BLOCK)에 대한 장전 참고 보정 제안(overlay_hint).
    본체 매크로 상태를 절대 직접 덮어쓰지 않고 PROPOSAL_ONLY 권고만 생성한다.
    """
    macro_liq = flow_report.get("macro_liquidity") if isinstance(flow_report.get("macro_liquidity"), dict) else {}
    base_signal = str(macro_liq.get("macro_signal") or "").strip().upper()
    base_score = _to_float(macro_liq.get("liquidity_score"))
    base_trade_date = macro_liq.get("trade_date")
    base_source = "flow_agent_latest" if base_signal in ("ALLOW", "REDUCE", "BLOCK") else None

    if base_source is None:
        brief = market_data.get("briefing") if isinstance(market_data.get("briefing"), dict) else {}
        m_score = _to_float(brief.get("score"))
        if m_score is not None:
            base_score = m_score
            base_signal = "ALLOW" if m_score >= 70.0 else ("REDUCE" if m_score >= 50.0 else "BLOCK")
            base_trade_date = market_data.get("latest_trade_date")
            base_source = "market_data"
        else:
            base_signal = "UNKNOWN"
            base_source = "UNAVAILABLE"

    regime = sentiment.get("regime", "NEUTRAL")
    s_score = sentiment.get("sentiment_score")
    tailwind_sectors = [v["sector_label"] for v in sector_hints.values() if v.get("direction") == "TAILWIND"]
    headwind_sectors = [v["sector_label"] for v in sector_hints.values() if v.get("direction") == "HEADWIND"]

    if s_score is None:
        action = "HOLD_BASE_DATA_NEEDED"
        label = "기존 매크로 유지 (글로벌 데이터 부족)"
        rationale = "글로벌 오버나이트 지표 결측으로 장전 보정 제안을 생략하고 기존 매크로 브레이크 기준을 유지합니다."
    elif base_signal == "BLOCK":
        if regime == "RISK_ON":
            action = "KEEP_BLOCK_OBSERVE_REBOUND"
            label = "BLOCK 유지 · 기술적 반등 관찰만"
            rationale = f"야간 글로벌 심리({s_score:.1f}pt, RISK_ON)는 우호적이나 국내 매크로 BLOCK 상태이므로 추격 매수 금지·기존 보유 점검 우선."
        else:
            action = "REINFORCE_DEFENSIVE"
            label = "BLOCK 방어 강화"
            rationale = f"국내 매크로 BLOCK + 야간 심리 {regime}({s_score:.1f}pt) 동반 부담 — 장초반 신규 진입 보류 권고."
    elif base_signal == "REDUCE":
        if regime == "RISK_OFF":
            action = "TIGHTEN_OPENING_CAUTION"
            label = "장초반 보수적 축소 경계 (REDUCE 강화 제안)"
            rationale = f"국내 매크로 REDUCE 구간에서 야간 RISK_OFF({s_score:.1f}pt) 겹침 — 시초가 추격 금지 및 방어적 관망 제안."
        elif regime == "RISK_ON":
            action = "SELECTIVE_SECTOR_WATCH"
            label = "REDUCE 유지 · 순풍 섹터 선별 관찰"
            tw_txt = ", ".join(tailwind_sectors) if tailwind_sectors else "강세 주도주"
            rationale = f"야간 RISK_ON({s_score:.1f}pt)이나 국내 매크로 REDUCE 유지 — {tw_txt} 중심 제한적 분할 관찰만 제안."
        else:
            action = "HOLD_BASE_SELECTIVE"
            label = "REDUCE 기준 유지 · 섹터 차별화 대응"
            tw_txt = ", ".join(tailwind_sectors) if tailwind_sectors else "없음"
            hw_txt = ", ".join(headwind_sectors) if headwind_sectors else "없음"
            rationale = f"야간 중립({s_score:.1f}pt) — 기존 REDUCE 원칙 유지 (순풍: {tw_txt} / 역풍: {hw_txt})."
    elif base_signal == "ALLOW":
        if regime == "RISK_OFF":
            action = "TEMPORARY_OPENING_CAUTION"
            label = "ALLOW 유지 · 시초가 변동성 확인 후 분할"
            rationale = f"국내 매크로는 ALLOW이나 야간 RISK_OFF({s_score:.1f}pt) 충격 — 장초반 30분 수급 안정 확인 후 분할 접근 제안."
        elif regime == "RISK_ON":
            action = "ALIGNED_CONSTRUCTIVE"
            label = "ALLOW + 야간 RISK_ON 동조 우호"
            rationale = f"국내 ALLOW + 야간 RISK_ON({s_score:.1f}pt) 우호 정렬 — 기존 계획 비중 내 주도 섹터 대응 검토."
        else:
            action = "HOLD_BASE"
            label = "ALLOW 기준 유지"
            rationale = f"야간 중립({s_score:.1f}pt) — 기존 매크로 ALLOW 원칙 유지."
    else:
        action = "HOLD_BASE_DATA_NEEDED"
        label = "기준 매크로 미확인 — 오버나이트 참고만"
        rationale = f"기준 매크로 브레이크 미확인 상태 — 야간 심리 {regime}({s_score:.1f}pt) 참고용 표시."

    return {
        "mode": "PROPOSAL_ONLY",
        "auto_execute": False,
        "overrides_base_macro": False,
        "base_macro_signal": base_signal,
        "base_macro_score": base_score,
        "base_macro_trade_date": base_trade_date,
        "base_macro_source": base_source,
        "overnight_regime": regime,
        "overnight_sentiment_score": s_score,
        "overlay_action": action,
        "overlay_label": label,
        "tailwind_sectors": tailwind_sectors,
        "headwind_sectors": headwind_sectors,
        "rationale": rationale,
    }


def _collect_closed_kr_realized_map(
    snapshot: dict[str, Any],
    market_data: dict[str, Any],
    valuation_data: dict[str, Any],
    now_dt: datetime,
) -> dict[str, dict[str, Any]]:
    """
    장마감 완료된 거래일별 국내 지수(KOSPI/KOSDAQ) 및 4대 섹터 대표주 실제 등락률 맵 구축.
    - 오늘(KST) 날짜는 15:40 KST 이후이거나 market_data.latest_trade_date == today일 때만 확정 종가로 인정
      (장전 07:45 또는 장중 시세 오매칭 방지).
    """
    today_kst = now_dt.strftime("%Y-%m-%d")
    market_closed_today = (now_dt.hour > 15) or (now_dt.hour == 15 and now_dt.minute >= 40)
    md_date = str(market_data.get("latest_trade_date") or "").strip()[:10]

    def _is_closed_date(d_str: str) -> bool:
        if not d_str:
            return False
        if d_str < today_kst:
            return True
        if d_str == today_kst:
            return market_closed_today or (md_date == today_kst)
        return False

    by_date: dict[str, dict[str, Any]] = {}

    def _ensure(d_str: str) -> dict[str, Any]:
        if d_str not in by_date:
            by_date[d_str] = {
                "trade_date": d_str,
                "kospi_pct": None,
                "kosdaq_pct": None,
                "sector_returns": {k: None for k in SECTOR_META},
                "_sector_buckets": {k: [] for k in SECTOR_META},
                "sources": [],
            }
        return by_date[d_str]

    # 1) market_data.json KPI (최신 확정일)
    kpi = market_data.get("kpi") if isinstance(market_data.get("kpi"), dict) else {}
    if md_date and _is_closed_date(md_date):
        slot = _ensure(md_date)
        kp = _to_float(kpi.get("kospi_pct"))
        kq = _to_float(kpi.get("kosdaq_pct"))
        if kp is not None:
            slot["kospi_pct"] = kp
        if kq is not None:
            slot["kosdaq_pct"] = kq
        slot["sources"].append("market_data")

    # 2) snapshot.kr_index_history (^KS11, ^KQ11)
    kr_hist = snapshot.get("kr_index_history") if isinstance(snapshot.get("kr_index_history"), dict) else {}
    for idx_key, field in (("KOSPI", "kospi_pct"), ("KOSDAQ", "kosdaq_pct")):
        series = kr_hist.get(idx_key)
        if not isinstance(series, list):
            continue
        for item in series:
            if not isinstance(item, dict):
                continue
            d_str = str(item.get("trade_date") or "").strip()[:10]
            pct = _to_float(item.get("change_pct"))
            if not d_str or pct is None or not _is_closed_date(d_str):
                continue
            slot = _ensure(d_str)
            if slot[field] is None:
                slot[field] = pct
                if "yahoo_kr_index" not in slot["sources"]:
                    slot["sources"].append("yahoo_kr_index")

    # 3) snapshot.kr_sector_rep_history (섹터 대표주 일별 실측 등락률)
    rep_hist = snapshot.get("kr_sector_rep_history") if isinstance(snapshot.get("kr_sector_rep_history"), dict) else {}
    for _, rep_obj in rep_hist.items():
        if not isinstance(rep_obj, dict):
            continue
        sec_key = str(rep_obj.get("sector") or "")
        if sec_key not in SECTOR_META:
            continue
        series = rep_obj.get("series")
        if not isinstance(series, list):
            continue
        for item in series:
            if not isinstance(item, dict):
                continue
            d_str = str(item.get("trade_date") or "").strip()[:10]
            pct = _to_float(item.get("change_pct"))
            if not d_str or pct is None or not _is_closed_date(d_str):
                continue
            slot = _ensure(d_str)
            slot["_sector_buckets"][sec_key].append(pct)
            if "yahoo_sector_rep" not in slot["sources"]:
                slot["sources"].append("yahoo_sector_rep")

    # 4) valuation_data.json 당일 스냅샷 보완 (날짜 정확히 일치 시에만)
    val_updated = str(valuation_data.get("updated_at") or "").strip()[:10]
    val_stocks = ((valuation_data.get("valuation") or {}).get("stocks") or []) if isinstance(valuation_data, dict) else []
    if val_updated and _is_closed_date(val_updated) and isinstance(val_stocks, list):
        ticker_to_sec = {
            tk: sec_key
            for sec_key, meta in SECTOR_META.items()
            for tk in meta["rep_tickers"]
        }
        slot = _ensure(val_updated)
        for st in val_stocks:
            if not isinstance(st, dict):
                continue
            tk = str(st.get("ticker") or "").zfill(6)
            sec_key = ticker_to_sec.get(tk)
            chg = _to_float(st.get("chg_pct"))
            if sec_key and chg is not None and not slot["_sector_buckets"][sec_key]:
                slot["_sector_buckets"][sec_key].append(chg)

    # 섹터 평균 확정
    cleaned: dict[str, dict[str, Any]] = {}
    for d_str, slot in by_date.items():
        sec_out: dict[str, float | None] = {}
        for sec_key in SECTOR_META:
            vals = slot["_sector_buckets"][sec_key]
            sec_out[sec_key] = round(sum(vals) / len(vals), 3) if vals else None
        cleaned[d_str] = {
            "matched": slot["kospi_pct"] is not None or slot["kosdaq_pct"] is not None,
            "trade_date": d_str,
            "kospi_pct": slot["kospi_pct"],
            "kosdaq_pct": slot["kosdaq_pct"],
            "sector_returns": sec_out,
            "match_source": "+".join(slot["sources"]) if slot["sources"] else None,
        }
    return cleaned


def load_overnight_ledger(path: str = DEFAULT_LEDGER_PATH) -> list[dict[str, Any]]:
    if not path or not os.path.exists(path):
        return []
    rows: list[dict[str, Any]] = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
                if isinstance(obj, dict) and obj.get("record_key"):
                    rows.append(obj)
            except Exception:
                continue
    return rows


def upsert_overnight_ledger(
    new_record: dict[str, Any],
    realized_map: dict[str, dict[str, Any]],
    ledger_path: str = DEFAULT_LEDGER_PATH,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """
    record_key 기준 중복 없이 upsert + 기존 미매칭 과거 행에 장마감 실측치(realized_kr) 백필.
    atomic write(.tmp + os.replace)로 저장.
    """
    existing = load_overnight_ledger(ledger_path)
    by_key: dict[str, dict[str, Any]] = {}
    for row in existing:
        rk = str(row.get("record_key") or "").strip()
        if rk:
            by_key[rk] = row

    rk_new = str(new_record["record_key"])
    existed = rk_new in by_key
    if existed:
        # 이미 매칭된 실측 데이터가 있으면 보존
        prev_real = by_key[rk_new].get("realized_kr")
        merged = dict(new_record)
        if isinstance(prev_real, dict) and prev_real.get("matched") and not (merged.get("realized_kr") or {}).get("matched"):
            merged["realized_kr"] = prev_real
        by_key[rk_new] = merged
    else:
        by_key[rk_new] = dict(new_record)

    # 모든 원장 행에 대해 장마감 실측치 매칭/갱신
    newly_matched = 0
    for rk, row in by_key.items():
        target_dt = str(row.get("target_kr_trade_date") or rk)[:10]
        cur_real = row.get("realized_kr") if isinstance(row.get("realized_kr"), dict) else {}
        if target_dt in realized_map and realized_map[target_dt].get("matched"):
            was_matched = bool(cur_real.get("matched"))
            row["realized_kr"] = realized_map[target_dt]
            if not was_matched:
                newly_matched += 1
        elif "realized_kr" not in row or row["realized_kr"] is None:
            row["realized_kr"] = {
                "matched": False,
                "trade_date": target_dt,
                "kospi_pct": None,
                "kosdaq_pct": None,
                "sector_returns": {k: None for k in SECTOR_META},
                "match_source": None,
            }

    ordered = [by_key[k] for k in sorted(by_key.keys())]
    lines = [json.dumps(r, ensure_ascii=False) for r in ordered]
    _write_text_atomic(ledger_path, ("\n".join(lines) + "\n") if lines else "")

    stats = {
        "total_records": len(ordered),
        "action": "updated" if existed else "appended",
        "newly_matched_count": newly_matched,
        "unique_record_keys": len(by_key),
        "duplicate_count": 0,
    }
    return ordered, stats


def compute_learning_metrics(
    ledger_rows: list[dict[str, Any]],
    min_samples: int = MIN_LEARNING_SAMPLES,
) -> dict[str, Any]:
    """
    누적 원장 기반 방향 적중률(hit_rate_pct) 및 섹터별 상관계수(correlation)·민감도(beta) 학습.
    - 검증 가능 표본 < min_samples(20)이면 learning_status = "INSUFFICIENT_HISTORY" (허위 적중률 금지).
    - 표본 >= min_samples이면 실측 방향 적중률 및 섹터별 상관계수/beta 자동 산출.
    """
    verifiable: list[dict[str, Any]] = []
    for row in ledger_rows:
        if not isinstance(row, dict):
            continue
        real = row.get("realized_kr") if isinstance(row.get("realized_kr"), dict) else {}
        s_score = _to_float(row.get("sentiment_score"))
        kospi_pct = _to_float(real.get("kospi_pct"))
        if real.get("matched") and s_score is not None and kospi_pct is not None:
            verifiable.append(row)

    n_total = len(ledger_rows)
    n_ver = len(verifiable)

    if n_ver < min_samples:
        sector_placeholder = {
            sec_key: {
                "sector_label": meta["label"],
                "sample_count": 0,
                "status": "INSUFFICIENT_HISTORY",
                "hit_rate_pct": None,
                "correlation": None,
                "beta": None,
            }
            for sec_key, meta in SECTOR_META.items()
        }
        # 섹터별 현재 확보된 실측 표본 수만 정직하게 집계
        for row in verifiable:
            sec_preds = row.get("sector_predictions") if isinstance(row.get("sector_predictions"), dict) else {}
            sec_reals = ((row.get("realized_kr") or {}).get("sector_returns") or {})
            for sec_key in SECTOR_META:
                p_sc = _to_float((sec_preds.get(sec_key) or {}).get("score"))
                r_pct = _to_float(sec_reals.get(sec_key))
                if p_sc is not None and r_pct is not None:
                    sector_placeholder[sec_key]["sample_count"] += 1

        return {
            "mode": "PROPOSAL_ONLY",
            "auto_apply_weights": False,
            "learning_status": "INSUFFICIENT_HISTORY",
            "min_samples_required": min_samples,
            "total_ledger_records": n_total,
            "verifiable_samples": n_ver,
            "sample_progress": f"{n_ver}/{min_samples}",
            "hit_rate_pct": None,
            "regime_directional_hit_rate_pct": None,
            "sentiment_kospi_correlation": None,
            "sentiment_kospi_beta": None,
            "sector_metrics": sector_placeholder,
            "note": f"검증 가능 표본 {n_ver}/{min_samples}거래일 (20거래일 미만 — 허위 적중률·민감도 산출 금지, 표본 축적 중)",
        }

    # 표본 >= 20거래일: 방향 적중률 및 상관계수/민감도(beta) 실측 산출
    x_sent = []
    y_kospi = []
    overall_hits = 0
    overall_denom = 0
    regime_hits = 0
    regime_denom = 0

    for row in verifiable:
        s_score = _to_float(row.get("sentiment_score"))
        kospi_pct = _to_float((row.get("realized_kr") or {}).get("kospi_pct"))
        regime = str(row.get("regime") or "NEUTRAL")
        if s_score is None or kospi_pct is None:
            continue
        centered = s_score - 50.0
        x_sent.append(centered)
        y_kospi.append(kospi_pct)

        if centered != 0.0 and kospi_pct != 0.0:
            overall_denom += 1
            if (centered > 0.0 and kospi_pct > 0.0) or (centered < 0.0 and kospi_pct < 0.0):
                overall_hits += 1

        if regime in ("RISK_ON", "RISK_OFF") and kospi_pct != 0.0:
            regime_denom += 1
            if (regime == "RISK_ON" and kospi_pct > 0.0) or (regime == "RISK_OFF" and kospi_pct < 0.0):
                regime_hits += 1

    hit_rate_pct = round((overall_hits / overall_denom) * 100.0, 2) if overall_denom > 0 else None
    regime_hit_rate_pct = round((regime_hits / regime_denom) * 100.0, 2) if regime_denom > 0 else None

    arr_x = np.asarray(x_sent, dtype=float)
    arr_y = np.asarray(y_kospi, dtype=float)
    corr_val: float | None = None
    beta_val: float | None = None
    if len(arr_x) >= 2 and float(np.std(arr_x)) > 1e-12 and float(np.std(arr_y)) > 1e-12:
        c = float(np.corrcoef(arr_x, arr_y)[0, 1])
        if not math.isnan(c) and not math.isinf(c):
            corr_val = round(c, 4)
        var_x = float(np.var(arr_x, ddof=1))
        if var_x > 1e-12:
            cov_xy = float(np.cov(arr_x, arr_y, ddof=1)[0, 1])
            b = cov_xy / var_x
            if not math.isnan(b) and not math.isinf(b):
                beta_val = round(b, 4)

    # 섹터별 적중률 · 상관계수 · 민감도(beta)
    sector_metrics: dict[str, dict[str, Any]] = {}
    for sec_key, meta in SECTOR_META.items():
        sx: list[float] = []
        sy: list[float] = []
        s_hits = 0
        s_denom = 0
        for row in verifiable:
            sec_preds = row.get("sector_predictions") if isinstance(row.get("sector_predictions"), dict) else {}
            sec_reals = ((row.get("realized_kr") or {}).get("sector_returns") or {})
            p_sc = _to_float((sec_preds.get(sec_key) or {}).get("score"))
            r_pct = _to_float(sec_reals.get(sec_key))
            if p_sc is None or r_pct is None:
                continue
            sx.append(p_sc)
            sy.append(r_pct)
            if p_sc != 0.0 and r_pct != 0.0:
                s_denom += 1
                if (p_sc > 0.0 and r_pct > 0.0) or (p_sc < 0.0 and r_pct < 0.0):
                    s_hits += 1

        if len(sx) < min_samples:
            sector_metrics[sec_key] = {
                "sector_label": meta["label"],
                "sample_count": len(sx),
                "status": "INSUFFICIENT_HISTORY",
                "hit_rate_pct": None,
                "correlation": None,
                "beta": None,
            }
            continue

        ax = np.asarray(sx, dtype=float)
        ay = np.asarray(sy, dtype=float)
        scorr: float | None = None
        sbeta: float | None = None
        if float(np.std(ax)) > 1e-12 and float(np.std(ay)) > 1e-12:
            c = float(np.corrcoef(ax, ay)[0, 1])
            if not math.isnan(c) and not math.isinf(c):
                scorr = round(c, 4)
        var_ax = float(np.var(ax, ddof=1))
        if var_ax > 1e-12:
            b = float(np.cov(ax, ay, ddof=1)[0, 1]) / var_ax
            if not math.isnan(b) and not math.isinf(b):
                sbeta = round(b, 4)

        sector_metrics[sec_key] = {
            "sector_label": meta["label"],
            "sample_count": len(sx),
            "status": "ACTIVE",
            "hit_rate_pct": round((s_hits / s_denom) * 100.0, 2) if s_denom > 0 else None,
            "correlation": scorr,
            "beta": sbeta,
        }

    return {
        "mode": "PROPOSAL_ONLY",
        "auto_apply_weights": False,
        "learning_status": "ACTIVE",
        "min_samples_required": min_samples,
        "total_ledger_records": n_total,
        "verifiable_samples": n_ver,
        "sample_progress": f"{n_ver}/{min_samples}",
        "hit_rate_pct": hit_rate_pct,
        "regime_directional_hit_rate_pct": regime_hit_rate_pct,
        "sentiment_kospi_correlation": corr_val,
        "sentiment_kospi_beta": beta_val,
        "sector_metrics": sector_metrics,
        "note": f"검증 표본 {n_ver}거래일 확보 — 방향 적중률 및 섹터별 상관계수·민감도(beta) 실측 산출 완료 (PROPOSAL_ONLY)",
    }


def run_overnight_agent(
    snapshot_path: str = DEFAULT_SNAPSHOT_PATH,
    flow_report_path: str = DEFAULT_FLOW_REPORT_PATH,
    market_data_path: str = DEFAULT_MARKET_DATA_PATH,
    valuation_data_path: str = DEFAULT_VALUATION_DATA_PATH,
    output_json_path: str = DEFAULT_OUTPUT_JSON_PATH,
    ledger_path: str = DEFAULT_LEDGER_PATH,
    now_dt: datetime | None = None,
) -> dict[str, Any]:
    """
    오버나이트 에이전트 실행 -> reports/overnight_latest.json & reports/overnight_ledger.jsonl 생성.
    """
    cur_dt = now_dt if now_dt is not None else _now_kst()
    generated_at = _now_kst_str(cur_dt)
    today_kst = cur_dt.strftime("%Y-%m-%d")

    snapshot = _load_json(snapshot_path, default={})
    flow_report = _load_json(flow_report_path, default={})
    market_data = _load_json(market_data_path, default={})
    valuation_data = _load_json(valuation_data_path, default={})

    sentiment = evaluate_global_sentiment(snapshot)
    sector_hints = evaluate_sector_hints(snapshot)
    overlay_hint = build_macro_overlay_hint(sentiment, sector_hints, flow_report, market_data)

    us_trade_date = snapshot.get("latest_us_trade_date")
    target_kr_trade_date = _next_weekday_str(us_trade_date, today_kst)

    # 원장 기록용 스냅샷 핵심 입력값 요약
    futures_obj = snapshot.get("kospi200_night_futures") if isinstance(snapshot.get("kospi200_night_futures"), dict) else {}
    overnight_inputs = {
        "SP500": _get_symbol_metric(snapshot, "SP500", "change_pct"),
        "NASDAQ": _get_symbol_metric(snapshot, "NASDAQ", "change_pct"),
        "SOX": _get_symbol_metric(snapshot, "SOX", "change_pct"),
        "VIX_close": _get_symbol_metric(snapshot, "VIX", "close"),
        "VIX_pct": _get_symbol_metric(snapshot, "VIX", "change_pct"),
        "US10Y_close": _get_symbol_metric(snapshot, "US10Y", "close"),
        "US10Y_bp": _get_symbol_metric(snapshot, "US10Y", "change_bp"),
        "EWY": _get_symbol_metric(snapshot, "EWY", "change_pct"),
        "USDKRW_close": _get_symbol_metric(snapshot, "USDKRW", "close"),
        "USDKRW_pct": _get_symbol_metric(snapshot, "USDKRW", "change_pct"),
        "TSLA": _get_symbol_metric(snapshot, "TSLA", "change_pct"),
        "LIT": _get_symbol_metric(snapshot, "LIT", "change_pct"),
        "XBI": _get_symbol_metric(snapshot, "XBI", "change_pct"),
        "KOSPI200_NIGHT_FUTURES": _to_float(futures_obj.get("change_pct")),
    }

    realized_map = _collect_closed_kr_realized_map(snapshot, market_data, valuation_data, cur_dt)

    ledger_record: dict[str, Any] = {
        "record_key": target_kr_trade_date,
        "target_kr_trade_date": target_kr_trade_date,
        "us_trade_date": us_trade_date,
        "recorded_at_kst": generated_at,
        "futures_source": sentiment["futures_source"],
        "kr_proxy_used": sentiment["kr_proxy_used"],
        "sentiment_score": sentiment["sentiment_score"],
        "regime": sentiment["regime"],
        "base_macro_signal": overlay_hint["base_macro_signal"],
        "overlay_action": overlay_hint["overlay_action"],
        "overnight_inputs": overnight_inputs,
        "sector_predictions": {
            sec_key: {
                "score": sec_val["score"],
                "direction": sec_val["direction"],
            }
            for sec_key, sec_val in sector_hints.items()
        },
        "realized_kr": realized_map.get(
            target_kr_trade_date,
            {
                "matched": False,
                "trade_date": target_kr_trade_date,
                "kospi_pct": None,
                "kosdaq_pct": None,
                "sector_returns": {k: None for k in SECTOR_META},
                "match_source": None,
            },
        ),
    }

    all_ledger_rows, ledger_stats = upsert_overnight_ledger(
        new_record=ledger_record,
        realized_map=realized_map,
        ledger_path=ledger_path,
    )
    learning_summary = compute_learning_metrics(all_ledger_rows, min_samples=MIN_LEARNING_SAMPLES)

    report: dict[str, Any] = {
        "schema_version": "track-radar-overnight-agent/1.0",
        "generated_at_kst": generated_at,
        "target_kr_trade_date": target_kr_trade_date,
        "us_trade_date": us_trade_date,
        "guardrails": dict(GUARDRAIL_POLICY),
        "mode": "PROPOSAL_ONLY",
        "auto_execute": False,
        "source_snapshot": {
            "path": os.path.relpath(snapshot_path, ROOT_DIR).replace("\\", "/") if os.path.isabs(snapshot_path) else snapshot_path,
            "collected_at_kst": snapshot.get("collected_at_kst"),
            "stale": bool(snapshot.get("stale", True)),
            "all_failed_fallback": bool(snapshot.get("all_failed_fallback", False)),
            "futures_source": sentiment["futures_source"],
            "stats": snapshot.get("stats") or {},
        },
        "global_sentiment": sentiment,
        "overnight_inputs": overnight_inputs,
        "sector_hints": sector_hints,
        "overlay_hint": overlay_hint,
        "ledger_summary": ledger_stats,
        "learning_summary": learning_summary,
    }

    _write_json_atomic(output_json_path, report)
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="장전 글로벌 오버나이트 판정 & 학습 에이전트")
    parser.add_argument("--snapshot", default=DEFAULT_SNAPSHOT_PATH)
    parser.add_argument("--output", default=DEFAULT_OUTPUT_JSON_PATH)
    parser.add_argument("--ledger", default=DEFAULT_LEDGER_PATH)
    args = parser.parse_args()

    try:
        report = run_overnight_agent(
            snapshot_path=args.snapshot,
            output_json_path=args.output,
            ledger_path=args.ledger,
        )
        gs = report["global_sentiment"]
        ov = report["overlay_hint"]
        ls = report["learning_summary"]
        print(
            f"[overnight_agent] target_kr={report['target_kr_trade_date']} us_date={report['us_trade_date']} "
            f"score={gs['sentiment_score']} regime={gs['regime']} proxy={gs['kr_proxy_used']} "
            f"overlay={ov['overlay_action']} (base={ov['base_macro_signal']}) "
            f"learning={ls['learning_status']} ({ls['sample_progress']})"
        )
        for sec_key, sec in report["sector_hints"].items():
            print(f"  - {sec['sector_label']} ({sec_key}): {sec['direction']} score={sec['score']}")
        return 0
    except Exception as exc:
        print(f"[overnight_agent] WARN unexpected error (safe exit 0): {exc}", file=sys.stderr)
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
