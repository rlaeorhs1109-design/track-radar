#!/usr/bin/env python3
"""
Phase 3: 예측 원장 기반 적중률·피드백 요약 모듈 (agents/feedback_summary.py)
- data/prediction_ledger.jsonl 또는 reports/prediction_ledger.jsonl을 읽어
  신호별(STAGED_REVIEW / WATCH / REVERIFY / HOLD_OFF 등) 기록 건수와,
  이후 종가 검증 가능한 과거 완료 건이 있을 때 승률·평균수익률·최대낙폭을 집계해
  reports/feedback_summary_latest.json으로 저장한다.
- [가드레일]
  · 검증 가능한 과거 완료 건이 부족하면 sample_status = "INSUFFICIENT_HISTORY"로 기록하고
    승률·수익률·최대낙폭을 null 유지 (가짜 적중률 금지 · PROPOSAL_ONLY).
"""

from __future__ import annotations

import json
import os
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

DATA_LEDGER_PATH = os.path.join(DATA_DIR, "prediction_ledger.jsonl")
REPORTS_LEDGER_PATH = os.path.join(REPORTS_DIR, "prediction_ledger.jsonl")
UNIVERSE_INDEX_PATH = os.path.join(DATA_DIR, "krx_universe_index.json")
MA_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "ma_snapshots.json")
DEFAULT_OUTPUT_PATH = os.path.join(REPORTS_DIR, "feedback_summary_latest.json")

MIN_COMPLETED_SAMPLES = 5
MIN_ELAPSED_DAYS = 5
KST = timezone(timedelta(hours=9))


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _parse_iso_date(raw: str) -> date | None:
    s = str(raw or "").strip()[:10]
    if not s:
        return None
    try:
        return date.fromisoformat(s)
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


