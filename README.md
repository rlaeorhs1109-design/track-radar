# 추적 레이더 (Track Radar) v1.0

**수급 레이더 PRO**(`stock-money`)와 역할을 완전히 분리한 독립 번외 웹/PWA 앱입니다.  
`migration_to_track_radar` 번들(3대 적정주가 엔진·관심종목·계산기)이 통합되어 개별 종목의 적정주가 산출부터 시나리오 추적·모의검증·자동매매 JSON 연동까지 한 번에 수행합니다.

## 역할 분리 아키텍처
1. **수급 레이더 PRO (`stock-money`)**: 시장 전체 유동성·외국인 수급·매크로 국면 진단 전용 (`market_data.json`에서 유동성 점수·기준일만 매크로 브레이크로 수신)
2. **추적 레이더 v1.0 (`track-radar`)**: 개별 종목 3대 적정주가(S-RIM · 목표 PER · PBR-ROE) 분석 + 스윙/중기 시나리오 추적 + 모의투자(페이퍼 트레이딩) 및 복기 로그 전용
3. **외부 Python 자동매매 봇 (확장 예정)**: 추적 레이더 표준 JSON에서 `status == "READY"` 및 `market_filter_ok == true` 타깃만 조건 주문 실행

## 파일 구조
- `index.html` : 반응형 PWA 메인(추적 보드 · 적정주가 · 완료/복기 · JSON·연동 탭 및 3종 모달)
- `styles.css` : 수급 레이더 PRO와 결을 맞춘 다크 네이비 테마 반응형 스타일 (360px ~ 1120px)
- `valuation.js` : 클라이언트 3대 적정주가 엔진(S-RIM · 목표 PER · PBR-ROE, 괴리율, smart_score, CORS 안전 폴백)
- `app.js` : 16필드 표준 타깃 localStorage 관리, 매크로 브레이크, 적정주가↔타깃 연동, 모의투자·복기 로그, JSON 입출력
- `scripts/valuation_engine.py` : 단독 실행 Python 적정주가/섹터 TOP10 백엔드 엔진
- `data/watchlist.json` : 기본 관심종목 5종 및 요구수익률(`8.5%`)
- `data/valuation_data.json` : 로컬 정적 적정주가 스냅샷 (오프라인/CORS 환경 폴백 겸용)
- `manifest.json` / `sw.js` / `icon.svg` : 오프라인 캐시 및 홈 화면 설치 지원 PWA 구성

## 실행 방법
```bash
# 1) (선택) 최신 적정주가 스냅샷 갱신
python scripts/valuation_engine.py --watchlist data/watchlist.json --skip-scan --out data/valuation_data.json

# 2) 로컬 웹 서버 실행
python -m http.server 8080
```
브라우저에서 `http://localhost:8080` 접속.
