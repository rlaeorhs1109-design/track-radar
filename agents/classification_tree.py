#!/usr/bin/env python3
"""
1→2→3단계 적정주가 분류 트리 모듈 (agents/classification_tree.py)
- 1단계(tree_tier1): 자산군 분리("지수·테마 묶음형" vs "개별 주식") + 덩치(대형주/중형주/소형주)
  · 매월 1회(첫 영업일 장 마감 후) 갱신 고정 + 경계선 ±12% 히스테리시스 완충
  · 단기 급등락에 의한 일간 덩치 변경 금지
- 2단계(tree_tier2): 성격 자동 분류 (위에서 아래로 Waterfall)
  1) 회복 대기·경고형 (예외 즉시 경고: is_immediate_alert=True)
  2) 업황 순환형 → 장기계약·신사업 완충형 / 일반 업황 순환형
  3) 고성장형
  4) 안정·가치형 (기본값)
- 3단계(tree_tier3): 성격별 주력 계산·보조 지표·덩치 보정·행동 가이드·기준 앵커 매핑
  · 결측 지표는 반드시 null(None) 유지 (0 채움 금지)
- [가드레일] 제안·분류 메타데이터 전용 (본체 UI 미수정 · 자동 주문/자동 가중치 변경 없음)
"""

from __future__ import annotations

import json
import math
import os
import re
import statistics
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
MONTHLY_LOCK_PATH = os.path.join(DATA_DIR, "tree_monthly_lock.json")

KST = timezone(timedelta(hours=9))

TREE_SCHEMA_VERSION = "track-radar-tree/1.0"
HYSTERESIS_PCT = 12
SIZE_LARGE_EOK = 30000.0   # 3조 원
SIZE_MID_EOK = 3000.0      # 3,000억 원

# 구조적 프로필 보강 (연간 재무/수주/AI비중 공시 기반 검증된 핵심 종목 메타)
# 외부 API 결측 시에도 Waterfall 2단계가 정확히 판정되도록 최소 보강
KNOWN_STRUCTURAL_PROFILES: dict[str, dict] = {
    "353200": {
        "cyclical_sector": True,
        "ai_high_value_pct_ge_30_or_rising": True,
        "long_term_contract_or_backlog": True,
        "profit_3y_positive": True,
        "op_peak_drop_50_history": True,
        "profile_note": "FC-BGA·AI가속기 기판 비중 확대 + 글로벌 공급계약 + 최근 3년 영업이익 흑자 유지",
    },
    "005930": {
        "cyclical_sector": True,
        "ai_high_value_pct_ge_30_or_rising": True,
        "long_term_contract_or_backlog": True,
        "profit_3y_positive": True,
        "op_peak_drop_50_history": True,
        "profile_note": "HBM·AI메모리 고부가 비중 증가 + 장기공급계약 + 최근 3년 영업이익 흑자 유지",
    },
    "000660": {
        "cyclical_sector": True,
        "ai_high_value_pct_ge_30_or_rising": True,
        "long_term_contract_or_backlog": True,
        "profit_3y_positive": False,
        "op_peak_drop_50_history": True,
        "profile_note": "HBM 매출 비중 30% 이상 + 빅테크 장기공급계약",
    },
    "003670": {
        "cyclical_sector": True,
        "ai_high_value_pct_ge_30_or_rising": False,
        "long_term_contract_or_backlog": True,
        "profit_3y_positive": False,
        "op_peak_drop_50_history": True,
        "profile_note": "이차전지 양극재 업황 둔화 및 이익 저점 구간",
    },
    "207940": {
        "cyclical_sector": False,
        "high_growth_axis": True,
        "long_term_contract_or_backlog": True,
        "profit_3y_positive": True,
        "op_peak_drop_50_history": False,
        "profile_note": "글로벌 바이오 CDMO 장기 수주·고성장 축 (현재 1층 괴리율 -60% 이하로 즉시 경고 우선)",
    },
}

