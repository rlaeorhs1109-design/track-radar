#!/usr/bin/env python3
"""
글로벌 오버나이트 매크로 수집기 (scripts/sync_overnight_global.py)
- 평일 장 시작 전(07:45 KST) 밤사이 미국장·섹터 지수·환율·한국 야간 프록시를 무료 HTTP API로 수집
- 출력: data/overnight_global_snapshots.json (atomic write: .tmp + os.replace)
- [절대 가드레일]
  · 본체 프론트엔드 및 기존 daily-radar/daily-agents 파이프라인 미간섭
  · 무료 소스 실패 또는 KOSPI200 야간선물 미확보 시 가짜·추정값 생성 금지
    (null + source/fallback 플래그 기록, 직전 유효 스냅샷 존재 시 stale=true 보존, exit 0)
  · 0.0 falsy 방지: 모든 수치 비교에서 is None / is not None 명시 사용
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import quote

import requests

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(SCRIPT_DIR)
DATA_DIR = os.path.join(ROOT_DIR, "data")
DEFAULT_OUTPUT_PATH = os.path.join(DATA_DIR, "overnight_global_snapshots.json")

KST = timezone(timedelta(hours=9))
HTTP_TIMEOUT = (4, 8)
MAX_RETRIES = 2

YAHOO_CHART_HOSTS = (
    "https://query1.finance.yahoo.com/v8/finance/chart",
    "https://query2.finance.yahoo.com/v8/finance/chart",
)

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json,text/plain,*/*",
}

# 수집 대상 글로벌 오버나이트 심볼 정의
SYMBOL_SPECS: list[dict[str, str]] = [
    # 미국 주요 지수
    {"key": "SP500", "symbol": "^GSPC", "name": "S&P 500", "category": "us_index", "unit": "pt"},
    {"key": "NASDAQ", "symbol": "^IXIC", "name": "나스닥 종합", "category": "us_index", "unit": "pt"},
    {"key": "SOX", "symbol": "^SOX", "name": "필라델피아 반도체", "category": "us_index", "unit": "pt"},
    {"key": "VIX", "symbol": "^VIX", "name": "CBOE 변동성지수(VIX)", "category": "us_index", "unit": "pt"},
    {"key": "US10Y", "symbol": "^TNX", "name": "미국 10년물 국채금리", "category": "us_index", "unit": "pct"},
    # 한국 연계 프록시 · 환율
    {"key": "EWY", "symbol": "EWY", "name": "MSCI Korea ETF (EWY)", "category": "kr_proxy", "unit": "usd"},
    {"key": "USDKRW", "symbol": "KRW=X", "name": "원/달러 환율 (USD/KRW)", "category": "kr_proxy", "unit": "krw"},
    # 섹터 참고
    {"key": "TSLA", "symbol": "TSLA", "name": "테슬라 (2차전지 참고)", "category": "sector_ref", "unit": "usd"},
    {"key": "LIT", "symbol": "LIT", "name": "리튬·배터리 ETF (LIT)", "category": "sector_ref", "unit": "usd"},
    {"key": "XBI", "symbol": "XBI", "name": "미국 바이오텍 ETF (XBI)", "category": "sector_ref", "unit": "usd"},
]

# 장마감 사후 매칭용 국내 지수 참고 히스토리 (학습 원장 realized_kr 매칭 보조)
KR_INDEX_SPECS: list[dict[str, str]] = [
    {"key": "KOSPI", "symbol": "^KS11", "name": "코스피 지수"},
    {"key": "KOSDAQ", "symbol": "^KQ11", "name": "코스닥 지수"},
]

# 장마감 사후 매칭용 국내 섹터 대표주 히스토리 (학습 원장 섹터별 실제 등락률 매칭)
KR_SECTOR_REP_SPECS: list[dict[str, str]] = [
    {"key": "005930", "symbol": "005930.KS", "name": "삼성전자", "sector": "semiconductor"},
    {"key": "000660", "symbol": "000660.KS", "name": "SK하이닉스", "sector": "semiconductor"},
    {"key": "373220", "symbol": "373220.KS", "name": "LG에너지솔루션", "sector": "battery"},
    {"key": "003670", "symbol": "003670.KS", "name": "포스코퓨처엠", "sector": "battery"},
    {"key": "207940", "symbol": "207940.KS", "name": "삼성바이오로직스", "sector": "bio_growth"},
    {"key": "068270", "symbol": "068270.KS", "name": "셀트리온", "sector": "bio_growth"},
    {"key": "105560", "symbol": "105560.KS", "name": "KB금융", "sector": "fin_value"},
    {"key": "055550", "symbol": "055550.KS", "name": "신한지주", "sector": "fin_value"},
]


def _now_kst() -> datetime:
    return datetime.now(KST)


def _now_kst_str() -> str:
    return _now_kst().strftime("%Y-%m-%d %H:%M KST")


def _today_kst_str() -> str:
    return _now_kst().strftime("%Y-%m-%d")


def _to_float(val: Any) -> float | None:
    if val is None or val == "" or isinstance(val, bool):
        return None
    try:
        f = float(val)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except Exception:
        return None


def _load_json(path: str, default: Any = None) -> Any:
    if not path or not os.path.exists(path):
        return {} if default is None else default
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {} if default is None else default


def _write_json_atomic(path: str, payload: dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp_path, path)


def _ts_to_local_date(ts: Any, gmtoffset_sec: Any) -> str | None:
    t = _to_float(ts)
    if t is None:
        return None
    offset = _to_float(gmtoffset_sec)
    tz = timezone(timedelta(seconds=int(offset))) if offset is not None else timezone.utc
    try:
        return datetime.fromtimestamp(t, tz=tz).strftime("%Y-%m-%d")
    except Exception:
        return None


_HTTP_SESSION: requests.Session | None = None


def _get_http_session() -> requests.Session:
    global _HTTP_SESSION
    if _HTTP_SESSION is None:
        s = requests.Session()
        s.headers.update(HEADERS)
        _HTTP_SESSION = s
    return _HTTP_SESSION


def fetch_yahoo_chart(symbol: str, range_str: str = "10d", interval: str = "1d") -> dict[str, Any]:
    """
    Yahoo Finance v8 chart JSON 조회 (query1 -> query2 폴백, timeout 가드 포함).
    성공 시 raw chart result dict 반환, 실패 시 예외 발생.
    """
    encoded = quote(symbol, safe="")
    session = _get_http_session()
    last_err: Exception | None = None
    for attempt in range(MAX_RETRIES):
        host = YAHOO_CHART_HOSTS[attempt % len(YAHOO_CHART_HOSTS)]
        url = f"{host}/{encoded}"
        try:
            resp = session.get(
                url,
                params={"range": range_str, "interval": interval},
                timeout=HTTP_TIMEOUT,
            )
            if resp.status_code != 200:
                last_err = RuntimeError(f"HTTP {resp.status_code}")
                time.sleep(0.35)
                continue
            data = resp.json()
            chart = data.get("chart") if isinstance(data, dict) else None
            err_obj = chart.get("error") if isinstance(chart, dict) else None
            if err_obj:
                last_err = RuntimeError(f"yahoo_error:{err_obj}")
                time.sleep(0.35)
                continue
            results = (chart or {}).get("result") or []
            if not results or not isinstance(results[0], dict):
                last_err = RuntimeError("empty_chart_result")
                time.sleep(0.35)
                continue
            return results[0]
        except Exception as exc:
            last_err = exc
            time.sleep(0.35)
    raise RuntimeError(f"fetch_failed({symbol}): {last_err}")


def parse_yahoo_chart_result(
    result: dict[str, Any],
    spec: dict[str, str],
    collected_at_kst: str,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """
    Yahoo chart result dict -> (표준 심볼 레코드, 일별 히스토리 목록).
    0.0 falsy 방지: 모든 수치에 is None / is not None 명시 적용.
    """
    meta = result.get("meta") if isinstance(result.get("meta"), dict) else {}
    timestamps = result.get("timestamp") if isinstance(result.get("timestamp"), list) else []
    indicators = result.get("indicators") if isinstance(result.get("indicators"), dict) else {}
    quote_list = indicators.get("quote") if isinstance(indicators.get("quote"), list) else []
    quote_obj = quote_list[0] if quote_list and isinstance(quote_list[0], dict) else {}
    closes_raw = quote_obj.get("close") if isinstance(quote_obj.get("close"), list) else []
    gmtoffset = meta.get("gmtoffset")

    # 유효한 (date, close) 쌍 추출 (동일 날짜 중복 시 마지막 값 우선)
    daily_map: dict[str, float] = {}
    daily_order: list[str] = []
    for ts, c_raw in zip(timestamps, closes_raw):
        c_val = _to_float(c_raw)
        d_str = _ts_to_local_date(ts, gmtoffset)
        if c_val is None or d_str is None:
            continue
        if d_str not in daily_map:
            daily_order.append(d_str)
        daily_map[d_str] = c_val

    daily_series: list[dict[str, Any]] = []
    prev_c: float | None = None
    for d_str in daily_order:
        c_val = daily_map[d_str]
        pct = None
        if prev_c is not None and prev_c != 0.0:
            pct = round(((c_val - prev_c) / prev_c) * 100.0, 3)
        daily_series.append({
            "trade_date": d_str,
            "close": round(c_val, 4),
            "prev_close": round(prev_c, 4) if prev_c is not None else None,
            "change_pct": pct,
        })
        prev_c = c_val

    close_val: float | None = None
    prev_close_val: float | None = None
    trade_date: str | None = None

    if len(daily_series) >= 2:
        close_val = daily_series[-1]["close"]
        prev_close_val = daily_series[-2]["close"]
        trade_date = daily_series[-1]["trade_date"]
    elif len(daily_series) == 1:
        close_val = daily_series[-1]["close"]
        trade_date = daily_series[-1]["trade_date"]
        meta_prev = _to_float(meta.get("previousClose"))
        if meta_prev is None:
            meta_prev = _to_float(meta.get("chartPreviousClose"))
        if meta_prev is not None and meta_prev != 0.0:
            prev_close_val = round(meta_prev, 4)
    else:
        reg_price = _to_float(meta.get("regularMarketPrice"))
        reg_prev = _to_float(meta.get("previousClose"))
        if reg_prev is None:
            reg_prev = _to_float(meta.get("chartPreviousClose"))
        reg_date = _ts_to_local_date(meta.get("regularMarketTime"), gmtoffset)
        if reg_price is not None:
            close_val = round(reg_price, 4)
            trade_date = reg_date
        if reg_prev is not None and reg_prev != 0.0:
            prev_close_val = round(reg_prev, 4)

    change_abs: float | None = None
    change_pct: float | None = None
    change_bp: float | None = None
    if close_val is not None and prev_close_val is not None:
        change_abs = round(close_val - prev_close_val, 4)
        if prev_close_val != 0.0:
            change_pct = round(((close_val - prev_close_val) / prev_close_val) * 100.0, 3)
        if spec.get("key") == "US10Y":
            # ^TNX는 % 단위(예: 5.036)이므로 bp 변동 = diff * 100
            change_bp = round((close_val - prev_close_val) * 100.0, 2)

    record: dict[str, Any] = {
        "key": spec["key"],
        "symbol": spec["symbol"],
        "name": spec["name"],
        "category": spec.get("category", "other"),
        "unit": spec.get("unit", "pt"),
        "close": close_val,
        "prev_close": prev_close_val,
        "change_abs": change_abs,
        "change_pct": change_pct,
        "trade_date": trade_date,
        "currency": meta.get("currency"),
        "collected_at_kst": collected_at_kst,
        "stale": close_val is None,
        "source": "yahoo_chart_v8" if close_val is not None else "UNAVAILABLE",
        "fallback_reason": None if close_val is not None else "no_valid_close",
    }
    if spec.get("key") == "US10Y":
        record["change_bp"] = change_bp

    return record, daily_series[-10:]


def _build_unavailable_symbol(
    spec: dict[str, str],
    collected_at_kst: str,
    prev_record: dict[str, Any] | None,
    reason: str,
) -> dict[str, Any]:
    """
    수집 실패 시 안전 폴백:
    - 직전 유효 스냅샷이 있으면 수치 보존 + stale=True
    - 직전 스냅샷이 없으면 null 기록 (절대 가짜·추정값 생성 금지)
    """
    if isinstance(prev_record, dict) and prev_record.get("close") is not None:
        preserved = dict(prev_record)
        preserved["stale"] = True
        preserved["source"] = "prev_snapshot_fallback"
        preserved["fallback_reason"] = reason
        preserved["last_attempt_at_kst"] = collected_at_kst
        return preserved

    rec: dict[str, Any] = {
        "key": spec["key"],
        "symbol": spec["symbol"],
        "name": spec["name"],
        "category": spec.get("category", "other"),
        "unit": spec.get("unit", "pt"),
        "close": None,
        "prev_close": None,
        "change_abs": None,
        "change_pct": None,
        "trade_date": None,
        "currency": None,
        "collected_at_kst": collected_at_kst,
        "stale": True,
        "source": "UNAVAILABLE",
        "fallback_reason": reason,
    }
    if spec.get("key") == "US10Y":
        rec["change_bp"] = None
    return rec


def _build_kospi200_night_futures_record(
    collected_at_kst: str,
    ewy_record: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    KOSPI200 야간선물: 무료·안정 공식 야간선물 실시간/종가 API 미확보 시
    절대 추정값을 만들지 않고 null + UNAVAILABLE_USE_EWY_PROXY 명시.
    """
    ewy_pct = ewy_record.get("change_pct") if isinstance(ewy_record, dict) else None
    ewy_date = ewy_record.get("trade_date") if isinstance(ewy_record, dict) else None
    return {
        "key": "KOSPI200_NIGHT_FUTURES",
        "symbol": None,
        "name": "KOSPI200 야간선물",
        "category": "kr_night_futures",
        "close": None,
        "prev_close": None,
        "change_abs": None,
        "change_pct": None,
        "trade_date": None,
        "collected_at_kst": collected_at_kst,
        "stale": True,
        "futures_source": "UNAVAILABLE_USE_EWY_PROXY",
        "proxy_symbol": "EWY",
        "proxy_change_pct": ewy_pct,
        "proxy_trade_date": ewy_date,
        "note": "무료 안정 KOSPI200 야간선물 소스 미확보로 null 유지 — EWY(MSCI Korea ETF) 프록시 전환",
    }


