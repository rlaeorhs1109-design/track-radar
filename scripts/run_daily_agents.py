#!/usr/bin/env python3
"""
일일 에이전트 파이프라인 통합 러너 (scripts/run_daily_agents.py)
- 아래 6단계를 순차 실행하며, 중간 단계 실패 시 즉시 중단하지 않고
  상태·에러를 기록한 뒤 안전 폴백 또는 최종 종료 코드를 반환한다:
  1) scripts/update_close_prices.py
  2) agents/valuation_agent.py
  3) agents/flow_agent.py
  4) agents/risk_agent.py
  5) agents/briefing_agent.py (기본 dry-run, --send-telegram 명시 시에만 발송)
  6) agents/learning_agent.py
- 실행 요약 로그 저장: reports/pipeline_last_run.json
- [가드레일] 자동매매 주문 실행 없음 · 본체 UI 파일 미수정
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPORTS_DIR = os.path.join(ROOT_DIR, "reports")
LEDGER_PATH = os.path.join(REPORTS_DIR, "prediction_ledger.jsonl")
LEARNING_REPORT_PATH = os.path.join(REPORTS_DIR, "learning_agent_latest.json")
PIPELINE_LOG_PATH = os.path.join(REPORTS_DIR, "pipeline_last_run.json")

DEFAULT_PORTFOLIO_TICKERS = ["353200", "003670", "487240", "207940", "005930"]

KST = timezone(timedelta(hours=9))


def _now_kst_str() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S KST")


def _write_json_atomic(path: str, payload: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, path)


def _sync_market_data_safely() -> None:
    """stock-money 유동성 스냅샷(data/market_data.json)을 원격에서 동기화한다.
    - .github/workflows 수정 없이 파이썬 진입점에서 실행하기 위한 단계.
    - 어떤 이유로 실패하더라도 기존 스냅샷을 유지하고 파이프라인은 정상 진행한다.
    - `python scripts/run_daily_agents.py` 실행과 `scripts.run_daily_agents` 모듈 import 모두 지원.
    """
    try:
        scripts_dir = os.path.dirname(os.path.abspath(__file__))
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        from sync_market_data import sync_market_data

        sync_market_data()
    except Exception as exc:
        print(f"⚠ market_data.json 동기화 실패 — 기존 스냅샷을 유지하고 계속 진행합니다: {exc}")


def _sync_investor_flow_safely(dry_run: bool = False) -> None:
    """종목별 외인·기관 실수급 스냅샷(data/investor_flow_snapshots.json)을 안전 동기화한다.
    - dry_run 모드에서는 네트워크 조회를 생략한다.
    - 실패하더라도 기존 스냅샷을 유지하고 전체 파이프라인은 정상 진행한다.
    """
    if dry_run:
        return
    try:
        scripts_dir = os.path.dirname(os.path.abspath(__file__))
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        from sync_investor_flow import sync_investor_flow

        sync_investor_flow()
    except Exception as exc:
        print(f"⚠ investor_flow_snapshots.json 동기화 실패 — 기존 스냅샷을 유지하고 계속 진행합니다: {exc}")


def _sync_dart_events_safely(dry_run: bool = False) -> None:
    """DART 공시 이벤트 스냅샷(data/dart_events_snapshots.json)을 안전 동기화한다.
    - dry_run 모드에서는 외부 DART 조회를 생략한다.
    - API 키 미설정·타임아웃·오류 시에도 예외를 전파하지 않고 기존 스냅샷을 보존하며 계속 진행한다.
    """
    if dry_run:
        return
    try:
        scripts_dir = os.path.dirname(os.path.abspath(__file__))
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        from sync_dart_events import sync_dart_events

        sync_dart_events(dry_run=dry_run)
    except Exception as exc:
        print(f"⚠ dart_events_snapshots.json 동기화 실패 — 기존 스냅샷을 유지하고 계속 진행합니다: {exc}")


def _sync_news_events_safely(dry_run: bool = False) -> None:
    """종목별 최근 뉴스/RSS 스냅샷(data/news_events_snapshots.json)을 안전 동기화한다.
    - dry_run 모드에서는 외부 뉴스 조회를 생략한다.
    - 실패 시에도 예외를 전파하지 않고 빈 배열/stale 폴백으로 계속 진행한다.
    """
    if dry_run:
        return
    try:
        scripts_dir = os.path.dirname(os.path.abspath(__file__))
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        from sync_news_events import sync_news_events

        sync_news_events(dry_run=dry_run)
    except Exception as exc:
        print(f"⚠ news_events_snapshots.json 동기화 실패 — 기존 스냅샷을 유지하고 계속 진행합니다: {exc}")


def _parse_target_tickers(raw: str | None) -> list[str]:
    tickers = list(DEFAULT_PORTFOLIO_TICKERS)
    if not raw:
        return tickers
    for part in str(raw).replace(";", ",").split(","):
        tk = part.strip()
        if not tk:
            continue
        norm = tk.zfill(6) if tk.isdigit() else tk.upper()
        if norm not in tickers:
            tickers.append(norm)
    return tickers


def _read_ledger_summary() -> dict:
    line_count = 0
    unique_dates: set[str] = set()
    unique_tickers: set[str] = set()
    if os.path.exists(LEDGER_PATH):
        with open(LEDGER_PATH, "r", encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if not s:
                    continue
                line_count += 1
                try:
                    obj = json.loads(s)
                    if obj.get("market_close_date"):
                        unique_dates.add(str(obj["market_close_date"]))
                    if obj.get("ticker"):
                        unique_tickers.add(str(obj["ticker"]))
                except Exception:
                    pass

    learning_stats = {}
    if os.path.exists(LEARNING_REPORT_PATH):
        try:
            with open(LEARNING_REPORT_PATH, "r", encoding="utf-8") as f:
                ldoc = json.load(f)
            learning_stats = ldoc.get("ledger_stats") or {}
        except Exception:
            pass

    return {
        "ledger_path": LEDGER_PATH,
        "total_records": line_count,
        "unique_dates": len(unique_dates),
        "unique_tickers": len(unique_tickers),
        "last_inserted_count": learning_stats.get("inserted_count"),
        "last_updated_count": learning_stats.get("updated_count"),
    }


def _run_stage(
    step_num: int,
    name: str,
    rel_script: str,
    args: list[str] | None = None,
    skip_reason: str | None = None,
    soft_fallback: bool = False,
    timeout_sec: int = 180,
) -> dict:
    started = time.perf_counter()
    started_kst = _now_kst_str()
    abs_script = os.path.join(ROOT_DIR, rel_script)

    if skip_reason:
        return {
            "step": step_num,
            "name": name,
            "script": rel_script,
            "status": "SKIPPED",
            "skip_reason": skip_reason,
            "started_at": started_kst,
            "duration_sec": 0.0,
            "return_code": 0,
            "error": "",
        }

    if not os.path.exists(abs_script):
        return {
            "step": step_num,
            "name": name,
            "script": rel_script,
            "status": "FAILED",
            "started_at": started_kst,
            "duration_sec": round(time.perf_counter() - started, 3),
            "return_code": 127,
            "error": f"스크립트 파일을 찾을 수 없음: {rel_script}",
        }

    cmd = [sys.executable, abs_script] + list(args or [])
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"

    try:
        proc = subprocess.run(
            cmd,
            cwd=ROOT_DIR,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
        )
        dur = round(time.perf_counter() - started, 3)
        rc = int(proc.returncode)
        stderr_tail = (proc.stderr or "").strip()[-600:]
        stdout_tail = (proc.stdout or "").strip()[-400:]

        if rc == 0:
            status = "SUCCESS"
            err_msg = ""
        elif soft_fallback:
            status = "FALLBACK_CONTINUED"
            err_msg = stderr_tail or f"exit code {rc} (직전 스냅샷 유지 후 계속 진행)"
        else:
            status = "FAILED"
            err_msg = stderr_tail or f"exit code {rc}"

        return {
            "step": step_num,
            "name": name,
            "script": rel_script,
            "args": list(args or []),
            "status": status,
            "started_at": started_kst,
            "duration_sec": dur,
            "return_code": rc,
            "error": err_msg,
            "stdout_tail": stdout_tail,
        }
    except subprocess.TimeoutExpired:
        dur = round(time.perf_counter() - started, 3)
        return {
            "step": step_num,
            "name": name,
            "script": rel_script,
            "args": list(args or []),
            "status": "FALLBACK_CONTINUED" if soft_fallback else "FAILED",
            "started_at": started_kst,
            "duration_sec": dur,
            "return_code": 124,
            "error": f"실행 타임아웃 ({timeout_sec}s 초과)",
        }
    except Exception as exc:
        dur = round(time.perf_counter() - started, 3)
        return {
            "step": step_num,
            "name": name,
            "script": rel_script,
            "args": list(args or []),
            "status": "FALLBACK_CONTINUED" if soft_fallback else "FAILED",
            "started_at": started_kst,
            "duration_sec": dur,
            "return_code": 1,
            "error": str(exc),
        }


def run_pipeline(
    dry_run: bool = False,
    target_ticker: str | None = None,
    send_telegram: bool = False,
    strict: bool = False,
    output_path: str = PIPELINE_LOG_PATH,
) -> dict:
    run_started_perf = time.perf_counter()
    run_started_kst = _now_kst_str()
    _sync_market_data_safely()
    _sync_investor_flow_safely(dry_run=dry_run)
    _sync_dart_events_safely(dry_run=dry_run)
    _sync_news_events_safely(dry_run=dry_run)
    tickers = _parse_target_tickers(target_ticker)
    custom_ticker_args = tickers if target_ticker else []
    briefing_args = ["--send-telegram"] if (send_telegram and not dry_run) else []

    stages = [
        _run_stage(
            1,
            "update_close_prices",
            "scripts/update_close_prices.py",
            args=[],
            skip_reason="dry-run 모드 (네트워크 종가 갱신 생략 · 기존 종가 스냅샷 유지)" if dry_run else None,
            soft_fallback=not strict,
            timeout_sec=180,
        ),
        _run_stage(
            2,
            "valuation_agent",
            "agents/valuation_agent.py",
            args=custom_ticker_args,
            soft_fallback=False,
            timeout_sec=180,
        ),
        _run_stage(
            3,
            "flow_agent",
            "agents/flow_agent.py",
            args=custom_ticker_args,
            soft_fallback=False,
            timeout_sec=120,
        ),
        _run_stage(
            4,
            "risk_agent",
            "agents/risk_agent.py",
            args=[],
            soft_fallback=False,
            timeout_sec=120,
        ),
        _run_stage(
            5,
            "briefing_agent",
            "agents/briefing_agent.py",
            args=briefing_args,
            soft_fallback=False,
            timeout_sec=120,
        ),
        _run_stage(
            6,
            "learning_agent",
            "agents/learning_agent.py",
            args=[],
            soft_fallback=False,
            timeout_sec=120,
        ),
    ]

    total_dur = round(time.perf_counter() - run_started_perf, 3)
    failed_stages = [s for s in stages if s["status"] == "FAILED"]
    fallback_stages = [s for s in stages if s["status"] == "FALLBACK_CONTINUED"]

    if failed_stages:
        overall_status = "FAILED"
        exit_code = 1
    elif fallback_stages:
        overall_status = "PARTIAL_FALLBACK"
        exit_code = 1 if strict else 0
    else:
        overall_status = "SUCCESS"
        exit_code = 0

    ledger_summary = _read_ledger_summary()
    report = {
        "schema_version": "track-radar-daily-pipeline/1.0",
        "started_at": run_started_kst,
        "finished_at": _now_kst_str(),
        "total_duration_sec": total_dur,
        "options": {
            "dry_run": bool(dry_run),
            "target_ticker": target_ticker or "",
            "resolved_tickers": tickers,
            "send_telegram_requested": bool(send_telegram),
            "send_telegram_effective": bool(send_telegram and not dry_run),
            "strict": bool(strict),
        },
        "guardrails": {
            "auto_trade_orders": False,
            "auto_apply_weights": False,
            "frozen_frontend_untouched": True,
        },
        "overall_status": overall_status,
        "exit_code": exit_code,
        "stage_counts": {
            "total": len(stages),
            "success": sum(1 for s in stages if s["status"] == "SUCCESS"),
            "skipped": sum(1 for s in stages if s["status"] == "SKIPPED"),
            "fallback_continued": len(fallback_stages),
            "failed": len(failed_stages),
        },
        "ledger_summary": ledger_summary,
        "stages": stages,
    }
    _write_json_atomic(output_path, report)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="추적 레이더 일일 에이전트 6단계 통합 러너")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="외부 종가 네트워크 조회 및 텔레그램 실제 발송을 생략하고 로컬 스냅샷으로 6단계 점검 실행",
    )
    parser.add_argument(
        "--target-ticker",
        type=str,
        default="",
        help="추가 진단할 종목코드(쉼표 구분 가능, 예: 005930 또는 347700,277810)",
    )
    parser.add_argument(
        "--send-telegram",
        action="store_true",
        help="환경변수(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID)가 있을 때 텔레그램 브리핑 발송 활성화",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="1단계 종가 수집 실패(폴백)도 실패 종료 코드(1)로 처리",
    )
    args = parser.parse_args(argv)

    rep = run_pipeline(
        dry_run=args.dry_run,
        target_ticker=args.target_ticker.strip() or None,
        send_telegram=args.send_telegram,
        strict=args.strict,
    )
    compact = {
        "overall_status": rep["overall_status"],
        "exit_code": rep["exit_code"],
        "total_duration_sec": rep["total_duration_sec"],
        "dry_run": rep["options"]["dry_run"],
        "stage_counts": rep["stage_counts"],
        "ledger_summary": rep["ledger_summary"],
        "stages": [
            {
                "step": s["step"],
                "name": s["name"],
                "status": s["status"],
                "duration_sec": s["duration_sec"],
                "return_code": s["return_code"],
            }
            for s in rep["stages"]
        ],
        "log_path": PIPELINE_LOG_PATH,
    }
    print(json.dumps(compact, ensure_ascii=False, indent=2))
    return int(rep["exit_code"])


if __name__ == "__main__":
    raise SystemExit(main())
