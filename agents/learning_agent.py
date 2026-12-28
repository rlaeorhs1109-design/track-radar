#!/usr/bin/env python3
"""
Phase 5: 독립 학습·복기 에이전트 (agents/learning_agent.py)
- Phase 4 산출물(reports/daily_briefing_latest.json) 및 Phase 2 산출물(reports/valuation_agent_latest.json)을 읽어:
  1) reports/prediction_ledger.jsonl 에 날짜·종목·종가·1층 적정가·2층 3Y 폭발·매크로 상태·권고를 중복 없이 append/upsert
  2) 과거 기록(30일/90일 경과분)과 현재 종가를 매칭해 MAE/괴리율 오차 및 실패 원인 태그
     (EXTREME_GAP_MISS, FLOW_DIVERGENCE, MACRO_REDUCE_HOLD 등)를 집계
     (누적 초기 30일 미만 구간에서는 원장을 오염시키지 않는 독립 메모리 테스트 스냅샷 검증 병행)
  3) reports/learning_agent_latest.json 및 reports/learning_review_latest.md 에 보정 제안만 출력
- [절대 가드레일] 가중치·필터 자동 변경 금지, 자동 주문 실행 금지 (PROPOSAL_ONLY)
"""

from __future__ import annotations

import json
import math
import os
import sys
from collections import Counter
from datetime import date, datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENTS_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")
if AGENTS_DIR not in sys.path:
    sys.path.insert(0, AGENTS_DIR)

try:
    import feedback_summary as fb_mod  # type: ignore
except Exception:
    fb_mod = None

BRIEFING_JSON_PATH = os.path.join(REPORTS_DIR, "daily_briefing_latest.json")
VALUATION_JSON_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
FLOW_JSON_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
RISK_JSON_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")
UNIVERSE_INDEX_PATH = os.path.join(DATA_DIR, "krx_universe_index.json")
TREE_LOCK_PATH = os.path.join(DATA_DIR, "tree_monthly_lock.json")
MA_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "ma_snapshots.json")
NEWS_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "news_events_snapshots.json")
LEARNED_WEIGHTS_PATH = os.path.join(DATA_DIR, "learned_weights.json")

EXPOST_SAMPLE_TARGET = 20
HIGH_VOL_DAILY_SIGMA_PCT = 3.2
RECENCY_HALF_LIFE_DAYS = 45.0

# Stage 1 시총·자산군 구간별 사전 분포 (고정 단일 가중치 대신 동적 파이프라인 출발점)
STAGE1_BUCKET_PRIORS: dict[str, dict[str, float]] = {
    "LARGE": {"val": 0.38, "flow": 0.28, "cons": 0.26, "news": 0.08},
    "MID": {"val": 0.40, "flow": 0.34, "cons": 0.16, "news": 0.10},
    "SMALL": {"val": 0.42, "flow": 0.40, "cons": 0.06, "news": 0.12},
    "ETF_SEPARATED": {"val": 0.0, "flow": 0.65, "cons": 0.0, "news": 0.35},
}

# Stage 3 매크로 국면별 보정 승수
STAGE3_MACRO_MULTIPLIERS: dict[str, dict[str, float]] = {
    "ALLOW": {"val": 0.95, "flow": 1.15, "cons": 1.00, "news": 1.10},
    "REDUCE": {"val": 1.15, "flow": 0.95, "cons": 1.00, "news": 0.80},
    "BLOCK": {"val": 1.30, "flow": 0.75, "cons": 0.95, "news": 0.50},
}

LEDGER_PATH = os.path.join(REPORTS_DIR, "prediction_ledger.jsonl")
OUTPUT_JSON_PATH = os.path.join(REPORTS_DIR, "learning_agent_latest.json")
OUTPUT_MD_PATH = os.path.join(REPORTS_DIR, "learning_review_latest.md")

KST = timezone(timedelta(hours=9))

GUARDRAIL_POLICY = {
    "mode": "PROPOSAL_ONLY",
    "auto_apply_weights": False,
    "auto_modify_filters": False,
    "auto_execute_orders": False,
}

CONCENTRATION_POLICY_DRAFT = {
    "rule_id": "PROP-MACRO-CONCENTRATION",
    "mode": "PROPOSAL_ONLY",
    "auto_execute": False,
    "reduce_max_single_sector_pct": 35.0,
    "reduce_max_single_stock_pct": 20.0,
    "etf_sector_separated": True,
}


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _parse_iso_date(s: str) -> date | None:
    raw = str(s or "").strip()[:10]
    if not raw:
        return None
    try:
        return date.fromisoformat(raw)
    except Exception:
        return None