def sync_overnight_global(
    output_path: str = DEFAULT_OUTPUT_PATH,
    fetcher: Callable[[str, str, str], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """
    글로벌 오버나이트 스냅샷 수집 및 atomic 저장.
    - fetcher: 테스트/모킹 주입용 (기본값: fetch_yahoo_chart)
    - 단건/전체 실패 시 예외를 던지지 않고 기존 스냅샷 보존 또는 null 기록 후 정상 dict 반환.
    """
    fetch_fn = fetcher if fetcher is not None else fetch_yahoo_chart
    collected_at_kst = _now_kst_str()
    collected_date_kst = _today_kst_str()

    prev_snapshot = _load_json(output_path, default={})
    prev_symbols = prev_snapshot.get("symbols") if isinstance(prev_snapshot.get("symbols"), dict) else {}
    prev_kr_history = (
        prev_snapshot.get("kr_index_history")
        if isinstance(prev_snapshot.get("kr_index_history"), dict)
        else {}
    )
    prev_sector_rep_history = (
        prev_snapshot.get("kr_sector_rep_history")
        if isinstance(prev_snapshot.get("kr_sector_rep_history"), dict)
        else {}
    )

    symbols_out: dict[str, dict[str, Any]] = {}
    live_ok_keys: list[str] = []
    preserved_keys: list[str] = []
    unavailable_keys: list[str] = []
    errors: dict[str, str] = {}

    for spec in SYMBOL_SPECS:
        key = spec["key"]
        symbol = spec["symbol"]
        try:
            raw_res = fetch_fn(symbol, "10d", "1d")
            rec, _ = parse_yahoo_chart_result(raw_res, spec, collected_at_kst)
            if rec.get("close") is not None:
                symbols_out[key] = rec
                live_ok_keys.append(key)
            else:
                fb = _build_unavailable_symbol(spec, collected_at_kst, prev_symbols.get(key), "empty_close")
                symbols_out[key] = fb
                errors[key] = "empty_close"
                if fb.get("source") == "prev_snapshot_fallback":
                    preserved_keys.append(key)
                else:
                    unavailable_keys.append(key)
        except Exception as exc:
            err_msg = str(exc)[:180]
            errors[key] = err_msg
            fb = _build_unavailable_symbol(spec, collected_at_kst, prev_symbols.get(key), err_msg)
            symbols_out[key] = fb
            if fb.get("source") == "prev_snapshot_fallback":
                preserved_keys.append(key)
            else:
                unavailable_keys.append(key)

    # 사후 학습 원장 매칭용 국내 지수 최근 일별 히스토리 (^KS11, ^KQ11)
    kr_index_history: dict[str, list[dict[str, Any]]] = {}
    for kspec in KR_INDEX_SPECS:
        kkey = kspec["key"]
        ksym = kspec["symbol"]
        try:
            raw_res = fetch_fn(ksym, "15d", "1d")
            _, series = parse_yahoo_chart_result(raw_res, kspec, collected_at_kst)
            if series:
                kr_index_history[kkey] = series
            elif isinstance(prev_kr_history.get(kkey), list):
                kr_index_history[kkey] = prev_kr_history[kkey]
            else:
                kr_index_history[kkey] = []
        except Exception:
            kr_index_history[kkey] = (
                prev_kr_history[kkey] if isinstance(prev_kr_history.get(kkey), list) else []
            )

    # 사후 학습 원장 매칭용 국내 섹터 대표주 최근 일별 히스토리
    kr_sector_rep_history: dict[str, dict[str, Any]] = {}
    for rspec in KR_SECTOR_REP_SPECS:
        rkey = rspec["key"]
        rsym = rspec["symbol"]
        prev_entry = prev_sector_rep_history.get(rkey) if isinstance(prev_sector_rep_history.get(rkey), dict) else {}
        try:
            raw_res = fetch_fn(rsym, "15d", "1d")
            _, series = parse_yahoo_chart_result(raw_res, rspec, collected_at_kst)
            if series:
                kr_sector_rep_history[rkey] = {
                    "ticker": rkey,
                    "symbol": rsym,
                    "name": rspec["name"],
                    "sector": rspec["sector"],
                    "series": series,
                    "stale": False,
                }
            elif isinstance(prev_entry.get("series"), list):
                kr_sector_rep_history[rkey] = {**prev_entry, "stale": True}
            else:
                kr_sector_rep_history[rkey] = {
                    "ticker": rkey,
                    "symbol": rsym,
                    "name": rspec["name"],
                    "sector": rspec["sector"],
                    "series": [],
                    "stale": True,
                }
        except Exception:
            if isinstance(prev_entry.get("series"), list) and prev_entry.get("series"):
                kr_sector_rep_history[rkey] = {**prev_entry, "stale": True}
            else:
                kr_sector_rep_history[rkey] = {
                    "ticker": rkey,
                    "symbol": rsym,
                    "name": rspec["name"],
                    "sector": rspec["sector"],
                    "series": [],
                    "stale": True,
                }

    futures_rec = _build_kospi200_night_futures_record(
        collected_at_kst=collected_at_kst,
        ewy_record=symbols_out.get("EWY"),
    )

    all_failed = len(live_ok_keys) == 0
    # 가장 최근 미국 거래일 계산 (유효 심볼 기준)
    us_dates = [
        symbols_out[k]["trade_date"]
        for k in ("SP500", "NASDAQ", "SOX", "EWY")
        if isinstance(symbols_out.get(k), dict) and symbols_out[k].get("trade_date")
    ]
    latest_us_trade_date = max(us_dates) if us_dates else prev_snapshot.get("latest_us_trade_date")

    payload: dict[str, Any] = {
        "schema_version": "track-radar-overnight-global/1.0",
        "mode": "PROPOSAL_ONLY",
        "auto_execute": False,
        "collected_at_kst": collected_at_kst,
        "collected_date_kst": collected_date_kst,
        "latest_us_trade_date": latest_us_trade_date,
        "stale": all_failed or len(live_ok_keys) < len(SYMBOL_SPECS),
        "all_failed_fallback": all_failed,
        "futures_source": futures_rec["futures_source"],
        "kospi200_night_futures": futures_rec,
        "stats": {
            "total_symbols": len(SYMBOL_SPECS),
            "live_ok": len(live_ok_keys),
            "fallback_preserved": len(preserved_keys),
            "unavailable": len(unavailable_keys),
            "live_ok_keys": live_ok_keys,
            "fallback_preserved_keys": preserved_keys,
            "unavailable_keys": unavailable_keys,
        },
        "symbols": symbols_out,
        "kr_index_history": kr_index_history,
        "kr_sector_rep_history": kr_sector_rep_history,
        "errors": errors,
    }

    _write_json_atomic(output_path, payload)
    return payload


def main() -> int:
    parser = argparse.ArgumentParser(description="글로벌 오버나이트 매크로 수집기 (Track Radar)")
    parser.add_argument(
        "--output",
        default=DEFAULT_OUTPUT_PATH,
        help="출력 JSON 경로 (기본: data/overnight_global_snapshots.json)",
    )
    args = parser.parse_args()

    try:
        result = sync_overnight_global(output_path=args.output)
        stats = result.get("stats") or {}
        print(
            f"[sync_overnight_global] collected_at={result.get('collected_at_kst')} "
            f"us_trade_date={result.get('latest_us_trade_date')} "
            f"live_ok={stats.get('live_ok')}/{stats.get('total_symbols')} "
            f"preserved={stats.get('fallback_preserved')} "
            f"unavailable={stats.get('unavailable')} "
            f"futures_source={result.get('futures_source')}"
        )
        for k in ("SP500", "NASDAQ", "SOX", "VIX", "US10Y", "EWY", "USDKRW", "TSLA", "LIT", "XBI"):
            row = (result.get("symbols") or {}).get(k) or {}
            c_val = row.get("close")
            p_val = row.get("change_pct")
            dt = row.get("trade_date")
            src = row.get("source")
            pct_str = f"{p_val:+.2f}%" if p_val is not None else "null"
            close_str = f"{c_val}" if c_val is not None else "null"
            extra = f" ({row.get('change_bp'):+.1f}bp)" if k == "US10Y" and row.get("change_bp") is not None else ""
            print(f"  - {k:7s} ({row.get('symbol')}): close={close_str} chg={pct_str}{extra} date={dt} src={src}")
        return 0
    except Exception as exc:
        print(f"[sync_overnight_global] WARN unexpected error (safe exit 0): {exc}", file=sys.stderr)
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