# 대표 코스피200 / 코스닥150 편입 종목(시총 순위 보조와 병행)
KNOWN_KOSPI200 = {
    "005930", "000660", "207940", "003670", "353200", "373220", "005380", "000270",
    "068270", "005490", "035420", "035720", "051910", "006400", "012330", "028260",
    "105560", "055550", "086790", "034020", "010120", "298040", "267260", "012450",
    "064350", "079550", "030200", "017670", "009540", "329180", "042660",
}

STYLE_TIER3_MAP: dict[str, dict] = {
    "지수·테마 묶음형": {
        "primary_formula": "묶음 수급 복리 밴드",
        "secondary_checks": ["드라이버 수급", "20/60일선", "시장 레짐"],
        "base_action_guide": "개별 EPS/BPS 대신 드라이버 수급 강도·20/60일선 정배열·시장 레짐 기준으로 분할 비중 관리",
    },
    "회복 대기·경고형": {
        "primary_formula": "순자산 하한선 + 3년 회복 보정 밴드(신뢰도 하향)",
        "secondary_checks": ["되돌림 50% 가격선", "주봉 RSI(14) 50선", "증권사 목표가 중간값", "공시·재고 점검"],
        "base_action_guide": "신규 추격 금지 · 순자산(BPS) 하한과 보조 기술·컨센서스 지표 회복 확인 후 재검증",
    },
    "장기계약·신사업 완충형": {
        "primary_formula": "초과이익(S-RIM) + 선행 PER 혼합(하락 감점 완화)",
        "secondary_checks": ["AI 비중", "장기계약", "20/60일선", "섹터 쏠림 관리"],
        "base_action_guide": "AI·장기계약 실적 방어력을 확인하되 20/60일선 추세와 섹터 상한(REDUCE 35%) 내 선별 접근",
    },
    "일반 업황 순환형": {
        "primary_formula": "PBR-ROE + 보수적 S-RIM",
        "secondary_checks": ["고점 PER 착시 경고", "재고·단가", "영업이익 낙폭"],
        "base_action_guide": "호황기 저PER 착시 경계 · 재고 소진·판가 반등 확인 전까지 보수적 비중 유지",
    },
    "고성장형": {
        "primary_formula": "장기 S-RIM + 간이 DCF 교차",
        "secondary_checks": ["목표가 중간값", "성장률 15% 유지", "수주·신제품 공시"],
        "base_action_guide": "매출·이익 성장률 15% 유지 및 수주·신제품 모멘텀 지속 여부를 분기마다 점검",
    },
    "안정·가치형": {
        "primary_formula": "PBR-ROE + 안정형 S-RIM",
        "secondary_checks": ["배당수익률", "일회성 이익 제외", "현금흐름 흑자"],
        "base_action_guide": "저평가 안전마진·배당수익률·영업현금흐름 흑자 유지 확인 시 분할 관찰",
    },
}

SIZE_ADJUSTMENT_MAP: dict[str | None, str] = {
    "대형주": "대형주 기준 유지 (표준 밴드·컨센서스 신뢰도 기본 적용)",
    "중형주": "중형주 밴드 폭 확장 (변동성 반영 상하단 범위 여유 적용)",
    "소형주": "소형주 자동 추종 축소·순자산 중심 (BPS 하한 및 유동성 점검 강화)",
    None: "ETF 묶음형 — 개별주 덩치 보정 미적용 (테마 수급·레짐 기준)",
}


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _to_float_or_none(val) -> float | None:
    if val is None or val == "":
        return None
    try:
        v = float(val)
        return None if (math.isnan(v) or math.isinf(v)) else v
    except Exception:
        return None


def _current_kst_month(ref_dt: datetime | None = None) -> str:
    dt = ref_dt if isinstance(ref_dt, datetime) else datetime.now(KST)
    return dt.strftime("%Y-%m")


def _now_kst_str(ref_dt: datetime | None = None) -> str:
    dt = ref_dt if isinstance(ref_dt, datetime) else datetime.now(KST)
    return dt.strftime("%Y-%m-%d %H:%M KST")


def load_monthly_lock(lock_path: str = MONTHLY_LOCK_PATH) -> dict:
    if not lock_path or not os.path.exists(lock_path):
        return {"schema_version": TREE_SCHEMA_VERSION, "updated_at": "", "tickers": {}}
    try:
        with open(lock_path, "r", encoding="utf-8") as f:
            doc = json.load(f)
        if isinstance(doc, dict) and isinstance(doc.get("tickers"), dict):
            return doc
    except Exception:
        pass
    return {"schema_version": TREE_SCHEMA_VERSION, "updated_at": "", "tickers": {}}


