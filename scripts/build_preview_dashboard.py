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
DATA_DIR = os.path.join(ROOT_DIR, "data")
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")

BRIEFING_PATH = os.path.join(REPORTS_DIR, "daily_briefing_latest.json")
VALUATION_PATH = os.path.join(REPORTS_DIR, "valuation_agent_latest.json")
FLOW_PATH = os.path.join(REPORTS_DIR, "flow_agent_latest.json")
RISK_PATH = os.path.join(REPORTS_DIR, "risk_agent_latest.json")
LEARNING_PATH = os.path.join(REPORTS_DIR, "learning_agent_latest.json")
FEEDBACK_PATH = os.path.join(REPORTS_DIR, "feedback_summary_latest.json")
PIPELINE_PATH = os.path.join(REPORTS_DIR, "pipeline_last_run.json")
LEDGER_PATH = os.path.join(REPORTS_DIR, "prediction_ledger.jsonl")
LEARNED_WEIGHTS_PATH = os.path.join(DATA_DIR, "learned_weights.json")
MA_SNAPSHOTS_PATH = os.path.join(DATA_DIR, "ma_snapshots.json")
DART_EVENTS_PATH = os.path.join(DATA_DIR, "dart_events_snapshots.json")
NEWS_EVENTS_PATH = os.path.join(DATA_DIR, "news_events_snapshots.json")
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
    feedback = _load_json(FEEDBACK_PATH)
    pipeline = _load_json(PIPELINE_PATH)
    learned_weights = _load_json(LEARNED_WEIGHTS_PATH)
    ma_snaps = _load_json(MA_SNAPSHOTS_PATH)
    dart_snaps = _load_json(DART_EVENTS_PATH)
    news_snaps = _load_json(NEWS_EVENTS_PATH)
    ledger_count = _count_ledger_lines(LEDGER_PATH)

    # Stage 3: 종목별 예측 차트·팩트 피드·동적 가중치 trace 데이터 패키징 (가짜 데이터 금지, 결측 null 유지)
    val_by_tk = {
        str(r.get("ticker") or "").zfill(6): r
        for r in (valuation.get("portfolio_diagnostics") or [])
        if isinstance(r, dict) and r.get("ticker")
    }
    flow_by_tk = {
        str(r.get("ticker") or "").zfill(6): r
        for r in ((flow.get("portfolio_flow_signals") or []) + (flow.get("all_tracked_flow_signals") or []))
        if isinstance(r, dict) and r.get("ticker")
    }
    risk_by_tk = {
        str(r.get("ticker") or "").zfill(6): r
        for r in (risk.get("stock_recommendations") or [])
        if isinstance(r, dict) and r.get("ticker")
    }
    lw_tickers = learned_weights.get("tickers") if isinstance(learned_weights.get("tickers"), dict) else {}
    ma_tickers = ma_snaps.get("tickers") if isinstance(ma_snaps.get("tickers"), dict) else {}
    dart_tickers = dart_snaps.get("tickers") if isinstance(dart_snaps.get("tickers"), dict) else {}
    news_tickers = news_snaps.get("tickers") if isinstance(news_snaps.get("tickers"), dict) else {}

    forecast_stocks: list[dict] = []
    for act in briefing.get("portfolio_actions") or []:
        tk = str(act.get("ticker") or "").zfill(6)
        if not tk:
            continue
        vr = val_by_tk.get(tk) or {}
        fr = flow_by_tk.get(tk) or {}
        rr = risk_by_tk.get(tk) or {}
        lw = lw_tickers.get(tk) or {}
        mr = ma_tickers.get(tk) or {}
        dr = dart_tickers.get(tk) or {}
        nr = news_tickers.get(tk) or {}

        cur_p = rr.get("current_price")
        if cur_p is None:
            cur_p = act.get("current_price")
        if cur_p is None:
            cur_p = mr.get("close_price")
        cur_p_val = int(round(float(cur_p))) if (cur_p is not None and float(cur_p) > 0) else None

        sl_p = rr.get("suggested_stop_loss_price")
        if sl_p is None and cur_p_val is not None:
            sl_p = int(round((cur_p_val * 0.93) / 10.0) * 10)
            sl_basis = "DEFAULT_MINUS_7PCT"
        else:
            sl_basis = rr.get("stop_loss_basis") or "PROPOSED"

        weekly_raw = [
            int(round(float(x))) for x in (mr.get("weekly_closes") or [])
            if x is not None and float(x) > 0
        ]
        # 최근 24주 실측 종가 궤적
        hist_closes = weekly_raw[-24:]
        if cur_p_val is not None and (not hist_closes or hist_closes[-1] != cur_p_val):
            hist_closes.append(cur_p_val)

        forecast_stocks.append(
            {
                "ticker": tk,
                "name": act.get("name") or vr.get("name") or tk,
                "is_etf": bool(rr.get("is_etf") or lw.get("bucket") == "ETF_SEPARATED"),
                "bucket": lw.get("bucket") or "LARGE",
                "current_price": cur_p_val,
                "tier1_fair_value": rr.get("tier1_fair_value") if rr.get("tier1_fair_value") is not None else act.get("tier1_fair_value"),
                "tier1_upside_pct": rr.get("tier1_upside_pct") if rr.get("tier1_upside_pct") is not None else act.get("tier1_upside_pct"),
                "tier2_3y_explosive": act.get("tier2_3y_explosive"),
                "flow_score": fr.get("flow_score") if fr.get("flow_score") is not None else rr.get("flow_score"),
                "flow_source": fr.get("flow_source") or rr.get("flow_source") or "UNAVAILABLE",
                "action_label": rr.get("action_label") or act.get("action_label") or "-",
                "stop_loss_price": int(round(float(sl_p))) if sl_p is not None else None,
                "stop_loss_basis": sl_basis,
                "consensus_target_price": lw.get("consensus_target_price"),
                "sigma_daily_pct": lw.get("sigma_daily_pct"),
                "band_sigma_mult": lw.get("band_sigma_mult") if lw.get("band_sigma_mult") is not None else 1.0,
                "weights": lw.get("weights") or {"val": 0.0, "flow": 1.0, "cons": 0.0, "news": 0.0},
                "quality_flags": lw.get("quality_flags") or [],
                "trace": lw.get("trace") or [],
                "hist_closes": hist_closes,
                "dart": {
                    "source": dr.get("source") or "UNAVAILABLE",
                    "stale_fallback": bool(dr.get("stale_fallback", True)),
                    "cb_bw_dilution_pct": dr.get("cb_bw_dilution_pct"),
                    "share_cancel_pct": dr.get("share_cancel_pct"),
                    "ignored_noise_count": int(dr.get("ignored_noise_count") or 0),
                    "material_events": dr.get("material_events") or [],
                    "dart_event_hint": rr.get("dart_event_hint"),
                },
                "bear_case_reasons": rr.get("bear_case_reasons") or ["근거 데이터 축적 중"],
                "thesis_break_exit_rules": rr.get("thesis_break_exit_rules") or [],
                "news": {
                    "stale": bool(nr.get("stale", True)),
                    "source_channel": nr.get("source_channel") or "UNAVAILABLE",
                    "sentiment_balance": nr.get("sentiment_balance") if nr.get("sentiment_balance") is not None else 0.0,
                    "pos_count": int(nr.get("pos_count") or 0),
                    "neu_count": int(nr.get("neu_count") or 0),
                    "neg_count": int(nr.get("neg_count") or 0),
                    "items": (nr.get("items") or [])[:6],
                },
            }
        )

    online_info = learned_weights.get("online_learning") if isinstance(learned_weights.get("online_learning"), dict) else {}
    lw_sample_status = str(learned_weights.get("sample_status") or feedback.get("sample_status") or "INSUFFICIENT_HISTORY")
    lw_matured = int(online_info.get("matured_count") or 0)
    lw_min_samples = int(online_info.get("min_samples") or 20)
    lw_mape = online_info.get("mape_pct")
    lw_hit3 = online_info.get("within_3pct_hit_rate_pct")
    forecast_json_safe = json.dumps(forecast_stocks, ensure_ascii=False).replace("</", "<\\/")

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
  <link rel="icon" href="../icon.svg" type="image/svg+xml" />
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
      <button type="button" class="tab-btn active" data-panel="forecast">예측 주가 차트</button>
      <button type="button" class="tab-btn" data-panel="briefing">에이전트 브리핑</button>
      <button type="button" class="tab-btn" data-panel="flow">수급·추세 후보</button>
      <button type="button" class="tab-btn" data-panel="learning">학습·복기 · MAPE</button>
      <button type="button" class="tab-btn" data-panel="compare">본체 비교 링크</button>
    </nav>

    <!-- TAB 0 (DEFAULT): 예측 주가 차트 · 팩트 피드 · 동적 가중치 Trace -->
    <section class="panel active" id="panel-forecast">
      <div class="card">
        <div class="card-head">
          <h2>종목별 동적 앙상블 예측 차트 (30/60/90일 · ±1σ 신뢰 밴드)</h2>
          <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
            <span class="pill pill-accent">PROPOSAL_ONLY</span>
            <span class="pill pill-warn num" id="fcModeBadge">AUTO · 동적 가중치</span>
          </div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
          <div id="fcStockSelector" style="display:flex; gap:6px; flex-wrap:wrap;"></div>
          <div style="display:flex; gap:4px;">
            <button type="button" class="tab-btn active" id="btnFcAuto" style="padding:5px 10px; font-size:12px;">AUTO</button>
            <button type="button" class="tab-btn" id="btnFcManual" style="padding:5px 10px; font-size:12px;">수동 슬라이더</button>
          </div>
        </div>

        <div id="fcSliderPanel" style="display:none; background:#141923; border:1px solid rgba(255,255,255,0.08); border-radius:8px; padding:10px 12px; margin-bottom:10px;">
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px; font-size:12px;">
            <label>밸류(val) <strong class="num" id="slValPct">0%</strong><input type="range" id="slVal" min="0" max="100" value="50" style="width:100%;" /></label>
            <label>수급(flow) <strong class="num" id="slFlowPct">0%</strong><input type="range" id="slFlow" min="0" max="100" value="40" style="width:100%;" /></label>
            <label>컨센서스(cons, 0% 가능) <strong class="num" id="slConsPct">0%</strong><input type="range" id="slCons" min="0" max="100" value="0" style="width:100%;" /></label>
            <label>뉴스(news) <strong class="num" id="slNewsPct">0%</strong><input type="range" id="slNews" min="0" max="100" value="10" style="width:100%;" /></label>
          </div>
        </div>

        <div id="fcKpiStrip" class="grid-2" style="margin-bottom:10px;"></div>
        <div id="fcSvgWrap" style="background:#0f141e; border:1px solid rgba(255,255,255,0.08); border-radius:10px; padding:10px; overflow-x:auto;"></div>
        <div id="fcLegendNote" class="txt-muted num" style="font-size:11.5px; margin-top:8px;"></div>
      </div>

      <div class="grid-2" style="margin-bottom:12px;">
        <div class="card">
          <div class="card-head">
            <h2>지금 사면 안 되는 이유 (Bear Case · 확증편향 방지)</h2>
            <span class="pill pill-neg">반대 논거</span>
          </div>
          <div id="fcBearCaseList" class="stage-list"></div>
        </div>

        <div class="card">
          <div class="card-head">
            <h2>논리 훼손 매도/재검증 조건 (Thesis Break)</h2>
            <span class="pill pill-accent">PROPOSAL_ONLY</span>
          </div>
          <div id="fcThesisBreakList" class="stage-list"></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-head">
            <h2>동적 가중치 4단계 산출 근거 (Trace)</h2>
            <span class="pill pill-neutral" id="fcBucketBadge">-</span>
          </div>
          <div id="fcTraceList" class="stage-list"></div>
        </div>

        <div class="card">
          <div class="card-head">
            <h2>공시(DART) · 실적 · 뉴스 팩트 피드</h2>
            <span class="pill pill-neutral" id="fcFactBadge">-</span>
          </div>
          <div id="fcFactFeed" class="stage-list"></div>
        </div>
      </div>
    </section>

    <!-- TAB 1: 에이전트 브리핑 -->
    <section class="panel" id="panel-briefing">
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
              <strong>MAPE · 3% 이내 적중률 (prediction_ledger)</strong>
              <span class="pill {'pill-pos' if lw_sample_status == 'SUFFICIENT_HISTORY' else 'pill-warn'} num">{'검증 가능' if lw_sample_status == 'SUFFICIENT_HISTORY' else f'누적 중 ({lw_matured}/{lw_min_samples}건)'}</span>
            </div>
            <div class="mini-line num">
              실측 MAPE: <strong>{f'{lw_mape:.2f}%' if (lw_sample_status == 'SUFFICIENT_HISTORY' and lw_mape is not None) else '누적 중'}</strong> · 3% 이내 적중률: <strong>{f'{lw_hit3:.1f}%' if (lw_sample_status == 'SUFFICIENT_HISTORY' and lw_hit3 is not None) else '누적 중'}</strong>
            </div>
            <div class="mini-line txt-muted">
              {'표본 부족(INSUFFICIENT_HISTORY)으로 허위 적중률을 표시하지 않습니다. (자체 테스트 MAE ' + str(test_30.get('upside_mae_pp')) + '%p 참고)' if lw_sample_status != 'SUFFICIENT_HISTORY' else f'지수감쇠 반감기 45일 온라인 역가중 보정 적용'}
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
      var FORECAST_STOCKS = {forecast_json_safe};
      var btns = document.querySelectorAll('.tab-btn[data-panel]');
      var panels = document.querySelectorAll('.panel');
      btns.forEach(function (btn) {{
        btn.addEventListener('click', function () {{
          var target = btn.getAttribute('data-panel');
          btns.forEach(function (b) {{ b.classList.toggle('active', b === btn); }});
          panels.forEach(function (p) {{ p.classList.toggle('active', p.id === 'panel-' + target); }});
        }});
      }});

      var selectedIdx = 0;
      var manualMode = false;
      var manualWeights = {{ val: 0.5, flow: 0.4, cons: 0.0, news: 0.1 }};

      function fmtKRW(v) {{
        if (v === null || v === undefined || !isFinite(Number(v))) return '-';
        return Math.round(Number(v)).toLocaleString('ko-KR') + '원';
      }}
      function fmtPct(v) {{
        if (v === null || v === undefined || !isFinite(Number(v))) return '-';
        var n = Number(v);
        return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
      }}
      function esc(s) {{
        return String(s === null || s === undefined ? '' : s)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      }}

      function getEffectiveWeights(st) {{
        if (!manualMode) return st.weights || {{ val: 0, flow: 1, cons: 0, news: 0 }};
        var raw = {{
          val: st.is_etf ? 0 : Math.max(0, manualWeights.val),
          flow: Math.max(0, manualWeights.flow),
          cons: (st.consensus_target_price !== null && st.consensus_target_price !== undefined) ? Math.max(0, manualWeights.cons) : 0,
          news: Math.max(0, manualWeights.news)
        }};
        var sum = raw.val + raw.flow + raw.cons + raw.news;
        if (sum <= 0) return {{ val: 0, flow: 1, cons: 0, news: 0 }};
        return {{
          val: raw.val / sum,
          flow: raw.flow / sum,
          cons: raw.cons / sum,
          news: raw.news / sum
        }};
      }}

      function computeForecastHorizons(st, w) {{
        var p0 = Number(st.current_price || 0);
        if (!isFinite(p0) || p0 <= 0) return null;

        // 각 신호별 90일 기준 목표 앵커 (결측·0% 성분 미사용, 극단 과대추정 방지 클램프)
        var t1Fair = (st.tier1_fair_value !== null && Number(st.tier1_fair_value) > 0 && !st.is_etf) ? Number(st.tier1_fair_value) : p0;
        var valDrift90 = Math.max(-0.25, Math.min(0.28, ((t1Fair / p0) - 1) * 0.45));

        var fScore = (st.flow_score !== null && st.flow_score !== undefined) ? Number(st.flow_score) : 50;
        var flowDrift90 = Math.max(-0.14, Math.min(0.14, ((fScore - 50) / 50) * 0.12));

        var consDrift90 = 0;
        if (st.consensus_target_price !== null && st.consensus_target_price !== undefined && Number(st.consensus_target_price) > 0) {{
          consDrift90 = Math.max(-0.25, Math.min(0.28, ((Number(st.consensus_target_price) / p0) - 1) * 0.50));
        }}

        var sentBal = (st.news && st.news.sentiment_balance !== null && st.news.sentiment_balance !== undefined) ? Number(st.news.sentiment_balance) : 0;
        var newsDrift90 = Math.max(-0.08, Math.min(0.08, sentBal * 0.08));

        var drift90 = (w.val * valDrift90) + (w.flow * flowDrift90) + (w.cons * consDrift90) + (w.news * newsDrift90);
        var sigmaDaily = (st.sigma_daily_pct !== null && st.sigma_daily_pct !== undefined && Number(st.sigma_daily_pct) > 0)
          ? (Number(st.sigma_daily_pct) / 100.0)
          : 0.022;
        var bandMult = (st.band_sigma_mult !== null && st.band_sigma_mult !== undefined) ? Number(st.band_sigma_mult) : 1.0;

        var horizons = [30, 60, 90].map(function (days) {{
          var frac = days / 90.0;
          var tradingDays = Math.round(days * (21.0 / 30.0));
          var sigmaH = sigmaDaily * bandMult * Math.sqrt(tradingDays);
          var mid = Math.max(10, Math.round((p0 * (1 + drift90 * frac)) / 10) * 10);
          var low = Math.max(10, Math.round((mid * Math.max(0.45, 1 - sigmaH)) / 10) * 10);
          var high = Math.max(10, Math.round((mid * (1 + sigmaH)) / 10) * 10);
          return {{ days: days, conservative: low, neutral: mid, optimistic: high, sigma_pct: Number((sigmaH * 100).toFixed(1)) }};
        }});
        return {{ p0: p0, horizons: horizons, sigmaDailyPct: Number((sigmaDaily * 100).toFixed(2)), bandMult: bandMult }};
      }}

      function renderForecastSvg(st, fc) {{
        if (!fc) return '<div class="txt-muted" style="padding:20px; text-align:center;">종가 데이터 부족으로 차트를 생성할 수 없습니다.</div>';
        var hist = Array.isArray(st.hist_closes) && st.hist_closes.length ? st.hist_closes : [fc.p0];
        var hPoints = hist.slice(-20);
        var fDays = fc.horizons;
        var allVals = hPoints.slice();
        fDays.forEach(function (h) {{ allVals.push(h.conservative, h.neutral, h.optimistic); }});
        if (st.stop_loss_price) allVals.push(Number(st.stop_loss_price));
        if (st.consensus_target_price) allVals.push(Number(st.consensus_target_price));

        var minV = Math.min.apply(null, allVals) * 0.94;
        var maxV = Math.max.apply(null, allVals) * 1.06;
        if (maxV <= minV) maxV = minV + 1000;

        var W = 760, H = 260, padL = 74, padR = 64, padT = 18, padB = 30;
        var plotW = W - padL - padR;
        var plotH = H - padT - padB;
        var totalSlots = hPoints.length + 3; // +30d, +60d, +90d

        function xAt(idx) {{ return padL + (idx / Math.max(1, totalSlots - 1)) * plotW; }}
        function yAt(v) {{ return padT + (1 - ((v - minV) / (maxV - minV))) * plotH; }}

        var nowIdx = hPoints.length - 1;
        var histPath = hPoints.map(function (v, i) {{ return (i === 0 ? 'M' : 'L') + xAt(i).toFixed(1) + ',' + yAt(v).toFixed(1); }}).join(' ');

        var midPts = [[nowIdx, fc.p0]].concat(fDays.map(function (h, i) {{ return [nowIdx + i + 1, h.neutral]; }}));
        var hiPts = [[nowIdx, fc.p0]].concat(fDays.map(function (h, i) {{ return [nowIdx + i + 1, h.optimistic]; }}));
        var loPts = [[nowIdx, fc.p0]].concat(fDays.map(function (h, i) {{ return [nowIdx + i + 1, h.conservative]; }}));

        var toPath = function (pts) {{
          return pts.map(function (pt, i) {{ return (i === 0 ? 'M' : 'L') + xAt(pt[0]).toFixed(1) + ',' + yAt(pt[1]).toFixed(1); }}).join(' ');
        }};
        var bandPoly = hiPts.map(function (pt) {{ return xAt(pt[0]).toFixed(1) + ',' + yAt(pt[1]).toFixed(1); }})
          .concat(loPts.slice().reverse().map(function (pt) {{ return xAt(pt[0]).toFixed(1) + ',' + yAt(pt[1]).toFixed(1); }}))
          .join(' ');

        var gridHtml = '';
        for (var g = 0; g <= 4; g++) {{
          var gv = minV + ((maxV - minV) * g / 4);
          var gy = yAt(gv).toFixed(1);
          gridHtml += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy + '" stroke="rgba(255,255,255,0.08)" stroke-dasharray="3,3" />';
          gridHtml += '<text x="' + (padL - 6) + '" y="' + (Number(gy) + 4) + '" text-anchor="end" fill="#94a3b8" font-size="10.5">' + Math.round(gv).toLocaleString('ko-KR') + '</text>';
        }}

        var stopHtml = '';
        if (st.stop_loss_price && Number(st.stop_loss_price) > 0) {{
          var sy = yAt(Number(st.stop_loss_price)).toFixed(1);
          stopHtml = '<line x1="' + padL + '" y1="' + sy + '" x2="' + (W - padR) + '" y2="' + sy + '" stroke="#f59e0b" stroke-width="1.3" stroke-dasharray="5,4" />'
            + '<text x="' + (W - padR + 4) + '" y="' + (Number(sy) + 3) + '" fill="#fbbf24" font-size="10">손절 ' + Math.round(st.stop_loss_price).toLocaleString('ko-KR') + '</text>';
        }}

        var consHtml = '';
        if (st.consensus_target_price !== null && st.consensus_target_price !== undefined && Number(st.consensus_target_price) > 0) {{
          var cy = yAt(Number(st.consensus_target_price)).toFixed(1);
          consHtml = '<line x1="' + padL + '" y1="' + cy + '" x2="' + (W - padR) + '" y2="' + cy + '" stroke="#a78bfa" stroke-width="1.3" stroke-dasharray="2,3" />'
            + '<text x="' + (W - padR + 4) + '" y="' + (Number(cy) + 3) + '" fill="#c4b5fd" font-size="10">목표가 ' + Math.round(st.consensus_target_price).toLocaleString('ko-KR') + '</text>';
        }}

        var xLabels = '<text x="' + xAt(0).toFixed(1) + '" y="' + (H - 8) + '" fill="#94a3b8" font-size="10">과거 주봉</text>'
          + '<text x="' + xAt(nowIdx).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="#e2e8f0" font-size="10.5" font-weight="700">현재</text>'
          + fDays.map(function (h, i) {{
              return '<text x="' + xAt(nowIdx + i + 1).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="#6ea0ff" font-size="10.5">+' + h.days + '일</text>';
            }}).join('');

        var end90 = fDays[2];
        return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%; min-width:520px; height:auto; display:block;" role="img" aria-label="예측 주가 차트">'
          + gridHtml
          + '<polygon points="' + bandPoly + '" fill="rgba(47, 111, 237, 0.16)" />'
          + stopHtml
          + consHtml
          + '<line x1="' + xAt(nowIdx).toFixed(1) + '" y1="' + padT + '" x2="' + xAt(nowIdx).toFixed(1) + '" y2="' + (H - padB) + '" stroke="rgba(255,255,255,0.22)" stroke-dasharray="3,3" />'
          + '<path d="' + histPath + '" fill="none" stroke="#e2e8f0" stroke-width="2" />'
          + '<path d="' + toPath(hiPts) + '" fill="none" stroke="#1fb981" stroke-width="1.4" stroke-dasharray="4,3" />'
          + '<path d="' + toPath(midPts) + '" fill="none" stroke="#2f6fed" stroke-width="2.4" />'
          + '<path d="' + toPath(loPts) + '" fill="none" stroke="#f05252" stroke-width="1.4" stroke-dasharray="4,3" />'
          + '<circle cx="' + xAt(nowIdx).toFixed(1) + '" cy="' + yAt(fc.p0).toFixed(1) + '" r="4" fill="#ffffff" />'
          + '<text x="' + (xAt(nowIdx + 3) + 4).toFixed(1) + '" y="' + (yAt(end90.optimistic) + 3).toFixed(1) + '" fill="#34d399" font-size="10">낙관</text>'
          + '<text x="' + (xAt(nowIdx + 3) + 4).toFixed(1) + '" y="' + (yAt(end90.neutral) + 3).toFixed(1) + '" fill="#6ea0ff" font-size="10" font-weight="700">중립</text>'
          + '<text x="' + (xAt(nowIdx + 3) + 4).toFixed(1) + '" y="' + (yAt(end90.conservative) + 3).toFixed(1) + '" fill="#f87171" font-size="10">보수</text>'
          + xLabels
          + '</svg>';
      }}

      function syncSlidersToWeights(w) {{
        var pVal = Math.round((w.val || 0) * 100);
        var pFlow = Math.round((w.flow || 0) * 100);
        var pCons = Math.round((w.cons || 0) * 100);
        var pNews = Math.round((w.news || 0) * 100);
        if (document.getElementById('slVal')) document.getElementById('slVal').value = String(pVal);
        if (document.getElementById('slFlow')) document.getElementById('slFlow').value = String(pFlow);
        if (document.getElementById('slCons')) document.getElementById('slCons').value = String(pCons);
        if (document.getElementById('slNews')) document.getElementById('slNews').value = String(pNews);
        if (document.getElementById('slValPct')) document.getElementById('slValPct').textContent = pVal + '%';
        if (document.getElementById('slFlowPct')) document.getElementById('slFlowPct').textContent = pFlow + '%';
        if (document.getElementById('slConsPct')) document.getElementById('slConsPct').textContent = pCons + '%';
        if (document.getElementById('slNewsPct')) document.getElementById('slNewsPct').textContent = pNews + '%';
      }}

      function renderForecastView() {{
        if (!FORECAST_STOCKS.length) return;
        var st = FORECAST_STOCKS[selectedIdx] || FORECAST_STOCKS[0];
        var w = getEffectiveWeights(st);
        var fc = computeForecastHorizons(st, w);

        var selWrap = document.getElementById('fcStockSelector');
        if (selWrap) {{
          selWrap.innerHTML = FORECAST_STOCKS.map(function (item, i) {{
            return '<button type="button" class="tab-btn ' + (i === selectedIdx ? 'active' : '') + '" data-fc-idx="' + i + '" style="padding:5px 10px; font-size:12px;">'
              + esc(item.name) + ' <span class="code num">' + esc(item.ticker) + '</span></button>';
          }}).join('');
        }}

        var modeBadge = document.getElementById('fcModeBadge');
        if (modeBadge) {{
          modeBadge.textContent = (manualMode ? 'MANUAL · ' : 'AUTO · ')
            + 'val ' + Math.round(w.val * 100) + '% · flow ' + Math.round(w.flow * 100)
            + '% · cons ' + Math.round(w.cons * 100) + '% · news ' + Math.round(w.news * 100) + '%';
        }}

        var kpiStrip = document.getElementById('fcKpiStrip');
        if (kpiStrip && fc) {{
          var h30 = fc.horizons[0], h60 = fc.horizons[1], h90 = fc.horizons[2];
          kpiStrip.innerHTML = ''
            + '<div class="mini-card"><div class="mini-head"><strong>' + esc(st.name) + ' (' + esc(st.ticker) + ')</strong><span class="pill pill-accent">' + esc(st.action_label) + '</span></div>'
            + '<div class="mini-line num">현재가 <strong>' + fmtKRW(fc.p0) + '</strong> · 손절선 <strong>' + fmtKRW(st.stop_loss_price) + '</strong> (' + esc(st.stop_loss_basis) + ')</div>'
            + '<div class="mini-line txt-muted num">실측 일σ ' + (st.sigma_daily_pct !== null ? (st.sigma_daily_pct + '%') : '미산출') + ' (밴드 ×' + fc.bandMult + ') · '
            + (st.consensus_target_price !== null ? ('목표가 참고선 ' + fmtKRW(st.consensus_target_price)) : '목표가 결측(참고선 미표시, cons=0%)') + '</div></div>'
            + '<div class="mini-card"><div class="mini-head"><strong>동적 앙상블 예측 (중립 · ±1σ 범위)</strong><span class="pill pill-neutral">' + esc(st.bucket) + '</span></div>'
            + '<div class="mini-line num">30일: <strong>' + fmtKRW(h30.neutral) + '</strong> (' + fmtKRW(h30.conservative) + ' ~ ' + fmtKRW(h30.optimistic) + ')</div>'
            + '<div class="mini-line num">60일: <strong>' + fmtKRW(h60.neutral) + '</strong> · 90일: <strong>' + fmtKRW(h90.neutral) + '</strong> (' + fmtKRW(h90.conservative) + ' ~ ' + fmtKRW(h90.optimistic) + ')</div></div>';
        }}

        var svgWrap = document.getElementById('fcSvgWrap');
        if (svgWrap) svgWrap.innerHTML = renderForecastSvg(st, fc);

        var noteEl = document.getElementById('fcLegendNote');
        if (noteEl) {{
          noteEl.textContent = '범례: 흰선=실측 주봉 종가 · 파랑선=앙상블 중립 예측 · 음영=±1σ 실측 변동성 밴드 · 주황점선=손절선'
            + (st.consensus_target_price !== null ? ' · 보라점선=컨센서스 목표가 참고선' : ' · 컨센서스 목표가 미제공(억지 추정 없음)');
        }}

        var bearEl = document.getElementById('fcBearCaseList');
        if (bearEl) {{
          var bears = Array.isArray(st.bear_case_reasons) && st.bear_case_reasons.length
            ? st.bear_case_reasons
            : ['근거 데이터 축적 중'];
          bearEl.innerHTML = bears.map(function (msg, idx) {{
            return '<div class="mini-card">'
              + '<div class="mini-line"><span class="pill pill-neg num" style="margin-right:6px;">#' + (idx + 1) + '</span>' + esc(msg) + '</div>'
              + '</div>';
          }}).join('');
        }}

        var tbEl = document.getElementById('fcThesisBreakList');
        if (tbEl) {{
          var rules = Array.isArray(st.thesis_break_exit_rules) ? st.thesis_break_exit_rules : [];
          tbEl.innerHTML = rules.length ? rules.map(function (r) {{
            var stCode = String(r.current_status || 'DATA_NEEDED').toUpperCase();
            var stCls = stCode === 'TRIGGERED' ? 'pill-neg' : (stCode === 'WARN' ? 'pill-warn' : (stCode === 'OK' ? 'pill-pos' : 'pill-neutral'));
            return '<div class="mini-card">'
              + '<div class="mini-head"><strong>' + esc(r.metric_name || r.condition_type || '-') + '</strong>'
              + '<span class="pill ' + stCls + '">' + esc(stCode) + '</span></div>'
              + '<div class="mini-line">' + esc(r.trigger_rule || '-') + '</div>'
              + (r.current_evidence ? '<div class="mini-line txt-muted num" style="margin-top:2px;">현재: ' + esc(r.current_evidence) + '</div>' : '')
              + '</div>';
          }}).join('') : '<div class="mini-card txt-muted">근거 데이터 축적 중</div>';
        }}

        var bBadge = document.getElementById('fcBucketBadge');
        if (bBadge) bBadge.textContent = esc(st.bucket) + (st.quality_flags.length ? (' · ' + st.quality_flags.length + '건 할인/분리') : '');

        var traceEl = document.getElementById('fcTraceList');
        if (traceEl) {{
          traceEl.innerHTML = (st.trace || []).map(function (tr) {{
            var tw = tr.weights || {{}};
            return '<div class="mini-card">'
              + '<div class="mini-head"><strong>' + tr.stage + '단계 · ' + esc(tr.name) + '</strong>'
              + '<span class="pill pill-neutral num">V ' + Math.round((tw.val || 0) * 100) + ' / F ' + Math.round((tw.flow || 0) * 100) + ' / C ' + Math.round((tw.cons || 0) * 100) + ' / N ' + Math.round((tw.news || 0) * 100) + '</span></div>'
              + '<div class="mini-line txt-muted">' + esc(tr.detail || '-') + '</div></div>';
          }}).join('') || '<div class="mini-card txt-muted">가중치 산출 trace 없음</div>';
        }}

        var factBadge = document.getElementById('fcFactBadge');
        if (factBadge) {{
          var dCnt = (st.dart && st.dart.material_events) ? st.dart.material_events.length : 0;
          var nCnt = (st.news && st.news.items) ? st.news.items.length : 0;
          factBadge.textContent = '공시 ' + dCnt + '건 · 뉴스 ' + nCnt + '건' + (st.news && st.news.stale ? ' (stale)' : '');
        }}

        var factEl = document.getElementById('fcFactFeed');
        if (factEl) {{
          var blocks = [];
          var d = st.dart || {{}};
          var dEvs = d.material_events || [];
          blocks.push('<div class="mini-card"><div class="mini-head"><strong>DART 공시 이벤트 (90일)</strong><span class="pill pill-neutral">' + esc(d.source || '-') + '</span></div>'
            + '<div class="mini-line">' + (dEvs.length
              ? dEvs.map(function (e) {{ return esc(e.rcept_dt || '-') + ' · ' + esc(e.event_type) + ' ' + fmtPct(e.impact_pct) + ' (' + esc(e.report_nm) + ')'; }}).join('<br/>')
              : '유의미 공시(≥0.5%) 없음 · 초소형 노이즈 필터 ' + (d.ignored_noise_count || 0) + '건') + '</div></div>');

          blocks.push('<div class="mini-card"><div class="mini-head"><strong>밸류·수급 팩트</strong><span class="pill pill-neutral">' + esc(st.flow_source || '-') + '</span></div>'
            + '<div class="mini-line num">1층 적정: ' + (st.is_etf ? 'ETF 별도 분리' : fmtKRW(st.tier1_fair_value) + ' (' + fmtPct(st.tier1_upside_pct) + ')')
            + ' · 수급 점수: ' + (st.flow_score !== null && st.flow_score !== undefined ? (st.flow_score + '점') : '-') + '</div></div>');

          var n = st.news || {{}};
          var nItems = n.items || [];
          blocks.push('<div class="mini-card"><div class="mini-head"><strong>최근 뉴스 (' + esc(n.source_channel || '-') + ')</strong>'
            + '<span class="pill pill-neutral num">긍정 ' + (n.pos_count || 0) + ' · 중립 ' + (n.neu_count || 0) + ' · 부정 ' + (n.neg_count || 0) + '</span></div>'
            + (nItems.length
              ? nItems.map(function (it) {{
                  var sc = it.sentiment === 'pos' ? 'pill-pos' : (it.sentiment === 'neg' ? 'pill-neg' : 'pill-neutral');
                  return '<div class="mini-line" style="margin-top:4px;"><span class="pill ' + sc + '" style="margin-right:4px;">' + esc(it.sentiment) + '</span>'
                    + '<a href="' + esc(it.url || '#') + '" target="_blank" rel="noopener" style="color:#e2e8f0; text-decoration:none;">' + esc(it.title) + '</a>'
                    + ' <span class="txt-muted num">(' + esc(it.source) + ' · ' + esc(it.date) + ')</span></div>';
                }}).join('')
              : '<div class="mini-line txt-muted">수집된 뉴스 없음 (stale=' + String(Boolean(n.stale)) + ')</div>') + '</div>');

          factEl.innerHTML = blocks.join('');
        }}
      }}

      document.getElementById('fcStockSelector')?.addEventListener('click', function (e) {{
        var b = e.target.closest('[data-fc-idx]');
        if (!b) return;
        selectedIdx = Number(b.getAttribute('data-fc-idx')) || 0;
        if (!manualMode && FORECAST_STOCKS[selectedIdx]) syncSlidersToWeights(FORECAST_STOCKS[selectedIdx].weights);
        renderForecastView();
      }});

      document.getElementById('btnFcAuto')?.addEventListener('click', function () {{
        manualMode = false;
        document.getElementById('btnFcAuto').classList.add('active');
        document.getElementById('btnFcManual').classList.remove('active');
        document.getElementById('fcSliderPanel').style.display = 'none';
        renderForecastView();
      }});

      document.getElementById('btnFcManual')?.addEventListener('click', function () {{
        manualMode = true;
        document.getElementById('btnFcManual').classList.add('active');
        document.getElementById('btnFcAuto').classList.remove('active');
        document.getElementById('fcSliderPanel').style.display = 'block';
        var st = FORECAST_STOCKS[selectedIdx];
        if (st && st.weights) {{
          manualWeights = Object.assign({{}}, st.weights);
          syncSlidersToWeights(manualWeights);
        }}
        renderForecastView();
      }});

      ['slVal', 'slFlow', 'slCons', 'slNews'].forEach(function (id) {{
        var el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', function () {{
          manualWeights = {{
            val: Number(document.getElementById('slVal').value || 0) / 100.0,
            flow: Number(document.getElementById('slFlow').value || 0) / 100.0,
            cons: Number(document.getElementById('slCons').value || 0) / 100.0,
            news: Number(document.getElementById('slNews').value || 0) / 100.0
          }};
          document.getElementById('slValPct').textContent = Math.round(manualWeights.val * 100) + '%';
          document.getElementById('slFlowPct').textContent = Math.round(manualWeights.flow * 100) + '%';
          document.getElementById('slConsPct').textContent = Math.round(manualWeights.cons * 100) + '%';
          document.getElementById('slNewsPct').textContent = Math.round(manualWeights.news * 100) + '%';
          renderForecastView();
        }});
      }});

      renderForecastView();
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
