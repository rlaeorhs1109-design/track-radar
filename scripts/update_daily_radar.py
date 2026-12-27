"""
추적 레이더(Track Radar) Step 3 일간 자동 갱신 파이프라인 (scripts/update_daily_radar.py)

역할:
1) scripts/valuation_engine.py의 하드필터(evaluate_hard_filter), 3대 적정주가(compute_stock_models),
   3년 AI 자가학습(learn_stock_valuation_profile), 미래체력(compute_rerating_score) 로직을 재사용(중복 수식 없음).
2) data/valuation_data.json 갱신:
   - 관심종목(data/watchlist.json) + 드라이버 대장주/파생주(data/driver_map.json) + 섹터 TOP 10 스캔
   - 종가, 등락률, 3대 적정주가 입력값/결과, 하드필터(safety_pass, exclusion_reasons),
     폴백 단계(KR_1_CONSENSUS / KR_2_SNAPSHOT / KR_3_FALLBACK), updated_at 기록
3) data/driver_signals.json 갱신:
   - data/driver_map.json 기준 6개 드라이버별 신호 강도, 외인·기관 수급 요약, 근거 스냅샷,
     하드필터 통과 종목 기반 대장주 TOP 3 및 파생주 매칭 결과, updated_at 기록
4) 장애 격리 & 직전 스냅샷 보존:
   - 종목별·드라이버별 try/except 격리 (1건 실패로 전체 배치 중단 금지)
   - 유효 데이터 부족 시 기존 파일 스냅샷 보존 + stale_fallback: true 메타데이터만 기록

실행 예시:
  python scripts/update_daily_radar.py
  python scripts/update_daily_radar.py --skip-scan
  python scripts/update_daily_radar.py --simulate-offline --dry-run
"""

import argparse
import io
import json
import math
import os
import re
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timedelta

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(SCRIPT_DIR)
AGENTS_DIR = os.path.join(ROOT_DIR, "agents")
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)
if AGENTS_DIR not in sys.path:
    sys.path.insert(0, AGENTS_DIR)

import valuation_engine as ve
try:
    import classification_tree as ctree
except Exception:
    ctree = None


HTTP_TIMEOUT = int(os.environ.get("RADAR_HTTP_TIMEOUT", "10"))
UNCONFIRMED_MSG = "공시/컨센서스 미확인 (선행 EPS·목표 PER 입력 권장)"

CONSENSUS_CACHE_TTL_DAYS = 7


def get_rolling_estimate_years(ref_dt=None):
    """
    KST 기준일 기반 롤링 추정 연도 계산.
    - base_year = 현재 KST 연도(Y)
    - raw_years = (Y, Y+1, Y+2)
    - estimate_keys = (f"{Y}E", f"{Y+1}E", f"{Y+2}E")
    - preferred_order = (f"{Y+1}E", f"{Y+2}E", f"{Y}E")  # FY+1E 우선, 없으면 FY+2E, 마지막 FY0E 폴백
    """
    dt = ref_dt if isinstance(ref_dt, datetime) else datetime.now(ve.KST)
    base_year = int(dt.year)
    y0, y1, y2 = base_year, base_year + 1, base_year + 2
    k0, k1, k2 = f"{y0}E", f"{y1}E", f"{y2}E"
    return {
        "base_year": base_year,
        "raw_years": (str(y0), str(y1), str(y2)),
        "estimate_keys": (k0, k1, k2),
        "fy0": k0,
        "fy1": k1,
        "fy2": k2,
        "primary_keys": (k1, k2),
        "preferred_order": (k1, k2, k0),
    }


def _parse_kst_timestamp(raw):
    s = str(raw or "").strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d %H:%M KST", "%Y-%m-%d %H:%M:%S KST", "%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(s, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=ve.KST)
            return dt.astimezone(ve.KST)
        except Exception:
            continue
    m = re.match(r"^(\d{4}-\d{2}-\d{2})", s)
    if m:
        try:
            return datetime.strptime(m.group(1), "%Y-%m-%d").replace(tzinfo=ve.KST)
        except Exception:
            return None
    return None


def check_consensus_cache_freshness(cache_doc, ttl_days=CONSENSUS_CACHE_TTL_DAYS, ref_dt=None):
    """
    연간 재무·컨센서스 캐시(data/consensus_cache.json)의 기준연도 롤오버 및 TTL 만료 점검.
    - 기준연도 변경 또는 TTL 초과 시 is_stale=True, needs_refresh=True 반환
    """
    now_dt = ref_dt if isinstance(ref_dt, datetime) else datetime.now(ve.KST)
    ry = get_rolling_estimate_years(now_dt)
    expires_at_new = (now_dt + timedelta(days=int(ttl_days))).strftime("%Y-%m-%d %H:%M KST")

    if not isinstance(cache_doc, dict) or not cache_doc.get("tickers"):
        return {
            "status": "MISSING",
            "is_stale": True,
            "needs_refresh": True,
            "stale_reason": "기존 컨센서스 캐시 없음 — 신규 수집 필요",
            "base_year": ry["base_year"],
            "cache_base_year": None,
            "rolling_estimate_years": list(ry["estimate_keys"]),
            "ttl_days": int(ttl_days),
            "age_days": None,
            "expires_at": expires_at_new,
        }

    updated_dt = _parse_kst_timestamp(cache_doc.get("updated_at"))
    cache_base_year = cache_doc.get("base_year")
    if cache_base_year is None and updated_dt is not None:
        cache_base_year = int(updated_dt.year)
    elif cache_base_year is not None:
        try:
            cache_base_year = int(cache_base_year)
        except Exception:
            cache_base_year = updated_dt.year if updated_dt else None

    age_days = round((now_dt - updated_dt).total_seconds() / 86400.0, 2) if updated_dt else None
    expires_at = (
        (updated_dt + timedelta(days=int(ttl_days))).strftime("%Y-%m-%d %H:%M KST")
        if updated_dt
        else expires_at_new
    )

    if cache_base_year is not None and cache_base_year < ry["base_year"]:
        return {
            "status": "STALE_YEAR_ROLLOVER",
            "is_stale": True,
            "needs_refresh": True,
            "stale_reason": f"연도 롤오버 감지(캐시 {cache_base_year} → 현재 {ry['base_year']} KST) — 연간 컨센서스 재수집 필요",
            "base_year": ry["base_year"],
            "cache_base_year": cache_base_year,
            "rolling_estimate_years": list(ry["estimate_keys"]),
            "ttl_days": int(ttl_days),
            "age_days": age_days,
            "expires_at": expires_at,
        }

    if age_days is None or age_days > float(ttl_days):
        return {
            "status": "STALE_TTL_EXCEEDED",
            "is_stale": True,
            "needs_refresh": True,
            "stale_reason": (
                f"컨센서스 캐시 TTL 초과({age_days:.1f}일 > {ttl_days}일)"
                if age_days is not None
                else "컨센서스 캐시 갱신시각 누락 — 재수집 필요"
            ),
            "base_year": ry["base_year"],
            "cache_base_year": cache_base_year,
            "rolling_estimate_years": list(ry["estimate_keys"]),
            "ttl_days": int(ttl_days),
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
        "rolling_estimate_years": list(ry["estimate_keys"]),
        "ttl_days": int(ttl_days),
        "age_days": age_days,
        "expires_at": expires_at,
    }


def _build_consensus_cache_seed_tickers(ref_dt=None):
    """주요/조회 대상 컨센서스 캐시 기본 시드 (KST 롤링 연도 키 자동 바인딩)."""
    ry = get_rolling_estimate_years(ref_dt)
    return {
        "347700": {
            "ticker": "347700",
            "name": "스피어",
            "sector": "우주항공·특수합금",
            "price": 27000,
            "eps": 1650,
            "bps": 8200,
            "per": 16.4,
            "roe": 20.1,
            "target_per": 20.0,
            "estimates": {
                ry["fy0"]: {"eps": 211, "bps": 7200, "per": 128.0, "roe": 2.9},
                ry["fy1"]: {"eps": 1650, "bps": 8200, "per": 16.4, "roe": 20.1},
                ry["fy2"]: {"eps": 2150, "bps": 9800, "per": 12.6, "roe": 21.9},
            },
            "forward_estimate_year": ry["fy1"],
            "forward_eps": 1650,
            "forward_per": 16.4,
            "forward_roe": 20.1,
            "forward_basis": "CONSENSUS",
            "revision_trend": "UP",
            "valuation_source": "NAVER_CONSENSUS",
        }
    }


CONSENSUS_CACHE_SEED_TICKERS = _build_consensus_cache_seed_tickers()


def _pick_preferred_forward_estimate(estimates, price=None, ref_dt=None):
    """
    KST 기준 롤링 연도별 추정치(FY0E/FY+1E/FY+2E) 중 FY0E 대신 FY+1E 우선(없으면 FY+2E)으로 선행값 선택.
    FY+1E/FY+2E 모두 유효한 EPS가 없을 때만 FY0E 폴백 허용.
    """
    ry = get_rolling_estimate_years(ref_dt)
    preferred_order = ry["preferred_order"]
    est = estimates if isinstance(estimates, dict) else {}
    chosen_year = None
    chosen_row = {}
    for yk in preferred_order:
        row = est.get(yk)
        if isinstance(row, dict) and isinstance(row.get("eps"), (int, float)) and float(row["eps"]) > 0:
            chosen_year = yk
            chosen_row = row
            break

    if not chosen_year:
        for yk in preferred_order:
            row = est.get(yk)
            if isinstance(row, dict) and any(row.get(k) is not None for k in ("eps", "bps", "per", "roe")):
                chosen_year = yk
                chosen_row = row
                break

    fwd_eps = chosen_row.get("eps") if (isinstance(chosen_row.get("eps"), (int, float)) and float(chosen_row["eps"]) > 0) else None
    fwd_bps = chosen_row.get("bps") if (isinstance(chosen_row.get("bps"), (int, float)) and float(chosen_row["bps"]) > 0) else None
    fwd_per = chosen_row.get("per") if (isinstance(chosen_row.get("per"), (int, float)) and float(chosen_row["per"]) > 0) else None
    if fwd_per is None and fwd_eps and price and float(price) > 0:
        fwd_per = round(float(price) / float(fwd_eps), 2)

    fwd_roe = chosen_row.get("roe") if isinstance(chosen_row.get("roe"), (int, float)) else None
    if fwd_roe is None:
        for yk in preferred_order:
            r = (est.get(yk) or {}).get("roe")
            if isinstance(r, (int, float)):
                fwd_roe = round(float(r), 1)
                break

    return {
        "year": chosen_year,
        "forward_eps": round(float(fwd_eps), 1) if fwd_eps is not None else None,
        "forward_bps": round(float(fwd_bps), 1) if fwd_bps is not None else None,
        "forward_per": round(float(fwd_per), 2) if fwd_per is not None else None,
        "forward_roe": round(float(fwd_roe), 1) if fwd_roe is not None else None,
    }


def _now_kst_str():
    return datetime.now(ve.KST).strftime("%Y-%m-%d %H:%M KST")


def _load_json_safe(path, default=None):
    if not path or not os.path.exists(path):
        return default
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as exc:
        print(f"[경고] 기존 JSON 읽기 실패 ({path}): {exc}")
        return default


