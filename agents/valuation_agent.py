#!/usr/bin/env python3
"""
Phase 2: 추적 레이더 독립 밸류에이션 에이전트 (agents/valuation_agent.py)
- data/krx_universe_index.json (2,711종목) + data/consensus_cache.json 기반
- scripts/valuation_engine.py의 계산 함수를 재사용해 1층(현재 적정가)과 2층(1Y/2Y/3Y 보수·기본·폭발 시나리오) 산출
- 단일 종목 진단(evaluate_ticker), 포트폴리오 일괄 진단(evaluate_portfolio),
  섹터별 저평가 TOP10, 이상치·리스크 자동 태깅 및 reports/valuation_agent_latest.json 저장
"""

from __future__ import annotations

import http.client
import io
import json
import math
import os
import re
import socket
import ssl
import sys
import time
import types
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(ROOT_DIR, "scripts")
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

UNIVERSE_INDEX_PATH = os.path.join(DATA_DIR, "krx_universe_index.json")
CONSENSUS_CACHE_PATH = os.path.join(DATA_DIR, "consensus_cache.json")
MA_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "ma_snapshots.json")
DRIVER_SIGNALS_PATH = os.path.join(DATA_DIR, "driver_signals.json")
DRIVER_MAP_PATH = os.path.join(DATA_DIR, "driver_map.json")
LOCAL_MARKET_DATA_PATH = os.path.join(DATA_DIR, "market_data.json")
DART_CORP_CODES_PATH = os.path.join(DATA_DIR, "dart_corp_codes.json")
DEFAULT_REPORT_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")

DEFAULT_PORTFOLIO_TICKERS = ["353200", "003670", "487240", "207940", "005930"]
CONSENSUS_CACHE_TTL_DAYS = 7
DART_CORP_CODES_TTL_DAYS = 30
DART_CONNECT_TIMEOUT_SEC = 3.0
DART_READ_TIMEOUT_SEC = 5.0
DART_TOTAL_BUDGET_SEC = 18.0

SECTOR_PBR_FLOOR = {
    "semi": 1.15,
    "battery": 1.05,
    "ai_power": 1.25,
    "bio": 1.50,
    "defense_space": 1.30,
    "other": 0.95,
}

MACRO_3Y_FACTOR = {
    "ALLOW": 1.00,
    "REDUCE": 0.90,
    "BLOCK": 0.78,
}

KNOWN_ETFS = {
    "487240": {
        "ticker": "487240",
        "name": "KODEX AI전력핵심설비",
        "market": "KOSPI",
        "sector": "ETF·AI전력",
        "asset_type": "ETF",
        "theme_driver_id": "power_grid_ai",
    }
}

SECTOR_GROUPS = (
    ("all", "전체"),
    ("semi", "반도체"),
    ("battery", "2차전지"),
    ("ai_power", "AI·전력"),
    ("bio", "바이오"),
    ("defense_space", "방산·우주"),
    ("other", "기타"),
)

KST = timezone(timedelta(hours=9))


def _import_valuation_engine():
    """scripts/valuation_engine.py를 pandas/numpy 미설치 로컬 환경에서도 안전하게 임포트."""
    if SCRIPTS_DIR not in sys.path:
        sys.path.insert(0, SCRIPTS_DIR)
    try:
        import valuation_engine as ve  # type: ignore
        return ve
    except ModuleNotFoundError:
        if "numpy" not in sys.modules:
            np_stub = types.ModuleType("numpy")
            np_stub.nan = float("nan")
            np_stub.isnan = math.isnan
            sys.modules["numpy"] = np_stub
        if "pandas" not in sys.modules:
            sys.modules["pandas"] = types.ModuleType("pandas")
        if "requests" not in sys.modules:
            sys.modules["requests"] = types.ModuleType("requests")
        import valuation_engine as ve  # type: ignore
        return ve


ve = _import_valuation_engine()

AGENTS_DIR = os.path.dirname(os.path.abspath(__file__))
if AGENTS_DIR not in sys.path:
    sys.path.insert(0, AGENTS_DIR)
import classification_tree as ctree  # type: ignore

_DATA_CACHE: dict | None = None
_DART_CORP_MAP_CACHE: dict[str, str] | None = None
_DART_CORP_MAP_STATUS: str = "UNINITIALIZED"
_DART_ZIP_ATTEMPTED: bool = False
_DART_BUDGET_DEADLINE: float | None = None
_DART_CHECK_CACHE: dict[str, tuple[dict | None, str]] = {}


def _reset_dart_budget(budget_sec: float = DART_TOTAL_BUDGET_SEC) -> float:
    global _DART_BUDGET_DEADLINE, _DART_ZIP_ATTEMPTED
    _DART_BUDGET_DEADLINE = time.monotonic() + float(budget_sec)
    _DART_ZIP_ATTEMPTED = False
    _DART_CHECK_CACHE.clear()
    return _DART_BUDGET_DEADLINE


def _get_dart_deadline() -> float:
    global _DART_BUDGET_DEADLINE
    if _DART_BUDGET_DEADLINE is None:
        _DART_BUDGET_DEADLINE = time.monotonic() + DART_TOTAL_BUDGET_SEC
    return _DART_BUDGET_DEADLINE


def _dart_https_get_bounded(
    path_and_query: str,
    deadline: float,
    connect_timeout: float = DART_CONNECT_TIMEOUT_SEC,
    read_timeout: float = DART_READ_TIMEOUT_SEC,
    max_bytes: int = 8 * 1024 * 1024,
) -> tuple[bytes | None, str]:
    """
    OpenDART 전용 엄격 타임아웃 HTTP GET (연결 3s / 읽기 5s + 전체 월클럭 상한 deadline 준수).
    느린 스트리밍/드립 응답에서도 deadline 초과 시 즉시 중단하고 (None, 'TIMEOUT') 반환.
    """
    rem = deadline - time.monotonic()
    if rem <= 0.15:
        return None, "TIMEOUT"

    conn = None
    try:
        ctx = ssl.create_default_context()
        conn = http.client.HTTPSConnection(
            "opendart.fss.or.kr",
            timeout=min(float(connect_timeout), max(0.5, rem)),
            context=ctx,
        )
        conn.connect()
        rem_after_conn = deadline - time.monotonic()
        if rem_after_conn <= 0.15:
            return None, "TIMEOUT"
        if conn.sock is not None:
            conn.sock.settimeout(min(float(read_timeout), max(0.5, rem_after_conn)))
        conn.request(
            "GET",
            path_and_query,
            headers={"User-Agent": "track-radar/1.0", "Connection": "close"},
        )
        resp = conn.getresponse()
        if resp.status != 200:
            return None, "API_ERROR"
        chunks: list[bytes] = []
        total = 0
        while True:
            rem_chunk = deadline - time.monotonic()
            if rem_chunk <= 0.0:
                return None, "TIMEOUT"
            if conn.sock is not None:
                conn.sock.settimeout(min(float(read_timeout), max(0.25, rem_chunk)))
            chunk = resp.read(16384)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > max_bytes:
                return None, "API_ERROR"
        return b"".join(chunks), "OK"
    except (TimeoutError, socket.timeout):
        return None, "TIMEOUT"
    except Exception as exc:
        msg = str(exc).lower()
        if "timed out" in msg or "timeout" in msg:
            return None, "TIMEOUT"
        return None, "API_ERROR"
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _load_local_dart_corp_cache(cache_path: str = DART_CORP_CODES_PATH) -> tuple[dict[str, str], bool]:
    """로컬 data/dart_corp_codes.json 캐시 로드. 반환: (codes_map, is_fresh)."""
    if not os.path.exists(cache_path):
        return {}, False
    try:
        with open(cache_path, "r", encoding="utf-8") as f:
            doc = json.load(f)
        codes_raw = doc.get("codes") if isinstance(doc, dict) else None
        if not isinstance(codes_raw, dict):
            return {}, False
        codes = {
            _pad_ticker(k): str(v).strip()
            for k, v in codes_raw.items()
            if _pad_ticker(k) and str(v or "").strip()
        }
        ttl = int(doc.get("ttl_days") or DART_CORP_CODES_TTL_DAYS)
        upd = _parse_kst_ts(str(doc.get("updated_at") or ""))
        is_fresh = bool(upd and ((datetime.now(KST) - upd).total_seconds() / 86400.0) <= float(ttl))
        return codes, is_fresh
    except Exception:
        return {}, False


def _save_local_dart_corp_cache(codes: dict[str, str], cache_path: str = DART_CORP_CODES_PATH) -> None:
    if not codes:
        return
    try:
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        payload = {
            "schema_version": "track-radar-dart-corp-codes/1.0",
            "updated_at": _now_kst_str(),
            "ttl_days": DART_CORP_CODES_TTL_DAYS,
            "source": "opendart-corpCode-cache",
            "codes": dict(sorted(codes.items())),
        }
        tmp = f"{cache_path}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp, cache_path)
    except Exception:
        pass


