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
MA_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "ma_snapshots.json")
DEFAULT_MA_TICKERS = ["353200", "003670", "487240", "207940", "005930"]
CONSENSUS_CACHE_TTL_DAYS = 7


def _get_rolling_estimate_years(ref_dt=None) -> dict:
    dt = ref_dt if isinstance(ref_dt, datetime) else datetime.now(KST)
    y = int(dt.year)
    return {
        "base_year": y,
        "estimate_keys": [f"{y}E", f"{y + 1}E", f"{y + 2}E"],
        "fy0": f"{y}E",
        "fy1": f"{y + 1}E",
        "fy2": f"{y + 2}E",
    }


def _parse_kst_ts(raw: str) -> datetime | None:
    s = str(raw or "").strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d %H:%M KST", "%Y-%m-%d %H:%M:%S KST", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=KST)
        except Exception:
            continue
    m = re.match(r"^(\d{4}-\d{2}-\d{2})", s)
    if m:
        try:
            return datetime.strptime(m.group(1), "%Y-%m-%d").replace(tzinfo=KST)
        except Exception:
            return None
    return None


def _evaluate_consensus_cache_freshness(cns_doc: dict, ttl_days: int = CONSENSUS_CACHE_TTL_DAYS) -> dict:
    now_dt = datetime.now(KST)
    ry = _get_rolling_estimate_years(now_dt)
    updated_dt = _parse_kst_ts(cns_doc.get("updated_at") or "")
    cache_base_year = cns_doc.get("base_year")
    if cache_base_year is None and updated_dt is not None:
        cache_base_year = int(updated_dt.year)
    elif cache_base_year is not None:
        try:
            cache_base_year = int(cache_base_year)
        except Exception:
            cache_base_year = updated_dt.year if updated_dt else None

    age_days = round((now_dt - updated_dt).total_seconds() / 86400.0, 2) if updated_dt else None
    expires_at = (
        (updated_dt + timedelta(days=ttl_days)).strftime("%Y-%m-%d %H:%M KST")
        if updated_dt
        else (now_dt + timedelta(days=ttl_days)).strftime("%Y-%m-%d %H:%M KST")
    )

    if cache_base_year is not None and cache_base_year < ry["base_year"]:
        return {
            "status": "STALE_YEAR_ROLLOVER",
            "is_stale": True,
            "needs_refresh": True,
            "stale_reason": f"기준연도 롤오버({cache_base_year} → {ry['base_year']} KST) — 연간 컨센서스 재수집 필요",
            "base_year": ry["base_year"],
            "cache_base_year": cache_base_year,
            "rolling_estimate_years": ry["estimate_keys"],
            "preferred_forward_year": ry["fy1"],
            "ttl_days": ttl_days,
            "age_days": age_days,
            "expires_at": expires_at,
        }
    if age_days is None or age_days > float(ttl_days):
        return {
            "status": "STALE_TTL_EXCEEDED",
            "is_stale": True,
            "needs_refresh": True,
            "stale_reason": (
                f"컨센서스 캐시 TTL 초과({age_days:.1f}일 > {ttl_days}일) — 직전 스냅샷 보존"
                if age_days is not None
                else "컨센서스 캐시 갱신시각 누락"
            ),
            "base_year": ry["base_year"],
            "cache_base_year": cache_base_year,
            "rolling_estimate_years": ry["estimate_keys"],
            "preferred_forward_year": ry["fy1"],
            "ttl_days": ttl_days,
            "age_days": age_days,
            "expires_at": expires_at,
        }
    return {
        "status": "FRESH",
        "is_stale": False,
        "needs_refresh": False,
        "stale_reason": "",
        "base_year": ry["base_year"],
        "cache_base_year": cache_base_year,
        "rolling_estimate_years": ry["estimate_keys"],
        "preferred_forward_year": ry["fy1"],
        "ttl_days": ttl_days,
        "age_days": age_days,
        "expires_at": expires_at,
    }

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


def _resample_weekly_closes(ordered_dates: list[str], closes: list[float]) -> list[float]:
    """일봉 종가를 ISO 주차별 마지막 거래일 종가(주봉)로 리샘플링."""
    by_week: dict[tuple[int, int], float] = {}
    week_order: list[tuple[int, int]] = []
    for dt_str, cl in zip(ordered_dates, closes):
        try:
            d = datetime.strptime(dt_str[:10], "%Y-%m-%d").date()
        except Exception:
            continue
        iso = d.isocalendar()
        wk_key = (int(iso[0]), int(iso[1]))
        if wk_key not in by_week:
            week_order.append(wk_key)
        by_week[wk_key] = float(cl)
    return [by_week[k] for k in week_order]