def _write_json_atomic(path, payload):
    out_dir = os.path.dirname(os.path.abspath(path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp_path, path)


def _clamp(val, lo, hi):
    return max(lo, min(hi, val))


def _compute_smart_score(upside_pct, roe_pct, hit_rate=60.0):
    margin_score = _clamp(float(upside_pct) * 0.85, -30.0, 60.0)
    roe_bonus = _clamp((float(roe_pct) - 8.0) * 0.9, -10.0, 20.0)
    bt_bonus = _clamp((float(hit_rate) - 60.0) * 0.8, 0.0, 20.0)
    return int(round(_clamp(35.0 + margin_score + roe_bonus + bt_bonus, 5.0, 99.0)))


def _fetch_investor_flow_5d(session, ticker, simulate_offline=False):
    """
    네이버 모바일 수급 API에서 최근 5거래일 외인·기관 순매수 요약 수집.
    실패/타임아웃/빈 응답 시 None 반환(호출 측에서 안전 폴백).
    """
    if simulate_offline:
        return None
    try:
        url = f"https://m.stock.naver.com/api/stock/{ticker}/trend"
        res = session.get(url, headers=ve.HEADERS, timeout=HTTP_TIMEOUT)
        if res.status_code != 200:
            return None
        data = res.json()
        rows = data if isinstance(data, list) else data.get("datas", [])
        if not isinstance(rows, list) or not rows:
            return None

        foreign_sum = 0.0
        inst_sum = 0.0
        valid_days = 0
        for row in rows[:5]:
            if not isinstance(row, dict):
                continue
            f_val = ve._to_float(
                row.get("foreignerPureBuyQuant")
                or row.get("foreignPureBuyQuant")
                or row.get("frgnPureBuyQuant"),
                default=float("nan"),
            )
            i_val = ve._to_float(
                row.get("organPureBuyQuant")
                or row.get("institutionPureBuyQuant")
                or row.get("orgnPureBuyQuant"),
                default=float("nan"),
            )
            if not math.isnan(f_val) or not math.isnan(i_val):
                foreign_sum += 0.0 if math.isnan(f_val) else f_val
                inst_sum += 0.0 if math.isnan(i_val) else i_val
                valid_days += 1

        if valid_days == 0:
            return None
        return {
            "foreign_net_5d": int(round(foreign_sum)),
            "inst_net_5d": int(round(inst_sum)),
            "days": valid_days,
        }
    except Exception:
        return None


def _compute_5d_return(hist_df, chg_pct_fallback=0.0):
    try:
        if hist_df is not None and len(hist_df) >= 6 and "종가" in hist_df.columns:
            p_now = float(hist_df["종가"].iloc[-1])
            p_prev = float(hist_df["종가"].iloc[-6])
            if p_prev > 0 and p_now > 0:
                return round(((p_now / p_prev) - 1.0) * 100.0, 2)
    except Exception:
        pass
    return round(float(chg_pct_fallback or 0.0), 2)


DART_CORP_CODES_PATH = os.path.join(ROOT_DIR, "data", "dart_corp_codes.json")
DART_CONNECT_TIMEOUT = 3
DART_READ_TIMEOUT = 5


def _load_dart_corp_code_map(session, api_key, simulate_offline=False, cache_path=DART_CORP_CODES_PATH, ttl_days=30):
    """
    로컬 캐시(data/dart_corp_codes.json, TTL 30일) 최우선 사용.
    캐시 없거나 만료 시에만 DART corpCode.xml ZIP을 짧은 타임아웃(connect 3s, read 5s)으로 1회 다운로드.
    실패/오프라인 시 기존 로컬 캐시 보존 (전체 배치 중단 금지).
    """
    local_codes = {}
    cache_fresh = False
    if cache_path and os.path.exists(cache_path):
        try:
            with open(cache_path, "r", encoding="utf-8") as f:
                doc = json.load(f)
            raw_codes = doc.get("codes") if isinstance(doc, dict) else None
            if isinstance(raw_codes, dict):
                local_codes = {
                    str(k).strip().zfill(6): str(v).strip()
                    for k, v in raw_codes.items()
                    if str(k).strip() and str(v or "").strip()
                }
            upd = _parse_kst_timestamp(doc.get("updated_at") if isinstance(doc, dict) else "")
            eff_ttl = int((doc or {}).get("ttl_days") or ttl_days) if isinstance(doc, dict) else ttl_days
            if upd is not None and ((datetime.now(ve.KST) - upd).total_seconds() / 86400.0) <= float(eff_ttl):
                cache_fresh = len(local_codes) > 0
        except Exception:
            local_codes = {}

    if cache_fresh:
        print(f"[DART] 로컬 corpCode 캐시 사용 ({len(local_codes)}개, ZIP 재다운로드 생략)")
        return local_codes

    if not api_key or simulate_offline or session is None:
        return local_codes
    try:
        url = f"https://opendart.fss.or.kr/api/corpCode.xml?crtfc_key={api_key}"
        res = session.get(url, timeout=(DART_CONNECT_TIMEOUT, DART_READ_TIMEOUT))
        if res.status_code != 200 or not res.content:
            print(f"[DART] corpCode 응답 비정상 (HTTP {res.status_code}) → 로컬 캐시 유지({len(local_codes)}개)")
            return local_codes
        with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
            xml_names = [n for n in zf.namelist() if n.lower().endswith(".xml")]
            if not xml_names:
                return local_codes
            root = ET.fromstring(zf.read(xml_names[0]))
        mapping = dict(local_codes)
        for node in root.findall("list"):
            stock_code = (node.findtext("stock_code") or "").strip()
            corp_code = (node.findtext("corp_code") or "").strip()
            if len(stock_code) == 6 and corp_code:
                mapping[stock_code] = corp_code
        try:
            _write_json_atomic(
                cache_path,
                {
                    "schema_version": "track-radar-dart-corp-codes/1.0",
                    "updated_at": _now_kst_str(),
                    "ttl_days": int(ttl_days),
                    "source": "opendart-corpCode-cache",
                    "codes": dict(sorted(mapping.items())),
                },
            )
        except Exception:
            pass
        print(f"[DART] corpCode 매핑 로드 및 캐시 저장 완료 ({len(mapping)}개 상장사)")
        return mapping
    except Exception as exc:
        print(f"[DART] corpCode 매핑 로드 실패 (로컬 캐시 {len(local_codes)}개 유지, 배치 계속 진행): {exc}")
        return local_codes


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


def fetch_dart_disclosure_check(session, api_key, corp_code, ticker, simulate_offline=False, lookback_days=180):
    """
    PROPOSAL_ONLY 전용 DART 공시 교차검증 (최근 공시일·제목·정정/적자 플래그).
    반환: (dart_check_or_none, dart_status)
    API 키 미설정·오프라인·타임아웃·API 오류 시 예외를 전파하지 않고 (None, 사유코드) 반환.
    """
    if simulate_offline:
        return None, "OFFLINE_SKIPPED"
    if not api_key:
        return None, "NO_API_KEY"
    if session is None:
        return None, "NO_SESSION"
    if not corp_code:
        return None, "CORP_CODE_NOT_FOUND"
    try:
        now_dt = datetime.now(ve.KST)
        bgn_de = (now_dt - timedelta(days=int(lookback_days))).strftime("%Y%m%d")
        end_de = now_dt.strftime("%Y%m%d")
        res = session.get(
            "https://opendart.fss.or.kr/api/list.json",
            params={
                "crtfc_key": api_key,
                "corp_code": corp_code,
                "bgn_de": bgn_de,
                "end_de": end_de,
                "page_count": 10,
            },
            timeout=(DART_CONNECT_TIMEOUT, DART_READ_TIMEOUT),
        )
        status_code = getattr(res, "status_code", 0)
        if status_code != 200:
            return None, "API_ERROR"
        payload = res.json()
        if not isinstance(payload, dict):
            return None, "API_ERROR"
        dart_code = str(payload.get("status") or "")
        if dart_code == "013":
            return None, "NO_DISCLOSURE"
        if dart_code != "000":
            return None, "API_ERROR"
        items = payload.get("list") or []
        if not isinstance(items, list) or not items:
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
        correction_flag = any(re.search(r"정정|기재정정", t) for t in titles)
        deficit_flag = any(
            re.search(r"적자|영업손실|당기순손실|자본잠식|손익구조\s*30%|매출액또는손익구조", t)
            for t in titles
        )
        return {
            "mode": "PROPOSAL_ONLY",
            "latest_rcept_dt": latest_dt,
            "latest_report_nm": latest_title,
            "correction_flag": bool(correction_flag),
            "deficit_flag": bool(deficit_flag),
            "checked_at": _now_kst_str(),
        }, "OK"
    except TimeoutError:
        return None, "TIMEOUT"
    except Exception as exc:
        if "timeout" in str(exc).lower() or "timed out" in str(exc).lower():
            return None, "TIMEOUT"
        return None, "API_ERROR"


def _fetch_dart_financial_supplement(session, api_key, corp_code, ticker, simulate_offline=False):
    """
    종목별 DART 개황 + 주요재무계정(자본총계·당기순이익) + 발행주식수 보조 조회.
    반드시 호출측 및 내부에서 개별 예외 처리하여 1종목 실패가 전체 배치에 영향 주지 않게 격리.
    """
    if not api_key or not corp_code or simulate_offline:
        return {"ok": False, "error": "dart_disabled_or_no_corp_code"}

    result = {"ok": False, "dart_corp_name": None, "dart_eps": None, "dart_bps": None, "dart_roe": None, "error": ""}
    try:
        # 1) 기업 개황 확인 (실패해도 재무 조회 시도)
        try:
            r_co = session.get(
                "https://opendart.fss.or.kr/api/company.json",
                params={"crtfc_key": api_key, "corp_code": corp_code},
                timeout=HTTP_TIMEOUT,
            )
            if r_co.status_code == 200:
                j_co = r_co.json()
                if j_co.get("status") == "000":
                    result["dart_corp_name"] = j_co.get("corp_name")
        except Exception:
            pass

        # 2) 최근 사업연도 재무제표 주요계정 (자본총계, 당기순이익, 매출액, 영업이익)
        cur_year = datetime.now(ve.KST).year
        net_income = None
        total_equity = None
        revenue = None
        op_income = None
        matched_year = None
        for bsns_year in (cur_year - 1, cur_year - 2):
            for reprt_code in ("11011", "11014", "11012"):
                r_fn = session.get(
                    "https://opendart.fss.or.kr/api/fnlttSinglAcnt.json",
                    params={
                        "crtfc_key": api_key,
                        "corp_code": corp_code,
                        "bsns_year": str(bsns_year),
                        "reprt_code": reprt_code,
                    },
                    timeout=HTTP_TIMEOUT,
                )
                if r_fn.status_code != 200:
                    continue
                j_fn = r_fn.json()
                if j_fn.get("status") != "000":
                    continue
                rows = j_fn.get("list") or []
                # 연결(CFS) 우선, 없으면 개별(OFS)
                cfs_rows = [r for r in rows if r.get("fs_div") == "CFS"] or rows
                for row in cfs_rows:
                    nm = str(row.get("account_nm") or "").strip()
                    amt = _parse_dart_amount(row.get("thstrm_amount"))
                    if amt is None:
                        continue
                    if total_equity is None and nm in ("자본총계", "지배기업의 소유주에게 귀속되는 자본"):
                        total_equity = amt
                    elif net_income is None and nm in ("당기순이익", "당기순이익(손실)", "지배기업의 소유주에게 귀속되는 당기순이익"):
                        net_income = amt
                    elif revenue is None and nm in ("매출액", "수익(매출액)", "영업수익"):
                        revenue = amt
                    elif op_income is None and nm in ("영업이익", "영업이익(손실)"):
                        op_income = amt
                if total_equity is not None or net_income is not None:
                    matched_year = bsns_year
                    break
            if matched_year is not None:
                break

        # 3) 발행주식총수 조회 (EPS / BPS 주당 환산)
        shares = None
        if matched_year is not None and (total_equity is not None or net_income is not None):
            for reprt_code in ("11011", "11014", "11012"):
                try:
                    r_sh = session.get(
                        "https://opendart.fss.or.kr/api/stockTotqySttus.json",
                        params={
                            "crtfc_key": api_key,
                            "corp_code": corp_code,
                            "bsns_year": str(matched_year),
                            "reprt_code": reprt_code,
                        },
                        timeout=HTTP_TIMEOUT,
                    )
                    if r_sh.status_code != 200:
                        continue
                    j_sh = r_sh.json()
                    if j_sh.get("status") != "000":
                        continue
                    for row in j_sh.get("list") or []:
                        if "합계" in str(row.get("se") or "") or "보통주" in str(row.get("se") or ""):
                            s_val = _parse_dart_amount(row.get("istc_totqy"))
                            if s_val and s_val > 0:
                                shares = s_val
                                break
                    if shares:
                        break
                except Exception:
                    continue

        if shares and shares > 0:
            if net_income is not None:
                result["dart_eps"] = round(net_income / shares, 1)
            if total_equity is not None and total_equity > 0:
                result["dart_bps"] = round(total_equity / shares, 1)
        if total_equity and total_equity > 0 and net_income is not None:
            result["dart_roe"] = round((net_income / total_equity) * 100.0, 2)
        if revenue and revenue > 0 and op_income is not None:
            result["dart_opm_pct"] = round((op_income / revenue) * 100.0, 2)

        result["ok"] = bool(result["dart_corp_name"] or result["dart_eps"] is not None or result["dart_bps"] is not None)
        return result
    except Exception as exc:
        result["error"] = str(exc)
        return result


def _fetch_public_consensus_table(session, ticker, simulate_offline=False, ref_dt=None):
    """
    다중 소스(1~2단계) 선행 컨센서스(KST 롤링 FY0E/FY+1E/FY+2E EPS·BPS·PER·ROE) 파싱:
    (A) 네이버 모바일 integration(cnsEps/cnsPer) 및 finance/annual(연도별 추정치·isConsensus='Y')
    (B) FnGuide 공개 스냅샷 / 네이버 금융 메인 추정실적 테이블 폴백 파싱
    """
    if simulate_offline or session is None:
        return None
    ry = get_rolling_estimate_years(ref_dt)
    fwd_eps = None
    fwd_per = None
    fwd_roe = None
    source = None
    estimates = {}
    target_years = ry["raw_years"]

    def _put_est(yr, field, val):
        if yr not in target_years or val is None or not math.isfinite(val):
            return
        yk = f"{yr}E"
        estimates.setdefault(yk, {"eps": None, "bps": None, "per": None, "roe": None})
        if estimates[yk].get(field) is None:
            estimates[yk][field] = round(val, 2 if field in ("per", "roe") else 1)

    # (A-1) 네이버 integration 추정 EPS/PER
    try:
        r_int = session.get(
            f"https://m.stock.naver.com/api/stock/{ticker}/integration",
            headers=ve.HEADERS,
            timeout=HTTP_TIMEOUT,
        )
        if r_int.status_code == 200:
            for item in r_int.json().get("totalInfos", []):
                code = str(item.get("code", "")).lower()
                val = ve._to_float(item.get("value"), default=float("nan"))
                if math.isnan(val):
                    continue
                if code in ("cnseps", "consensus_eps") and val > 0:
                    fwd_eps = round(val, 1)
                    source = "NAVER_CONSENSUS"
                elif code in ("cnsper", "consensus_per") and val > 0:
                    fwd_per = round(val, 2)
                    source = "NAVER_CONSENSUS"
    except Exception:
        pass

    # (A-2) 네이버 finance/annual 컨센서스(롤링 3개 추정연도 및 isConsensus='Y') 컬럼 파싱
    try:
        r_fin = session.get(
            f"https://m.stock.naver.com/api/stock/{ticker}/finance/annual",
            headers=ve.HEADERS,
            timeout=HTTP_TIMEOUT,
        )
        if r_fin.status_code == 200:
            fi = r_fin.json().get("financeInfo", {})
            tr_list = fi.get("trTitleList", []) or []
            cns_keys = [
                t.get("key")
                for t in tr_list
                if t.get("key") and t.get("isConsensus") == "Y"
            ]
            year_key_map = {}
            for t in tr_list:
                k = str(t.get("key") or "")
                title_s = str(t.get("title") or k)
                for yr in target_years:
                    if k.startswith(yr) or yr in title_s:
                        year_key_map[yr] = k
                        break

            for row in fi.get("rowList", []) or []:
                rtitle = str(row.get("title", "")).strip().upper()
                cols = row.get("columns", {}) or {}
                field_name = None
                if "EPS" in rtitle:
                    field_name = "eps"
                elif "BPS" in rtitle:
                    field_name = "bps"
                elif rtitle.startswith("PER"):
                    field_name = "per"
                elif "ROE" in rtitle:
                    field_name = "roe"
                if not field_name:
                    continue

                for yr, col_k in year_key_map.items():
                    v = ve._to_float((cols.get(col_k) or {}).get("value"), default=float("nan"))
                    if not math.isnan(v):
                        if field_name in ("bps", "per") and v <= 0:
                            continue
                        _put_est(yr, field_name, v)
                        source = "NAVER_CONSENSUS"

                if cns_keys:
                    vals = [
                        ve._to_float((cols.get(k) or {}).get("value"), default=float("nan"))
                        for k in cns_keys
                    ]
                    vals = [v for v in vals if not math.isnan(v)]
                    if not vals:
                        continue
                    if field_name == "eps" and fwd_eps is None and vals[-1] > 0:
                        fwd_eps = round(vals[-1], 1)
                        source = "NAVER_CONSENSUS"
                    elif field_name == "per" and fwd_per is None and vals[-1] > 0:
                        fwd_per = round(vals[-1], 2)
                        source = "NAVER_CONSENSUS"
                    elif field_name == "roe" and fwd_roe is None:
                        fwd_roe = round(vals[0], 1)
                        source = "NAVER_CONSENSUS"
    except Exception:
        pass

    # (B) FnGuide 공개 컨센서스 테이블 보조 파싱 (추정 EPS/PER/ROE 누락 시)
    if fwd_eps is None or fwd_per is None:
        try:
            r_fg = session.get(
                f"https://comp.fnguide.com/SVO2/ASP/SVD_Main.asp?pGB=1&gicode=A{ticker}",
                headers=ve.HEADERS,
                timeout=HTTP_TIMEOUT,
            )
            if r_fg.status_code == 200 and r_fg.text:
                m_per = re.search(r"12M\s*PER[^0-9\-]*([0-9]+(?:\.[0-9]+)?)", r_fg.text, re.IGNORECASE)
                m_eps = re.search(r"12M\s*EPS[^0-9\-]*([0-9,]+(?:\.[0-9]+)?)", r_fg.text, re.IGNORECASE)
                if m_per and fwd_per is None:
                    v = ve._to_float(m_per.group(1), default=float("nan"))
                    if not math.isnan(v) and 1.0 <= v <= 150.0:
                        fwd_per = round(v, 2)
                        source = "NAVER_CONSENSUS"
                if m_eps and fwd_eps is None:
                    v = ve._to_float(m_eps.group(1), default=float("nan"))
                    if not math.isnan(v) and v > 0:
                        fwd_eps = round(v, 1)
                        source = "NAVER_CONSENSUS"
        except Exception:
            pass

    # FY+1E 우선(없으면 FY+2E)으로 선행 대표 EPS·PER·ROE 확정 (당해연도 단기 왜곡 덮어쓰기)
    picked = _pick_preferred_forward_estimate(estimates, ref_dt=ref_dt)
    if picked["year"] in ry["primary_keys"]:
        if picked["forward_eps"] is not None:
            fwd_eps = picked["forward_eps"]
        if picked["forward_per"] is not None:
            fwd_per = picked["forward_per"]
        if picked["forward_roe"] is not None:
            fwd_roe = picked["forward_roe"]
    else:
        if fwd_eps is None and picked["forward_eps"] is not None:
            fwd_eps = picked["forward_eps"]
        if fwd_per is None and picked["forward_per"] is not None:
            fwd_per = picked["forward_per"]
        if fwd_roe is None and picked["forward_roe"] is not None:
            fwd_roe = picked["forward_roe"]

    if fwd_eps is None and fwd_per is None and fwd_roe is None and not estimates:
        return None
    return {
        "forward_estimate_year": picked["year"],
        "forward_eps": fwd_eps,
        "forward_per": fwd_per,
        "forward_roe": fwd_roe,
        "estimates": estimates,
        "source": source or "NAVER_CONSENSUS",
    }


def _build_minimal_watchlist_record(item, now_str, reason=UNCONFIRMED_MSG):
    """data/watchlist.json 종목이 수집 실패/누락되더라도 최소 표준 스키마를 보장"""
    ticker = str(item.get("ticker", "")).strip().zfill(6)
    name = item.get("name") or ticker
    sector = item.get("sector") or "국내주식"
    return {
        "ticker": ticker,
        "name": name,
        "sector": sector,
        "price": 0,
        "chg_pct": 0.0,
        "eps": 0,
        "bps": 0,
        "per": 0.0,
        "pbr": 0.0,
        "div": 0.0,
        "roe": 0.0,
        "target_per": item.get("target_per") if isinstance(item.get("target_per"), (int, float)) else 12.0,
        "fair_price": None,
        "upside_pct": None,
        "forward_fair_value": None,
        "forward_upside_pct": None,
        "forward_eps": None,
        "forward_per": None,
        "forward_roe": None,
        "forward_basis": "UNCONFIRMED",
        "revision_trend": "FLAT",
        "backlog_to_mcap": item.get("backlog_to_mcap"),
        "valuation_source": "STALE_CACHE",
        "kiwoom_consensus_override": item.get("kiwoom_consensus_override"),
        "data_status": "UNCONFIRMED",
        "insufficient_data": True,
        "insufficient_reason": reason,
        "safety_pass": True,
        "exclusion_reasons": [],
        "kr_fallback_tier": 3,
        "fallback_tier": "KR_3_FALLBACK",
        "stale_fallback": True,
        "updated_at": now_str,
    }


def _ensure_forward_fields(rec, req_return_pct=8.5):
    """v2.0.0 선행 적정주가 필수 필드(forward_fair_value, forward_upside_pct, forward_basis, revision_trend, backlog_to_mcap, data_status) 보정"""
    if rec.get("data_status") in ("UNCONFIRMED", "INSUFFICIENT") or rec.get("insufficient_data") is True:
        rec.setdefault("forward_fair_value", None)
        rec.setdefault("forward_upside_pct", None)
        rec.setdefault("forward_basis", "UNCONFIRMED")
        rec.setdefault("revision_trend", "FLAT")
        rec.setdefault("backlog_to_mcap", None)
        rec.setdefault("data_status", "UNCONFIRMED")
        return rec
    required = (
        "forward_fair_value",
        "forward_upside_pct",
        "forward_basis",
        "revision_trend",
        "backlog_to_mcap",
    )
    if not (all(k in rec for k in required) and rec.get("forward_fair_value") is not None):
        fwd = ve.compute_forward_valuation(rec, trailing_calc=rec, req_return_pct=req_return_pct)
        for k, v in fwd.items():
            if k not in rec or rec[k] is None:
                rec[k] = v
    rec.setdefault("data_status", "OK" if (float(rec.get("price") or 0) > 0 and (float(rec.get("eps") or 0) > 0 or float(rec.get("bps") or 0) > 0)) else "INSUFFICIENT")
    return rec


def _normalize_fallback_record(prev_rec, item, now_str, req_return_pct=8.5):
    """외부 수집 실패 시 직전 종목 레코드를 KR_3_FALLBACK + stale_fallback: true로 안전 보존"""
    rec = dict(prev_rec)
    hf = rec.get("hard_filter") or ve.evaluate_hard_filter(rec)
    rec["ticker"] = str(item.get("ticker", rec.get("ticker", ""))).zfill(6)
    rec["name"] = rec.get("name") or item.get("name") or rec["ticker"]
    rec["sector"] = rec.get("sector") or item.get("sector") or "국내주식"
    if rec.get("backlog_to_mcap") is None and item.get("backlog_to_mcap") is not None:
        rec["backlog_to_mcap"] = item.get("backlog_to_mcap")
    _ensure_forward_fields(rec, req_return_pct=req_return_pct)
    rec["hard_filter"] = hf
    rec["safety_pass"] = bool(hf.get("safety_pass", hf.get("passed", True)))
    rec["exclusion_reasons"] = list(hf.get("exclusion_reasons", hf.get("reasons", [])))
    rec["kr_fallback_tier"] = 3
    rec["fallback_tier"] = "KR_3_FALLBACK"
    rec["stale_fallback"] = True
    rec["updated_at"] = rec.get("updated_at") or now_str
    return rec


def _collect_universe_items(watchlist_cfg, driver_map, prev_val_data=None):
    """관심종목 + driver_map 대장주·파생주 + 직전 캐시 대상 종목 통합 수집 목록 생성 (중복 제거)"""
    by_ticker = {}

    for s in (watchlist_cfg or {}).get("stocks", []):
        t = str(s.get("ticker", "")).strip().zfill(6)
        if not t:
            continue
        by_ticker[t] = {
            "ticker": t,
            "name": s.get("name", t),
            "sector": s.get("sector", "국내주식"),
            "target_per": s.get("target_per", "auto"),
            "backlog_to_mcap": s.get("backlog_to_mcap"),
            "kiwoom_consensus_override": s.get("kiwoom_consensus_override"),
            "is_watchlist": True,
        }

    for drv in (driver_map or {}).get("drivers", []):
        sec_label = drv.get("name", "국내주식")
        for role_list in (drv.get("leaders", []), drv.get("derivatives", [])):
            for entry in role_list:
                t = str(entry.get("ticker", "")).strip().zfill(6)
                if not t:
                    continue
                if t not in by_ticker:
                    by_ticker[t] = {
                        "ticker": t,
                        "name": entry.get("name", t),
                        "sector": entry.get("role") or sec_label,
                        "target_per": "auto",
                        "backlog_to_mcap": entry.get("backlog_to_mcap"),
                        "kiwoom_consensus_override": entry.get("kiwoom_consensus_override"),
                        "is_watchlist": False,
                    }
                elif by_ticker[t].get("backlog_to_mcap") is None and entry.get("backlog_to_mcap") is not None:
                    by_ticker[t]["backlog_to_mcap"] = entry.get("backlog_to_mcap")

    # 직전 스냅샷에 존재하던 캐시/임의 추가 종목도 자동 유지·재수집
    if isinstance(prev_val_data, dict):
        for s in (prev_val_data.get("valuation") or {}).get("stocks", []):
            t = str(s.get("ticker", "")).strip().zfill(6)
            if t and t not in by_ticker:
                by_ticker[t] = {
                    "ticker": t,
                    "name": s.get("name", t),
                    "sector": s.get("sector", "국내주식"),
                    "target_per": "auto",
                    "backlog_to_mcap": s.get("backlog_to_mcap"),
                    "kiwoom_consensus_override": s.get("kiwoom_consensus_override"),
                    "is_watchlist": False,
                }

    return list(by_ticker.values())


def update_valuation_snapshot(
    session,
    watchlist_cfg,
    driver_map,
    prev_val_data,
    req_return_pct=8.5,
    skip_scan=False,
    simulate_offline=False,
):
    """
    data/valuation_data.json 갱신 결과 + 종목별 5일 수익률/수급 보조 맵 반환.
    외부 소스 실패 시 기존 스냅샷을 보존하고 stale_fallback: true만 기록.
    """
    now_str = _now_kst_str()
    prev_stocks_map = {}
    if isinstance(prev_val_data, dict):
        for s in (prev_val_data.get("valuation") or {}).get("stocks", []):
            t = str(s.get("ticker", "")).strip().zfill(6)
            if t:
                prev_stocks_map[t] = s

    universe = _collect_universe_items(watchlist_cfg, driver_map, prev_val_data=prev_val_data)
    dart_api_key = (os.environ.get("DART_API_KEY") or "").strip()
    dart_corp_map = _load_dart_corp_code_map(session, dart_api_key, simulate_offline=simulate_offline)
    dart_stats = {
        "enabled": bool(dart_api_key),
        "corp_map_loaded": len(dart_corp_map) > 0,
        "attempted": 0,
        "succeeded": 0,
        "enriched": 0,
        "failed": 0,
        "errors": [],
    }
    live_results = []
    stock_aux = {}  # ticker -> {"ret_5d": float, "flow": dict|None}
    live_ok_count = 0
    fallback_count = 0
    failed_tickers = []

    for item in universe:
        ticker = item["ticker"]
        name = item["name"]
        sector = item["sector"]
        user_tper = item.get("target_per", "auto")

        try:
            if simulate_offline:
                raise ConnectionError("Simulated offline mode")

            info = ve._fetch_naver_stock_data(session, ticker)
            price = info.get("price")
            if price is None or math.isnan(price) or price <= 0:
                raise ValueError("유효한 종가 없음")

            eps = float(info.get("eps", 0.0) or 0.0)
            bps = float(info.get("bps", 0.0) or 0.0)
            prev_st = prev_stocks_map.get(ticker, {})
            valuation_source = "NAVER_CONSENSUS" if info.get("has_consensus") else None

            # (1~2단계) 네이버·FnGuide 공개 컨센서스 테이블 파싱 (추정 EPS/PER/ROE)
            pub_cns = _fetch_public_consensus_table(session, ticker, simulate_offline=simulate_offline)
            cns_fwd_eps = (pub_cns or {}).get("forward_eps")
            cns_fwd_per = (pub_cns or {}).get("forward_per")
            cns_fwd_roe = (pub_cns or {}).get("forward_roe") or info.get("consensus_roe_1y")
            if pub_cns:
                valuation_source = pub_cns.get("source") or "NAVER_CONSENSUS"
                if eps <= 0 and cns_fwd_eps and cns_fwd_eps > 0:
                    eps = float(cns_fwd_eps)

            # 로컬 JSON 키움 컨센서스 오버라이드 수용 (OCX 직접 호출 없음)
            kiwoom_ovr = item.get("kiwoom_consensus_override") or prev_st.get("kiwoom_consensus_override")
            if isinstance(kiwoom_ovr, dict):
                if kiwoom_ovr.get("forward_eps") and float(kiwoom_ovr["forward_eps"]) > 0:
                    cns_fwd_eps = float(kiwoom_ovr["forward_eps"])
                    if eps <= 0:
                        eps = cns_fwd_eps
                if kiwoom_ovr.get("forward_per") and float(kiwoom_ovr["forward_per"]) > 0:
                    cns_fwd_per = float(kiwoom_ovr["forward_per"])
                if kiwoom_ovr.get("forward_roe") is not None:
                    cns_fwd_roe = float(kiwoom_ovr["forward_roe"])

            # (3단계) DART 보조 병합: 종목별 개별 예외 격리 (1건 실패로 전체 폴백 금지)
            dart_enriched = False
            dart_opm_pct = None
            if dart_api_key and (eps <= 0 or bps <= 0):
                corp_code = dart_corp_map.get(ticker)
                if corp_code:
                    dart_stats["attempted"] += 1
                    try:
                        dart_sup = _fetch_dart_financial_supplement(
                            session, dart_api_key, corp_code, ticker, simulate_offline=simulate_offline
                        )
                        if dart_sup.get("ok"):
                            dart_stats["succeeded"] += 1
                            if eps <= 0 and dart_sup.get("dart_eps") is not None and dart_sup["dart_eps"] != 0:
                                eps = float(dart_sup["dart_eps"])
                                dart_enriched = True
                            if bps <= 0 and dart_sup.get("dart_bps") is not None and dart_sup["dart_bps"] > 0:
                                bps = float(dart_sup["dart_bps"])
                                dart_enriched = True
                            if dart_sup.get("dart_opm_pct") is not None:
                                dart_opm_pct = dart_sup["dart_opm_pct"]
                            if dart_enriched:
                                dart_stats["enriched"] += 1
                                if valuation_source is None:
                                    valuation_source = "DART_FIN"
                        else:
                            dart_stats["failed"] += 1
                            if dart_sup.get("error"):
                                dart_stats["errors"].append(f"{ticker}:{dart_sup['error']}")
                    except Exception as dart_exc:
                        dart_stats["failed"] += 1
                        dart_stats["errors"].append(f"{ticker}:{dart_exc}")
                        print(f"[DART 경고] 종목({name}/{ticker}) 개별 조회 실패 (네이버 기준 유지): {dart_exc}")

            # (4단계) 직전 스냅샷 또는 동일 섹터 평균 멀티플 자동 보간
            if eps <= 0 and float(prev_st.get("forward_eps") or prev_st.get("eps") or 0) > 0:
                eps = float(prev_st.get("forward_eps") or prev_st.get("eps"))
                if valuation_source is None:
                    valuation_source = "STALE_CACHE"
            if bps <= 0 and float(prev_st.get("bps") or 0) > 0:
                bps = float(prev_st.get("bps"))
                if valuation_source is None:
                    valuation_source = "STALE_CACHE"

            sk_bucket = ve._classify_sector_bucket(name, sector)
            sec_bench = ve.SECTOR_BENCHMARKS.get(sk_bucket, ve.SECTOR_BENCHMARKS["semi"])
            if valuation_source is None:
                valuation_source = "SECTOR_AUTO_EST" if (eps <= 0 or bps <= 0) else "NAVER_CONSENSUS"

            profile = ve.learn_stock_valuation_profile(
                hist_df=info.get("hist_df"),
                annual_pers=info.get("annual_pers"),
                user_target_per=cns_fwd_per if (user_tper == "auto" and cns_fwd_per and cns_fwd_per > 0) else user_tper,
                req_return_pct=req_return_pct,
            )

            roe_pct = round((eps / bps) * 100.0, 2) if bps > 0 else round(float(cns_fwd_roe or 10.0), 2)
            roe_clamped = max(-20.0, min(35.0, roe_pct))

            prev_bias = float(prev_st.get("bias_factor", 1.0) or 1.0)
            prev_price = float(prev_st.get("price", 0.0) or 0.0)
            prev_upside = float(prev_st.get("upside_pct", 0.0) or 0.0)
            bias_factor = round(_clamp(prev_bias, 0.75, 1.25), 3)
            # 과거 스냅샷 괴리율 대비 실제 가격 역행 시 보수적 보정 계수 완만 반영
            if prev_price > 0 and prev_upside >= 40.0 and ((price / prev_price) - 1.0) <= -0.10 and roe_pct < 10.0:
                bias_factor = round(_clamp(bias_factor * 0.96, 0.75, 1.25), 3)

            calc = ve.compute_stock_models(
                price=price,
                eps=eps,
                bps=bps,
                roe_pct=roe_clamped,
                target_per=profile["target_per"],
                req_return_pct=req_return_pct,
                weights=profile["weights"],
                bias_factor=bias_factor,
                one_off_defense=True,
                sector=sector,
            )

            hf = ve.evaluate_hard_filter({"name": name, "price": price, "eps": eps, "bps": bps})
            rerating_score = ve.compute_rerating_score(
                upside_pct=calc["upside_pct"],
                roe_pct=roe_clamped,
                eps=eps,
                hit_rate=profile["model_backtest_hit"],
                div_pct=float(info.get("div", 0.0) or 0.0),
                hard_filter_passed=hf["safety_pass"],
            )
            underv = ve.compute_undervalued_metrics(
                {
                    "name": name,
                    "sector": sector,
                    "per": info.get("per", 0.0),
                    "pbr": info.get("pbr", 0.0),
                    "upside_pct": calc["upside_pct"],
                    "roe": roe_pct,
                    "eps": eps,
                },
                rerating_score=rerating_score,
            )

            backlog_to_mcap = item.get("backlog_to_mcap")
            if backlog_to_mcap is None:
                backlog_to_mcap = prev_st.get("backlog_to_mcap")

            fwd = ve.compute_forward_valuation(
                {
                    "price": price,
                    "eps": eps,
                    "bps": bps,
                    "roe": roe_pct,
                    "target_per": profile["target_per"],
                    "weights_pct": calc.get("weights_used_pct") or profile["weights_pct"],
                    "sector": sector,
                    "bias_factor": calc["bias_factor"],
                    "one_off_profit_flag": calc["one_off_profit_flag"],
                    "consensus_roe_1y": cns_fwd_roe,
                    "consensus_eps_growth_2y": info.get("consensus_eps_growth_2y"),
                    "rev_accel_pct": prev_st.get("rev_accel_pct"),
                    "opm_improve_pp": prev_st.get("opm_improve_pp"),
                    "backlog_to_mcap": backlog_to_mcap,
                },
                trailing_calc=calc,
                req_return_pct=req_return_pct,
            )

            resolved_fwd_eps = (
                round(float(cns_fwd_eps), 1)
                if (cns_fwd_eps and cns_fwd_eps > 0)
                else (round(eps * (1.0 + max(-30.0, min(40.0, fwd["forward_eps_growth_2y"])) / 100.0 * 0.50), 1) if eps > 0 else None)
            )
            resolved_fwd_per = (
                round(float(cns_fwd_per), 2)
                if (cns_fwd_per and cns_fwd_per > 0)
                else (round(price / resolved_fwd_eps, 2) if (resolved_fwd_eps and resolved_fwd_eps > 0) else round(float(sec_bench["per"]), 2))
            )
            resolved_fwd_roe = round(float(cns_fwd_roe if cns_fwd_roe is not None else fwd["forward_roe_1y"]), 1)

            fb_tier_num = 1 if (info.get("has_consensus") or valuation_source == "NAVER_CONSENSUS") else 2
            fb_tier_code = "KR_1_CONSENSUS" if fb_tier_num == 1 else "KR_2_SNAPSHOT"
            data_status = "OK" if (eps > 0 and bps > 0) else ("PARTIAL" if bps > 0 else "INSUFFICIENT")

            fwd_up_check = fwd.get("forward_upside_pct")
            is_extreme_gap = fwd_up_check is not None and (float(fwd_up_check) <= -60.0 or float(fwd_up_check) >= 150.0)
            is_recovery_warn = bool(eps <= 0 or roe_pct <= 0 or (not hf.get("safety_pass", True)) or (fwd_up_check is not None and float(fwd_up_check) <= -60.0))
            manual_review_note = None
            if is_extreme_gap or is_recovery_warn:
                dart_check, dart_status = fetch_dart_disclosure_check(
                    session,
                    dart_api_key,
                    dart_corp_map.get(ticker),
                    ticker,
                    simulate_offline=simulate_offline,
                )
                manual_review_note = {
                    "rule_id": "PROP-EXTREME-GAP-CAP",
                    "mode": "PROPOSAL_ONLY",
                    "auto_cap_applied": False,
                    "tier1_upside_pct": float(fwd_up_check) if fwd_up_check is not None else None,
                    "dart_check": dart_check,
                    "dart_status": dart_status,
                }

            rec = {
                "ticker": ticker,
                "name": name,
                "sector": sector,
                "price": int(round(price)),
                "chg_pct": round(float(info.get("chg_pct", 0.0) or 0.0), 2),
                "high_52w": info.get("high_52w"),
                "ma20_price": info.get("ma20_price"),
                "ma60_price": info.get("ma60_price"),
                "ret_60d_pct": info.get("ret_60d_pct"),
                "eps": int(round(eps)),
                "bps": int(round(bps)),
                "per": round(float(info.get("per", 0.0) or 0.0), 2),
                "pbr": round(float(info.get("pbr", 0.0) or 0.0), 2),
                "div": round(float(info.get("div", 0.0) or 0.0), 2),
                "roe": round(roe_pct, 1),
                "consensus_roe_1y": cns_fwd_roe,
                "consensus_eps_growth_2y": info.get("consensus_eps_growth_2y"),
                "forward_eps": resolved_fwd_eps,
                "forward_per": resolved_fwd_per,
                "forward_roe": resolved_fwd_roe,
                "valuation_source": valuation_source,
                "dart_opm_pct": dart_opm_pct,
                "kiwoom_consensus_override": kiwoom_ovr if isinstance(kiwoom_ovr, dict) else None,
                "target_per": profile["target_per"],
                "target_per_source": profile["target_per_source"],
                "weights_pct": calc.get("weights_used_pct") or profile["weights_pct"],
                "best_model": profile["best_model"],
                "model_backtest_hit": profile["model_backtest_hit"],
                "ai_val_reason": profile["ai_val_reason"],
                "hard_filter": hf,
                "safety_pass": hf["safety_pass"],
                "exclusion_reasons": hf["exclusion_reasons"],
                "rerating_score": rerating_score,
                "sector_discount_pct": underv["sector_discount_pct"],
                "undervalued_score": underv["undervalued_score"],
                "value_trap_warn": underv["value_trap_warn"],
                "value_trap_reason": underv["value_trap_reason"],
                "kr_fallback_tier": fb_tier_num,
                "fallback_tier": fb_tier_code,
                "data_status": data_status,
                "dart_enriched": dart_enriched,
                "manual_review_note": manual_review_note,
                "stale_fallback": False,
                "updated_at": now_str,
                **calc,
                **fwd,
            }
            live_results.append(rec)
            stock_aux[ticker] = {
                "ret_5d": _compute_5d_return(info.get("hist_df"), rec["chg_pct"]),
                "flow": _fetch_investor_flow_5d(session, ticker, simulate_offline=simulate_offline),
            }
            live_ok_count += 1
        except Exception as exc:
            failed_tickers.append(f"{ticker}:{exc}")
            if ticker in prev_stocks_map:
                live_results.append(
                    _normalize_fallback_record(prev_stocks_map[ticker], item, now_str, req_return_pct=req_return_pct)
                )
                fallback_count += 1
            elif item.get("is_watchlist"):
                live_results.append(_build_minimal_watchlist_record(item, now_str))
                fallback_count += 1
            print(f"[경고] 종목({name}/{ticker}) 갱신 실패 → 직전 스냅샷/최소 스키마 보존: {exc}")

    if dart_stats["enabled"]:
        print(
            f"[DART 요약] corp_map={dart_stats['corp_map_loaded']} · "
            f"시도={dart_stats['attempted']} · 성공={dart_stats['succeeded']} · "
            f"재무보강={dart_stats['enriched']} · 실패={dart_stats['failed']}"
        )

    def _ensure_watchlist_coverage(stocks_list):
        present = {str(s.get("ticker", "")).strip().zfill(6) for s in stocks_list}
        out = list(stocks_list)
        for wl_item in (watchlist_cfg or {}).get("stocks", []):
            wt = str(wl_item.get("ticker", "")).strip().zfill(6)
            if wt and wt not in present:
                out.append(_build_minimal_watchlist_record(wl_item, now_str))
                present.add(wt)
        return out

    # 최소 유효 성공 기준 미달 시 기존 파일 전체 보존 + stale_fallback 메타 기록
    min_required = max(1, int(math.ceil(len(universe) * 0.35)))
    if live_ok_count < min_required:
        reason = f"유효 종가 수집 부족 ({live_ok_count}/{len(universe)}건 성공)"
        print(f"[폴백] valuation_data.json 직전 스냅샷 유지: {reason}")
        if isinstance(prev_val_data, dict) and (prev_val_data.get("valuation") or {}).get("stocks"):
            preserved = dict(prev_val_data)
            val_sec = dict(preserved.get("valuation") or {})
            val_sec["stocks"] = _ensure_watchlist_coverage([
                _ensure_forward_fields(dict(s), req_return_pct=req_return_pct)
                for s in val_sec.get("stocks", [])
            ])
            if isinstance(val_sec.get("ai_undervalued_by_sector"), dict):
                by_sec_prev = dict(val_sec["ai_undervalued_by_sector"].get("by_sector") or {})
                for k, arr in by_sec_prev.items():
                    if isinstance(arr, list):
                        by_sec_prev[k] = [_ensure_forward_fields(dict(r), req_return_pct=req_return_pct) for r in arr]
                val_sec["ai_undervalued_by_sector"] = {
                    **val_sec["ai_undervalued_by_sector"],
                    "by_sector": by_sec_prev,
                }
                val_sec["ai_undervalued"] = by_sec_prev.get("all", val_sec.get("ai_undervalued", []))
            preserved["valuation"] = val_sec
            preserved["schema_version"] = "track-radar-valuation/2.0"
            preserved["stale_fallback"] = True
            preserved["stale_reason"] = reason
            preserved["last_attempt_at"] = now_str
            preserved.setdefault("updated_at", preserved.get("generated_at", now_str))
            return preserved, stock_aux, False

    # 섹터별 AI 저평가 TOP 10 스캔 (실패 시 기존 섹터 스캔 보존)
    prev_sector_pack = (prev_val_data or {}).get("valuation", {}).get("ai_undervalued_by_sector")
    sector_pack = None
    if not skip_scan and not simulate_offline:
        try:
            scanned = ve.scan_ai_undervalued_by_sector(
                watchlist_path=None,
                req_return_pct=req_return_pct,
                top_n=10,
            )
            if scanned and scanned.get("deep_analyzed_count", 0) > 0:
                sector_pack = scanned
        except Exception as exc:
            print(f"[경고] 전수 섹터 스캔 실패 → 직전 스캔 보존: {exc}")

    if not sector_pack:
        if prev_sector_pack and (prev_sector_pack.get("by_sector") or {}).get("all"):
            by_sec_prev = dict(prev_sector_pack.get("by_sector") or {})
            for k, arr in by_sec_prev.items():
                if isinstance(arr, list):
                    by_sec_prev[k] = [_ensure_forward_fields(dict(r), req_return_pct=req_return_pct) for r in arr]
            sector_pack = {**prev_sector_pack, "by_sector": by_sec_prev}
        else:
            safe_pool = [
                s for s in live_results
                if s.get("safety_pass", True)
                and not s.get("insufficient_data")
                and s.get("forward_fair_value") is not None
            ]
            all_ranked = sorted(
                [
                    {
                        "ticker": s["ticker"],
                        "name": s["name"],
                        "sector": s["sector"],
                        "sector_key": ve._classify_sector_bucket(s["name"], s["sector"]),
                        "price": s["price"],
                        "fair_price": s["fair_price"],
                        "upside_pct": s["upside_pct"],
                        "forward_fair_value": s["forward_fair_value"],
                        "forward_upside_pct": s["forward_upside_pct"],
                        "forward_vs_trailing_gap_pct": s.get("forward_vs_trailing_gap_pct", 0.0),
                        "forward_roe_1y": s.get("forward_roe_1y", s["roe"]),
                        "forward_eps_growth_2y": s.get("forward_eps_growth_2y", 0.0),
                        "forward_basis": s["forward_basis"],
                        "revision_trend": s["revision_trend"],
                        "backlog_to_mcap": s.get("backlog_to_mcap"),
                        "roe": s["roe"],
                        "per": s["per"],
                        "pbr": s["pbr"],
                        "target_per": s["target_per"],
                        "best_model": s["best_model"],
                        "smart_score": _compute_smart_score(s["forward_upside_pct"], s["roe"], s.get("model_backtest_hit") or 60),
                        "rerating_score": s["rerating_score"],
                        "sector_discount_pct": s.get("sector_discount_pct", 0.0),
                        "undervalued_score": s.get("undervalued_score", 50),
                        "value_trap_warn": s.get("value_trap_warn", False),
                        "value_trap_reason": s.get("value_trap_reason", ""),
                        "kr_fallback_tier": s["kr_fallback_tier"],
                        "fallback_tier": s["fallback_tier"],
                        "hard_filter": s["hard_filter"],
                        "safety_pass": s["safety_pass"],
                        "exclusion_reasons": s["exclusion_reasons"],
                    }
                    for s in safe_pool
                ],
                key=lambda x: (0 if x.get("value_trap_warn") else 1, x.get("undervalued_score", x["smart_score"]), x["forward_upside_pct"]),
                reverse=True,
            )
            by_sec = {"all": all_ranked[:10], "semi": [], "battery": [], "ind": [], "fin": [], "bio": []}
            for r in all_ranked:
                sk = r["sector_key"]
                if sk in by_sec and len(by_sec[sk]) < 10:
                    by_sec[sk].append(r)
            sector_pack = {
                "scanned_universe_count": len(live_results),
                "deep_analyzed_count": len(safe_pool),
                "hard_filter_excluded_count": sum(1 for s in live_results if not s.get("safety_pass", True)),
                "top_n_per_sector": 10,
                "by_sector": by_sec,
            }

    live_results = _ensure_watchlist_coverage(live_results)
    if ctree is not None:
        _tree_lock = ctree.load_monthly_lock()
        for s in live_results:
            try:
                _t_in = {
                    "ticker": s.get("ticker"),
                    "name": s.get("name"),
                    "market": s.get("market") or "KOSPI",
                    "sector": s.get("sector") or "",
                    "screener_sector": ve._classify_sector_bucket(s.get("name", ""), s.get("sector", "")),
                    "market_cap_eok": s.get("market_cap_eok") or 0,
                    "current_price": s.get("price") or 0,
                    "fundamentals": {"eps": s.get("eps"), "bps": s.get("bps"), "roe": s.get("roe")},
                    "tier1_current": {"upside_pct": s.get("forward_upside_pct") if s.get("forward_upside_pct") is not None else s.get("upside_pct")},
                    "tier2_projection": {},
                    "hard_filter": s.get("hard_filter") or {},
                }
                _tree = ctree.classify_stock_tree(
                    _t_in,
                    lock_doc=_tree_lock,
                    val_extra=s,
                    macro_signal="REDUCE",
                    update_lock_in_place=False,
                )
                s["tree_tier1"] = _tree["tree_tier1"]
                s["tree_tier2"] = _tree["tree_tier2"]
                s["tree_tier3"] = _tree["tree_tier3"]
            except Exception:
                pass
    live_results.sort(
        key=lambda x: (
            x.get("forward_upside_pct")
            if x.get("forward_upside_pct") is not None
            else (x.get("upside_pct") if x.get("upside_pct") is not None else -999)
        ),
        reverse=True,
    )
    payload = {
        "schema_version": "track-radar-valuation/2.0",
        "updated_at": now_str,
        "generated_at": now_str,
        "source": "track-radar/update_daily_radar.py",
        "required_return_pct": req_return_pct,
        "stale_fallback": False,
        "stale_reason": "",
        "sync_stats": {
            "total_universe": len(universe),
            "live_updated": live_ok_count,
            "fallback_preserved": fallback_count,
            "dart": {
                "enabled": dart_stats["enabled"],
                "attempted": dart_stats["attempted"],
                "succeeded": dart_stats["succeeded"],
                "enriched": dart_stats["enriched"],
                "failed": dart_stats["failed"],
            },
        },
        "valuation": {
            "stocks": live_results,
            "ai_undervalued_by_sector": sector_pack,
            "ai_undervalued": (sector_pack.get("by_sector") or {}).get("all", []),
        },
    }
    return payload, stock_aux, True


def _flow_dir_from_sum(net_sum, has_flow, ret_proxy=0.0):
    if has_flow:
        if net_sum > 0:
            return "INFLOW"
        if net_sum < 0:
            return "OUTFLOW"
        return "MIXED"
    if ret_proxy >= 1.8:
        return "INFLOW"
    if ret_proxy <= -1.5:
        return "OUTFLOW"
    return "MIXED"


def update_driver_signals(driver_map, val_payload, stock_aux, prev_signals_data, val_was_live=True):
    """
    data/driver_signals.json 갱신:
    - 6개 드라이버별 신호 강도, 외인·기관 수급 요약, 근거 스냅샷
    - 하드필터 통과 종목 기반 대장주 TOP 3 및 파생주 매칭 결과 포함
    - 유효 데이터 부족 시 직전 스냅샷 보존 + stale_fallback: true
    """
    now_str = _now_kst_str()
    drivers = (driver_map or {}).get("drivers", [])
    prev_sig_map = {}
    if isinstance(prev_signals_data, dict):
        for s in prev_signals_data.get("signals", []):
            if s.get("driver_id"):
                prev_sig_map[s["driver_id"]] = s

    stock_map = {}
    for s in (val_payload.get("valuation") or {}).get("stocks", []):
        t = str(s.get("ticker", "")).strip().zfill(6)
        if t:
            stock_map[t] = s

    if not val_was_live or not stock_map:
        reason = "종목 시세 스냅샷 갱신 실패로 직전 드라이버 신호 보존"
        print(f"[폴백] driver_signals.json 직전 스냅샷 유지: {reason}")
        if isinstance(prev_signals_data, dict) and prev_signals_data.get("signals"):
            preserved = dict(prev_signals_data)
            preserved["stale_fallback"] = True
            preserved["stale_reason"] = reason
            preserved["last_attempt_at"] = now_str
            preserved.setdefault("updated_at", now_str)
            return preserved, False

    signals_out = []
    leader_pool = []
    hard_filter_excluded_total = 0
    fresh_driver_count = 0

    for drv in drivers:
        drv_id = drv.get("driver_id", "")
        prev_sig = prev_sig_map.get(drv_id, {})
        try:
            leaders_cfg = drv.get("leaders", [])
            derivs_cfg = drv.get("derivatives", [])
            all_members = leaders_cfg + derivs_cfg

            rets_5d = []
            reratings = []
            upsides = []
            f_sum = 0
            i_sum = 0
            flow_hits = 0
            member_live_hits = 0

            for m in all_members:
                t = str(m.get("ticker", "")).strip().zfill(6)
                st = stock_map.get(t)
                aux = stock_aux.get(t, {})
                if st:
                    if not st.get("stale_fallback", False):
                        member_live_hits += 1
                    rets_5d.append(aux.get("ret_5d", st.get("chg_pct", 0.0)))
                    if st.get("safety_pass", True):
                        reratings.append(float(st.get("rerating_score", 55)))
                        upsides.append(float(st.get("upside_pct", 0.0)))
                fl = aux.get("flow")
                if fl:
                    f_sum += fl.get("foreign_net_5d", 0)
                    i_sum += fl.get("inst_net_5d", 0)
                    flow_hits += 1

            if member_live_hits == 0 and prev_sig:
                fallback_sig = dict(prev_sig)
                fallback_sig["stale_fallback"] = True
                signals_out.append(fallback_sig)
                continue

            fresh_driver_count += 1
            avg_ret_5d = round(sum(rets_5d) / len(rets_5d), 2) if rets_5d else 0.0
            avg_rerating = sum(reratings) / len(reratings) if reratings else 55.0
            avg_upside = round(sum(upsides) / len(upsides), 1) if upsides else 0.0

            foreign_dir = _flow_dir_from_sum(f_sum, flow_hits > 0, avg_ret_5d)
            inst_dir = _flow_dir_from_sum(i_sum, flow_hits > 0, avg_ret_5d * 0.8)

            flow_bonus = 0.0
            if foreign_dir == "INFLOW":
                flow_bonus += 9.0
            elif foreign_dir == "OUTFLOW":
                flow_bonus -= 8.0
            if inst_dir == "INFLOW":
                flow_bonus += 6.0
            elif inst_dir == "OUTFLOW":
                flow_bonus -= 5.0

            mom_score = _clamp(52.0 + avg_ret_5d * 4.5, 15.0, 95.0)
            strength = int(round(_clamp(mom_score * 0.45 + avg_rerating * 0.45 + 5.0 + flow_bonus, 10.0, 99.0)))
            regime = "STRONG" if strength >= 75 else ("NEUTRAL" if strength >= 50 else "WEAK")

            dir_ko = {"INFLOW": "순매수", "MIXED": "혼조", "OUTFLOW": "순매도"}
            flow_summary = (
                f"외인 {dir_ko[foreign_dir]} · 기관 {dir_ko[inst_dir]} (5일 평균 {avg_ret_5d:+.1f}%)"
                if flow_hits > 0
                else f"수급 추정(시세기반) · 5일 평균 {avg_ret_5d:+.1f}%"
            )

            # 드라이버 신뢰도(driver_confidence) 산출 및 임계치(65) 판정
            conf_threshold = int((driver_map or {}).get("confidence_threshold", ve.DRIVER_CONFIDENCE_THRESHOLD))
            base_conf = float(drv.get("base_confidence", 65))
            coverage_ratio = member_live_hits / max(1, len(all_members))
            flow_conf_bonus = 8.0 if flow_hits > 0 else -6.0
            regime_bonus = 6.0 if regime == "STRONG" else (-8.0 if regime == "WEAK" else 0.0)
            driver_confidence = int(round(_clamp(base_conf * 0.55 + strength * 0.30 + coverage_ratio * 15.0 + flow_conf_bonus + regime_bonus, 15.0, 99.0)))
            deriv_match_status = "NEEDS_CHECK" if driver_confidence < conf_threshold else "AUTO_MATCHED"

            # 대장주 및 파생주 하드필터 검증 + 레짐 가중치 + 20/60일 이격 과열 + 병목 리레이팅
            regime_prof = ve.get_regime_weight_profile("ALLOW")
            lw = regime_prof["leader"]
            b_tags = list(drv.get("bottleneck_tags") or [])
            spec_active = bool(drv.get("spec_upgrade_active"))

            def _eval_member(entry, role_type="LEADER", leader_60d_ref=None):
                t = str(entry.get("ticker", "")).strip().zfill(6)
                st = stock_map.get(t)
                if not st:
                    return None
                hf = st.get("hard_filter") or ve.evaluate_hard_filter(st)
                if not hf.get("safety_pass", hf.get("passed", True)):
                    return {"excluded": True, "ticker": t}
                rr = ve.compute_rerating_score(
                    upside_pct=st.get("upside_pct", 0.0),
                    roe_pct=st.get("roe", 8.0),
                    eps=st.get("eps", 0.0),
                    hit_rate=st.get("model_backtest_hit") or 60.0,
                    div_pct=st.get("div", 0.0),
                    hard_filter_passed=True,
                    driver_strength=strength,
                )
                smart = _compute_smart_score(st.get("upside_pct", 0.0), st.get("roe", 8.0), st.get("model_backtest_hit") or 60.0)
                price_m = max(1.0, float(st.get("price", 1.0)))
                high_52w = st.get("high_52w")
                ma20 = st.get("ma20_price")
                ma60 = st.get("ma60_price")
                ret5 = float(stock_aux.get(t, {}).get("ret_5d", st.get("chg_pct", 0.0)))
                high_ratio = round(_clamp(price_m / float(high_52w), 0.35, 1.05), 3) if (high_52w and float(high_52w) > 0) else round(_clamp(0.86 + ret5 * 0.015, 0.65, 0.99), 3)
                near_high_bonus = 8 if high_ratio >= 0.92 else (4 if high_ratio >= 0.85 else (-4 if high_ratio < 0.70 else 0))
                disp_20d = round(((price_m / float(ma20)) - 1.0) * 100.0, 1) if (ma20 and float(ma20) > 0) else round(_clamp(ret5 * 2.1 + float(st.get("chg_pct", 0.0)) * 0.8, -15.0, 30.0), 1)
                disp_60d = round(((price_m / float(ma60)) - 1.0) * 100.0, 1) if (ma60 and float(ma60) > 0) else round(_clamp(float(st.get("ret_60d_pct") or disp_20d * 1.35), -25.0, 45.0), 1)
                p20 = 10 if disp_20d >= 18.0 else (5 if disp_20d >= 12.0 else 0)
                p60 = 8 if disp_60d >= 28.0 else (4 if disp_60d >= 18.0 else 0)
                overheat_penalty = int(round(min(20.0, (p20 + p60) * lw["overheat_mult"])))
                ld_score = int(round(_clamp(strength * lw["driver"] + rr * lw["rerating"] + smart * lw["smart"] + near_high_bonus - overheat_penalty, 0.0, 99.0)))
                exp = ve.compute_explosive_rerating(
                    {**st, "hard_filter": hf, "rerating_score": rr},
                    driver_ctx={"role_type": role_type, "strength": strength, "spec_upgrade_active": spec_active, "bottleneck_tags": b_tags},
                    leader_60d_ret=leader_60d_ref,
                )
                st = _ensure_forward_fields(dict(st))
                return {
                    "excluded": False,
                    "ticker": t,
                    "name": st.get("name", entry.get("name", t)),
                    "role": entry.get("role", ""),
                    "beta_tag": entry.get("beta_tag", ""),
                    "lag_days": entry.get("lag_days", ""),
                    "price": st.get("price", 0),
                    "fair_price": st.get("fair_price", 0),
                    "fair_range": st.get("fair_range"),
                    "upside_pct": st.get("upside_pct", 0.0),
                    "forward_fair_value": st.get("forward_fair_value", st.get("fair_price", 0)),
                    "forward_upside_pct": st.get("forward_upside_pct", st.get("upside_pct", 0.0)),
                    "forward_basis": st.get("forward_basis", "FALLBACK"),
                    "revision_trend": st.get("revision_trend", "FLAT"),
                    "backlog_to_mcap": st.get("backlog_to_mcap"),
                    "rerating_score": rr,
                    "high_52w_ratio": high_ratio,
                    "near_high_bonus": near_high_bonus,
                    "disparity_20d_pct": disp_20d,
                    "disparity_60d_pct": disp_60d,
                    "overheat_penalty": overheat_penalty,
                    "leader_score": ld_score,
                    "leader_shift_flag": False,
                    "leader_shift_reason": "",
                    "derivative_promotion_flag": False,
                    "promotion_reason": "",
                    "promoted_candidate": False,
                    "safety_pass": True,
                    "fallback_tier": st.get("fallback_tier", "KR_2_SNAPSHOT"),
                    "kr_fallback_tier": st.get("kr_fallback_tier", 2),
                    **exp,
                }

            safe_leaders = []
            for l_entry in leaders_cfg:
                res = _eval_member(l_entry, "LEADER", None)
                if not res:
                    continue
                if res["excluded"]:
                    hard_filter_excluded_total += 1
                else:
                    safe_leaders.append(res)

            safe_leaders.sort(key=lambda x: (x["leader_score"], x["rerating_score"]), reverse=True)
            leader_60d_ref = safe_leaders[0]["ret_60d_pct"] if safe_leaders else None

            safe_derivs = []
            for d_entry in derivs_cfg:
                res = _eval_member(d_entry, "DERIVATIVE", leader_60d_ref)
                if not res:
                    continue
                if res["excluded"]:
                    hard_filter_excluded_total += 1
                else:
                    safe_derivs.append(res)

            safe_derivs.sort(key=lambda x: (x["explosive_rerating_score"], x["rerating_score"]), reverse=True)
            overheated_ld = next((l for l in safe_leaders if l["overheat_penalty"] >= 6), None)
            if overheated_ld and safe_leaders:
                if safe_leaders[0]["ticker"] != overheated_ld["ticker"]:
                    safe_leaders[0]["leader_shift_flag"] = True
                    safe_leaders[0]["leader_shift_reason"] = f"{overheated_ld['name']} 20/60일 이격 과열(-{overheated_ld['overheat_penalty']}점) → 2위 대장주 승격"
                promotable = [d for d in safe_derivs if d["overheat_penalty"] == 0 and (d["rerating_score"] >= 65 or d["explosive_rerating_flag"])]
                if promotable:
                    for p in promotable:
                        p["promoted_candidate"] = True
                    safe_leaders[0]["derivative_promotion_flag"] = True
                    safe_leaders[0]["promotion_reason"] = f"{overheated_ld['name']} 이격 과열(-{overheated_ld['overheat_penalty']}점) → 파생주 {promotable[0]['name']} 승격 후보"

            catalyst = prev_sig.get("catalyst") or drv.get("summary") or ""
            evidence = (
                f"5일 평균 {avg_ret_5d:+.1f}% · 신뢰도 {driver_confidence}점({deriv_match_status}) · "
                f"하드필터 통과 대장주 {len(safe_leaders)} / 파생주 {len(safe_derivs)} · {flow_summary}"
            )

            signals_out.append(
                {
                    "driver_id": drv_id,
                    "name": drv.get("name", drv_id),
                    "strength": strength,
                    "driver_confidence": driver_confidence,
                    "derivative_match_status": deriv_match_status,
                    "spec_upgrade_active": spec_active,
                    "bottleneck_tags": b_tags,
                    "regime": regime,
                    "momentum_5d": avg_ret_5d,
                    "foreign_flow_dir": foreign_dir,
                    "inst_flow_dir": inst_dir,
                    "flow_summary": flow_summary,
                    "evidence": evidence,
                    "catalyst": catalyst,
                    "stale_fallback": False,
                }
            )

            if safe_leaders:
                top_ld = dict(safe_leaders[0])
                top_ld["driver_id"] = drv_id
                top_ld["driver_name"] = drv.get("name", drv_id)
                top_ld["driver_strength"] = strength
                top_ld["driver_confidence"] = driver_confidence
                top_ld["derivative_match_status"] = deriv_match_status
                top_ld["driver_regime"] = regime
                top_ld["driver_foreign_flow"] = foreign_dir
                top_ld["driver_momentum_5d"] = avg_ret_5d
                top_ld["flow_summary"] = flow_summary
                top_ld["derivatives"] = safe_derivs[:3]
                leader_pool.append(top_ld)
        except Exception as exc:
            print(f"[경고] 드라이버({drv_id}) 계산 실패 → 직전 신호 보존: {exc}")
            if prev_sig:
                fallback_sig = dict(prev_sig)
                fallback_sig["stale_fallback"] = True
                signals_out.append(fallback_sig)

    if fresh_driver_count < max(1, len(drivers) // 2) and isinstance(prev_signals_data, dict) and prev_signals_data.get("signals"):
        reason = f"유효 드라이버 산출 부족 ({fresh_driver_count}/{len(drivers)})"
        print(f"[폴백] driver_signals.json 직전 스냅샷 유지: {reason}")
        preserved = dict(prev_signals_data)
        preserved["stale_fallback"] = True
        preserved["stale_reason"] = reason
        preserved["last_attempt_at"] = now_str
        return preserved, False

    signals_out.sort(key=lambda x: x.get("strength", 0), reverse=True)
    leader_pool.sort(key=lambda x: (x.get("leader_score", 0), x.get("rerating_score", 0)), reverse=True)
    top3 = leader_pool[:3]
    if len(top3) >= 2:
        r1 = top3[0]
        flow_rank = {"INFLOW": 2, "MIXED": 1, "OUTFLOW": 0}
        for idx in range(1, len(top3)):
            ch = top3[idx]
            gap = r1["leader_score"] - ch["leader_score"]
            mom_better = ch["driver_momentum_5d"] > r1["driver_momentum_5d"] or ch["high_52w_ratio"] > r1["high_52w_ratio"] + 0.02
            flow_better = flow_rank.get(ch["driver_foreign_flow"], 1) > flow_rank.get(r1["driver_foreign_flow"], 1) or r1["overheat_penalty"] > ch["overheat_penalty"]
            if gap <= 8 and (mom_better or flow_better):
                ch["leader_shift_flag"] = True
                ch["leader_shift_reason"] = f"TOP {idx + 1} {ch['name']} 추세·수급 역전 조짐 (1위와 {gap}점차)"

    payload = {
        "schema_version": "track-radar-driver-signals/2.0",
        "updated_at": now_str,
        "source": "track-radar/update_daily_radar.py",
        "confidence_threshold": int((driver_map or {}).get("confidence_threshold", ve.DRIVER_CONFIDENCE_THRESHOLD)),
        "stale_fallback": False,
        "stale_reason": "",
        "hard_filter_excluded_count": hard_filter_excluded_total,
        "signals": signals_out,
        "leader_top3": top3,
    }
    return payload, True


def _synthesize_yearly_estimates(price, base_eps, base_bps, base_roe, eps_growth_2y=None, live_estimates=None, prev_estimates=None, ref_dt=None):
    """
    KST 롤링 3개 추정연도(FY0E / FY+1E / FY+2E) EPS·BPS·PER·ROE 테이블 병합 및 보간.
    우선순위: 라이브 파싱(live_estimates) > 기존 캐시(prev_estimates) > 현재 실적+선행 성장률 보간.
    """
    ry = get_rolling_estimate_years(ref_dt)
    fy0, fy1, fy2 = ry["fy0"], ry["fy1"], ry["fy2"]
    out = {}
    live_est = live_estimates if isinstance(live_estimates, dict) else {}
    prev_est = prev_estimates if isinstance(prev_estimates, dict) else {}
    g = _clamp(float(eps_growth_2y if eps_growth_2y is not None else 12.0), -25.0, 35.0) / 100.0
    step_mult = {fy0: 1.0, fy1: 1.0 + g * 0.55, fy2: (1.0 + g * 0.55) * (1.0 + g * 0.45)}
    bps_step = {
        fy0: 1.0,
        fy1: 1.0 + max(0.0, float(base_roe or 8.0)) / 100.0 * 0.55,
        fy2: 1.0 + max(0.0, float(base_roe or 8.0)) / 100.0 * 1.05,
    }

    for yk in ry["estimate_keys"]:
        l_row = live_est.get(yk) if isinstance(live_est.get(yk), dict) else {}
        p_row = prev_est.get(yk) if isinstance(prev_est.get(yk), dict) else {}

        eps_v = l_row.get("eps") if l_row.get("eps") is not None else p_row.get("eps")
        if eps_v is None and base_eps is not None and float(base_eps) > 0:
            eps_v = round(float(base_eps) * step_mult[yk], 1)

        bps_v = l_row.get("bps") if l_row.get("bps") is not None else p_row.get("bps")
        if bps_v is None and base_bps is not None and float(base_bps) > 0:
            bps_v = round(float(base_bps) * bps_step[yk], 1)

        per_v = l_row.get("per") if l_row.get("per") is not None else p_row.get("per")
        if per_v is None and price and float(price) > 0 and eps_v and float(eps_v) > 0:
            per_v = round(float(price) / float(eps_v), 2)

        roe_v = l_row.get("roe") if l_row.get("roe") is not None else p_row.get("roe")
        if roe_v is None:
            if eps_v is not None and bps_v and float(bps_v) > 0:
                roe_v = round(_clamp((float(eps_v) / float(bps_v)) * 100.0, -20.0, 45.0), 1)
            elif base_roe is not None:
                roe_v = round(float(base_roe), 1)

        out[yk] = {
            "eps": round(float(eps_v), 1) if eps_v is not None else None,
            "bps": round(float(bps_v), 1) if bps_v is not None else None,
            "per": round(float(per_v), 2) if per_v is not None else None,
            "roe": round(float(roe_v), 1) if roe_v is not None else None,
        }
    return out


def update_consensus_cache(
    session,
    val_payload,
    watchlist_cfg=None,
    driver_map=None,
    prev_cache=None,
    req_return_pct=8.5,
    simulate_offline=False,
):
    """
    브라우저 CORS 크롤링 없이 data/consensus_cache.json을 Python에서 일괄 수집·갱신.
    티커별 KST 롤링 추정연도(FY0E/FY+1E/FY+2E) EPS·BPS·PER·ROE 및 선행 적정주가(forward_fair_value) 기록.
    기준연도 롤오버·TTL 초과 시 갱신 재시도(최대 2회)하며, 실패 시 직전 스냅샷 보존 및 stale 표시.
    """
    now_dt = datetime.now(ve.KST)
    now_str = now_dt.strftime("%Y-%m-%d %H:%M KST")
    ry = get_rolling_estimate_years(now_dt)
    fy0, fy1, fy2 = ry["fy0"], ry["fy1"], ry["fy2"]
    primary_keys = ry["primary_keys"]
    prev_freshness = check_consensus_cache_freshness(prev_cache, ttl_days=CONSENSUS_CACHE_TTL_DAYS, ref_dt=now_dt)
    seed_tickers = _build_consensus_cache_seed_tickers(now_dt)
    prev_tickers = (prev_cache or {}).get("tickers") if isinstance(prev_cache, dict) else {}
    if not isinstance(prev_tickers, dict):
        prev_tickers = {}

    val_stocks = ((val_payload or {}).get("valuation") or {}).get("stocks") or []
    val_map = {str(s.get("ticker", "")).strip().zfill(6): s for s in val_stocks if s.get("ticker")}

    # 수집 유니버스 합집합: 시드(스피어 포함) + 기존 캐시 + valuation_data + watchlist + driver_map
    meta_map = {}
    for t, seed in seed_tickers.items():
        tk = str(t).strip().zfill(6)
        meta_map[tk] = {"ticker": tk, "name": seed.get("name", tk), "sector": seed.get("sector", "국내주식")}
    for t, prev in prev_tickers.items():
        tk = str(t).strip().zfill(6)
        if isinstance(prev, dict):
            meta_map.setdefault(tk, {"ticker": tk, "name": prev.get("name", tk), "sector": prev.get("sector", "국내주식")})
    for tk, vs in val_map.items():
        meta_map[tk] = {"ticker": tk, "name": vs.get("name", tk), "sector": vs.get("sector", "국내주식")}
    for w in (watchlist_cfg or {}).get("stocks", []) or []:
        tk = str(w.get("ticker", "")).strip().zfill(6)
        if tk:
            meta_map.setdefault(tk, {"ticker": tk, "name": w.get("name", tk), "sector": w.get("sector", "국내주식")})
    for drv in (driver_map or {}).get("drivers", []) or []:
        for m in (drv.get("leaders", []) or []) + (drv.get("derivatives", []) or []):
            tk = str(m.get("ticker", "")).strip().zfill(6)
            if tk:
                meta_map.setdefault(tk, {"ticker": tk, "name": m.get("name", tk), "sector": drv.get("name", "국내주식")})

    tickers_out = {}
    live_hits = 0
    preserved_hits = 0

    for tk, meta in meta_map.items():
        prev_entry = prev_tickers.get(tk) if isinstance(prev_tickers.get(tk), dict) else None
        seed_entry = seed_tickers.get(tk)
        val_stock = val_map.get(tk)
        fallback_entry = prev_entry or seed_entry

        try:
            max_attempts = 2 if prev_freshness["needs_refresh"] else 1
            cns = None
            for attempt in range(max_attempts):
                cns = _fetch_public_consensus_table(session, tk, simulate_offline=simulate_offline, ref_dt=now_dt)
                if cns:
                    break
                if attempt < max_attempts - 1 and not simulate_offline:
                    time.sleep(0.4)
            live_price = None
            live_eps = None
            live_bps = None
            live_roe = None
            live_per = None
            if not simulate_offline and session is not None and val_stock is None:
                try:
                    raw_nv = ve.fetch_naver_stock_data(session, tk)
                    if isinstance(raw_nv, dict) and (raw_nv.get("price") or 0) > 0:
                        live_price = int(round(float(raw_nv["price"])))
                        if raw_nv.get("eps") is not None:
                            live_eps = float(raw_nv["eps"])
                        if raw_nv.get("bps") is not None and float(raw_nv["bps"]) > 0:
                            live_bps = float(raw_nv["bps"])
                        if raw_nv.get("roe") is not None:
                            live_roe = float(raw_nv["roe"])
                        if raw_nv.get("per") is not None:
                            live_per = float(raw_nv["per"])
                except Exception:
                    pass

            price = (
                int(round(float(val_stock["price"])))
                if (val_stock and (val_stock.get("price") or 0) > 0)
                else (live_price or int(round(float((fallback_entry or {}).get("price") or 0))))
            )
            if price <= 0:
                if fallback_entry:
                    preserved = dict(fallback_entry)
                    preserved["stale_fallback"] = True
                    tickers_out[tk] = preserved
                    preserved_hits += 1
                continue

            base_eps = (
                float(val_stock["eps"])
                if (val_stock and val_stock.get("eps") is not None and float(val_stock.get("eps") or 0) > 0)
                else (
                    live_eps
                    if (live_eps is not None and live_eps > 0)
                    else float((fallback_entry or {}).get("eps") or 0)
                )
            )
            base_bps = (
                float(val_stock["bps"])
                if (val_stock and (val_stock.get("bps") or 0) > 0)
                else (
                    live_bps
                    if (live_bps is not None and live_bps > 0)
                    else float((fallback_entry or {}).get("bps") or 0)
                )
            )
            base_roe = (
                float(val_stock["roe"])
                if (val_stock and val_stock.get("roe") is not None)
                else (
                    live_roe
                    if live_roe is not None
                    else float((fallback_entry or {}).get("roe") or 12.0)
                )
            )
            target_per = float(
                (val_stock or {}).get("target_per")
                or (cns or {}).get("forward_per")
                or (fallback_entry or {}).get("target_per")
                or 14.0
            )
            eps_growth_2y = (val_stock or {}).get("consensus_eps_growth_2y") or (val_stock or {}).get("forward_eps_growth_2y")

            estimates = _synthesize_yearly_estimates(
                price=price,
                base_eps=base_eps,
                base_bps=base_bps,
                base_roe=base_roe,
                eps_growth_2y=eps_growth_2y,
                live_estimates=(cns or {}).get("estimates"),
                prev_estimates=(fallback_entry or {}).get("estimates"),
                ref_dt=now_dt,
            )

            # FY+1E 우선(없으면 FY+2E)으로 기본 선행값 선택 (당해연도 왜곡 배제)
            picked = _pick_preferred_forward_estimate(estimates, price=price, ref_dt=now_dt)
            e_fy0 = estimates.get(fy0) or {}
            e_fy1 = estimates.get(fy1) or {}
            e_fy2 = estimates.get(fy2) or {}
            fwd_year = picked["year"] or fy1

            if picked["year"] in primary_keys and picked["forward_eps"] is not None:
                fwd_eps = picked["forward_eps"]
                fwd_per = picked["forward_per"] or round(price / float(fwd_eps), 2)
                fwd_roe = picked["forward_roe"] if picked["forward_roe"] is not None else round(base_roe, 1)
            else:
                fwd_eps = (
                    (cns or {}).get("forward_eps")
                    or picked["forward_eps"]
                    or (fallback_entry or {}).get("forward_eps")
                    or (round(base_eps, 1) if base_eps > 0 else None)
                )
                fwd_per = (
                    (cns or {}).get("forward_per")
                    or picked["forward_per"]
                    or (round(price / float(fwd_eps), 2) if (fwd_eps and float(fwd_eps) > 0) else None)
                    or (fallback_entry or {}).get("forward_per")
                    or round(target_per, 2)
                )
                fwd_roe = (
                    (cns or {}).get("forward_roe")
                    or picked["forward_roe"]
                    or (fallback_entry or {}).get("forward_roe")
                    or round(base_roe, 1)
                )

            # FY+1E->FY+2E (또는 FY0E->FY+1E) 선행 EPS 성장률 산출
            derived_eps_g = eps_growth_2y
            if e_fy1.get("eps") and e_fy2.get("eps") and float(e_fy1["eps"]) > 0:
                derived_eps_g = round(((float(e_fy2["eps"]) / float(e_fy1["eps"])) - 1.0) * 100.0, 1)
            elif e_fy0.get("eps") and e_fy1.get("eps") and float(e_fy0["eps"]) > 0:
                derived_eps_g = round(_clamp(((float(e_fy1["eps"]) / float(e_fy0["eps"])) - 1.0) * 100.0, -35.0, 45.0), 1)

            # 목표 PER이 당해연도(FY0E) 초고PER에 오염되지 않도록 FY+1E/FY+2E 또는 시드/밸류에이션 PER 우선
            if (val_stock or {}).get("target_per"):
                target_per = float(val_stock["target_per"])
            elif (fallback_entry or {}).get("target_per"):
                target_per = float(fallback_entry["target_per"])
            elif fwd_per and 3.0 <= float(fwd_per) <= 35.0:
                target_per = float(fwd_per)

            rev_hint = (fallback_entry or {}).get("revision_trend") or ("UP" if (derived_eps_g is not None and float(derived_eps_g) >= 20.0) else "FLAT")

            # valuation_engine 단일 수식으로 forward_fair_value / forward_upside_pct 계산
            calc_eps = float(fwd_eps) if (fwd_eps is not None and float(fwd_eps) > 0) else base_eps
            calc_bps = float(picked["forward_bps"] or e_fy1.get("bps") or base_bps or 0)
            calc_roe = float(fwd_roe if fwd_roe is not None else base_roe)
            if val_stock and val_stock.get("forward_fair_value") and not (cns and cns.get("estimates")):
                fwd_fair = int(round(float(val_stock["forward_fair_value"])))
                fwd_up = round(float(val_stock.get("forward_upside_pct") or (((fwd_fair / price) - 1.0) * 100.0)), 1)
                fwd_basis = val_stock.get("forward_basis") or "CONSENSUS"
                rev_trend = val_stock.get("revision_trend") or rev_hint
            else:
                models = ve.compute_stock_models(
                    price=price,
                    eps=calc_eps,
                    bps=calc_bps,
                    roe_pct=calc_roe,
                    target_per=target_per,
                    req_return_pct=req_return_pct,
                    sector=meta.get("sector", ""),
                    adaptive_weights=True,
                    one_off_defense=True,
                    forward_eps_growth_2y=derived_eps_g,
                    revision_trend=rev_hint,
                    forward_basis="CONSENSUS",
                )
                fwd_calc = ve.compute_forward_valuation(
                    stock={
                        "ticker": tk,
                        "name": meta.get("name", tk),
                        "sector": meta.get("sector", ""),
                        "price": price,
                        "eps": calc_eps,
                        "bps": calc_bps,
                        "roe": calc_roe,
                        "target_per": target_per,
                        "weights_pct": models.get("weights_used_pct"),
                        "consensus_roe_1y": fwd_roe,
                        "consensus_eps_growth_2y": derived_eps_g,
                        "revision_trend": rev_hint,
                    },
                    trailing_calc=models,
                    req_return_pct=req_return_pct,
                )
                fwd_fair = int(round(float(fwd_calc.get("forward_fair_value") or models.get("fair_price") or price)))
                fwd_up = round(float(fwd_calc.get("forward_upside_pct") or (((fwd_fair / price) - 1.0) * 100.0)), 1)
                fwd_basis = fwd_calc.get("forward_basis") or "CONSENSUS"
                rev_trend = fwd_calc.get("revision_trend") or rev_hint

            has_live_signal = bool(cns or (val_stock and not val_stock.get("stale_fallback")) or live_price)
            if has_live_signal:
                live_hits += 1
            else:
                preserved_hits += 1

            val_source = (
                (cns or {}).get("source")
                or (val_stock or {}).get("valuation_source")
                or (fallback_entry or {}).get("valuation_source")
                or "NAVER_CONSENSUS"
            )
            tickers_out[tk] = {
                "ticker": tk,
                "name": meta.get("name", tk),
                "sector": meta.get("sector", "국내주식"),
                "price": price,
                "eps": round(float(calc_eps), 1) if picked["year"] in primary_keys else (round(float(base_eps), 1) if base_eps else round(float(calc_eps), 1)),
                "bps": round(float(calc_bps), 1) if picked["year"] in primary_keys and calc_bps > 0 else (round(float(base_bps), 1) if base_bps else round(float(calc_bps), 1)),
                "per": round(float(fwd_per), 2) if (picked["year"] in primary_keys and fwd_per) else round(float(live_per or (val_stock or {}).get("per") or (price / calc_eps if calc_eps > 0 else target_per)), 2),
                "roe": round(float(calc_roe), 1) if picked["year"] in primary_keys else round(float(base_roe), 1),
                "target_per": round(float(target_per), 1),
                "estimates": estimates,
                "forward_estimate_year": fwd_year,
                "forward_eps": round(float(fwd_eps), 1) if fwd_eps is not None else None,
                "forward_per": round(float(fwd_per), 2) if fwd_per is not None else None,
                "forward_roe": round(float(fwd_roe), 1) if fwd_roe is not None else None,
                "consensus_eps_growth_2y": round(float(derived_eps_g), 1) if derived_eps_g is not None else None,
                "forward_fair_value": fwd_fair,
                "forward_upside_pct": fwd_up,
                "forward_basis": fwd_basis,
                "revision_trend": rev_trend,
                "valuation_source": val_source,
                "data_status": "OK",
                "stale_fallback": not has_live_signal,
                "updated_at": now_str if has_live_signal else (fallback_entry or {}).get("updated_at", now_str),
            }
            if ctree is not None:
                try:
                    _c_tree = ctree.classify_stock_tree(
                        {
                            "ticker": tk,
                            "name": meta.get("name", tk),
                            "market": (val_stock or {}).get("market") or "KOSPI",
                            "sector": meta.get("sector", "국내주식"),
                            "screener_sector": ve._classify_sector_bucket(meta.get("name", tk), meta.get("sector", "")),
                            "market_cap_eok": (val_stock or {}).get("market_cap_eok") or 0,
                            "current_price": price,
                            "fundamentals": {"eps": calc_eps, "bps": calc_bps, "roe": calc_roe},
                            "tier1_current": {"upside_pct": fwd_up},
                            "tier2_projection": {},
                            "hard_filter": (val_stock or {}).get("hard_filter") or {},
                        },
                        lock_doc=ctree.load_monthly_lock(),
                        val_extra=val_stock or tickers_out[tk],
                        macro_signal="REDUCE",
                        update_lock_in_place=False,
                    )
                    tickers_out[tk]["tree_tier1"] = _c_tree["tree_tier1"]
                    tickers_out[tk]["tree_tier2"] = _c_tree["tree_tier2"]
                    tickers_out[tk]["tree_tier3"] = _c_tree["tree_tier3"]
                except Exception:
                    pass
        except Exception as exc:
            print(f"[경고] 컨센서스 캐시({tk}) 수집 실패 → 기존 캐시/시드 보존: {exc}")
            if fallback_entry:
                preserved = dict(fallback_entry)
                preserved["stale_fallback"] = True
                tickers_out[tk] = preserved
                preserved_hits += 1

    cache_live = live_hits > 0
    expires_at_str = (now_dt + timedelta(days=CONSENSUS_CACHE_TTL_DAYS)).strftime("%Y-%m-%d %H:%M KST")
    stale_reason = ""
    if not cache_live:
        stale_reason = (
            prev_freshness["stale_reason"]
            if prev_freshness["is_stale"]
            else "외부 컨센서스 수집 실패 — 직전 캐시/내장 시드 보존"
        )
    payload = {
        "schema_version": "track-radar-consensus-cache/1.1",
        "updated_at": now_str if cache_live else (prev_cache or {}).get("updated_at", now_str),
        "base_year": ry["base_year"] if cache_live else (prev_cache or {}).get("base_year", ry["base_year"]),
        "rolling_estimate_years": list(ry["estimate_keys"]),
        "preferred_forward_year": fy1,
        "cache_ttl_days": CONSENSUS_CACHE_TTL_DAYS,
        "expires_at": expires_at_str if cache_live else prev_freshness["expires_at"],
        "cache_freshness": {
            "status": "FRESH" if cache_live else prev_freshness["status"],
            "needs_refresh": not cache_live,
            "checked_at": now_str,
            "retry_attempted": bool(prev_freshness["needs_refresh"]),
        },
        "source": "track-radar/update_daily_radar.py",
        "stale_fallback": not cache_live,
        "stale_reason": stale_reason,
        "stats": {
            "total_tickers": len(tickers_out),
            "live_updated": live_hits,
            "fallback_preserved": preserved_hits,
        },
        "tickers": tickers_out,
    }
    return payload, cache_live


def _http_get_with_retry(session, url, headers=None, timeout=None, retries=3, expect_json=True):
    """
    재시도·지수 백오프 HTTP GET 헬퍼 (requests.Session 우선, 미설치/실패 시 urllib 폴백).
    """
    hdrs = headers or ve.HEADERS
    tout = timeout or HTTP_TIMEOUT
    backoffs = (0.4, 1.0, 2.0)

    for attempt in range(retries):
        try:
            if session is not None and hasattr(session, "get"):
                res = session.get(url, headers=hdrs, timeout=tout)
                if getattr(res, "status_code", 0) == 200:
                    return res.json() if expect_json else res.text
                if getattr(res, "status_code", 0) in (429, 500, 502, 503, 504):
                    raise RuntimeError(f"HTTP {res.status_code}")
                return None
            req = urllib.request.Request(url, headers=hdrs)
            with urllib.request.urlopen(req, timeout=tout) as resp:
                raw = resp.read()
                if expect_json:
                    return json.loads(raw.decode("utf-8", errors="replace"))
                # 네이버 금융 HTML(euc-kr) 및 UTF-8 자동 디코딩
                for enc in ("utf-8", "cp949", "euc-kr"):
                    try:
                        return raw.decode(enc)
                    except UnicodeDecodeError:
                        continue
                return raw.decode("utf-8", errors="replace")
        except Exception:
            if attempt < retries - 1:
                time.sleep(backoffs[min(attempt, len(backoffs) - 1)])
            else:
                return None
    return None


def _fetch_krx_market_page(session, market_code, page=1, page_size=100):
    """
    네이버 모바일 시가총액 API(KOSPI / KOSDAQ)에서 경량 상장 종목 페이지 수집.
    반환: (stocks_list, total_count)
    """
    url = f"https://m.stock.naver.com/api/stocks/marketValue/{market_code}?page={page}&pageSize={page_size}"
    data = _http_get_with_retry(session, url, headers=ve.HEADERS, timeout=HTTP_TIMEOUT, retries=3, expect_json=True)
    if not isinstance(data, dict):
        return [], 0
    stocks = data.get("stocks")
    total_cnt = int(ve._to_float(data.get("totalCount"), default=0.0) or 0)
    return (stocks if isinstance(stocks, list) else []), total_cnt


def _fetch_naver_sise_market_sum_all(session, market_code, max_pages=50):
    """
    2차 소스(이중화): 네이버 금융 PC 시가총액 페이지(sise_market_sum.naver) 끝까지 순회해
    종목코드·종목명·현재가·시가총액·PER·ROE 수집.
    """
    sosok = 0 if market_code == "KOSPI" else 1
    out = []
    seen = set()
    empty_streak = 0
    for page in range(1, max_pages + 1):
        url = f"https://finance.naver.com/sise/sise_market_sum.naver?sosok={sosok}&page={page}"
        html = _http_get_with_retry(session, url, headers=ve.HEADERS, timeout=HTTP_TIMEOUT, retries=3, expect_json=False)
        if not html:
            empty_streak += 1
            if empty_streak >= 2:
                break
            continue
        rows_tr = re.findall(r"<tr[^>]*>(.*?)</tr>", html, flags=re.DOTALL | re.IGNORECASE)
        page_hits = 0
        for tr_html in rows_tr:
            m_link = re.search(r'href=["\']/item/main\.naver\?code=([0-9]{6})["\'][^>]*>(.*?)</a>', tr_html, flags=re.DOTALL | re.IGNORECASE)
            if not m_link:
                continue
            tk = m_link.group(1).zfill(6)
            nm = re.sub(r"<[^>]+>", "", m_link.group(2))
            nm = re.sub(r"\s+", " ", nm).strip()
            if not nm or tk in seen:
                continue
            tds = [
                re.sub(r"<[^>]+>", "", td).strip()
                for td in re.findall(r"<td[^>]*>(.*?)</td>", tr_html, flags=re.DOTALL | re.IGNORECASE)
            ]
            if len(tds) < 12:
                continue
            price = ve._to_float(tds[2], default=0.0)
            cap_eok = ve._to_float(tds[6], default=float("nan"))
            per_v = ve._to_float(tds[10], default=float("nan"))
            roe_v = ve._to_float(tds[11], default=float("nan"))
            seen.add(tk)
            out.append({
                "ticker": tk,
                "name": nm,
                "market": market_code,
                "sector": "코스닥" if market_code == "KOSDAQ" else "코스피",
                "price": 0.0 if math.isnan(price) else price,
                "market_cap_eok": None if math.isnan(cap_eok) else cap_eok,
                "per": None if (math.isnan(per_v) or per_v <= 0) else per_v,
                "roe": None if math.isnan(roe_v) else roe_v,
            })
            page_hits += 1
        if page_hits == 0:
            empty_streak += 1
            if empty_streak >= 2:
                break
        else:
            empty_streak = 0
    return out


def _fetch_krx_kind_corp_list(session, market_code):
    """
    2차 소스(KRX 공식 KIND 상장법인목록): 전 상장사 종목코드·종목명·업종(sector) 확보.
    """
    mkt_param = "stockMkt" if market_code == "KOSPI" else "kosdaqMkt"
    url = f"https://kind.krx.co.kr/corpgeneral/corpList.do?method=download&searchType=13&marketType={mkt_param}"
    html = _http_get_with_retry(session, url, headers=ve.HEADERS, timeout=max(HTTP_TIMEOUT, 15), retries=3, expect_json=False)
    if not html:
        return []
    out = []
    for tr_html in re.findall(r"<tr[^>]*>(.*?)</tr>", html, flags=re.DOTALL | re.IGNORECASE):
        tds = [
            re.sub(r"<[^>]+>", "", td).strip()
            for td in re.findall(r"<td[^>]*>(.*?)</td>", tr_html, flags=re.DOTALL | re.IGNORECASE)
        ]
        if len(tds) < 4:
            continue
        nm = re.sub(r"\s+", " ", tds[0]).strip()
        # KIND 엑셀 HTML: 회사명 | 시장구분 | 종목코드 | 업종 | 주요제품 ... 또는 회사명 | 종목코드 | 업종 ...
        tk_raw = ""
        sector_raw = ""
        for idx_c, cell in enumerate(tds[1:4], start=1):
            digits = re.sub(r"[^0-9]", "", cell)
            if len(digits) == 6:
                tk_raw = digits
                sector_raw = tds[idx_c + 1] if (idx_c + 1) < len(tds) else ""
                break
        if len(tk_raw) == 6 and nm:
            out.append({
                "ticker": tk_raw,
                "name": nm,
                "market": market_code,
                "sector": re.sub(r"\s+", " ", sector_raw).strip() or ("코스닥" if market_code == "KOSDAQ" else "코스피"),
            })
    return out


# 오프라인·초기 부트스트랩용 코스피·코스닥 주요 확장 시드 (온라인 실행 시 전 상장사 ~2,500+ 자동 적재/병합)
KRX_UNIVERSE_BOOTSTRAP_SEEDS = [
    {"ticker": "347700", "name": "스피어", "market": "KOSDAQ", "sector": "우주항공·특수합금", "price": 27000, "market_cap_eok": 6800, "eps": 1650, "bps": 8200, "per": 16.4, "pbr": 3.29, "roe": 20.1},
    {"ticker": "440110", "name": "파두", "market": "KOSDAQ", "sector": "SSD컨트롤러·반도체", "price": 17800, "market_cap_eok": 8700, "eps": -850, "bps": 5900, "per": None, "pbr": 3.02, "roe": -14.4},
    {"ticker": "277810", "name": "레인보우로보틱스", "market": "KOSDAQ", "sector": "로봇·자동화", "price": 265000, "market_cap_eok": 51400, "eps": 2800, "bps": 14500, "per": 94.6, "pbr": 18.28, "roe": 19.3},
    {"ticker": "009540", "name": "HD한국조선해양", "market": "KOSPI", "sector": "조선·해양", "price": 218000, "market_cap_eok": 154300, "eps": 18400, "bps": 158000, "per": 11.8, "pbr": 1.38, "roe": 11.6},
    {"ticker": "329180", "name": "HD현대중공업", "market": "KOSPI", "sector": "조선·방산", "price": 284000, "market_cap_eok": 252100, "eps": 12200, "bps": 72500, "per": 23.3, "pbr": 3.92, "roe": 16.8},
    {"ticker": "042660", "name": "한화오션", "market": "KOSPI", "sector": "조선·방산", "price": 46500, "market_cap_eok": 142500, "eps": 2150, "bps": 16800, "per": 21.6, "pbr": 2.77, "roe": 12.8},
    {"ticker": "010140", "name": "삼성중공업", "market": "KOSPI", "sector": "조선·해양", "price": 12800, "market_cap_eok": 112600, "eps": 680, "bps": 4950, "per": 18.8, "pbr": 2.59, "roe": 13.7},
    {"ticker": "247540", "name": "에코프로비엠", "market": "KOSDAQ", "sector": "2차전지", "price": 132000, "market_cap_eok": 129100, "eps": 2400, "bps": 18900, "per": 55.0, "pbr": 6.98, "roe": 12.7},
    {"ticker": "086520", "name": "에코프로", "market": "KOSDAQ", "sector": "2차전지", "price": 68500, "market_cap_eok": 91200, "eps": 1500, "bps": 16200, "per": 45.7, "pbr": 4.23, "roe": 9.3},
    {"ticker": "141080", "name": "리가켐바이오", "market": "KOSDAQ", "sector": "바이오·ADC", "price": 112000, "market_cap_eok": 40900, "eps": 2650, "bps": 14800, "per": 42.3, "pbr": 7.57, "roe": 17.9},
    {"ticker": "003230", "name": "삼양식품", "market": "KOSPI", "sector": "K-푸드", "price": 745000, "market_cap_eok": 56100, "eps": 41200, "bps": 112000, "per": 18.1, "pbr": 6.65, "roe": 36.8},
    {"ticker": "259960", "name": "크래프톤", "market": "KOSPI", "sector": "게임·AI", "price": 324000, "market_cap_eok": 155200, "eps": 23800, "bps": 138000, "per": 13.6, "pbr": 2.35, "roe": 17.2},
    {"ticker": "257720", "name": "실리콘투", "market": "KOSDAQ", "sector": "K-뷰티", "price": 34200, "market_cap_eok": 20800, "eps": 2450, "bps": 5800, "per": 14.0, "pbr": 5.90, "roe": 42.2},
    {"ticker": "278470", "name": "에이피알", "market": "KOSPI", "sector": "K-뷰티", "price": 56800, "market_cap_eok": 21600, "eps": 3650, "bps": 10200, "per": 15.6, "pbr": 5.57, "roe": 35.8},
    {"ticker": "006400", "name": "삼성SDI", "market": "KOSPI", "sector": "2차전지", "price": 268000, "market_cap_eok": 184300, "eps": 16500, "bps": 289000, "per": 16.2, "pbr": 0.93, "roe": 5.7},
    {"ticker": "051910", "name": "LG화학", "market": "KOSPI", "sector": "화학·2차전지", "price": 274000, "market_cap_eok": 193400, "eps": 15200, "bps": 421000, "per": 18.0, "pbr": 0.65, "roe": 3.6},
    {"ticker": "066570", "name": "LG전자", "market": "KOSPI", "sector": "가전·전장", "price": 94500, "market_cap_eok": 154600, "eps": 11200, "bps": 124000, "per": 8.4, "pbr": 0.76, "roe": 9.0},
    {"ticker": "009150", "name": "삼성전기", "market": "KOSPI", "sector": "MLCC·AI기판", "price": 138500, "market_cap_eok": 103400, "eps": 10400, "bps": 115000, "per": 13.3, "pbr": 1.20, "roe": 9.0},
    {"ticker": "012330", "name": "현대모비스", "market": "KOSPI", "sector": "자동차부품", "price": 248000, "market_cap_eok": 230600, "eps": 41500, "bps": 468000, "per": 6.0, "pbr": 0.53, "roe": 8.9},
    {"ticker": "000810", "name": "삼성화재", "market": "KOSPI", "sector": "금융·보험", "price": 374000, "market_cap_eok": 177200, "eps": 46200, "bps": 365000, "per": 8.1, "pbr": 1.02, "roe": 12.7},
    {"ticker": "032830", "name": "삼성생명", "market": "KOSPI", "sector": "금융·보험", "price": 98500, "market_cap_eok": 197000, "eps": 11800, "bps": 208000, "per": 8.3, "pbr": 0.47, "roe": 5.7},
    {"ticker": "138040", "name": "메리츠금융지주", "market": "KOSPI", "sector": "금융/밸류업", "price": 104500, "market_cap_eok": 199300, "eps": 12900, "bps": 62000, "per": 8.1, "pbr": 1.69, "roe": 20.8},
    {"ticker": "017670", "name": "SK텔레콤", "market": "KOSPI", "sector": "통신·AI", "price": 56400, "market_cap_eok": 121100, "eps": 5650, "bps": 58400, "per": 10.0, "pbr": 0.97, "roe": 9.7},
    {"ticker": "030200", "name": "KT", "market": "KOSPI", "sector": "통신·AI", "price": 44200, "market_cap_eok": 111400, "eps": 5100, "bps": 69200, "per": 8.7, "pbr": 0.64, "roe": 7.4},
    {"ticker": "011200", "name": "HMM", "market": "KOSPI", "sector": "해운·물류", "price": 18200, "market_cap_eok": 160300, "eps": 3250, "bps": 31800, "per": 5.6, "pbr": 0.57, "roe": 10.2},
    {"ticker": "003490", "name": "대한항공", "market": "KOSPI", "sector": "항공·운송", "price": 23800, "market_cap_eok": 87600, "eps": 3500, "bps": 28400, "per": 6.8, "pbr": 0.84, "roe": 12.3},
    {"ticker": "000100", "name": "유한양행", "market": "KOSPI", "sector": "바이오·신약", "price": 126500, "market_cap_eok": 101500, "eps": 2450, "bps": 27800, "per": 51.6, "pbr": 4.55, "roe": 8.8},
    {"ticker": "128940", "name": "한미약품", "market": "KOSPI", "sector": "바이오·신약", "price": 298000, "market_cap_eok": 38200, "eps": 14800, "bps": 94500, "per": 20.1, "pbr": 3.15, "roe": 15.7},
    {"ticker": "028300", "name": "HLB", "market": "KOSDAQ", "sector": "바이오", "price": 74200, "market_cap_eok": 97400, "eps": 1150, "bps": 8200, "per": 64.5, "pbr": 9.05, "roe": 14.0},
    {"ticker": "214150", "name": "클래시스", "market": "KOSDAQ", "sector": "미용의료기기", "price": 52400, "market_cap_eok": 34300, "eps": 2150, "bps": 6400, "per": 24.4, "pbr": 8.19, "roe": 33.6},
    {"ticker": "039030", "name": "이오테크닉스", "market": "KOSDAQ", "sector": "반도체장비", "price": 154000, "market_cap_eok": 18900, "eps": 5800, "bps": 47500, "per": 26.6, "pbr": 3.24, "roe": 12.2},
    {"ticker": "403870", "name": "HPSP", "market": "KOSDAQ", "sector": "반도체장비", "price": 32800, "market_cap_eok": 27200, "eps": 1280, "bps": 4650, "per": 25.6, "pbr": 7.05, "roe": 27.5},
    {"ticker": "036930", "name": "주성엔지니어링", "market": "KOSDAQ", "sector": "반도체장비", "price": 31400, "market_cap_eok": 14800, "eps": 2350, "bps": 12900, "per": 13.4, "pbr": 2.43, "roe": 18.2},
    {"ticker": "240810", "name": "원익IPS", "market": "KOSDAQ", "sector": "반도체장비", "price": 24500, "market_cap_eok": 12000, "eps": 1750, "bps": 19400, "per": 14.0, "pbr": 1.26, "roe": 9.0},
    {"ticker": "095340", "name": "ISC", "market": "KOSDAQ", "sector": "반도체소부장", "price": 59400, "market_cap_eok": 12500, "eps": 2650, "bps": 23500, "per": 22.4, "pbr": 2.53, "roe": 11.3},
    {"ticker": "108490", "name": "로보티즈", "market": "KOSDAQ", "sector": "로봇·액추에이터", "price": 31800, "market_cap_eok": 4100, "eps": 620, "bps": 9800, "per": 51.3, "pbr": 3.24, "roe": 6.3},
    {"ticker": "454910", "name": "두산로보틱스", "market": "KOSPI", "sector": "로봇·자동화", "price": 62500, "market_cap_eok": 40500, "eps": 550, "bps": 7100, "per": 113.6, "pbr": 8.80, "roe": 7.7},
    {"ticker": "010620", "name": "HD현대미포", "market": "KOSPI", "sector": "조선·해양", "price": 124500, "market_cap_eok": 49700, "eps": 5400, "bps": 61200, "per": 23.1, "pbr": 2.03, "roe": 8.8},
    {"ticker": "272210", "name": "한화시스템", "market": "KOSPI", "sector": "방산·우주", "price": 24800, "market_cap_eok": 46800, "eps": 1420, "bps": 12600, "per": 17.5, "pbr": 1.97, "roe": 11.3},
    {"ticker": "012510", "name": "더존비즈온", "market": "KOSPI", "sector": "AI·SaaS", "price": 63500, "market_cap_eok": 19300, "eps": 2850, "bps": 16800, "per": 22.3, "pbr": 3.78, "roe": 17.0},
    {"ticker": "035720", "name": "카카오", "market": "KOSPI", "sector": "플랫폼", "price": 42800, "market_cap_eok": 190100, "eps": 1650, "bps": 23500, "per": 25.9, "pbr": 1.82, "roe": 7.0},
    {"ticker": "352820", "name": "하이브", "market": "KOSPI", "sector": "엔터·콘텐츠", "price": 208000, "market_cap_eok": 86600, "eps": 7900, "bps": 76500, "per": 26.3, "pbr": 2.72, "roe": 10.3},
]


def build_krx_universe_index(
    session,
    val_payload=None,
    consensus_payload=None,
    prev_index=None,
    simulate_offline=False,
    max_pages=60,
    checkpoint_path=None,
):
    """
    코스피·코스닥 전 상장 종목 경량 마스터 인덱스(data/krx_universe_index.json) 생성/갱신.
    - 네이버 모바일 시가총액 API 끝까지 순회 + 네이버 PC 시가총액/KRX KIND 이중 소스 보강
    - 재시도·백오프·체크포인트 부분 저장
    - 결측 재무 업종 평균/직전 스냅샷/시총 기반 보간 + data_completeness('FULL'|'PARTIAL'|'ESTIMATED') 기록
    """
    now_str = _now_kst_str()
    by_ticker = {}

    # ETF / ETN / 인버스 / 레버리지 제외 필터 (상장 주식 보통주·우선주 중심 유지)
    etf_prefixes = (
        "KODEX ", "TIGER ", "KBSTAR ", "RISE ", "ACE ", "SOL ", "ARIRANG ", "HANARO ",
        "KOSEF ", "PLUS ", "TIMEFOLIO ", "WON ", "KINDEX ", "WOORI ", "KIWOOM ",
        "KoAct ", "1Q ", "BNK ", "HK ", "TRUSTON ", "UNICORN ", "VITA ", "마이티 ", "히어로즈 ",
    )

    def _is_non_equity_etf(nm):
        up = str(nm or "").upper()
        if any(nm.startswith(p) for p in etf_prefixes):
            return True
        if "ETN" in up or "ETF" in up:
            return True
        return False

    def _upsert(rec, prefer_existing_fin=False, is_raw_observed=True):
        tk = str(rec.get("ticker", "")).strip().zfill(6)
        if len(tk) != 6 or not tk.isdigit():
            return
        name = str(rec.get("name") or "").strip()
        if not name or _is_non_equity_etf(name):
            return
        existing = by_ticker.get(tk) or {}
        price = ve._to_float(rec.get("price"), default=0.0)
        if math.isnan(price) or price <= 0:
            price = ve._to_float(existing.get("price"), default=0.0)
        if math.isnan(price):
            price = 0.0

        def _pick_num(field, positive_only=False):
            new_v = ve._to_float(rec.get(field), default=float("nan"))
            old_v = ve._to_float(existing.get(field), default=float("nan"))
            new_ok = not math.isnan(new_v) and (new_v > 0 if positive_only else True)
            old_ok = not math.isnan(old_v) and (old_v > 0 if positive_only else True)
            if prefer_existing_fin and old_ok:
                return old_v
            if new_ok:
                return new_v
            return old_v if old_ok else None

        mcap = _pick_num("market_cap_eok", positive_only=True)
        eps = _pick_num("eps", positive_only=False)
        bps = _pick_num("bps", positive_only=True)
        per = _pick_num("per", positive_only=True)
        pbr = _pick_num("pbr", positive_only=True)
        roe = _pick_num("roe", positive_only=False)

        # 네이티브 관측 필드 추적(보간 전)
        obs_flags = dict(existing.get("_obs") or {})
        if is_raw_observed:
            if price > 0:
                obs_flags["price"] = True
            if rec.get("eps") is not None and not math.isnan(ve._to_float(rec.get("eps"), default=float("nan"))):
                obs_flags["eps"] = True
            if rec.get("bps") is not None and ve._to_float(rec.get("bps"), default=0.0) > 0:
                obs_flags["bps"] = True
            if rec.get("per") is not None and ve._to_float(rec.get("per"), default=0.0) > 0:
                obs_flags["per"] = True
            if rec.get("pbr") is not None and ve._to_float(rec.get("pbr"), default=0.0) > 0:
                obs_flags["pbr"] = True
            if rec.get("roe") is not None and not math.isnan(ve._to_float(rec.get("roe"), default=float("nan"))):
                obs_flags["roe"] = True

        # 직접 관계식 기반 1차 파생(관측치 활용)
        if eps is None and price > 0 and per and per > 0:
            eps = round(price / per, 1)
        if bps is None and price > 0 and pbr and pbr > 0:
            bps = round(price / pbr, 1)
        if per is None and price > 0 and eps and eps > 0:
            per = round(price / eps, 2)
        if pbr is None and price > 0 and bps and bps > 0:
            pbr = round(price / bps, 2)
        if roe is None and eps is not None and bps and bps > 0:
            roe = round(_clamp((eps / bps) * 100.0, -25.0, 45.0), 1)

        market = str(rec.get("market") or existing.get("market") or "KOSPI").upper()
        if market not in ("KOSPI", "KOSDAQ"):
            market = "KOSDAQ" if "KOSDAQ" in market else "KOSPI"
        raw_sector = str(rec.get("sector") or "").strip()
        old_sector = str(existing.get("sector") or "").strip()
        # '코스피'/'코스닥'/'국내주식' 같은 일반 라벨보다 구체 업종명 우선 유지
        generic_sectors = ("", "코스피", "코스닥", "국내주식")
        if raw_sector not in generic_sectors:
            sector = raw_sector
        elif old_sector not in generic_sectors:
            sector = old_sector
        else:
            sector = raw_sector or old_sector or ("코스닥" if market == "KOSDAQ" else "코스피")

        by_ticker[tk] = {
            "ticker": tk,
            "name": name,
            "market": market,
            "sector": sector,
            "price": int(round(price)) if price > 0 else 0,
            "market_cap_eok": int(round(mcap)) if mcap is not None else 0,
            "eps": round(float(eps), 1) if eps is not None else None,
            "bps": round(float(bps), 1) if bps is not None else None,
            "per": round(float(per), 2) if per is not None else None,
            "pbr": round(float(pbr), 2) if pbr is not None else None,
            "roe": round(float(roe), 1) if roe is not None else None,
            "updated_at": rec.get("updated_at") or now_str,
            "_obs": obs_flags,
        }

    # 1) 기존 마스터 인덱스 & 부트스트랩 시드 적재
    for s in (prev_index or {}).get("stocks", []) if isinstance(prev_index, dict) else []:
        if isinstance(s, dict):
            _upsert(s, is_raw_observed=(s.get("data_completeness") == "FULL"))
    for s in KRX_UNIVERSE_BOOTSTRAP_SEEDS:
        _upsert(s, is_raw_observed=True)

    # 2) 온라인 실행 시 이중 소스(네이버 모바일 전 페이지 + 네이버 PC 시가총액 + KRX KIND 상장법인목록) 수집
    live_scraped = 0
    if not simulate_offline:
        for market_code in ("KOSPI", "KOSDAQ"):
            seen_empty = 0
            seen_mkt_tickers = set()
            total_pages = max_pages
            for page in range(1, max_pages + 1):
                if page > total_pages:
                    break
                rows, total_cnt = _fetch_krx_market_page(session, market_code, page=page, page_size=100)
                if page == 1 and total_cnt > 0:
                    total_pages = min(max_pages, int(math.ceil(total_cnt / 100.0)) + 1)
                if not rows:
                    seen_empty += 1
                    if seen_empty >= 3:
                        break
                    continue
                seen_empty = 0
                new_in_page = 0
                for r in rows:
                    if not isinstance(r, dict):
                        continue
                    tk = str(r.get("itemCode") or r.get("ticker") or "").strip().zfill(6)
                    nm = str(r.get("stockName") or r.get("name") or "").strip()
                    if len(tk) != 6 or not tk.isdigit() or not nm:
                        continue
                    if tk not in seen_mkt_tickers:
                        seen_mkt_tickers.add(tk)
                        new_in_page += 1
                    price = ve._to_float(r.get("closePrice"), default=0.0)
                    mcap_raw = ve._to_float(r.get("marketValue"), default=float("nan"))
                    mcap_eok = None
                    if not math.isnan(mcap_raw) and mcap_raw > 0:
                        mcap_eok = mcap_raw / 1e8 if mcap_raw > 1e8 else mcap_raw
                    per_v = ve._to_float(r.get("per"), default=float("nan"))
                    pbr_v = ve._to_float(r.get("pbr"), default=float("nan"))
                    eps_v = ve._to_float(r.get("eps"), default=float("nan"))
                    bps_v = ve._to_float(r.get("bps"), default=float("nan"))
                    roe_v = ve._to_float(r.get("roe"), default=float("nan"))
                    _upsert(
                        {
                            "ticker": tk,
                            "name": nm,
                            "market": market_code,
                            "sector": r.get("industryName") or r.get("sector") or ("코스닥" if market_code == "KOSDAQ" else "코스피"),
                            "price": price,
                            "market_cap_eok": mcap_eok,
                            "eps": None if math.isnan(eps_v) else eps_v,
                            "bps": None if math.isnan(bps_v) else bps_v,
                            "per": None if (math.isnan(per_v) or per_v <= 0) else per_v,
                            "pbr": None if (math.isnan(pbr_v) or pbr_v <= 0) else pbr_v,
                            "roe": None if math.isnan(roe_v) else roe_v,
                            "updated_at": now_str,
                        },
                        is_raw_observed=True,
                    )
                    live_scraped += 1
                if checkpoint_path and page % 10 == 0 and by_ticker:
                    try:
                        _write_json_atomic(
                            f"{checkpoint_path}.checkpoint",
                            {"updated_at": now_str, "count": len(by_ticker), "market": market_code, "page": page},
                        )
                    except Exception:
                        pass
                if len(rows) < 100 or new_in_page == 0:
                    break

            # 2차 보강(A): 네이버 PC 시가총액(sise_market_sum)으로 PER·ROE·누락종목 보강
            if len(seen_mkt_tickers) < (700 if market_code == "KOSPI" else 1300):
                pc_rows = _fetch_naver_sise_market_sum_all(session, market_code, max_pages=45)
                for pr in pc_rows:
                    _upsert({**pr, "updated_at": now_str}, is_raw_observed=True)
                    live_scraped += 1
            else:
                # 상위 시총 종목들의 PER/ROE 보강 (네이버 모바일 marketValue 응답은 per/roe가 비어있는 경우가 많음)
                pc_rows = _fetch_naver_sise_market_sum_all(session, market_code, max_pages=45)
                for pr in pc_rows:
                    _upsert({**pr, "updated_at": now_str}, is_raw_observed=True)

            # 2차 보강(B): KRX 공식 KIND 상장법인목록으로 누락 종목·정식 업종명(sector) 병합
            kind_rows = _fetch_krx_kind_corp_list(session, market_code)
            for kr in kind_rows:
                _upsert({**kr, "updated_at": now_str}, prefer_existing_fin=True, is_raw_observed=False)
                if kr["ticker"] not in seen_mkt_tickers:
                    live_scraped += 1

    # 3) valuation_data.json 및 consensus_cache.json 정밀 재무·롤링 선행(FY+1E/FY+2E) 추정치로 최우선 병합
    for st in ((val_payload or {}).get("valuation") or {}).get("stocks", []) or []:
        if isinstance(st, dict) and st.get("ticker"):
            _upsert(st, is_raw_observed=True)
    for tk, c_rec in ((consensus_payload or {}).get("tickers") or {}).items():
        if isinstance(c_rec, dict):
            _upsert(
                {
                    "ticker": c_rec.get("ticker") or tk,
                    "name": c_rec.get("name"),
                    "market": c_rec.get("market"),
                    "sector": c_rec.get("sector"),
                    "price": c_rec.get("price"),
                    "market_cap_eok": c_rec.get("market_cap_eok"),
                    "eps": c_rec.get("forward_eps") or c_rec.get("eps"),
                    "bps": c_rec.get("bps"),
                    "per": c_rec.get("forward_per") or c_rec.get("per"),
                    "pbr": c_rec.get("pbr"),
                    "roe": c_rec.get("forward_roe") or c_rec.get("roe"),
                    "updated_at": c_rec.get("updated_at") or now_str,
                },
                is_raw_observed=True,
            )

    # 4) 업종별 관측 중앙값 집계 -> 결측 재무 자동 보간 & data_completeness('FULL'|'PARTIAL'|'ESTIMATED') 부여
    sector_stats = {}
    for rec in by_ticker.values():
        sk = ve._classify_sector_bucket(rec["name"], rec["sector"])
        bucket = sector_stats.setdefault(sk, {"per": [], "pbr": [], "roe": []})
        if rec.get("per") and 2.5 <= rec["per"] <= 60.0:
            bucket["per"].append(float(rec["per"]))
        if rec.get("pbr") and 0.25 <= rec["pbr"] <= 12.0:
            bucket["pbr"].append(float(rec["pbr"]))
        if rec.get("roe") is not None and -15.0 <= rec["roe"] <= 40.0:
            bucket["roe"].append(float(rec["roe"]))

    def _median_or(vals, default_val):
        if not vals:
            return default_val
        s_vals = sorted(vals)
        mid = len(s_vals) // 2
        return s_vals[mid] if len(s_vals) % 2 == 1 else (s_vals[mid - 1] + s_vals[mid]) / 2.0

    sector_medians = {}
    for sk, bench in ve.SECTOR_BENCHMARKS.items():
        st_b = sector_stats.get(sk, {})
        sector_medians[sk] = {
            "per": round(_median_or(st_b.get("per"), bench["per"]), 2),
            "pbr": round(_median_or(st_b.get("pbr"), bench["pbr"]), 2),
            "roe": round(_median_or(st_b.get("roe"), max(6.5, bench["pbr"] * 6.0)), 1),
        }

    finalized = []
    comp_counts = {"FULL": 0, "PARTIAL": 0, "ESTIMATED": 0}
    for rec in by_ticker.values():
        obs = rec.pop("_obs", {}) or {}
        sk = ve._classify_sector_bucket(rec["name"], rec["sector"])
        med = sector_medians.get(sk, {"per": 14.0, "pbr": 1.6, "roe": 10.0})

        price = int(rec.get("price") or 0)
        mcap = int(rec.get("market_cap_eok") or 0)
        # 시세가 누락된 비상장/정지/KIND전용 종목도 계산 누락(null) 방지를 위해 최소 기준가 보간
        if price <= 0:
            price = max(1000, min(50000, int(round(max(mcap, 100) * 10))))
            rec["price"] = price

        eps = rec.get("eps")
        bps = rec.get("bps")
        per = rec.get("per")
        pbr = rec.get("pbr")
        roe = rec.get("roe")

        has_obs_price = bool(obs.get("price"))
        has_obs_fin_count = sum(1 for k in ("eps", "bps", "per", "pbr", "roe") if obs.get(k))

        if has_obs_price and (obs.get("eps") or obs.get("per")) and (obs.get("bps") or obs.get("pbr") or obs.get("roe")):
            completeness = "FULL"
        elif has_obs_price and has_obs_fin_count >= 1:
            completeness = "PARTIAL"
        else:
            completeness = "ESTIMATED"

        # 업종 중앙값·시총 기반 결측 보간 (모든 종목에 유효 eps/bps/per/pbr/roe 보장)
        # 관측된 PER과 ROE가 둘 다 있으면 BPS = EPS / (ROE/100)로 정밀 역산 가능
        if eps is None and per and per > 0:
            eps = round(price / per, 1)
        if bps is None and eps and eps > 0 and roe and roe > 1.0:
            est_bps = eps / (roe / 100.0)
            if price * 0.05 <= est_bps <= price * 20.0:
                bps = round(est_bps, 1)
        if roe is None:
            if eps is not None and bps and bps > 0:
                roe = round(_clamp((eps / bps) * 100.0, -25.0, 40.0), 1)
            else:
                roe = med["roe"]
        if pbr is None or pbr <= 0:
            if bps and bps > 0:
                pbr = round(price / bps, 2)
            else:
                est_pbr = _clamp(max(0.55, roe / 8.5), 0.55, 3.8) if roe > 0 else med["pbr"]
                pbr = round((est_pbr + med["pbr"]) / 2.0, 2)
        if bps is None or bps <= 0:
            bps = round(price / max(pbr, 0.4), 1)
        if per is None or per <= 0:
            if eps and eps > 0:
                per = round(price / eps, 2)
            else:
                per = med["per"]
        if eps is None:
            eps = round(price / max(per, 3.0), 1)

        rec["eps"] = round(float(eps), 1)
        rec["bps"] = round(float(bps), 1)
        rec["per"] = round(float(per), 2)
        rec["pbr"] = round(float(pbr), 2)
        rec["roe"] = round(float(roe), 1)
        rec["data_completeness"] = completeness
        comp_counts[completeness] += 1
        finalized.append(rec)

    stocks_list = sorted(
        finalized,
        key=lambda x: (-(x.get("market_cap_eok") or 0), x.get("ticker", "")),
    )
    kospi_cnt = sum(1 for x in stocks_list if x.get("market") == "KOSPI")
    kosdaq_cnt = sum(1 for x in stocks_list if x.get("market") == "KOSDAQ")
    is_live = live_scraped > 0

    if checkpoint_path and os.path.exists(f"{checkpoint_path}.checkpoint"):
        try:
            os.remove(f"{checkpoint_path}.checkpoint")
        except Exception:
            pass

    payload = {
        "schema_version": "track-radar-krx-universe/1.1",
        "updated_at": now_str,
        "source": "track-radar/update_daily_radar.py",
        "stale_fallback": not is_live,
        "total_count": len(stocks_list),
        "kospi_count": kospi_cnt,
        "kosdaq_count": kosdaq_cnt,
        "completeness_stats": comp_counts,
        "stocks": stocks_list,
    }
    return payload, is_live


def enrich_target_tickers_into_cache(
    session,
    target_tickers,
    prev_cache=None,
    universe_payload=None,
    req_return_pct=8.5,
    simulate_offline=False,
):
    """
    workflow_dispatch의 target_ticker 수동 실행 시 해당 종목의 롤링 선행(FY+1E/FY+2E) 컨센서스 + DART 재무를 즉시 파싱해
    data/consensus_cache.json에 누적 저장.
    """
    raw_list = [t.strip().zfill(6) for t in re.split(r"[,\s]+", str(target_tickers or "")) if t.strip()]
    clean_tickers = [t for t in raw_list if len(t) == 6 and t.isdigit()]
    if not clean_tickers:
        return prev_cache, 0

    now_str = _now_kst_str()
    cache = dict(prev_cache) if isinstance(prev_cache, dict) else {
        "schema_version": "track-radar-consensus-cache/1.0",
        "updated_at": now_str,
        "source": "track-radar/update_daily_radar.py",
        "stale_fallback": False,
        "tickers": {},
    }
    tickers_map = dict(cache.get("tickers") or {})
    uni_map = {
        str(s.get("ticker", "")).zfill(6): s
        for s in ((universe_payload or {}).get("stocks") or [])
        if isinstance(s, dict) and s.get("ticker")
    }

    dart_key = os.environ.get("DART_API_KEY", "").strip()
    corp_map = _load_dart_corp_code_map(session, dart_key, simulate_offline=simulate_offline) if dart_key else {}
    enriched_count = 0

    for tk in clean_tickers:
        try:
            u_info = uni_map.get(tk) or {}
            prev_e = tickers_map.get(tk) or CONSENSUS_CACHE_SEED_TICKERS.get(tk) or {}
            name = prev_e.get("name") or u_info.get("name") or tk
            sector = prev_e.get("sector") or u_info.get("sector") or "국내주식"

            cns = _fetch_public_consensus_table(session, tk, simulate_offline=simulate_offline)
            raw_nv = None
            if not simulate_offline and session is not None:
                try:
                    raw_nv = ve.fetch_naver_stock_data(session, tk)
                except Exception:
                    raw_nv = None

            dart_info = None
            if dart_key and tk in corp_map:
                dart_info = _fetch_dart_financial_supplement(session, dart_key, corp_map[tk], tk, simulate_offline=simulate_offline)
                if dart_info and dart_info.get("dart_corp_name") and name == tk:
                    name = dart_info["dart_corp_name"]

            price = int(round(float(
                (raw_nv or {}).get("price")
                or u_info.get("price")
                or prev_e.get("price")
                or 0
            )))
            if price <= 0:
                print(f"[경고] target_ticker({tk}) 현재가 미확인 → 건너뜀")
                continue

            base_eps = float(
                (dart_info or {}).get("dart_eps")
                or (raw_nv or {}).get("eps")
                or u_info.get("eps")
                or prev_e.get("eps")
                or 0
            )
            base_bps = float(
                (dart_info or {}).get("dart_bps")
                or (raw_nv or {}).get("bps")
                or u_info.get("bps")
                or prev_e.get("bps")
                or 0
            )
            base_roe = float(
                (dart_info or {}).get("dart_roe")
                or (raw_nv or {}).get("roe")
                or u_info.get("roe")
                or prev_e.get("roe")
                or 12.0
            )

            now_dt = datetime.now(ve.KST)
            ry = get_rolling_estimate_years(now_dt)
            estimates = _synthesize_yearly_estimates(
                price=price,
                base_eps=base_eps,
                base_bps=base_bps,
                base_roe=base_roe,
                eps_growth_2y=prev_e.get("consensus_eps_growth_2y"),
                live_estimates=(cns or {}).get("estimates"),
                prev_estimates=prev_e.get("estimates"),
                ref_dt=now_dt,
            )
            picked = _pick_preferred_forward_estimate(estimates, price=price, ref_dt=now_dt)
            e_fy1 = estimates.get(ry["fy1"]) or {}
            e_fy2 = estimates.get(ry["fy2"]) or {}
            fwd_eps = picked["forward_eps"] or (cns or {}).get("forward_eps") or (base_eps if base_eps > 0 else None)
            fwd_per = picked["forward_per"] or (cns or {}).get("forward_per") or (round(price / float(fwd_eps), 2) if (fwd_eps and float(fwd_eps) > 0) else 15.0)
            fwd_roe = picked["forward_roe"] if picked["forward_roe"] is not None else ((cns or {}).get("forward_roe") or base_roe)
            target_per = float(prev_e.get("target_per") or (fwd_per if (fwd_per and 3.0 <= float(fwd_per) <= 35.0) else 15.0))
            derived_g = (
                round(((float(e_fy2["eps"]) / float(e_fy1["eps"])) - 1.0) * 100.0, 1)
                if (e_fy1.get("eps") and e_fy2.get("eps") and float(e_fy1["eps"]) > 0)
                else prev_e.get("consensus_eps_growth_2y")
            )
            rev_hint = prev_e.get("revision_trend") or ("UP" if (derived_g is not None and float(derived_g) >= 20.0) else "FLAT")

            calc_eps = float(fwd_eps or base_eps or 0)
            calc_bps = float(picked["forward_bps"] or base_bps or 0)
            calc_roe = float(fwd_roe if fwd_roe is not None else base_roe)
            models = ve.compute_stock_models(
                price=price,
                eps=calc_eps,
                bps=calc_bps,
                roe_pct=calc_roe,
                target_per=target_per,
                req_return_pct=req_return_pct,
                sector=sector,
                adaptive_weights=True,
                one_off_defense=True,
                forward_eps_growth_2y=derived_g,
                revision_trend=rev_hint,
                forward_basis="CONSENSUS" if cns else "FALLBACK",
            )
            fwd_calc = ve.compute_forward_valuation(
                stock={
                    "ticker": tk,
                    "name": name,
                    "sector": sector,
                    "price": price,
                    "eps": calc_eps,
                    "bps": calc_bps,
                    "roe": calc_roe,
                    "target_per": target_per,
                    "weights_pct": models.get("weights_used_pct"),
                    "consensus_roe_1y": fwd_roe,
                    "consensus_eps_growth_2y": derived_g,
                    "revision_trend": rev_hint,
                },
                trailing_calc=models,
                req_return_pct=req_return_pct,
            )

            tickers_map[tk] = {
                "ticker": tk,
                "name": name,
                "market": u_info.get("market") or prev_e.get("market") or "KOSPI",
                "sector": sector,
                "price": price,
                "market_cap_eok": u_info.get("market_cap_eok") or prev_e.get("market_cap_eok") or 0,
                "eps": round(calc_eps, 1),
                "bps": round(calc_bps, 1),
                "per": round(float(fwd_per), 2) if fwd_per else 0.0,
                "roe": round(calc_roe, 1),
                "target_per": round(target_per, 1),
                "estimates": estimates,
                "forward_estimate_year": picked["year"] or ry["fy1"],
                "forward_eps": round(float(fwd_eps), 1) if fwd_eps is not None else None,
                "forward_per": round(float(fwd_per), 2) if fwd_per is not None else None,
                "forward_roe": round(float(fwd_roe), 1) if fwd_roe is not None else None,
                "consensus_eps_growth_2y": round(float(derived_g), 1) if derived_g is not None else None,
                "forward_fair_value": int(round(float(fwd_calc.get("forward_fair_value") or models.get("fair_price") or price))),
                "forward_upside_pct": round(float(fwd_calc.get("forward_upside_pct") or 0.0), 1),
                "forward_basis": fwd_calc.get("forward_basis") or "CONSENSUS",
                "revision_trend": fwd_calc.get("revision_trend") or rev_hint,
                "valuation_source": "NAVER_CONSENSUS" if cns else ("DART_FIN" if (dart_info and dart_info.get("ok")) else "STALE_CACHE"),
                "dart_enriched": bool(dart_info and dart_info.get("ok")),
                "data_status": "OK",
                "stale_fallback": False,
                "updated_at": now_str,
            }
            enriched_count += 1
            print(f"✅ target_ticker({tk}/{name}) {ry['fy1']}/{ry['fy2']} 컨센서스·DART 누적 저장 완료")
        except Exception as exc:
            print(f"[경고] target_ticker({tk}) 개별 파싱 실패: {exc}")

    ry_top = get_rolling_estimate_years()
    cache["tickers"] = tickers_map
    cache["updated_at"] = now_str
    cache["base_year"] = ry_top["base_year"]
    cache["rolling_estimate_years"] = list(ry_top["estimate_keys"])
    cache["preferred_forward_year"] = ry_top["fy1"]
    cache["cache_ttl_days"] = CONSENSUS_CACHE_TTL_DAYS
    cache["expires_at"] = (datetime.now(ve.KST) + timedelta(days=CONSENSUS_CACHE_TTL_DAYS)).strftime("%Y-%m-%d %H:%M KST")
    cache["stats"] = {
        **(cache.get("stats") or {}),
        "total_tickers": len(tickers_map),
        "target_ticker_enriched": enriched_count,
    }
    return cache, enriched_count


def _sync_market_data_safely() -> None:
    """stock-money 유동성 스냅샷(data/market_data.json)을 원격에서 동기화한다.
    - .github/workflows 수정 없이 파이썬 진입점에서 실행하기 위한 단계.
    - 어떤 이유로 실패하더라도 기존 스냅샷을 유지하고 레이더 파이프라인은 정상 진행한다.
    - `python scripts/update_daily_radar.py` 실행과 모듈 import 모두 지원.
    """
    try:
        if SCRIPT_DIR not in sys.path:
            sys.path.insert(0, SCRIPT_DIR)
        from sync_market_data import sync_market_data

        sync_market_data()
    except Exception as exc:
        print(f"⚠ market_data.json 동기화 실패 — 기존 스냅샷을 유지하고 계속 진행합니다: {exc}")


def main():
    parser = argparse.ArgumentParser(description="추적 레이더 일간 자동 갱신 + KRX 전종목 인덱스 파이프라인")
    parser.add_argument("--watchlist", default="data/watchlist.json", help="관심종목 JSON 경로")
    parser.add_argument("--driver-map", default="data/driver_map.json", help="드라이버 맵 JSON 경로")
    parser.add_argument("--valuation-out", default="data/valuation_data.json", help="valuation_data.json 출력 경로")
    parser.add_argument("--signals-out", default="data/driver_signals.json", help="driver_signals.json 출력 경로")
    parser.add_argument("--consensus-cache-out", default="data/consensus_cache.json", help="consensus_cache.json 출력 경로")
    parser.add_argument("--universe-out", default="data/krx_universe_index.json", help="krx_universe_index.json 출력 경로")
    parser.add_argument("--target-ticker", default="", help="수동 즉시 파싱할 특정 종목코드(예: 347700, 쉼표 구분 가능)")
    parser.add_argument("--req-return", type=float, default=8.5, help="요구수익률 할인율(%) 기본값")
    parser.add_argument("--skip-scan", action="store_true", help="전수 섹터 스캔 생략(빠른 갱신)")
    parser.add_argument("--dry-run", action="store_true", help="파일을 저장하지 않고 결과 요약만 출력")
    parser.add_argument("--simulate-offline", action="store_true", help="외부 장애/폴백 방어 동작 테스트용")
    args = parser.parse_args()

    _sync_market_data_safely()

    watchlist_cfg = _load_json_safe(args.watchlist, {"required_return_pct": args.req_return, "stocks": []})
    driver_map = _load_json_safe(args.driver_map, {"drivers": []})
    prev_val = _load_json_safe(args.valuation_out, None)
    prev_sig = _load_json_safe(args.signals_out, None)
    prev_cns = _load_json_safe(args.consensus_cache_out, None)
    prev_uni = _load_json_safe(args.universe_out, None)
    req_ret = float((watchlist_cfg or {}).get("required_return_pct", args.req_return))

    session = ve.requests.Session()

    # 수동 target_ticker 지정 시 해당 종목만 초고속으로 롤링 선행(FY+1E/FY+2E) 컨센서스·DART 수집 후 누적 저장
    if str(args.target_ticker or "").strip():
        ry_cli = get_rolling_estimate_years()
        print(f"▶ [ON-DEMAND] target_ticker={args.target_ticker} {ry_cli['fy1']}/{ry_cli['fy2']} 컨센서스·DART 즉시 수집")
        cns_payload, enriched_cnt = enrich_target_tickers_into_cache(
            session=session,
            target_tickers=args.target_ticker,
            prev_cache=prev_cns,
            universe_payload=prev_uni,
            req_return_pct=req_ret,
            simulate_offline=args.simulate_offline,
        )
        uni_payload, _ = build_krx_universe_index(
            session=session,
            val_payload=prev_val,
            consensus_payload=cns_payload,
            prev_index=prev_uni,
            simulate_offline=True,
        )
        if args.dry_run:
            print(f"[DRY-RUN] target_ticker enriched={enriched_cnt}, consensus_total={len((cns_payload or {}).get('tickers', {}))}")
            return
        _write_json_atomic(args.consensus_cache_out, cns_payload)
        _write_json_atomic(args.universe_out, uni_payload)
        print(f"✅ target_ticker 누적 저장 완료: {args.consensus_cache_out} (enriched={enriched_cnt})")
        return

    print(f"▶ [1/4] valuation_data.json 일간 갱신 시작 (watchlist={args.watchlist}, driver_map={args.driver_map})")
    val_payload, stock_aux, val_live = update_valuation_snapshot(
        session=session,
        watchlist_cfg=watchlist_cfg,
        driver_map=driver_map,
        prev_val_data=prev_val,
        req_return_pct=req_ret,
        skip_scan=args.skip_scan,
        simulate_offline=args.simulate_offline,
    )

    print("▶ [2/4] driver_signals.json 일간 갱신 시작 (6개 드라이버 · 대장주 TOP 3 · 파생주 매칭)")
    sig_payload, sig_live = update_driver_signals(
        driver_map=driver_map,
        val_payload=val_payload,
        stock_aux=stock_aux,
        prev_signals_data=prev_sig,
        val_was_live=val_live,
    )

    print(f"▶ [3/4] consensus_cache.json 일간 갱신 시작 (out={args.consensus_cache_out})")
    cns_payload, cns_live = update_consensus_cache(
        session=session,
        val_payload=val_payload,
        watchlist_cfg=watchlist_cfg,
        driver_map=driver_map,
        prev_cache=prev_cns,
        req_return_pct=req_ret,
        simulate_offline=args.simulate_offline,
    )

    print(f"▶ [4/4] krx_universe_index.json 코스피·코스닥 전종목 마스터 인덱스 갱신 시작 (out={args.universe_out})")
    uni_payload, uni_live = build_krx_universe_index(
        session=session,
        val_payload=val_payload,
        consensus_payload=cns_payload,
        prev_index=prev_uni,
        simulate_offline=args.simulate_offline,
        checkpoint_path=args.universe_out,
    )

    if args.dry_run:
        print(
            f"[DRY-RUN] valuation(live={val_live}, stocks={len((val_payload.get('valuation') or {}).get('stocks', []))}) | "
            f"signals(live={sig_live}, drivers={len(sig_payload.get('signals', []))}) | "
            f"consensus_cache(live={cns_live}, tickers={len(cns_payload.get('tickers', {}))}) | "
            f"krx_universe(live={uni_live}, total={uni_payload.get('total_count', 0)})"
        )
        return

    _write_json_atomic(args.valuation_out, val_payload)
    _write_json_atomic(args.signals_out, sig_payload)
    _write_json_atomic(args.consensus_cache_out, cns_payload)
    _write_json_atomic(args.universe_out, uni_payload)
    print(
        f"✅ 저장 완료: {args.valuation_out} (stale={val_payload.get('stale_fallback')}) / "
        f"{args.signals_out} (stale={sig_payload.get('stale_fallback')}) / "
        f"{args.consensus_cache_out} (tickers={len(cns_payload.get('tickers', {}))}) / "
        f"{args.universe_out} (total={uni_payload.get('total_count', 0)})"
    )


if __name__ == "__main__":
    main()
