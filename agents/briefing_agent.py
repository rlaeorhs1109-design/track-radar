#!/usr/bin/env python3
"""
Phase 4: 독립 일간 브리핑 통합 에이전트 (agents/briefing_agent.py)
- Phase 2~3 산출물(valuation_agent_latest.json, flow_agent_latest.json, risk_agent_latest.json)을 통합해
  1) reports/daily_briefing_latest.md (모바일 친화 요약 브리핑)
  2) reports/daily_briefing_latest.json (텔레그램/대시보드 연동용 구조화 JSON)
  을 자동 생성한다.
- 텔레그램 발송용 포맷터(format_telegram_text()) 및 안전 dry-run 발송기 포함
  (실제 발송은 TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID 환경변수 + --send-telegram 명시 시에만 동작)
"""

from __future__ import annotations

import json
import os
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

VALUATION_REPORT_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
FLOW_REPORT_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
RISK_REPORT_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")

DEFAULT_MD_PATH = os.path.join(REPORTS_DIR, "daily_briefing_latest.md")
DEFAULT_JSON_PATH = os.path.join(REPORTS_DIR, "daily_briefing_latest.json")

SECTOR_LABELS = (
    ("all", "전체"),
    ("semi", "반도체"),
    ("battery", "2차전지"),
    ("ai_power", "AI·전력"),
    ("bio", "바이오"),
    ("defense_space", "방산·우주"),
    ("other", "기타"),
)

TREND_STATE_KO = {
    "REVERSAL_TO_ALIGNED": "역배열→정배열 전환",
    "ALIGNED_UP_EARLY": "정배열 초기",
    "ALIGNED_UP": "정배열 진행",
    "PULLBACK_ON_MA60": "60일선 눌림목",
    "BASE_LINE_RECOVERY": "기준선 회복",
    "REVERSE_ALIGNED": "역배열 약세",
    "MA_DATA_UNAVAILABLE": "일봉 미확보",
}

