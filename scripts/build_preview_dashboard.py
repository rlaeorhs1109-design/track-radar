#!/usr/bin/env python3
"""
독립 미리보기 대시보드 생성기 (scripts/build_preview_dashboard.py)
- 추적 레이더 본체(index.html, app.js, styles.css, sw.js, valuation.js)를 전혀 수정하지 않고,
  reports/ 산출물 6종을 통합한 단일 정적 HTML(reports/dashboard_preview.html)을 생성한다.
"""

from __future__ import annotations

import html
import json
import os
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

BRIEFING_PATH = os.path.join(REPORTS_DIR, "daily_briefing_latest.json")
VALUATION_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
FLOW_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
RISK_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")
LEARNING_PATH = os.path.join(REPORTS_DIR, "learning_agent_latest.json")
PIPELINE_PATH = os.path.join(REPORTS_DIR, "pipeline_last_run.json")
LEDGER_PATH = os.path.join(REPORTS_DIR, "prediction_ledger.jsonl")
DEFAULT_HTML_OUT = os.path.join(REPORTS_DIR, "dashboard_preview.html")

KST = timezone(timedelta(hours=9))


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")


def _load_json(path: str) -> dict:
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _count_ledger_lines(path: str) -> int:
    if not os.path.exists(path):
        return 0
    with open(path, "r", encoding="utf-8") as f:
        return sum(1 for line in f if line.strip())


def _esc(val) -> str:
    return html.escape(str(val if val is not None else ""))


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


def _action_badge_cls(action_code: str) -> str:
    code = str(action_code or "").upper()
    if code == "STAGED_REVIEW":
        return "pill-pos"
    if code == "HOLD_OFF":
        return "pill-neg"
    if code == "REVERIFY":
        return "pill-warn"
    return "pill-accent"


def _risk_badge_cls(risk_level: str) -> str:
    lv = str(risk_level or "").upper()
    if lv == "LOW":
        return "pill-pos"
    if lv in ("CRITICAL", "HIGH"):
        return "pill-neg"
    return "pill-warn"


def _macro_badge_cls(sig: str) -> str:
    up = str(sig or "").upper()
    if up == "ALLOW":
        return "pill-pos"
    if up == "BLOCK":
        return "pill-neg"
    return "pill-warn"