def _write_json_atomic(path: str, payload: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _resolve_ledger_path(explicit_path: str | None = None) -> str:
    if explicit_path:
        return explicit_path
    if os.path.exists(DATA_LEDGER_PATH):
        return DATA_LEDGER_PATH
    return REPORTS_LEDGER_PATH


def _load_ledger_rows(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
                if isinstance(obj, dict) and obj.get("ticker") and obj.get("market_close_date"):
                    rows.append(obj)
            except Exception:
                continue
    return rows


def _load_latest_close_map() -> tuple[dict[str, int], str]:
    prices: dict[str, int] = {}
    as_of_dates: list[str] = []

    uni = _load_json(UNIVERSE_INDEX_PATH, {})
    if uni.get("market_close_date"):
        as_of_dates.append(str(uni["market_close_date"])[:10])
    for row in (uni.get("stocks") or []):
        if isinstance(row, dict) and row.get("ticker"):
            p = row.get("current_price") or row.get("price")
            if p and float(p) > 0:
                prices[_pad_ticker(row["ticker"])] = int(round(float(p)))

    ma = _load_json(MA_SNAPSHOTS_PATH, {})
    if ma.get("ma_as_of"):
        as_of_dates.append(str(ma["ma_as_of"])[:10])
    for raw_tk, row in (ma.get("tickers") or {}).items():
        if isinstance(row, dict) and row.get("close_price") and float(row["close_price"]) > 0:
            tk = _pad_ticker(row.get("ticker") or raw_tk)
            prices[tk] = int(round(float(row["close_price"])))

    as_of = max(as_of_dates) if as_of_dates else datetime.now(KST).strftime("%Y-%m-%d")
    return prices, as_of


def build_feedback_summary(
    ledger_path: str | None = None,
    output_path: str = DEFAULT_OUTPUT_PATH,
    min_elapsed_days: int = MIN_ELAPSED_DAYS,
    min_samples: int = MIN_COMPLETED_SAMPLES,
) -> dict:
    resolved_ledger = _resolve_ledger_path(ledger_path)
    rows = _load_ledger_rows(resolved_ledger)
    latest_prices, as_of_str = _load_latest_close_map()
    as_of_dt = _parse_iso_date(as_of_str) or date.today()

    signal_counts = Counter(str(r.get("action_code") or "UNKNOWN") for r in rows)
    signal_label_map = {
        str(r.get("action_code") or "UNKNOWN"): str(r.get("action_label") or r.get("action_code") or "UNKNOWN")
        for r in rows
    }

    verifiable_by_signal: dict[str, list[float]] = defaultdict(list)
    all_returns: list[float] = []

    for r in rows:
        rec_dt = _parse_iso_date(r.get("market_close_date", ""))
        if rec_dt is None:
            continue
        elapsed = (as_of_dt - rec_dt).days
        if elapsed < min_elapsed_days:
            continue
        tk = _pad_ticker(r.get("ticker", ""))
        entry_p = float(r.get("close_price") or 0)
        cur_p = float(latest_prices.get(tk) or 0)
        if entry_p <= 0 or cur_p <= 0:
            continue
        ret_pct = round(((cur_p / entry_p) - 1.0) * 100.0, 2)
        sig = str(r.get("action_code") or "UNKNOWN")
        verifiable_by_signal[sig].append(ret_pct)
        all_returns.append(ret_pct)

    def _agg_returns(rets: list[float]) -> dict:
        if not rets:
            return {
                "verifiable_count": 0,
                "win_rate_pct": None,
                "avg_return_pct": None,
                "max_drawdown_pct": None,
            }
        wins = sum(1 for x in rets if x > 0)
        worst = min(rets)
        return {
            "verifiable_count": len(rets),
            "win_rate_pct": round((wins / len(rets)) * 100.0, 1),
            "avg_return_pct": round(sum(rets) / len(rets), 2),
            "max_drawdown_pct": round(min(0.0, worst), 2),
        }

    sufficient = len(all_returns) >= min_samples
    sample_status = "SUFFICIENT_HISTORY" if sufficient else "INSUFFICIENT_HISTORY"

    by_signal: dict[str, dict] = {}
    for sig, cnt in sorted(signal_counts.items()):
        rets = verifiable_by_signal.get(sig, [])
        metrics = _agg_returns(rets) if sufficient else {
            "verifiable_count": len(rets),
            "win_rate_pct": None,
            "avg_return_pct": None,
            "max_drawdown_pct": None,
        }
        by_signal[sig] = {
            "action_label": signal_label_map.get(sig, sig),
            "total_records": cnt,
            **metrics,
        }

    overall_metrics = _agg_returns(all_returns) if sufficient else {
        "verifiable_count": len(all_returns),
        "win_rate_pct": None,
        "avg_return_pct": None,
        "max_drawdown_pct": None,
    }

    report = {
        "schema_version": "track-radar-feedback-summary/1.0",
        "mode": "PROPOSAL_ONLY",
        "generated_at": _now_kst_str(),
        "as_of_date": as_of_str,
        "ledger_path": resolved_ledger,
        "total_ledger_records": len(rows),
        "unique_dates": len({r["market_close_date"] for r in rows}),
        "unique_tickers": len({_pad_ticker(r["ticker"]) for r in rows}),
        "min_elapsed_days": min_elapsed_days,
        "min_completed_samples": min_samples,
        "sample_status": sample_status,
        "sample_status_note": (
            f"검증 가능 과거 완료 표본 {len(all_returns)}건 (< 최소 {min_samples}건, 경과 기준 {min_elapsed_days}일) — 적중률·수익률 null 유지"
            if not sufficient
            else f"검증 가능 과거 완료 표본 {len(all_returns)}건 집계 완료"
        ),
        "signal_counts": dict(signal_counts),
        "overall_performance": overall_metrics,
        "by_signal": by_signal,
    }

    _write_json_atomic(output_path, report)
    return report


if __name__ == "__main__":
    rep = build_feedback_summary()
    print(json.dumps(rep, ensure_ascii=False, indent=2))
