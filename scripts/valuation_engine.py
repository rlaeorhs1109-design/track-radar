"""
추적 레이더(track-radar) 이관용 단독 실행 적정주가 엔진 (valuation_engine.py)

수급 레이더(stock-money)의 engine.py / run_all.py 의존성 없이 독립 실행 가능하도록 분리된 모듈입니다.

[입력 인터페이스]
1) 시장 밸류에이션: evaluate_market_valuation(market_input)
   - pandas.DataFrame(마지막 행 사용) 또는 dict 지원
   - 필요 키: kp_per, kp_pbr, kp_div, us10y
2) 단일 종목 수식 계산(네트워크 없음): evaluate_single_stock_metrics(...)
   - 필요 인자: ticker, name, price, eps, bps, target_per(float), roe_pct(선택), req_return_pct(기본 8.5)
3) 관심종목 자동 분석: analyze_watchlist(watchlist_path="watchlist.json")
   - watchlist.json 스키마: {"required_return_pct": 8.5, "stocks": [{"ticker": "005930", "name": "삼성전자", "target_per": "auto", "sector": "반도체"}]}
4) 상장 전수 → 섹터별 TOP 10 스캔: scan_ai_undervalued_by_sector(watchlist_path="watchlist.json", req_return_pct=8.5, top_n=10)

[CLI 단독 실행 예시]
  python valuation_engine.py --watchlist watchlist.json --out valuation_output.json
  python valuation_engine.py --watchlist watchlist.json --skip-scan --out watchlist_only.json
"""

import argparse
import json
import math
import os
import re
import warnings
from decimal import Decimal, ROUND_HALF_UP
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd
import requests

warnings.filterwarnings("ignore")

KST = timezone(timedelta(hours=9))

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Referer": "https://m.stock.naver.com/",
}

DEFAULT_WEIGHTS = (0.45, 0.35, 0.20)  # (S-RIM, PER, PBR-ROE)

WEIGHT_CANDIDATES = [
    (0.45, 0.35, 0.20),
    (0.60, 0.25, 0.15),
    (0.25, 0.60, 0.15),
    (0.20, 0.25, 0.55),
    (0.35, 0.50, 0.15),
    (0.35, 0.15, 0.50),
    (0.50, 0.15, 0.35),
    (0.15, 0.45, 0.40),
]

SECTOR_KEYS = ["semi", "battery", "ind", "fin", "bio"]
SECTOR_LABELS_KO = {
    "all": "전체 TOP 10",
    "semi": "반도체·IT·기판",
    "battery": "2차전지·소재",
    "ind": "방산·전력·자동차",
    "fin": "금융·지주·배당",
    "bio": "바이오·플랫폼·기타",
}
SECTOR_BENCHMARKS = {
    "semi": {"per": 16.0, "pbr": 2.4},
    "battery": {"per": 24.0, "pbr": 2.5},
    "ind": {"per": 14.0, "pbr": 1.8},
    "fin": {"per": 7.0, "pbr": 0.65},
    "bio": {"per": 28.0, "pbr": 3.5},
}
DRIVER_CONFIDENCE_THRESHOLD = 65

# (1) 레짐·역할별 가중치 튜닝 상수 테이블 (ALLOW / REDUCE / BLOCK)
REGIME_WEIGHT_PROFILES = {
    "ALLOW": {
        "signal": "ALLOW",
        "label": "공격·추세 확장",
        "leader": {"driver": 0.42, "rerating": 0.32, "smart": 0.26, "overheat_mult": 1.0},
        "rerating": {"roe": 0.32, "upside": 0.30, "driver": 0.25, "trust": 0.13},
        "undervalued": {"upside": 0.44, "discount": 0.22, "rerating": 0.34},
        "explosive": {"min_score": 70, "dilution_cap": 48},
    },
    "REDUCE": {
        "signal": "REDUCE",
        "label": "균형·방어 전환",
        "leader": {"driver": 0.34, "rerating": 0.36, "smart": 0.30, "overheat_mult": 1.25},
        "rerating": {"roe": 0.36, "upside": 0.26, "driver": 0.18, "trust": 0.20},
        "undervalued": {"upside": 0.36, "discount": 0.28, "rerating": 0.36},
        "explosive": {"min_score": 73, "dilution_cap": 44},
    },
    "BLOCK": {
        "signal": "BLOCK",
        "label": "고방어·안전마진 우선",
        "leader": {"driver": 0.26, "rerating": 0.38, "smart": 0.36, "overheat_mult": 1.50},
        "rerating": {"roe": 0.40, "upside": 0.22, "driver": 0.12, "trust": 0.26},
        "undervalued": {"upside": 0.30, "discount": 0.32, "rerating": 0.38},
        "explosive": {"min_score": 76, "dilution_cap": 40},
    },
}


def get_regime_weight_profile(macro_signal="ALLOW"):
    up = str(macro_signal or "ALLOW").strip().upper()
    if up == "REDUCE":
        return REGIME_WEIGHT_PROFILES["REDUCE"]
    if up in ("BLOCK", "HOLD_OFF"):
        return REGIME_WEIGHT_PROFILES["BLOCK"]
    return REGIME_WEIGHT_PROFILES["ALLOW"]


def _to_float(val, default=np.nan):
    if val is None:
        return default
    s = str(val).strip().replace(",", "").replace("%", "").replace("배", "").replace("원", "")
    s = re.sub(r"[^0-9.\-+]", "", s)
    if s in ("", "-", "+", ".", "-.", "+."):
        return default
    try:
        return float(s)
    except Exception:
        return default


def evaluate_market_valuation(market_input):
    """
    코스피 시장 전체 밸류에이션(PER, PBR, 배당수익률, 주식-채권 일드갭) 진단.
    market_input은 pandas.DataFrame(마지막 행 참조) 또는 dict 모두 지원합니다.
    """
    if isinstance(market_input, dict):
        latest = market_input
    elif hasattr(market_input, "iloc") and len(market_input) > 0:
        latest = market_input.iloc[-1]
    else:
        latest = {}

    per = round(float(latest.get("kp_per", 11.5)), 2)
    pbr = round(float(latest.get("kp_pbr", 0.95)), 2)
    div = round(float(latest.get("kp_div", 2.1)), 2)
    us10y = round(float(latest.get("us10y", 4.2)), 2)
    ey = round(100.0 / per, 2) if per > 0 else 8.5
    yg = round(ey - us10y, 2)

    val_score = 50
    if pbr <= 0.88:
        val_score += 25
    elif pbr <= 0.98:
        val_score += 12
    elif pbr >= 1.15:
        val_score -= 18

    if per <= 9.5:
        val_score += 15
    elif per <= 11.5:
        val_score += 5
    elif per >= 14.0:
        val_score -= 15

    if yg >= 4.5:
        val_score += 10
    elif yg <= 2.5:
        val_score -= 12

    val_score = int(max(10, min(95, val_score)))

    if val_score >= 70:
        grade = "역사적 저평가 (적극 매력)"
        status = "PASS"
        comment = (
            f"코스피 PBR {pbr:.2f}배, PER {per:.1f}배로 역사적 하단(바겐세일) 구간입니다. "
            f"주식 기대수익률({ey:.1f}%)이 미국채 10년물({us10y:.2f}%)보다 +{yg:.2f}%p 높아, "
            f"수급만 돌아오면 밸류에이션 매력으로 강한 복원력이 작동하는 자리입니다."
        )
    elif val_score >= 45:
        grade = "적정 밸류에이션 (실적 장세)"
        status = "WARN"
        comment = (
            f"코스피 PBR {pbr:.2f}배, PER {per:.1f}배, 일드갭 {yg:+.2f}%p로 역사적 중립 밴드입니다. "
            f"지수 전체가 싸서 오르기보다 이익 성장률이 뚜렷한 저평가 주도주로 압축해야 수익이 납니다."
        )
    else:
        grade = "밸류에이션 부담 (과열 경계)"
        status = "FAIL"
        comment = (
            f"코스피 PBR {pbr:.2f}배, PER {per:.1f}배, 일드갭 {yg:+.2f}%p로 금리 대비 주식 매력이 다소 낮아졌습니다. "
            f"추격 매수를 자제하고 확실한 안전마진이 확보된 종목만 선별하세요."
        )

    return {
        "kospi_per": per,
        "kospi_pbr": pbr,
        "kospi_div": div,
        "earnings_yield": ey,
        "us10y": us10y,
        "yield_gap": yg,
        "valuation_score": val_score,
        "grade": grade,
        "status": status,
        "comment": comment,
    }


def _single_model_values(eps, bps, roe_pct, target_per, req_return_pct=8.5):
    """3대 적정주가 모델(S-RIM, 목표PER, PBR-ROE) 개별 산출"""
    r = max(4.0, float(req_return_pct)) / 100.0
    roe = float(roe_pct) / 100.0
    w = 0.8

    if bps > 0:
        srim_neutral = bps + bps * (roe - r) / r if roe > r else bps * (1 + (roe - r) / (r * 1.5))
        srim_conservative = bps + bps * (roe - r) * w / (1.0 + r - w)
        srim_val = max(bps * 0.45, (srim_neutral + srim_conservative) / 2.0)
    else:
        srim_val = 0.0

    per_val = eps * target_per if eps > 0 else 0.0

    if bps > 0 and roe > 0:
        fair_pbr = max(0.5, min(3.5, roe / r))
        pbr_val = bps * fair_pbr
    elif bps > 0:
        pbr_val = bps * 0.7
    else:
        pbr_val = 0.0

    return float(srim_val), float(per_val), float(pbr_val)


