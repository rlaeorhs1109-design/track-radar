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
import json
import math
import os
import sys
from datetime import datetime

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import valuation_engine as ve


HTTP_TIMEOUT = int(os.environ.get("RADAR_HTTP_TIMEOUT", "10"))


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


def _ensure_forward_fields(rec, req_return_pct=8.5):
    """v2.0.0 선행 적정주가 필수 필드(forward_fair_value, forward_upside_pct, forward_basis, revision_trend, backlog_to_mcap) 보정"""
    required = (
        "forward_fair_value",
        "forward_upside_pct",
        "forward_basis",
        "revision_trend",
        "backlog_to_mcap",
    )
    if all(k in rec for k in required) and rec.get("forward_fair_value") is not None:
        return rec
    fwd = ve.compute_forward_valuation(rec, trailing_calc=rec, req_return_pct=req_return_pct)
    for k, v in fwd.items():
        if k not in rec or rec[k] is None:
            rec[k] = v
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


def _collect_universe_items(watchlist_cfg, driver_map):
    """관심종목 + driver_map 대장주·파생주 통합 수집 목록 생성 (중복 제거)"""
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
                        "is_watchlist": False,
                    }
                elif by_ticker[t].get("backlog_to_mcap") is None and entry.get("backlog_to_mcap") is not None:
                    by_ticker[t]["backlog_to_mcap"] = entry.get("backlog_to_mcap")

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

    universe = _collect_universe_items(watchlist_cfg, driver_map)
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
            profile = ve.learn_stock_valuation_profile(
                hist_df=info.get("hist_df"),
                annual_pers=info.get("annual_pers"),
                user_target_per=user_tper,
                req_return_pct=req_return_pct,
            )

            roe_pct = round((eps / bps) * 100.0, 2) if bps > 0 else 0.0
            roe_clamped = max(-20.0, min(35.0, roe_pct))

            prev_st = prev_stocks_map.get(ticker, {})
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
                    "consensus_roe_1y": info.get("consensus_roe_1y"),
                    "consensus_eps_growth_2y": info.get("consensus_eps_growth_2y"),
                    "rev_accel_pct": prev_st.get("rev_accel_pct"),
                    "opm_improve_pp": prev_st.get("opm_improve_pp"),
                    "backlog_to_mcap": backlog_to_mcap,
                },
                trailing_calc=calc,
                req_return_pct=req_return_pct,
            )

            fb_tier_num = 1 if info.get("has_consensus") else 2
            fb_tier_code = "KR_1_CONSENSUS" if fb_tier_num == 1 else "KR_2_SNAPSHOT"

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
                "consensus_roe_1y": info.get("consensus_roe_1y"),
                "consensus_eps_growth_2y": info.get("consensus_eps_growth_2y"),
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
            print(f"[경고] 종목({name}/{ticker}) 갱신 실패 → 직전 스냅샷 보존: {exc}")

    # 최소 유효 성공 기준 미달 시 기존 파일 전체 보존 + stale_fallback 메타 기록
    min_required = max(1, int(math.ceil(len(universe) * 0.35)))
    if live_ok_count < min_required:
        reason = f"유효 종가 수집 부족 ({live_ok_count}/{len(universe)}건 성공)"
        print(f"[폴백] valuation_data.json 직전 스냅샷 유지: {reason}")
        if isinstance(prev_val_data, dict) and (prev_val_data.get("valuation") or {}).get("stocks"):
            preserved = dict(prev_val_data)
            val_sec = dict(preserved.get("valuation") or {})
            val_sec["stocks"] = [
                _ensure_forward_fields(dict(s), req_return_pct=req_return_pct)
                for s in val_sec.get("stocks", [])
            ]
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
            safe_pool = [s for s in live_results if s.get("safety_pass", True)]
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

    live_results.sort(key=lambda x: x.get("forward_upside_pct", x.get("upside_pct", -999)), reverse=True)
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


def main():
    parser = argparse.ArgumentParser(description="추적 레이더 Step 3 일간 자동 갱신 파이프라인")
    parser.add_argument("--watchlist", default="data/watchlist.json", help="관심종목 JSON 경로")
    parser.add_argument("--driver-map", default="data/driver_map.json", help="드라이버 맵 JSON 경로")
    parser.add_argument("--valuation-out", default="data/valuation_data.json", help="valuation_data.json 출력 경로")
    parser.add_argument("--signals-out", default="data/driver_signals.json", help="driver_signals.json 출력 경로")
    parser.add_argument("--req-return", type=float, default=8.5, help="요구수익률 할인율(%) 기본값")
    parser.add_argument("--skip-scan", action="store_true", help="전수 섹터 스캔 생략(빠른 갱신)")
    parser.add_argument("--dry-run", action="store_true", help="파일을 저장하지 않고 결과 요약만 출력")
    parser.add_argument("--simulate-offline", action="store_true", help="외부 장애/폴백 방어 동작 테스트용")
    args = parser.parse_args()

    watchlist_cfg = _load_json_safe(args.watchlist, {"required_return_pct": args.req_return, "stocks": []})
    driver_map = _load_json_safe(args.driver_map, {"drivers": []})
    prev_val = _load_json_safe(args.valuation_out, None)
    prev_sig = _load_json_safe(args.signals_out, None)
    req_ret = float((watchlist_cfg or {}).get("required_return_pct", args.req_return))

    session = ve.requests.Session()

    print(f"▶ [1/2] valuation_data.json 일간 갱신 시작 (watchlist={args.watchlist}, driver_map={args.driver_map})")
    val_payload, stock_aux, val_live = update_valuation_snapshot(
        session=session,
        watchlist_cfg=watchlist_cfg,
        driver_map=driver_map,
        prev_val_data=prev_val,
        req_return_pct=req_ret,
        skip_scan=args.skip_scan,
        simulate_offline=args.simulate_offline,
    )

    print("▶ [2/2] driver_signals.json 일간 갱신 시작 (6개 드라이버 · 대장주 TOP 3 · 파생주 매칭)")
    sig_payload, sig_live = update_driver_signals(
        driver_map=driver_map,
        val_payload=val_payload,
        stock_aux=stock_aux,
        prev_signals_data=prev_sig,
        val_was_live=val_live,
    )

    if args.dry_run:
        print(
            f"[DRY-RUN] valuation(live={val_live}, stale={val_payload.get('stale_fallback')}, "
            f"stocks={len((val_payload.get('valuation') or {}).get('stocks', []))}) | "
            f"signals(live={sig_live}, stale={sig_payload.get('stale_fallback')}, "
            f"drivers={len(sig_payload.get('signals', []))}, top3={len(sig_payload.get('leader_top3', []))})"
        )
        return

    _write_json_atomic(args.valuation_out, val_payload)
    _write_json_atomic(args.signals_out, sig_payload)
    print(
        f"✅ 저장 완료: {args.valuation_out} (stale={val_payload.get('stale_fallback')}) / "
        f"{args.signals_out} (stale={sig_payload.get('stale_fallback')})"
    )


if __name__ == "__main__":
    main()