def save_monthly_lock(lock_doc: dict, lock_path: str = MONTHLY_LOCK_PATH) -> None:
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    payload = {
        "schema_version": TREE_SCHEMA_VERSION,
        "updated_at": _now_kst_str(),
        "hysteresis_pct": HYSTERESIS_PCT,
        "tickers": lock_doc.get("tickers") if isinstance(lock_doc.get("tickers"), dict) else {},
    }
    tmp_path = f"{lock_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, lock_path)


def build_index_membership_sets(uni_stocks: list[dict] | None) -> dict[str, set[str]]:
    """
    유니버스 시가총액 순위 기반으로 코스피200·코스닥150 편입 우대 대상 집합을 근사 생성.
    (KNOWN_KOSPI200 고정 목록과 합집합 처리)
    """
    kospi_rows = []
    kosdaq_rows = []
    for row in uni_stocks or []:
        if not isinstance(row, dict):
            continue
        tk = _pad_ticker(row.get("ticker", ""))
        if not tk:
            continue
        mkt = str(row.get("market") or "").upper()
        mcap = _to_float_or_none(row.get("market_cap_eok")) or 0.0
        if mkt == "KOSPI":
            kospi_rows.append((mcap, tk))
        elif mkt == "KOSDAQ":
            kosdaq_rows.append((mcap, tk))

    kospi_rows.sort(reverse=True)
    kosdaq_rows.sort(reverse=True)
    kospi200 = set(KNOWN_KOSPI200) | {tk for _, tk in kospi_rows[:200]}
    kosdaq150 = {tk for _, tk in kosdaq_rows[:150]}
    return {"kospi200": kospi200, "kosdaq150": kosdaq150}


def _compute_raw_size_tier(
    market_cap_eok: float | None,
    market: str,
    ticker: str,
    prev_size_tier: str | None,
    index_sets: dict[str, set[str]] | None = None,
) -> tuple[str, str | None]:
    tk = _pad_ticker(ticker)
    mkt = str(market or "KOSPI").upper()
    mcap = float(market_cap_eok) if (market_cap_eok is not None and market_cap_eok > 0) else 0.0

    in_k200 = bool(
        tk in KNOWN_KOSPI200 or (index_sets and tk in (index_sets.get("kospi200") or set()))
    ) and mkt == "KOSPI"
    in_kd150 = bool(index_sets and tk in (index_sets.get("kosdaq150") or set())) and mkt == "KOSDAQ"

    h = HYSTERESIS_PCT / 100.0  # 0.12
    large_up = SIZE_LARGE_EOK * (1.0 + h)    # 33,600억
    large_down = SIZE_LARGE_EOK * (1.0 - h)  # 26,400억
    mid_up = SIZE_MID_EOK * (1.0 + h)        # 3,360억
    mid_down = SIZE_MID_EOK * (1.0 - h)      # 2,640억

    index_bonus: str | None = None

    # 직전 월 확정 덩치가 있으면 경계선 ±12% 히스테리시스 적용
    if prev_size_tier == "대형주":
        if mcap >= large_down:
            return "대형주", ("코스피200 편입 우대" if in_k200 else None)
        if in_k200:
            return "대형주", "코스피200 편입 우대"
        if mcap >= mid_down or in_kd150:
            return "중형주", ("코스닥150 편입 유지" if in_kd150 and mcap < SIZE_MID_EOK else None)
        return "소형주", None

    if prev_size_tier == "중형주":
        if mcap >= large_up:
            return "대형주", ("코스피200 편입 우대" if in_k200 else None)
        if in_k200 and mcap >= SIZE_LARGE_EOK:
            return "대형주", "코스피200 편입 우대"
        if mcap >= mid_down:
            return "중형주", ("코스닥150 편입 유지" if in_kd150 else None)
        if in_kd150:
            return "중형주", "코스닥150 편입 유지"
        return "소형주", None

    if prev_size_tier == "소형주":
        if mcap >= large_up or (in_k200 and mcap >= SIZE_LARGE_EOK):
            return "대형주", ("코스피200 편입 우대" if in_k200 else None)
        if mcap >= mid_up:
            return "중형주", ("코스닥150 편입 유지" if in_kd150 else None)
        if in_kd150:
            return "중형주", "코스닥150 편입 유지"
        return "소형주", None

    # 신규 판정 (초기 월 잠금)
    if mcap >= SIZE_LARGE_EOK or in_k200:
        if in_k200:
            index_bonus = "코스피200 편입 우대"
        return "대형주", index_bonus

    if mcap >= SIZE_MID_EOK or in_kd150:
        if in_kd150:
            index_bonus = "코스닥150 편입 유지"
        return "중형주", index_bonus

    return "소형주", None


