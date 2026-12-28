#!/usr/bin/env python3
"""
자가 진화 1단계: 뉴스/외부 이벤트 수집기 (scripts/sync_news_events.py)
- 대상: data/watchlist.json + agents/portfolio_config.DEFAULT_PORTFOLIO_TICKERS
- 패키지: requests + beautifulsoup4 (기존 requirements.txt만 재사용)
- 수집 항목: 제목(title), 날짜(date), 출처(source), URL(url), 감성 태그(sentiment: pos/neu/neg)
- 저장: data/news_events_snapshots.json (atomic write: .tmp + os.replace)
- [안전 가드레일]
  · 단건/전체 수집 실패 시 빈 배열 + stale: true 안전 폴백 (exit 0)
  · 가짜 뉴스/합성 기사 생성 절대 금지
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import quote_plus, urljoin

import requests
import xml.etree.ElementTree as ET
from html import unescape as _html_unescape

try:
    from bs4 import BeautifulSoup  # type: ignore
except Exception:
    BeautifulSoup = None

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(SCRIPT_DIR)
AGENTS_DIR = os.path.join(ROOT_DIR, "agents")
DATA_DIR = os.path.join(ROOT_DIR, "data")

if AGENTS_DIR not in sys.path:
    sys.path.insert(0, AGENTS_DIR)

try:
    from portfolio_config import DEFAULT_PORTFOLIO_LABELS, DEFAULT_PORTFOLIO_TICKERS  # type: ignore
except Exception:
    DEFAULT_PORTFOLIO_TICKERS = ["353200", "003670", "487240", "207940", "005930"]
    DEFAULT_PORTFOLIO_LABELS = {}

WATCHLIST_PATH = os.path.join(DATA_DIR, "watchlist.json")
OUTPUT_PATH = os.path.join(DATA_DIR, "news_events_snapshots.json")

KST = timezone(timedelta(hours=9))
HTTP_TIMEOUT = (3, 6)
MAX_ITEMS_PER_TICKER = 8

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
}

POS_KEYWORDS = (
    "수주", "계약 체결", "공급계약", "흑자전환", "어닝 서프라이즈", "호실적", "사상 최대",
    "역대 최대", "증설", "신고가", "목표가 상향", "자사주 소각", "자사주 매입", "배당 확대",
    "급등", "강세", "돌파", "승인", "허가", "매출 증가", "영업이익 증가", "선정", "양산",
    "HBM", "AI 수혜", "전력망 수혜", "리레이팅",
)

NEG_KEYWORDS = (
    "적자", "영업손실", "순손실", "어닝 쇼크", "목표가 하향", "유상증자", "전환사채", "신주인수권부사채",
    "감자", "상장폐지", "관리종목", "거래정지", "압수수색", "횡령", "배임", "소송", "리콜",
    "급락", "하락", "약세", "부진", "둔화", "우려", "악재", "경고", "과열", "투자경고", "불성실공시",
)


def _now_kst() -> datetime:
    return datetime.now(KST)


def _now_kst_str() -> str:
    return _now_kst().strftime("%Y-%m-%d %H:%M KST")


def _today_kst_str() -> str:
    return _now_kst().strftime("%Y-%m-%d")


def _pad_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    return s.zfill(6) if s.isdigit() else s.upper()


def _load_json(path: str, default=None):
    if not path or not os.path.exists(path):
        return default if default is not None else {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default if default is not None else {}


def _write_json_atomic(path: str, payload: dict) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp_path, path)


def classify_news_sentiment(title: str) -> str:
    """제목 기반 투명 키워드 감성 분류 (pos / neu / neg)."""
    txt = str(title or "").strip()
    if not txt:
        return "neu"
    pos_hits = sum(1 for kw in POS_KEYWORDS if kw.lower() in txt.lower())
    neg_hits = sum(1 for kw in NEG_KEYWORDS if kw.lower() in txt.lower())
    if pos_hits > neg_hits:
        return "pos"
    if neg_hits > pos_hits:
        return "neg"
    return "neu"


def _normalize_date_str(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return _today_kst_str()
    # Naver format: 2026.12.28 14:20
    m = re.search(r"(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    # RFC2822 RSS pubDate
    try:
        dt = parsedate_to_datetime(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=KST)
        return dt.astimezone(KST).strftime("%Y-%m-%d")
    except Exception:
        return s[:10]


def _collect_target_stocks() -> list[dict]:
    """data/watchlist.json + DEFAULT_PORTFOLIO_TICKERS 중복 제거 수집."""
    by_tk: dict[str, dict] = {}
    wl = _load_json(WATCHLIST_PATH, {})
    for row in wl.get("stocks") or []:
        if not isinstance(row, dict):
            continue
        tk = _pad_ticker(row.get("ticker") or "")
        if not tk:
            continue
        by_tk[tk] = {
            "ticker": tk,
            "name": str(row.get("name") or DEFAULT_PORTFOLIO_LABELS.get(tk) or tk).strip(),
        }
    for raw_tk in DEFAULT_PORTFOLIO_TICKERS:
        tk = _pad_ticker(raw_tk)
        if tk and tk not in by_tk:
            by_tk[tk] = {
                "ticker": tk,
                "name": str(DEFAULT_PORTFOLIO_LABELS.get(tk) or tk).strip(),
            }
    return list(by_tk.values())


def _fetch_naver_stock_news(session: requests.Session, ticker: str, limit: int = MAX_ITEMS_PER_TICKER) -> list[dict]:
    """네이버 금융 종목 뉴스(iframe) 파싱 (requests + BeautifulSoup)."""
    url = f"https://finance.naver.com/item/news_news.naver?code={ticker}&page=1&sm=title_entity_id.basic&clusterId="
    res = session.get(
        url,
        headers={**HEADERS, "Referer": f"https://finance.naver.com/item/news.naver?code={ticker}"},
        timeout=HTTP_TIMEOUT,
    )
    if res.status_code != 200 or not res.content:
        return []
    # 네이버 금융 뉴스는 euc-kr/cp949 또는 utf-8
    html_text = None
    for enc in ("cp949", "euc-kr", "utf-8"):
        try:
            html_text = res.content.decode(enc)
            break
        except Exception:
            continue
    if not html_text:
        html_text = res.text

    items: list[dict] = []
    seen_titles: set[str] = set()
    if BeautifulSoup is not None:
        soup = BeautifulSoup(html_text, "html.parser")
        for tr in soup.select("table.type5 tbody tr"):
            a_tag = tr.select_one("td.title a")
            if not a_tag:
                continue
            title = re.sub(r"\s+", " ", a_tag.get_text(" ", strip=True)).strip()
            if not title or title in seen_titles:
                continue
            seen_titles.add(title)
            href = str(a_tag.get("href") or "").strip()
            full_url = urljoin("https://finance.naver.com", href) if href else ""
            src_el = tr.select_one("td.info")
            dt_el = tr.select_one("td.date")
            source = src_el.get_text(" ", strip=True) if src_el else "네이버금융"
            dt_str = _normalize_date_str(dt_el.get_text(" ", strip=True) if dt_el else "")
            items.append(
                {
                    "title": title,
                    "date": dt_str,
                    "source": source,
                    "url": full_url,
                    "sentiment": classify_news_sentiment(title),
                }
            )
            if len(items) >= limit:
                break
    else:
        # stdlib 폴백 파서 (bs4 미설치 로컬 환경 대응)
        for tr_m in re.finditer(r"<tr\b[^>]*>(.*?)</tr>", html_text, re.DOTALL | re.IGNORECASE):
            tr_html = tr_m.group(1)
            a_m = re.search(
                r'<td[^>]*class="[^"]*title[^"]*"[^>]*>.*?<a[^>]*href="([^"]*)"[^>]*>(.*?)</a>',
                tr_html,
                re.DOTALL | re.IGNORECASE,
            )
            if not a_m:
                continue
            href = _html_unescape(a_m.group(1)).strip()
            title = re.sub(r"<[^>]+>", " ", a_m.group(2))
            title = re.sub(r"\s+", " ", _html_unescape(title)).strip()
            if not title or title in seen_titles:
                continue
            seen_titles.add(title)
            src_m = re.search(r'<td[^>]*class="[^"]*info[^"]*"[^>]*>(.*?)</td>', tr_html, re.DOTALL | re.IGNORECASE)
            dt_m = re.search(r'<td[^>]*class="[^"]*date[^"]*"[^>]*>(.*?)</td>', tr_html, re.DOTALL | re.IGNORECASE)
            source = re.sub(r"<[^>]+>", "", _html_unescape(src_m.group(1))).strip() if src_m else "네이버금융"
            dt_raw = re.sub(r"<[^>]+>", "", _html_unescape(dt_m.group(1))).strip() if dt_m else ""
            items.append(
                {
                    "title": title,
                    "date": _normalize_date_str(dt_raw),
                    "source": source or "네이버금융",
                    "url": urljoin("https://finance.naver.com", href) if href else "",
                    "sentiment": classify_news_sentiment(title),
                }
            )
            if len(items) >= limit:
                break
    return items


def _fetch_google_news_rss(session: requests.Session, name: str, limit: int = MAX_ITEMS_PER_TICKER) -> list[dict]:
    """Google News RSS 폴백 파싱 (BeautifulSoup 우선, 미설치 시 stdlib ElementTree 폴백)."""
    q = quote_plus(f"{name} 주가 OR 실적")
    url = f"https://news.google.com/rss/search?q={q}&hl=ko&gl=KR&ceid=KR:ko"
    res = session.get(url, headers=HEADERS, timeout=HTTP_TIMEOUT)
    if res.status_code != 200 or not res.text:
        return []
    items: list[dict] = []
    seen_titles: set[str] = set()

    if BeautifulSoup is not None:
        soup = BeautifulSoup(res.text, "html.parser")
        for node in soup.find_all("item"):
            t_el = node.find("title")
            if not t_el:
                continue
            raw_title = re.sub(r"\s+", " ", t_el.get_text(" ", strip=True)).strip()
            if not raw_title:
                continue
            source = "GoogleNewsRSS"
            title = raw_title
            if " - " in raw_title:
                parts = raw_title.rsplit(" - ", 1)
                if len(parts[0]) >= 6 and len(parts[1]) <= 24:
                    title, source = parts[0].strip(), parts[1].strip()
            src_tag = node.find("source")
            if src_tag and src_tag.get_text(strip=True):
                source = src_tag.get_text(strip=True)
            if title in seen_titles:
                continue
            seen_titles.add(title)
            link_el = node.find("link")
            link_url = ""
            if link_el:
                link_url = (link_el.get_text(strip=True) or str(link_el.next_sibling or "")).strip()
            pub_el = node.find("pubdate") or node.find("pubDate")
            dt_str = _normalize_date_str(pub_el.get_text(strip=True) if pub_el else "")
            items.append(
                {
                    "title": title,
                    "date": dt_str,
                    "source": source,
                    "url": link_url,
                    "sentiment": classify_news_sentiment(title),
                }
            )
            if len(items) >= limit:
                break
    else:
        try:
            root = ET.fromstring(res.text.encode("utf-8", errors="ignore"))
        except Exception:
            return []
        for node in root.findall(".//item"):
            raw_title = re.sub(r"\s+", " ", (node.findtext("title") or "")).strip()
            if not raw_title:
                continue
            source = (node.findtext("source") or "").strip() or "GoogleNewsRSS"
            title = raw_title
            if " - " in raw_title:
                parts = raw_title.rsplit(" - ", 1)
                if len(parts[0]) >= 6 and len(parts[1]) <= 24:
                    title = parts[0].strip()
                    if source == "GoogleNewsRSS":
                        source = parts[1].strip()
            if title in seen_titles:
                continue
            seen_titles.add(title)
            link_url = (node.findtext("link") or "").strip()
            dt_str = _normalize_date_str(node.findtext("pubDate") or "")
            items.append(
                {
                    "title": title,
                    "date": dt_str,
                    "source": source,
                    "url": link_url,
                    "sentiment": classify_news_sentiment(title),
                }
            )
            if len(items) >= limit:
                break
    return items


def summarize_ticker_news(
    ticker: str,
    name: str,
    items: list[dict],
    source_channel: str,
    stale: bool,
    as_of_date: str | None = None,
) -> dict:
    """종목별 뉴스 리스트를 감성 집계 및 과열 플래그와 함께 표준 스키마로 요약."""
    pos_c = sum(1 for x in items if x.get("sentiment") == "pos")
    neg_c = sum(1 for x in items if x.get("sentiment") == "neg")
    neu_c = sum(1 for x in items if x.get("sentiment") == "neu")
    # 최근 3일 내 기사 집중 또는 극단 편향 시 news_overheat_flag 참고 표시
    as_of = as_of_date or _today_kst_str()
    recent_cnt = sum(1 for x in items if str(x.get("date") or "") >= (datetime.strptime(as_of, "%Y-%m-%d") - timedelta(days=3)).strftime("%Y-%m-%d"))
    overheat_flag = bool(recent_cnt >= 6 and (pos_c >= 4 or neg_c >= 4))

    return {
        "ticker": _pad_ticker(ticker),
        "name": str(name or ticker).strip(),
        "news_count": len(items),
        "pos_count": pos_c,
        "neu_count": neu_c,
        "neg_count": neg_c,
        "sentiment_balance": round((pos_c - neg_c) / len(items), 2) if items else 0.0,
        "news_overheat_flag": overheat_flag,
        "source_channel": source_channel,
        "as_of_date": as_of,
        "stale": bool(stale),
        "items": items,
    }


def sync_news_events(
    tickers: list[dict] | None = None,
    output_path: str = OUTPUT_PATH,
    simulate_offline: bool = False,
    dry_run: bool = False,
    limit_per_ticker: int = MAX_ITEMS_PER_TICKER,
) -> dict:
    """
    종목별 최근 뉴스/RSS 수집 및 data/news_events_snapshots.json atomic write 저장.
    - 단건/전체 실패 시 가짜 뉴스 생성 금지 -> 빈 배열 + stale: true 폴백 (exit 0).
    """
    targets = tickers if tickers is not None else _collect_target_stocks()
    today_str = _today_kst_str()
    prev_doc = _load_json(output_path, {})
    prev_tickers = prev_doc.get("tickers") if isinstance(prev_doc.get("tickers"), dict) else {}

    out_tickers: dict[str, dict] = {}
    live_ok = 0
    stale_count = 0
    total_articles = 0

    if simulate_offline or dry_run:
        reason = "DRY_RUN_SKIPPED" if dry_run else "OFFLINE_SKIPPED"
        print(f"⚠ [NEWS-SYNC] {reason} — 외부 뉴스 조회 생략 (빈 배열/기존 스냅샷 stale=True 처리)")
        for st in targets:
            tk = _pad_ticker(st["ticker"])
            nm = st["name"]
            prev_row = prev_tickers.get(tk) if isinstance(prev_tickers.get(tk), dict) else None
            if prev_row and prev_row.get("items"):
                out_tickers[tk] = {**prev_row, "stale": True}
            else:
                out_tickers[tk] = summarize_ticker_news(tk, nm, [], reason, stale=True, as_of_date=today_str)
            stale_count += 1
    else:
        session = requests.Session()
        for st in targets:
            tk = _pad_ticker(st["ticker"])
            nm = st["name"]
            items: list[dict] = []
            channel = "NONE"
            try:
                items = _fetch_naver_stock_news(session, tk, limit=limit_per_ticker)
                if items:
                    channel = "NAVER_FINANCE"
            except Exception:
                items = []

            if not items:
                try:
                    items = _fetch_google_news_rss(session, nm, limit=limit_per_ticker)
                    if items:
                        channel = "GOOGLE_NEWS_RSS"
                except Exception:
                    items = []

            if items:
                out_tickers[tk] = summarize_ticker_news(tk, nm, items, channel, stale=False, as_of_date=today_str)
                live_ok += 1
                total_articles += len(items)
            else:
                # 단건 실패 시 가짜 뉴스 금지 -> 빈 배열 + stale: true
                out_tickers[tk] = summarize_ticker_news(tk, nm, [], "FETCH_FAILED", stale=True, as_of_date=today_str)
                stale_count += 1
            time.sleep(0.15)

    overall_stale = live_ok == 0
    payload = {
        "schema_version": "track-radar-news-events/1.0",
        "generated_at": _now_kst_str(),
        "as_of_date": today_str,
        "stale": overall_stale,
        "summary": {
            "target_count": len(targets),
            "live_succeeded": live_ok,
            "stale_count": stale_count,
            "total_articles": total_articles,
        },
        "tickers": out_tickers,
    }
    _write_json_atomic(output_path, payload)
    return payload


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="추적 레이더 뉴스/외부 이벤트 수집기 (requests + bs4)")
    parser.add_argument("--dry-run", action="store_true", help="외부 조회 생략 및 stale 폴백")
    parser.add_argument("--simulate-offline", action="store_true", help="오프라인 폴백 테스트")
    parser.add_argument("--limit", type=int, default=MAX_ITEMS_PER_TICKER, help="종목당 최대 기사 수")
    args = parser.parse_args(argv)

    try:
        res = sync_news_events(
            simulate_offline=args.simulate_offline,
            dry_run=args.dry_run,
            limit_per_ticker=args.limit,
        )
        print(
            json.dumps(
                {
                    "status": "OK",
                    "stale": res["stale"],
                    "summary": res["summary"],
                    "output_path": OUTPUT_PATH,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    except Exception as exc:
        print(f"⚠ [NEWS-SYNC] 예기치 않은 오류 발생(안전 종료 exit 0): {exc}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