def _compute_weekly_rsi_14(weekly_closes: list[float]) -> float | None:
    """
    주봉 종가 시계열에서 최근 14주 상승폭 평균(AU) / 하락폭 평균(AD) 기반 RSI(14) 산출.
    주봉 표본이 15개 미만이면 억지 보간 없이 None 반환.
    """
    if not isinstance(weekly_closes, list) or len(weekly_closes) < 15:
        return None
    recent = [float(x) for x in weekly_closes[-15:]]
    deltas = [recent[i] - recent[i - 1] for i in range(1, len(recent))]
    au = sum(max(0.0, d) for d in deltas) / 14.0
    ad = sum(max(0.0, -d) for d in deltas) / 14.0
    if au == 0.0 and ad == 0.0:
        return 50.0
    if ad == 0.0:
        return 100.0
    rs = au / ad
    return round(100.0 - (100.0 / (1.0 + rs)), 1)


def _compute_phase3_ohlcv_indicators(
    opens: list[float | None],
    highs: list[float],
    lows: list[float],
    closes: list[float],
    vols: list[float],
) -> dict:
    """
    Phase 3 일봉 OHLCV 기반 4종 기술지표 산출 (데이터 부족/분모 0 시 억지 추정 금지 -> None).
    - ma20_slope_5d_pct: (오늘 MA20 / 5거래일 전 MA20 - 1) * 100 (소수 2자리)
    - up_down_vol_ratio_20d: 최근 20거래일 상승일(종가>=시가 또는 전일대비+) 거래량 합 / 하락일 거래량 합
    - vcp_contraction_ratio: 최근 10거래일 평균 일중변동폭((고가-저가)/종가) / 직전 20~60거래일 평균 변동폭
    - obv_trend_20d: 20거래일 OBV 기울기·전반/후반 비교 기반 "UP" | "FLAT" | "DOWN"
    """
    n = len(closes)

    # 1) ma20_slope_5d_pct
    ma20_slope_5d_pct = None
    if n >= 25:
        ma20_now = sum(closes[-20:]) / 20.0
        ma20_prev5 = sum(closes[-25:-5]) / 20.0
        if ma20_now > 0 and ma20_prev5 > 0:
            ma20_slope_5d_pct = round(((ma20_now / ma20_prev5) - 1.0) * 100.0, 2)

    # 2) up_down_vol_ratio_20d
    up_down_vol_ratio_20d = None
    if n >= 20:
        up_vol = 0.0
        down_vol = 0.0
        start_idx = n - 20
        for i in range(start_idx, n):
            cl = closes[i]
            op = opens[i]
            v = max(0.0, vols[i])
            prev_cl = closes[i - 1] if i > 0 else None
            cond_open = op is not None and op > 0 and cl >= op
            cond_prev = prev_cl is not None and prev_cl > 0 and cl > prev_cl
            if cond_open or cond_prev:
                up_vol += v
            else:
                down_vol += v
        if down_vol > 0:
            up_down_vol_ratio_20d = round(up_vol / down_vol, 2)

    # 3) vcp_contraction_ratio
    vcp_contraction_ratio = None
    if n >= 30:
        ranges = [
            ((highs[i] - lows[i]) / closes[i])
            for i in range(n)
            if closes[i] > 0 and highs[i] >= lows[i]
        ]
        if len(ranges) >= 30:
            recent_10 = ranges[-10:]
            prior_start = max(0, len(ranges) - 60)
            prior_slice = ranges[prior_start:-10]
            if len(prior_slice) >= 20:
                avg_recent = sum(recent_10) / len(recent_10)
                avg_prior = sum(prior_slice) / len(prior_slice)
                if avg_prior > 0:
                    vcp_contraction_ratio = round(avg_recent / avg_prior, 2)

    # 4) obv_trend_20d
    obv_trend_20d = None
    if n >= 21:
        total_v20 = sum(max(0.0, v) for v in vols[-20:])
        if total_v20 > 0:
            obv = [0.0]
            for i in range(n - 20, n):
                v = max(0.0, vols[i])
                if closes[i] > closes[i - 1]:
                    obv.append(obv[-1] + v)
                elif closes[i] < closes[i - 1]:
                    obv.append(obv[-1] - v)
                else:
                    obv.append(obv[-1])
            first_half_avg = sum(obv[:10]) / 10.0
            second_half_avg = sum(obv[10:]) / len(obv[10:])
            norm_net = (obv[-1] - obv[0]) / total_v20
            if norm_net >= 0.05 and second_half_avg > first_half_avg:
                obv_trend_20d = "UP"
            elif norm_net <= -0.05 and second_half_avg < first_half_avg:
                obv_trend_20d = "DOWN"
            else:
                obv_trend_20d = "FLAT"

    return {
        "ma20_slope_5d_pct": ma20_slope_5d_pct,
        "up_down_vol_ratio_20d": up_down_vol_ratio_20d,
        "vcp_contraction_ratio": vcp_contraction_ratio,
        "obv_trend_20d": obv_trend_20d,
    }