def _resolve_corp_code_fast(api_key: str, ticker: str, deadline: float) -> tuple[str | None, str]:
    """
    로컬 TTL 캐시(data/dart_corp_codes.json) 최우선 조회 → 미포함 시에만 짧은 상한으로 ZIP 1회 다운로드.
    """
    global _DART_CORP_MAP_CACHE, _DART_CORP_MAP_STATUS, _DART_ZIP_ATTEMPTED
    tk = _pad_ticker(ticker)

    if _DART_CORP_MAP_CACHE is None:
        local_codes, _ = _load_local_dart_corp_cache()
        _DART_CORP_MAP_CACHE = dict(local_codes)
        _DART_CORP_MAP_STATUS = "OK" if _DART_CORP_MAP_CACHE else "UNINITIALIZED"

    # 1) 로컬 캐시에 해당 종목 corp_code가 있으면 대용량 ZIP 재다운로드 없이 즉시 반환
    if tk in _DART_CORP_MAP_CACHE:
        return _DART_CORP_MAP_CACHE[tk], "OK"

    # 2) 캐시 미포함 종목만 제한 시간 내 1회 ZIP 다운로드 시도 (실패 시 재시도 금지)
    if _DART_ZIP_ATTEMPTED:
        return None, (_DART_CORP_MAP_STATUS if _DART_CORP_MAP_STATUS in ("TIMEOUT", "API_ERROR") else "API_ERROR")
    _DART_ZIP_ATTEMPTED = True

    if not api_key:
        _DART_CORP_MAP_STATUS = "NO_API_KEY"
        return None, "NO_API_KEY"

    zip_deadline = min(deadline, time.monotonic() + 8.0)
    raw, st = _dart_https_get_bounded(
        f"/api/corpCode.xml?crtfc_key={urllib.parse.quote(api_key)}",
        deadline=zip_deadline,
        connect_timeout=DART_CONNECT_TIMEOUT_SEC,
        read_timeout=DART_READ_TIMEOUT_SEC,
    )
    if st != "OK" or not raw:
        _DART_CORP_MAP_STATUS = st
        return None, st

    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            xml_names = [n for n in zf.namelist() if n.lower().endswith(".xml")]
            if not xml_names:
                _DART_CORP_MAP_STATUS = "API_ERROR"
                return None, "API_ERROR"
            root = ET.fromstring(zf.read(xml_names[0]))
        mapping: dict[str, str] = dict(_DART_CORP_MAP_CACHE)
        for node in root.findall("list"):
            sc = (node.findtext("stock_code") or "").strip()
            cc = (node.findtext("corp_code") or "").strip()
            if len(sc) == 6 and cc:
                mapping[sc] = cc
        _DART_CORP_MAP_CACHE = mapping
        _DART_CORP_MAP_STATUS = "OK"
        _save_local_dart_corp_cache(mapping)
        return (_DART_CORP_MAP_CACHE.get(tk), "OK" if tk in _DART_CORP_MAP_CACHE else "API_ERROR")
    except Exception:
        _DART_CORP_MAP_STATUS = "API_ERROR"
        return None, "API_ERROR"


def _resolve_dart_check(
    ticker: str,
    val_row: dict | None = None,
    lookback_days: int = 180,
    allow_live_fetch: bool = True,
) -> tuple[dict | None, str]:
    """
    manual_review_note 전용 PROPOSAL_ONLY DART 공시 교차검증.
    반환: (dart_check_or_none, dart_status)
    - connect 3s / read 5s 및 전체 월클럭 상한(18s) 준수
    - 로컬 data/dart_corp_codes.json 우선 사용으로 대용량 ZIP 재다운로드 회피
    - 키 미설정·타임아웃·API 오류 시 예외 없이 (None, 사유코드) 반환
    """
    tk = _pad_ticker(ticker)
    cached_mrn = (val_row or {}).get("manual_review_note") if isinstance(val_row, dict) else None
    if isinstance(cached_mrn, dict) and isinstance(cached_mrn.get("dart_check"), dict):
        return cached_mrn["dart_check"], str(cached_mrn.get("dart_status") or "OK")

    if not allow_live_fetch:
        return None, "SKIPPED_BULK_SCAN"

    if tk in _DART_CHECK_CACHE:
        return _DART_CHECK_CACHE[tk]

    api_key = (os.environ.get("DART_API_KEY") or "").strip()
    if not api_key:
        _DART_CHECK_CACHE[tk] = (None, "NO_API_KEY")
        return None, "NO_API_KEY"

    deadline = _get_dart_deadline()
    if time.monotonic() >= deadline:
        _DART_CHECK_CACHE[tk] = (None, "TIMEOUT")
        return None, "TIMEOUT"

    try:
        corp_code, corp_status = _resolve_corp_code_fast(api_key, tk, deadline)
        if not corp_code:
            final_st = corp_status if corp_status in ("TIMEOUT", "NO_API_KEY") else "API_ERROR"
            _DART_CHECK_CACHE[tk] = (None, final_st)
            return None, final_st

        now_dt = datetime.now(KST)
        params = urllib.parse.urlencode(
            {
                "crtfc_key": api_key,
                "corp_code": corp_code,
                "bgn_de": (now_dt - timedelta(days=int(lookback_days))).strftime("%Y%m%d"),
                "end_de": now_dt.strftime("%Y%m%d"),
                "page_count": 10,
            }
        )
        per_call_deadline = min(deadline, time.monotonic() + DART_CONNECT_TIMEOUT_SEC + DART_READ_TIMEOUT_SEC)
        raw, st = _dart_https_get_bounded(
            f"/api/list.json?{params}",
            deadline=per_call_deadline,
            connect_timeout=DART_CONNECT_TIMEOUT_SEC,
            read_timeout=DART_READ_TIMEOUT_SEC,
            max_bytes=512 * 1024,
        )
        if st != "OK" or not raw:
            _DART_CHECK_CACHE[tk] = (None, st)
            return None, st

        payload = json.loads(raw.decode("utf-8", errors="replace"))
        if not isinstance(payload, dict):
            _DART_CHECK_CACHE[tk] = (None, "API_ERROR")
            return None, "API_ERROR"
        dart_code = str(payload.get("status") or "")
        if dart_code == "013":
            _DART_CHECK_CACHE[tk] = (None, "NO_DISCLOSURE")
            return None, "NO_DISCLOSURE"
        if dart_code != "000":
            _DART_CHECK_CACHE[tk] = (None, "API_ERROR")
            return None, "API_ERROR"
        items = payload.get("list") or []
        if not isinstance(items, list) or not items:
            _DART_CHECK_CACHE[tk] = (None, "NO_DISCLOSURE")
            return None, "NO_DISCLOSURE"
        latest = items[0] if isinstance(items[0], dict) else {}
        raw_dt = str(latest.get("rcept_dt") or "").strip()
        latest_dt = (
            f"{raw_dt[:4]}-{raw_dt[4:6]}-{raw_dt[6:8]}"
            if len(raw_dt) == 8 and raw_dt.isdigit()
            else (raw_dt or None)
        )
        latest_title = str(latest.get("report_nm") or "").strip() or None
        titles = [str(it.get("report_nm") or "") for it in items[:10] if isinstance(it, dict)]
        res = {
            "mode": "PROPOSAL_ONLY",
            "latest_rcept_dt": latest_dt,
            "latest_report_nm": latest_title,
            "correction_flag": bool(any(re.search(r"정정|기재정정", t) for t in titles)),
            "deficit_flag": bool(
                any(re.search(r"적자|영업손실|당기순손실|자본잠식|손익구조\s*30%|매출액또는손익구조", t) for t in titles)
            ),
            "checked_at": _now_kst_str(),
        }
        _DART_CHECK_CACHE[tk] = (res, "OK")
        return res, "OK"
    except (TimeoutError, socket.timeout):
        _DART_CHECK_CACHE[tk] = (None, "TIMEOUT")
        return None, "TIMEOUT"
    except Exception as exc:
        st = "TIMEOUT" if ("timed out" in str(exc).lower() or "timeout" in str(exc).lower()) else "API_ERROR"
        _DART_CHECK_CACHE[tk] = (None, st)
        return None, st


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _get_rolling_estimate_years(ref_dt: datetime | None = None) -> dict:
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


def evaluate_consensus_cache_freshness(
    cns_doc: dict,
    ttl_days: int = CONSENSUS_CACHE_TTL_DAYS,
    ref_dt: datetime | None = None,
) -> dict:
    now_dt = ref_dt if isinstance(ref_dt, datetime) else datetime.now(KST)
    ry = _get_rolling_estimate_years(now_dt)
    if not isinstance(cns_doc, dict) or not cns_doc.get("tickers"):
        return {
            "status": "MISSING",
            "is_stale": True,
            "needs_refresh": True,
            "stale_reason": "컨센서스 캐시 미존재",
            "base_year": ry["base_year"],
            "cache_base_year": None,
            "rolling_estimate_years": ry["estimate_keys"],
            "preferred_forward_year": ry["fy1"],
            "ttl_days": ttl_days,
            "age_days": None,
            "expires_at": (now_dt + timedelta(days=ttl_days)).strftime("%Y-%m-%d %H:%M KST"),
        }

    updated_dt = _parse_kst_ts(str(cns_doc.get("updated_at") or ""))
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
            "stale_reason": f"기준연도 롤오버({cache_base_year} → {ry['base_year']} KST) — 재수집 필요",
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