def learn_stock_valuation_profile(hist_df, annual_pers=None, user_target_per="auto", req_return_pct=8.5):
    """
    [AI 자가학습 밸류에이션 튜너 — 3년 시계열 기반]
    1) 최근 3년 실제 거래 PER 시계열(+연간 재무 PER)에서 이상치를 제거한 역사적 중앙값 PER 자동 학습
    2) 과거 3년 주가 백테스트(60거래일 후 수익률 기준)로 종목별 최적 3대 모델 가중치 자동 최적화
    """
    per_source = "AI 3년 자동학습"
    auto_per = 12.0

    per_samples = []
    if hist_df is not None and not hist_df.empty and "PER" in hist_df.columns:
        valid_pers = hist_df["PER"][(hist_df["PER"] >= 2.5) & (hist_df["PER"] <= 60.0)].dropna()
        if len(valid_pers) >= 20:
            q10, q90 = valid_pers.quantile(0.10), valid_pers.quantile(0.90)
            trimmed = valid_pers[(valid_pers >= q10) & (valid_pers <= q90)]
            if len(trimmed) > 0:
                per_samples.append(float(trimmed.median()))

    if annual_pers:
        clean_ap = [p for p in annual_pers if 2.5 <= p <= 60.0]
        if clean_ap:
            per_samples.append(float(np.median(clean_ap)))

    if per_samples:
        auto_per = round(float(np.mean(per_samples)), 1)

    if isinstance(user_target_per, (int, float)) and float(user_target_per) > 0:
        target_per = round(float(user_target_per), 1)
        per_source = f"사용자 지정 (AI 3년 중앙값 {auto_per}x)"
    else:
        target_per = auto_per

    best_weights = DEFAULT_WEIGHTS
    best_hit_rate = 68.0
    learned_flag = False

    if (
        hist_df is not None
        and len(hist_df) >= 120
        and all(c in hist_df.columns for c in ["종가", "EPS", "BPS"])
    ):
        df = hist_df[["종가", "EPS", "BPS"]].dropna().copy()
        df["fut_price_60d"] = df["종가"].shift(-60)
        df = df.dropna(subset=["fut_price_60d"])
        eval_df = df.iloc[::10]

        if len(eval_df) >= 12:
            srim_arr, per_arr, pbr_arr = [], [], []
            cur_p = eval_df["종가"].values.astype(float)
            fut_p = eval_df["fut_price_60d"].values.astype(float)
            actual_ret = (fut_p / np.maximum(cur_p, 1.0)) - 1.0

            for _, row in eval_df.iterrows():
                eps_i = float(row["EPS"])
                bps_i = float(row["BPS"])
                roe_i = max(-20.0, min(35.0, (eps_i / bps_i) * 100.0)) if bps_i > 0 else 8.0
                sv, pv, bv = _single_model_values(eps_i, bps_i, roe_i, target_per, req_return_pct)
                srim_arr.append(sv if sv > 0 else row["종가"])
                per_arr.append(pv if pv > 0 else row["종가"])
                pbr_arr.append(bv if bv > 0 else row["종가"])

            srim_arr = np.array(srim_arr)
            per_arr = np.array(per_arr)
            pbr_arr = np.array(pbr_arr)

            best_obj = -1e9
            for w_s, w_p, w_b in WEIGHT_CANDIDATES:
                fv = w_s * srim_arr + w_p * per_arr + w_b * pbr_arr
                pred_gap = (fv / np.maximum(cur_p, 1.0)) - 1.0

                sig_mask = np.abs(pred_gap) >= 0.05
                if sig_mask.sum() >= 5:
                    dir_hits = np.mean(
                        ((pred_gap[sig_mask] > 0) & (actual_ret[sig_mask] > 0))
                        | ((pred_gap[sig_mask] < 0) & (actual_ret[sig_mask] < 0))
                    )
                else:
                    dir_hits = np.mean(np.sign(pred_gap) == np.sign(actual_ret))

                rel_err = float(np.mean(np.abs(np.log(np.maximum(fv, 1.0) / np.maximum(fut_p, 1.0)))))
                obj = float(dir_hits) * 1.0 - rel_err * 0.45

                if obj > best_obj:
                    best_obj = obj
                    best_weights = (w_s, w_p, w_b)
                    best_hit_rate = round(float(dir_hits) * 100.0, 1)
                    learned_flag = True

    w_s, w_p, w_b = best_weights
    names = ["S-RIM", "목표 PER", "PBR-ROE"]
    best_model = names[int(np.argmax([w_s, w_p, w_b]))]

    weights_pct = {
        "srim": int(round(w_s * 100)),
        "per": int(round(w_p * 100)),
        "pbr": int(round(w_b * 100)),
    }

    if learned_flag:
        ai_reason = (
            f"최근 3년 주가 백테스트 결과 '{best_model}' 모델의 회귀 설명력이 가장 높아 "
            f"AI가 가중치(S-RIM {weights_pct['srim']}% · PER {weights_pct['per']}% · PBR {weights_pct['pbr']}%)를 자동 최적화했습니다."
        )
    else:
        ai_reason = (
            f"표준 3대 모델 균형 가중치(S-RIM {weights_pct['srim']}% · PER {weights_pct['per']}% · PBR {weights_pct['pbr']}%)를 적용했습니다."
        )

    return {
        "target_per": target_per,
        "auto_median_per": auto_per,
        "target_per_source": per_source,
        "weights": best_weights,
        "weights_pct": weights_pct,
        "best_model": best_model,
        "model_backtest_hit": best_hit_rate,
        "ai_val_reason": ai_reason,
    }


def resolve_adaptive_weights(sector_text="", earnings_volatility="MED", one_off_flag=False):
    """업종·이익변동성 기반 3대 모델 적응형 가중치 (S-RIM, PER, PBR-ROE)"""
    sk = _classify_sector_bucket("", sector_text or "")
    if sk == "fin":
        w = [0.30, 0.25, 0.45]
    elif sk in ("semi", "bio"):
        w = [0.35, 0.45, 0.20]
    elif sk in ("battery", "ind"):
        w = [0.45, 0.25, 0.30]
    else:
        w = list(DEFAULT_WEIGHTS)

    vol = str(earnings_volatility or "MED").upper()
    if vol == "HIGH" or one_off_flag:
        shift = min(w[1] - 0.10, 0.18 if one_off_flag else 0.12)
        if shift > 0:
            w = [w[0] + shift * 0.55, w[1] - shift, w[2] + shift * 0.45]

    total = sum(w)
    return tuple(round(v / total, 4) for v in w)


def compute_stock_models(
    price,
    eps,
    bps,
    roe_pct,
    target_per,
    req_return_pct=8.5,
    weights=DEFAULT_WEIGHTS,
    bias_factor=1.0,
    one_off_defense=True,
    one_off_profit_flag=False,
    sector="",
    adaptive_weights=False,
    forward_eps_growth_2y=None,
    revision_trend=None,
    forward_basis=None,
    is_manual_override=False,
):
    """3대 적정주가 모델 통합 산출 + 적정주가 레인지(low/mid/high), 일회성 손익 방어, bias_factor"""
    bias = round(max(0.75, min(1.25, float(bias_factor or 1.0))), 3)
    srim_val, per_val, pbr_val = _single_model_values(
        eps=eps, bps=bps, roe_pct=roe_pct, target_per=target_per, req_return_pct=req_return_pct
    )

    cur_pbr = (price / bps) if (bps > 0 and price > 0) else 0.0
    cur_per = (price / eps) if (eps > 0 and price > 0) else 0.0
    explicit_one_off = bool(one_off_profit_flag)
    one_off = explicit_one_off
    one_off_reason = "데이터/사용자 일회성 손익 방어 지정" if one_off else ""

    # 컨센서스(FY+1E/FY+2E) 기반 고성장주(forward_eps_growth_2y >= 20% 또는 revision_trend == 'UP') 또는 수동 입력 시
    # 일회성 방어 캡(S-RIM/PBR-ROE의 1.6배 강제 축소)에서 예외 처리
    try:
        fwd_g_val = float(forward_eps_growth_2y) if forward_eps_growth_2y is not None else float("nan")
    except (TypeError, ValueError):
        fwd_g_val = float("nan")
    rev_upper = str(revision_trend or "").strip().upper()
    basis_upper = str(forward_basis or "").strip().upper()
    is_consensus_growth = (
        bool(is_manual_override)
        or (
            (basis_upper in ("", "CONSENSUS"))
            and ((math.isfinite(fwd_g_val) and fwd_g_val >= 20.0) or rev_upper == "UP")
        )
    )

    if not one_off and one_off_defense:
        if roe_pct > 35.0 and 0 < cur_pbr < 1.2:
            one_off = True
            one_off_reason = "초고ROE 대비 저PBR(일회성 이익 의심) → PER 기여 축소"
        elif 0 < cur_per < 3.5 and bps > 0 and (eps / bps) > 0.35:
            one_off = True
            one_off_reason = "극저PER·급증EPS(일회성 이익 의심) → 자산가치 비중 확대"
        elif (not is_consensus_growth) and per_val > 0 and srim_val > 0 and per_val > srim_val * 2.4 and roe_pct < 25.0:
            one_off = True
            one_off_reason = "목표PER 괴리 과다(S-RIM 2.4배 초과) → 보수적 상한 방어"

    if one_off and (explicit_one_off or not is_consensus_growth) and per_val > 0 and (srim_val > 0 or pbr_val > 0):
        anchor = max(srim_val, pbr_val)
        if anchor > 0:
            per_val = min(per_val, anchor * 1.6)

    if adaptive_weights:
        vol_tag = "HIGH" if (roe_pct > 30.0 or roe_pct < 3.0) else "MED"
        w_s, w_p, w_b = resolve_adaptive_weights(sector, vol_tag, one_off)
    else:
        w_s, w_p, w_b = weights
        if one_off:
            shift = min(w_p * 0.4, 0.18)
            w_s, w_p, w_b = w_s + shift * 0.55, w_p - shift, w_b + shift * 0.45

    valid_vals = []
    if srim_val > 0:
        valid_vals.append((srim_val, w_s))
    if per_val > 0:
        valid_vals.append((per_val, w_p))
    if pbr_val > 0:
        valid_vals.append((pbr_val, w_b))

    if valid_vals:
        w_sum = sum(wt for _, wt in valid_vals)
        raw_fair = (sum(v * wt for v, wt in valid_vals) / w_sum) * bias
    else:
        raw_fair = price * bias

    fair_price = round(raw_fair, -1) if raw_fair >= 1000 else round(raw_fair, 0)
    upside_pct = round(((fair_price / price) - 1.0) * 100.0, 1) if price > 0 else 0.0

    biased_models = [v * bias for v in (srim_val, per_val, pbr_val) if v > 0]
    raw_low = min(raw_fair * 0.92, min(biased_models)) if len(biased_models) >= 2 else raw_fair * 0.88
    raw_high = max(raw_fair * 1.08, max(biased_models)) if len(biased_models) >= 2 else raw_fair * 1.12
    low_p = int(round(raw_low, -1) if raw_low >= 1000 else round(raw_low, 0))
    mid_p = int(fair_price)
    high_p = int(round(raw_high, -1) if raw_high >= 1000 else round(raw_high, 0))
    fair_range = {"low": max(0, min(low_p, mid_p)), "mid": mid_p, "high": max(mid_p, high_p)}

    if eps <= 0:
        grade = "적자주의"
        status = "FAIL"
        comment = "최근 순이익(EPS)이 적자 구간입니다. 흑자전환 가시성이나 자산가치(BPS) 지지 여부를 먼저 확인하세요."
    elif upside_pct >= 25.0:
        grade = "초저평가"
        status = "PASS"
        comment = f"AI 튜닝 적정주가 대비 +{upside_pct:.1f}% 안전마진이 열려 있습니다. 외국인 수급 전환 시 강한 리레이팅 후보입니다."
    elif upside_pct >= 10.0:
        grade = "저평가"
        status = "PASS"
        comment = f"적정가치 대비 +{upside_pct:.1f}% 상승여력이 확보된 구간입니다. 분할 매수로 접근하기 유리합니다."
    elif upside_pct >= -10.0:
        grade = "적정구간"
        status = "WARN"
        comment = f"현재가가 적정주가 밴드({upside_pct:+.1f}%) 내에 위치합니다. 실적 상향(컨센서스 개선) 여부를 체크하세요."
    else:
        grade = "고평가경계"
        status = "FAIL"
        comment = f"현재가가 적정주가 대비 {abs(upside_pct):.1f}% 할증 거래 중입니다. 신규 추격보다 조정 시 접근이 안전합니다."

    w_tot = max(1e-9, w_s + w_p + w_b)
    return {
        "srim_price": int(round(srim_val * bias, -1)) if srim_val > 0 else None,
        "per_price": int(round(per_val * bias, -1)) if per_val > 0 else None,
        "pbr_price": int(round(pbr_val * bias, -1)) if pbr_val > 0 else None,
        "fair_price": mid_p,
        "fair_range": fair_range,
        "bias_factor": bias,
        "one_off_profit_flag": one_off,
        "one_off_reason": one_off_reason,
        "weights_used_pct": {
            "srim": int(round((w_s / w_tot) * 100)),
            "per": int(round((w_p / w_tot) * 100)),
            "pbr": int(round((w_b / w_tot) * 100)),
        },
        "upside_pct": upside_pct,
        "grade": grade,
        "status": status,
        "comment": comment,
    }


