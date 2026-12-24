#!/usr/bin/env python3
"""
전일 장종료 기준 현재가(종가) 경량 동기화 스크립트 (scripts/update_close_prices.py)
- data/krx_universe_index.json (2,711종목) 및 data/consensus_cache.json의
  price / current_price를 최신 전일 장종료 종가로 갱신
- 결측/조회 실패 종목은 직전 종가를 안전하게 보존
- 업데이트 기준일(price_as_of, market_close_date)을 메타데이터로 기록
"""

from __future__ import annotations

import json
import math
import os
import re
import time
import urllib.request
from datetime import datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
UNIVERSE_INDEX_PATH = os.path.join(DATA_DIR, "krx_universe_index.json")
CONSENSUS_CACHE_PATH = os.path.join(DATA_DIR, "consensus_cache.json")

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Referer": "https://m.stock.naver.com/",
}


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _to_float(val, default=float("nan")) -> float:
    if val is None:
        return default
    if isinstance(val, (int, float)):
        return default if math.isnan(val) else float(val)
    s = str(val).replace(",", "").replace("%", "").strip()
    if not s or s.upper() in ("N/A", "NAN", "NULL", "-"):
        return default
    try:
        v = float(s)
        return default if math.isnan(v) else v
    except Exception:
        return default


def _http_get_json(url: str, timeout: int = 12, retries: int = 3):
    backoffs = (0.4, 1.0, 2.0)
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


def _write_json_atomic(path: str, payload: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, path)


def _extract_trade_date(iso_str: str) -> str:
    if not iso_str:
        return ""
    m = re.match(r"^(\d{4}-\d{2}-\d{2})", str(iso_str).strip())
    return m.group(1) if m else ""


def fetch_bulk_close_prices(max_pages: int = 50) -> tuple[dict[str, dict], str]:
    """
    네이버 모바일 시가총액 API(KOSPI / KOSDAQ) 전 페이지 순회로 전 상장종목 최신 종가 수집.
    반환: (ticker -> {price, market_cap_eok, trade_date, traded_at}, latest_market_close_date)
    """
    price_map: dict[str, dict] = {}
    trade_dates: list[str] = []

    for market_code in ("KOSPI", "KOSDAQ"):
        total_pages = max_pages
        empty_streak = 0
        for page in range(1, max_pages + 1):
            if page > total_pages:
                break
            url = f"https://m.stock.naver.com/api/stocks/marketValue/{market_code}?page={page}&pageSize=100"
            data = _http_get_json(url, timeout=12, retries=3)
            if not isinstance(data, dict):
                empty_streak += 1
                if empty_streak >= 3:
                    break
                continue

            if page == 1:
                total_cnt = int(_to_float(data.get("totalCount"), 0.0) or 0)
                if total_cnt > 0:
                    total_pages = min(max_pages, int(math.ceil(total_cnt / 100.0)) + 1)

            rows = data.get("stocks")
            if not isinstance(rows, list) or not rows:
                empty_streak += 1
                if empty_streak >= 3:
                    break
                continue
            empty_streak = 0

            for r in rows:
                if not isinstance(r, dict):
                    continue
                tk = str(r.get("itemCode") or "").strip().zfill(6)
                if len(tk) != 6 or not tk.isdigit():
                    continue
                close_p = _to_float(r.get("closePrice"), 0.0)
                if math.isnan(close_p) or close_p <= 0:
                    continue
                mcap_raw = _to_float(r.get("marketValue"), float("nan"))
                mcap_eok = None
                if not math.isnan(mcap_raw) and mcap_raw > 0:
                    mcap_eok = int(round(mcap_raw / 1e8 if mcap_raw > 1e8 else mcap_raw))
                traded_at = str(r.get("localTradedAt") or "").strip()
                tdate = _extract_trade_date(traded_at)
                if tdate:
                    trade_dates.append(tdate)
                price_map[tk] = {
                    "price": int(round(close_p)),
                    "market_cap_eok": mcap_eok,
                    "trade_date": tdate,
                    "traded_at": traded_at,
                }

            if len(rows) < 100:
                break

    latest_close_date = max(trade_dates) if trade_dates else ""
    return price_map, latest_close_date


def fetch_single_close_price(ticker: str) -> dict | None:
    tk = str(ticker or "").strip().zfill(6)
    if len(tk) != 6 or not tk.isdigit():
        return None
    url = f"https://polling.finance.naver.com/api/realtime/domestic/stock/{tk}"
    data = _http_get_json(url, timeout=10, retries=2)
    datas = data.get("datas") if isinstance(data, dict) else None
    if isinstance(datas, list) and datas:
        row = datas[0]
        p = _to_float(row.get("closePrice"), 0.0)
        if not math.isnan(p) and p > 0:
            traded_at = str(row.get("localTradedAt") or "").strip()
            return {
                "price": int(round(p)),
                "market_cap_eok": None,
                "trade_date": _extract_trade_date(traded_at),
                "traded_at": traded_at,
            }
    return None