def _load_json(path: str, default=None):
    if not os.path.exists(path):
        return default if default is not None else {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default if default is not None else {}


def _write_text_atomic(path: str, content: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(content)
    os.replace(tmp_path, path)


def load_ledger(path: str = LEDGER_PATH) -> list[dict]:
    if not os.path.exists(path):
        return []
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
                if isinstance(obj, dict) and obj.get("ticker") and obj.get("market_close_date"):
                    rows.append(obj)
            except Exception:
                continue
    return rows


def upsert_prediction_ledger(
    new_records: list[dict],
    ledger_path: str = LEDGER_PATH,
) -> tuple[list[dict], dict]:
    """
    (market_close_date, ticker) 복합키 기준 중복 없는 append/upsert.
    """
    existing = load_ledger(ledger_path)
    by_key: dict[str, dict] = {}
    for row in existing:
        k = f"{row.get('market_close_date')}:{_pad_ticker(row.get('ticker', ''))}"
        by_key[k] = row

    inserted = 0
    updated = 0
    for rec in new_records:
        tk = _pad_ticker(rec.get("ticker", ""))
        dt = str(rec.get("market_close_date") or "").strip()[:10]
        if not tk or not dt:
            continue
        k = f"{dt}:{tk}"
        rec_clean = {**rec, "record_key": k, "ticker": tk, "market_close_date": dt}
        if k in by_key:
            updated += 1
        else:
            inserted += 1
        by_key[k] = rec_clean

    ordered = sorted(
        by_key.values(),
        key=lambda r: (str(r.get("market_close_date") or ""), str(r.get("ticker") or "")),
    )
    jsonl_body = "\n".join(json.dumps(r, ensure_ascii=False) for r in ordered) + ("\n" if ordered else "")
    _write_text_atomic(ledger_path, jsonl_body)

    stats = {
        "ledger_path": ledger_path,
        "total_records": len(ordered),
        "inserted_count": inserted,
        "updated_count": updated,
        "unique_dates": len({r["market_close_date"] for r in ordered}),
        "unique_tickers": len({r["ticker"] for r in ordered}),
    }
    return ordered, stats


def _to_float_or_none(val) -> float | None:
    if val is None or val == "":
        return None
    try:
        v = float(val)
        return None if (math.isnan(v) or math.isinf(v)) else v
    except Exception:
        return None


def _normalize_weights(raw: dict[str, float], fallback_key: str = "flow") -> dict[str, float]:
    keys = ("val", "flow", "cons", "news")
    cleaned = {k: max(0.0, float(raw.get(k) if raw.get(k) is not None else 0.0)) for k in keys}
    total = sum(cleaned.values())
    if total <= 0.0:
        cleaned = {k: (1.0 if k == fallback_key else 0.0) for k in keys}
        total = 1.0
    norm = {k: round(cleaned[k] / total, 4) for k in keys}
    # 반올림 오차 보정 (합계 정확히 1.0000)
    diff = round(1.0 - sum(norm.values()), 4)
    if abs(diff) > 0:
        top_k = max(keys, key=lambda k: norm[k])
        norm[top_k] = round(max(0.0, norm[top_k] + diff), 4)
    return norm


def _estimate_daily_sigma_pct(ma_row: dict | None) -> float | None:
    """
    data/ma_snapshots.json의 주봉 종가(weekly_closes)에서 실측 일 변동성(σ, %) 산출.
    표본이 부족하면 None 유지 (가짜 변동성 생성 금지).
    """
    if not isinstance(ma_row, dict):
        return None
    closes = [
        float(x) for x in (ma_row.get("weekly_closes") or [])
        if x is not None and _to_float_or_none(x) is not None and float(x) > 0
    ]
    if len(closes) >= 10:
        rets = [math.log(closes[i] / closes[i - 1]) for i in range(1, len(closes))]
        if len(rets) >= 8:
            mean_r = sum(rets) / len(rets)
            var = sum((r - mean_r) ** 2 for r in rets) / max(1, len(rets) - 1)
            weekly_std = math.sqrt(max(0.0, var))
            daily_sigma_pct = (weekly_std / math.sqrt(5.0)) * 100.0
            return round(daily_sigma_pct, 2)
    return None


def _resolve_stage1_bucket(val_row: dict, tree_lock_row: dict | None) -> tuple[str, str]:
    """(1) 시총·자산군 구간 분류: LARGE / MID / SMALL / ETF_SEPARATED."""
    is_etf = bool(
        val_row.get("is_etf")
        or str(val_row.get("asset_type") or "").upper() == "ETF"
        or (tree_lock_row or {}).get("asset_class") == "지수·테마 묶음형"
        or ((val_row.get("tree_tier1") or {}).get("asset_class") == "지수·테마 묶음형")
    )
    if is_etf:
        return "ETF_SEPARATED", "ETF 자산군 분리(개별 EPS/BPS·컨센서스 미사용)"

    size_tier = str(
        (tree_lock_row or {}).get("size_tier")
        or (val_row.get("tree_tier1") or {}).get("size_tier")
        or ""
    ).strip()
    mcap_eok = _to_float_or_none(
        (tree_lock_row or {}).get("market_cap_eok_at_lock")
        if (tree_lock_row or {}).get("market_cap_eok_at_lock") is not None
        else val_row.get("market_cap_eok")
    )

    if size_tier == "대형주" or (mcap_eok is not None and mcap_eok >= 30000.0):
        return "LARGE", f"시총 대형주 구간({size_tier or f'{mcap_eok:,.0f}억'})"
    if size_tier == "중형주" or (mcap_eok is not None and mcap_eok >= 3000.0):
        return "MID", f"시총 중형주 구간({size_tier or f'{mcap_eok:,.0f}억'})"
    return "SMALL", f"시총 소형주 구간({size_tier or (f'{mcap_eok:,.0f}억' if mcap_eok is not None else '미확인')})"


def compute_dynamic_weights_for_stock(
    ticker: str,
    name: str,
    val_row: dict | None,
    flow_row: dict | None,
    risk_row: dict | None,
    ma_row: dict | None,
    news_row: dict | None,
    tree_lock_row: dict | None,
    macro_signal: str,
    online_multipliers: dict[str, float] | None = None,
    sample_status: str = "INSUFFICIENT_HISTORY",
    matured_count: int = 0,
    min_samples: int = EXPOST_SAMPLE_TARGET,
) -> dict:
    """
    4단계 동적 가중치 엔진 (PROPOSAL_ONLY · 고정 가중치 금지 · 결측 억지 추정 금지):
      (1) 시총 구간 사전 분포 (LARGE / MID / SMALL / ETF_SEPARATED)
      (2) 품질·불확실성 할인 (목표가 결측 cons=0%, REVERIFY/ETF 분리, ma_stale_fallback 할인, 초고변동성·뉴스 과열 할인)
      (3) 매크로 국면 보정 (ALLOW / REDUCE / BLOCK)
      (4) prediction_ledger.jsonl 사후 오차 기반 온라인 역가중 보정 (표본 부족 시 사전 분포 유지)
    """
    val_r = val_row if isinstance(val_row, dict) else {}
    flow_r = flow_row if isinstance(flow_row, dict) else {}
    risk_r = risk_row if isinstance(risk_row, dict) else {}
    news_r = news_row if isinstance(news_row, dict) else {}
    tech = flow_r.get("technical") if isinstance(flow_r.get("technical"), dict) else {}
    anchors = ((val_r.get("tree_tier3") or {}).get("reference_anchors") or {}) if isinstance(val_r.get("tree_tier3"), dict) else {}

    trace: list[dict] = []
    quality_flags: list[str] = []

    # --- Stage 1: 시총·자산군 사전 분포 ---
    bucket, bucket_reason = _resolve_stage1_bucket(val_r, tree_lock_row)
    w = dict(STAGE1_BUCKET_PRIORS[bucket])
    trace.append(
        {
            "stage": 1,
            "name": "시총·자산군 사전 분포",
            "bucket": bucket,
            "weights": _normalize_weights(w),
            "detail": bucket_reason,
        }
    )

    # --- Stage 2: 품질·불확실성 할인 ---
    disc_notes: list[str] = []
    broker_target = _to_float_or_none(anchors.get("broker_target_median"))
    t1_upside = _to_float_or_none((val_r.get("tier1_current") or {}).get("upside_pct"))
    action_code = str(risk_r.get("action_code") or "").upper()
    anom_tags = set(val_r.get("anomaly_tags") or risk_r.get("anomaly_tags") or [])
    ma_stale = bool(tech.get("ma_stale_fallback") or (ma_row or {}).get("stale_fallback"))
    sigma_daily_pct = _estimate_daily_sigma_pct(ma_row)
    news_stale = bool(news_r.get("stale", True))
    news_count = int(news_r.get("news_count") or 0)
    news_overheat = bool(news_r.get("news_overheat_flag"))
    band_sigma_mult = 1.0

    # (2-a) ETF 분리 엄수
    if bucket == "ETF_SEPARATED":
        w["val"] = 0.0
        w["cons"] = 0.0
        quality_flags.append("ETF_SEPARATED")
        disc_notes.append("ETF 자산군: 개별 적정가(val=0%)·목표가(cons=0%) 배제")
    else:
        # (2-b) 목표가/컨센서스 결측 시 cons=0% (억지 추정 금지)
        if broker_target is None:
            w["cons"] = 0.0
            quality_flags.append("NO_BROKER_TARGET_CONS_ZERO")
            disc_notes.append("증권사 목표가 결측 → cons=0% 고정")

        # (2-c) REVERIFY / EXTREME_GAP / 1층 결측 시 펀더멘털 신뢰도 할인
        if t1_upside is None:
            w["val"] = 0.0
            w["cons"] = 0.0
            quality_flags.append("TIER1_MISSING_REVERIFY")
            disc_notes.append("1층 적정가 결측 → val=0%, cons=0% (REVERIFY)")
        elif action_code == "REVERIFY" or "EXTREME_GAP" in anom_tags:
            w["val"] *= 0.70
            w["cons"] = 0.0 if broker_target is None else w["cons"] * 0.70
            quality_flags.append("REVERIFY_UNCERTAINTY_DISCOUNT")
            disc_notes.append("REVERIFY/극단괴리 감지 → val ×0.70 보수 할인")

    # (2-d) ma_stale_fallback 시 추세/수급 할인
    if ma_stale:
        w["flow"] *= 0.55
        quality_flags.append("MA_STALE_DISCOUNT")
        disc_notes.append("ma_stale_fallback=True → flow ×0.55 할인")

    # (2-e) 초고변동성 종목 밴드 확장 + 뉴스 과열/결측 할인
    if sigma_daily_pct is not None and sigma_daily_pct >= HIGH_VOL_DAILY_SIGMA_PCT:
        band_sigma_mult = 1.25
        w["news"] *= 0.50
        quality_flags.append("HIGH_VOLATILITY_BAND_WIDEN")
        disc_notes.append(f"초고변동성(일σ {sigma_daily_pct:.2f}% ≥ {HIGH_VOL_DAILY_SIGMA_PCT}%) → 밴드 ×1.25 확장, news ×0.50 할인")

    if news_stale or news_count == 0:
        w["news"] = 0.0
        quality_flags.append("NEWS_STALE_OR_EMPTY")
        disc_notes.append("뉴스 미확보/stale → news=0%")
    elif news_overheat:
        w["news"] *= 0.50
        quality_flags.append("NEWS_OVERHEAT_DISCOUNT")
        disc_notes.append("단기 뉴스 과열 감지 → news ×0.50 할인")

    w = _normalize_weights(w, fallback_key="flow")
    trace.append(
        {
            "stage": 2,
            "name": "품질·불확실성 할인",
            "weights": dict(w),
            "flags": list(quality_flags),
            "detail": " / ".join(disc_notes) if disc_notes else "결측·할인 사유 없음",
        }
    )

    # --- Stage 3: 매크로 국면 보정 ---
    macro_up = str(macro_signal or "REDUCE").strip().upper()
    if macro_up not in STAGE3_MACRO_MULTIPLIERS:
        macro_up = "REDUCE"
    m_mult = STAGE3_MACRO_MULTIPLIERS[macro_up]
    w = _normalize_weights({k: w[k] * m_mult[k] for k in ("val", "flow", "cons", "news")}, fallback_key="flow")
    trace.append(
        {
            "stage": 3,
            "name": "매크로 국면 보정",
            "macro_signal": macro_up,
            "weights": dict(w),
            "detail": f"매크로 {macro_up} 보정 승수 적용({m_mult})",
        }
    )

    # --- Stage 4: 사후 오차 기반 온라인 역가중 보정 ---
    online_applied = False
    if sample_status == "SUFFICIENT_HISTORY" and isinstance(online_multipliers, dict) and online_multipliers:
        # 0.0으로 차단된 성분(cons=0%, ETF val=0% 등)은 절대 부활시키지 않음
        blended = {k: (w[k] * float(online_multipliers.get(k, 1.0)) if w[k] > 0.0 else 0.0) for k in ("val", "flow", "cons", "news")}
        w = _normalize_weights(blended, fallback_key="flow")
        online_applied = True
        stage4_detail = f"사후 실측 {matured_count}건(≥{min_samples}건) 지수감쇠 역오차 보정 반영 (PROPOSAL_ONLY)"
    else:
        stage4_detail = f"표본 부족({matured_count}/{min_samples}건, {sample_status}) — 1~3단계 사전·할인 분포 유지"

    trace.append(
        {
            "stage": 4,
            "name": "사후 오차 온라인 역가중 보정",
            "sample_status": sample_status,
            "online_update_applied": online_applied,
            "weights": dict(w),
            "detail": stage4_detail,
        }
    )

    return {
        "ticker": _pad_ticker(ticker),
        "name": str(name or ticker).strip(),
        "bucket": bucket,
        "weights": w,
        "weights_pct": {k: round(v * 100.0, 1) for k, v in w.items()},
        "consensus_target_price": broker_target,
        "sigma_daily_pct": sigma_daily_pct,
        "band_sigma_mult": band_sigma_mult,
        "quality_flags": quality_flags,
        "online_update_applied": online_applied,
        "sample_status": sample_status,
        "trace": trace,
    }


def compute_online_inverse_error_multipliers(
    ledger_rows: list[dict],
    current_prices: dict[str, int],
    as_of_date_str: str,
    min_elapsed_days: int = 30,
    min_samples: int = EXPOST_SAMPLE_TARGET,
    half_life_days: float = RECENCY_HALF_LIFE_DAYS,
) -> dict:
    """
    prediction_ledger.jsonl의 30일+ 경과 사후 오차를 지수 감쇠(recency weighting)로 집계해
    신호별 역오차 보정 승수를 산출한다.
    - 표본이 min_samples 미만이면 sample_status="INSUFFICIENT_HISTORY", multipliers=None 반환 (사전 분포 유지).
    """
    as_of_dt = _parse_iso_date(as_of_date_str) or date.today()
    decay_lambda = math.log(2.0) / max(1.0, float(half_life_days))

    weighted_err_val = 0.0
    weighted_err_flow = 0.0
    weight_sum = 0.0
    matured_count = 0
    within_3pct_hits = 0
    mape_list: list[float] = []

    for row in ledger_rows or []:
        rec_dt = _parse_iso_date(row.get("market_close_date", ""))
        if rec_dt is None:
            continue
        elapsed = (as_of_dt - rec_dt).days
        if elapsed < min_elapsed_days:
            continue
        tk = _pad_ticker(row.get("ticker", ""))
        entry_p = _to_float_or_none(row.get("close_price"))
        cur_p = _to_float_or_none(current_prices.get(tk))
        if entry_p is None or entry_p <= 0 or cur_p is None or cur_p <= 0:
            continue

        pred_fair = _to_float_or_none(row.get("tier1_fair_value"))
        pred_up = _to_float_or_none(row.get("tier1_upside_pct"))
        actual_ret = ((cur_p / entry_p) - 1.0) * 100.0
        recency_w = math.exp(-decay_lambda * max(0, elapsed - min_elapsed_days))

        if pred_fair is not None and pred_fair > 0:
            mape = abs(cur_p - pred_fair) / cur_p * 100.0
            mape_list.append(mape)
            if mape <= 3.0:
                within_3pct_hits += 1
            val_err = mape
        elif pred_up is not None:
            val_err = abs(actual_ret - pred_up)
            mape_list.append(val_err)
            if val_err <= 3.0:
                within_3pct_hits += 1
        else:
            continue

        # 수급 점수(0~100)와 실제 수익률 방향 일치도 기반 수급 오차 대리 지표
        flow_score = _to_float_or_none(row.get("flow_score"))
        flow_expected_ret = ((flow_score - 50.0) * 0.4) if flow_score is not None else 0.0
        flow_err = abs(actual_ret - flow_expected_ret)

        weighted_err_val += recency_w * val_err
        weighted_err_flow += recency_w * flow_err
        weight_sum += recency_w
        matured_count += 1

    if matured_count < min_samples or weight_sum <= 0:
        return {
            "sample_status": "INSUFFICIENT_HISTORY",
            "matured_count": matured_count,
            "min_samples": min_samples,
            "mape_pct": None,
            "within_3pct_hit_rate_pct": None,
            "multipliers": None,
        }

    w_val_err = weighted_err_val / weight_sum
    w_flow_err = weighted_err_flow / weight_sum
    inv_val = 1.0 / (w_val_err + 5.0)
    inv_flow = 1.0 / (w_flow_err + 5.0)
    avg_inv = (inv_val + inv_flow) / 2.0
    alpha = min(0.35, matured_count / 100.0)

    def _shrink(raw_ratio: float) -> float:
        clamped = max(0.70, min(1.30, raw_ratio))
        return round(1.0 + alpha * (clamped - 1.0), 4)

    return {
        "sample_status": "SUFFICIENT_HISTORY",
        "matured_count": matured_count,
        "min_samples": min_samples,
        "mape_pct": round(sum(mape_list) / len(mape_list), 2) if mape_list else None,
        "within_3pct_hit_rate_pct": round((within_3pct_hits / matured_count) * 100.0, 1),
        "multipliers": {
            "val": _shrink(inv_val / max(1e-6, avg_inv)),
            "flow": _shrink(inv_flow / max(1e-6, avg_inv)),
            "cons": 1.0,
            "news": 1.0,
        },
    }


def build_learned_weights_snapshot(
    valuation: dict,
    flow: dict,
    risk: dict,
    ledger_rows: list[dict],
    current_prices: dict[str, int],
    as_of_date_str: str,
    tree_lock_doc: dict | None = None,
    ma_doc: dict | None = None,
    news_doc: dict | None = None,
    output_path: str = LEARNED_WEIGHTS_PATH,
) -> dict:
    """4단계 동적 가중치 결과를 data/learned_weights.json으로 atomic write 저장."""
    tree_tickers = (tree_lock_doc or {}).get("tickers") if isinstance(tree_lock_doc, dict) else {}
    ma_tickers = (ma_doc or {}).get("tickers") if isinstance(ma_doc, dict) else {}
    news_tickers = (news_doc or {}).get("tickers") if isinstance(news_doc, dict) else {}

    macro_sig = str(
        ((risk.get("macro_brake") or {}).get("signal"))
        or ((flow.get("macro_liquidity") or {}).get("macro_signal"))
        or "REDUCE"
    ).upper()

    online_res = compute_online_inverse_error_multipliers(
        ledger_rows=ledger_rows,
        current_prices=current_prices,
        as_of_date_str=as_of_date_str,
        min_elapsed_days=30,
        min_samples=EXPOST_SAMPLE_TARGET,
    )

    flow_by_tk = {
        _pad_ticker(r.get("ticker", "")): r
        for r in ((flow.get("all_tracked_flow_signals") or []) + (flow.get("portfolio_flow_signals") or []))
        if isinstance(r, dict) and r.get("ticker")
    }
    risk_by_tk = {
        _pad_ticker(r.get("ticker", "")): r
        for r in (risk.get("stock_recommendations") or [])
        if isinstance(r, dict) and r.get("ticker")
    }

    tickers_out: dict[str, dict] = {}
    for v_row in (valuation.get("portfolio_diagnostics") or []):
        if not isinstance(v_row, dict) or not v_row.get("ticker"):
            continue
        tk = _pad_ticker(v_row["ticker"])
        nm = v_row.get("name") or tk
        tickers_out[tk] = compute_dynamic_weights_for_stock(
            ticker=tk,
            name=nm,
            val_row=v_row,
            flow_row=flow_by_tk.get(tk),
            risk_row=risk_by_tk.get(tk),
            ma_row=ma_tickers.get(tk) if isinstance(ma_tickers, dict) else None,
            news_row=news_tickers.get(tk) if isinstance(news_tickers, dict) else None,
            tree_lock_row=tree_tickers.get(tk) if isinstance(tree_tickers, dict) else None,
            macro_signal=macro_sig,
            online_multipliers=online_res.get("multipliers"),
            sample_status=online_res["sample_status"],
            matured_count=online_res["matured_count"],
            min_samples=EXPOST_SAMPLE_TARGET,
        )

    payload = {
        "schema_version": "track-radar-learned-weights/1.0",
        "mode": "PROPOSAL_ONLY",
        "auto_apply_weights": False,
        "generated_at": _now_kst_str(),
        "as_of_date": as_of_date_str,
        "macro_signal": macro_sig,
        "sample_status": online_res["sample_status"],
        "online_learning": {
            "matured_count": online_res["matured_count"],
            "min_samples": EXPOST_SAMPLE_TARGET,
            "mape_pct": online_res["mape_pct"],
            "within_3pct_hit_rate_pct": online_res["within_3pct_hit_rate_pct"],
            "recency_half_life_days": RECENCY_HALF_LIFE_DAYS,
            "multipliers": online_res["multipliers"],
        },
        "stage1_bucket_priors": STAGE1_BUCKET_PRIORS,
        "stage3_macro_multipliers": STAGE3_MACRO_MULTIPLIERS,
        "tickers": tickers_out,
    }
    _write_text_atomic(output_path, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    return payload


def _extract_current_ledger_records(briefing: dict, valuation: dict, flow: dict) -> list[dict]:
    close_date = (
        briefing.get("market_close_date")
        or valuation.get("market_close_date")
        or datetime.now(KST).strftime("%Y-%m-%d")
    )
    macro = briefing.get("macro_brake") or {}
    macro_sig = str(macro.get("signal") or "REDUCE").upper()
    macro_lbl = str(macro.get("label") or "비중 축소")
    now_str = _now_kst_str()

    flow_by_tk = {
        _pad_ticker(r.get("ticker", "")): r
        for r in (
            (flow.get("portfolio_flow_signals") or [])
            + (flow.get("all_tracked_flow_signals") or [])
        )
        if isinstance(r, dict) and r.get("ticker")
    }
    val_by_tk = {
        _pad_ticker(r.get("ticker", "")): r
        for r in (valuation.get("portfolio_diagnostics") or [])
        if isinstance(r, dict) and r.get("ticker")
    }

    records = []
    for act in briefing.get("portfolio_actions") or []:
        tk = _pad_ticker(act.get("ticker", ""))
        if not tk:
            continue
        f_row = flow_by_tk.get(tk) or {}
        v_row = val_by_tk.get(tk) or {}
        records.append(
            {
                "market_close_date": close_date,
                "recorded_at": now_str,
                "ticker": tk,
                "name": act.get("name") or v_row.get("name") or tk,
                "screener_sector": v_row.get("screener_sector") or "",
                "sector_label": act.get("sector_label") or "",
                "close_price": int(act.get("current_price") or v_row.get("current_price") or 0),
                "tier1_fair_value": int(act.get("tier1_fair_value") or 0),
                "tier1_upside_pct": float(act.get("tier1_upside_pct") or 0.0),
                "tier2_3y_explosive": act.get("tier2_3y_explosive"),
                "tier2_3y_range": act.get("tier2_3y_range"),
                "tier2_3y_confidence_grade": act.get("tier2_3y_confidence_grade"),
                "macro_signal": macro_sig,
                "macro_label": macro_lbl,
                "action_code": act.get("action_code") or "WATCH",
                "action_label": act.get("action_label") or "관찰",
                "suggested_weight_cap_pct": act.get("suggested_weight_cap_pct"),
                "flow_score": act.get("flow_score") or f_row.get("flow_score"),
                "flow_grade": f_row.get("flow_grade") or "UNKNOWN",
                "trend_state": act.get("trend_state") or ((f_row.get("technical") or {}).get("trend_alignment_state")),
                "anomaly_tags": list(act.get("anomaly_tags") or []),
                "tree_asset_class": ((act.get("tree_tier1") or v_row.get("tree_tier1") or {}).get("asset_class")),
                "tree_size_tier": ((act.get("tree_tier1") or v_row.get("tree_tier1") or {}).get("size_tier")),
                "tree_style_tag": ((act.get("tree_tier2") or v_row.get("tree_tier2") or {}).get("style_tag")),
                "tree_primary_formula": ((act.get("tree_tier3") or v_row.get("tree_tier3") or {}).get("primary_formula")),
            }
        )
    return records


def evaluate_ex_post_records(
    ledger_rows: list[dict],
    current_price_by_ticker: dict[str, int],
    as_of_date_str: str,
    horizons: tuple[int, ...] = (30, 90),
) -> dict:
    """
    과거 예측 원장 기록 중 30일/90일 경과분을 현재 종가와 매칭해
    MAE(괴리율 오차·가격 오차), 방향 적중률, 실패 원인 태그 집계.
    """
    as_of_dt = _parse_iso_date(as_of_date_str) or date.today()
    min_h = min(horizons)
    matched_rows = []
    error_tag_counts: Counter = Counter()

    for row in ledger_rows:
        rec_dt = _parse_iso_date(row.get("market_close_date", ""))
        if rec_dt is None:
            continue
        elapsed_days = (as_of_dt - rec_dt).days
        if elapsed_days < min_h:
            continue

        tk = _pad_ticker(row.get("ticker", ""))
        entry_price = float(row.get("close_price") or 0)
        latest_price = float(current_price_by_ticker.get(tk) or 0)
        if entry_price <= 0 or latest_price <= 0:
            continue

        pred_fair = float(row.get("tier1_fair_value") or entry_price)
        pred_up = float(row.get("tier1_upside_pct") or 0.0)
        actual_ret = round(((latest_price / entry_price) - 1.0) * 100.0, 2)
        upside_abs_err = round(abs(actual_ret - pred_up), 2)
        price_abs_err = int(round(abs(latest_price - pred_fair)))
        price_mape = round((abs(latest_price - pred_fair) / latest_price) * 100.0, 2)

        if abs(pred_up) <= 3.0 and abs(actual_ret) <= 5.0:
            dir_hit = True
        else:
            dir_hit = (pred_up > 0 and actual_ret > 0) or (pred_up < 0 and actual_ret < 0)

        err_tags: list[str] = []
        macro_sig = str(row.get("macro_signal") or "").upper()
        flow_grade = str(row.get("flow_grade") or "").upper()
        flow_score = row.get("flow_score")
        anom_tags = set(row.get("anomaly_tags") or [])

        if (abs(pred_up) >= 60.0 or "EXTREME_GAP" in anom_tags) and (not dir_hit or upside_abs_err >= 30.0):
            err_tags.append("EXTREME_GAP_MISS")
        if pred_up > 0 and actual_ret <= -5.0 and (flow_grade == "WEAK_OUTFLOW" or (flow_score is not None and float(flow_score) < 45)):
            err_tags.append("FLOW_DIVERGENCE")
        if macro_sig in ("REDUCE", "BLOCK") and (row.get("action_code") == "STAGED_REVIEW" or pred_up > 0) and actual_ret <= -3.0:
            err_tags.append("MACRO_REDUCE_HOLD")
        if pred_up >= 20.0 and actual_ret <= -5.0:
            err_tags.append("OVEROPTIMISTIC_1F")
        if "TURNAROUND_CHECK" in anom_tags and actual_ret < 0:
            err_tags.append("TURNAROUND_LAG")

        for t in err_tags:
            error_tag_counts[t] += 1

        bucket_label = "90D+" if elapsed_days >= 90 else "30D+"
        matched_rows.append(
            {
                "record_key": row.get("record_key") or f"{row.get('market_close_date')}:{tk}",
                "ticker": tk,
                "name": row.get("name") or tk,
                "prediction_date": row.get("market_close_date"),
                "elapsed_days": elapsed_days,
                "horizon_bucket": bucket_label,
                "entry_price": int(round(entry_price)),
                "latest_price": int(round(latest_price)),
                "predicted_tier1_fair": int(round(pred_fair)),
                "predicted_upside_pct": pred_up,
                "actual_return_pct": actual_ret,
                "upside_abs_error_pp": upside_abs_err,
                "price_mae_krw": price_abs_err,
                "price_mape_pct": price_mape,
                "direction_hit": dir_hit,
                "macro_signal": macro_sig,
                "action_label": row.get("action_label"),
                "error_tags": err_tags,
            }
        )

    def _agg(subset: list[dict]) -> dict:
        if not subset:
            return {
                "count": 0,
                "upside_mae_pp": None,
                "price_mape_pct": None,
                "direction_hit_rate_pct": None,
            }
        return {
            "count": len(subset),
            "upside_mae_pp": round(sum(r["upside_abs_error_pp"] for r in subset) / len(subset), 2),
            "price_mape_pct": round(sum(r["price_mape_pct"] for r in subset) / len(subset), 2),
            "direction_hit_rate_pct": round(
                (sum(1 for r in subset if r["direction_hit"]) / len(subset)) * 100.0, 1
            ),
        }

    h30 = [r for r in matched_rows if r["elapsed_days"] >= 30]
    h90 = [r for r in matched_rows if r["elapsed_days"] >= 90]

    return {
        "as_of_date": as_of_dt.isoformat(),
        "matured_count": len(matched_rows),
        "horizon_30d": _agg(h30),
        "horizon_90d": _agg(h90),
        "error_tag_counts": dict(error_tag_counts),
        "matched_records": matched_rows,
    }


def _run_synthetic_verification_fixture(
    current_records: list[dict],
    current_price_by_ticker: dict[str, int],
    as_of_date_str: str,
) -> dict:
    """
    실제 원장이 30일 미만 누적 초기일 때, 원장을 오염시키지 않고 메모리 내 동일 구조
    30일/90일 테스트 스냅샷으로 사후 매칭·MAE·오차 태그 로직을 자체 검증한다.
    """
    as_of_dt = _parse_iso_date(as_of_date_str) or date.today()
    d35 = (as_of_dt - timedelta(days=35)).isoformat()
    d95 = (as_of_dt - timedelta(days=95)).isoformat()

    fixture_rows = []
    for idx, rec in enumerate(current_records):
        tk = rec["ticker"]
        cur_p = int(current_price_by_ticker.get(tk) or rec.get("close_price") or 10000)
        # 시뮬레이션 과거 진입가: 0/2번은 하락 시나리오, 1/3번은 보합/소폭 하락 시나리오
        mult = 1.12 if idx in (0, 2) else (1.06 if idx == 3 else 0.96)
        hist_p = max(100, int(round(cur_p * mult / 10.0) * 10))
        fixture_rows.append(
            {
                **rec,
                "record_key": f"TEST:{d35 if idx % 2 == 0 else d95}:{tk}",
                "market_close_date": d35 if idx % 2 == 0 else d95,
                "close_price": hist_p,
                "tier1_upside_pct": round(((float(rec.get("tier1_fair_value") or hist_p) / hist_p) - 1.0) * 100.0, 1),
            }
        )
    res = evaluate_ex_post_records(fixture_rows, current_price_by_ticker, as_of_date_str)
    res["note"] = "실제 원장 미오염 메모리 검증용 테스트 스냅샷(35D/95D 경과 가상 대조)"
    return res


def _build_sample_progress(real_ex_post: dict, target: int = EXPOST_SAMPLE_TARGET) -> dict:
    matched_30d = int((real_ex_post.get("horizon_30d") or {}).get("count") or 0)
    pct = round(min(100.0, (matched_30d / max(1, target)) * 100.0), 1)
    insufficient = matched_30d < target
    return {
        "matched_30d_plus": matched_30d,
        "target": target,
        "pct": pct,
        "status": "INSUFFICIENT_SAMPLE" if insufficient else "SUFFICIENT_SAMPLE",
        "recalibration_lock_state": "LOCKED_WAITING_DATA" if insufficient else "UNLOCKED_PROPOSAL_READY",
    }


def _build_calibration_proposals(
    current_records: list[dict],
    real_ex_post: dict,
    test_ex_post: dict,
    briefing: dict,
    valuation: dict,
    risk: dict,
    sample_progress: dict,
) -> list[dict]:
    """가중치·필터 자동 변경 없이 사람이 검토할 보정 제안만 생성."""
    proposals: list[dict] = []
    conc = briefing.get("portfolio_concentration") or {}
    macro = briefing.get("macro_brake") or {}

    # 1) PROP-EXTREME-GAP-CAP: 1층 괴리율 -60% 이하 보유 종목 manual_review_note 통합
    val_by_tk = {
        _pad_ticker(r.get("ticker", "")): r
        for r in (valuation.get("portfolio_diagnostics") or [])
        if isinstance(r, dict) and r.get("ticker")
    }
    manual_review_notes = []
    for rec in current_records:
        tk = _pad_ticker(rec.get("ticker", ""))
        v_row = val_by_tk.get(tk) or {}
        mrn = v_row.get("manual_review_note")
        if mrn:
            manual_review_notes.append(
                {
                    "ticker": tk,
                    "name": rec.get("name") or v_row.get("name") or tk,
                    **mrn,
                }
            )
    ext_gap_tickers = [n["name"] for n in manual_review_notes] or [
        r["name"] for r in current_records if "EXTREME_GAP" in (r.get("anomaly_tags") or [])
    ]
    if ext_gap_tickers:
        proposals.append(
            {
                "id": "PROP-EXTREME-GAP-CAP",
                "priority": "HIGH",
                "target": "1층 과대괴리 수동 점검 메모 (manual_review_note · 계산식 미변경 · 제안만)",
                "observation": f"실보유 종목 중 {len(ext_gap_tickers)}건({', '.join(ext_gap_tickers)})에서 1층 괴리율 -60% 이하 극단 하향 발생",
                "proposal": "일시적 이익 저점·고밸류 구간 종목의 컨센서스 기준일·3Y 배수·순자산(BPS) 하한 앵커를 수동 대조 점검할 것을 제안 (계산식 자동 변경·자동 캡 금지)",
                "manual_review_note": manual_review_notes,
                "auto_applied": False,
            }
        )

    # 2) 일봉/이동평균 결측 보완 제안
    no_ma_tickers = [r["name"] for r in current_records if r.get("trend_state") == "MA_DATA_UNAVAILABLE"]
    if no_ma_tickers:
        proposals.append(
            {
                "id": "PROP-MA-COVERAGE",
                "priority": "MEDIUM",
                "target": "Flow Agent 이동평균·수급 커버리지 (제안만)",
                "observation": f"{', '.join(no_ma_tickers)}의 20일/60일 이동평균 및 드라이버 수급 스냅샷 미확보",
                "proposal": "포트폴리오 종목을 일간 스냅샷 수집 대상에 포함해 역배열→정배열 추세 판정 커버리지 보강 제안",
                "auto_applied": False,
            }
        )

    # 3) PROP-MACRO-CONCENTRATION: REDUCE 편중 + rebalance_priority_hint 통합
    rebal_hints = risk.get("rebalance_priority_hint") or []
    if str(macro.get("signal") or "").upper() in ("REDUCE", "BLOCK") or conc.get("level") == "HIGH":
        hint_summary = " / ".join(h.get("summary_hint", "") for h in rebal_hints if h.get("summary_hint"))
        proposals.append(
            {
                "id": "PROP-MACRO-CONCENTRATION",
                "priority": "HIGH",
                "target": "REDUCE 구간 비중·편중 규칙 초안 & 리밸런싱 우선순위 힌트 (단일 섹터 35% · 단일 종목 20% · 제안만)",
                "observation": f"매크로 {macro.get('signal')}({macro.get('label')}) 구간에서 편중도 {conc.get('level')} ({', '.join(conc.get('concentrated_sectors') or ['집중 섹터 확인'])})",
                "proposal": hint_summary or "REDUCE 구간 단일 섹터 합산 상한 35% · 단일 종목 상한 20% 규칙 초안을 제안하며(ETF 별도 분리), 자동 매도/주문 없이 수동 검토 기준으로만 활용",
                "policy_draft": CONCENTRATION_POLICY_DRAFT,
                "rebalance_priority_hint": rebal_hints,
                "auto_applied": False,
            }
        )

    # 4) PROP-EXPOST-ERROR-TAGS: 표본 20건 미만 시 INSUFFICIENT_SAMPLE + LOCKED_WAITING_DATA
    active_tags = real_ex_post["error_tag_counts"] if real_ex_post["matured_count"] > 0 else test_ex_post["error_tag_counts"]
    tag_source = "실측 30D/90D 누적" if real_ex_post["matured_count"] > 0 else "테스트 스냅샷 검증"
    lock_state = sample_progress["recalibration_lock_state"]
    top_tags_txt = ", ".join(f"{k}({v}건)" for k, v in active_tags.items()) if active_tags else "집계 없음"
    proposals.append(
        {
            "id": "PROP-EXPOST-ERROR-TAGS",
            "priority": "MEDIUM",
            "target": f"사후 오차 피드백 루프 ({lock_state} · 제안만)",
            "lock_state": lock_state,
            "sample_progress": sample_progress,
            "observation": (
                f"실측 30D/90D 매칭 표본 {sample_progress['matched_30d_plus']}/{sample_progress['target']}건 "
                f"({sample_progress['pct']}%, {sample_progress['status']}) · [{tag_source}] 오차 태그: {top_tags_txt}"
            ),
            "proposal": (
                "실측 30D/90D 매칭 표본이 20건 미만으로 가중치 재산출 제안을 잠금(LOCKED_WAITING_DATA) 유지합니다. 20건 도달 후 EXTREME_GAP_MISS·FLOW_DIVERGENCE 기반 보정안을 활성화합니다."
                if lock_state == "LOCKED_WAITING_DATA"
                else "실측 20건 표본 충족 — EXTREME_GAP_MISS·FLOW_DIVERGENCE 빈도 기반 섹터별 목표PER·수급 가중치 보정안 수동 검토 제안"
            ),
            "auto_applied": False,
        }
    )

    return proposals


def render_learning_markdown(report: dict) -> str:
    ls = report["ledger_stats"]
    re_exp = report["ex_post_evaluation"]
    te_exp = report["self_test_snapshot_verification"]
    sp = report["sample_progress"]
    as_of = report["market_close_date"]

    md = [
        f"# 추적 레이더 학습·복기 리포트 ({as_of} 기준)",
        f"- 생성 시각: `{report['generated_at']}` · 가드레일: **`PROPOSAL_ONLY`** (가중치·필터 자동 변경 및 자동 주문 금지)",
        "",
        "## 1. 예측 원장 누적 현황 (`reports/prediction_ledger.jsonl`)",
        f"- 총 누적 레코드: **{ls['total_records']}건** (신규 추가 `{ls['inserted_count']}` · 갱신 `{ls['updated_count']}` · 고유 기준일 `{ls['unique_dates']}일` · 고유 종목 `{ls['unique_tickers']}종목`)",
        f"- **분류 트리 성격 분포**: `{report.get('tree_style_distribution') or {}}`",
        "",
        "## 2. 사후 매칭 & 오차 분석 (30D / 90D)",
        f"- **표본 상태**: **`{report['ex_post_status']}`** · 진행률 **`{sp['matched_30d_plus']}/{sp['target']}건 ({sp['pct']}%)`** · 가중치 재산출 상태: **`{sp['recalibration_lock_state']}`**",
        f"- **실측 원장 경과 매칭**: `{re_exp['matured_count']}건` "
        f"(30D+ `{re_exp['horizon_30d']['count']}건` · 90D+ `{re_exp['horizon_90d']['count']}건`)",
    ]
    if re_exp["matured_count"] > 0:
        md.append(
            f"- **실측 30D+ MAE**: 괴리율 오차 `{re_exp['horizon_30d']['upside_mae_pp']}%p` · "
            f"가격 MAPE `{re_exp['horizon_30d']['price_mape_pct']}%` · 방향 적중률 `{re_exp['horizon_30d']['direction_hit_rate_pct']}%`"
        )
        md.append(f"- **실측 오차 태그**: `{re_exp['error_tag_counts']}`")
    else:
        md.append("- 실측 표본 20건 미달(`INSUFFICIENT_SAMPLE`)로 원장 미오염 메모리 테스트 스냅샷(35D/95D)으로 사후 매칭 엔진을 자체 검증했습니다.")
        md.append(
            f"- **테스트 스냅샷 검증 결과**: 매칭 `{te_exp['matured_count']}건` · "
            f"30D+ 괴리율 MAE `{te_exp['horizon_30d']['upside_mae_pp']}%p` · "
            f"가격 MAPE `{te_exp['horizon_30d']['price_mape_pct']}%` · "
            f"방향 적중률 `{te_exp['horizon_30d']['direction_hit_rate_pct']}%`"
        )
        md.append(f"- **테스트 오차 태그 집계**: `{te_exp['error_tag_counts']}`")

    md.extend(
        [
            "",
            "## 3. 보정 제안 (제안 전용 · 자동 미반영)",
        ]
    )
    for idx, p in enumerate(report["calibration_proposals"], start=1):
        lock_tag = f" · `{p['lock_state']}`" if p.get("lock_state") else ""
        md.append(f"{idx}. **[{p['priority']}] {p['target']}** (`{p['id']}`{lock_tag})")
        md.append(f"   - 관측: {p['observation']}")
        md.append(f"   - 제안: {p['proposal']}")
        for mrn in p.get("manual_review_note") or []:
            md.append(
                f"   - 수동 점검(`{mrn['name']} {mrn['ticker']}`): 1층 `{mrn['tier1_upside_pct']:+.1f}%` · "
                f"3Y/1F 배수 `{mrn['tier2_3y_to_tier1_multiple']}x` · 기준일 `{mrn['consensus_updated_at']}` · "
                f"{mrn['bps_anchor_proposal']}"
            )

    md.append("")
    return "\n".join(md)


def run_learning_agent(
    ledger_path: str = LEDGER_PATH,
    output_json_path: str = OUTPUT_JSON_PATH,
    output_md_path: str = OUTPUT_MD_PATH,
    learned_weights_path: str = LEARNED_WEIGHTS_PATH,
) -> dict:
    briefing = _load_json(BRIEFING_JSON_PATH, {})
    valuation = _load_json(VALUATION_JSON_PATH, {})
    flow = _load_json(FLOW_JSON_PATH, {})
    risk = _load_json(RISK_JSON_PATH, {})
    uni_doc = _load_json(UNIVERSE_INDEX_PATH, {})
    tree_lock_doc = _load_json(TREE_LOCK_PATH, {})
    ma_doc = _load_json(MA_SNAPSHOTS_PATH, {})
    news_doc = _load_json(NEWS_SNAPSHOTS_PATH, {})

    as_of_date = (
        briefing.get("market_close_date")
        or valuation.get("market_close_date")
        or uni_doc.get("market_close_date")
        or datetime.now(KST).strftime("%Y-%m-%d")
    )

    # 최신 종가 맵 (2,711종목 마스터 인덱스 + 포트폴리오 진단 병합)
    current_prices: dict[str, int] = {}
    for row in uni_doc.get("stocks") or []:
        if isinstance(row, dict) and row.get("ticker"):
            p = row.get("current_price") or row.get("price") or 0
            if p and float(p) > 0:
                current_prices[_pad_ticker(row["ticker"])] = int(round(float(p)))
    for row in valuation.get("portfolio_diagnostics") or []:
        if isinstance(row, dict) and row.get("ticker") and row.get("current_price"):
            current_prices[_pad_ticker(row["ticker"])] = int(round(float(row["current_price"])))

    # 1) 예측 원장 중복 없이 append/upsert
    today_records = _extract_current_ledger_records(briefing, valuation, flow)
    all_ledger_rows, ledger_stats = upsert_prediction_ledger(today_records, ledger_path=ledger_path)

    # 2) 사후 매칭 (실측 30D/90D + 표본 진행률 + 초기 검증용 메모리 테스트 스냅샷)
    real_ex_post = evaluate_ex_post_records(all_ledger_rows, current_prices, as_of_date)
    sample_progress = _build_sample_progress(real_ex_post, target=EXPOST_SAMPLE_TARGET)
    test_ex_post = _run_synthetic_verification_fixture(today_records, current_prices, as_of_date)

    # 3) 보정 제안 생성 (PROPOSAL_ONLY)
    proposals = _build_calibration_proposals(
        today_records, real_ex_post, test_ex_post, briefing, valuation, risk, sample_progress
    )

    # 4) 4단계 동적 가중치 산출 및 data/learned_weights.json atomic write
    learned_weights = build_learned_weights_snapshot(
        valuation=valuation,
        flow=flow,
        risk=risk,
        ledger_rows=all_ledger_rows,
        current_prices=current_prices,
        as_of_date_str=as_of_date,
        tree_lock_doc=tree_lock_doc,
        ma_doc=ma_doc,
        news_doc=news_doc,
        output_path=learned_weights_path,
    )

    # 5) feedback_summary.py 동기화 재사용 (실패해도 learning_agent 정상 통과)
    if fb_mod is not None and hasattr(fb_mod, "build_feedback_summary"):
        try:
            fb_mod.build_feedback_summary(ledger_path=ledger_path)
        except Exception:
            pass

    tree_style_dist = dict(
        Counter(
            str(r.get("tree_style_tag") or "미분류")
            for r in today_records
        )
    )

    report = {
        "schema_version": "track-radar-learning-agent/1.1",
        "generated_at": _now_kst_str(),
        "market_close_date": as_of_date,
        "guardrail_policy": GUARDRAIL_POLICY,
        "concentration_policy_draft": CONCENTRATION_POLICY_DRAFT,
        "tree_style_distribution": tree_style_dist,
        "ledger_stats": ledger_stats,
        "latest_recorded_entries": today_records,
        "ex_post_status": sample_progress["status"],
        "sample_progress": sample_progress,
        "ex_post_evaluation": real_ex_post,
        "self_test_snapshot_verification": test_ex_post,
        "learned_weights_summary": {
            "output_path": learned_weights_path,
            "sample_status": learned_weights["sample_status"],
            "macro_signal": learned_weights["macro_signal"],
            "ticker_count": len(learned_weights["tickers"]),
        },
        "calibration_proposals": proposals,
    }

    md_text = render_learning_markdown(report)
    _write_text_atomic(output_json_path, json.dumps(report, ensure_ascii=False, indent=2))
    _write_text_atomic(output_md_path, md_text)
    return {
        "json_path": output_json_path,
        "md_path": output_md_path,
        "ledger_path": ledger_path,
        "report": report,
        "markdown": md_text,
    }


if __name__ == "__main__":
    res = run_learning_agent()
    rep = res["report"]
    summary = {
        "generated_at": rep["generated_at"],
        "market_close_date": rep["market_close_date"],
        "guardrail_policy": rep["guardrail_policy"],
        "ledger_stats": rep["ledger_stats"],
        "ex_post_status": rep["ex_post_status"],
        "real_matured_count": rep["ex_post_evaluation"]["matured_count"],
        "self_test_30d": rep["self_test_snapshot_verification"]["horizon_30d"],
        "self_test_error_tags": rep["self_test_snapshot_verification"]["error_tag_counts"],
        "proposal_count": len(rep["calibration_proposals"]),
        "proposal_ids": [p["id"] for p in rep["calibration_proposals"]],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
