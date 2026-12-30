#!/usr/bin/env python3
"""수급 레이더(stock-money) 유동성 스냅샷 동기화 + 당일 장마감 지수 보강 (scripts/sync_market_data.py)
- GitHub Pages의 market_data.json에서 유동성 점수(briefing.score)·국면(phase)·기준일을 내려받아
  data/market_data.json 에 저장한다.
- stock-money 기준일이 당일 장마감(CLOSE)보다 지연된 경우, 네이버 모바일 지수 API
  (폴백: Yahoo Finance ^KS11/^KQ11)에서 확정 마감된 당일 KOSPI/KOSDAQ 종가·등락률·수급을
  조회해 `latest_index_close` 메타로 기록하고 kpi 지수를 최신 마감일로 동기화한다.
  (예탁금·신용비율 T+1 및 briefing 기준일은 임의 변조하지 않고 원천 기준일을 그대로 보존)
- 다운로드 실패·JSON 오류·스키마 불일치 시 기존 스냅샷을 유지하고 종료코드 0으로 계속 진행한다.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_URL = "https://rlaeorhs1109-design.github.io/stock-money/data/market_data.json"
DEFAULT_DEST = ROOT_DIR / "data" / "market_data.json"

KST = timezone(timedelta(hours=9))
NAVER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Referer": "https://m.stock.naver.com/",
}


def _to_float(val: Any) -> float | None:
    if val is None or val == "" or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        f = float(val)
        return None if (math.isnan(f) or math.isinf(f)) else f
    s = str(val).replace(",", "").replace("+", "").strip()
    if not s or s.upper() in ("N/A", "NAN", "NULL", "-"):
        return None
    try:
        f = float(s)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except Exception:
        return None


def _fmt_iso_date(raw: Any) -> str | None:
    s = str(raw or "").strip()
    if not s:
        return None
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    digits = re.sub(r"[^0-9]", "", s)
    if len(digits) >= 8:
        return f"{digits[:4]}-{digits[4:6]}-{digits[6:8]}"
    return None


def _http_get_json(url: str, headers: dict[str, str], timeout: float = 6.0) -> Any:
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def fetch_live_kr_close_indices(timeout: float = 6.0, now_dt: datetime | None = None) -> dict[str, Any] | None:
    """
    당일(또는 최근) 장마감 확정 KOSPI / KOSDAQ 지수 및 당일 외인·기관 수급(억 원) 조회.
    1순위: 네이버 모바일 지수 API (marketStatus == 'CLOSE'만 마감 확정으로 인정)
    2순위: Yahoo Finance v8 chart (^KS11, ^KQ11) — KST 15:40 이후 또는 전일 이전 날짜만 마감 인정
    실패 또는 장중 미확정 시 None 반환 (절대 가짜·추정값 생성 금지).
    """
    cur_dt = now_dt if now_dt is not None else datetime.now(KST)
    today_kst = cur_dt.strftime("%Y-%m-%d")
    after_close_kst = (cur_dt.hour > 15) or (cur_dt.hour == 15 and cur_dt.minute >= 40)

    # 1) Naver Mobile Index API (basic + trend)
    try:
        kp_basic = _http_get_json("https://m.stock.naver.com/api/index/KOSPI/basic", NAVER_HEADERS, timeout=timeout)
        kd_basic = _http_get_json("https://m.stock.naver.com/api/index/KOSDAQ/basic", NAVER_HEADERS, timeout=timeout)
        if isinstance(kp_basic, dict) and isinstance(kd_basic, dict):
            kp_status = str(kp_basic.get("marketStatus") or "").upper()
            kd_status = str(kd_basic.get("marketStatus") or "").upper()
            kp_date = _fmt_iso_date(kp_basic.get("localTradedAt"))
            kd_date = _fmt_iso_date(kd_basic.get("localTradedAt"))
            kp_close = _to_float(kp_basic.get("closePrice"))
            kp_pct = _to_float(kp_basic.get("fluctuationsRatio"))
            kd_close = _to_float(kd_basic.get("closePrice"))
            kd_pct = _to_float(kd_basic.get("fluctuationsRatio"))

            is_closed = (kp_status == "CLOSE" and kd_status == "CLOSE") or (
                kp_date is not None and kp_date < today_kst
            )
            if (
                is_closed
                and kp_date
                and kd_date
                and kp_date == kd_date
                and kp_close is not None
                and kp_pct is not None
                and kd_close is not None
                and kd_pct is not None
            ):
                flow_info: dict[str, float | None] = {
                    "kospi_foreign_eok": None,
                    "kospi_inst_eok": None,
                    "kosdaq_foreign_eok": None,
                    "kosdaq_inst_eok": None,
                }
                for idx_name, prefix in (("KOSPI", "kospi"), ("KOSDAQ", "kosdaq")):
                    try:
                        tr = _http_get_json(
                            f"https://m.stock.naver.com/api/index/{idx_name}/trend",
                            NAVER_HEADERS,
                            timeout=timeout,
                        )
                        if isinstance(tr, dict):
                            tr_date = _fmt_iso_date(tr.get("bizdate"))
                            if tr_date == kp_date:
                                flow_info[f"{prefix}_foreign_eok"] = _to_float(tr.get("foreignValue"))
                                flow_info[f"{prefix}_inst_eok"] = _to_float(tr.get("institutionalValue"))
                    except Exception:
                        pass

                return {
                    "as_of_date": kp_date,
                    "market_status": kp_status or "CLOSE",
                    "source": "naver-mobile-index",
                    "kospi": round(kp_close, 2),
                    "kospi_pct": round(kp_pct, 2),
                    "kosdaq": round(kd_close, 2),
                    "kosdaq_pct": round(kd_pct, 2),
                    **flow_info,
                }
    except Exception:
        pass

    # 2) Yahoo Finance v8 fallback (^KS11, ^KQ11)
    try:
        y_hdr = {"User-Agent": NAVER_HEADERS["User-Agent"], "Accept": "application/json"}
        res_map: dict[str, dict[str, Any]] = {}
        for key, sym in (("kospi", "%5EKS11"), ("kosdaq", "%5EKQ11")):
            raw = _http_get_json(
                f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?range=5d&interval=1d",
                y_hdr,
                timeout=timeout,
            )
            r0 = ((raw or {}).get("chart") or {}).get("result", [None])[0]
            if not isinstance(r0, dict):
                continue
            meta = r0.get("meta") or {}
            ts_list = r0.get("timestamp") or []
            closes = (((r0.get("indicators") or {}).get("quote") or [{}])[0]).get("close") or []
            pairs: list[tuple[str, float]] = []
            seen: dict[str, float] = {}
            for ts, c_raw in zip(ts_list, closes):
                cv = _to_float(c_raw)
                tf = _to_float(ts)
                if cv is None or tf is None:
                    continue
                d_str = datetime.fromtimestamp(tf, tz=KST).strftime("%Y-%m-%d")
                if d_str == today_kst and not after_close_kst:
                    continue
                seen[d_str] = cv
            for d_str in sorted(seen.keys()):
                pairs.append((d_str, seen[d_str]))
            if len(pairs) >= 2:
                d_last, c_last = pairs[-1]
                _, c_prev = pairs[-2]
                pct = round(((c_last - c_prev) / c_prev) * 100.0, 2) if c_prev != 0 else None
                if pct is not None:
                    res_map[key] = {"date": d_last, "close": round(c_last, 2), "pct": pct}
            elif len(pairs) == 1:
                d_last, c_last = pairs[-1]
                prev_c = _to_float(meta.get("chartPreviousClose") or meta.get("previousClose"))
                pct = round(((c_last - prev_c) / prev_c) * 100.0, 2) if (prev_c is not None and prev_c != 0) else None
                if pct is not None:
                    res_map[key] = {"date": d_last, "close": round(c_last, 2), "pct": pct}

        if (
            "kospi" in res_map
            and "kosdaq" in res_map
            and res_map["kospi"]["date"] == res_map["kosdaq"]["date"]
        ):
            return {
                "as_of_date": res_map["kospi"]["date"],
                "market_status": "CLOSE",
                "source": "yahoo-chart-v8",
                "kospi": res_map["kospi"]["close"],
                "kospi_pct": res_map["kospi"]["pct"],
                "kosdaq": res_map["kosdaq"]["close"],
                "kosdaq_pct": res_map["kosdaq"]["pct"],
                "kospi_foreign_eok": None,
                "kospi_inst_eok": None,
                "kosdaq_foreign_eok": None,
                "kosdaq_inst_eok": None,
            }
    except Exception:
        pass

    return None


def sync_market_data(
    url: str = DEFAULT_URL,
    dest: Path = DEFAULT_DEST,
    timeout: float = 20.0,
    enrich_live_close: bool = True,
) -> bool:
    doc: dict[str, Any] | None = None
    remote_ok = False
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "track-radar-sync"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
        parsed = json.loads(raw.decode("utf-8"))
        briefing = parsed.get("briefing") if isinstance(parsed, dict) else None
        score = briefing.get("score") if isinstance(briefing, dict) else None
        if isinstance(score, bool) or not isinstance(score, (int, float)):
            raise ValueError("briefing.score 누락 또는 숫자 형식 아님")
        doc = parsed
        remote_ok = True
    except Exception as exc:
        if dest.exists():
            print(f"⚠ market_data.json 동기화 실패 — 기존 스냅샷을 유지하고 계속 진행합니다: {exc}")
            try:
                doc = json.loads(dest.read_text(encoding="utf-8"))
            except Exception:
                doc = None
        else:
            print(f"⚠ market_data.json 동기화 실패 — 스냅샷 없이 계속 진행합니다(드라이버 신호 기반 폴백): {exc}")
            return False

    if not isinstance(doc, dict):
        return False

    # 당일 장마감 지수(KOSPI/KOSDAQ)가 stock-money 스냅샷보다 최신이면 안전하게 보강 기록
    # (stock-money 원천 기준일·예탁금/신용 T+1은 변조하지 않고 별도 메타로 보존)
    if enrich_live_close:
        live = fetch_live_kr_close_indices(timeout=min(8.0, timeout))
        base_trade_date = str(doc.get("latest_trade_date") or "").strip()[:10]
        if live and live.get("as_of_date"):
            live_date = str(live["as_of_date"])[:10]
            if not base_trade_date or live_date >= base_trade_date:
                doc["latest_index_close"] = {
                    **live,
                    "stock_money_trade_date": base_trade_date or None,
                    "updated_at_kst": datetime.now(KST).strftime("%Y-%m-%d %H:%M KST"),
                }
                if live_date > base_trade_date:
                    kpi = doc.get("kpi") if isinstance(doc.get("kpi"), dict) else {}
                    kpi["kospi"] = live["kospi"]
                    kpi["kospi_pct"] = live["kospi_pct"]
                    kpi["kosdaq"] = live["kosdaq"]
                    kpi["kosdaq_pct"] = live["kosdaq_pct"]
                    doc["kpi"] = kpi
                    doc["index_as_of_date"] = live_date
                    print(
                        f"📈 당일 마감 지수 보강({live['source']}): {live_date} "
                        f"KOSPI {live['kospi']}({live['kospi_pct']:+.2f}%) · "
                        f"KOSDAQ {live['kosdaq']}({live['kosdaq_pct']:+.2f}%) "
                        f"(stock-money 기준일 {base_trade_date})"
                    )

    if remote_ok or (enrich_live_close and doc.get("latest_index_close")):
        tmp = dest.with_name(dest.name + ".tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, dest)
        briefing = doc.get("briefing") if isinstance(doc.get("briefing"), dict) else {}
        print(
            f"✅ market_data.json 동기화 완료: score={briefing.get('score')}, "
            f"phase={briefing.get('phase')}, trade_date={doc.get('latest_trade_date')}, "
            f"index_as_of={doc.get('index_as_of_date') or doc.get('latest_trade_date')}"
        )
        return True
    return False


if __name__ == "__main__":
    url = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_URL
    sync_market_data(url=url)