def fetch_daily_ma_snapshot(ticker: str, max_pages: int = 5) -> dict | None:
    """
    네이버 모바일 일봉 API에서 최근 약 252거래일(최대 ~300거래일) 시가·고가·저가·종가·거래량을 수집해
    20일/60일 이동평균, 52주 최고/최저가, 되돌림 50% 가격선, 주봉 RSI(14),
    Phase 3 기술지표 4종(ma20_slope_5d_pct, up_down_vol_ratio_20d, vcp_contraction_ratio, obv_trend_20d),
    60일 수익률, 20일 거래량 비율 산출.
    """
    tk = str(ticker or "").strip().zfill(6)
    if len(tk) != 6 or not tk.isdigit():
        return None

    by_date: dict[str, tuple[float | None, float, float, float, float]] = {}
    for page in range(1, max_pages + 1):
        url = f"https://m.stock.naver.com/api/stock/{tk}/price?pageSize=60&page={page}"
        arr = _http_get_json(url, timeout=12, retries=3)
        if not isinstance(arr, list) or not arr:
            break
        for row in arr:
            if not isinstance(row, dict):
                continue
            dt = _extract_trade_date(row.get("localTradedAt") or "")
            op = _to_float(row.get("openPrice"), float("nan"))
            cl = _to_float(row.get("closePrice"), float("nan"))
            hi = _to_float(row.get("highPrice"), float("nan"))
            lo = _to_float(row.get("lowPrice"), float("nan"))
            vol = _to_float(row.get("accumulatedTradingVolume"), 0.0)
            if dt and not math.isnan(cl) and cl > 0:
                eff_op = op if (not math.isnan(op) and op > 0) else None
                eff_hi = hi if (not math.isnan(hi) and hi > 0) else cl
                eff_lo = lo if (not math.isnan(lo) and lo > 0) else cl
                by_date[dt] = (eff_op, eff_hi, eff_lo, cl, 0.0 if math.isnan(vol) else vol)
        if len(arr) < 60:
            break

    if not by_date:
        return None

    # 날짜 오름차순 정렬
    ordered_dates = sorted(by_date.keys())
    opens = [by_date[d][0] for d in ordered_dates]
    highs = [by_date[d][1] for d in ordered_dates]
    lows = [by_date[d][2] for d in ordered_dates]
    closes = [by_date[d][3] for d in ordered_dates]
    vols = [by_date[d][4] for d in ordered_dates]
    latest_date = ordered_dates[-1]
    latest_close = closes[-1]

    # 최근 약 252거래일(가용 1년 구간) 동일 윈도우 기준 52주 최고·최저가 및 되돌림 50% 산출
    win_n = min(252, len(closes))
    high_52w_val = int(round(max(highs[-win_n:]))) if win_n > 0 else None
    low_52w_val = int(round(min(lows[-win_n:]))) if win_n > 0 else None
    retrace_50 = (
        int(round((high_52w_val + low_52w_val) * 0.5))
        if (high_52w_val is not None and low_52w_val is not None and high_52w_val >= low_52w_val > 0)
        else None
    )
    weekly_closes = _resample_weekly_closes(ordered_dates[-win_n:], closes[-win_n:])
    weekly_rsi_14 = _compute_weekly_rsi_14(weekly_closes)
    p3_tech = _compute_phase3_ohlcv_indicators(opens, highs, lows, closes, vols)

    if len(closes) < 20:
        return {
            "ticker": tk,
            "close_price": int(round(latest_close)),
            "ma20_price": None,
            "ma60_price": None,
            "high_52w": high_52w_val,
            "low_52w": low_52w_val,
            "retracement_50_price": retrace_50,
            "weekly_rsi_14": weekly_rsi_14,
            "weekly_samples_count": len(weekly_closes),
            "weekly_closes": [int(round(w)) for w in weekly_closes[-52:]],
            **p3_tech,
            "disparity_20d_pct": None,
            "disparity_60d_pct": None,
            "ret_60d_pct": None,
            "volume_ratio_20d": None,
            "turnover_surge_flag": False,
            "candles_count": len(closes),
            "ma_as_of": latest_date,
            "ma_status": "MA_DATA_UNAVAILABLE",
            "stale_fallback": True,
            "fallback_reason": f"거래일수 부족({len(closes)}일 < 20일)",
        }

    ma20 = sum(closes[-20:]) / 20.0
    ma60 = (sum(closes[-60:]) / 60.0) if len(closes) >= 60 else None
    disp20 = round(((latest_close / ma20) - 1.0) * 100.0, 1) if ma20 > 0 else None
    disp60 = round(((latest_close / ma60) - 1.0) * 100.0, 1) if (ma60 and ma60 > 0) else None
    ret60 = round(((latest_close / closes[-60]) - 1.0) * 100.0, 2) if (len(closes) >= 60 and closes[-60] > 0) else None

    avg_vol20 = sum(vols[-20:]) / 20.0
    vol_ratio20 = round(vols[-1] / avg_vol20, 2) if avg_vol20 > 0 else None
    surge_flag = bool(vol_ratio20 is not None and vol_ratio20 >= 1.8)

    ma_ok = ma20 is not None and ma60 is not None
    return {
        "ticker": tk,
        "close_price": int(round(latest_close)),
        "ma20_price": int(round(ma20)),
        "ma60_price": int(round(ma60)) if ma60 is not None else None,
        "high_52w": high_52w_val,
        "low_52w": low_52w_val,
        "retracement_50_price": retrace_50,
        "weekly_rsi_14": weekly_rsi_14,
        "weekly_samples_count": len(weekly_closes),
        "weekly_closes": [int(round(w)) for w in weekly_closes[-52:]],
        **p3_tech,
        "disparity_20d_pct": disp20,
        "disparity_60d_pct": disp60,
        "ret_60d_pct": ret60,
        "volume_ratio_20d": vol_ratio20,
        "turnover_surge_flag": surge_flag,
        "candles_count": len(closes),
        "ma_as_of": latest_date,
        "ma_status": "OK" if ma_ok else "MA_DATA_UNAVAILABLE",
        "stale_fallback": not ma_ok,
        "fallback_reason": "" if ma_ok else f"60일 이동평균 산출 거래일수 부족({len(closes)}일 < 60일)",
    }