def build_preview_html(output_path: str = DEFAULT_HTML_OUT) -> dict:
    briefing = _load_json(BRIEFING_PATH)
    valuation = _load_json(VALUATION_PATH)
    flow = _load_json(FLOW_PATH)
    risk = _load_json(RISK_PATH)
    learning = _load_json(LEARNING_PATH)
    pipeline = _load_json(PIPELINE_PATH)
    ledger_count = _count_ledger_lines(LEDGER_PATH)

    close_date = (
        briefing.get("market_close_date")
        or valuation.get("market_close_date")
        or risk.get("market_close_date")
        or "-"
    )
    generated_at = _now_kst_str()

    macro = risk.get("macro_brake") or briefing.get("macro_brake") or {}
    macro_sig = str(macro.get("signal") or "REDUCE").upper()
    macro_lbl = str(macro.get("label") or "비중 축소")
    macro_score = macro.get("liquidity_score")
    macro_score_str = f"{macro_score}점" if macro_score is not None else "-"
    macro_guide = macro.get("guide") or ""

    pipe_status = str(pipeline.get("overall_status") or "UNKNOWN").upper()
    pipe_dur = pipeline.get("total_duration_sec")
    pipe_dur_str = f"{float(pipe_dur):.2f}초" if pipe_dur is not None else "-"
    pipe_cls = "pill-pos" if pipe_status == "SUCCESS" else ("pill-warn" if pipe_status == "PARTIAL_FALLBACK" else "pill-neg")

    ledger_stats = learning.get("ledger_stats") or {}
    total_ledger = int(ledger_stats.get("total_records") or ledger_count)
    conc = risk.get("portfolio_concentration") or briefing.get("portfolio_concentration") or {}

    # 1) 실보유 5종목 행동 권고 + 1→2→3단계 분류 트리 테이블 행
    portfolio_rows_html = []
    tree_rows_html = []
    reason_items_html = []
    for rec in briefing.get("portfolio_actions") or []:
        up_v = rec.get("tier1_upside_pct")
        up_cls = "txt-pos" if (up_v is not None and float(up_v) > 0) else ("txt-neg" if (up_v is not None and float(up_v) < 0) else "txt-muted")
        tags = rec.get("anomaly_tags") or []
        tags_html = "".join(f'<span class="tag-chip">{_esc(t)}</span>' for t in tags) or '<span class="txt-muted">-</span>'
        t1_meta = rec.get("tree_tier1") or {}
        t2_meta = rec.get("tree_tier2") or {}
        t3_meta = rec.get("tree_tier3") or {}
        t1_label = (t1_meta.get("size_tier") or t1_meta.get("asset_class") or "-")
        t1_sub = t1_meta.get("index_bonus") or (f"월고정 {t1_meta.get('locked_month')}" if t1_meta.get("locked_month") else "")
        t2_style = t2_meta.get("style_tag") or "-"
        t2_cls = "pill-neg" if t2_meta.get("is_immediate_alert") else ("pill-accent" if "완충" in t2_style else "pill-pos")
        checks_str = ", ".join(t3_meta.get("secondary_checks") or [])
        tree_rows_html.append(
            f"""
            <tr>
              <td>
                <div class="stock-cell">
                  <strong>{_esc(rec.get('name'))}</strong>
                  <span class="code num">{_esc(rec.get('ticker'))}</span>
                </div>
              </td>
              <td>
                <div><strong>{_esc(t1_meta.get('asset_class') or '-')}</strong> · {_esc(t1_label)}</div>
                <div class="sub-num txt-muted">{_esc(t1_sub)} (±{int(t1_meta.get('hysteresis_pct') or 12)}%)</div>
              </td>
              <td>
                <span class="pill {t2_cls}">{_esc(t2_style)}</span>
                <div class="sub-num txt-muted">{_esc(t2_meta.get('style_reason') or '')}</div>
              </td>
              <td>
                <div><strong>{_esc(t3_meta.get('primary_formula') or '-')}</strong></div>
                <div class="sub-num txt-muted">보조: {_esc(checks_str or '-')}</div>
              </td>
            </tr>
            """
        )
        portfolio_rows_html.append(
            f"""
            <tr>
              <td>
                <div class="stock-cell">
                  <strong>{_esc(rec.get('name'))}</strong>
                  <span class="code num">{_esc(rec.get('ticker'))}</span>
                </div>
              </td>
              <td class="num right">{_fmt_krw(rec.get('current_price'))}</td>
              <td class="num right">
                <div>{_fmt_krw(rec.get('tier1_fair_value'))}</div>
                <div class="sub-num {up_cls}">{_fmt_pct(up_v)}</div>
              </td>
              <td class="num right">{_fmt_krw(rec.get('tier2_3y_explosive'))}</td>
              <td class="num center"><span class="pill {_risk_badge_cls(rec.get('risk_level'))}">{_esc(rec.get('risk_score'))} · {_esc(rec.get('risk_level'))}</span></td>
              <td class="num right">{_esc(rec.get('suggested_weight_cap_pct'))}%</td>
              <td class="center"><span class="pill {_action_badge_cls(rec.get('action_code'))}">{_esc(rec.get('action_label'))}</span></td>
              <td><div class="tag-wrap">{tags_html}</div></td>
            </tr>
            """
        )
        reason_items_html.append(
            f"""
            <div class="reason-row">
              <span class="pill {_action_badge_cls(rec.get('action_code'))}">{_esc(rec.get('action_label'))}</span>
              <strong>{_esc(rec.get('name'))}</strong>
              <span class="reason-txt">{_esc(rec.get('primary_reason') or '-')}</span>
            </div>
            """
        )

    # 섹터별 저평가 TOP 요약 카드
    sector_pills_html = []
    for sec in briefing.get("sector_undervalued_summary") or []:
        picks = sec.get("top_picks") or []
        if picks:
            picks_str = " · ".join(
                f"{_esc(x.get('name'))} <strong class=\"txt-pos num\">{_fmt_pct(x.get('tier1_upside_pct'))}</strong>"
                for x in picks[:3]
            )
        else:
            picks_str = '<span class="txt-muted">충족 종목 없음</span>'
        sector_pills_html.append(
            f"""
            <div class="sector-summary-item">
              <div class="sec-head">
                <strong>{_esc(sec.get('sector_label'))}</strong>
                <span class="pill pill-neutral num">{int(sec.get('undervalued_count') or 0)}건</span>
              </div>
              <div class="sec-picks">{picks_str}</div>
            </div>
            """
        )

    # 2) 수급·추세 전환 상위 5선 + 4종목 수급 상태
    trend_sum = flow.get("trend_reversal_summary") or {}
    trend_rows_html = []
    for idx, c in enumerate((briefing.get("top_trend_candidates") or [])[:5], start=1):
        d20 = c.get("disparity_20d_pct")
        d60 = c.get("disparity_60d_pct")
        trend_rows_html.append(
            f"""
            <tr>
              <td class="num center"><strong>{idx}</strong></td>
              <td>
                <div class="stock-cell">
                  <strong>{_esc(c.get('name'))}</strong>
                  <span class="code num">{_esc(c.get('ticker'))}</span>
                </div>
              </td>
              <td class="num right">{_fmt_krw(c.get('current_price'))}</td>
              <td class="num center"><span class="pill pill-pos">{_esc(c.get('flow_score'))}점</span></td>
              <td><span class="pill pill-accent">{_esc(c.get('trend_state_ko'))}</span></td>
              <td class="num right">{_fmt_pct(d20)} / {_fmt_pct(d60)}</td>
            </tr>
            """
        )
    if not trend_rows_html:
        trend_rows_html.append(
            f'<tr><td colspan="6" class="center txt-muted">{_esc(trend_sum.get("status_message") or "충족 후보 없음")}</td></tr>'
        )

    p_flow_cards_html = []
    for pf in flow.get("portfolio_flow_signals") or []:
        tech = pf.get("technical") or {}
        fg = str(pf.get("flow_grade") or "NO_DRIVER_FLOW")
        fg_cls = "pill-pos" if fg == "STRONG_INFLOW" else ("pill-neg" if fg == "WEAK_OUTFLOW" else "pill-neutral")
        p_flow_cards_html.append(
            f"""
            <div class="mini-card">
              <div class="mini-head">
                <div class="stock-cell">
                  <strong>{_esc(pf.get('name'))}</strong>
                  <span class="code num">{_esc(pf.get('ticker'))}</span>
                </div>
                <span class="pill {fg_cls} num">수급 {_esc(pf.get('flow_score'))}점 · {_esc(fg)}</span>
              </div>
              <div class="mini-line">{_esc(pf.get('flow_summary') or '-')}</div>
              <div class="mini-line txt-muted">추세: {_esc(tech.get('trend_note') or '-')}</div>
            </div>
            """
        )

    # 3) 학습·복기 제안 (PROPOSAL_ONLY) + 파이프라인 6단계 실행 로그
    guard = learning.get("guardrail_policy") or {}
    guard_mode = guard.get("mode") or "PROPOSAL_ONLY"
    real_exp = learning.get("ex_post_evaluation") or {}
    test_exp = learning.get("self_test_snapshot_verification") or {}
    test_30 = test_exp.get("horizon_30d") or {}

    proposals_html = []
    for idx, p in enumerate(learning.get("calibration_proposals") or [], start=1):
        prio = str(p.get("priority") or "MEDIUM").upper()
        p_cls = "pill-neg" if prio == "HIGH" else "pill-warn"
        proposals_html.append(
            f"""
            <div class="proposal-card">
              <div class="prop-head">
                <div class="prop-title-wrap">
                  <span class="pill {p_cls}">{_esc(prio)}</span>
                  <strong>{idx}. {_esc(p.get('target'))}</strong>
                  <span class="code num">{_esc(p.get('id'))}</span>
                </div>
                <span class="pill pill-accent">{_esc(guard_mode)}</span>
              </div>
              <div class="prop-line"><strong>관측:</strong> {_esc(p.get('observation'))}</div>
              <div class="prop-line"><strong>제안:</strong> {_esc(p.get('proposal'))}</div>
            </div>
            """
        )

    stages_html = []
    for st in pipeline.get("stages") or []:
        st_status = str(st.get("status") or "")
        st_cls = "pill-pos" if st_status == "SUCCESS" else ("pill-neutral" if st_status == "SKIPPED" else ("pill-warn" if st_status == "FALLBACK_CONTINUED" else "pill-neg"))
        stages_html.append(
            f"""
            <div class="stage-row num">
              <span>#{_esc(st.get('step'))} <strong>{_esc(st.get('name'))}</strong></span>
              <span class="stage-right">
                <span class="txt-muted">{float(st.get('duration_sec') or 0):.3f}s</span>
                <span class="pill {st_cls}">{_esc(st_status)}</span>
              </span>
            </div>
            """
        )

    page_html = f"""<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#141923" />
  <title>추적 레이더 · 에이전트 통합 미리보기 ({_esc(close_date)})</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" />
  <style>
    :root {{
      --bg: #141923;
      --bg-elevated: #18202D;
      --card: #1C2432;
      --card-hover: #242F42;
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.14);
      --text: #F2F5FA;
      --text-soft: #C5CEDD;
      --muted: #8492A6;
      --accent: #2F6FED;
      --accent-soft: #6EA0FF;
      --accent-bg: rgba(47, 111, 237, 0.14);
      --accent-bd: rgba(47, 111, 237, 0.36);
      --pos: #1FB981;
      --pos-soft: #34D399;
      --pos-bg: rgba(31, 185, 129, 0.12);
      --pos-bd: rgba(31, 185, 129, 0.30);
      --neg: #F05252;
      --neg-soft: #F87171;
      --neg-bg: rgba(240, 82, 82, 0.12);
      --neg-bd: rgba(240, 82, 82, 0.30);
      --warn: #F59E0B;
      --warn-soft: #FBBF24;
      --warn-bg: rgba(245, 158, 11, 0.12);
      --warn-bd: rgba(245, 158, 11, 0.30);
    }}
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0; padding: 0; width: 100%; max-width: 100%; overflow-x: clip;
      background: var(--bg); color: var(--text);
      font-family: "Inter", -apple-system, BlinkMacSystemFont, "Pretendard", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif;
      font-weight: 400; line-height: 1.45; -webkit-font-smoothing: antialiased;
    }}
    h1, h2, h3, strong {{ font-weight: 600; }}
    .num {{ font-variant-numeric: tabular-nums; }}
    .right {{ text-align: right; }}
    .center {{ text-align: center; }}
    .txt-pos {{ color: var(--pos-soft); }}
    .txt-neg {{ color: var(--neg-soft); }}
    .txt-muted {{ color: var(--muted); }}

    .top-bar {{
      position: sticky; top: 0; z-index: 40;
      background: var(--bg); border-bottom: 1px solid var(--border);
      padding: calc(env(safe-area-inset-top, 0px) + 10px) max(14px, env(safe-area-inset-right, 0px)) 10px max(14px, env(safe-area-inset-left, 0px));
    }}
    .top-inner {{
      max-width: 1180px; margin: 0 auto;
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    }}
    .brand-title {{ display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; }}
    .cta-link {{
      display: inline-flex; align-items: center; gap: 6px; text-decoration: none;
      background: var(--accent); color: #fff; border: 1px solid var(--accent);
      border-radius: 8px; padding: 6px 12px; font-size: 12px; font-weight: 600; white-space: nowrap;
    }}
    .cta-link:hover {{ background: #2560D8; }}
    .cta-secondary {{
      background: var(--card); color: var(--text); border: 1px solid var(--border-strong);
    }}
    .cta-secondary:hover {{ background: var(--card-hover); }}

    .wrap {{
      max-width: 1180px; width: 100%; margin: 0 auto;
      padding: 12px max(14px, env(safe-area-inset-right, 0px)) calc(32px + env(safe-area-inset-bottom, 0px)) max(14px, env(safe-area-inset-left, 0px));
    }}

    .summary-grid {{
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px;
    }}
    .kpi-card {{
      background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 11px 12px; min-width: 0;
    }}
    .kpi-lbl {{ font-size: 11px; color: var(--muted); margin-bottom: 4px; }}
    .kpi-val {{ font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }}
    .kpi-sub {{ font-size: 11px; color: var(--muted); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}

    .tabs-bar {{
      display: flex; align-items: center; gap: 6px; overflow-x: auto; -webkit-overflow-scrolling: touch;
      overscroll-behavior-x: contain; padding-bottom: 4px; margin-bottom: 12px; scrollbar-width: none;
    }}
    .tabs-bar::-webkit-scrollbar {{ display: none; }}
    .tab-btn {{
      background: var(--card); color: var(--text-soft); border: 1px solid var(--border);
      border-radius: 999px; padding: 6px 13px; font-size: 12.5px; font-weight: 600;
      cursor: pointer; white-space: nowrap; flex-shrink: 0;
    }}
    .tab-btn.active {{ background: var(--accent); border-color: var(--accent); color: #fff; }}

    .panel {{ display: none; }}
    .panel.active {{ display: block; }}

    .card {{
      background: var(--card); border: 1px solid var(--border); border-radius: 12px;
      padding: 14px; margin-bottom: 12px; width: 100%; max-width: 100%; overflow-x: clip;
    }}
    .card-head {{
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      margin-bottom: 10px;
    }}
    .card-head h2 {{ margin: 0; font-size: 14.5px; }}

    .pill {{
      display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600;
      padding: 2px 8px; border-radius: 999px; white-space: nowrap;
    }}
    .pill-pos {{ background: var(--pos-bg); color: var(--pos-soft); border: 1px solid var(--pos-bd); }}
    .pill-neg {{ background: var(--neg-bg); color: var(--neg-soft); border: 1px solid var(--neg-bd); }}
    .pill-warn {{ background: var(--warn-bg); color: var(--warn-soft); border: 1px solid var(--warn-bd); }}
    .pill-accent {{ background: var(--accent-bg); color: var(--accent-soft); border: 1px solid var(--accent-bd); }}
    .pill-neutral {{ background: var(--bg-elevated); color: var(--text-soft); border: 1px solid var(--border-strong); }}

    .table-scroll {{ width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }}
    table {{ width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 680px; }}
    th, td {{ padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }}
    th {{ font-size: 11px; color: var(--muted); font-weight: 600; text-align: left; background: var(--bg-elevated); }}
    tr:last-child td {{ border-bottom: none; }}
    .stock-cell {{ display: flex; align-items: baseline; gap: 5px; }}
    .code {{ font-size: 11px; color: var(--muted); }}
    .sub-num {{ font-size: 11px; font-weight: 600; }}
    .tag-wrap {{ display: flex; flex-wrap: wrap; gap: 4px; }}
    .tag-chip {{
      font-size: 10px; font-weight: 600; padding: 2px 6px; border-radius: 5px;
      background: var(--neg-bg); color: var(--neg-soft); border: 1px solid var(--neg-bd); white-space: nowrap;
    }}

    .reason-list {{ display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }}
    .reason-row {{
      display: flex; align-items: baseline; gap: 7px; flex-wrap: wrap;
      background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 8px;
      padding: 8px 10px; font-size: 12px;
    }}
    .reason-txt {{ color: var(--text-soft); }}

    .grid-2 {{ display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }}
    .mini-card, .sector-summary-item, .proposal-card {{
      background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 9px; padding: 10px 11px; min-width: 0;
    }}
    .mini-head, .sec-head, .prop-head {{
      display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; margin-bottom: 6px;
    }}
    .mini-line, .sec-picks, .prop-line {{ font-size: 12px; color: var(--text-soft); line-height: 1.5; }}
    .prop-title-wrap {{ display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 13px; }}
    .proposal-list {{ display: flex; flex-direction: column; gap: 8px; }}

    .stage-list {{ display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-top: 8px; }}
    .stage-row {{
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 7px;
      padding: 7px 10px; font-size: 12px;
    }}
    .stage-right {{ display: flex; align-items: center; gap: 6px; }}

    .compare-box {{
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
      background: var(--bg-elevated); border: 1px solid var(--border-strong); border-radius: 10px; padding: 14px;
    }}
    .compare-desc {{ font-size: 12.5px; color: var(--text-soft); margin: 4px 0 0; }}
    .btn-group {{ display: flex; gap: 8px; flex-wrap: wrap; }}

    @media (max-width: 760px) {{
      .summary-grid {{ grid-template-columns: repeat(2, minmax(0, 1fr)); }}
      .grid-2, .stage-list {{ grid-template-columns: minmax(0, 1fr); }}
    }}
  </style>
</head>
<body>
  <header class="top-bar">
    <div class="top-inner">
      <div class="brand-title">
        <span>추적 레이더 · 에이전트 통합 미리보기</span>
        <span class="pill pill-accent">PREVIEW</span>
        <span class="pill pill-neutral">본체 Freeze 유지</span>
      </div>
      <div class="btn-group">
        <a class="cta-link" href="../index.html">기존 추적 레이더 열기 ↗</a>
      </div>
    </div>
  </header>

  <main class="wrap">
    <!-- 상단 요약 바 -->
    <section class="summary-grid" aria-label="핵심 요약 지표">
      <div class="kpi-card">
        <div class="kpi-lbl">종가 기준일</div>
        <div class="kpi-val num">{_esc(close_date)}</div>
        <div class="kpi-sub">생성 {_esc(generated_at)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">매크로 브레이크</div>
        <div class="kpi-val num">
          <span class="pill {_macro_badge_cls(macro_sig)}">{_esc(macro_sig)} · {_esc(macro_lbl)}</span>
          <span>{_esc(macro_score_str)}</span>
        </div>
        <div class="kpi-sub" title="{_esc(macro_guide)}">{_esc(macro_guide)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">파이프라인 상태</div>
        <div class="kpi-val num">
          <span class="pill {pipe_cls}">{_esc(pipe_status)}</span>
          <span>{_esc(pipe_dur_str)}</span>
        </div>
        <div class="kpi-sub">6단계 일일 에이전트 러너</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">예측 원장 누적</div>
        <div class="kpi-val num">{total_ledger}건</div>
        <div class="kpi-sub">편중도 {_esc(conc.get('level') or '-')} · 이상치 {_esc(conc.get('anomaly_density_pct') or 0)}%</div>
      </div>
    </section>

    <!-- 4개 뷰 탭 -->
    <nav class="tabs-bar" role="tablist" aria-label="미리보기 섹션 탭">
      <button type="button" class="tab-btn active" data-panel="briefing">에이전트 브리핑</button>
      <button type="button" class="tab-btn" data-panel="flow">수급·추세 후보</button>
      <button type="button" class="tab-btn" data-panel="learning">학습·복기 제안</button>
      <button type="button" class="tab-btn" data-panel="compare">본체 비교 링크</button>
    </nav>

    <!-- TAB 1: 에이전트 브리핑 -->
    <section class="panel active" id="panel-briefing">
      <div class="card">
        <div class="card-head">
          <h2>실보유 {len(briefing.get('portfolio_actions') or [])}종목 행동 권고 (Phase 2~4 통합)</h2>
          <span class="pill pill-neutral num">유니버스 {int(briefing.get('universe_count') or 0):,}종목</span>
        </div>
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>종목 (코드)</th>
                <th class="right">갱신 종가</th>
                <th class="right">1층 적정 (괴리율)</th>
                <th class="right">2층 3Y 폭발</th>
                <th class="center">리스크 점수</th>
                <th class="right">권고 비중</th>
                <th class="center">행동 권고</th>
                <th>이상치 태그</th>
              </tr>
            </thead>
            <tbody>
              {''.join(portfolio_rows_html)}
            </tbody>
          </table>
        </div>
        <div class="reason-list">
          {''.join(reason_items_html)}
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>1→2→3단계 적정주가 분류 트리</h2>
          <span class="pill pill-accent num">월고정 {_esc((briefing.get('classification_tree_summary') or {}).get('locked_month') or '-')} · ±12% 완충</span>
        </div>
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>종목 (코드)</th>
                <th>1단계 (자산군·덩치)</th>
                <th>2단계 (성격·경고)</th>
                <th>3단계 (주력 계산 · 보조 점검)</th>
              </tr>
            </thead>
            <tbody>
              {''.join(tree_rows_html)}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>섹터별 저평가 TOP10 요약</h2>
          <span class="pill pill-pos num">전체 저평가 {int((valuation.get('sector_undervalued_top10') or {}).get('counts_by_sector', {}).get('all', 0))}건</span>
        </div>
        <div class="grid-2">
          {''.join(sector_pills_html)}
        </div>
      </div>
    </section>

    <!-- TAB 2: 수급·추세 후보 -->
    <section class="panel" id="panel-flow">
      <div class="card">
        <div class="card-head">
          <h2>역배열→정배열 · 기준선 · 60일선 상위 5선</h2>
          <span class="pill pill-accent">{_esc(trend_sum.get('status') or 'NO_CANDIDATES')} · {int(trend_sum.get('candidate_count') or 0)}종목</span>
        </div>
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th class="center">순위</th>
                <th>종목 (코드)</th>
                <th class="right">현재가</th>
                <th class="center">수급 점수</th>
                <th>추세 상태</th>
                <th class="right">이격 (20D / 60D)</th>
              </tr>
            </thead>
            <tbody>
              {''.join(trend_rows_html)}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>보유·관심 4종목 수급·이동평균 상태</h2>
          <span class="pill pill-neutral">{_esc((flow.get('macro_liquidity') or {}).get('summary') or '-')}</span>
        </div>
        <div class="grid-2">
          {''.join(p_flow_cards_html)}
        </div>
      </div>
    </section>

    <!-- TAB 3: 학습·복기 제안 -->
    <section class="panel" id="panel-learning">
      <div class="card">
        <div class="card-head">
          <h2>예측 원장 및 사후 오차 검증</h2>
          <span class="pill pill-accent">{_esc(guard_mode)} · 자동 변경 금지</span>
        </div>
        <div class="grid-2">
          <div class="mini-card">
            <div class="mini-head">
              <strong>prediction_ledger.jsonl 누적</strong>
              <span class="pill pill-pos num">{total_ledger}건</span>
            </div>
            <div class="mini-line num">
              고유 기준일 {int(ledger_stats.get('unique_dates') or 0)}일 · 고유 종목 {int(ledger_stats.get('unique_tickers') or 0)}종목
            </div>
            <div class="mini-line txt-muted">
              실측 30D/90D 경과 매칭: {int(real_exp.get('matured_count') or 0)}건 ({_esc(learning.get('ex_post_status') or '-')})
            </div>
          </div>
          <div class="mini-card">
            <div class="mini-head">
              <strong>자체 테스트 스냅샷 검증 (원장 미오염)</strong>
              <span class="pill pill-neutral num">30D+ {int(test_30.get('count') or 0)}건</span>
            </div>
            <div class="mini-line num">
              괴리율 MAE {_esc(test_30.get('upside_mae_pp'))}%p · 가격 MAPE {_esc(test_30.get('price_mape_pct'))}% · 적중률 {_esc(test_30.get('direction_hit_rate_pct'))}%
            </div>
            <div class="mini-line txt-muted">
              오차 태그: {_esc(json.dumps(test_exp.get('error_tag_counts') or {{}}, ensure_ascii=False))}
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>보정 제안 ({len(learning.get('calibration_proposals') or [])}건 · 제안 전용)</h2>
          <span class="pill pill-accent">{_esc(guard_mode)}</span>
        </div>
        <div class="proposal-list">
          {''.join(proposals_html)}
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>일일 파이프라인 6단계 실행 로그</h2>
          <span class="pill {pipe_cls} num">{_esc(pipe_status)} · {_esc(pipe_dur_str)}</span>
        </div>
        <div class="stage-list">
          {''.join(stages_html)}
        </div>
      </div>
    </section>

    <!-- TAB 4: 본체 비교 링크 -->
    <section class="panel" id="panel-compare">
      <div class="card">
        <div class="card-head">
          <h2>추적 레이더 본체 비교 열기</h2>
          <span class="pill pill-pos">본체 5개 파일 Freeze 유지</span>
        </div>
        <div class="compare-box">
          <div>
            <strong>기존 추적 레이더 웹/PWA 앱 (../index.html)</strong>
            <p class="compare-desc">
              본체(<code>index.html</code>, <code>app.js</code>, <code>styles.css</code>, <code>sw.js</code>, <code>valuation.js</code>)는 수정 없이 동결된 상태로,
              2,711종목 실시간 적정주가 계산기·대장주 Top3·섹터별 저평가 Top10을 바로 비교할 수 있습니다.
            </p>
          </div>
          <div class="btn-group">
            <a class="cta-link" href="../index.html">기존 추적 레이더 열기</a>
            <a class="cta-link cta-secondary" href="../index.html" target="_blank" rel="noopener">새 탭에서 열기 ↗</a>
          </div>
        </div>
      </div>
    </section>
  </main>

  <script>
    (function () {{
      var btns = document.querySelectorAll('.tab-btn[data-panel]');
      var panels = document.querySelectorAll('.panel');
      btns.forEach(function (btn) {{
        btn.addEventListener('click', function () {{
          var target = btn.getAttribute('data-panel');
          btns.forEach(function (b) {{ b.classList.toggle('active', b === btn); }});
          panels.forEach(function (p) {{ p.classList.toggle('active', p.id === 'panel-' + target); }});
        }});
      }});
    }})();
  </script>
</body>
</html>
"""

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_path = f"{output_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(page_html)
    os.replace(tmp_path, output_path)
    return {
        "output_path": output_path,
        "bytes": len(page_html.encode("utf-8")),
        "close_date": close_date,
        "macro_signal": macro_sig,
        "pipeline_status": pipe_status,
        "ledger_count": total_ledger,
        "proposals_count": len(learning.get("calibration_proposals") or []),
    }


if __name__ == "__main__":
    res = build_preview_html()
    print(json.dumps(res, ensure_ascii=False, indent=2))