REVISION_TREND_MULTIPLIERS = {
    "UP": 1.03,
    "FLAT": 1.00,
    "DOWN": 0.94,
}

# 선행 적정주가 과대평가 방지 가드레일 상수 (valuation.js와 100% 동일)
FORWARD_GUARDRAILS = {
    "ROE_MAX": 30.0,
    "EPS_GROWTH_TREND_MAX": 35.0,
    "EPS_GROWTH_CONS_MAX": 45.0,
    "EPS_DAMPEN": 0.50,
    "BPS_RETENTION": 0.45,
    "RELATIVE_CAP_MULT": 1.15,
    "SOFT_CAP_START_PCT": 50.0,
    "SOFT_CAP_SLOPE": 0.35,
    "HARD_CAP_UPSIDE_PCT": 70.0,
}


def _js_round(value, digits=0):
    """Match JavaScript toFixed-style half-away-from-zero rounding for decimal output."""
    quantum = Decimal("1").scaleb(-digits)
    return float(Decimal(str(float(value))).quantize(quantum, rounding=ROUND_HALF_UP))


def compute_forward_valuation(stock, trailing_calc=None, req_return_pct=8.5):
    """
    선행성(Forward) 적정주가 산출:
    - forward_roe_1y / forward_eps_growth_2y (컨센서스 우선, 없으면 최근 분기 추세 보수적 60% 할인 폴백)
    - revision_trend ("UP" | "FLAT" | "DOWN") 최근 추정치 방향 가중치
    - backlog_to_mcap (수주잔고/시총 비율, 없으면 None 폴백)
    - forward_basis ("CONSENSUS" | "TREND_PROXY" | "BACKLOG_BOOST" | "FALLBACK")
    """
    s = stock or {}
    tc = trailing_calc or {}

    def finite_number(value, default):
        try:
            number = float(value)
        except (TypeError, ValueError):
            return default
        return number if math.isfinite(number) else default

    price = max(1.0, finite_number(s.get("price"), 1.0))
    eps = finite_number(s.get("eps"), 0.0)
    bps = max(0.0, finite_number(s.get("bps"), 0.0))
    raw_trailing_roe = finite_number(s.get("roe"), float("nan"))
    if math.isfinite(raw_trailing_roe) and raw_trailing_roe > 0:
        trailing_roe = raw_trailing_roe
    else:
        trailing_roe = max(-20.0, min(35.0, (eps / bps) * 100.0)) if bps > 0 else 8.0
    target_per = max(1.0, finite_number(s.get("target_per"), 12.0))
    trailing_fair = max(
        1.0,
        finite_number(tc.get("fair_price"), finite_number(s.get("fair_price"), price)),
    )

    wt_obj = s.get("weights_pct") or tc.get("weights_used_pct") or {"srim": 45, "per": 35, "pbr": 20}
    weights = (
        finite_number(wt_obj.get("srim", 45), 45.0) / 100.0,
        finite_number(wt_obj.get("per", 35), 35.0) / 100.0,
        finite_number(wt_obj.get("pbr", 20), 20.0) / 100.0,
    )
    bias_factor = _js_round(
        max(
            0.75,
            min(
                1.25,
                finite_number(s.get("bias_factor"), finite_number(tc.get("bias_factor"), 1.0)),
            ),
        ),
        3,
    )

    raw_cons_roe = s.get("consensus_roe_1y")
    if raw_cons_roe is None:
        raw_cons_roe = s.get("forward_roe_1y_consensus")
    raw_cons_eps_g = s.get("consensus_eps_growth_2y")
    if raw_cons_eps_g is None:
        raw_cons_eps_g = s.get("forward_eps_growth_2y_consensus")
    cons_roe_number = finite_number(raw_cons_roe, float("nan"))
    cons_eps_g_number = finite_number(raw_cons_eps_g, float("nan"))
    has_cons_roe = math.isfinite(cons_roe_number)
    has_cons_eps_g = math.isfinite(cons_eps_g_number)
    has_consensus = has_cons_roe or has_cons_eps_g

    rev_accel_number = finite_number(s.get("rev_accel_pct"), float("nan"))
    opm_imp_number = finite_number(s.get("opm_improve_pp"), float("nan"))
    eps_g_number = finite_number(s.get("eps_growth_pct"), float("nan"))
    has_rev_accel = math.isfinite(rev_accel_number)
    has_opm_imp = math.isfinite(opm_imp_number)
    has_eps_g = math.isfinite(eps_g_number)
    has_trend_proxy = has_rev_accel or has_opm_imp or has_eps_g

    rev_accel = rev_accel_number if has_rev_accel else 0.0
    opm_imp = opm_imp_number if has_opm_imp else 0.0
    eps_g = eps_g_number if has_eps_g else None

    if has_cons_roe:
        fwd_roe_1y = max(-20.0, min(FORWARD_GUARDRAILS["ROE_MAX"], cons_roe_number))
    elif has_trend_proxy:
        trend_delta = (opm_imp * 0.6 + rev_accel * 0.08) * 0.50
        fwd_roe_1y = max(-20.0, min(FORWARD_GUARDRAILS["ROE_MAX"], min(trailing_roe, 28.0) + trend_delta))
    else:
        fwd_roe_1y = max(-20.0, min(FORWARD_GUARDRAILS["ROE_MAX"], trailing_roe))
    fwd_roe_1y = _js_round(fwd_roe_1y, 1)

    if has_cons_eps_g:
        fwd_eps_g_2y = max(-35.0, min(FORWARD_GUARDRAILS["EPS_GROWTH_CONS_MAX"], cons_eps_g_number))
    elif has_trend_proxy:
        raw_trend_g = eps_g if eps_g is not None else (rev_accel * 0.85 + opm_imp * 2.5)
        fwd_eps_g_2y = max(-30.0, min(FORWARD_GUARDRAILS["EPS_GROWTH_TREND_MAX"], raw_trend_g * 0.50))
    else:
        fwd_eps_g_2y = max(-15.0, min(12.0, (trailing_roe - 8.5) * 0.25)) if trailing_roe > 8.5 else 0.0
    fwd_eps_g_2y = _js_round(fwd_eps_g_2y, 1)

    explicit_rev = str(s.get("revision_trend") or "").strip().upper()
    if explicit_rev in ("UP", "FLAT", "DOWN"):
        revision_trend = explicit_rev
    elif (
        fwd_eps_g_2y >= 8.0
        or (has_rev_accel and rev_accel >= 10.0 and opm_imp >= 1.5)
        or (fwd_roe_1y > trailing_roe + 1.5)
    ):
        revision_trend = "UP"
    elif (
        fwd_eps_g_2y <= -6.0
        or (has_rev_accel and rev_accel <= -5.0)
        or (has_opm_imp and opm_imp <= -1.0)
        or (fwd_roe_1y < trailing_roe - 1.5)
    ):
        revision_trend = "DOWN"
    else:
        revision_trend = "FLAT"
    base_rev_mult = REVISION_TREND_MULTIPLIERS.get(revision_trend, 1.0)
    rev_mult = (base_rev_mult if has_consensus else 1.0) if revision_trend == "UP" else base_rev_mult

    raw_backlog = finite_number(s.get("backlog_to_mcap"), float("nan"))
    if math.isfinite(raw_backlog) and raw_backlog >= 0.0:
        backlog_to_mcap = _js_round(raw_backlog, 2)
    else:
        backlog_to_mcap = None
    backlog_boost_active = backlog_to_mcap is not None and backlog_to_mcap >= 1.2
    backlog_mult = (
        round(1.0 + max(0.02, min(0.08, (backlog_to_mcap - 1.0) * 0.04)), 4)
        if backlog_boost_active
        else 1.0
    )

    explicit_basis = str(s.get("forward_basis") or "").strip().upper()
    is_manual_ovr = bool(s.get("is_manual_override"))
    if has_consensus or explicit_basis == "CONSENSUS":
        forward_basis = "CONSENSUS"
    elif backlog_boost_active:
        forward_basis = "BACKLOG_BOOST"
    elif has_trend_proxy:
        forward_basis = "TREND_PROXY"
    else:
        forward_basis = "FALLBACK"

    fwd_eps = (
        eps * (1.0 + max(-30.0, min(40.0, fwd_eps_g_2y)) / 100.0 * FORWARD_GUARDRAILS["EPS_DAMPEN"])
        if eps > 0
        else 0.0
    )
    fwd_bps = (
        bps * (1.0 + max(-15.0, min(FORWARD_GUARDRAILS["ROE_MAX"], fwd_roe_1y)) / 100.0 * FORWARD_GUARDRAILS["BPS_RETENTION"])
        if bps > 0
        else 0.0
    )

    fwd_calc = None
    if fwd_eps > 0 or fwd_bps > 0:
        fwd_calc = compute_stock_models(
            price=price,
            eps=fwd_eps,
            bps=fwd_bps,
            roe_pct=fwd_roe_1y,
            target_per=target_per,
            req_return_pct=req_return_pct,
            weights=weights,
            bias_factor=1.0,
            one_off_defense=bool(s.get("one_off_defense")) if s.get("one_off_defense") is not None else True,
            one_off_profit_flag=bool(s.get("one_off_profit_flag")),
            sector=s.get("sector", ""),
            adaptive_weights=False,
            forward_eps_growth_2y=fwd_eps_g_2y,
            revision_trend=revision_trend,
            forward_basis=forward_basis,
            is_manual_override=is_manual_ovr,
        )
        raw_fwd_fair = float(fwd_calc["fair_price"])
    else:
        raw_fwd_fair = trailing_fair

    pre_cap_fair = raw_fwd_fair * rev_mult * backlog_mult * bias_factor
    rel_cap_fair = trailing_fair * FORWARD_GUARDRAILS["RELATIVE_CAP_MULT"]
    guarded_fair = min(pre_cap_fair, rel_cap_fair) if trailing_fair > 0 else pre_cap_fair
    cap_applied = bool(trailing_fair > 0 and pre_cap_fair > rel_cap_fair)

    raw_guarded_upside = ((guarded_fair / price) - 1.0) * 100.0 if price > 0 else 0.0
    if raw_guarded_upside > FORWARD_GUARDRAILS["SOFT_CAP_START_PCT"]:
        soft_upside = min(
            FORWARD_GUARDRAILS["HARD_CAP_UPSIDE_PCT"],
            FORWARD_GUARDRAILS["SOFT_CAP_START_PCT"]
            + (raw_guarded_upside - FORWARD_GUARDRAILS["SOFT_CAP_START_PCT"]) * FORWARD_GUARDRAILS["SOFT_CAP_SLOPE"],
        )
        guarded_fair = price * (1.0 + soft_upside / 100.0)
        cap_applied = True

    def _round10(v):
        return int(max(0.0, math.floor(float(v) / 10.0 + 0.5) * 10.0))

    fwd_fair_val = _round10(guarded_fair)
    eff_scale = (fwd_fair_val / raw_fwd_fair) if raw_fwd_fair > 0 else 1.0
    fwd_srim_price = _round10(fwd_calc["srim_price"] * eff_scale) if (fwd_calc and fwd_calc.get("srim_price")) else None
    fwd_per_price = _round10(fwd_calc["per_price"] * eff_scale) if (fwd_calc and fwd_calc.get("per_price")) else None
    fwd_pbr_price = _round10(fwd_calc["pbr_price"] * eff_scale) if (fwd_calc and fwd_calc.get("pbr_price")) else None

    fwd_upside_pct = _js_round(((fwd_fair_val / price) - 1.0) * 100.0, 1) if price > 0 else 0.0
    fwd_vs_trailing_gap = _js_round(((fwd_fair_val / trailing_fair) - 1.0) * 100.0, 1) if trailing_fair > 0 else 0.0

    return {
        "forward_fair_value": fwd_fair_val,
        "forward_upside_pct": fwd_upside_pct,
        "forward_srim_price": fwd_srim_price,
        "forward_per_price": fwd_per_price,
        "forward_pbr_price": fwd_pbr_price,
        "forward_cap_applied": cap_applied,
        "forward_vs_trailing_gap_pct": fwd_vs_trailing_gap,
        "forward_roe_1y": fwd_roe_1y,
        "forward_eps_growth_2y": fwd_eps_g_2y,
        "revision_trend": revision_trend,
        "backlog_to_mcap": backlog_to_mcap,
        "forward_basis": forward_basis,
    }