def _is_cyclical_sector(name: str, sector: str, screener_sector: str) -> bool:
    if screener_sector in ("semi", "battery"):
        return True
    text = f"{name} {sector}".lower()
    return bool(
        re.search(
            r"반도체|메모리|기판|pcb|2차전지|이차전지|배터리|양극재|음극재|조선|철강|화학|정유|자동차|부품|디스플레이|해운|건설|기계|변압기|전선|중공업|비철|소재",
            text,
        )
    )


def _is_high_growth_axis(name: str, sector: str, screener_sector: str) -> bool:
    if screener_sector in ("bio", "defense_space"):
        return True
    text = f"{name} {sector}".lower()
    return bool(
        re.search(
            r"바이오|제약|cdmo|신약|소프트웨어|플랫폼|클라우드|\bai\b|로봇|우주|항공|위성|방산|보안|게임|핀테크",
            text,
        )
    )


def compute_weekly_rsi_14_from_closes(weekly_closes: list | None) -> float | None:
    """
    주봉 종가 시계열에서 최근 14주 상승폭 평균(AU)/하락폭 평균(AD) 기반 RSI(14) 산출.
    주봉 표본이 15개 미만이면 억지 보간 없이 None 반환.
    """
    if not isinstance(weekly_closes, list):
        return None
    clean: list[float] = []
    for x in weekly_closes:
        v = _to_float_or_none(x)
        if v is not None and v > 0:
            clean.append(v)
    if len(clean) < 15:
        return None
    recent = clean[-15:]
    deltas = [recent[i] - recent[i - 1] for i in range(1, len(recent))]
    au = sum(max(0.0, d) for d in deltas) / 14.0
    ad = sum(max(0.0, -d) for d in deltas) / 14.0
    if au == 0.0 and ad == 0.0:
        return 50.0
    if ad == 0.0:
        return 100.0
    return round(100.0 - (100.0 / (1.0 + (au / ad))), 1)


def compute_broker_target_median(cns_rec: dict | None, val_extra: dict | None = None) -> int | None:
    """
    기존 CONSENSUS_CACHE 내 증권사 목표주가 배열/필드에서 중앙값(정수) 산출.
    단일 값만 있거나 필드가 없으면 반드시 None(null) 유지.
    """
    array_keys = (
        "broker_target_prices",
        "target_prices",
        "broker_targets",
        "consensus_target_prices",
        "analyst_target_prices",
    )
    for src in (cns_rec, val_extra):
        if not isinstance(src, dict):
            continue
        for k in array_keys:
            raw_arr = src.get(k)
            if isinstance(raw_arr, list):
                vals = []
                for item in raw_arr:
                    v = _to_float_or_none(item.get("price") if isinstance(item, dict) else item)
                    if v is not None and v > 0:
                        vals.append(v)
                if len(vals) >= 2:
                    return int(round(statistics.median(vals)))
        # 사전 계산된 중앙값 필드가 있고 표본 2건 이상이 확인된 경우만 허용 (단일 target_price 폴백 금지)
        med = _to_float_or_none(src.get("broker_target_median"))
        cnt = _to_float_or_none(src.get("broker_target_count"))
        if med is not None and med > 0 and (cnt is None or cnt >= 2):
            return int(round(med))
    return None