def _classify_ma_trend(ma_rec: dict | None) -> str:
    if not isinstance(ma_rec, dict) or ma_rec.get("ma_status") == "MA_DATA_UNAVAILABLE":
        return "MA_DATA_UNAVAILABLE"
    price = ma_rec.get("close_price")
    ma20 = ma_rec.get("ma20_price")
    ma60 = ma_rec.get("ma60_price")
    if not price or not ma20 or not ma60:
        return "MA_DATA_UNAVAILABLE"
    p, m20, m60 = float(price), float(ma20), float(ma60)
    disp20 = ((p / m20) - 1.0) * 100.0
    disp60 = ((p / m60) - 1.0) * 100.0
    if p >= m20 and m20 >= m60:
        if disp20 <= 6.0 and disp60 <= 12.0:
            return "ALIGNED_UP_EARLY"
        return "ALIGNED_UP"
    if p >= m20 and m20 < m60:
        if disp60 >= -3.0:
            return "REVERSAL_TO_ALIGNED"
        return "BASE_LINE_RECOVERY"
    if p < m20 and p >= m60 * 0.985 and m20 >= m60:
        return "PULLBACK_ON_MA60"
    return "REVERSE_ALIGNED"


def _derive_macro_from_bundle(driver_signals_doc: dict, local_market_doc: dict) -> tuple[str, float | None]:
    briefing = local_market_doc.get("briefing") if isinstance(local_market_doc, dict) else None
    if isinstance(briefing, dict) and briefing.get("score") is not None:
        try:
            sc = round(float(briefing["score"]), 1)
            sig = "ALLOW" if sc >= 70 else ("REDUCE" if sc >= 50 else "BLOCK")
            return sig, sc
        except Exception:
            pass
    signals = driver_signals_doc.get("signals") if isinstance(driver_signals_doc, dict) else []
    if isinstance(signals, list) and signals:
        strengths = [float(s.get("strength") or 50.0) for s in signals if isinstance(s, dict)]
        avg_str = sum(strengths) / max(1, len(strengths))
        f_in = sum(1 for s in signals if str(s.get("foreign_flow_dir") or "").upper() == "INFLOW")
        i_in = sum(1 for s in signals if str(s.get("inst_flow_dir") or "").upper() == "INFLOW")
        f_out = sum(1 for s in signals if str(s.get("foreign_flow_dir") or "").upper() == "OUTFLOW")
        breadth_adj = (f_in - f_out) * 3.0 + (i_in / max(1, len(signals))) * 8.0
        sc = round(max(10.0, min(95.0, avg_str + breadth_adj)), 1)
        sig = "ALLOW" if sc >= 70 else ("REDUCE" if sc >= 50 else "BLOCK")
        return sig, sc
    return "REDUCE", 50.0


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _load_data_bundle(force_reload: bool = False) -> dict:
    global _DATA_CACHE
    if _DATA_CACHE is not None and not force_reload:
        return _DATA_CACHE

    uni_doc = {}
    if os.path.exists(UNIVERSE_INDEX_PATH):
        with open(UNIVERSE_INDEX_PATH, "r", encoding="utf-8") as f:
            uni_doc = json.load(f)

    cns_doc = {}
    if os.path.exists(CONSENSUS_CACHE_PATH):
        with open(CONSENSUS_CACHE_PATH, "r", encoding="utf-8") as f:
            cns_doc = json.load(f)

    ma_doc = {}
    if os.path.exists(MA_SNAPSHOTS_PATH):
        with open(MA_SNAPSHOTS_PATH, "r", encoding="utf-8") as f:
            ma_doc = json.load(f)
    ma_by_ticker = {
        _pad_ticker(row.get("ticker") or raw_tk): row
        for raw_tk, row in (ma_doc.get("tickers") or {}).items()
        if isinstance(row, dict)
    }

    driver_signals_doc = {}
    if os.path.exists(DRIVER_SIGNALS_PATH):
        with open(DRIVER_SIGNALS_PATH, "r", encoding="utf-8") as f:
            driver_signals_doc = json.load(f)

    driver_map_doc = {}
    if os.path.exists(DRIVER_MAP_PATH):
        with open(DRIVER_MAP_PATH, "r", encoding="utf-8") as f:
            driver_map_doc = json.load(f)

    local_market_doc = {}
    if os.path.exists(LOCAL_MARKET_DATA_PATH):
        with open(LOCAL_MARKET_DATA_PATH, "r", encoding="utf-8") as f:
            local_market_doc = json.load(f)

    sig_by_driver = {
        str(s.get("driver_id")): s
        for s in (driver_signals_doc.get("signals") or [])
        if isinstance(s, dict) and s.get("driver_id")
    }
    driver_by_ticker: dict[str, dict] = {}
    for drv in driver_map_doc.get("drivers") or []:
        if not isinstance(drv, dict):
            continue
        did = str(drv.get("id") or drv.get("driver_id") or "")
        s_row = sig_by_driver.get(did) or {}
        d_strength = float(s_row.get("strength") or 50.0)
        d_conf = float(s_row.get("driver_confidence") or 65.0)
        f_dir = str(s_row.get("foreign_flow_dir") or "NEUTRAL").upper()
        i_dir = str(s_row.get("inst_flow_dir") or "NEUTRAL").upper()
        f_bonus = (8 if f_dir == "INFLOW" else (-8 if f_dir == "OUTFLOW" else 0)) + (
            6 if i_dir == "INFLOW" else (-6 if i_dir == "OUTFLOW" else 0)
        )
        flow_score = int(round(max(10.0, min(95.0, d_strength + f_bonus))))
        for grp in ("leaders", "derivatives"):
            for m in drv.get(grp) or []:
                tk = _pad_ticker(m.get("ticker", ""))
                if not tk:
                    continue
                if tk not in driver_by_ticker or flow_score > driver_by_ticker[tk]["flow_score"]:
                    driver_by_ticker[tk] = {
                        "driver_id": did,
                        "driver_name": drv.get("name") or s_row.get("name") or did,
                        "strength": d_strength,
                        "driver_confidence": d_conf,
                        "flow_score": flow_score,
                        "foreign_flow_dir": f_dir,
                        "inst_flow_dir": i_dir,
                        "spec_upgrade_active": bool(s_row.get("spec_upgrade_active")),
                    }

    for etf_tk, meta in KNOWN_ETFS.items():
        did = meta.get("theme_driver_id") or ""
        s_row = sig_by_driver.get(did) or {}
        if s_row:
            d_strength = float(s_row.get("strength") or 60.0)
            d_conf = float(s_row.get("driver_confidence") or 75.0)
            f_dir = str(s_row.get("foreign_flow_dir") or "NEUTRAL").upper()
            i_dir = str(s_row.get("inst_flow_dir") or "NEUTRAL").upper()
            f_bonus = (8 if f_dir == "INFLOW" else (-8 if f_dir == "OUTFLOW" else 0)) + (
                6 if i_dir == "INFLOW" else (-6 if i_dir == "OUTFLOW" else 0)
            )
            driver_by_ticker[etf_tk] = {
                "driver_id": did,
                "driver_name": s_row.get("name") or meta["sector"],
                "strength": d_strength,
                "driver_confidence": d_conf,
                "flow_score": int(round(max(10.0, min(95.0, d_strength + f_bonus)))),
                "foreign_flow_dir": f_dir,
                "inst_flow_dir": i_dir,
                "spec_upgrade_active": bool(s_row.get("spec_upgrade_active")),
            }

    auto_macro_signal, auto_liquidity_score = _derive_macro_from_bundle(driver_signals_doc, local_market_doc)
    cns_freshness = evaluate_consensus_cache_freshness(cns_doc, ttl_days=CONSENSUS_CACHE_TTL_DAYS)
    val_doc = {}
    val_path = os.path.join(DATA_DIR, "valuation_data.json")
    if os.path.exists(val_path):
        try:
            with open(val_path, "r", encoding="utf-8") as f:
                val_doc = json.load(f)
        except Exception:
            val_doc = {}
    val_by_ticker = {
        _pad_ticker(row.get("ticker", "")): row
        for row in ((val_doc.get("valuation") or {}).get("stocks") or [])
        if isinstance(row, dict) and row.get("ticker")
    }
    tree_lock_doc = ctree.load_monthly_lock()
    index_sets = ctree.build_index_membership_sets(uni_doc.get("stocks") if isinstance(uni_doc, dict) else [])

    uni_stocks = uni_doc.get("stocks") if isinstance(uni_doc.get("stocks"), list) else []
    cns_tickers = cns_doc.get("tickers") if isinstance(cns_doc.get("tickers"), dict) else {}

    uni_by_ticker: dict[str, dict] = {}
    uni_by_name: dict[str, dict] = {}
    for row in uni_stocks:
        if not isinstance(row, dict):
            continue
        tk = _pad_ticker(row.get("ticker", ""))
        if not tk:
            continue
        uni_by_ticker[tk] = row
        nm = str(row.get("name") or "").strip().lower()
        if nm and nm not in uni_by_name:
            uni_by_name[nm] = row

    cns_by_ticker: dict[str, dict] = {}
    cns_by_name: dict[str, dict] = {}
    for raw_tk, row in cns_tickers.items():
        if not isinstance(row, dict):
            continue
        tk = _pad_ticker(row.get("ticker") or raw_tk)
        if not tk:
            continue
        cns_by_ticker[tk] = row
        nm = str(row.get("name") or "").strip().lower()
        if nm:
            cns_by_name[nm] = row

    _DATA_CACHE = {
        "uni_doc": uni_doc,
        "cns_doc": cns_doc,
        "uni_stocks": uni_stocks,
        "uni_by_ticker": uni_by_ticker,
        "uni_by_name": uni_by_name,
        "cns_by_ticker": cns_by_ticker,
        "cns_by_name": cns_by_name,
        "ma_by_ticker": ma_by_ticker,
        "driver_by_ticker": driver_by_ticker,
        "val_by_ticker": val_by_ticker,
        "tree_lock_doc": tree_lock_doc,
        "index_sets": index_sets,
        "auto_macro_signal": auto_macro_signal,
        "auto_liquidity_score": auto_liquidity_score,
        "consensus_cache_status": cns_freshness,
        "market_close_date": uni_doc.get("market_close_date") or cns_doc.get("market_close_date") or ma_doc.get("ma_as_of") or "",
        "price_as_of": uni_doc.get("price_as_of") or cns_doc.get("price_as_of") or "",
    }
    return _DATA_CACHE