def update_ma_snapshots(
    tickers: list[str] | None = None,
    ma_path: str = MA_SNAPSHOTS_PATH,
    sync_exact: bool = True,
) -> dict:
    """
    실보유 5종목(대덕전자·포스코퓨처엠·KODEX AI전력핵심설비·삼성바이오로직스·삼성전자) 기준
    일봉 20MA/60MA 스냅샷을 data/ma_snapshots.json에 동기화. 실패 시 직전 스냅샷 보존 + 사유·기준일 명시.
    """
    now_kst = _now_kst_str()
    prev_doc = {}
    if os.path.exists(ma_path):
        try:
            with open(ma_path, "r", encoding="utf-8") as f:
                prev_doc = json.load(f)
        except Exception:
            prev_doc = {}
    prev_map = prev_doc.get("tickers") if isinstance(prev_doc.get("tickers"), dict) else {}

    target_list: list[str] = []
    for tk in (tickers or DEFAULT_MA_TICKERS):
        ptk = str(tk or "").strip().zfill(6)
        if len(ptk) == 6 and ptk.isdigit() and ptk not in target_list:
            target_list.append(ptk)
    if not sync_exact:
        for ptk in prev_map.keys():
            if ptk not in target_list:
                target_list.append(ptk)

    out_tickers: dict[str, dict] = {}
    stats = {"total": len(target_list), "live_ok": 0, "fallback_preserved": 0, "unavailable": 0}
    dates_seen: list[str] = []

    for tk in target_list:
        prev_rec = prev_map.get(tk) if isinstance(prev_map.get(tk), dict) else None
        live = fetch_daily_ma_snapshot(tk)
        if live and live.get("ma_status") == "OK":
            live["updated_at"] = now_kst
            out_tickers[tk] = live
            stats["live_ok"] += 1
            if live.get("ma_as_of"):
                dates_seen.append(live["ma_as_of"])
        elif prev_rec and prev_rec.get("ma20_price") and prev_rec.get("ma60_price"):
            preserved = dict(prev_rec)
            preserved["stale_fallback"] = True
            preserved["fallback_reason"] = (
                (live or {}).get("fallback_reason")
                or "외부 일봉 시세 조회 실패 — 직전 20MA/60MA 스냅샷 보존"
            )
            preserved["updated_at"] = now_kst
            out_tickers[tk] = preserved
            stats["fallback_preserved"] += 1
            if preserved.get("ma_as_of"):
                dates_seen.append(preserved["ma_as_of"])
        else:
            fallback_date = (live or {}).get("ma_as_of") or (prev_rec or {}).get("ma_as_of") or datetime.now(KST).strftime("%Y-%m-%d")
            out_tickers[tk] = {
                "ticker": tk,
                "close_price": (live or {}).get("close_price") or (prev_rec or {}).get("close_price") or 0,
                "ma20_price": (live or {}).get("ma20_price"),
                "ma60_price": None,
                "high_52w": (live or {}).get("high_52w"),
                "disparity_20d_pct": (live or {}).get("disparity_20d_pct"),
                "disparity_60d_pct": None,
                "ret_60d_pct": None,
                "volume_ratio_20d": (live or {}).get("volume_ratio_20d"),
                "turnover_surge_flag": False,
                "candles_count": (live or {}).get("candles_count") or 0,
                "ma_as_of": fallback_date,
                "ma_status": "MA_DATA_UNAVAILABLE",
                "stale_fallback": True,
                "fallback_reason": (live or {}).get("fallback_reason") or "외부 일봉 시세 조회 실패 및 직전 스냅샷 없음",
                "updated_at": now_kst,
            }
            stats["unavailable"] += 1

    latest_as_of = max(dates_seen) if dates_seen else datetime.now(KST).strftime("%Y-%m-%d")
    payload = {
        "schema_version": "track-radar-ma-snapshots/1.0",
        "updated_at": now_kst,
        "ma_as_of": latest_as_of,
        "source": "naver-mobile-daily-price",
        "stats": stats,
        "tickers": out_tickers,
    }
    _write_json_atomic(ma_path, payload)
    return {"ma_as_of": latest_as_of, "path": ma_path, "stats": stats, "tickers": out_tickers}