def classify_stock_tree(
    stock: dict,
    *,
    lock_doc: dict | None = None,
    index_sets: dict[str, set[str]] | None = None,
    driver_ctx: dict | None = None,
    ma_rec: dict | None = None,
    cns_rec: dict | None = None,
    val_extra: dict | None = None,
    macro_signal: str = "REDUCE",
    ref_dt: datetime | None = None,
    update_lock_in_place: bool = False,
) -> dict:
    """
    단일 종목(ETF 또는 개별 주식)에 대해 1단계(tree_tier1) → 2단계(tree_tier2) → 3단계(tree_tier3) 분류 반환.
    """
    tk = _pad_ticker(stock.get("ticker", ""))
    name = str(stock.get("name") or tk)
    market = str(stock.get("market") or "KOSPI").upper()
    sector = str(stock.get("sector") or "")
    screener_sector = str(stock.get("screener_sector") or "other")
    is_etf = bool(stock.get("is_etf") or str(stock.get("asset_type") or "").upper() == "ETF")
    mcap_eok = _to_float_or_none(stock.get("market_cap_eok"))

    cur_month = _current_kst_month(ref_dt)
    lock_tickers = (lock_doc or {}).get("tickers") if isinstance(lock_doc, dict) else {}
    prev_lock = lock_tickers.get(tk) if isinstance(lock_tickers, dict) else None
    prev_locked_month = (prev_lock or {}).get("locked_month")
    same_month_locked = bool(prev_lock and prev_locked_month == cur_month)

    # ── 1단계: 자산군 분리 및 덩치(월 1회 고정, ±12% 히스테리시스) ──
    if is_etf:
        tree_tier1 = {
            "asset_class": "지수·테마 묶음형",
            "size_tier": None,
            "index_bonus": None,
            "locked_month": cur_month,
            "hysteresis_pct": HYSTERESIS_PCT,
        }
    else:
        if same_month_locked and prev_lock.get("size_tier"):
            size_tier = prev_lock["size_tier"]
            index_bonus = prev_lock.get("index_bonus")
            locked_month = prev_locked_month
        else:
            prev_sz = (prev_lock or {}).get("size_tier")
            size_tier, index_bonus = _compute_raw_size_tier(
                market_cap_eok=mcap_eok,
                market=market,
                ticker=tk,
                prev_size_tier=prev_sz,
                index_sets=index_sets,
            )
            locked_month = cur_month
        tree_tier1 = {
            "asset_class": "개별 주식",
            "size_tier": size_tier,
            "index_bonus": index_bonus,
            "locked_month": locked_month,
            "hysteresis_pct": HYSTERESIS_PCT,
        }

    # ── 2단계: 성격 자동 분류 (Waterfall, 월간 동기화 / 예외 즉시 경고) ──
    fundamentals = stock.get("fundamentals") or {}
    t1 = stock.get("tier1_current") or {}
    t2 = stock.get("tier2_projection") or {}
    t2_detail = t2.get("explosive_3y_detail") or {}
    t2_adj = t2_detail.get("adjustments") or {}
    hf = stock.get("hard_filter") or {}

    eps = _to_float_or_none(fundamentals.get("eps"))
    bps = _to_float_or_none(fundamentals.get("bps"))
    roe = _to_float_or_none(fundamentals.get("roe"))
    t1_upside = _to_float_or_none(t1.get("upside_pct"))
    current_price = _to_float_or_none(stock.get("current_price"))
    hf_excluded = bool(hf.get("excluded"))
    extra = val_extra or {}
    cns_eps_g = _to_float_or_none(extra.get("consensus_eps_growth_2y"))
    rev_growth = _to_float_or_none(extra.get("rev_growth_pct") or extra.get("rev_accel_pct"))
    backlog_to_mcap = _to_float_or_none(extra.get("backlog_to_mcap"))
    profile = KNOWN_STRUCTURAL_PROFILES.get(tk) or {}
    drv = driver_ctx or {}

    if is_etf:
        style_tag = "지수·테마 묶음형"
        style_reason = "ETF 자산군 분리 — 개별 EPS/BPS 미사용, 테마 수급·추세·레짐 기준 적용"
        is_immediate_alert = False
    else:
        # (1) 회복 대기·경고형 (예외 즉시 경고 — 월간 잠금보다 우선)
        alert_triggers = []
        if eps is not None and eps <= 0:
            alert_triggers.append(f"TTM/선행 EPS 적자({eps:g})")
        if roe is not None and roe <= 0:
            alert_triggers.append(f"ROE 음수/적자({roe:.1f}%)")
        if hf_excluded:
            alert_triggers.append("하드필터 결격")
        if t1_upside is not None and t1_upside <= -60.0:
            alert_triggers.append(f"1층 괴리율 극단치({t1_upside:+.1f}% ≤ -60%)")
        if bool(extra.get("just_turned_profitable")):
            alert_triggers.append("선행 흑자전환 직후")

        if alert_triggers:
            style_tag = "회복 대기·경고형"
            style_reason = " · ".join(alert_triggers) + " (즉시 경고 우선 적용)"
            is_immediate_alert = True
        elif same_month_locked and prev_lock.get("style_tag") and prev_lock.get("style_tag") != "회복 대기·경고형":
            # 월간 동기화 고정 유지 (예외 즉시 경고 미발생 시)
            style_tag = prev_lock["style_tag"]
            style_reason = prev_lock.get("style_reason") or f"{cur_month} 월간 분류 유지"
            is_immediate_alert = False
        else:
            is_immediate_alert = False
            is_cyc = bool(profile.get("cyclical_sector")) or _is_cyclical_sector(name, sector, screener_sector)

            if is_cyc:
                # (2) 업황 순환형 → 완충 3조건 중 2개 이상 충족 여부 점검
                cond_ai = bool(
                    profile.get("ai_high_value_pct_ge_30_or_rising")
                    or drv.get("spec_upgrade_active")
                    or re.search(r"\bai\b|hbm|fc-bga|ai기판|변압기|전력망", f"{name} {sector}".lower())
                )
                cond_contract = bool(
                    profile.get("long_term_contract_or_backlog")
                    or (backlog_to_mcap is not None and backlog_to_mcap >= 0.5)
                )
                cond_profit3y = bool(
                    profile.get("profit_3y_positive")
                    if "profit_3y_positive" in profile
                    else (eps is not None and eps > 0 and roe is not None and roe >= 5.0 and not hf_excluded)
                )
                met_list = []
                if cond_ai:
                    met_list.append("AI·고부가 비중 확대")
                if cond_contract:
                    met_list.append("1년+ 장기계약/수주")
                if cond_profit3y:
                    met_list.append("3년 영업이익 흑자 유지")

                if len(met_list) >= 2:
                    style_tag = "장기계약·신사업 완충형"
                    style_reason = f"업황 순환 축 + 완충 조건 {len(met_list)}/3 충족 ({', '.join(met_list)})"
                else:
                    style_tag = "일반 업황 순환형"
                    style_reason = f"업황 순환 축 · 완충 조건 미달({len(met_list)}/3) — 영업이익 변동성·고점 PER 주의"
            else:
                # (3) 고성장형 vs (4) 안정·가치형
                growth_pct = rev_growth if rev_growth is not None else cns_eps_g
                is_growth_axis = bool(profile.get("high_growth_axis")) or _is_high_growth_axis(name, sector, screener_sector)
                if (growth_pct is not None and growth_pct >= 15.0) or is_growth_axis:
                    style_tag = "고성장형"
                    g_txt = f"성장률 {growth_pct:.1f}% ≥ 15%" if (growth_pct is not None and growth_pct >= 15.0) else f"고성장 섹터 축({sector or screener_sector})"
                    style_reason = f"{g_txt} — 장기 성장·수주 모멘텀 중심"
                else:
                    style_tag = "안정·가치형"
                    style_reason = "기본값(연속 흑자·배당·저평가 가치 축)"

    tree_tier2 = {
        "style_tag": style_tag,
        "style_reason": style_reason,
        "is_immediate_alert": is_immediate_alert,
    }

    # ── 3단계: 성격별 주력 계산·보조 지표·덩치 보정·기준 앵커 매핑 ──
    meta3 = STYLE_TIER3_MAP.get(style_tag, STYLE_TIER3_MAP["안정·가치형"])
    size_adj = SIZE_ADJUSTMENT_MAP.get(tree_tier1["size_tier"], SIZE_ADJUSTMENT_MAP[None])

    # reference_anchors: 결측 시 반드시 None(null) 유지, 0 채움 절대 금지
    high_52w = _to_float_or_none((ma_rec or {}).get("high_52w") or extra.get("high_52w"))
    if high_52w is not None and high_52w <= 0:
        high_52w = None
    low_52w = _to_float_or_none((ma_rec or {}).get("low_52w") or extra.get("low_52w"))
    if low_52w is not None and low_52w <= 0:
        low_52w = None
    # high_52w / low_52w 동일 구간 일관성 보정 (low > high 비정상 시 null)
    if high_52w is not None and low_52w is not None and low_52w > high_52w:
        low_52w = None
    retracement_50 = (
        int(round((high_52w + low_52w) * 0.5))
        if (high_52w is not None and low_52w is not None and high_52w >= low_52w > 0)
        else None
    )
    weekly_rsi_14 = _to_float_or_none((ma_rec or {}).get("weekly_rsi_14"))
    if weekly_rsi_14 is None and isinstance((ma_rec or {}).get("weekly_closes"), list):
        weekly_rsi_14 = compute_weekly_rsi_14_from_closes((ma_rec or {}).get("weekly_closes"))
    if weekly_rsi_14 is not None and not (0.0 <= weekly_rsi_14 <= 100.0):
        weekly_rsi_14 = None

    broker_target_median = compute_broker_target_median(cns_rec, extra)
    ma20_p = _to_float_or_none((ma_rec or {}).get("ma20_price"))
    if ma20_p is not None and ma20_p <= 0:
        ma20_p = None
    ma60_p = _to_float_or_none((ma_rec or {}).get("ma60_price"))
    if ma60_p is not None and ma60_p <= 0:
        ma60_p = None
    bps_floor = t2_adj.get("bps_floor_anchor")
    if bps_floor is not None and float(bps_floor) <= 0:
        bps_floor = None

    reference_anchors = {
        "bps_floor_price": int(round(bps_floor)) if bps_floor is not None else None,
        "retracement_50_price": retracement_50,
        "high_52w_price": int(round(high_52w)) if high_52w is not None else None,
        "low_52w_price": int(round(low_52w)) if low_52w is not None else None,
        "weekly_rsi_14": round(weekly_rsi_14, 1) if weekly_rsi_14 is not None else None,
        "broker_target_median": broker_target_median,
        "ma20_price": int(round(ma20_p)) if ma20_p is not None else None,
        "ma60_price": int(round(ma60_p)) if ma60_p is not None else None,
        "tier2_3y_range": t2_detail.get("range") if isinstance(t2_detail.get("range"), dict) else None,
    }

    macro_up = str(macro_signal or "REDUCE").upper()
    action_guide = f"{meta3['base_action_guide']} (매크로 {macro_up})"
    if tree_tier1["size_tier"] == "소형주":
        action_guide += " · 소형주 자동 추종 축소"

    tree_tier3 = {
        "primary_formula": meta3["primary_formula"],
        "secondary_checks": list(meta3["secondary_checks"]),
        "size_adjustment": size_adj,
        "action_guide": action_guide,
        "reference_anchors": reference_anchors,
    }

    # 월간 잠금 딕셔너리 갱신 (요청 시)
    if update_lock_in_place and isinstance(lock_doc, dict) and tk:
        lock_doc.setdefault("tickers", {})
        if not same_month_locked or tk not in lock_doc["tickers"]:
            lock_doc["tickers"][tk] = {
                "ticker": tk,
                "name": name,
                "asset_class": tree_tier1["asset_class"],
                "size_tier": tree_tier1["size_tier"],
                "index_bonus": tree_tier1["index_bonus"],
                "locked_month": tree_tier1["locked_month"],
                "market_cap_eok_at_lock": mcap_eok,
                "style_tag": tree_tier2["style_tag"],
                "style_reason": tree_tier2["style_reason"],
            }

    return {
        "tree_tier1": tree_tier1,
        "tree_tier2": tree_tier2,
        "tree_tier3": tree_tier3,
    }