def classify_screener_sector(name: str = "", sector_text: str = "") -> str:
    t = f"{name} {sector_text}".lower()
    if re.search(r"반도체|하이닉스|삼성전자|기판|pcb|hbm|전자부품|이수페타시스|대덕전자|한미반도체|리노공업|파두|테크윙|주성|원익|이오테크닉스|hpsp|isc|db하이텍", t):
        return "semi"
    if re.search(r"2차전지|이차전지|배터리|양극재|음극재|전해액|분리막|리튬|에코프로|포스코퓨처엠|lg에너지솔루션|삼성sdi|엘앤에프|코스모신소재|posco홀딩스|엔켐|천보", t):
        return "battery"
    if re.search(r"방산|우주|항공기|무기|유도|위성|특수합금|한화에어로|현대로템|lig넥스원|한국항공우주|한화시스템|스피어|풍산|쎄트렉아이|인텔리안테크|제노코", t):
        return "defense_space"
    if re.search(r"전력|변압기|전선|원전|원자력|에너지|발전|전동기|전기 변환|절연선|전기업|가스|태양광|풍력|수소|일렉트릭|중공업|에너빌리티|효성중공업|ls electric|hd현대일렉트릭|두산에너빌리티|가온전선|대한전선|일진전기|제룡전기|산일전기|\bai\b|소프트웨어|프로그래밍|플랫폼|클라우드|통신|naver|카카오|크래프톤|더존|케이티|sk텔레콤", t):
        return "ai_power"
    if re.search(r"바이오|의약|제약|의료|신약|진단|헬스케어|셀트리온|알테오젠|유한양행|한미약품|리가켐|hlb|클래시스|자연과학", t):
        return "bio"
    return "other"


def _is_non_equity_name(name: str) -> bool:
    return bool(re.search(r"(\bETF\b|\bETN\b|스팩|액티브|레버리지|인버스|^TIME\s)", str(name or "").strip(), re.I))


def _r10(v: float) -> int:
    return max(10, int(round(v / 10.0) * 10))


def _compute_trend_flow_factor(trend_state: str, flow_score: float | None) -> tuple[float, float, float]:
    t_map = {
        "REVERSAL_TO_ALIGNED": 0.05,
        "ALIGNED_UP_EARLY": 0.03,
        "ALIGNED_UP": 0.02,
        "BASE_LINE_RECOVERY": 0.01,
        "PULLBACK_ON_MA60": 0.01,
        "REVERSE_ALIGNED": -0.04,
        "MA_DATA_UNAVAILABLE": -0.02,
    }
    t_adj = t_map.get(str(trend_state or "MA_DATA_UNAVAILABLE"), 0.0)
    f_adj = 0.0
    if flow_score is not None:
        fs = float(flow_score)
        if fs >= 70.0:
            f_adj = 0.03
        elif fs >= 55.0:
            f_adj = 0.01
        elif fs < 40.0:
            f_adj = -0.04
        elif fs < 50.0:
            f_adj = -0.02
    factor = round(max(0.90, min(1.08, 1.0 + t_adj + f_adj)), 3)
    return factor, round(t_adj, 3), round(f_adj, 3)


def _confidence_grade(score: int) -> str:
    if score >= 72:
        return "HIGH"
    if score >= 50:
        return "MEDIUM"
    return "LOW"


def _compute_etf_tier2_projection(
    price: float,
    macro_signal: str = "REDUCE",
    trend_state: str = "MA_DATA_UNAVAILABLE",
    driver_ctx: dict | None = None,
) -> dict:
    """
    ETF 전용 2층 1Y/2Y/3Y 바스켓 시나리오 경로 (개별주 BPS/EPS/S-RIM 수식과 완전 분리).
    테마 드라이버 강도 + 20MA/60MA 추세 + 매크로 레짐 기반 복리 밴드(하단·기준·상단)와 신뢰도 산출.
    """
    sig = str(macro_signal or "REDUCE").upper()
    macro_factor = MACRO_3Y_FACTOR.get(sig, 0.90)
    drv = driver_ctx or {}
    drv_strength = float(drv.get("strength") or 60.0)
    drv_conf = float(drv.get("driver_confidence") or 72.0)
    flow_score = drv.get("flow_score")
    tf_factor, _, _ = _compute_trend_flow_factor(trend_state, flow_score)

    # 테마 ETF 연평균 기대 성장률(보수/기본/폭발): 개별주 대비 변동성·상한을 낮춘 바스켓 모델
    raw_cagr = max(6.0, min(18.0, 6.0 + (drv_strength - 45.0) * 0.28))
    g_base = round(raw_cagr * macro_factor * tf_factor, 1)
    g_cons = round(max(1.5, g_base * 0.48), 1)
    g_exp = round(max(10.0, min(26.0, g_base * 1.48)), 1)

    proj: dict = {
        "upside_disabled": False,
        "macro_signal": sig,
        "model_path": "ETF_THEME_BASKET",
    }
    etf_caps = {1: 1.38, 2: 1.72, 3: 2.10}
    for yr in (1, 2, 3):
        c_v = _r10(price * ((1.0 + g_cons / 100.0) ** yr))
        b_v = _r10(max(price * ((1.0 + g_base / 100.0) ** yr), c_v))
        e_v = _r10(max(min(price * ((1.0 + g_exp / 100.0) ** yr), price * etf_caps[yr]), b_v * 1.06))
        proj[f"{yr}Y"] = {
            "conservative": c_v,
            "base": b_v,
            "explosive": e_v,
            "explosive_upside_pct": round(((e_v / price) - 1.0) * 100.0, 1) if price > 0 else None,
        }

    exp_3y = proj["3Y"]["explosive"]
    band_pct = 0.14 if trend_state in ("ALIGNED_UP_EARLY", "ALIGNED_UP", "REVERSAL_TO_ALIGNED") else 0.18
    if sig == "BLOCK":
        band_pct += 0.04
    rng_low = _r10(max(proj["3Y"]["base"], exp_3y * (1.0 - band_pct)))
    rng_high = _r10(min(price * 2.30, exp_3y * (1.0 + band_pct * 0.85)))

    conf = 74
    if drv_conf >= 80:
        conf += 6
    elif drv_conf < 65:
        conf -= 8
    if trend_state in ("ALIGNED_UP_EARLY", "REVERSAL_TO_ALIGNED"):
        conf += 5
    elif trend_state in ("REVERSE_ALIGNED", "MA_DATA_UNAVAILABLE"):
        conf -= 8
    if sig == "REDUCE":
        conf -= 4
    elif sig == "BLOCK":
        conf -= 10
    conf = max(25, min(92, int(round(conf))))

    proj["explosive_3y_detail"] = {
        "formula_version": "etf-basket-3y/2.0",
        "model_path": "ETF_THEME_BASKET",
        "raw_explosive": exp_3y,
        "calibrated_explosive": exp_3y,
        "calibrated_upside_pct": proj["3Y"]["explosive_upside_pct"],
        "range": {"low": rng_low, "base": exp_3y, "high": rng_high},
        "confidence_score": conf,
        "confidence_grade": _confidence_grade(conf),
        "adjustments": {
            "macro_signal": sig,
            "macro_factor": macro_factor,
            "trend_state": trend_state,
            "flow_score": flow_score,
            "trend_flow_factor": tf_factor,
            "driver_name": drv.get("driver_name") or "ETF 테마 바스켓",
            "driver_strength": drv_strength,
            "bps_floor_anchor": None,
            "extreme_gap_calibrated": False,
            "band_pct": round(band_pct * 100.0, 1),
        },
        "summary_note": (
            f"ETF 테마 바스켓 경로({drv.get('driver_name') or 'AI전력'} 강도 {drv_strength:.0f} · "
            f"{trend_state} · 매크로 {sig}) — 개별주 S-RIM/BPS 비혼합"
        ),
    }
    return proj


