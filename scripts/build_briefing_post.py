#!/usr/bin/env python3
"""
시황 일지(블로그형 누적 피드) 자동 생성기 (scripts/build_briefing_post.py)
- 이미 생성된 로컬 JSON/리포트만 읽기 전용으로 조합해 '투자의 현인' 톤의 장전(morning)/장마감(closing)
  브리핑 포스트를 월별 분할 파일에 중복 없이(id = YYYY-MM-DD_slot) 누적 저장한다.
- 입력 (읽기 전용, 네트워크 호출 없음):
  · reports/overnight_latest.json
  · data/market_data.json
  · reports/flow_agent_latest.json
  · reports/risk_agent_latest.json
  · data/dart_events_snapshots.json
  · data/news_events_snapshots.json
- 출력 (atomic write: .tmp + os.replace):
  · data/briefings/YYYY-MM.json  (해당 월 포스트 본문 배열)
  · data/briefings/index.json    (월 목록 + 최신 글 메타 요약)
- [절대 가드레일]
  · 미갱신/결측 데이터 추측·합성 금지 -> 원천 기준일(as_of_date) 그대로 표기, 결측은 null 유지
  · PROPOSAL_ONLY / 자동매매 지시 없음
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from typing import Any

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(SCRIPT_DIR)
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

OVERNIGHT_PATH = os.path.join(REPORTS_DIR, "overnight_latest.json")
MARKET_DATA_PATH = os.path.join(DATA_DIR, "market_data.json")
FLOW_REPORT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
RISK_REPORT_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")
DART_EVENTS_PATH = os.path.join(DATA_DIR, "dart_events_snapshots.json")
NEWS_EVENTS_PATH = os.path.join(DATA_DIR, "news_events_snapshots.json")
DEFAULT_BRIEFINGS_DIR = os.path.join(DATA_DIR, "briefings")

KST = timezone(timedelta(hours=9))
MONTH_RE = re.compile(r"^\d{4}-\d{2}$")
SLOT_ORDER = {"closing": 0, "morning": 1}


def _now_kst() -> datetime:
    return datetime.now(KST)


def _now_kst_str(dt: datetime | None = None) -> str:
    cur = dt if dt is not None else _now_kst()
    return cur.strftime("%Y-%m-%d %H:%M KST")


def _to_float(val: Any) -> float | None:
    if val is None or val == "" or isinstance(val, bool):
        return None
    try:
        f = float(val)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except Exception:
        return None


def _load_json(path: str) -> dict[str, Any]:
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_json_atomic(path: str, payload: dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp_path, path)


def _fmt_pct(val: float | None, digits: int = 2) -> str:
    if val is None:
        return "-"
    return f"{val:+.{digits}f}%"


def _fmt_eok(val: float | None) -> str:
    if val is None:
        return "-"
    rounded = int(round(val))
    sign = "+" if rounded > 0 else ""
    return f"{sign}{rounded:,}억"


def _fmt_krw(val: float | None) -> str:
    if val is None or val <= 0:
        return "-"
    return f"{int(round(val)):,}원"


def _build_weather_and_sage(
    slot: str,
    macro_sig: str,
    ov_regime: str | None,
    ov_score: float | None,
    kospi_pct: float | None,
    credit_ratio: float | None,
    deposit_tril: float | None,
    hold_reverify_cnt: int,
) -> tuple[str, str, str, list[dict[str, str]]]:
    """
    초보자도 쉽게 이해할 수 있는 '투자의 현인' 한 줄 날씨 비유 + 제목 + 핵심 요약 + 용어 풀이 생성.
    실제 로드된 수치만 근거로 삼아 과장·추측 없이 작성한다.
    """
    is_morning = slot == "morning"
    credit_note = (
        f"신용비율(T+1)은 {credit_ratio:.1f}%로 빚투 과열 경계선(35%) 아래에 머물러 있지만"
        if (credit_ratio is not None and credit_ratio < 35.0)
        else (
            f"신용비율(T+1)이 {credit_ratio:.1f}%로 빚투 부담이 커진 구간이므로"
            if credit_ratio is not None
            else "신용비율(T+1) 최신 집계를 확인하며"
        )
    )
    dep_note = (
        f"증시 대기 실탄인 고객예탁금(T+1)은 {deposit_tril:.2f}조 원 수준"
        if deposit_tril is not None
        else "고객예탁금(T+1) 집계 대기 상태"
    )

    if is_morning:
        if ov_regime == "RISK_OFF":
            weather = "밤사이 해외 증시에 차가운 소나기가 지나간 아침입니다. 우산(현금 비중)을 챙기고 발밑이 단단한지 먼저 확인하세요."
            title = "장전 시황 일지 · 해외 소나기 경계, 현금 우산 챙기는 아침"
        elif ov_regime == "RISK_ON":
            weather = "밤사이 미국장 햇살이 반짝인 아침이지만, 국내 신호등이 아직 노란불이라면 섣불리 달리지 말고 천천히 걸어가세요."
            title = "장전 시황 일지 · 해외 훈풍 속 국내 신호등 확인하는 아침"
        else:
            weather = "구름이 듬성듬성 낀 흐린 아침입니다. 바람 방향이 확실해질 때까지 서두르지 않고 지켜보는 인내심이 보약입니다."
            title = "장전 시황 일지 · 구름 낀 혼조 출발, 인내심 점검의 아침"

        ov_txt = (
            f"야간 글로벌 심리는 {ov_regime}({ov_score:.1f}점)"
            if (ov_regime and ov_score is not None)
            else "야간 글로벌 스냅샷 확인 중"
        )
        sage = (
            f"{ov_txt}, 국내 매크로 브레이크는 {macro_sig} 구간입니다. "
            f"시초가 분위기에 휩쓸려 추격 매수하기보다, {credit_note} "
            f"안전마진이 확보된 종목만 분할로 살피고 빚투(신용·미수)는 멀리하는 하루로 삼으세요."
        )
    else:
        if kospi_pct is not None and kospi_pct <= -1.5:
            weather = "장중 비바람이 거셌던 저녁입니다. 흔들린 가격보다 기업의 체력과 안전마진이 그대로인지 차분히 점검할 시간입니다."
            title = "장마감 시황 일지 · 비바람 지난 뒤 안전마진 점검의 저녁"
        elif kospi_pct is not None and kospi_pct >= 1.5:
            weather = "오랜만에 맑은 햇살이 비춘 저녁입니다. 기분 좋은 날일수록 들뜨지 말고 원칙과 비중 상한을 다시 확인하세요."
            title = "장마감 시황 일지 · 햇살 비춘 장세, 비중 원칙 복기의 저녁"
        else:
            weather = "구름 사이로 햇살이 오가는 변덕스러운 날씨의 저녁입니다. 조급함을 내려놓고 내일의 씨앗을 고르는 복기가 중요합니다."
            title = "장마감 시황 일지 · 변덕스러운 장세 속 차분한 복기의 저녁"

        kp_txt = f"코스피 {_fmt_pct(kospi_pct)}" if kospi_pct is not None else "코스피 마감 집계 확인 중"
        reverify_txt = (
            f" 보유 종목 중 재검증 대상({hold_reverify_cnt}종목)은 추격보다 실적·공시 전제 확인이 우선입니다."
            if hold_reverify_cnt > 0
            else " 보유 종목의 가격 안전마진과 수급 흐름을 차분히 기록해 두세요."
        )
        sage = (
            f"기준일 {kp_txt}, 국내 매크로 브레이크는 {macro_sig} 상태입니다. "
            f"{dep_note}이며, {credit_note} 무리한 빚투를 피하고 인내심 있게 기다리는 태도가 장기 수익을 지킵니다."
            f"{reverify_txt}"
        )

    tips = [
        {
            "term": "안전마진 (1층 선행 적정가)",
            "explain": "기업의 예상 이익과 순자산으로 계산한 제값보다 현재 주가가 얼마나 싼지 보여줍니다. 쌀수록 손실 위험을 줄여주는 방패가 됩니다.",
        },
        {
            "term": "예탁금 · 신용비율 (T+1)",
            "explain": "예탁금은 주식 계좌에 대기 중인 '새 현금(실탄)', 신용융자는 빌려서 산 '빚투'입니다. 통계는 결제 기준 하루 늦게(T+1) 확정됩니다.",
        },
        {
            "term": "매크로 브레이크 (ALLOW / REDUCE / BLOCK)",
            "explain": "시장 전체 유동성 신호등입니다. 노란불(REDUCE)에서는 한 번에 몰아 사지 않고 비중을 줄여 천천히 대응합니다.",
        },
    ]
    return title, weather, sage, tips


def build_briefing_post(
    slot: str = "auto",
    post_date: str | None = None,
    briefings_dir: str = DEFAULT_BRIEFINGS_DIR,
    now_dt: datetime | None = None,
) -> dict[str, Any]:
    cur_dt = now_dt if now_dt is not None else _now_kst()
    resolved_slot = slot.strip().lower()
    if resolved_slot not in ("morning", "closing"):
        resolved_slot = "morning" if (cur_dt.hour < 15 or (cur_dt.hour == 15 and cur_dt.minute < 30)) else "closing"

    resolved_date = (post_date or cur_dt.strftime("%Y-%m-%d")).strip()[:10]
    month_key = resolved_date[:7]
    if not MONTH_RE.match(month_key):
        raise ValueError(f"Invalid date format: {resolved_date}")

    post_id = f"{resolved_date}_{resolved_slot}"
    generated_at = _now_kst_str(cur_dt)

    # 읽기 전용 원천 JSON 로드
    overnight = _load_json(OVERNIGHT_PATH)
    market = _load_json(MARKET_DATA_PATH)
    flow = _load_json(FLOW_REPORT_PATH)
    risk = _load_json(RISK_REPORT_PATH)
    dart_doc = _load_json(DART_EVENTS_PATH)
    news_doc = _load_json(NEWS_EVENTS_PATH)

    kpi = market.get("kpi") if isinstance(market.get("kpi"), dict) else {}
    briefing = market.get("briefing") if isinstance(market.get("briefing"), dict) else {}
    daily_table = market.get("daily_table") if isinstance(market.get("daily_table"), list) else []
    d0 = daily_table[0] if daily_table and isinstance(daily_table[0], dict) else {}
    last5 = [r for r in daily_table[:5] if isinstance(r, dict)]

    def _sum5(key: str) -> float | None:
        vals = [_to_float(r.get(key)) for r in last5]
        valid = [v for v in vals if v is not None]
        return round(sum(valid), 1) if valid else None

    macro_liq = flow.get("macro_liquidity") if isinstance(flow.get("macro_liquidity"), dict) else {}
    macro_brake = risk.get("macro_brake") if isinstance(risk.get("macro_brake"), dict) else {}
    macro_sig = str(macro_brake.get("signal") or macro_liq.get("macro_signal") or "REDUCE").upper()
    macro_lbl = str(macro_brake.get("label") or macro_liq.get("macro_label") or "비중 축소")
    macro_score = _to_float(briefing.get("score") if briefing.get("score") is not None else macro_liq.get("liquidity_score"))

    ov_gs = overnight.get("global_sentiment") if isinstance(overnight.get("global_sentiment"), dict) else {}
    ov_inputs = overnight.get("overnight_inputs") if isinstance(overnight.get("overnight_inputs"), dict) else {}
    ov_overlay = overnight.get("overlay_hint") if isinstance(overnight.get("overlay_hint"), dict) else {}
    ov_sectors = overnight.get("sector_hints") if isinstance(overnight.get("sector_hints"), dict) else {}
    ov_regime = str(ov_gs.get("regime")).upper() if ov_gs.get("regime") else None
    ov_score = _to_float(ov_gs.get("sentiment_score"))

    kospi = _to_float(kpi.get("kospi"))
    kospi_pct = _to_float(kpi.get("kospi_pct"))
    kosdaq = _to_float(kpi.get("kosdaq"))
    kosdaq_pct = _to_float(kpi.get("kosdaq_pct"))
    usdkrw = _to_float(kpi.get("usdkrw"))
    deposit_tril = _to_float(kpi.get("deposit_tril"))
    credit_tril = _to_float(kpi.get("credit_tril"))
    credit_ratio = _to_float(kpi.get("credit_ratio"))
    total_val_tril = _to_float(kpi.get("total_val_tril"))

    # 보유 5종목 요약 (risk_agent_latest + flow_agent_latest)
    flow_by_tk = {
        str(r.get("ticker") or "").zfill(6): r
        for r in ((flow.get("portfolio_flow_signals") or []) + (flow.get("all_tracked_flow_signals") or []))
        if isinstance(r, dict) and r.get("ticker")
    }
    stock_recs = risk.get("stock_recommendations") if isinstance(risk.get("stock_recommendations"), list) else []
    holdings_summary: list[dict[str, Any]] = []
    reverify_count = 0
    for rec in stock_recs:
        if not isinstance(rec, dict) or not rec.get("ticker"):
            continue
        tk = str(rec.get("ticker")).zfill(6)
        fr = flow_by_tk.get(tk) or {}
        act_code = str(rec.get("action_code") or "")
        if act_code == "REVERIFY":
            reverify_count += 1
        bears = rec.get("bear_case_reasons") if isinstance(rec.get("bear_case_reasons"), list) else []
        holdings_summary.append({
            "ticker": tk,
            "name": str(rec.get("name") or tk),
            "is_etf": bool(rec.get("is_etf", False)),
            "current_price": _to_float(rec.get("current_price")),
            "tier1_fair_value": _to_float(rec.get("tier1_fair_value")),
            "tier1_upside_pct": _to_float(rec.get("tier1_upside_pct")),
            "action_code": act_code,
            "action_label": str(rec.get("action_label") or "-"),
            "suggested_weight_cap_pct": _to_float(rec.get("suggested_weight_cap_pct")),
            "flow_score": _to_float(fr.get("flow_score") if fr.get("flow_score") is not None else rec.get("flow_score")),
            "flow_source": str(fr.get("flow_source") or rec.get("flow_source") or "UNAVAILABLE"),
            "top_bear_reason": str(bears[0]) if bears else None,
        })

    # DART 공시 · 뉴스 감성 요약 (보유 5종목 중심)
    dart_tickers = dart_doc.get("tickers") if isinstance(dart_doc.get("tickers"), dict) else {}
    news_tickers = news_doc.get("tickers") if isinstance(news_doc.get("tickers"), dict) else {}
    portfolio_tks = [h["ticker"] for h in holdings_summary]

    dart_highlights: list[dict[str, Any]] = []
    total_dart_material = 0
    for tk in portfolio_tks:
        dr = dart_tickers.get(tk) if isinstance(dart_tickers.get(tk), dict) else None
        if not dr:
            continue
        evs = dr.get("material_events") if isinstance(dr.get("material_events"), list) else []
        total_dart_material += len(evs)
        dart_highlights.append({
            "ticker": tk,
            "name": str(dr.get("name") or tk),
            "source": str(dr.get("source") or "UNAVAILABLE"),
            "stale": bool(dr.get("stale_fallback", False)),
            "material_count": len(evs),
            "ignored_noise_count": int(dr.get("ignored_noise_count") or 0),
            "latest_event": evs[0].get("report_nm") if evs and isinstance(evs[0], dict) else None,
        })

    news_highlights: list[dict[str, Any]] = []
    for tk in portfolio_tks:
        nr = news_tickers.get(tk) if isinstance(news_tickers.get(tk), dict) else None
        if not nr:
            continue
        items = nr.get("items") if isinstance(nr.get("items"), list) else []
        top_item = items[0] if items and isinstance(items[0], dict) else None
        news_highlights.append({
            "ticker": tk,
            "name": str(nr.get("name") or tk),
            "pos": int(nr.get("pos_count") or 0),
            "neu": int(nr.get("neu_count") or 0),
            "neg": int(nr.get("neg_count") or 0),
            "stale": bool(nr.get("stale", False)),
            "top_title": str(top_item.get("title")) if top_item and top_item.get("title") else None,
            "top_sentiment": str(top_item.get("sentiment") or "neu") if top_item else None,
            "top_date": str(top_item.get("date")) if top_item and top_item.get("date") else None,
        })

    title, weather_line, sage_summary, beginner_tips = _build_weather_and_sage(
        slot=resolved_slot,
        macro_sig=macro_sig,
        ov_regime=ov_regime,
        ov_score=ov_score,
        kospi_pct=kospi_pct,
        credit_ratio=credit_ratio,
        deposit_tril=deposit_tril,
        hold_reverify_cnt=reverify_count,
    )

    data_freshness = {
        "market_data_as_of": market.get("latest_trade_date") or None,
        "deposit_credit_note": "T+1 결제 확정 기준",
        "overnight_us_as_of": overnight.get("us_trade_date") or None,
        "overnight_target_kr": overnight.get("target_kr_trade_date") or None,
        "overnight_stale": bool((overnight.get("source_snapshot") or {}).get("stale", not bool(overnight))),
        "flow_as_of": flow.get("source_valuation_close_date") or (macro_liq.get("trade_date") or None),
        "risk_as_of": risk.get("market_close_date") or None,
        "dart_as_of": dart_doc.get("as_of_date") or None,
        "dart_stale": bool(dart_doc.get("stale_fallback", not bool(dart_doc))),
        "news_as_of": news_doc.get("as_of_date") or None,
        "news_stale": bool(news_doc.get("stale", not bool(news_doc))),
    }

    post: dict[str, Any] = {
        "id": post_id,
        "date": resolved_date,
        "month": month_key,
        "slot": resolved_slot,
        "slot_label": "장전" if resolved_slot == "morning" else "장마감",
        "slot_time_kst": "08:15 KST" if resolved_slot == "morning" else "17:15 KST",
        "generated_at_kst": generated_at,
        "mode": "PROPOSAL_ONLY",
        "title": title,
        "weather_line": weather_line,
        "sage_summary": sage_summary,
        "beginner_tips": beginner_tips,
        "macro": {
            "signal": macro_sig,
            "label": macro_lbl,
            "liquidity_score": macro_score,
            "phase": briefing.get("phase") or macro_liq.get("phase") or None,
            "verdict_title": briefing.get("verdict_title") or None,
            "as_of_date": market.get("latest_trade_date") or macro_liq.get("trade_date") or None,
        },
        "overnight": {
            "available": bool(overnight),
            "us_trade_date": overnight.get("us_trade_date") or None,
            "target_kr_trade_date": overnight.get("target_kr_trade_date") or None,
            "regime": ov_regime,
            "sentiment_score": ov_score,
            "kr_proxy_used": ov_gs.get("kr_proxy_used") or None,
            "overlay_label": ov_overlay.get("overlay_label") or None,
            "sp500_pct": _to_float(ov_inputs.get("SP500")),
            "nasdaq_pct": _to_float(ov_inputs.get("NASDAQ")),
            "sox_pct": _to_float(ov_inputs.get("SOX")),
            "ewy_pct": _to_float(ov_inputs.get("EWY")),
            "usdkrw_close": _to_float(ov_inputs.get("USDKRW_close")),
            "us10y_close": _to_float(ov_inputs.get("US10Y_close")),
            "sector_directions": {
                k: {
                    "label": str(v.get("sector_label") or k),
                    "direction": str(v.get("direction") or "NEUTRAL"),
                }
                for k, v in ov_sectors.items()
                if isinstance(v, dict)
            },
        },
        "market_metrics": {
            "as_of_date": market.get("latest_trade_date") or None,
            "kospi": kospi,
            "kospi_pct": kospi_pct,
            "kosdaq": kosdaq,
            "kosdaq_pct": kosdaq_pct,
            "usdkrw": usdkrw,
            "total_val_tril": total_val_tril,
            "deposit_tril": deposit_tril,
            "credit_tril": credit_tril,
            "credit_ratio": credit_ratio,
            "deposit_credit_lag": "T+1",
            "day_foreign_kp_eok": _to_float(d0.get("kp_f")),
            "day_inst_kp_eok": _to_float(d0.get("kp_inst")),
            "day_futures_f_eok": _to_float(d0.get("fut_f")),
            "sum5_foreign_kp_eok": _sum5("kp_f"),
            "sum5_inst_kp_eok": _sum5("kp_inst"),
        },
        "holdings": holdings_summary,
        "dart_news": {
            "dart_as_of": dart_doc.get("as_of_date") or None,
            "dart_stale": bool(dart_doc.get("stale_fallback", not bool(dart_doc))),
            "dart_material_total": total_dart_material,
            "dart_highlights": dart_highlights,
            "news_as_of": news_doc.get("as_of_date") or None,
            "news_stale": bool(news_doc.get("stale", not bool(news_doc))),
            "news_highlights": news_highlights,
        },
        "data_freshness": data_freshness,
    }

    # 1) 월별 파일(data/briefings/YYYY-MM.json)에 id 기준 중복 없이 upsert
    os.makedirs(briefings_dir, exist_ok=True)
    month_file = f"{month_key}.json"
    month_path = os.path.join(briefings_dir, month_file)
    month_doc = _load_json(month_path)
    existing_posts = month_doc.get("posts") if isinstance(month_doc.get("posts"), list) else []

    by_id: dict[str, dict[str, Any]] = {}
    for p in existing_posts:
        if isinstance(p, dict) and p.get("id"):
            by_id[str(p["id"])] = p

    existed = post_id in by_id
    by_id[post_id] = post

    sorted_posts = sorted(
        by_id.values(),
        key=lambda r: (str(r.get("date") or ""), -SLOT_ORDER.get(str(r.get("slot") or ""), 9)),
        reverse=True,
    )

    month_payload = {
        "schema_version": "track-radar-briefings-month/1.0",
        "month": month_key,
        "updated_at_kst": generated_at,
        "post_count": len(sorted_posts),
        "posts": sorted_posts,
    }
    _write_json_atomic(month_path, month_payload)

    # 2) 전체 월 스캔하여 data/briefings/index.json 갱신 (가벼운 메타 요약만 유지)
    month_files = sorted(
        [
            fn for fn in os.listdir(briefings_dir)
            if fn.endswith(".json") and fn != "index.json" and MONTH_RE.match(fn[:-5])
        ],
        reverse=True,
    )
    months = [fn[:-5] for fn in month_files]

    all_meta: list[dict[str, Any]] = []
    for fn in month_files:
        m_doc = _load_json(os.path.join(briefings_dir, fn))
        for p in (m_doc.get("posts") or []):
            if not isinstance(p, dict) or not p.get("id"):
                continue
            all_meta.append({
                "id": str(p.get("id")),
                "date": str(p.get("date") or ""),
                "month": str(p.get("month") or fn[:-5]),
                "slot": str(p.get("slot") or "closing"),
                "slot_label": str(p.get("slot_label") or ("장전" if p.get("slot") == "morning" else "장마감")),
                "title": str(p.get("title") or ""),
                "weather_line": str(p.get("weather_line") or ""),
                "macro_signal": str((p.get("macro") or {}).get("signal") or ""),
                "file": fn,
                "generated_at_kst": str(p.get("generated_at_kst") or ""),
            })

    all_meta.sort(
        key=lambda r: (r["date"], -SLOT_ORDER.get(r["slot"], 9)),
        reverse=True,
    )

    index_path = os.path.join(briefings_dir, "index.json")
    index_payload = {
        "schema_version": "track-radar-briefings-index/1.0",
        "mode": "PROPOSAL_ONLY",
        "updated_at_kst": generated_at,
        "months": months,
        "latest_month": months[0] if months else None,
        "total_posts": len(all_meta),
        "latest_posts": all_meta[:30],
    }
    _write_json_atomic(index_path, index_payload)

    return {
        "action": "updated" if existed else "created",
        "post_id": post_id,
        "month_path": month_path,
        "index_path": index_path,
        "month_post_count": len(sorted_posts),
        "total_posts": len(all_meta),
        "months": months,
        "weather_line": weather_line,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="시황 일지(블로그형 월별 분할 JSON) 생성기")
    parser.add_argument("--slot", choices=["auto", "morning", "closing"], default="auto", help="브리핑 슬롯 (auto/morning/closing)")
    parser.add_argument("--date", default=None, help="기준 날짜 YYYY-MM-DD (기본: 오늘 KST)")
    parser.add_argument("--out-dir", default=DEFAULT_BRIEFINGS_DIR, help="출력 디렉토리 (기본: data/briefings)")
    args = parser.parse_args()

    try:
        res = build_briefing_post(slot=args.slot, post_date=args.date, briefings_dir=args.out_dir)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:
        print(f"[build_briefing_post] ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
