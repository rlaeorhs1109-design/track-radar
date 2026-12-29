#!/usr/bin/env python3
"""
Phase 3: 종목별 외인·기관 실수급 경량 수집기 (scripts/sync_investor_flow.py)
- 네이버 모바일 기존 엔드포인트(https://m.stock.naver.com/api/stock/{ticker}/trend) 재활용 (추가 패키지 없음)
- 대상: 포트폴리오 + driver_map(대장주·파생주) + valuation_data + flow_agent 추적 유니버스 전체 (기본 상한 100종목, KRX 2,711 전종목 크롤링 금지)
- 저장: data/investor_flow_snapshots.json (atomic write: .tmp + os.replace)
- [안전 가드레일]
  · 종목 간 0.15~0.25초 지터 딜레이 + 타임아웃 가드로 네이버 API 차단 방지
  · 단건 실패 시 가짜 추정값 금지 -> 기존 스냅샷 보존(stale_fallback=True) 또는 null 유지
  · 전체 수집 실패 시 기존 유효 스냅샷을 덮어쓰지 않고 경고 로그 후 exit 0 반환 (Actions 중단 금지)
"""

from __future__ import annotations

import json
import math
import os
import random
import re
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENTS_DIR = os.path.join(ROOT_DIR, "agents")
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

if AGENTS_DIR not in sys.path:
    sys.path.insert(0, AGENTS_DIR)

try:
    from portfolio_config import DEFAULT_PORTFOLIO_TICKERS  # type: ignore
except Exception:
    DEFAULT_PORTFOLIO_TICKERS = ["353200", "003670", "487240", "207940", "005930"]

OUTPUT_PATH = os.path.join(DATA_DIR, "investor_flow_snapshots.json")
FLOW_REPORT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
VALUATION_REPORT_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
DRIVER_MAP_PATH = os.path.join(DATA_DIR, "driver_map.json")
VALUATION_DATA_PATH = os.path.join(DATA_DIR, "valuation_data.json")

DEFAULT_MAX_TICKERS = 100
JITTER_MIN_SEC = 0.15
JITTER_MAX_SEC = 0.25

KST = timezone(timedelta(hours=9))
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Referer": "https://m.stock.naver.com/",
}


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _to_float_or_none(val) -> float | None:
    if val is None or val == "":
        return None
    if isinstance(val, (int, float)):
        return None if (math.isnan(val) or math.isinf(val)) else float(val)
    s = str(val).replace(",", "").replace("+", "").strip()
    if not s or s.upper() in ("N/A", "NAN", "NULL", "-"):
        return None
    try:
        v = float(s)
        return None if (math.isnan(v) or math.isinf(v)) else v
    except Exception:
        return None


def _fmt_bizdate(raw: str) -> str | None:
    s = re.sub(r"[^0-9]", "", str(raw or ""))
    if len(s) >= 8:
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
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
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, path)


def _http_get_json(url: str, timeout: int = 8, retries: int = 2):
    backoffs = (0.4, 1.0)
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return json.loads(raw)
        except Exception:
            if attempt < retries - 1:
                time.sleep(backoffs[min(attempt, len(backoffs) - 1)])
            else:
                return None
    return None


def _count_consecutive_buy_days(values: list[float | None]) -> int | None:
    """최신 거래일(index 0)부터 역순으로 연속 순매수(> 0) 거래일 수 집계."""
    if not values or all(v is None for v in values):
        return None
    streak = 0
    for v in values:
        if v is None:
            break
        if v > 0:
            streak += 1
        else:
            break
    return streak


def fetch_stock_investor_flow(ticker: str, timeout: int = 8, retries: int = 2) -> dict | None:
    """
    단일 종목의 최근 20거래일 외인·기관 순매수 수량(주)을 조회해
    5거래일 누적 순매수 및 연속 순매수 일수 산출.
    실패 시 None 반환 (가짜 값 생성 금지).
    """
    tk = _pad_ticker(ticker)
    if len(tk) != 6 or not tk.isdigit():
        return None

    url = f"https://m.stock.naver.com/api/stock/{tk}/trend?pageSize=20&page=1"
    data = _http_get_json(url, timeout=timeout, retries=retries)
    if data is None:
        return None
    rows = data if isinstance(data, list) else (data.get("datas") if isinstance(data, dict) else None)
    if not isinstance(rows, list) or not rows:
        return None

    # 최신 거래일 내림차순 정렬 보정
    parsed_rows = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        dt = _fmt_bizdate(row.get("bizdate") or row.get("localTradedAt") or "")
        f_val = _to_float_or_none(
            row.get("foreignerPureBuyQuant")
            if row.get("foreignerPureBuyQuant") is not None
            else (row.get("foreignPureBuyQuant") if row.get("foreignPureBuyQuant") is not None else row.get("frgnPureBuyQuant"))
        )
        i_val = _to_float_or_none(
            row.get("organPureBuyQuant")
            if row.get("organPureBuyQuant") is not None
            else (row.get("institutionPureBuyQuant") if row.get("institutionPureBuyQuant") is not None else row.get("orgnPureBuyQuant"))
        )
        if f_val is None and i_val is None:
            continue
        parsed_rows.append((dt or "", f_val, i_val))

    if not parsed_rows:
        return None

    parsed_rows.sort(key=lambda r: r[0], reverse=True)
    as_of_date = parsed_rows[0][0] or None

    recent_5 = parsed_rows[:5]
    f_vals_5 = [r[1] for r in recent_5 if r[1] is not None]
    i_vals_5 = [r[2] for r in recent_5 if r[2] is not None]

    f_5d_net = int(round(sum(f_vals_5))) if f_vals_5 else None
    i_5d_net = int(round(sum(i_vals_5))) if i_vals_5 else None
    f_consec = _count_consecutive_buy_days([r[1] for r in parsed_rows])
    i_consec = _count_consecutive_buy_days([r[2] for r in parsed_rows])

    return {
        "ticker": tk,
        "stock_foreign_5d_net": f_5d_net,
        "stock_inst_5d_net": i_5d_net,
        "unit": "shares",
        "foreign_consec_buy_days": f_consec,
        "inst_consec_buy_days": i_consec,
        "days_sampled": len(recent_5),
        "as_of_date": as_of_date,
        "source": "naver-mobile-trend",
        "stale_fallback": False,
        "updated_at": _now_kst_str(),
    }


