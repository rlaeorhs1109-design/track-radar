#!/usr/bin/env python3
"""
Phase 2: 추적 레이더 독립 밸류에이션 에이전트 (agents/valuation_agent.py)
- data/krx_universe_index.json (2,711종목) + data/consensus_cache.json 기반
- scripts/valuation_engine.py의 계산 함수를 재사용해 1층(현재 적정가)과 2층(1Y/2Y/3Y 보수·기본·폭발 시나리오) 산출
- 단일 종목 진단(evaluate_ticker), 포트폴리오 일괄 진단(evaluate_portfolio),
  섹터별 저평가 TOP10, 이상치·리스크 자동 태깅 및 reports/valuation_agent_latest.json 저장
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import types
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(ROOT_DIR, "scripts")
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

UNIVERSE_INDEX_PATH = os.path.join(DATA_DIR, "krx_universe_index.json")
CONSENSUS_CACHE_PATH = os.path.join(DATA_DIR, "consensus_cache.json")
MA_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "ma_snapshots.json")
DEFAULT_REPORT_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")

DEFAULT_PORTFOLIO_TICKERS = ["353200", "003670", "487240", "207940", "005930"]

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

_DATA_CACHE: dict | None = None


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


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


def _compute_tier2_projection(
    price: float,
    base_fair: float,
    roe: float,
    consensus_eps_growth_2y: float | None,
    upside_disabled: bool,
    macro_signal: str = "ALLOW",
) -> dict:
    sig = str(macro_signal or "ALLOW").upper()
    g_mult = 0.78 if sig == "BLOCK" else (0.90 if sig == "REDUCE" else 1.0)
    if consensus_eps_growth_2y is not None and math.isfinite(consensus_eps_growth_2y):
        g_base = round(max(4.0, min(28.0, consensus_eps_growth_2y * 0.85)) * g_mult, 1)
    else:
        g_base = round(max(4.0, min(22.0, (roe * 0.55 if roe > 0 else 5.0))) * g_mult, 1)
    g_cons = round(max(-10.0, min(14.0, g_base * 0.50)), 1)
    g_exp = round(max(14.0, min(42.0, max(g_base * 1.35, g_base + 8.0) * g_mult)), 1)

    def _r10(v: float) -> int:
        return max(10, int(round(v / 10.0) * 10))

    proj: dict = {"upside_disabled": upside_disabled, "macro_signal": sig}
    mults = {1: (0.90, 1.00, 1.12, 1.9), 2: (0.87, 1.03, 1.24, 2.5), 3: (0.84, 1.06, 1.36, 3.2)}
    anchor = max(float(base_fair), price * 0.65)
    for yr, (mc, mb, me, cap_m) in mults.items():
        c_v = _r10(anchor * ((1.0 + g_cons / 100.0) ** (yr * 0.75)) * mc)
        b_v = _r10(max(anchor * ((1.0 + g_base / 100.0) ** (yr * 0.82)) * mb, c_v))
        if upside_disabled:
            e_v = None
        else:
            e_v = _r10(max(min(max(anchor, price) * ((1.0 + g_exp / 100.0) ** (yr * 0.85)) * me, price * cap_m), b_v * 1.08))
        proj[f"{yr}Y"] = {
            "conservative": c_v,
            "base": b_v,
            "explosive": e_v,
            "explosive_upside_pct": round(((e_v / price) - 1.0) * 100.0, 1) if (e_v and price > 0) else None,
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


def evaluate_ticker(ticker: str, macro_signal: str = "ALLOW", req_return_pct: float = 8.5) -> dict | None:
    """
    단일 종목(6자리 코드 또는 종목명)에 대해 1층 현재 적정가 + 2층 1Y/2Y/3Y 시나리오 + 이상치 태그 산출.
    scripts/valuation_engine.py의 핵심 수식 함수를 재사용한다.
    """
    bundle = _load_data_bundle()
    raw = str(ticker or "").strip()
    if not raw:
        return None

    tk = _pad_ticker(raw)
    # ETF 전용 평가 분기 (개별주 S-RIM/PER/PBR 모델 비적용, 별도 ETF 태그 부여)
    etf_meta = KNOWN_ETFS.get(tk) or next(
        (v for v in KNOWN_ETFS.values() if v["name"].lower() == raw.lower()),
        None,
    )
    if etf_meta:
        etf_tk = etf_meta["ticker"]
        ma_rec = bundle["ma_by_ticker"].get(etf_tk) or {}
        etf_price = int(round(float(ma_rec.get("close_price") or 0)))
        if etf_price <= 0:
            etf_price = 10000
        close_dt = ma_rec.get("ma_as_of") or bundle["market_close_date"]
        price_as_of = bundle["price_as_of"] or (f"{close_dt} 장종료" if close_dt else "")
        tier2 = _compute_tier2_projection(
            price=float(etf_price),
            base_fair=float(etf_price),
            roe=14.0,
            consensus_eps_growth_2y=15.0,
            upside_disabled=False,
            macro_signal=macro_signal,
        )
        return {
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
                "note": "ETF 바스켓 상품 — 시장가(종가) 기준, 추세·수급으로 평가",
            },
            "tier2_projection": tier2,
            "hard_filter": {
                "safety_pass": True,
                "excluded": False,
                "exclusion_reasons": [],
            },
            "anomaly_tags": ["ETF_ASSET"],
            "anomaly_reasons": ["ETF 상품 — 개별주 섹터 편중 집계에서 별도 태그로 분리"],
        }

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

    if cns:
        # 27E/28E 컨센서스 캐시 + 최신 종가 결합 -> valuation_engine.py 함수 재사용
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
            macro_signal=macro_signal,
        )
        data_completeness = "FULL"
        is_interpolated = False
        valuation_source = "CONSENSUS_CACHE"
        srim_p = fwd.get("forward_srim_price") or calc.get("srim_price")
        per_p = fwd.get("forward_per_price") or calc.get("per_price")
        pbr_p = fwd.get("forward_pbr_price") or calc.get("pbr_price")
        fwd_basis = str(cns.get("forward_basis") or fwd.get("forward_basis") or "CONSENSUS")
        fwd_year = cns.get("forward_estimate_year") or "2027E"
    else:
        # KRX 마스터 인덱스 전용 종목 -> valuation_engine.evaluate_universe_stock() 직접 재사용
        stock_in = dict(uni)
        if current_price > 0:
            stock_in["price"] = current_price
        ev = ve.evaluate_universe_stock(stock_in, req_return_pct=req_return_pct, macro_signal=macro_signal)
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
        raw_proj = ev.get("rerating_projection") or {}
        tier2 = {
            "upside_disabled": bool(raw_proj.get("upside_disabled")),
            "macro_signal": str(macro_signal or "ALLOW").upper(),
        }
        for yr_k in ("1Y", "2Y", "3Y"):
            yr_d = raw_proj.get(yr_k) or {}
            exp_v = yr_d.get("explosive")
            tier2[yr_k] = {
                "conservative": yr_d.get("conservative"),
                "base": yr_d.get("base"),
                "explosive": exp_v,
                "explosive_upside_pct": round(((exp_v / current_price) - 1.0) * 100.0, 1) if (exp_v and current_price > 0) else None,
            }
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

    # PROP-EXTREME-GAP-CAP (제안 전용 수동 점검 메모 — 계산식 자동 변경·자동 캡 금지)
    manual_review_note = None
    if float(tier1_upside) <= -60.0:
        ratio_3y_to_1f = (
            round(float(tier2_3y_exp) / float(tier1_fair), 2)
            if (tier2_3y_exp and tier1_fair > 0)
            else None
        )
        cns_updated_at = (cns or {}).get("updated_at") or (bundle.get("cns_doc") or {}).get("updated_at") or ""
        cns_stale = bool((cns or {}).get("stale_fallback"))
        needs_source_check = bool(
            valuation_source != "CONSENSUS_CACHE" or not cns_updated_at or cns_stale
        )
        pbr_now = round(float(current_price) / float(bps), 2) if (bps and float(bps) > 0) else None
        bps_txt = (
            f"현재가 {current_price:,}원 대비 BPS {int(round(float(bps))):,}원(PBR {pbr_now}x)"
            if (bps and float(bps) > 0)
            else "BPS 미확보"
        )
        manual_review_note = {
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
                else f"컨센서스 캐시 기준일({cns_updated_at}) 정상 — 추정치(27E/28E) 최신성 수동 대조 권장"
            ),
            "bps_anchor_proposal": (
                f"{bps_txt} · ROE {round(roe, 1)}% 구간에서 순자산(BPS·PBR) 하한 앵커 점검 제안 (계산식 미변경)"
            ),
        }

    return {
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
        "manual_review_note": manual_review_note,
    }


def evaluate_portfolio(tickers: list[str], macro_signal: str = "ALLOW") -> list[dict]:
    """보유·관심 종목 리스트 일괄 진단."""
    results = []
    for tk in tickers:
        res = evaluate_ticker(tk, macro_signal=macro_signal)
        if res is not None:
            results.append(res)
    return results


def evaluate_sector_undervalued_top10(macro_signal: str = "ALLOW", limit: int = 10) -> dict:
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
    macro_signal: str = "ALLOW",
    output_path: str = DEFAULT_REPORT_PATH,
) -> dict:
    bundle = _load_data_bundle(force_reload=True)
    target_tickers = list(tickers) if tickers else list(DEFAULT_PORTFOLIO_TICKERS)
    portfolio_results = evaluate_portfolio(target_tickers, macro_signal=macro_signal)
    sector_top10 = evaluate_sector_undervalued_top10(macro_signal=macro_signal, limit=10)

    report = {
        "schema_version": "track-radar-valuation-agent/1.0",
        "generated_at": _now_kst_str(),
        "market_close_date": bundle["market_close_date"],
        "price_as_of": bundle["price_as_of"],
        "macro_signal": str(macro_signal or "ALLOW").upper(),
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
    rep = run_agent_report(tickers=cli_tickers, macro_signal="ALLOW", output_path=DEFAULT_REPORT_PATH)
    summary = {
        "generated_at": rep["generated_at"],
        "market_close_date": rep["market_close_date"],
        "price_as_of": rep["price_as_of"],
        "universe_count": rep["universe_count"],
        "output_path": DEFAULT_REPORT_PATH,
        "portfolio": [
            {
                "ticker": p["ticker"],
                "name": p["name"],
                "current_price": p["current_price"],
                "tier1_fair": p["tier1_current"]["fair_value"],
                "tier1_upside_pct": p["tier1_current"]["upside_pct"],
                "tier2_3y_explosive": (p["tier2_projection"].get("3Y") or {}).get("explosive"),
                "anomaly_tags": p["anomaly_tags"],
            }
            for p in rep["portfolio_diagnostics"]
        ],
        "sector_counts": rep["sector_undervalued_top10"]["counts_by_sector"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
