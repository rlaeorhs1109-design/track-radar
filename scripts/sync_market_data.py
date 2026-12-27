#!/usr/bin/env python3
"""수급 레이더(stock-money) 유동성 스냅샷 동기화 (scripts/sync_market_data.py)
- GitHub Pages의 market_data.json에서 유동성 점수(briefing.score)·국면(phase)·기준일을 내려받아
  data/market_data.json 에 저장한다.
- 다운로드 실패·JSON 오류·스키마 불일치 시 기존 스냅샷을 유지하고 종료코드 0으로 계속 진행한다.
  (워크플로우가 절대 중단되지 않으며, 스냅샷이 없으면 에이전트가 드라이버 신호 기반 폴백을 사용)
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_URL = "https://rlaeorhs1109-design.github.io/stock-money/data/market_data.json"
DEFAULT_DEST = ROOT_DIR / "data" / "market_data.json"


def sync_market_data(url: str = DEFAULT_URL, dest: Path = DEFAULT_DEST, timeout: float = 20.0) -> bool:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "track-radar-sync"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
        doc = json.loads(raw.decode("utf-8"))
        briefing = doc.get("briefing") if isinstance(doc, dict) else None
        score = briefing.get("score") if isinstance(briefing, dict) else None
        if isinstance(score, bool) or not isinstance(score, (int, float)):
            raise ValueError("briefing.score 누락 또는 숫자 형식 아님")
        tmp = dest.with_name(dest.name + ".tmp")
        tmp.write_bytes(raw)
        os.replace(tmp, dest)
        print(
            f"✅ market_data.json 동기화 완료: score={score}, phase={briefing.get('phase')}, "
            f"trade_date={doc.get('latest_trade_date')}"
        )
        return True
    except Exception as exc:
        if dest.exists():
            print(f"⚠ market_data.json 동기화 실패 — 기존 스냅샷을 유지하고 계속 진행합니다: {exc}")
        else:
            print(f"⚠ market_data.json 동기화 실패 — 스냅샷 없이 계속 진행합니다(드라이버 신호 기반 폴백): {exc}")
        return False


if __name__ == "__main__":
    url = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_URL
    sync_market_data(url=url)