KST = timezone(timedelta(hours=9))


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _load_json(path: str, default=None):
    if not os.path.exists(path):
        return default if default is not None else {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default if default is not None else {}


def _fmt_krw(val) -> str:
    if val is None:
        return "-"
    try:
        return f"{int(round(float(val))):,}원"
    except Exception:
        return "-"


def _fmt_pct(val) -> str:
    if val is None:
        return "-"
    try:
        v = float(val)
        return f"{v:+.1f}%"
    except Exception:
        return "-"


def _write_text_atomic(path: str, content: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(content)
    os.replace(tmp_path, path)


def build_briefing_payload(
    valuation_path: str = VALUATION_REPORT_PATH,
    flow_path: str = FLOW_REPORT_PATH,
    risk_path: str = RISK_REPORT_PATH,
) -> dict:
    val_rep = _load_json(valuation_path, {})
    flow_rep = _load_json(flow_path, {})
    risk_rep = _load_json(risk_path, {})

    market_close_date = (
        val_rep.get("market_close_date")
        or risk_rep.get("market_close_date")
        or flow_rep.get("source_valuation_close_date")
        or ""
    )
    price_as_of = val_rep.get("price_as_of") or ""

    macro_brake = risk_rep.get("macro_brake") or {
        "signal": (flow_rep.get("macro_liquidity") or {}).get("macro_signal", "REDUCE"),
        "label": (flow_rep.get("macro_liquidity") or {}).get("macro_label", "비중 축소"),
        "weight_multiplier": 0.5,
        "liquidity_score": (flow_rep.get("macro_liquidity") or {}).get("liquidity_score"),
        "guide": "매크로 브레이크 기준 선별 접근",
    }
    concentration = risk_rep.get("portfolio_concentration") or {}

    # 보유·관심 4종목 행동 권고 통합
    val_by_tk = {
        str(r.get("ticker", "")).zfill(6): r
        for r in (val_rep.get("portfolio_diagnostics") or [])
        if isinstance(r, dict) and r.get("ticker")
    }
    flow_by_tk = {
        str(r.get("ticker", "")).zfill(6): r
        for r in (flow_rep.get("portfolio_flow_signals") or [])
        if isinstance(r, dict) and r.get("ticker")
    }

    portfolio_actions = []
    for rec in risk_rep.get("stock_recommendations") or []:
        tk = str(rec.get("ticker", "")).zfill(6)
        v_row = val_by_tk.get(tk) or {}
        f_row = flow_by_tk.get(tk) or {}
        t1 = v_row.get("tier1_current") or {}
        t2_proj = v_row.get("tier2_projection") or {}
        t2_3y = t2_proj.get("3Y") or {}
        t2_detail = t2_proj.get("explosive_3y_detail") or {}
        t2_range = t2_detail.get("range") or {}
        portfolio_actions.append(
            {
                "ticker": tk,
                "name": rec.get("name") or v_row.get("name") or tk,
                "asset_type": v_row.get("asset_type") or "EQUITY",
                "sector_label": rec.get("sector_label") or "",
                "current_price": rec.get("current_price") or v_row.get("current_price") or 0,
                "tier1_fair_value": rec.get("tier1_fair_value") or t1.get("fair_value") or 0,
                "tier1_upside_pct": rec.get("tier1_upside_pct") if rec.get("tier1_upside_pct") is not None else t1.get("upside_pct"),
                "tier2_3y_explosive": rec.get("tier2_3y_explosive") or t2_3y.get("explosive"),
                "tier2_3y_range": {
                    "low": t2_range.get("low"),
                    "base": t2_range.get("base"),
                    "high": t2_range.get("high"),
                } if t2_range else None,
                "tier2_3y_confidence_score": t2_detail.get("confidence_score"),
                "tier2_3y_confidence_grade": t2_detail.get("confidence_grade"),
                "tier2_3y_model_path": t2_detail.get("model_path") or t2_proj.get("model_path"),
                "tier2_3y_note": t2_detail.get("summary_note") or "",
                "action_code": rec.get("action_code"),
                "action_label": rec.get("action_label"),
                "risk_score": rec.get("risk_score"),
                "risk_level": rec.get("risk_level"),
                "suggested_weight_cap_pct": rec.get("suggested_weight_cap_pct"),
                "flow_score": rec.get("flow_score") or f_row.get("flow_score"),
                "trend_state": rec.get("trend_alignment_state") or ((f_row.get("technical") or {}).get("trend_alignment_state")),
                "anomaly_tags": list(rec.get("anomaly_tags") or []),
                "primary_reason": (rec.get("reasons") or [""])[0],
                "tree_tier1": v_row.get("tree_tier1"),
                "tree_tier2": v_row.get("tree_tier2"),
                "tree_tier3": v_row.get("tree_tier3"),
            }
        )

    # 수급·추세 전환 상위 후보 5선
    trend_sum = flow_rep.get("trend_reversal_summary") or {}
    top_trend_5 = []
    for c in (trend_sum.get("candidates") or [])[:5]:
        state_code = c.get("trend_alignment_state") or ""
        top_trend_5.append(
            {
                "ticker": c.get("ticker"),
                "name": c.get("name"),
                "current_price": c.get("current_price"),
                "driver_name": c.get("driver_name"),
                "flow_score": c.get("flow_score"),
                "foreign_flow_dir": c.get("foreign_flow_dir"),
                "inst_flow_dir": c.get("inst_flow_dir"),
                "trend_state": state_code,
                "trend_state_ko": TREND_STATE_KO.get(state_code, state_code),
                "disparity_20d_pct": c.get("disparity_20d_pct"),
                "disparity_60d_pct": c.get("disparity_60d_pct"),
                "trend_note": c.get("trend_note"),
            }
        )

    # 섹터별 저평가 TOP10 요약
    sec_raw = val_rep.get("sector_undervalued_top10") or {}
    sec_counts = sec_raw.get("counts_by_sector") or {}
    sec_by = sec_raw.get("by_sector") or {}

    sector_summary = []
    for sec_k, sec_lbl in SECTOR_LABELS:
        rows = sec_by.get(sec_k) or []
        limit_n = 5 if sec_k == "all" else 3
        sector_summary.append(
            {
                "sector_key": sec_k,
                "sector_label": sec_lbl,
                "undervalued_count": int(sec_counts.get(sec_k, len(rows))),
                "top_picks": [
                    {
                        "ticker": x.get("ticker"),
                        "name": x.get("name"),
                        "current_price": x.get("current_price"),
                        "tier1_fair_value": x.get("tier1_fair_value"),
                        "tier1_upside_pct": x.get("tier1_upside_pct"),
                        "valuation_source": x.get("valuation_source"),
                    }
                    for x in rows[:limit_n]
                ],
            }
        )

    briefing = {
        "schema_version": "track-radar-daily-briefing/1.0",
        "generated_at": _now_kst_str(),
        "market_close_date": market_close_date,
        "price_as_of": price_as_of,
        "universe_count": val_rep.get("universe_count", 0),
        "rolling_estimate_years": val_rep.get("rolling_estimate_years") or [],
        "consensus_cache_status": val_rep.get("consensus_cache_status") or {},
        "classification_tree_summary": val_rep.get("classification_tree_summary") or {},
        "macro_brake": macro_brake,
        "portfolio_concentration": {
            "level": concentration.get("concentration_level", "NONE"),
            "max_sector_share_pct": concentration.get("max_sector_share_pct", 0.0),
            "concentrated_sectors": concentration.get("concentrated_sectors") or [],
            "anomaly_density_pct": concentration.get("anomaly_density_pct", 0.0),
            "flags": concentration.get("concentration_flags") or [],
        },
        "action_summary": risk_rep.get("action_summary") or {},
        "portfolio_actions": portfolio_actions,
        "trend_candidates_status": {
            "status": trend_sum.get("status", "NO_CANDIDATES"),
            "status_message": trend_sum.get("status_message", "후보 없음"),
            "total_candidates": int(trend_sum.get("candidate_count", len(top_trend_5))),
        },
        "top_trend_candidates": top_trend_5,
        "sector_undervalued_summary": sector_summary,
    }
    briefing["telegram_text"] = format_telegram_text(briefing)
    return briefing


def format_telegram_text(briefing: dict) -> str:
    """텔레그램 발송용 모바일 친화 짧은 텍스트 포맷터."""
    mb = briefing.get("macro_brake") or {}
    conc = briefing.get("portfolio_concentration") or {}
    close_dt = briefing.get("market_close_date") or "-"
    liq_score = mb.get("liquidity_score")
    liq_str = f"{liq_score}점" if liq_score is not None else "-"

    lines = [
        f"[추적 레이더 일간 브리핑 | {close_dt} 종가]",
        f"• 매크로: {mb.get('label', '-')} ({mb.get('signal', '-')}, 유동성 {liq_str}, 비중 {int(round(float(mb.get('weight_multiplier', 0.5)) * 100))}%)",
    ]
    if conc.get("concentrated_sectors"):
        lines.append(
            f"• 편중도: {conc.get('level', '-')} ({', '.join(conc['concentrated_sectors'])}, 이상치 {conc.get('anomaly_density_pct', 0):.0f}%)"
        )

    lines.append("")
    p_cnt = len(briefing.get("portfolio_actions") or [])
    lines.append(f"[실보유 {p_cnt}종목 행동 권고]")
    for p in briefing.get("portfolio_actions") or []:
        tags_str = f" [{','.join(p['anomaly_tags'])}]" if p.get("anomaly_tags") else ""
        conf_g = p.get("tier2_3y_confidence_grade")
        conf_str = f"/{conf_g}" if conf_g else ""
        lines.append(
            f"- {p['name']}({p['ticker']}): {p['action_label']}(상한 {p['suggested_weight_cap_pct']}%) | "
            f"종가 {_fmt_krw(p['current_price'])} · 1층 {_fmt_krw(p['tier1_fair_value'])}({_fmt_pct(p['tier1_upside_pct'])}) · "
            f"3Y폭발 {_fmt_krw(p['tier2_3y_explosive'])}{conf_str}{tags_str}"
        )

    lines.append("")
    lines.append("[수급·추세 전환 상위 5선]")
    cands = briefing.get("top_trend_candidates") or []
    if cands:
        for idx, c in enumerate(cands[:5], start=1):
            lines.append(
                f"{idx}. {c['name']}({c['ticker']}) · {c['trend_state_ko']} · 수급 {c['flow_score']}점"
            )
    else:
        lines.append(f"- {(briefing.get('trend_candidates_status') or {}).get('status_message', '충족 후보 없음')}")

    lines.append("")
    lines.append("[섹터별 저평가 TOP 요약]")
    for sec in briefing.get("sector_undervalued_summary") or []:
        if sec["sector_key"] == "all":
            picks = ", ".join(
                f"{x['name']}({_fmt_pct(x['tier1_upside_pct'])})" for x in (sec.get("top_picks") or [])[:3]
            )
            lines.append(f"- 전체({sec['undervalued_count']}건): {picks or '없음'}")
        elif sec.get("top_picks"):
            top1 = sec["top_picks"][0]
            lines.append(
                f"- {sec['sector_label']}({sec['undervalued_count']}건): {top1['name']}({_fmt_pct(top1['tier1_upside_pct'])})"
            )

    text = "\n".join(lines).strip()
    return text[:3900]


def render_markdown_briefing(briefing: dict) -> str:
    """모바일 가독성 중심 Markdown 일간 브리핑 생성."""
    mb = briefing.get("macro_brake") or {}
    conc = briefing.get("portfolio_concentration") or {}
    close_dt = briefing.get("market_close_date") or "-"
    gen_at = briefing.get("generated_at") or _now_kst_str()
    liq_score = mb.get("liquidity_score")
    liq_str = f"{liq_score}점" if liq_score is not None else "-"
    w_pct = int(round(float(mb.get("weight_multiplier", 0.5)) * 100))

    md = [
        f"# 추적 레이더 일간 브리핑 ({close_dt} 장종료 기준)",
        f"- 생성 시각: `{gen_at}` · 스캔 유니버스: **{briefing.get('universe_count', 0):,}종목**",
        "",
        "## 1. 매크로 브레이크",
        f"- **신호등**: **{mb.get('label', '-')} (`{mb.get('signal', '-')}`)** · 유동성 `{liq_str}` · 권고 비중 배수 `{w_pct}%`",
        f"- **운용 가이드**: {mb.get('guide', '-')}",
        f"- **포트폴리오 편중도**: `{conc.get('level', '-')}` "
        f"(최대 섹터 비중 `{conc.get('max_sector_share_pct', 0):.0f}%` · "
        f"{', '.join(conc.get('concentrated_sectors') or ['집중 섹터 없음'])} · "
        f"이상치 노출 `{conc.get('anomaly_density_pct', 0):.0f}%`)",
        "",
        f"## 2. 실보유 {len(briefing.get('portfolio_actions') or [])}종목 행동 권고",
        "| 종목 (코드) | 종가 | 1층 적정 (괴리율) | 2층 3Y 폭발 (하단~상단 · 신뢰도) | 행동 권고 | 비중 상한 | 이상치 태그 |",
        "| :--- | ---: | ---: | ---: | :---: | ---: | :--- |",
    ]

    for p in briefing.get("portfolio_actions") or []:
        tags = ", ".join(f"`{t}`" for t in p.get("anomaly_tags") or []) or "-"
        rng = p.get("tier2_3y_range") or {}
        conf_g = p.get("tier2_3y_confidence_grade") or ""
        conf_s = p.get("tier2_3y_confidence_score")
        if rng.get("low") and rng.get("high") and conf_g:
            exp_cell = (
                f"{_fmt_krw(p['tier2_3y_explosive'])} "
                f"({_fmt_krw(rng['low'])}~{_fmt_krw(rng['high'])} · `{conf_g}` {conf_s})"
            )
        else:
            exp_cell = _fmt_krw(p["tier2_3y_explosive"])
        md.append(
            f"| **{p['name']}** (`{p['ticker']}`) | {_fmt_krw(p['current_price'])} | "
            f"{_fmt_krw(p['tier1_fair_value'])} ({_fmt_pct(p['tier1_upside_pct'])}) | "
            f"{exp_cell} | **{p['action_label']}** | "
            f"{p['suggested_weight_cap_pct']}% | {tags} |"
        )

    md.append("")
    md.append("### 1→2→3단계 적정주가 분류 트리")
    md.append("| 종목 (코드) | 1단계 (자산군·덩치) | 2단계 (성격·경고) | 3단계 (주력 계산 · 보조 점검) |")
    md.append("| :--- | :--- | :--- | :--- |")
    for p in briefing.get("portfolio_actions") or []:
        t1_meta = p.get("tree_tier1") or {}
        t2_meta = p.get("tree_tier2") or {}
        t3_meta = p.get("tree_tier3") or {}
        tier1_txt = t1_meta.get("asset_class") or "-"
        if t1_meta.get("size_tier"):
            tier1_txt += f" · **{t1_meta['size_tier']}**"
        if t1_meta.get("index_bonus"):
            tier1_txt += f" ({t1_meta['index_bonus']})"
        alert_badge = " `즉시경고`" if t2_meta.get("is_immediate_alert") else ""
        tier2_txt = f"**{t2_meta.get('style_tag') or '-'}**{alert_badge}"
        checks = ", ".join((t3_meta.get("secondary_checks") or [])[:4])
        tier3_txt = f"{t3_meta.get('primary_formula') or '-'} · 보조: {checks or '-'}"
        md.append(
            f"| **{p['name']}** (`{p['ticker']}`) | {tier1_txt} | {tier2_txt} | {tier3_txt} |"
        )

    md.append("")
    md.append("### 종목별 핵심 근거 및 3Y 보정 요약")
    for p in briefing.get("portfolio_actions") or []:
        t3_note = f" | 3Y: {p['tier2_3y_note']}" if p.get("tier2_3y_note") else ""
        md.append(f"- **{p['name']} (`{p['action_label']}`)**: {p.get('primary_reason') or '-'}{t3_note}")

    md.append("")
    md.append("## 3. 수급·추세 전환 상위 후보 5선")
    ts = briefing.get("trend_candidates_status") or {}
    md.append(f"- 상태: `{ts.get('status', 'NO_CANDIDATES')}` — {ts.get('status_message', '-')}")
    cands = briefing.get("top_trend_candidates") or []
    if cands:
        md.append("")
        md.append("| 순위 | 종목 (코드) | 현재가 | 수급 점수 | 추세 상태 | 이격 (20D / 60D) |")
        md.append("| :---: | :--- | ---: | :---: | :--- | :---: |")
        for idx, c in enumerate(cands, start=1):
            d20 = _fmt_pct(c.get("disparity_20d_pct"))
            d60 = _fmt_pct(c.get("disparity_60d_pct"))
            md.append(
                f"| {idx} | **{c['name']}** (`{c['ticker']}`) | {_fmt_krw(c['current_price'])} | "
                f"{c['flow_score']}점 | {c['trend_state_ko']} | {d20} / {d60} |"
            )

    md.append("")
    md.append("## 4. 섹터별 저평가 TOP10 요약")
    for sec in briefing.get("sector_undervalued_summary") or []:
        picks = sec.get("top_picks") or []
        if not picks:
            md.append(f"- **{sec['sector_label']}** (`0건`): 현재 저평가 충족 종목 없음")
        else:
            picks_txt = " · ".join(
                f"**{x['name']}**(`{x['ticker']}`, {_fmt_pct(x['tier1_upside_pct'])})"
                for x in picks
            )
            md.append(f"- **{sec['sector_label']}** (`{sec['undervalued_count']}건`): {picks_txt}")

    md.append("")
    return "\n".join(md)


def send_telegram_if_configured(text: str, dry_run: bool = True) -> dict:
    """
    텔레그램 발송기 (기본 dry-run).
    실제 발송은 dry_run=False 이고 TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID 환경변수가 모두 있을 때만 수행.
    """
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    has_creds = bool(token and chat_id)

    if dry_run or not has_creds:
        return {
            "mode": "dry_run",
            "sent": False,
            "credentials_present": has_creds,
            "char_length": len(text),
            "reason": "dry-run 기본 모드" if dry_run else "TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID 미설정",
        }

    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = urllib.parse.urlencode({"chat_id": chat_id, "text": text}).encode("utf-8")
    try:
        req = urllib.request.Request(url, data=payload, method="POST")
        with urllib.request.urlopen(req, timeout=10) as resp:
            ok = resp.status == 200
            return {
                "mode": "live",
                "sent": ok,
                "credentials_present": True,
                "http_status": resp.status,
                "char_length": len(text),
            }
    except Exception as exc:
        return {
            "mode": "live",
            "sent": False,
            "credentials_present": True,
            "error": str(exc),
            "char_length": len(text),
        }


def run_briefing_agent(
    md_path: str = DEFAULT_MD_PATH,
    json_path: str = DEFAULT_JSON_PATH,
    send_telegram: bool = False,
) -> dict:
    briefing = build_briefing_payload()
    dispatch_res = send_telegram_if_configured(briefing["telegram_text"], dry_run=(not send_telegram))
    briefing["telegram_dispatch"] = dispatch_res

    md_text = render_markdown_briefing(briefing)
    _write_text_atomic(md_path, md_text)
    _write_text_atomic(json_path, json.dumps(briefing, ensure_ascii=False, indent=2))
    return {
        "md_path": md_path,
        "json_path": json_path,
        "briefing": briefing,
        "markdown": md_text,
    }


if __name__ == "__main__":
    do_send = "--send-telegram" in sys.argv[1:]
    res = run_briefing_agent(send_telegram=do_send)
    print(res["markdown"])
    print("--- TELEGRAM DISPATCH ---")
    print(json.dumps(res["briefing"]["telegram_dispatch"], ensure_ascii=False))