def _compute_tier2_projection(
    price: float,
    base_fair: float,
    roe: float,
    consensus_eps_growth_2y: float | None,
    upside_disabled: bool,
    macro_signal: str = "REDUCE",
    bps: float | None = None,
    screener_sector: str = "other",
    tier1_upside_pct: float = 0.0,
    trend_state: str = "MA_DATA_UNAVAILABLE",
    flow_score: float | None = None,
    valuation_source: str = "CONSENSUS_CACHE",
    hard_filter_excluded: bool = False,
    cache_is_stale: bool = False,
) -> dict:
    """
    개별주 2층 1Y/2Y/3Y 시나리오 + 고도화 3Y 폭발 보정식 (equity-3y-calibrated/2.0).
    - EXTREME_GAP(1층 괴리율 <= -60%) 종목은 BPS 하한 앵커와 현실화 감쇄 계수(dampener) 반영
    - 20MA/60MA 추세 정렬·드라이버 수급·매크로 레짐(ALLOW/REDUCE/BLOCK)을 반영해 보정치·신뢰도·범위(하단·기준·상단) 산출
    """
    sig = str(macro_signal or "REDUCE").upper()
    macro_factor = MACRO_3Y_FACTOR.get(sig, 0.90)
    tf_factor, t_adj, f_adj = _compute_trend_flow_factor(trend_state, flow_score)

    if consensus_eps_growth_2y is not None and math.isfinite(consensus_eps_growth_2y):
        g_base = round(max(4.0, min(28.0, consensus_eps_growth_2y * 0.85)) * macro_factor, 1)
    else:
        g_base = round(max(4.0, min(22.0, (roe * 0.55 if roe > 0 else 5.0))) * macro_factor, 1)
    g_cons = round(max(-10.0, min(14.0, g_base * 0.50)), 1)
    g_exp = round(max(12.0, min(40.0, max(g_base * 1.35, g_base + 7.5) * macro_factor)), 1)

    sec_pbr_floor = SECTOR_PBR_FLOOR.get(str(screener_sector or "other"), 0.95)
    bps_floor_anchor = _r10(float(bps) * sec_pbr_floor) if (bps is not None and float(bps) > 0) else None

    is_extreme_gap = float(tier1_upside_pct) <= -60.0
    extreme_gap_dampener = 1.0
    if float(tier1_upside_pct) <= -75.0:
        extreme_gap_dampener = 0.76
    elif is_extreme_gap:
        extreme_gap_dampener = 0.84

    # 앵커 설정: EXTREME_GAP 종목은 순자산(BPS) 하한 앵커와 1층 적정가를 우선 반영해 맹목적 현재가 배수 폭주 억제
    if is_extreme_gap:
        anchor = max(float(base_fair), float(bps_floor_anchor or 0.0), price * 0.45)
        cap_3y = 2.05 if float(tier1_upside_pct) <= -75.0 else 2.25
        mults = {
            1: (0.88, 0.98, 1.08, 1.45),
            2: (0.85, 1.02, 1.16, 1.80),
            3: (0.82, 1.05, 1.24, cap_3y),
        }
    else:
        anchor = max(float(base_fair), float(bps_floor_anchor or 0.0), price * 0.65)
        cap_3y = 3.0 if sig == "ALLOW" else (2.75 if sig == "REDUCE" else 2.35)
        mults = {
            1: (0.90, 1.00, 1.12, 1.85),
            2: (0.87, 1.03, 1.24, 2.35),
            3: (0.84, 1.06, 1.34, cap_3y),
        }

    proj: dict = {
        "upside_disabled": upside_disabled,
        "macro_signal": sig,
        "model_path": "EQUITY_CALIBRATED",
    }
    raw_3y_exp = None
    for yr, (mc, mb, me, cap_m) in mults.items():
        c_v = _r10(anchor * ((1.0 + g_cons / 100.0) ** (yr * 0.75)) * mc)
        b_v = _r10(max(anchor * ((1.0 + g_base / 100.0) ** (yr * 0.82)) * mb, c_v))
        if upside_disabled:
            e_v = None
        else:
            exp_anchor = (
                max(anchor * 1.15, (anchor + price) * 0.50)
                if is_extreme_gap
                else max(anchor, price)
            )
            raw_v = exp_anchor * ((1.0 + g_exp / 100.0) ** (yr * 0.85)) * me
            if yr == 3:
                raw_3y_exp = _r10(min(raw_v, price * 3.2))
            cal_v = raw_v * tf_factor * (extreme_gap_dampener if is_extreme_gap else 1.0)
            e_v = _r10(max(min(cal_v, price * cap_m), b_v * 1.08))
        proj[f"{yr}Y"] = {
            "conservative": c_v,
            "base": b_v,
            "explosive": e_v,
            "explosive_upside_pct": round(((e_v / price) - 1.0) * 100.0, 1) if (e_v and price > 0) else None,
        }

    # 신뢰도 점수 (15~95) & 범위(하단·기준·상단) 산출
    base_conf = 78 if valuation_source == "CONSENSUS_CACHE" else (66 if valuation_source == "KRX_UNIVERSE_INDEX" else 50)
    if is_extreme_gap:
        base_conf -= 22
    if hard_filter_excluded:
        base_conf -= 20
    if trend_state in ("REVERSAL_TO_ALIGNED", "ALIGNED_UP_EARLY"):
        base_conf += 6
    elif trend_state == "REVERSE_ALIGNED":
        base_conf -= 6
    elif trend_state == "MA_DATA_UNAVAILABLE":
        base_conf -= 10
    if flow_score is not None:
        if float(flow_score) >= 70.0:
            base_conf += 5
        elif float(flow_score) < 40.0:
            base_conf -= 5
    if sig == "REDUCE":
        base_conf -= 4
    elif sig == "BLOCK":
        base_conf -= 10
    if cache_is_stale:
        base_conf -= 8
    conf_score = max(15, min(95, int(round(base_conf))))
    conf_grade = _confidence_grade(conf_score)

    band_pct = 0.14
    if is_extreme_gap:
        band_pct += 0.08
    if valuation_source != "CONSENSUS_CACHE":
        band_pct += 0.04
    if trend_state in ("REVERSE_ALIGNED", "MA_DATA_UNAVAILABLE"):
        band_pct += 0.03
    if sig == "BLOCK":
        band_pct += 0.03
    band_pct = round(min(0.28, band_pct), 3)

    cal_3y = proj["3Y"]["explosive"]
    if cal_3y is not None:
        rng_low = _r10(max(proj["3Y"]["base"], cal_3y * (1.0 - band_pct)))
        rng_high = _r10(min(price * (cap_3y * 1.12), cal_3y * (1.0 + band_pct * 0.90)))
        rng_obj = {"low": rng_low, "base": cal_3y, "high": max(cal_3y, rng_high)}
    else:
        rng_obj = {"low": proj["3Y"]["conservative"], "base": proj["3Y"]["base"], "high": proj["3Y"]["base"]}

    note_parts = [f"매크로 {sig}({macro_factor:.2f}x)", f"추세·수급({trend_state}, {tf_factor:.2f}x)"]
    if bps_floor_anchor:
        note_parts.append(f"BPS 하한 앵커 {bps_floor_anchor:,}원(PBR {sec_pbr_floor}x)")
    if is_extreme_gap:
        note_parts.append(f"EXTREME_GAP 감쇄({extreme_gap_dampener:.2f}x)")

    proj["explosive_3y_detail"] = {
        "formula_version": "equity-3y-calibrated/2.0",
        "model_path": "EQUITY_CALIBRATED",
        "raw_explosive": raw_3y_exp,
        "calibrated_explosive": cal_3y,
        "calibrated_upside_pct": proj["3Y"]["explosive_upside_pct"],
        "range": rng_obj,
        "confidence_score": conf_score,
        "confidence_grade": conf_grade,
        "adjustments": {
            "macro_signal": sig,
            "macro_factor": macro_factor,
            "trend_state": trend_state,
            "trend_adj": t_adj,
            "flow_score": flow_score,
            "flow_adj": f_adj,
            "trend_flow_factor": tf_factor,
            "bps_floor_anchor": bps_floor_anchor,
            "sector_pbr_floor": sec_pbr_floor,
            "extreme_gap_calibrated": is_extreme_gap,
            "extreme_gap_dampener": extreme_gap_dampener,
            "band_pct": round(band_pct * 100.0, 1),
        },
        "summary_note": " · ".join(note_parts),
    }
    return proj