def _build_target_tickers(
    explicit_tickers: list[str] | None = None,
    max_tickers: int = DEFAULT_MAX_TICKERS,
) -> list[str]:
    """
    추적 유니버스(포트폴리오 + driver_map 대장주/파생주 + valuation_data + flow_agent 추적 종목)를
    중복 제거해 수집 목록 구성 (최대 max_tickers건, KRX 2,711 전종목 무차별 크롤링 방지).
    """
    cap = max(1, min(int(max_tickers), 100))
    ordered: list[str] = []

    def _add(tk_raw: str):
        tk = _pad_ticker(tk_raw)
        if len(tk) == 6 and tk.isdigit() and tk not in ordered and len(ordered) < cap:
            ordered.append(tk)

    # 1) 명시/기본 보유 포트폴리오 최우선
    for tk in (explicit_tickers or DEFAULT_PORTFOLIO_TICKERS):
        _add(tk)

    # explicit_tickers가 직접 주어진 CLI 호출이 아니면 추적 유니버스 전체 확장
    if not explicit_tickers:
        # 2) driver_map 대장주 + 파생주 전체
        drv_doc = _load_json(DRIVER_MAP_PATH, {})
        for drv in (drv_doc.get("drivers") or []):
            if not isinstance(drv, dict):
                continue
            for ld in (drv.get("leaders") or []):
                if isinstance(ld, dict) and ld.get("ticker"):
                    _add(ld["ticker"])
            for dv in (drv.get("derivatives") or []):
                if isinstance(dv, dict) and dv.get("ticker"):
                    _add(dv["ticker"])

        # 3) valuation_data.json 추적 대상 전 종목
        val_doc = _load_json(VALUATION_DATA_PATH, {})
        val_stocks = ((val_doc.get("valuation") or {}).get("stocks") or []) if isinstance(val_doc, dict) else []
        for st in val_stocks:
            if isinstance(st, dict) and st.get("ticker"):
                _add(st["ticker"])

        # 4) valuation_agent_latest.json (보유 진단 + 섹터별 저평가 TOP10 후보)
        val_rep = _load_json(VALUATION_REPORT_PATH, {})
        for row in (val_rep.get("portfolio_diagnostics") or []):
            if isinstance(row, dict) and row.get("ticker"):
                _add(row["ticker"])
        by_sec = ((val_rep.get("sector_undervalued_top10") or {}).get("by_sector") or {})
        if isinstance(by_sec, dict):
            for arr in by_sec.values():
                if not isinstance(arr, list):
                    continue
                for row in arr:
                    if isinstance(row, dict) and row.get("ticker"):
                        _add(row["ticker"])

        # 5) 기존 flow_agent 상위 후보 및 전체 추적 종목 보강
        flow_doc = _load_json(FLOW_REPORT_PATH, {})
        for c in ((flow_doc.get("trend_reversal_summary") or {}).get("candidates") or []):
            if isinstance(c, dict) and c.get("ticker"):
                _add(c["ticker"])
        for row in (flow_doc.get("all_tracked_flow_signals") or []):
            if isinstance(row, dict) and row.get("ticker"):
                _add(row["ticker"])

    return ordered


def _has_valid_flow(rec: dict | None) -> bool:
    return bool(
        isinstance(rec, dict)
        and (rec.get("stock_foreign_5d_net") is not None or rec.get("stock_inst_5d_net") is not None)
    )