def evaluate_single_stock_metrics(
    *,
    ticker,
    name,
    price,
    eps,
    bps,
    target_per=12.0,
    roe_pct=None,
    chg_pct=0.0,
    div_pct=0.0,
    sector="국내주식",
    req_return_pct=8.5,
    weights=DEFAULT_WEIGHTS,
):
    """외부 API 없이 재무 수치(price/eps/bps/roe/target_per)만으로 표준 카드 JSON을 생성하는 오프라인 헬퍼"""
    price_f = float(price)
    eps_f = float(eps)
    bps_f = float(bps)
    if roe_pct is None:
        roe_val = round((eps_f / bps_f) * 100.0, 2) if bps_f > 0 else 0.0
    else:
        roe_val = float(roe_pct)
    roe_clamped = max(-20.0, min(35.0, roe_val))
    t_per = float(target_per) if isinstance(target_per, (int, float)) and target_per > 0 else 12.0
    calc = compute_stock_models(
        price=price_f,
        eps=eps_f,
        bps=bps_f,
        roe_pct=roe_clamped,
        target_per=t_per,
        req_return_pct=req_return_pct,
        weights=weights,
    )
    w_s, w_p, w_b = weights
    names = ["S-RIM", "목표 PER", "PBR-ROE"]
    best_model = names[int(np.argmax([w_s, w_p, w_b]))]
    rec = {
        "ticker": str(ticker).zfill(6),
        "name": name,
        "sector": sector,
        "price": int(round(price_f)),
        "chg_pct": round(float(chg_pct), 2),
        "eps": int(round(eps_f)),
        "bps": int(round(bps_f)),
        "per": round(price_f / eps_f, 2) if eps_f > 0 else 0.0,
        "pbr": round(price_f / bps_f, 2) if bps_f > 0 else 0.0,
        "div": round(float(div_pct), 2),
        "roe": round(roe_val, 1),
        "target_per": round(t_per, 1),
        "target_per_source": "외부 입력 지표",
        "weights_pct": {
            "srim": int(round(w_s * 100)),
            "per": int(round(w_p * 100)),
            "pbr": int(round(w_b * 100)),
        },
        "best_model": best_model,
        "model_backtest_hit": None,
        "ai_val_reason": f"입력된 지표 및 가중치(S-RIM {int(round(w_s*100))}% · PER {int(round(w_p*100))}% · PBR {int(round(w_b*100))}%) 기준으로 산출했습니다.",
        **calc,
    }
    rec.update(compute_forward_valuation(rec, trailing_calc=calc, req_return_pct=req_return_pct))
    return rec


def evaluate_universe_stock(stock, req_return_pct=8.5, macro_signal="ALLOW"):
    """
    krx_universe_index.json 단일 엔트리만으로 결측/적자 여부와 무관하게
    1층(현재 적정주가)과 2층(1Y/2Y/3Y 리레이팅 시나리오)을 100% 비-null로 보장 산출.
    """
    s = stock or {}
    ticker = str(s.get("ticker", "")).strip().zfill(6)
    name = str(s.get("name") or ticker)
    sector = str(s.get("sector") or "국내주식")
    sk = _classify_sector_bucket(name, sector)
    bench = SECTOR_BENCHMARKS.get(sk, SECTOR_BENCHMARKS["semi"])

    price = _finite_float(s.get("price"), 0.0)
    if price is None or price <= 0:
        mcap = _finite_float(s.get("market_cap_eok"), 500.0) or 500.0
        price = float(max(1000, min(50000, int(round(mcap * 10)))))

    bps = _finite_float(s.get("bps"))
    if bps is None or bps <= 0:
        pbr_v = _finite_float(s.get("pbr"))
        bps = round(price / max(pbr_v if (pbr_v and pbr_v > 0) else bench["pbr"], 0.4), 1)

    eps = _finite_float(s.get("eps"))
    interpolated_flag = str(s.get("data_completeness") or "").upper() in ("PARTIAL", "ESTIMATED")
    if eps is None:
        per_v = _finite_float(s.get("per"))
        eps = round(price / max(per_v if (per_v and per_v > 0) else bench["per"], 3.0), 1)
        interpolated_flag = True

    roe = _finite_float(s.get("roe"))
    if roe is None:
        roe = round(max(-20.0, min(35.0, (eps / bps) * 100.0)), 1) if bps > 0 else round(max(6.5, bench["pbr"] * 6.0), 1)
        interpolated_flag = True

    t_per = _finite_float(s.get("target_per"))
    if t_per is None or t_per <= 0:
        per_v = _finite_float(s.get("per"))
        t_per = round(per_v, 1) if (per_v and 4.0 <= per_v <= 30.0) else float(bench["per"])

    calc = compute_stock_models(
        price=price,
        eps=eps,
        bps=bps,
        roe_pct=max(-20.0, min(35.0, roe)),
        target_per=t_per,
        req_return_pct=req_return_pct,
        sector=sector,
        adaptive_weights=True,
        one_off_defense=True,
    )
    fwd = compute_forward_valuation(
        {
            "price": price,
            "eps": eps,
            "bps": bps,
            "roe": roe,
            "target_per": t_per,
            "weights_pct": calc["weights_used_pct"],
            "sector": sector,
        },
        trailing_calc=calc,
        req_return_pct=req_return_pct,
    )
    base_fair = max(10, int(fwd.get("forward_fair_value") or calc.get("fair_price") or round(price)))
    fwd_up = _js_round(((base_fair / price) - 1.0) * 100.0, 1)

    hf = evaluate_hard_filter({"name": name, "price": price, "eps": eps, "bps": bps, "market": s.get("market"), "market_cap_eok": s.get("market_cap_eok")})
    upside_disabled = bool(hf["excluded"] or s.get("dilution_risk"))
    sig = str(macro_signal or "ALLOW").upper()
    g_mult = 0.78 if sig == "BLOCK" else (0.90 if sig == "REDUCE" else 1.0)
    g_base = round(max(4.0, min(22.0, (roe * 0.55 if roe > 0 else 5.0))) * g_mult, 1)
    g_cons = round(max(-10.0, min(14.0, g_base * 0.50)), 1)
    g_exp = round(max(14.0, min(42.0, max(g_base * 1.35, g_base + 8.0) * g_mult)), 1)

    def _r10(v):
        return max(10, int(round(v / 10.0) * 10))

    proj = {}
    mults = {1: (0.90, 1.00, 1.12, 1.9), 2: (0.87, 1.03, 1.24, 2.5), 3: (0.84, 1.06, 1.36, 3.2)}
    anchor = max(float(base_fair), price * 0.65)
    for yr, (mc, mb, me, cap_m) in mults.items():
        c_v = _r10(anchor * ((1.0 + g_cons / 100.0) ** (yr * 0.75)) * mc)
        b_v = _r10(max(anchor * ((1.0 + g_base / 100.0) ** (yr * 0.82)) * mb, c_v))
        e_v = None if upside_disabled else _r10(max(min(max(anchor, price) * ((1.0 + g_exp / 100.0) ** (yr * 0.85)) * me, price * cap_m), b_v * 1.08))
        proj[f"{yr}Y"] = {"conservative": c_v, "base": b_v, "explosive": e_v}

    return {
        "ticker": ticker,
        "name": name,
        "market": s.get("market") or "KOSPI",
        "sector": sector,
        "price": int(round(price)),
        "eps": eps,
        "bps": bps,
        "roe": roe,
        "target_per": t_per,
        "data_completeness": s.get("data_completeness") or ("ESTIMATED" if interpolated_flag else "FULL"),
        "is_interpolated_estimate": interpolated_flag,
        "forward_fair_value": base_fair,
        "forward_upside_pct": fwd_up,
        "srim_price": fwd.get("forward_srim_price") or calc.get("srim_price"),
        "per_price": fwd.get("forward_per_price") or calc.get("per_price"),
        "pbr_price": fwd.get("forward_pbr_price") or calc.get("pbr_price"),
        "rerating_projection": {"upside_disabled": upside_disabled, **proj},
    }