def _tag_anomalies(
    data_completeness: str,
    is_interpolated: bool,
    current_price: float,
    tier1_fair: float,
    tier1_upside_pct: float,
    tier2_3y_explosive: int | None,
    eps: float | None,
    bps: float | None,
    hard_filter: dict,
) -> tuple[list[str], list[str]]:
    tags: list[str] = []
    reasons: list[str] = []

    if str(data_completeness or "").upper() != "FULL" or is_interpolated:
        tags.append("DATA_ESTIMATED")
        reasons.append(f"재무 완결성 {data_completeness or 'ESTIMATED'} (인덱스 보간 포함)")

    if tier1_upside_pct <= -60.0 or tier1_upside_pct >= 150.0:
        tags.append("EXTREME_GAP")
        reasons.append(f"1층 괴리율 극단치({tier1_upside_pct:+.1f}%) — 펀더멘털·컨센서스 재점검 필요")

    if tier2_3y_explosive is not None and tier1_fair > 0:
        ratio_3y_to_1f = tier2_3y_explosive / float(tier1_fair)
        if ratio_3y_to_1f >= 3.5:
            tags.append("TURNAROUND_CHECK")
            reasons.append(
                f"1층 적정가 대비 2층 3Y 폭발 배수 과대({ratio_3y_to_1f:.1f}x) — 턴어라운드 전제 검증 필요"
            )

    hf_excluded = bool(hard_filter.get("excluded"))
    eps_anomaly = eps is not None and eps <= 0
    bps_anomaly = bps is not None and bps <= 0
    if hf_excluded or eps_anomaly or bps_anomaly:
        tags.append("HARD_FILTER_WARN")
        parts = []
        if hf_excluded:
            parts.extend(hard_filter.get("exclusion_reasons") or ["하드필터 배제"])
        if eps_anomaly:
            parts.append(f"적자/음수 EPS({eps})")
        if bps_anomaly:
            parts.append(f"자본잠식/비정상 BPS({bps})")
        reasons.append(" · ".join(parts))

    return tags, reasons