def sync_investor_flow(
    tickers: list[str] | None = None,
    output_path: str = OUTPUT_PATH,
    max_tickers: int = DEFAULT_MAX_TICKERS,
    timeout: int = 8,
    retries: int = 2,
    jitter_range: tuple[float, float] = (JITTER_MIN_SEC, JITTER_MAX_SEC),
) -> dict:
    started_at = time.perf_counter()
    now_str = _now_kst_str()
    prev_doc = _load_json(output_path, {})
    prev_tickers = prev_doc.get("tickers") if isinstance(prev_doc.get("tickers"), dict) else {}

    target_list = _build_target_tickers(explicit_tickers=tickers, max_tickers=max_tickers)
    out_tickers: dict[str, dict] = {}
    stats = {
        "total": len(target_list),
        "live_ok": 0,
        "fallback_preserved": 0,
        "failed_null": 0,
    }
    as_of_dates: list[str] = []

    j_lo, j_hi = jitter_range
    for idx, tk in enumerate(target_list):
        if idx > 0 and j_hi > 0:
            delay = random.uniform(max(0.0, j_lo), max(j_lo, j_hi))
            if delay > 0:
                time.sleep(delay)

        prev_rec = prev_tickers.get(tk) if isinstance(prev_tickers.get(tk), dict) else None
        try:
            rec = fetch_stock_investor_flow(tk, timeout=timeout, retries=retries)
        except Exception as exc:
            print(f"[경고] 수급 조회 예외({tk}): {exc}")
            rec = None

        if _has_valid_flow(rec):
            assert rec is not None
            out_tickers[tk] = rec
            stats["live_ok"] += 1
            if rec.get("as_of_date"):
                as_of_dates.append(rec["as_of_date"])
        elif _has_valid_flow(prev_rec):
            assert prev_rec is not None
            preserved = dict(prev_rec)
            preserved["stale_fallback"] = True
            preserved["updated_at"] = now_str
            out_tickers[tk] = preserved
            stats["fallback_preserved"] += 1
            if preserved.get("as_of_date"):
                as_of_dates.append(preserved["as_of_date"])
            print(f"[경고] 수급 조회 실패({tk}) → 직전 스냅샷 보존(stale_fallback=True)")
        else:
            out_tickers[tk] = {
                "ticker": tk,
                "stock_foreign_5d_net": None,
                "stock_inst_5d_net": None,
                "unit": "shares",
                "foreign_consec_buy_days": None,
                "inst_consec_buy_days": None,
                "days_sampled": 0,
                "as_of_date": None,
                "source": "naver-mobile-trend",
                "stale_fallback": True,
                "updated_at": now_str,
            }
            stats["failed_null"] += 1
            print(f"[경고] 수급 조회 실패({tk}) → null 유지")

    # 기존 스냅샷에 존재하던 직전 유효 종목이 이번 목록 밖이라도 삭제하지 않고 백그라운드 보존
    extra_preserved = 0
    for old_tk, old_rec in prev_tickers.items():
        ptk = _pad_ticker(old_tk)
        if ptk and ptk not in out_tickers and _has_valid_flow(old_rec):
            preserved = dict(old_rec)
            preserved["stale_fallback"] = True
            out_tickers[ptk] = preserved
            extra_preserved += 1
            if preserved.get("as_of_date"):
                as_of_dates.append(preserved["as_of_date"])
    if extra_preserved:
        stats["extra_background_preserved"] = extra_preserved

    elapsed_sec = round(time.perf_counter() - started_at, 2)

    # 전체 실패 시 기존 유효 스냅샷 덮어쓰지 않고 보존 (exit 0)
    if stats["live_ok"] == 0 and prev_tickers:
        print("⚠ 전 종목 수급 조회 실패 — 기존 data/investor_flow_snapshots.json을 덮어쓰지 않고 보존합니다.")
        return {
            "output_path": output_path,
            "written": False,
            "elapsed_sec": elapsed_sec,
            "stats": stats,
            "as_of_date": prev_doc.get("as_of_date"),
        }

    latest_as_of = max(as_of_dates) if as_of_dates else prev_doc.get("as_of_date")
    payload = {
        "schema_version": "track-radar-investor-flow/1.0",
        "updated_at": now_str,
        "as_of_date": latest_as_of,
        "unit": "shares",
        "source": "naver-mobile-trend",
        "elapsed_sec": elapsed_sec,
        "stats": stats,
        "tickers": out_tickers,
    }
    _write_json_atomic(output_path, payload)
    return {
        "output_path": output_path,
        "written": True,
        "as_of_date": latest_as_of,
        "elapsed_sec": elapsed_sec,
        "stats": stats,
        "sample_tickers": {
            tk: out_tickers[tk]
            for tk in target_list[:3]
            if tk in out_tickers
        },
    }


if __name__ == "__main__":
    cli_tks = [a for a in sys.argv[1:] if not a.startswith("--")]
    try:
        res = sync_investor_flow(tickers=cli_tks or None)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    except Exception as exc:
        print(f"[경고] sync_investor_flow 예기치 못한 오류(안전 종료): {exc}", file=sys.stderr)
    raise SystemExit(0)
