#!/usr/bin/env python3
"""
Phase 4: DART 공시 이벤트 감지기 (scripts/sync_dart_events.py)
- OpenDART 공시(최근 90일)에서 발행주식수 변동(>= 0.5%)을 일으키는 유의미한 이벤트만 추출한다:
  · 주식소각결정 / 자기주식취득및소각결정 (SHARE_CANCEL)
  · 유상증자결정 (RIGHTS_ISSUE)
  · 전환사채권발행결정 / 신주인수권부사채권발행결정 / 교환사채권발행결정 (CB_BW_ISSUE)
- 노이즈 필터:
  · |impact_pct| < 0.5% 초소형 공시(예: 포스코퓨처엠 35주 소각)는 material=False(ignored_noise_count 누적) 처리
  · SHARE_CANCEL 시 기취득 자기주식 소각 여부(is_existing_treasury: true/false) 구분
- 출력: data/dart_events_snapshots.json (atomic write: .tmp + os.replace)
- [안전 가드레일]
  · DART_API_KEY 하드코딩 금지 (환경변수 전용)
  · 기존 update_daily_radar.py의 corp_code 캐시·타임아웃·파서 재활용
  · API 키 미설정/오프라인/한도 초과/단건 실패 시 가짜 추정값 금지 -> 기존 스냅샷 보존 + 경고 로그 + exit 0
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import re
import sys
import time
import zipfile
from datetime import datetime, timedelta, timezone

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(SCRIPT_DIR)
AGENTS_DIR = os.path.join(ROOT_DIR, "agents")
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

for _p in (SCRIPT_DIR, AGENTS_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

try:
    import requests
except Exception:
    requests = None

try:
    from portfolio_config import DEFAULT_PORTFOLIO_LABELS, DEFAULT_PORTFOLIO_TICKERS  # type: ignore
except Exception:
    DEFAULT_PORTFOLIO_TICKERS = ["353200", "003670", "487240", "207940", "005930"]
    DEFAULT_PORTFOLIO_LABELS = {}

# 기존 DART 헬퍼 재사용 (update_daily_radar.py)
try:
    from update_daily_radar import (  # type: ignore
        DART_CONNECT_TIMEOUT,
        DART_CORP_CODES_PATH,
        DART_READ_TIMEOUT,
        _load_dart_corp_code_map,
        _parse_dart_amount,
        _write_json_atomic,
    )
except Exception:
    DART_CORP_CODES_PATH = os.path.join(DATA_DIR, "dart_corp_codes.json")
    DART_CONNECT_TIMEOUT = 3
    DART_READ_TIMEOUT = 5
    _load_dart_corp_code_map = None

    def _parse_dart_amount(val_str):
        if val_str is None:
            return None
        cleaned = str(val_str).strip().replace(",", "")
        if not cleaned or cleaned in ("-", "N/A"):
            return None
        try:
            v = float(cleaned)
            return v if math.isfinite(v) else None
        except Exception:
            return None

    def _write_json_atomic(path, payload):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp_path = f"{path}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp_path, path)


OUTPUT_PATH = os.path.join(DATA_DIR, "dart_events_snapshots.json")
KRX_UNIVERSE_PATH = os.path.join(DATA_DIR, "krx_universe_index.json")
DRIVER_MAP_PATH = os.path.join(DATA_DIR, "driver_map.json")
FLOW_REPORT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")

KST = timezone(timedelta(hours=9))
LOOKBACK_DAYS_DEFAULT = 90
MATERIAL_IMPACT_THRESHOLD_PCT = 0.5
DART_TOTAL_BUDGET_SEC = float(os.environ.get("DART_EVENTS_BUDGET_SEC", "45.0"))

# 보고서명 분류 규칙
_WITHDRAW_RE = re.compile(r"철회|취소", re.IGNORECASE)
_SHARE_CANCEL_RE = re.compile(r"주식소각\s*결정|자기주식\s*취득\s*및\s*소각\s*결정|자기주식\s*소각", re.IGNORECASE)
_RIGHTS_ISSUE_RE = re.compile(r"유상증자\s*결정", re.IGNORECASE)
_CB_BW_ISSUE_RE = re.compile(
    r"전환사채권\s*발행\s*결정|신주인수권부사채권\s*발행\s*결정|교환사채권\s*발행\s*결정",
    re.IGNORECASE,
)


def _now_kst() -> datetime:
    return datetime.now(KST)


def _now_kst_str() -> str:
    return _now_kst().strftime("%Y-%m-%d %H:%M KST")


def _today_kst_str() -> str:
    return _now_kst().strftime("%Y-%m-%d")


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _load_json(path: str, default=None):
    if not path or not os.path.exists(path):
        return default if default is not None else {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default if default is not None else {}


def _fmt_rcept_dt(raw: str) -> str | None:
    s = re.sub(r"[^0-9]", "", str(raw or ""))
    if len(s) >= 8:
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return str(raw).strip() or None


def classify_report_type(report_nm: str) -> str | None:
    """공시 보고서명에서 대상 이벤트 유형(SHARE_CANCEL / RIGHTS_ISSUE / CB_BW_ISSUE) 분류."""
    title = str(report_nm or "").strip()
    if not title or _WITHDRAW_RE.search(title):
        return None
    if _SHARE_CANCEL_RE.search(title):
        return "SHARE_CANCEL"
    if _RIGHTS_ISSUE_RE.search(title):
        return "RIGHTS_ISSUE"
    if _CB_BW_ISSUE_RE.search(title):
        return "CB_BW_ISSUE"
    return None


def evaluate_ticker_events(
    ticker: str,
    name: str,
    raw_events: list[dict],
    total_shares: int | float | None,
    as_of_date: str | None = None,
    source: str = "OPENDART_LIVE",
    stale_fallback: bool = False,
    total_shares_source: str | None = None,
) -> dict:
    """
    단일 종목의 공시 이벤트 목록을 노이즈 필터(|impact_pct| >= 0.5%) 및
    기취득 자기주식 여부(is_existing_treasury) 기준으로 정규화·집계한다.
    (인메모리 단위 테스트에서 직접 호출 가능한 순수 함수)
    """
    tk = _pad_ticker(ticker)
    as_of = as_of_date or _today_kst_str()
    tot_sh = float(total_shares) if (total_shares is not None and float(total_shares) > 0) else None

    material_events: list[dict] = []
    ignored_noise_count = 0
    dilution_sum = 0.0
    cancel_sum = 0.0
    new_buyback_cancel_sum = 0.0
    existing_treasury_cancel_sum = 0.0
    seen_rcept: set[tuple[str, str]] = set()

    for ev in raw_events or []:
        if not isinstance(ev, dict):
            continue
        ev_type = ev.get("event_type") or classify_report_type(ev.get("report_nm") or "")
        if ev_type not in ("SHARE_CANCEL", "RIGHTS_ISSUE", "CB_BW_ISSUE"):
            continue

        rcept_no = str(ev.get("rcept_no") or "").strip()
        dedup_key = (rcept_no, ev_type)
        if rcept_no and dedup_key in seen_rcept:
            continue
        if rcept_no:
            seen_rcept.add(dedup_key)

        raw_shares = _parse_dart_amount(ev.get("shares"))
        shares_int = int(round(raw_shares)) if (raw_shares is not None and raw_shares > 0) else None

        # 비율 직접 전달된 경우(테스트/상세 응답) 또는 shares / total_shares 계산
        explicit_pct = _parse_dart_amount(ev.get("impact_pct"))
        abs_pct: float | None = None
        if shares_int is not None and tot_sh is not None and tot_sh > 0:
            abs_pct = round((shares_int / tot_sh) * 100.0, 4)
        elif explicit_pct is not None and abs(explicit_pct) > 0:
            abs_pct = round(abs(explicit_pct), 4)

        if abs_pct is None:
            ignored_noise_count += 1
            continue

        is_material = abs_pct >= MATERIAL_IMPACT_THRESHOLD_PCT
        signed_pct = -abs_pct if ev_type == "SHARE_CANCEL" else abs_pct

        is_existing_treasury: bool | None = None
        if ev_type == "SHARE_CANCEL":
            raw_et = ev.get("is_existing_treasury")
            if isinstance(raw_et, bool):
                is_existing_treasury = raw_et

        if not is_material:
            ignored_noise_count += 1
            continue

        material_events.append(
            {
                "rcept_dt": _fmt_rcept_dt(ev.get("rcept_dt") or ""),
                "event_type": ev_type,
                "report_nm": str(ev.get("report_nm") or "").strip(),
                "shares": shares_int,
                "impact_pct": round(signed_pct, 2),
                "abs_impact_pct": round(abs_pct, 2),
                "is_existing_treasury": is_existing_treasury,
                "material": True,
                "rcept_no": rcept_no or None,
            }
        )

        if ev_type in ("RIGHTS_ISSUE", "CB_BW_ISSUE"):
            dilution_sum += abs_pct
        elif ev_type == "SHARE_CANCEL":
            cancel_sum += abs_pct
            if is_existing_treasury is False:
                new_buyback_cancel_sum += abs_pct
            elif is_existing_treasury is True:
                existing_treasury_cancel_sum += abs_pct

    cb_bw_dilution_pct = round(dilution_sum, 2) if dilution_sum > 0 else None
    share_cancel_pct = round(cancel_sum, 2) if cancel_sum > 0 else None
    new_buyback_cancel_pct = round(new_buyback_cancel_sum, 2) if new_buyback_cancel_sum > 0 else None
    existing_treasury_cancel_pct = round(existing_treasury_cancel_sum, 2) if existing_treasury_cancel_sum > 0 else None

    if cb_bw_dilution_pct is not None or share_cancel_pct is not None:
        net_share_change_pct: float | None = round((cb_bw_dilution_pct or 0.0) - (share_cancel_pct or 0.0), 2)
    else:
        net_share_change_pct = 0.0

    return {
        "ticker": tk,
        "name": str(name or tk).strip(),
        "total_shares": int(round(tot_sh)) if tot_sh is not None else None,
        "total_shares_source": total_shares_source,
        "cb_bw_dilution_pct": cb_bw_dilution_pct,
        "share_cancel_pct": share_cancel_pct,
        "new_buyback_cancel_pct": new_buyback_cancel_pct,
        "existing_treasury_cancel_pct": existing_treasury_cancel_pct,
        "net_share_change_pct": net_share_change_pct,
        "material_events": material_events,
        "ignored_noise_count": ignored_noise_count,
        "as_of_date": as_of,
        "source": source,
        "stale_fallback": bool(stale_fallback),
    }


def _build_local_total_shares_map() -> tuple[dict[str, int], dict[str, str]]:
    """data/krx_universe_index.json의 시가총액(억) / 현재가로 발행주식수 추정 맵 구축."""
    uni = _load_json(KRX_UNIVERSE_PATH, {})
    shares_map: dict[str, int] = {}
    name_map: dict[str, str] = dict(DEFAULT_PORTFOLIO_LABELS)
    for row in uni.get("stocks") or []:
        if not isinstance(row, dict):
            continue
        tk = _pad_ticker(row.get("ticker") or "")
        if not tk:
            continue
        if row.get("name"):
            name_map[tk] = str(row["name"]).strip()
        mcap_eok = _parse_dart_amount(row.get("market_cap_eok"))
        price = _parse_dart_amount(row.get("current_price") or row.get("price"))
        if mcap_eok and mcap_eok > 0 and price and price > 0:
            est_shares = int(round((mcap_eok * 1e8) / price))
            if est_shares > 0:
                shares_map[tk] = est_shares
    return shares_map, name_map


def _collect_target_tickers(max_tickers: int = 25) -> list[str]:
    """DEFAULT_PORTFOLIO_TICKERS + 추적 종목(flow_agent_latest / driver_map) 중복 제거 수집."""
    ordered: list[str] = []
    seen: set[str] = set()

    def _add(raw_tk: str):
        tk = _pad_ticker(raw_tk)
        if not tk or tk in seen or len(tk) != 6 or not tk.isdigit():
            return
        seen.add(tk)
        ordered.append(tk)

    for tk in DEFAULT_PORTFOLIO_TICKERS:
        _add(tk)

    flow_doc = _load_json(FLOW_REPORT_PATH, {})
    for row in flow_doc.get("all_tracked_flow_signals") or []:
        if isinstance(row, dict) and row.get("ticker"):
            _add(row["ticker"])

    drv_doc = _load_json(DRIVER_MAP_PATH, {})
    for drv in drv_doc.get("drivers") or []:
        for role_list in (drv.get("leaders") or [], drv.get("derivatives") or []):
            for item in role_list:
                if isinstance(item, dict) and item.get("ticker"):
                    _add(item["ticker"])

    return ordered[: max(len(DEFAULT_PORTFOLIO_TICKERS), int(max_tickers))]


def _fetch_dart_total_shares(session, api_key: str, corp_code: str) -> int | None:
    """OpenDART stockTotqySttus.json에서 발행주식총수(istc_totqy) 조회 (실패 시 None)."""
    cur_year = _now_kst().year
    for bsns_year in (cur_year, cur_year - 1, cur_year - 2):
        for reprt_code in ("11011", "11014", "11012", "11013"):
            try:
                res = session.get(
                    "https://opendart.fss.or.kr/api/stockTotqySttus.json",
                    params={
                        "crtfc_key": api_key,
                        "corp_code": corp_code,
                        "bsns_year": str(bsns_year),
                        "reprt_code": reprt_code,
                    },
                    timeout=(DART_CONNECT_TIMEOUT, DART_READ_TIMEOUT),
                )
                if res.status_code != 200:
                    continue
                payload = res.json()
                if payload.get("status") != "000":
                    continue
                rows = payload.get("list") or []
                for row in rows:
                    se = str(row.get("se") or "")
                    if "보통주" in se or "합계" in se:
                        v = _parse_dart_amount(row.get("istc_totqy"))
                        if v and v > 0:
                            return int(round(v))
            except Exception:
                continue
    return None


def _parse_share_cancel_document_xml(xml_text: str, report_nm: str = "") -> tuple[int | None, bool | None]:
    """
    주식소각결정 공시 본문 XML/텍스트에서 소각 주식수 및 기취득 자기주식 여부를 파싱한다.
    """
    plain = re.sub(r"<[^>]+>", " ", str(xml_text or ""))
    plain = re.sub(r"\s+", " ", plain)

    shares: int | None = None
    patterns = [
        r"소각할\s*주식의\s*종류와\s*수[^0-9]{0,40}보통주식\s*\(?주\)?\s*([0-9,]{1,15})",
        r"소각할\s*주식\s*수[^0-9]{0,30}([0-9,]{1,15})",
        r"보통주식\s*\(?주\)?\s*([0-9,]{1,15})\s*종류주식",
    ]
    for pat in patterns:
        m = re.search(pat, plain)
        if m:
            v = _parse_dart_amount(m.group(1))
            if v and v > 0:
                shares = int(round(v))
                break

    # 기취득 자기주식 소각 vs 신규 취득 후 소각 판별
    is_existing_treasury: bool | None = None
    if re.search(r"기취득\s*자기주식|이미\s*취득한\s*자기주식|보유\s*중인\s*자기주식|배당가능이익\s*범위\s*내\s*기취득", plain):
        is_existing_treasury = True
    elif re.search(r"취득\s*예정|취득\s*후\s*소각|장내\s*매수\s*후\s*소각|신규\s*취득", plain) or "취득및소각" in re.sub(r"\s+", "", report_nm):
        is_existing_treasury = False

    return shares, is_existing_treasury


def _fetch_share_cancel_details(session, api_key: str, rcept_no: str, report_nm: str) -> tuple[int | None, bool | None]:
    """OpenDART document.xml ZIP에서 주식소각결정 주식수·기취득 여부 파싱 (짧은 타임아웃)."""
    if not rcept_no:
        return None, None
    try:
        res = session.get(
            "https://opendart.fss.or.kr/api/document.xml",
            params={"crtfc_key": api_key, "rcept_no": rcept_no},
            timeout=(DART_CONNECT_TIMEOUT, DART_READ_TIMEOUT),
        )
        if res.status_code != 200 or not res.content:
            return None, None
        with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
            xml_names = [n for n in zf.namelist() if n.lower().endswith(".xml")]
            if not xml_names:
                return None, None
            raw_bytes = zf.read(xml_names[0])
            text = raw_bytes.decode("utf-8", errors="ignore")
            if not text.strip():
                text = raw_bytes.decode("cp949", errors="ignore")
            return _parse_share_cancel_document_xml(text, report_nm=report_nm)
    except Exception:
        return None, None


def _fetch_major_issue_shares_map(session, api_key: str, corp_code: str, bgn_de: str, end_de: str) -> dict[str, int]:
    """
    OpenDART 주요사항보고서 JSON API(piicDecsn, cvbdIsDecsn, bdwtIsDecsn, exbdIsDecsn)에서
    rcept_no별 발행/전환/행사 예정 주식수를 정형 조회한다.
    """
    shares_by_rcept: dict[str, int] = {}
    endpoints = (
        ("https://opendart.fss.or.kr/api/piicDecsn.json", ("nstk_ostk_cnt", "nstk_estk_cnt"), None, None),
        ("https://opendart.fss.or.kr/api/cvbdIsDecsn.json", ("cv_stk_cnt",), "bd_fta", "cv_prc"),
        ("https://opendart.fss.or.kr/api/bdwtIsDecsn.json", ("ex_stk_cnt",), "bd_fta", "ex_prc"),
        ("https://opendart.fss.or.kr/api/exbdIsDecsn.json", ("ex_stk_cnt",), "bd_fta", "ex_prc"),
    )
    for url, cnt_fields, amt_field, prc_field in endpoints:
        try:
            res = session.get(
                url,
                params={
                    "crtfc_key": api_key,
                    "corp_code": corp_code,
                    "bgn_de": bgn_de,
                    "end_de": end_de,
                },
                timeout=(DART_CONNECT_TIMEOUT, DART_READ_TIMEOUT),
            )
            if res.status_code != 200:
                continue
            payload = res.json()
            if payload.get("status") != "000":
                continue
            for row in payload.get("list") or []:
                if not isinstance(row, dict):
                    continue
                rno = str(row.get("rcept_no") or "").strip()
                if not rno:
                    continue
                total_cnt = 0.0
                for fld in cnt_fields:
                    v = _parse_dart_amount(row.get(fld))
                    if v and v > 0:
                        total_cnt += v
                if total_cnt <= 0 and amt_field and prc_field:
                    amt = _parse_dart_amount(row.get(amt_field))
                    prc = _parse_dart_amount(row.get(prc_field))
                    if amt and amt > 0 and prc and prc > 0:
                        total_cnt = amt / prc
                if total_cnt > 0:
                    shares_by_rcept[rno] = int(round(total_cnt))
        except Exception:
            continue
    return shares_by_rcept


def _load_corp_codes_safely(session, api_key: str, target_tickers: list[str]) -> dict[str, str]:
    """
    기존 data/dart_corp_codes.json 로컬 캐시 최우선 사용.
    - update_daily_radar._load_dart_corp_code_map 재사용 (import 불가 시 직접 JSON 로드 폴백)
    - 대상 종목 중 미매핑 종목이 많고 api_key가 있으면 corpCode.xml ZIP을 1회 조회해 대상 종목 매핑을 보강 저장
      (저장소 경량 유지를 위해 기존 캐시 + 대상 종목 매핑만 저장).
    """
    corp_map: dict[str, str] = {}
    if _load_dart_corp_code_map is not None:
        try:
            corp_map = dict(
                _load_dart_corp_code_map(session, api_key, simulate_offline=False, cache_path=DART_CORP_CODES_PATH)
                or {}
            )
        except Exception:
            corp_map = {}

    if not corp_map and os.path.exists(DART_CORP_CODES_PATH):
        doc = _load_json(DART_CORP_CODES_PATH, {})
        raw_codes = doc.get("codes") if isinstance(doc, dict) else None
        if isinstance(raw_codes, dict):
            corp_map = {
                _pad_ticker(k): str(v).strip()
                for k, v in raw_codes.items()
                if _pad_ticker(k) and str(v or "").strip()
            }

    # 대상 종목 중 487240(ETF) 제외 미매핑 종목이 있고 api_key가 있으면 corpCode.xml 1회 보강
    missing = [tk for tk in target_tickers if tk not in corp_map and tk != "487240"]
    if missing and api_key and session is not None:
        try:
            url = f"https://opendart.fss.or.kr/api/corpCode.xml?crtfc_key={api_key}"
            res = session.get(url, timeout=(DART_CONNECT_TIMEOUT, max(DART_READ_TIMEOUT, 10)))
            if res.status_code == 200 and res.content:
                import xml.etree.ElementTree as ET

                with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
                    xml_names = [n for n in zf.namelist() if n.lower().endswith(".xml")]
                    if xml_names:
                        root = ET.fromstring(zf.read(xml_names[0]))
                        needed = set(missing)
                        added = 0
                        for node in root.findall("list"):
                            sc = (node.findtext("stock_code") or "").strip()
                            cc = (node.findtext("corp_code") or "").strip()
                            if sc in needed and cc:
                                corp_map[sc] = cc
                                added += 1
                        if added > 0:
                            try:
                                _write_json_atomic(
                                    DART_CORP_CODES_PATH,
                                    {
                                        "schema_version": "track-radar-dart-corp-codes/1.0",
                                        "updated_at": _now_kst_str(),
                                        "ttl_days": 30,
                                        "source": "opendart-verified-cache",
                                        "codes": dict(sorted(corp_map.items())),
                                    },
                                )
                            except Exception:
                                pass
        except Exception as exc:
            print(f"⚠ [DART-EVENTS] corpCode.xml 보강 실패(기존 캐시 {len(corp_map)}건 유지): {exc}")

    return corp_map


def fetch_ticker_dart_events(
    session,
    api_key: str,
    corp_code: str,
    ticker: str,
    name: str,
    local_total_shares: int | None,
    lookback_days: int = LOOKBACK_DAYS_DEFAULT,
) -> dict | None:
    """
    단일 종목의 최근 90일 OpenDART 공시를 조회해 유의미한 주식수 변동 이벤트를 반환한다.
    - 주요사항보고서(pblntf_ty=B) + 거래소공시(pblntf_ty=I) 조회로 임원 지분공시 노이즈 누락 방지.
    - 네트워크/API 오류 시 None 반환 (호출 측에서 기존 스냅샷 보존).
    """
    now_dt = _now_kst()
    bgn_de = (now_dt - timedelta(days=int(lookback_days))).strftime("%Y%m%d")
    end_de = now_dt.strftime("%Y%m%d")

    items: list[dict] = []
    any_ok = False
    for pblntf_ty in ("B", "I"):
        try:
            res = session.get(
                "https://opendart.fss.or.kr/api/list.json",
                params={
                    "crtfc_key": api_key,
                    "corp_code": corp_code,
                    "bgn_de": bgn_de,
                    "end_de": end_de,
                    "pblntf_ty": pblntf_ty,
                    "page_count": 100,
                },
                timeout=(DART_CONNECT_TIMEOUT, DART_READ_TIMEOUT),
            )
            if res.status_code != 200:
                continue
            payload = res.json()
            if not isinstance(payload, dict):
                continue
            dart_status = str(payload.get("status") or "")
            if dart_status == "013":
                any_ok = True
                continue
            if dart_status == "000":
                any_ok = True
                items.extend([it for it in (payload.get("list") or []) if isinstance(it, dict)])
        except Exception:
            continue

    if not any_ok:
        return None
    matched_filings: list[dict] = []
    for it in items:
        if not isinstance(it, dict):
            continue
        rnm = str(it.get("report_nm") or "").strip()
        ev_type = classify_report_type(rnm)
        if ev_type:
            matched_filings.append(
                {
                    "event_type": ev_type,
                    "report_nm": rnm,
                    "rcept_dt": it.get("rcept_dt"),
                    "rcept_no": str(it.get("rcept_no") or "").strip(),
                }
            )

    if not matched_filings:
        return evaluate_ticker_events(
            ticker=ticker,
            name=name,
            raw_events=[],
            total_shares=local_total_shares,
            as_of_date=_today_kst_str(),
            source="OPENDART_LIVE",
            stale_fallback=False,
            total_shares_source="krx_universe_index" if local_total_shares else None,
        )

    # 발행주식총수: DART stockTotqySttus 우선 -> 로컬 KRX 시총/현재가 폴백
    dart_shares = _fetch_dart_total_shares(session, api_key, corp_code)
    tot_shares = dart_shares or local_total_shares
    tot_src = "opendart_stockTotqySttus" if dart_shares else ("krx_universe_index" if local_total_shares else None)

    has_dilution_filing = any(f["event_type"] in ("RIGHTS_ISSUE", "CB_BW_ISSUE") for f in matched_filings)
    major_shares_map = (
        _fetch_major_issue_shares_map(session, api_key, corp_code, bgn_de, end_de)
        if has_dilution_filing
        else {}
    )

    raw_events: list[dict] = []
    for fl in matched_filings:
        ev_type = fl["event_type"]
        rno = fl["rcept_no"]
        rnm = fl["report_nm"]
        shares_val = None
        is_existing_treasury = None

        if ev_type in ("RIGHTS_ISSUE", "CB_BW_ISSUE"):
            shares_val = major_shares_map.get(rno)
        elif ev_type == "SHARE_CANCEL":
            shares_val, is_existing_treasury = _fetch_share_cancel_details(session, api_key, rno, rnm)

        raw_events.append(
            {
                "rcept_dt": fl["rcept_dt"],
                "rcept_no": rno,
                "report_nm": rnm,
                "event_type": ev_type,
                "shares": shares_val,
                "is_existing_treasury": is_existing_treasury,
            }
        )

    return evaluate_ticker_events(
        ticker=ticker,
        name=name,
        raw_events=raw_events,
        total_shares=tot_shares,
        as_of_date=_today_kst_str(),
        source="OPENDART_LIVE",
        stale_fallback=False,
        total_shares_source=tot_src,
    )


def sync_dart_events(
    tickers: list[str] | None = None,
    lookback_days: int = LOOKBACK_DAYS_DEFAULT,
    output_path: str = OUTPUT_PATH,
    simulate_offline: bool = False,
    dry_run: bool = False,
    max_tickers: int = 25,
) -> dict:
    """
    DART 공시 이벤트 스냅샷(data/dart_events_snapshots.json) 동기화 메인 함수.
    - API 키 미설정 / 오프라인 / dry_run 시 기존 유효 스냅샷을 보존하고 안전 종료한다.
    """
    prev_doc = _load_json(output_path, {})
    prev_tickers_map = prev_doc.get("tickers") if isinstance(prev_doc.get("tickers"), dict) else {}
    target_tickers = [_pad_ticker(t) for t in (tickers or _collect_target_tickers(max_tickers=max_tickers)) if _pad_ticker(t)]
    local_shares_map, name_map = _build_local_total_shares_map()

    api_key = os.environ.get("DART_API_KEY", "").strip()
    today_str = _today_kst_str()

    # 오프라인 / dry_run / API 키 미설정 안전 폴백
    skip_reason = None
    if dry_run:
        skip_reason = "DRY_RUN_SKIPPED"
    elif simulate_offline:
        skip_reason = "OFFLINE_SKIPPED"
    elif not api_key:
        skip_reason = "NO_API_KEY"
    elif requests is None:
        skip_reason = "REQUESTS_UNAVAILABLE"

    if skip_reason:
        print(f"⚠ [DART-EVENTS] {skip_reason} — 외부 조회 생략, 기존 스냅샷 보존({len(prev_tickers_map)}종목)")
        if prev_tickers_map:
            # 기존 유효 스냅샷이 있으면 내용을 훼손하지 않고 그대로 반환 (파일 미오염)
            return {
                "status": "PRESERVED_EXISTING",
                "reason": skip_reason,
                "output_path": output_path,
                "ticker_count": len(prev_tickers_map),
                "stale_fallback": True,
            }
        # 최초 실행으로 기존 파일이 없는 경우에만 null 기반 안전 빈 스냅샷 생성
        empty_tickers = {}
        for tk in target_tickers:
            empty_tickers[tk] = {
                "ticker": tk,
                "name": name_map.get(tk, tk),
                "total_shares": local_shares_map.get(tk),
                "total_shares_source": "krx_universe_index" if local_shares_map.get(tk) else None,
                "cb_bw_dilution_pct": None,
                "share_cancel_pct": None,
                "new_buyback_cancel_pct": None,
                "existing_treasury_cancel_pct": None,
                "net_share_change_pct": None,
                "material_events": [],
                "ignored_noise_count": 0,
                "as_of_date": today_str,
                "source": skip_reason,
                "stale_fallback": True,
            }
        payload = {
            "schema_version": "track-radar-dart-events/1.0",
            "generated_at": _now_kst_str(),
            "as_of_date": today_str,
            "lookback_days": int(lookback_days),
            "material_threshold_pct": MATERIAL_IMPACT_THRESHOLD_PCT,
            "source": skip_reason,
            "stale_fallback": True,
            "summary": {
                "target_count": len(target_tickers),
                "live_succeeded": 0,
                "fallback_preserved": len(target_tickers),
                "material_event_tickers": 0,
                "ignored_noise_total": 0,
            },
            "tickers": empty_tickers,
        }
        _write_json_atomic(output_path, payload)
        return payload

    session = requests.Session()
    corp_map = _load_corp_codes_safely(session, api_key, target_tickers)

    started = time.monotonic()
    next_tickers: dict[str, dict] = {}
    live_ok = 0
    preserved_cnt = 0
    material_tickers = 0
    noise_total = 0

    for tk in target_tickers:
        nm = name_map.get(tk, tk)
        prev_row = prev_tickers_map.get(tk) if isinstance(prev_tickers_map.get(tk), dict) else None

        if (time.monotonic() - started) > DART_TOTAL_BUDGET_SEC:
            print(f"⚠ [DART-EVENTS] 전체 시간 상한({DART_TOTAL_BUDGET_SEC}s) 도달 — {tk} 이후 기존 스냅샷 보존")
            if prev_row:
                next_tickers[tk] = {**prev_row, "stale_fallback": True}
            else:
                next_tickers[tk] = {
                    "ticker": tk,
                    "name": nm,
                    "total_shares": local_shares_map.get(tk),
                    "total_shares_source": "krx_universe_index" if local_shares_map.get(tk) else None,
                    "cb_bw_dilution_pct": None,
                    "share_cancel_pct": None,
                    "new_buyback_cancel_pct": None,
                    "existing_treasury_cancel_pct": None,
                    "net_share_change_pct": None,
                    "material_events": [],
                    "ignored_noise_count": 0,
                    "as_of_date": today_str,
                    "source": "BUDGET_EXCEEDED",
                    "stale_fallback": True,
                }
            preserved_cnt += 1
            continue

        corp_code = corp_map.get(tk)
        if not corp_code:
            # ETF(예: 487240) 등 DART 법인코드 미대상 종목은 안전 null 기록
            next_tickers[tk] = {
                "ticker": tk,
                "name": nm,
                "total_shares": local_shares_map.get(tk),
                "total_shares_source": "krx_universe_index" if local_shares_map.get(tk) else None,
                "cb_bw_dilution_pct": None,
                "share_cancel_pct": None,
                "new_buyback_cancel_pct": None,
                "existing_treasury_cancel_pct": None,
                "net_share_change_pct": None,
                "material_events": [],
                "ignored_noise_count": 0,
                "as_of_date": today_str,
                "source": "CORP_CODE_NOT_FOUND",
                "stale_fallback": False,
            }
            continue

        fetched = None
        try:
            fetched = fetch_ticker_dart_events(
                session=session,
                api_key=api_key,
                corp_code=corp_code,
                ticker=tk,
                name=nm,
                local_total_shares=local_shares_map.get(tk),
                lookback_days=lookback_days,
            )
        except Exception as exc:
            print(f"⚠ [DART-EVENTS] {tk}({nm}) 공시 조회 예외: {exc}")
            fetched = None

        if fetched is not None:
            next_tickers[tk] = fetched
            live_ok += 1
            if fetched.get("material_events"):
                material_tickers += 1
            noise_total += int(fetched.get("ignored_noise_count") or 0)
        elif prev_row:
            next_tickers[tk] = {**prev_row, "stale_fallback": True}
            preserved_cnt += 1
        else:
            next_tickers[tk] = {
                "ticker": tk,
                "name": nm,
                "total_shares": local_shares_map.get(tk),
                "total_shares_source": "krx_universe_index" if local_shares_map.get(tk) else None,
                "cb_bw_dilution_pct": None,
                "share_cancel_pct": None,
                "new_buyback_cancel_pct": None,
                "existing_treasury_cancel_pct": None,
                "net_share_change_pct": None,
                "material_events": [],
                "ignored_noise_count": 0,
                "as_of_date": today_str,
                "source": "API_ERROR",
                "stale_fallback": True,
            }
            preserved_cnt += 1

    # 전체 실패 시 기존 유효 스냅샷을 덮어쓰지 않고 보존
    if live_ok == 0 and prev_tickers_map:
        print(f"⚠ [DART-EVENTS] 전체 DART 조회 실패 — 기존 스냅샷 보존({len(prev_tickers_map)}종목)")
        return {
            "status": "PRESERVED_EXISTING",
            "reason": "ALL_FAILED",
            "output_path": output_path,
            "ticker_count": len(prev_tickers_map),
            "stale_fallback": True,
        }

    payload = {
        "schema_version": "track-radar-dart-events/1.0",
        "generated_at": _now_kst_str(),
        "as_of_date": today_str,
        "lookback_days": int(lookback_days),
        "material_threshold_pct": MATERIAL_IMPACT_THRESHOLD_PCT,
        "source": "OPENDART_LIVE" if live_ok > 0 else "FALLBACK",
        "stale_fallback": live_ok == 0,
        "summary": {
            "target_count": len(target_tickers),
            "live_succeeded": live_ok,
            "fallback_preserved": preserved_cnt,
            "material_event_tickers": material_tickers,
            "ignored_noise_total": noise_total,
        },
        "tickers": next_tickers,
    }
    _write_json_atomic(output_path, payload)
    return payload


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="DART 공시 이벤트 감지기 (주식소각·유상증자·CB/BW)")
    parser.add_argument("--lookback-days", type=int, default=LOOKBACK_DAYS_DEFAULT, help="공시 조회 기간(일, 기본 90)")
    parser.add_argument("--max-tickers", type=int, default=25, help="최대 조회 종목 수")
    parser.add_argument("--tickers", type=str, default="", help="쉼표 구분 대상 종목코드 지정")
    parser.add_argument("--dry-run", action="store_true", help="외부 DART 조회 생략 및 기존 스냅샷 보존")
    parser.add_argument("--simulate-offline", action="store_true", help="오프라인 폴백 시뮬레이션")
    args = parser.parse_args(argv)

    custom_tickers = [t.strip() for t in args.tickers.split(",") if t.strip()] if args.tickers else None
    try:
        res = sync_dart_events(
            tickers=custom_tickers,
            lookback_days=args.lookback_days,
            simulate_offline=args.simulate_offline,
            dry_run=args.dry_run,
            max_tickers=args.max_tickers,
        )
        print(
            json.dumps(
                {
                    "status": res.get("status", "OK"),
                    "source": res.get("source"),
                    "stale_fallback": res.get("stale_fallback"),
                    "summary": res.get("summary") or {"ticker_count": res.get("ticker_count")},
                    "output_path": OUTPUT_PATH,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    except Exception as exc:
        print(f"⚠ [DART-EVENTS] 예기치 않은 오류 발생(안전 종료 exit 0): {exc}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