def evaluate_ticker(
    ticker: str,
    macro_signal: str = "AUTO",
    req_return_pct: float = 8.5,
    persist_lock: bool = False,
    enable_dart_lookup: bool = False,
) -> dict | None:
    """
    단일 종목(6자리 코드 또는 종목명)에 대해 1층 현재 적정가 + 2층 1Y/2Y/3Y 시나리오 + 이상치 태그 산출.
    scripts/valuation_engine.py의 핵심 수식 함수를 재사용한다.
    """
    bundle = _load_data_bundle()
    raw = str(ticker or "").strip()
    if not raw:
        return None

    eff_macro = (
        bundle["auto_macro_signal"]
        if str(macro_signal or "AUTO").upper() == "AUTO"
        else str(macro_signal).upper()
    )
    ry = _get_rolling_estimate_years()
    cache_is_stale = bool((bundle.get("consensus_cache_status") or {}).get("is_stale"))

    tk = _pad_ticker(raw)
    # ETF 전용 평가 분기 (개별주 S-RIM/PER/PBR 모델 비적용, 별도 ETF 바스켓 3Y 경로 유지)
    etf_meta = KNOWN_ETFS.get(tk) or next(
        (v for v in KNOWN_ETFS.values() if v["name"].lower() == raw.lower()),
        None,
    )
    if etf_meta:
        etf_tk = etf_meta["ticker"]
        ma_rec = bundle["ma_by_ticker"].get(etf_tk) or {}
        drv_ctx = bundle["driver_by_ticker"].get(etf_tk) or {}
        etf_trend = _classify_ma_trend(ma_rec)
        etf_price = int(round(float(ma_rec.get("close_price") or 0)))
        if etf_price <= 0:
            etf_price = 10000
        close_dt = ma_rec.get("ma_as_of") or bundle["market_close_date"]
        price_as_of = bundle["price_as_of"] or (f"{close_dt} 장종료" if close_dt else "")
        tier2 = _compute_etf_tier2_projection(
            price=float(etf_price),
            macro_signal=eff_macro,
            trend_state=etf_trend,
            driver_ctx=drv_ctx,
        )
        etf_result = {
            "ticker": etf_tk,
            "name": etf_meta["name"],
            "market": etf_meta["market"],
            "sector": etf_meta["sector"],
            "asset_type": "ETF",
            "is_etf": True,
            "screener_sector": "etf",
            "market_cap_eok": 0,
            "current_price": etf_price,
            "price_as_of": price_as_of,
            "market_close_date": close_dt,
            "valuation_source": "ETF_MARKET_NAV",
            "data_completeness": "FULL" if ma_rec.get("ma_status") == "OK" else "PARTIAL",
            "is_interpolated_estimate": False,
            "fundamentals": {
                "eps": None,
                "bps": None,
                "roe": None,
                "target_per": None,
                "forward_estimate_year": None,
                "forward_basis": "ETF_BASKET",
                "revision_trend": "FLAT",
            },
            "tier1_current": {
                "fair_value": etf_price,
                "upside_pct": 0.0,
                "srim_price": None,
                "per_price": None,
                "pbr_price": None,
                "note": "ETF 바스켓 상품 — 시장가(종가) 기준, 추세·수급·ETF 전용 3Y 경로로 평가",
            },
            "tier2_projection": tier2,
            "hard_filter": {
                "safety_pass": True,
                "excluded": False,
                "exclusion_reasons": [],
            },
            "anomaly_tags": ["ETF_ASSET"],
            "anomaly_reasons": ["ETF 상품 — 개별주 섹터 편중 집계 및 개별주 S-RIM/BPS 계산식에서 완전 분리"],
            "manual_review_note": None,
        }
        etf_tree = ctree.classify_stock_tree(
            etf_result,
            lock_doc=bundle["tree_lock_doc"],
            index_sets=bundle["index_sets"],
            driver_ctx=drv_ctx,
            ma_rec=ma_rec,
            cns_rec=None,
            val_extra=None,
            macro_signal=eff_macro,
            update_lock_in_place=persist_lock,
        )
        etf_result.update(etf_tree)
        return etf_result

    cns = bundle["cns_by_ticker"].get(tk) or bundle["cns_by_name"].get(raw.lower())
    uni = bundle["uni_by_ticker"].get(tk) or bundle["uni_by_name"].get(raw.lower())
    if not cns and not uni:
        return None

    final_tk = _pad_ticker((cns or uni).get("ticker") or tk)
    if not cns:
        cns = bundle["cns_by_ticker"].get(final_tk)
    if not uni:
        uni = bundle["uni_by_ticker"].get(final_tk)

    name = str((cns or uni).get("name") or final_tk)
    market = str((uni or cns or {}).get("market") or "KOSPI").upper()
    sector = str((cns or uni or {}).get("sector") or "국내주식")
    market_cap_eok = int((uni or cns or {}).get("market_cap_eok") or 0)
    price_as_of = (uni or {}).get("price_as_of") or (cns or {}).get("price_as_of") or bundle["price_as_of"]
    market_close_date = (uni or {}).get("market_close_date") or (cns or {}).get("market_close_date") or bundle["market_close_date"]

    # 최신 전일 종가 우선 추출 (krx_universe_index / consensus_cache 동기화 기준)
    raw_price = (uni or {}).get("current_price") or (uni or {}).get("price") or (cns or {}).get("current_price") or (cns or {}).get("price")
    current_price = int(round(float(raw_price))) if raw_price and float(raw_price) > 0 else 0
    sec_key = classify_screener_sector(name, sector)
    ma_rec = bundle["ma_by_ticker"].get(final_tk)
    trend_state = _classify_ma_trend(ma_rec)
    drv_ctx = bundle["driver_by_ticker"].get(final_tk) or {}
    flow_score = drv_ctx.get("flow_score")

    if cns:
        # 롤링 선행(FY+1E/FY+2E) 컨센서스 캐시 + 최신 종가 결합 -> valuation_engine.py 함수 재사용
        eps = float(cns.get("forward_eps") or cns.get("eps") or 0.0)
        bps = float(cns.get("bps") or (uni or {}).get("bps") or 0.0)
        roe = float(cns.get("forward_roe") if cns.get("forward_roe") is not None else (cns.get("roe") or 8.0))
        target_per = float(cns.get("target_per") or 12.0)
        cons_eps_g = cns.get("consensus_eps_growth_2y")
        rev_trend = str(cns.get("revision_trend") or "FLAT").upper()
        if current_price <= 0:
            current_price = int(round(float(cns.get("price") or 10000)))

        calc = ve.compute_stock_models(
            price=current_price,
            eps=eps,
            bps=bps,
            roe_pct=max(-20.0, min(35.0, roe)),
            target_per=target_per,
            req_return_pct=req_return_pct,
            sector=sector,
            adaptive_weights=True,
            one_off_defense=True,
            forward_eps_growth_2y=cons_eps_g,
            revision_trend=rev_trend,
            forward_basis="CONSENSUS",
        )
        fwd = ve.compute_forward_valuation(
            {
                "price": current_price,
                "eps": eps,
                "bps": bps,
                "roe": roe,
                "target_per": target_per,
                "weights_pct": calc["weights_used_pct"],
                "sector": sector,
                "consensus_roe_1y": roe,
                "consensus_eps_growth_2y": cons_eps_g,
                "revision_trend": rev_trend,
                "forward_basis": "CONSENSUS",
            },
            trailing_calc=calc,
            req_return_pct=req_return_pct,
        )

        # consensus_cache의 사전 검증 forward_fair_value가 있으면 일관 유지하되 최신 종가 기준 괴리율 재계산
        cached_fair = cns.get("forward_fair_value")
        tier1_fair = int(round(float(cached_fair))) if (cached_fair and float(cached_fair) > 0) else int(fwd["forward_fair_value"])
        tier1_upside = round(((tier1_fair / current_price) - 1.0) * 100.0, 1)
        hf = ve.evaluate_hard_filter(
            {
                "name": name,
                "price": current_price,
                "eps": eps,
                "bps": bps,
                "market": market,
                "market_cap_eok": market_cap_eok,
            }
        )
        upside_disabled = bool(hf["excluded"] or cns.get("dilution_risk"))
        tier2 = _compute_tier2_projection(
            price=float(current_price),
            base_fair=float(tier1_fair),
            roe=roe,
            consensus_eps_growth_2y=float(cons_eps_g) if cons_eps_g is not None else None,
            upside_disabled=upside_disabled,
            macro_signal=eff_macro,
            bps=bps,
            screener_sector=sec_key,
            tier1_upside_pct=tier1_upside,
            trend_state=trend_state,
            flow_score=flow_score,
            valuation_source="CONSENSUS_CACHE",
            hard_filter_excluded=bool(hf["excluded"]),
            cache_is_stale=bool(cache_is_stale or cns.get("stale_fallback")),
        )
        data_completeness = "FULL"
        is_interpolated = False
        valuation_source = "CONSENSUS_CACHE"
        srim_p = fwd.get("forward_srim_price") or calc.get("srim_price")
        per_p = fwd.get("forward_per_price") or calc.get("per_price")
        pbr_p = fwd.get("forward_pbr_price") or calc.get("pbr_price")
        fwd_basis = str(cns.get("forward_basis") or fwd.get("forward_basis") or "CONSENSUS")
        fwd_year = cns.get("forward_estimate_year") or ry["fy1"]
    else:
        # KRX 마스터 인덱스 전용 종목 -> valuation_engine.evaluate_universe_stock() 직접 재사용
        stock_in = dict(uni)
        if current_price > 0:
            stock_in["price"] = current_price
        ev = ve.evaluate_universe_stock(stock_in, req_return_pct=req_return_pct, macro_signal=eff_macro)
        current_price = int(ev["price"])
        eps = ev.get("eps")
        bps = ev.get("bps")
        roe = float(ev.get("roe") or 8.0)
        target_per = float(ev.get("target_per") or 12.0)
        tier1_fair = int(ev["forward_fair_value"])
        tier1_upside = float(ev["forward_upside_pct"])
        srim_p = ev.get("srim_price")
        per_p = ev.get("per_price")
        pbr_p = ev.get("pbr_price")
        data_completeness = str(ev.get("data_completeness") or uni.get("data_completeness") or "ESTIMATED").upper()
        is_interpolated = bool(ev.get("is_interpolated_estimate") or data_completeness != "FULL")
        valuation_source = "UNIVERSE_INTERPOLATED" if is_interpolated else "KRX_UNIVERSE_INDEX"
        hf = ve.evaluate_hard_filter(
            {
                "name": name,
                "price": current_price,
                "eps": eps,
                "bps": bps,
                "market": market,
                "market_cap_eok": market_cap_eok,
            }
        )
        upside_disabled = bool(hf["excluded"])
        tier2 = _compute_tier2_projection(
            price=float(current_price),
            base_fair=float(tier1_fair),
            roe=roe,
            consensus_eps_growth_2y=None,
            upside_disabled=upside_disabled,
            macro_signal=eff_macro,
            bps=float(bps) if bps is not None else None,
            screener_sector=sec_key,
            tier1_upside_pct=tier1_upside,
            trend_state=trend_state,
            flow_score=flow_score,
            valuation_source=valuation_source,
            hard_filter_excluded=bool(hf["excluded"]),
            cache_is_stale=False,
        )
        fwd_basis = "FALLBACK"
        fwd_year = None
        rev_trend = "FLAT"

    tier2_3y_exp = (tier2.get("3Y") or {}).get("explosive")
    tags, reasons = _tag_anomalies(
        data_completeness=data_completeness,
        is_interpolated=is_interpolated,
        current_price=float(current_price),
        tier1_fair=float(tier1_fair),
        tier1_upside_pct=float(tier1_upside),
        tier2_3y_explosive=tier2_3y_exp,
        eps=float(eps) if eps is not None else None,
        bps=float(bps) if bps is not None else None,
        hard_filter=hf,
    )

    eq_result = {
        "ticker": final_tk,
        "name": name,
        "market": market,
        "sector": sector,
        "asset_type": "EQUITY",
        "is_etf": False,
        "screener_sector": classify_screener_sector(name, sector),
        "market_cap_eok": market_cap_eok,
        "current_price": current_price,
        "price_as_of": price_as_of,
        "market_close_date": market_close_date,
        "valuation_source": valuation_source,
        "data_completeness": data_completeness,
        "is_interpolated_estimate": is_interpolated,
        "fundamentals": {
            "eps": eps,
            "bps": bps,
            "roe": round(roe, 1),
            "target_per": round(target_per, 1),
            "forward_estimate_year": fwd_year,
            "forward_basis": fwd_basis,
            "revision_trend": rev_trend,
        },
        "tier1_current": {
            "fair_value": tier1_fair,
            "upside_pct": tier1_upside,
            "srim_price": srim_p,
            "per_price": per_p,
            "pbr_price": pbr_p,
        },
        "tier2_projection": tier2,
        "hard_filter": {
            "safety_pass": bool(hf.get("safety_pass", not hf.get("excluded"))),
            "excluded": bool(hf.get("excluded")),
            "exclusion_reasons": list(hf.get("exclusion_reasons") or []),
        },
        "anomaly_tags": tags,
        "anomaly_reasons": reasons,
        "manual_review_note": None,
    }
    val_extra = dict(bundle.get("val_by_ticker", {}).get(final_tk) or {})
    if cns and cns.get("consensus_eps_growth_2y") is not None and val_extra.get("consensus_eps_growth_2y") is None:
        val_extra["consensus_eps_growth_2y"] = cns.get("consensus_eps_growth_2y")
    eq_tree = ctree.classify_stock_tree(
        eq_result,
        lock_doc=bundle["tree_lock_doc"],
        index_sets=bundle["index_sets"],
        driver_ctx=drv_ctx,
        ma_rec=ma_rec,
        cns_rec=cns,
        val_extra=val_extra,
        macro_signal=eff_macro,
        update_lock_in_place=persist_lock,
    )
    eq_result.update(eq_tree)

    # PROP-EXTREME-GAP-CAP + DART 공시 교차검증 (회복 대기·경고형 및 EXTREME_GAP 종목 한정, PROPOSAL_ONLY)
    is_recovery_style = (eq_tree.get("tree_tier2") or {}).get("style_tag") == "회복 대기·경고형"
    is_extreme_gap = "EXTREME_GAP" in tags or float(tier1_upside) <= -60.0
    if is_recovery_style or is_extreme_gap:
        ratio_3y_to_1f = (
            round(float(tier2_3y_exp) / float(tier1_fair), 2)
            if (tier2_3y_exp and tier1_fair > 0)
            else None
        )
        cns_updated_at = (cns or {}).get("updated_at") or (bundle.get("cns_doc") or {}).get("updated_at") or ""
        cns_stale = bool((cns or {}).get("stale_fallback") or cache_is_stale)
        needs_source_check = bool(
            valuation_source != "CONSENSUS_CACHE" or not cns_updated_at or cns_stale
        )
        pbr_now = round(float(current_price) / float(bps), 2) if (bps and float(bps) > 0) else None
        bps_txt = (
            f"현재가 {current_price:,}원 대비 BPS {int(round(float(bps))):,}원(PBR {pbr_now}x)"
            if (bps and float(bps) > 0)
            else "BPS 미확보"
        )
        t2_detail = tier2.get("explosive_3y_detail") or {}
        t2_adj = t2_detail.get("adjustments") or {}
        val_row_for_dart = bundle.get("val_by_ticker", {}).get(final_tk)
        dart_check, dart_status = _resolve_dart_check(
            final_tk,
            val_row=val_row_for_dart,
            allow_live_fetch=enable_dart_lookup,
        )
        eq_result["manual_review_note"] = {
            "rule_id": "PROP-EXTREME-GAP-CAP",
            "mode": "PROPOSAL_ONLY",
            "auto_cap_applied": False,
            "tier1_upside_pct": float(tier1_upside),
            "tier2_3y_to_tier1_multiple": ratio_3y_to_1f,
            "valuation_source": valuation_source,
            "consensus_updated_at": cns_updated_at or "미확인",
            "needs_source_check": needs_source_check,
            "source_check_note": (
                "컨센서스 캐시 최신 기준 확인 필요 (stale 또는 비컨센서스 소스)"
                if needs_source_check
                else f"컨센서스 캐시 기준일({cns_updated_at}) 정상 — 롤링 선행 추정치({ry['fy1']}/{ry['fy2']}) 최신성 수동 대조 권장"
            ),
            "bps_anchor_proposal": (
                f"{bps_txt} · ROE {round(roe, 1)}% 구간에서 순자산(BPS·PBR) 하한 앵커 점검 제안 (1층 계산식 미변경 · 3Y 보정 앵커 {t2_adj.get('bps_floor_anchor'):,}원 반영)"
                if t2_adj.get("bps_floor_anchor")
                else f"{bps_txt} · ROE {round(roe, 1)}% 구간에서 순자산(BPS·PBR) 하한 앵커 점검 제안 (계산식 미변경)"
            ),
            "dart_check": dart_check,
            "dart_status": dart_status,
        }

    return eq_result


