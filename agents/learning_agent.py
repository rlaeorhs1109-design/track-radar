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
import os
import sys
from collections import Counter
from datetime import date, datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

BRIEFING_JSON_PATH = os.path.join(REPORTS_DIR, "daily_briefing_latest.json")
VALUATION_JSON_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
FLOW_JSON_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
RISK_JSON_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")
UNIVERSE_INDEX_PATH = os.path.join(DATA_DIR, "krx_universe_index.json")

EXPOST_SAMPLE_TARGET = 20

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
) -> dict:
    briefing = _load_json(BRIEFING_JSON_PATH, {})
    valuation = _load_json(VALUATION_JSON_PATH, {})
    flow = _load_json(FLOW_JSON_PATH, {})
    risk = _load_json(RISK_JSON_PATH, {})
    uni_doc = _load_json(UNIVERSE_INDEX_PATH, {})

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