def update_close_prices(
    universe_path: str = UNIVERSE_INDEX_PATH,
    consensus_path: str = CONSENSUS_CACHE_PATH,
) -> dict:
    now_kst = _now_kst_str()
    bulk_map, market_close_date = fetch_bulk_close_prices(max_pages=50)

    if not market_close_date:
        # 네트워크 실패 시 전일 기준 추정일자 폴백
        market_close_date = (datetime.now(KST) - timedelta(days=1)).strftime("%Y-%m-%d")

    price_as_of = f"{market_close_date} 장종료 ({now_kst})"

    # 1) data/krx_universe_index.json 갱신
    uni_stats = {"total": 0, "updated": 0, "fallback_preserved": 0, "failed": 0}
    if os.path.exists(universe_path):
        with open(universe_path, "r", encoding="utf-8") as f:
            uni_doc = json.load(f)
        stocks = uni_doc.get("stocks") if isinstance(uni_doc, dict) else None
        if isinstance(stocks, list):
            uni_stats["total"] = len(stocks)
            for rec in stocks:
                if not isinstance(rec, dict):
                    continue
                tk = str(rec.get("ticker") or "").strip().zfill(6)
                hit = bulk_map.get(tk)
                prev_price = int(round(_to_float(rec.get("current_price") or rec.get("price"), 0.0) or 0))
                if hit and hit["price"] > 0:
                    new_p = int(hit["price"])
                    rec["price"] = new_p
                    rec["current_price"] = new_p
                    if hit.get("market_cap_eok") and hit["market_cap_eok"] > 0:
                        rec["market_cap_eok"] = int(hit["market_cap_eok"])
                    eps_v = _to_float(rec.get("eps"), float("nan"))
                    bps_v = _to_float(rec.get("bps"), float("nan"))
                    if not math.isnan(eps_v) and eps_v > 0:
                        rec["per"] = round(new_p / eps_v, 2)
                    if not math.isnan(bps_v) and bps_v > 0:
                        rec["pbr"] = round(new_p / bps_v, 2)
                    rec["price_as_of"] = price_as_of
                    rec["market_close_date"] = hit.get("trade_date") or market_close_date
                    uni_stats["updated"] += 1
                else:
                    if prev_price > 0:
                        rec["price"] = prev_price
                        rec["current_price"] = prev_price
                        uni_stats["fallback_preserved"] += 1
                    else:
                        uni_stats["failed"] += 1
                    rec["price_as_of"] = rec.get("price_as_of") or price_as_of
                    rec["market_close_date"] = rec.get("market_close_date") or market_close_date

            uni_doc["price_as_of"] = price_as_of
            uni_doc["market_close_date"] = market_close_date
            uni_doc["close_price_sync"] = {
                "market_close_date": market_close_date,
                "price_as_of": price_as_of,
                "updated_count": uni_stats["updated"],
                "fallback_preserved_count": uni_stats["fallback_preserved"],
                "failed_count": uni_stats["failed"],
            }
            _write_json_atomic(universe_path, uni_doc)

    # 2) data/consensus_cache.json 갱신
    cns_stats = {"total": 0, "updated": 0, "fallback_preserved": 0, "failed": 0}
    if os.path.exists(consensus_path):
        with open(consensus_path, "r", encoding="utf-8") as f:
            cns_doc = json.load(f)
        tickers_map = cns_doc.get("tickers") if isinstance(cns_doc, dict) else None
        if isinstance(tickers_map, dict):
            cns_stats["total"] = len(tickers_map)
            for raw_tk, rec in tickers_map.items():
                if not isinstance(rec, dict):
                    continue
                tk = str(rec.get("ticker") or raw_tk).strip().zfill(6)
                hit = bulk_map.get(tk) or fetch_single_close_price(tk)
                prev_price = int(round(_to_float(rec.get("current_price") or rec.get("price"), 0.0) or 0))
                if hit and hit["price"] > 0:
                    new_p = int(hit["price"])
                    rec["price"] = new_p
                    rec["current_price"] = new_p
                    fwd_eps = _to_float(rec.get("forward_eps") or rec.get("eps"), float("nan"))
                    if not math.isnan(fwd_eps) and fwd_eps > 0:
                        rec["forward_per"] = round(new_p / fwd_eps, 2)
                        rec["per"] = round(new_p / fwd_eps, 2)
                    fwd_fair = _to_float(rec.get("forward_fair_value"), float("nan"))
                    if not math.isnan(fwd_fair) and fwd_fair > 0:
                        rec["forward_upside_pct"] = round(((fwd_fair / new_p) - 1.0) * 100.0, 1)
                    rec["price_as_of"] = price_as_of
                    rec["market_close_date"] = hit.get("trade_date") or market_close_date
                    cns_stats["updated"] += 1
                else:
                    if prev_price > 0:
                        rec["price"] = prev_price
                        rec["current_price"] = prev_price
                        cns_stats["fallback_preserved"] += 1
                    else:
                        cns_stats["failed"] += 1
                    rec["price_as_of"] = rec.get("price_as_of") or price_as_of
                    rec["market_close_date"] = rec.get("market_close_date") or market_close_date

            cns_doc["price_as_of"] = price_as_of
            cns_doc["market_close_date"] = market_close_date
            cns_doc["close_price_sync"] = {
                "market_close_date": market_close_date,
                "price_as_of": price_as_of,
                "updated_count": cns_stats["updated"],
                "fallback_preserved_count": cns_stats["fallback_preserved"],
                "failed_count": cns_stats["failed"],
            }
            _write_json_atomic(consensus_path, cns_doc)

    return {
        "market_close_date": market_close_date,
        "price_as_of": price_as_of,
        "bulk_fetched_count": len(bulk_map),
        "krx_universe_index": uni_stats,
        "consensus_cache": cns_stats,
    }


if __name__ == "__main__":
    summary = update_close_prices()
    print(json.dumps(summary, ensure_ascii=False, indent=2))