def evaluate_portfolio(tickers: list[str], macro_signal: str = "AUTO", persist_lock: bool = True) -> list[dict]:
    """보유·관심 종목 리스트 일괄 진단 (회복 대기·경고형 / EXTREME_GAP 종목에 한해 DART 교차검증 활성화)."""
    results = []
    for tk in tickers:
        res = evaluate_ticker(
            tk,
            macro_signal=macro_signal,
            persist_lock=persist_lock,
            enable_dart_lookup=True,
        )
        if res is not None:
            results.append(res)
    return results


def evaluate_sector_undervalued_top10(macro_signal: str = "AUTO", limit: int = 10) -> dict:
    """2,711종목 전수 평가 기반 섹터별 저평가 TOP10 산출."""
    bundle = _load_data_bundle()
    buckets: dict[str, list[dict]] = {k: [] for k, _ in SECTOR_GROUPS}
    seen: set[str] = set()
    scanned = 0

    all_tickers = [
        _pad_ticker(s.get("ticker", ""))
        for s in bundle["uni_stocks"]
        if isinstance(s, dict) and s.get("ticker")
    ]
    for tk in bundle["cns_by_ticker"].keys():
        if tk not in all_tickers:
            all_tickers.append(tk)

    for tk in all_tickers:
        if not tk or tk in seen:
            continue
        seen.add(tk)
        uni_row = bundle["uni_by_ticker"].get(tk) or bundle["cns_by_ticker"].get(tk) or {}
        if _is_non_equity_name(uni_row.get("name", "")):
            continue
        ev = evaluate_ticker(tk, macro_signal=macro_signal)
        if not ev:
            continue
        scanned += 1
        if ev["hard_filter"]["excluded"]:
            continue
        t1 = ev["tier1_current"]
        if ev["current_price"] <= 0 or t1["fair_value"] <= 0 or t1["upside_pct"] <= 0:
            continue
        compact = {
            "ticker": ev["ticker"],
            "name": ev["name"],
            "market": ev["market"],
            "sector": ev["sector"],
            "screener_sector": ev["screener_sector"],
            "current_price": ev["current_price"],
            "tier1_fair_value": t1["fair_value"],
            "tier1_upside_pct": t1["upside_pct"],
            "tier2_3y_explosive": (ev["tier2_projection"].get("3Y") or {}).get("explosive"),
            "valuation_source": ev["valuation_source"],
            "data_completeness": ev["data_completeness"],
            "is_interpolated_estimate": ev["is_interpolated_estimate"],
            "market_cap_eok": ev["market_cap_eok"],
            "anomaly_tags": ev["anomaly_tags"],
            "tree_size_tier": (ev.get("tree_tier1") or {}).get("size_tier"),
            "tree_style_tag": (ev.get("tree_tier2") or {}).get("style_tag"),
        }
        buckets["all"].append(compact)
        sec_k = ev["screener_sector"]
        if sec_k in buckets:
            buckets[sec_k].append(compact)

    top10_by_sector: dict[str, list[dict]] = {}
    counts_by_sector: dict[str, int] = {}
    for sec_k, _ in SECTOR_GROUPS:
        arr = buckets[sec_k]
        arr.sort(
            key=lambda x: (
                1 if x["is_interpolated_estimate"] else 0,
                -x["tier1_upside_pct"],
                -x["market_cap_eok"],
            )
        )
        counts_by_sector[sec_k] = len(arr)
        top10_by_sector[sec_k] = arr[:limit]

    return {
        "scanned_count": scanned,
        "counts_by_sector": counts_by_sector,
        "by_sector": top10_by_sector,
    }


def run_agent_report(
    tickers: list[str] | None = None,
    macro_signal: str = "AUTO",
    output_path: str = DEFAULT_REPORT_PATH,
) -> dict:
    _reset_dart_budget(DART_TOTAL_BUDGET_SEC)
    bundle = _load_data_bundle(force_reload=True)
    eff_macro = (
        bundle["auto_macro_signal"]
        if str(macro_signal or "AUTO").upper() == "AUTO"
        else str(macro_signal).upper()
    )
    target_tickers = list(tickers) if tickers else list(DEFAULT_PORTFOLIO_TICKERS)
    portfolio_results = evaluate_portfolio(target_tickers, macro_signal=eff_macro, persist_lock=True)
    ctree.save_monthly_lock(bundle["tree_lock_doc"])
    sector_top10 = evaluate_sector_undervalued_top10(macro_signal=eff_macro, limit=10)
    ry = _get_rolling_estimate_years()

    size_dist: dict[str, int] = {}
    style_dist: dict[str, int] = {}
    for p in portfolio_results:
        sz = (p.get("tree_tier1") or {}).get("size_tier") or (p.get("tree_tier1") or {}).get("asset_class") or "미분류"
        st = (p.get("tree_tier2") or {}).get("style_tag") or "미분류"
        size_dist[sz] = size_dist.get(sz, 0) + 1
        style_dist[st] = style_dist.get(st, 0) + 1

    report = {
        "schema_version": "track-radar-valuation-agent/1.2",
        "generated_at": _now_kst_str(),
        "market_close_date": bundle["market_close_date"],
        "price_as_of": bundle["price_as_of"],
        "macro_signal": eff_macro,
        "macro_liquidity_score": bundle.get("auto_liquidity_score"),
        "rolling_estimate_years": ry["estimate_keys"],
        "consensus_cache_status": bundle.get("consensus_cache_status"),
        "classification_tree_summary": {
            "schema_version": ctree.TREE_SCHEMA_VERSION,
            "locked_month": ctree._current_kst_month(),
            "hysteresis_pct": ctree.HYSTERESIS_PCT,
            "portfolio_size_distribution": size_dist,
            "portfolio_style_distribution": style_dist,
        },
        "universe_count": len(bundle["uni_stocks"]),
        "consensus_count": len(bundle["cns_by_ticker"]),
        "portfolio_targets": target_tickers,
        "portfolio_diagnostics": portfolio_results,
        "sector_undervalued_top10": sector_top10,
    }

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_path = f"{output_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, output_path)
    return report


if __name__ == "__main__":
    cli_tickers = sys.argv[1:] if len(sys.argv) > 1 else None
    rep = run_agent_report(tickers=cli_tickers, macro_signal="AUTO", output_path=DEFAULT_REPORT_PATH)
    summary = {
        "generated_at": rep["generated_at"],
        "market_close_date": rep["market_close_date"],
        "price_as_of": rep["price_as_of"],
        "macro_signal": rep["macro_signal"],
        "consensus_cache_status": (rep.get("consensus_cache_status") or {}).get("status"),
        "universe_count": rep["universe_count"],
        "output_path": DEFAULT_REPORT_PATH,
        "portfolio": [
            {
                "ticker": p["ticker"],
                "name": p["name"],
                "asset_type": p.get("asset_type"),
                "current_price": p["current_price"],
                "tier1_fair": p["tier1_current"]["fair_value"],
                "tier1_upside_pct": p["tier1_current"]["upside_pct"],
                "tier2_3y_explosive": (p["tier2_projection"].get("3Y") or {}).get("explosive"),
                "tier2_3y_range": ((p["tier2_projection"].get("explosive_3y_detail") or {}).get("range")),
                "tier2_3y_confidence": (
                    f"{(p['tier2_projection'].get('explosive_3y_detail') or {}).get('confidence_grade')}"
                    f"({(p['tier2_projection'].get('explosive_3y_detail') or {}).get('confidence_score')})"
                ),
                "anomaly_tags": p["anomaly_tags"],
            }
            for p in rep["portfolio_diagnostics"]
        ],
        "sector_counts": rep["sector_undervalued_top10"]["counts_by_sector"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