def _fetch_naver_stock_data(session, ticker):
    """네이버 모바일 증권 API로 종목 현재가, 재무지표(PER/PBR/EPS/BPS/배당), 3년 주가 & 연간 재무 수집"""
    price, chg_pct = np.nan, 0.0
    try:
        r_rt = session.get(
            f"https://polling.finance.naver.com/api/realtime/domestic/stock/{ticker}",
            headers=HEADERS,
            timeout=10,
        )
        if r_rt.status_code == 200:
            datas = r_rt.json().get("datas", [])
            if datas:
                price = _to_float(datas[0].get("closePrice"))
                chg_pct = _to_float(datas[0].get("fluctuationsRatio"), default=0.0)
    except Exception:
        pass

    per, eps, pbr, bps, div = np.nan, np.nan, np.nan, np.nan, 0.0
    try:
        r_int = session.get(
            f"https://m.stock.naver.com/api/stock/{ticker}/integration",
            headers=HEADERS,
            timeout=10,
        )
        if r_int.status_code == 200:
            j = r_int.json()
            for item in j.get("totalInfos", []):
                code = str(item.get("code", "")).lower()
                val = _to_float(item.get("value"))
                if code == "lastcloseprice" and np.isnan(price):
                    price = val
                elif code == "per" and np.isnan(per):
                    per = val
                elif code == "eps" and np.isnan(eps):
                    eps = val
                elif code == "pbr" and np.isnan(pbr):
                    pbr = val
                elif code == "bps" and np.isnan(bps):
                    bps = val
                elif code == "dividendyieldratio" and not np.isnan(val):
                    div = val
    except Exception:
        pass

    annual_map = {}
    annual_pers = []
    has_consensus = False
    consensus_years = []
    try:
        r_fin = session.get(
            f"https://m.stock.naver.com/api/stock/{ticker}/finance/annual",
            headers=HEADERS,
            timeout=10,
        )
        if r_fin.status_code == 200:
            fi = r_fin.json().get("financeInfo", {})
            titles = fi.get("trTitleList", [])
            rows = fi.get("rowList", [])
            col_keys = [
                (t.get("key"), int(str(t.get("key"))[:4]), t.get("isConsensus") == "Y")
                for t in titles
                if t.get("key") and len(str(t.get("key"))) >= 4 and str(t.get("key"))[:4].isdigit()
            ]
            consensus_years = sorted({yr for _, yr, is_cns in col_keys if is_cns})
            has_consensus = len(consensus_years) > 0
            for row in rows:
                rtitle = str(row.get("title", "")).strip().upper()
                cols = row.get("columns", {})
                field = None
                if "EPS" in rtitle:
                    field = "eps"
                elif "BPS" in rtitle:
                    field = "bps"
                elif rtitle.startswith("PER"):
                    field = "per"
                elif "ROE" in rtitle:
                    field = "roe"
                if not field:
                    continue
                for k, yr, is_cns in col_keys:
                    cell = cols.get(k, {})
                    v = _to_float(cell.get("value"))
                    if np.isnan(v):
                        continue
                    annual_map.setdefault(yr, {})[field] = v
                    if field == "per" and not is_cns and 2.5 <= v <= 60.0:
                        annual_pers.append(v)
    except Exception:
        pass

    price_recs = []
    for p in range(1, 13):
        try:
            r_pr = session.get(
                f"https://m.stock.naver.com/api/stock/{ticker}/price?pageSize=60&page={p}",
                headers=HEADERS,
                timeout=10,
            )
            if r_pr.status_code != 200:
                break
            arr = r_pr.json()
            if not isinstance(arr, list) or not arr:
                break
            for item in arr:
                dt_s = item.get("localTradedAt")
                cl = _to_float(item.get("closePrice"))
                if dt_s and not np.isnan(cl):
                    price_recs.append({"Date": pd.to_datetime(dt_s), "종가": cl})
        except Exception:
            break

    hist_df = pd.DataFrame()
    if price_recs:
        hist_df = pd.DataFrame(price_recs).drop_duplicates("Date").set_index("Date").sort_index()
        if np.isnan(price):
            price = float(hist_df["종가"].iloc[-1])

        if (np.isnan(eps) or eps == 0) and not np.isnan(per) and per > 0 and not np.isnan(price):
            eps = price / per
        if (np.isnan(bps) or bps == 0) and not np.isnan(pbr) and pbr > 0 and not np.isnan(price):
            bps = price / pbr

        eps_series, bps_series = [], []
        for dt_idx in hist_df.index:
            yr = dt_idx.year
            e_v = annual_map.get(yr, {}).get("eps") or annual_map.get(yr - 1, {}).get("eps") or eps
            b_v = annual_map.get(yr, {}).get("bps") or annual_map.get(yr - 1, {}).get("bps") or bps
            eps_series.append(e_v if (e_v is not None and not np.isnan(e_v)) else np.nan)
            bps_series.append(b_v if (b_v is not None and not np.isnan(b_v)) else np.nan)

        hist_df["EPS"] = pd.Series(eps_series, index=hist_df.index).ffill().bfill()
        hist_df["BPS"] = pd.Series(bps_series, index=hist_df.index).ffill().bfill()
        hist_df["PER"] = np.where(hist_df["EPS"] > 0, hist_df["종가"] / hist_df["EPS"], np.nan)

    high_52w = None
    ma20_price = None
    ma60_price = None
    ret_60d_pct = None
    if hist_df is not None and not hist_df.empty and "종가" in hist_df.columns:
        try:
            recent_250 = hist_df["종가"].tail(250).dropna()
            if len(recent_250) > 0:
                high_52w = int(round(float(recent_250.max())))
            recent_20 = hist_df["종가"].tail(20).dropna()
            if len(recent_20) >= 5:
                ma20_price = int(round(float(recent_20.mean())))
            recent_60 = hist_df["종가"].tail(60).dropna()
            if len(recent_60) >= 15:
                ma60_price = int(round(float(recent_60.mean())))
                p0 = float(recent_60.iloc[0])
                p1 = float(recent_60.iloc[-1])
                if p0 > 0:
                    ret_60d_pct = round(((p1 / p0) - 1.0) * 100.0, 2)
        except Exception:
            pass

    consensus_roe_1y = None
    consensus_eps_growth_2y = None
    if consensus_years:
        y1 = consensus_years[0]
        c_roe = annual_map.get(y1, {}).get("roe")
        if c_roe is not None and not np.isnan(c_roe):
            consensus_roe_1y = round(float(c_roe), 1)
        base_eps = eps if (not np.isnan(eps) and eps > 0) else annual_map.get(y1 - 1, {}).get("eps")
        y2 = consensus_years[1] if len(consensus_years) >= 2 else y1
        fwd_eps_c = annual_map.get(y2, {}).get("eps")
        if base_eps and base_eps > 0 and fwd_eps_c is not None and not np.isnan(fwd_eps_c):
            span = max(1, y2 - (y1 - 1))
            if fwd_eps_c > 0:
                cagr = (((fwd_eps_c / base_eps) ** (1.0 / span)) - 1.0) * 100.0
                consensus_eps_growth_2y = round(float(cagr), 1)

    return {
        "price": price,
        "chg_pct": chg_pct,
        "high_52w": high_52w,
        "ma20_price": ma20_price,
        "ma60_price": ma60_price,
        "ret_60d_pct": ret_60d_pct,
        "per": per if not np.isnan(per) else (round(price / eps, 2) if (eps and eps > 0 and not np.isnan(price)) else 0.0),
        "pbr": pbr if not np.isnan(pbr) else (round(price / bps, 2) if (bps and bps > 0 and not np.isnan(price)) else 0.0),
        "eps": eps if not np.isnan(eps) else 0.0,
        "bps": bps if not np.isnan(bps) else 0.0,
        "div": div if not np.isnan(div) else 0.0,
        "has_consensus": has_consensus,
        "consensus_roe_1y": consensus_roe_1y,
        "consensus_eps_growth_2y": consensus_eps_growth_2y,
        "hist_df": hist_df,
        "annual_pers": annual_pers,
    }