def update_close_prices(
    universe_path: str = UNIVERSE_INDEX_PATH,
    consensus_path: str = CONSENSUS_CACHE_PATH,
    ma_path: str = MA_SNAPSHOTS_PATH,
    ma_tickers: list[str] | None = None,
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

            freshness = _evaluate_consensus_cache_freshness(cns_doc, ttl_days=CONSENSUS_CACHE_TTL_DAYS)
            cns_doc["base_year"] = freshness["cache_base_year"] or freshness["base_year"]
            cns_doc["rolling_estimate_years"] = freshness["rolling_estimate_years"]
            cns_doc["preferred_forward_year"] = freshness["preferred_forward_year"]
            cns_doc["cache_ttl_days"] = CONSENSUS_CACHE_TTL_DAYS
            cns_doc["expires_at"] = freshness["expires_at"]
            cns_doc["cache_freshness"] = {
                "status": freshness["status"],
                "is_stale": freshness["is_stale"],
                "needs_refresh": freshness["needs_refresh"],
                "age_days": freshness["age_days"],
                "checked_at": now_kst,
            }
            if freshness["is_stale"]:
                cns_doc["stale_fallback"] = True
                cns_doc["stale_reason"] = freshness["stale_reason"]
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

    # 3) data/ma_snapshots.json (파두 440110, 스피어 347700 등 보유·관심 종목 20MA/60MA 스냅샷 갱신)
    ma_res = update_ma_snapshots(tickers=ma_tickers or DEFAULT_MA_TICKERS, ma_path=ma_path)

    return {
        "market_close_date": market_close_date,
        "price_as_of": price_as_of,
        "bulk_fetched_count": len(bulk_map),
        "krx_universe_index": uni_stats,
        "consensus_cache": cns_stats,
        "ma_snapshots": {"ma_as_of": ma_res["ma_as_of"], "stats": ma_res["stats"]},
    }


if __name__ == "__main__":
    import sys

    if "--ma-only" in sys.argv[1:]:
        extra_tks = [a for a in sys.argv[1:] if a != "--ma-only"]
        res = update_ma_snapshots(tickers=extra_tks or DEFAULT_MA_TICKERS)
        print(
            json.dumps(
                {
                    "ma_as_of": res["ma_as_of"],
                    "stats": res["stats"],
                    "tickers": {
                        k: {
                            "close_price": v.get("close_price"),
                            "ma20_price": v.get("ma20_price"),
                            "ma60_price": v.get("ma60_price"),
                            "disparity_20d_pct": v.get("disparity_20d_pct"),
                            "disparity_60d_pct": v.get("disparity_60d_pct"),
                            "volume_ratio_20d": v.get("volume_ratio_20d"),
                            "ma_as_of": v.get("ma_as_of"),
                            "ma_status": v.get("ma_status"),
                        }
                        for k, v in res["tickers"].items()
                    },
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        summary = update_close_prices()
        print(json.dumps(summary, ensure_ascii=False, indent=2))
