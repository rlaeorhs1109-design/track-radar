#!/usr/bin/env python3
"""
공용 포트폴리오 기본 설정 (agents/portfolio_config.py)
- flow_agent.py / risk_agent.py 등 에이전트 간 DEFAULT_PORTFOLIO_TICKERS 중복 선언 방지용 단일 소스.
"""

from __future__ import annotations

# 실보유 5종목 단일 기준 목록
# - 353200: 대덕전자
# - 003670: 포스코퓨처엠
# - 487240: KODEX AI전력핵심설비 (ETF)
# - 207940: 삼성바이오로직스
# - 005930: 삼성전자
DEFAULT_PORTFOLIO_TICKERS: list[str] = [
    "353200",
    "003670",
    "487240",
    "207940",
    "005930",
]

DEFAULT_PORTFOLIO_LABELS: dict[str, str] = {
    "353200": "대덕전자",
    "003670": "포스코퓨처엠",
    "487240": "KODEX AI전력핵심설비",
    "207940": "삼성바이오로직스",
    "005930": "삼성전자",
}