def analyze_watchlist(watchlist_path="watchlist.json", latest_trade_date=None, macro_signal="ALLOW"):
    """watchlist.json 종목들의 네이버 최신 재무/주가 + 3년 AI 목표PER·가중치 자가학습 실행"""
    if not os.path.exists(watchlist_path):
        return []

    with open(watchlist_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    req_ret = float(cfg.get("required_return_pct", 8.5))
    items = cfg.get("stocks", [])
    if not items:
        return []

    session = requests.Session()
    results = []

    for s in items:
        ticker = str(s["ticker"]).zfill(6)
        name = s.get("name", ticker)
        sector = s.get("sector", "국내주식")
        user_tper = s.get("target_per", "auto")

        try:
            info = _fetch_naver_stock_data(session, ticker)
            price = info["price"]
            if np.isnan(price) or price <= 0:
                continue

            eps = float(info["eps"])
            bps = float(info["bps"])
            profile = learn_stock_valuation_profile(
                hist_df=info["hist_df"],
                annual_pers=info["annual_pers"],
                user_target_per=user_tper,
                req_return_pct=req_ret,
            )

            roe_pct = round((eps / bps) * 100.0, 2) if bps > 0 else 0.0
            roe_clamped = max(-20.0, min(35.0, roe_pct))

            calc = compute_stock_models(
                price=price,
                eps=eps,
                bps=bps,
                roe_pct=roe_clamped,
                target_per=profile["target_per"],
                req_return_pct=req_ret,
                weights=profile["weights"],
            )

            hf = evaluate_hard_filter({"name": name, "price": price, "eps": eps, "bps": bps})
            rerating_score = compute_rerating_score(
                upside_pct=calc["upside_pct"],
                roe_pct=roe_clamped,
                eps=eps,
                hit_rate=profile["model_backtest_hit"],
                div_pct=float(info["div"]),
                hard_filter_passed=hf["passed"],
                macro_signal=macro_signal,
            )
            underv = compute_undervalued_metrics(
                {
                    "name": name,
                    "sector": sector,
                    "per": info["per"],
                    "pbr": info["pbr"],
                    "upside_pct": calc["upside_pct"],
                    "roe": roe_pct,
                    "eps": eps,
                },
                rerating_score=rerating_score,
                macro_signal=macro_signal,
            )
            exp = compute_explosive_rerating(
                {
                    "name": name,
                    "roe": roe_pct,
                    "chg_pct": float(info["chg_pct"]),
                    "ret_60d_pct": info.get("ret_60d_pct"),
                    "upside_pct": calc["upside_pct"],
                    "rerating_score": rerating_score,
                    "hard_filter": hf,
                },
                driver_ctx=None,
                leader_60d_ret=None,
                macro_signal=macro_signal,
            )
            fwd = compute_forward_valuation(
                {
                    "price": price,
                    "eps": eps,
                    "bps": bps,
                    "roe": roe_pct,
                    "target_per": profile["target_per"],
                    "weights_pct": profile["weights_pct"],
                    "sector": sector,
                    "bias_factor": calc["bias_factor"],
                    "one_off_profit_flag": calc["one_off_profit_flag"],
                    "consensus_roe_1y": info.get("consensus_roe_1y"),
                    "consensus_eps_growth_2y": info.get("consensus_eps_growth_2y"),
                    "backlog_to_mcap": s.get("backlog_to_mcap"),
                },
                trailing_calc=calc,
                req_return_pct=req_ret,
            )
            fb_tier_num = 1 if info.get("has_consensus") else 2
            fb_tier_code = "KR_1_CONSENSUS" if fb_tier_num == 1 else "KR_2_SNAPSHOT"
            results.append(
                {
                    "ticker": ticker,
                    "name": name,
                    "sector": sector,
                    "price": int(round(price)),
                    "chg_pct": round(float(info["chg_pct"]), 2),
                    "high_52w": info.get("high_52w"),
                    "ma20_price": info.get("ma20_price"),
                    "ma60_price": info.get("ma60_price"),
                    "ret_60d_pct": info.get("ret_60d_pct"),
                    "eps": int(round(eps)),
                    "bps": int(round(bps)),
                    "per": round(float(info["per"]), 2),
                    "pbr": round(float(info["pbr"]), 2),
                    "div": round(float(info["div"]), 2),
                    "roe": round(roe_pct, 1),
                    "target_per": profile["target_per"],
                    "target_per_source": profile["target_per_source"],
                    "weights_pct": profile["weights_pct"],
                    "best_model": profile["best_model"],
                    "model_backtest_hit": profile["model_backtest_hit"],
                    "ai_val_reason": profile["ai_val_reason"],
                    "hard_filter": hf,
                    "safety_pass": hf["safety_pass"],
                    "exclusion_reasons": hf["exclusion_reasons"],
                    "rerating_score": rerating_score,
                    "regime_signal": get_regime_weight_profile(macro_signal)["signal"],
                    "sector_discount_pct": underv["sector_discount_pct"],
                    "undervalued_score": underv["undervalued_score"],
                    "value_trap_warn": underv["value_trap_warn"],
                    "value_trap_reason": underv["value_trap_reason"],
                    **exp,
                    **fwd,
                    "kr_fallback_tier": fb_tier_num,
                    "fallback_tier": fb_tier_code,
                    **calc,
                }
            )
        except Exception as e:
            print(f"[경고] 종목({name}/{ticker}) 적정주가 계산 건너뜀: {e}")

    results.sort(key=lambda x: x["upside_pct"], reverse=True)
    return results


def _finite_float(value, fallback=None):
    if value is None or value == "":
        return fallback
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    return number if math.isfinite(number) else fallback


def evaluate_hard_filter(stock):
    """
    (1) 하드 필터: 감사거절·한정의견·관리종목, 자본잠식(BPS<=0/50%↑), 상폐기준(시총·동전주·4년적자) 배제
    """
    reasons = []
    audit_ok = True
    capital_ok = True
    delist_ok = True

    opinion = str(stock.get("audit_opinion", "") or "").strip().upper()
    bad_audit = ("거절", "의견거절", "부적정", "한정", "DISCLAIMER", "ADVERSE", "QUALIFIED")
    if (
        stock.get("audit_risk") is True
        or stock.get("is_managed") is True
        or stock.get("trading_halt") is True
        or any(tok in opinion for tok in bad_audit)
    ):
        audit_ok = False
        reasons.append("관리종목/감사의견 리스크" if stock.get("is_managed") else "감사거절·한정의견 배제")

    bps = _finite_float(stock.get("bps"))
    impair_pct = _finite_float(stock.get("capital_impairment_pct"))
    if (
        (bps is not None and bps <= 0)
        or (impair_pct is not None and impair_pct >= 50.0)
        or stock.get("capital_impaired") is True
    ):
        capital_ok = False
        if impair_pct is not None and impair_pct >= 50.0:
            reasons.append(f"자본잠식({impair_pct:.0f}%)")
        else:
            reasons.append("자본잠식(BPS ≤ 0)")

    price = _finite_float(stock.get("price"))
    market = str(stock.get("market", "") or "").upper()
    cap_eok = _finite_float(stock.get("market_cap_eok"))
    if cap_eok is None:
        cap_eok = _finite_float(stock.get("cap_억"))
    if cap_eok is None:
        cap_eok = _finite_float(stock.get("cap_eok"))
    cap_floor = 150.0 if market == "KOSDAQ" else 200.0
    loss_years = _finite_float(stock.get("consecutive_loss_years"), 0.0)
    name = str(stock.get("name", "") or "")

    if (
        stock.get("delist_risk") is True
        or (price is not None and 0 < price < 1000.0)
        or (cap_eok is not None and 0 < cap_eok < cap_floor)
        or (loss_years is not None and loss_years >= 4)
        or any(k in name for k in ("정리매매", "상장폐지", "투자주의환기"))
    ):
        delist_ok = False
        if price is not None and 0 < price < 1000.0:
            reasons.append("상폐기준(1,000원 미만 동전주)")
        elif cap_eok is not None and 0 < cap_eok < cap_floor:
            reasons.append(f"상폐기준(시총 {int(round(float(cap_eok)))}억 < {int(cap_floor)}억)")
        elif loss_years is not None and loss_years >= 4:
            reasons.append(f"상폐기준({int(loss_years)}년 연속 영업적자)")
        elif any(k in name for k in ("정리매매", "상장폐지", "투자주의환기")):
            reasons.append("상폐기준(정리매매/환기종목)")
        else:
            reasons.append("상폐기준(상폐위험 신호)")

    passed = audit_ok and capital_ok and delist_ok
    result = {
        "passed": passed,
        "excluded": not passed,
        "safety_pass": passed,
        "exclusion_reasons": reasons,
        "reasons": reasons,
        "checks": {"audit_ok": audit_ok, "capital_ok": capital_ok, "delist_ok": delist_ok},
        "badge_label": "하드필터 통과" if passed else f"배제 · {reasons[0]}",
    }
    return result


def compute_rerating_score(
    upside_pct,
    roe_pct,
    eps,
    hit_rate=60.0,
    div_pct=0.0,
    hard_filter_passed=True,
    driver_strength=55.0,
    macro_signal="ALLOW",
):
    """미래체력 (rerating_score, 0~99) — 매크로 레짐(ALLOW/REDUCE/BLOCK) 가중치 튜닝 연동"""
    rw = get_regime_weight_profile(macro_signal)["rerating"]
    upside_pct = _finite_float(upside_pct, 0.0)
    roe_pct = _finite_float(roe_pct, 8.0)
    eps = _finite_float(eps, 1.0)
    hit_rate = _finite_float(hit_rate, 60.0)
    div_pct = _finite_float(div_pct, 0.0)
    driver_strength = _finite_float(driver_strength, 55.0)
    roe_norm = max(0.0, min(100.0, 46.0 + (roe_pct - 8.5) * 2.7))
    val_norm = (
        max(0.0, min(34.0, 20.0 + upside_pct * 0.25))
        if eps <= 0
        else max(8.0, min(100.0, 46.0 + upside_pct * 1.15))
    )
    drv_norm = max(0.0, min(100.0, driver_strength))
    trust_norm = max(12.0, min(100.0, ((hit_rate - 45.0) / 35.0) * 65.0 + min(div_pct, 5.0) * 7.0))
    raw = roe_norm * rw["roe"] + val_norm * rw["upside"] + drv_norm * rw["driver"] + trust_norm * rw["trust"]
    score = int(math.floor(max(0.0, min(99.0, raw)) + 0.5))
    if not hard_filter_passed:
        score = min(score, 15)
    return score


def compute_undervalued_metrics(stock, rerating_score=55.0, macro_signal="ALLOW"):
    """(3) 섹터 대비 할인율 + 미래체력 결합 undervalued_score (매크로 레짐 가중치 연동) & VALUE_TRAP_WARN"""
    uw = get_regime_weight_profile(macro_signal)["undervalued"]
    sk = stock.get("sector_key")
    if sk not in SECTOR_BENCHMARKS:
        sk = _classify_sector_bucket(stock.get("name", ""), stock.get("sector", ""))
    bench = SECTOR_BENCHMARKS.get(sk, SECTOR_BENCHMARKS["semi"])

    per = float(stock.get("per", 0.0) or 0.0)
    pbr = float(stock.get("pbr", 0.0) or 0.0)
    upside = float(stock.get("upside_pct", 0.0) or 0.0)
    roe = float(stock.get("roe", 8.0) or 8.0)
    eps = float(stock.get("eps", 1.0) if stock.get("eps") is not None else (1.0 if per > 0 else -1.0))
    eps_growth = float(stock.get("eps_growth_pct", 0.0) or 0.0)
    rr = float(rerating_score)

    if per > 0 and bench["per"] > 0:
        disc = max(-60.0, min(60.0, ((bench["per"] - per) / bench["per"]) * 100.0))
    elif pbr > 0 and bench["pbr"] > 0:
        disc = max(-60.0, min(60.0, ((bench["pbr"] - pbr) / bench["pbr"]) * 100.0))
    else:
        disc = 0.0
    disc = round(disc, 1)

    up_part = max(5.0, min(99.0, 50.0 + upside * 0.9))
    disc_part = max(10.0, min(95.0, 50.0 + disc * 0.9))
    raw_score = uw["upside"] * up_part + uw["discount"] * disc_part + uw["rerating"] * rr

    looks_cheap = upside >= 5.0 or disc >= 15.0 or (0 < pbr < 0.85)
    earnings_weak = eps <= 0 or roe < 5.0 or eps_growth <= -15.0 or rr < 45.0 or stock.get("earnings_trend") == "DOWN"
    trap = bool(stock.get("value_trap_warn")) or (looks_cheap and earnings_weak)
    reasons = []
    if trap:
        if eps <= 0:
            reasons.append("적자(EPS≤0)")
        if roe < 5.0:
            reasons.append(f"저ROE({roe:.1f}%)")
        if eps_growth <= -15.0:
            reasons.append(f"이익역성장({eps_growth:.1f}%)")
        if rr < 45.0:
            reasons.append(f"미래체력 약화({int(round(rr))}점)")
    trap_reason = " · ".join(reasons) if reasons else ("저평가 외형 대비 실적 둔화" if trap else "")

    u_score = int(round(max(5.0, min(99.0, min(raw_score, 44.0) if trap else raw_score))))
    return {
        "sector_key": sk,
        "sector_discount_pct": disc,
        "undervalued_score": u_score,
        "value_trap_warn": trap,
        "value_trap_reason": trap_reason,
        "regime_signal": get_regime_weight_profile(macro_signal)["signal"],
    }


def compute_explosive_rerating(stock, driver_ctx=None, leader_60d_ret=None, macro_signal="ALLOW"):
    """(2) 병목 리레이팅(EXPLOSIVE_RERATING) 선별 & DILUTION_RISK 경고/점수 캡"""
    s = stock or {}
    hf = s.get("hard_filter") or evaluate_hard_filter(s)
    ctx = driver_ctx or {}

    tags = list(ctx.get("bottleneck_tags") or [])
    spec_active = bool(ctx.get("spec_upgrade_active"))
    bottleneck_matched = spec_active and len(tags) > 0
    drv_str = float(ctx.get("strength", 55.0) or 55.0)
    bottleneck_pts = (30.0 if drv_str >= 70.0 else 20.0) if bottleneck_matched else 0.0

    roe = float(s.get("roe", 8.0) or 8.0)
    rev_accel = float(s["rev_accel_pct"]) if s.get("rev_accel_pct") is not None else round(max(-10.0, min(22.0, (roe - 10.0) * 0.9)), 1)
    opm_improve = float(s["opm_improve_pp"]) if s.get("opm_improve_pp") is not None else round(max(-3.0, min(5.0, (roe - 12.0) * 0.2)), 1)
    rev_pts = max(0.0, min(14.0, rev_accel * 0.65)) if rev_accel > 0 else 0.0
    opm_pts = max(0.0, min(14.0, opm_improve * 3.5)) if opm_improve > 0 else 0.0

    stock_60d = float(s.get("ret_60d_pct") if s.get("ret_60d_pct") is not None else float(s.get("chg_pct", 0.0) or 0.0) * 3.0)
    ref_leader = float(leader_60d_ret) if leader_60d_ret is not None else (stock_60d + 10.0 if ctx.get("role_type") == "DERIVATIVE" else stock_60d)
    gap_60d = round(ref_leader - stock_60d, 1)
    if gap_60d >= 8.0:
        catchup_pts = max(8.0, min(15.0, 8.0 + (gap_60d - 8.0) * 0.6))
    elif stock_60d >= 10.0 and ctx.get("role_type") == "LEADER":
        catchup_pts = 10.0
    else:
        catchup_pts = max(0.0, min(7.0, gap_60d * 0.6))

    vol_ratio = float(s.get("volume_ratio_20d", 1.0) or 1.0)
    turnover_surge = bool(s.get("turnover_surge_flag")) or vol_ratio >= 1.8
    surge_pts = 12.0 if turnover_surge else 0.0

    rr = float(s.get("rerating_score", 55.0) or 55.0)
    health_pts = max(0.0, min(15.0, (rr - 45.0) * 0.35 + (4.0 if float(s.get("upside_pct", 0.0) or 0.0) > 0 else 0.0)))

    dilution_pct = float(s.get("share_dilution_pct", 0.0) or 0.0)
    name_memo = f"{s.get('name', '')} {s.get('memo', '')}"
    dilution_risk = bool(
        s.get("dilution_risk")
        or s.get("cb_bw_overhang")
        or s.get("paid_in_capital_increase")
        or dilution_pct >= 10.0
        or any(k in name_memo for k in ("유상증자", "전환사채", "신주인수권", "희석"))
    )
    dilution_reason = ""
    if dilution_risk:
        if s.get("paid_in_capital_increase"):
            dilution_reason = "유상증자 진행/예고"
        elif s.get("cb_bw_overhang"):
            dilution_reason = "CB/BW 대규모 오버행"
        elif dilution_pct >= 10.0:
            dilution_reason = f"주식수 희석률 {dilution_pct:.1f}%"
        else:
            dilution_reason = "유증·희석 리스크 경고"

    regime_prof = get_regime_weight_profile(macro_signal)
    exp_cfg = regime_prof.get("explosive", {"min_score": 70, "dilution_cap": 48})
    score = int(round(max(0.0, min(99.0, bottleneck_pts + rev_pts + opm_pts + catchup_pts + surge_pts + health_pts))))
    if not hf.get("safety_pass", hf.get("passed", True)):
        score = min(score, 15)
    elif dilution_risk:
        score = min(score, int(exp_cfg["dilution_cap"]))

    qualified = bool(
        hf.get("safety_pass", hf.get("passed", True))
        and not dilution_risk
        and bottleneck_matched
        and score >= int(exp_cfg["min_score"])
    )
    reasons = []
    if bottleneck_matched:
        reasons.append(f"병목태그({ctx.get('bottleneck_tag') or tags[0]})")
    if rev_accel >= 10.0 and opm_improve >= 1.5:
        reasons.append(f"매출+{rev_accel:.1f}%·OPM+{opm_improve:.1f}%p")
    if gap_60d >= 8.0:
        reasons.append(f"대장주60D괴리 +{gap_60d:.1f}%p")
    if turnover_surge:
        reasons.append("거래대금 급증")
    if dilution_risk:
        reasons.append(f"DILUTION_RISK({dilution_reason})")

    return {
        "explosive_rerating_score": score,
        "explosive_rerating_flag": qualified,
        "explosive_min_score": int(exp_cfg["min_score"]),
        "regime_signal": regime_prof["signal"],
        "bottleneck_matched": bottleneck_matched,
        "rev_accel_pct": rev_accel,
        "opm_improve_pp": opm_improve,
        "ret_60d_pct": round(stock_60d, 2),
        "ret_60d_gap_vs_leader": gap_60d,
        "turnover_surge_flag": turnover_surge,
        "dilution_risk": dilution_risk,
        "dilution_reason": dilution_reason,
        "explosive_reasons": reasons,
    }


def _classify_sector_bucket(name, sector_text=""):
    txt = f"{name} {sector_text}".lower()
    if any(k in txt for k in ["반도체", "하이닉스", "삼성전자", "기판", "pcb", "소부장", "한미반도체", "리노공업", "이수페타시스", "파두", "대덕전자", "hbm", "메모리", "db하이텍", "테크윙", "주성"]):
        return "semi"
    if any(k in txt for k in ["배터리", "2차전지", "양극재", "음극재", "전해액", "에코프로", "포스코퓨처엠", "lg에너지솔루션", "엘앤에프", "리튬", "소재", "코스모신소재", "화학"]):
        return "battery"
    if any(k in txt for k in ["방산", "전력", "변압기", "전선", "원전", "자동차", "기아", "현대차", "한화에어로", "현대로템", "electric", "일렉트릭", "중공업", "에너빌리티", "조선", "항공우주", "넥스원", "한화에어로스페이스", "ls electric", "hd현대일렉트릭", "효성중공업", "두산에너빌리티", "hd한국조선해양", "한화오션", "해운"]):
        return "ind"
    if any(k in txt for k in ["금융", "은행", "증권", "보험", "지주", "kb금융", "신한", "하나금융", "밸류업", "신한지주", "하나금융지주", "우리금융지주", "메리츠금융지주", "기업은행", "삼성생명", "삼성화재"]):
        return "fin"
    return "bio"


def _fetch_all_listed_stage1(session):
    """
    [1단계: 코스피·코스닥 상장 전 종목 고속 전수 수집]
    네이버 금융 시가총액 페이지(sosok=0 코스피, sosok=1 코스닥)에서 전 종목 시세·PER·ROE·시총·거래량 수집
    """
    from bs4 import BeautifulSoup

    all_rows = []
    for sosok, mkt_name in [(0, "KOSPI"), (1, "KOSDAQ")]:
        for page in range(1, 36):
            url = f"https://finance.naver.com/sise/sise_market_sum.naver?sosok={sosok}&page={page}"
            try:
                res = session.get(url, headers=HEADERS, timeout=10)
                if res.status_code != 200:
                    break
                soup = BeautifulSoup(res.text, "html.parser")
                table = soup.select_one("table.type_2")
                if not table:
                    break
                rows = table.select("tr")
                page_count = 0
                for tr in rows:
                    link = tr.select_one("a.tltle")
                    if not link:
                        continue
                    href = link.get("href", "")
                    m_code = re.search(r"code=([0-9A-Za-z]{6})", href)
                    if not m_code:
                        continue
                    ticker = m_code.group(1).zfill(6)
                    name = link.get_text(strip=True)

                    if "스팩" in name or "우" in name[-1:] or "리츠" in name:
                        continue

                    tds = [td.get_text(strip=True) for td in tr.select("td")]
                    if len(tds) < 12:
                        continue

                    price = _to_float(tds[2])
                    per = _to_float(tds[10])
                    roe = _to_float(tds[11])
                    vol = _to_float(tds[9], default=0.0)
                    cap_억 = _to_float(tds[6], default=0.0)

                    if np.isnan(price) or price <= 0:
                        continue
                    if np.isnan(per) or per <= 1.0 or per > 55.0:
                        continue
                    if cap_억 < 1500 or vol < 5000:
                        continue

                    roe_val = roe if (not np.isnan(roe) and -15.0 <= roe <= 45.0) else round(100.0 / per, 1)
                    val_attract = (
                        (15.0 / max(per, 2.0)) * 45.0
                        + max(0.0, min(35.0, roe_val * 1.4))
                        + min(20.0, np.log10(max(cap_억, 100.0)) * 3.5)
                    )

                    all_rows.append(
                        {
                            "ticker": ticker,
                            "name": name,
                            "market": mkt_name,
                            "sector_key": _classify_sector_bucket(name, mkt_name),
                            "price": int(round(price)),
                            "per": round(float(per), 1),
                            "roe": round(float(roe_val), 1),
                            "cap_억": cap_억,
                            "val_attract": round(float(val_attract), 2),
                        }
                    )
                    page_count += 1
                if page_count == 0:
                    break
            except Exception as e:
                print(f"[경고] 전종목 1차 스캔({mkt_name} p.{page}) 실패: {e}")
                break

    dedup = {}
    for r in all_rows:
        if r["ticker"] not in dedup:
            dedup[r["ticker"]] = r
    return list(dedup.values())


def scan_ai_undervalued_by_sector(watchlist_path="watchlist.json", req_return_pct=8.5, top_n=10, macro_signal="ALLOW"):
    """
    [상장 전수 1차 스캔 → 섹터별 2차 3년 AI 정밀 학습 → 섹터별 TOP 10 반환]
    """
    watchlist_items = []
    if watchlist_path and os.path.exists(watchlist_path):
        try:
            with open(watchlist_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            req_return_pct = float(cfg.get("required_return_pct", req_return_pct))
            for s in cfg.get("stocks", []):
                t = str(s.get("ticker", "")).zfill(6)
                nm = s.get("name", t)
                watchlist_items.append(
                    {
                        "ticker": t,
                        "name": nm,
                        "sector_key": _classify_sector_bucket(nm, s.get("sector", "")),
                        "sector_label": s.get("sector", "관심종목"),
                        "target_per": s.get("target_per", "auto"),
                        "is_watch": True,
                    }
                )
        except Exception:
            pass

    session = requests.Session()
    print("    · [1단계] 코스피·코스닥 상장 전 종목 밸류에이션 고속 전수 스크리닝...")
    all_listed = _fetch_all_listed_stage1(session)
    print(f"    · [1단계 완료] 유효 펀더멘털 상장종목 {len(all_listed)}개 필터링됨")

    selected_map = {}
    for sk in SECTOR_KEYS:
        sec_pool = [r for r in all_listed if r["sector_key"] == sk]
        sec_pool.sort(key=lambda x: x["val_attract"], reverse=True)
        for r in sec_pool[:12]:
            selected_map[r["ticker"]] = {
                "ticker": r["ticker"],
                "name": r["name"],
                "sector_key": sk,
                "sector_label": SECTOR_LABELS_KO.get(sk, sk),
                "target_per": "auto",
                "is_watch": False,
            }

    for w in watchlist_items:
        selected_map[w["ticker"]] = w

    stage2_targets = list(selected_map.values())
    print(f"    · [2단계] 섹터별 선발 {len(stage2_targets)}종목 3년 PER·백테스트 가중치 AI 정밀 분석...")

    evaluated = []
    hard_filter_excluded_count = 0
    for item in stage2_targets:
        ticker = item["ticker"]
        name = item["name"]
        sk = item["sector_key"]
        sec_ko = SECTOR_LABELS_KO.get(sk, "기타")
        try:
            info = _fetch_naver_stock_data(session, ticker)
            price = info["price"]
            if np.isnan(price) or price <= 0:
                continue
            eps = float(info["eps"])
            bps = float(info["bps"])
            hf = evaluate_hard_filter({"name": name, "price": price, "eps": eps, "bps": bps})
            if hf["excluded"]:
                hard_filter_excluded_count += 1
                continue
            if eps <= 0 and bps <= 0:
                continue

            profile = learn_stock_valuation_profile(
                hist_df=info["hist_df"],
                annual_pers=info["annual_pers"],
                user_target_per=item.get("target_per", "auto"),
                req_return_pct=req_return_pct,
            )
            roe_pct = round((eps / bps) * 100.0, 2) if bps > 0 else 0.0
            roe_clamped = max(-20.0, min(35.0, roe_pct))

            calc = compute_stock_models(
                price=price,
                eps=eps,
                bps=bps,
                roe_pct=roe_clamped,
                target_per=profile["target_per"],
                req_return_pct=req_return_pct,
                weights=profile["weights"],
            )

            margin_score = max(-30.0, min(60.0, calc["upside_pct"] * 0.85))
            roe_bonus = max(-10.0, min(20.0, (roe_clamped - 8.0) * 0.9))
            bt_bonus = max(0.0, min(20.0, (profile["model_backtest_hit"] - 60.0) * 0.8))
            smart_score = int(round(max(5.0, min(99.0, 35.0 + margin_score + roe_bonus + bt_bonus))))
            rerating_score = compute_rerating_score(
                upside_pct=calc["upside_pct"],
                roe_pct=roe_clamped,
                eps=eps,
                hit_rate=profile["model_backtest_hit"],
                div_pct=float(info["div"]),
                hard_filter_passed=True,
                macro_signal=macro_signal,
            )

            if calc["upside_pct"] >= 25.0 and smart_score >= 70:
                ai_tag = "AI 강력 저평가"
            elif calc["upside_pct"] >= 10.0 and smart_score >= 55:
                ai_tag = "AI 저평가 유망"
            elif calc["upside_pct"] >= -10.0:
                ai_tag = "AI 적정 밸류"
            else:
                ai_tag = "AI 할증 경계"

            fb_tier_num = 1 if info.get("has_consensus") else 2
            fb_tier_code = "KR_1_CONSENSUS" if fb_tier_num == 1 else "KR_2_SNAPSHOT"
            underv = compute_undervalued_metrics(
                {"name": name, "sector": sec_ko, "sector_key": sk, "per": info["per"], "pbr": info["pbr"], "upside_pct": calc["upside_pct"], "roe": roe_pct, "eps": eps},
                rerating_score=rerating_score,
                macro_signal=macro_signal,
            )
            exp = compute_explosive_rerating(
                {
                    "name": name,
                    "roe": roe_pct,
                    "chg_pct": float(info["chg_pct"]),
                    "ret_60d_pct": info.get("ret_60d_pct"),
                    "upside_pct": calc["upside_pct"],
                    "rerating_score": rerating_score,
                    "hard_filter": hf,
                },
                driver_ctx=None,
                leader_60d_ret=None,
                macro_signal=macro_signal,
            )
            fwd = compute_forward_valuation(
                {
                    "price": price,
                    "eps": eps,
                    "bps": bps,
                    "roe": roe_pct,
                    "target_per": profile["target_per"],
                    "weights_pct": profile["weights_pct"],
                    "sector": sec_ko,
                    "bias_factor": calc["bias_factor"],
                    "one_off_profit_flag": calc["one_off_profit_flag"],
                    "consensus_roe_1y": info.get("consensus_roe_1y"),
                    "consensus_eps_growth_2y": info.get("consensus_eps_growth_2y"),
                },
                trailing_calc=calc,
                req_return_pct=req_return_pct,
            )
            evaluated.append(
                {
                    "ticker": ticker,
                    "name": name,
                    "sector": sec_ko,
                    "sector_key": sk,
                    "price": int(round(price)),
                    "high_52w": info.get("high_52w"),
                    "ma20_price": info.get("ma20_price"),
                    "ma60_price": info.get("ma60_price"),
                    "ret_60d_pct": info.get("ret_60d_pct"),
                    "fair_price": calc["fair_price"],
                    "fair_range": calc["fair_range"],
                    "bias_factor": calc["bias_factor"],
                    "one_off_profit_flag": calc["one_off_profit_flag"],
                    "one_off_reason": calc["one_off_reason"],
                    "upside_pct": calc["upside_pct"],
                    "roe": round(roe_pct, 1),
                    "per": round(float(info["per"]), 1),
                    "pbr": round(float(info["pbr"]), 2),
                    "target_per": profile["target_per"],
                    "best_model": profile["best_model"],
                    "model_backtest_hit": profile["model_backtest_hit"],
                    "smart_score": smart_score,
                    "rerating_score": rerating_score,
                    "regime_signal": get_regime_weight_profile(macro_signal)["signal"],
                    "sector_discount_pct": underv["sector_discount_pct"],
                    "undervalued_score": underv["undervalued_score"],
                    "value_trap_warn": underv["value_trap_warn"],
                    "value_trap_reason": underv["value_trap_reason"],
                    **exp,
                    **fwd,
                    "kr_fallback_tier": fb_tier_num,
                    "fallback_tier": fb_tier_code,
                    "hard_filter": hf,
                    "safety_pass": hf["safety_pass"],
                    "exclusion_reasons": hf["exclusion_reasons"],
                    "ai_tag": ai_tag,
                }
            )
        except Exception as e:
            print(f"[경고] 2차 AI 정밀분석 건너뜀({name}/{ticker}): {e}")

    by_sector = {"all": [], "semi": [], "battery": [], "ind": [], "fin": [], "bio": []}
    rank_key = lambda x: (0 if x.get("value_trap_warn") else 1, x.get("undervalued_score", x["smart_score"]), x["upside_pct"])
    for sk in SECTOR_KEYS:
        sec_list = [x for x in evaluated if x["sector_key"] == sk]
        sec_list.sort(key=rank_key, reverse=True)
        by_sector[sk] = sec_list[:top_n]

    overall_top = sorted(evaluated, key=rank_key, reverse=True)
    by_sector["all"] = overall_top[:top_n]

    return {
        "scanned_universe_count": len(all_listed),
        "deep_analyzed_count": len(evaluated),
        "hard_filter_excluded_count": hard_filter_excluded_count,
        "top_n_per_sector": top_n,
        "by_sector": by_sector,
    }


def main():
    parser = argparse.ArgumentParser(description="추적 레이더(track-radar) 단독 적정주가 분석 실행기")
    parser.add_argument("--watchlist", default="watchlist.json", help="관심종목 JSON 경로")
    parser.add_argument("--out", default="valuation_output.json", help="결과 JSON 출력 경로")
    parser.add_argument("--top-n", type=int, default=10, help="섹터별 선별 종목 수 (기본 10)")
    parser.add_argument("--req-return", type=float, default=8.5, help="요구수익률 할인율(%) 기본값")
    parser.add_argument("--macro-signal", default="ALLOW", choices=["ALLOW", "REDUCE", "BLOCK"], help="매크로 레짐 가중치 프로파일")
    parser.add_argument("--skip-scan", action="store_true", help="전수 스캔(섹터 TOP 10)을 생략하고 관심종목만 분석")
    args = parser.parse_args()

    print(f"▶ 관심종목 적정주가 분석 시작: {args.watchlist} (레짐: {args.macro_signal})")
    stocks = analyze_watchlist(watchlist_path=args.watchlist, macro_signal=args.macro_signal)
    print(f"  · 완료: {len(stocks)}종목 분석됨")

    if args.skip_scan:
        sector_pack = {
            "scanned_universe_count": 0,
            "deep_analyzed_count": 0,
            "top_n_per_sector": args.top_n,
            "by_sector": {"all": [], "semi": [], "battery": [], "ind": [], "fin": [], "bio": []},
        }
    else:
        print("▶ 상장 전수 스캔 & 섹터별 TOP 10 정밀 분석 시작...")
        sector_pack = scan_ai_undervalued_by_sector(
            watchlist_path=args.watchlist,
            req_return_pct=args.req_return,
            top_n=args.top_n,
            macro_signal=args.macro_signal,
        )

    payload = {
        "updated_at": datetime.now(KST).strftime("%Y-%m-%d %H:%M KST"),
        "macro_signal": args.macro_signal,
        "regime_profile": get_regime_weight_profile(args.macro_signal),
        "valuation": {
            "stocks": stocks,
            "ai_undervalued_by_sector": sector_pack,
            "ai_undervalued": sector_pack["by_sector"].get("all", []),
        },
    }

    out_dir = os.path.dirname(os.path.abspath(args.out))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print(f"✅ 저장 완료: {args.out}")


if __name__ == "__main__":
    main()
