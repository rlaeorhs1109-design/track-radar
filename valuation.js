(() => {
  'use strict';

  /**
   * 추적 레이더(Track Radar) 전용 3대 적정주가 계산 엔진 (valuation.js)
   * - migration_to_track_radar/README_MIGRATION.md & valuation_ui_snippet.js 공식 100% 이식
   * - S-RIM / 목표 PER / PBR-ROE 3대 모델, 괴리율(upside_pct), 등급, smart_score
   * - 브라우저 CORS 실패/오프라인 상황에서도 예외 없이 로컬 스냅샷 및 폴백 수식으로 안전 동작
   */

  const STORAGE_KEYS = {
    WATCHLIST: 'trackradar_watchlist_v1',
    SAVED_CALCS: 'trackradar_saved_valuations_v1',
    LEGACY_WL: 'flowradar_watchlist_v28'
  };

  const DEFAULT_REQ_RETURN_PCT = 8.5;
  const DEFAULT_WEIGHTS = [0.45, 0.35, 0.20];

  const DEFAULT_WATCHLIST = [
    { ticker: '353200', name: '대덕전자', target_per: 'auto', sector: 'PCB/AI기판' },
    { ticker: '003670', name: '포스코퓨처엠', target_per: 'auto', sector: '배터리소재' },
    { ticker: '005930', name: '삼성전자', target_per: 'auto', sector: '반도체' },
    { ticker: '000660', name: 'SK하이닉스', target_per: 'auto', sector: 'AI메모리' },
    { ticker: '005380', name: '현대차', target_per: 'auto', sector: '자동차' }
  ];

  const KNOWN_STOCKS = {
    '삼성전자': { ticker: '005930', sector: '반도체', aiPer: 13.5 },
    'SK하이닉스': { ticker: '000660', sector: 'AI메모리', aiPer: 11.5 },
    '대덕전자': { ticker: '353200', sector: 'PCB/AI기판', aiPer: 14.5 },
    '포스코퓨처엠': { ticker: '003670', sector: '배터리소재', aiPer: 18.0 },
    'POSCO홀딩스': { ticker: '005490', sector: '철강/2차전지', aiPer: 8.5 },
    'LG에너지솔루션': { ticker: '373220', sector: '2차전지', aiPer: 22.0 },
    '현대차': { ticker: '005380', sector: '자동차', aiPer: 6.5 },
    '기아': { ticker: '000270', sector: '자동차', aiPer: 6.0 },
    'NAVER': { ticker: '035420', sector: '플랫폼/AI', aiPer: 18.0 },
    '카카오': { ticker: '035720', sector: '플랫폼', aiPer: 20.0 },
    'KB금융': { ticker: '105560', sector: '금융/밸류업', aiPer: 7.5 },
    '신한지주': { ticker: '055550', sector: '금융/밸류업', aiPer: 7.0 },
    '하나금융지주': { ticker: '086790', sector: '금융/밸류업', aiPer: 6.5 },
    '한화에어로스페이스': { ticker: '012450', sector: '방산/우주', aiPer: 17.5 },
    '현대로템': { ticker: '064350', sector: '방산/철도', aiPer: 16.0 },
    'HD현대일렉트릭': { ticker: '267260', sector: '전력기기', aiPer: 18.5 },
    'LS ELECTRIC': { ticker: '010120', sector: '전력기기', aiPer: 14.0 },
    '효성중공업': { ticker: '298040', sector: '전력기기', aiPer: 15.0 },
    '삼성바이오로직스': { ticker: '207940', sector: '바이오/CDMO', aiPer: 26.0 },
    '셀트리온': { ticker: '068270', sector: '바이오', aiPer: 20.0 },
    '두산에너빌리티': { ticker: '034020', sector: '원전/에너지', aiPer: 18.0 },
    '알테오젠': { ticker: '196170', sector: '바이오', aiPer: 28.0 },
    '이수페타시스': { ticker: '007660', sector: 'AI기판', aiPer: 17.0 },
    '파두': { ticker: '440110', sector: 'SSD컨트롤러', aiPer: 16.0 },
    '리노공업': { ticker: '058470', sector: '반도체소부장', aiPer: 18.0 },
    '한미반도체': { ticker: '042700', sector: 'HBM장비', aiPer: 20.0 },
    'LIG넥스원': { ticker: '079550', sector: '방산/유도무기', aiPer: 17.0 },
    '한국항공우주': { ticker: '047810', sector: '방산/항공우주', aiPer: 16.5 }
  };

  // 드라이버 대장주·파생주 오프라인/초기 스냅샷 보조 프로파일 (valuation_data.json에 있으면 우선 반영)
  const BUILTIN_DRIVER_PROFILES = {
    '267260': { ticker: '267260', name: 'HD현대일렉트릭', sector: '전력기기', price: 382000, chg_pct: 1.86, eps: 16800, bps: 51200, per: 22.7, pbr: 7.46, div: 0.7, roe: 32.8, target_per: 25.0, best_model: '목표 PER', model_backtest_hit: 71.2 },
    '298040': { ticker: '298040', name: '효성중공업', sector: '전력기기', price: 448000, chg_pct: 1.35, eps: 24500, bps: 168000, per: 18.3, pbr: 2.67, div: 0.9, roe: 14.6, target_per: 21.0, best_model: 'S-RIM', model_backtest_hit: 66.5 },
    '010120': { ticker: '010120', name: 'LS ELECTRIC', sector: '전력기기', price: 174500, chg_pct: 0.92, eps: 10200, bps: 66500, per: 17.1, pbr: 2.62, div: 1.5, roe: 15.3, target_per: 18.5, best_model: 'S-RIM', model_backtest_hit: 64.0 },
    '034020': { ticker: '034020', name: '두산에너빌리티', sector: '원전/에너지', price: 21800, chg_pct: 1.16, eps: 780, bps: 12100, per: 27.9, pbr: 1.80, div: 0.0, roe: 6.4, target_per: 22.0, best_model: 'PBR-ROE', model_backtest_hit: 58.0 },
    '012450': { ticker: '012450', name: '한화에어로스페이스', sector: '방산/우주', price: 368000, chg_pct: 2.08, eps: 19200, bps: 96500, per: 19.2, pbr: 3.81, div: 0.6, roe: 19.9, target_per: 22.5, best_model: '목표 PER', model_backtest_hit: 72.4 },
    '064350': { ticker: '064350', name: '현대로템', sector: '방산/철도', price: 61500, chg_pct: 1.65, eps: 3550, bps: 18900, per: 17.3, pbr: 3.25, div: 0.5, roe: 18.8, target_per: 20.0, best_model: '목표 PER', model_backtest_hit: 68.8 },
    '079550': { ticker: '079550', name: 'LIG넥스원', sector: '방산/유도무기', price: 234000, chg_pct: 1.12, eps: 12400, bps: 58500, per: 18.9, pbr: 4.00, div: 0.9, roe: 21.2, target_per: 21.5, best_model: '목표 PER', model_backtest_hit: 67.5 },
    '047810': { ticker: '047810', name: '한국항공우주', sector: '방산/항공우주', price: 58900, chg_pct: 0.68, eps: 3150, bps: 21400, per: 18.7, pbr: 2.75, div: 1.0, roe: 14.7, target_per: 20.5, best_model: 'S-RIM', model_backtest_hit: 63.2 },
    '042700': { ticker: '042700', name: '한미반도체', sector: 'HBM장비', price: 112500, chg_pct: 2.45, eps: 4250, bps: 11200, per: 26.5, pbr: 10.04, div: 0.6, roe: 32.0, target_per: 30.0, best_model: '목표 PER', model_backtest_hit: 69.0 },
    '007660': { ticker: '007660', name: '이수페타시스', sector: 'AI기판', price: 42800, chg_pct: 1.90, eps: 1920, bps: 6950, per: 22.3, pbr: 6.16, div: 0.5, roe: 27.6, target_per: 25.0, best_model: '목표 PER', model_backtest_hit: 67.2 },
    '058470': { ticker: '058470', name: '리노공업', sector: '반도체소부장', price: 214000, chg_pct: 1.18, eps: 9600, bps: 44800, per: 22.3, pbr: 4.78, div: 1.5, roe: 21.4, target_per: 24.5, best_model: 'S-RIM', model_backtest_hit: 68.4 },
    '105560': { ticker: '105560', name: 'KB금융', sector: '금융/밸류업', price: 91200, chg_pct: 0.88, eps: 13100, bps: 148500, per: 6.96, pbr: 0.61, div: 3.8, roe: 8.8, target_per: 8.2, best_model: 'PBR-ROE', model_backtest_hit: 66.0 },
    '000270': { ticker: '000270', name: '기아', sector: '자동차', price: 102500, chg_pct: 0.49, eps: 24100, bps: 138000, per: 4.25, pbr: 0.74, div: 5.4, roe: 17.5, target_per: 6.0, best_model: 'S-RIM', model_backtest_hit: 65.2 },
    '055550': { ticker: '055550', name: '신한지주', sector: '금융/밸류업', price: 54800, chg_pct: 0.55, eps: 9100, bps: 108500, per: 6.02, pbr: 0.51, div: 4.1, roe: 8.4, target_per: 7.4, best_model: 'PBR-ROE', model_backtest_hit: 64.5 },
    '086790': { ticker: '086790', name: '하나금융지주', sector: '금융/밸류업', price: 62300, chg_pct: 0.64, eps: 12200, bps: 142000, per: 5.11, pbr: 0.44, div: 5.2, roe: 8.6, target_per: 6.8, best_model: 'PBR-ROE', model_backtest_hit: 64.8 },
    '207940': { ticker: '207940', name: '삼성바이오로직스', sector: '바이오/CDMO', price: 985000, chg_pct: 0.72, eps: 18900, bps: 162000, per: 52.1, pbr: 6.08, div: 0.0, roe: 11.7, target_per: 56.0, best_model: '목표 PER', model_backtest_hit: 62.5 },
    '196170': { ticker: '196170', name: '알테오젠', sector: '바이오', price: 336000, chg_pct: 1.20, eps: 4200, bps: 11800, per: 80.0, pbr: 28.4, div: 0.0, roe: 26.0, target_per: 75.0, best_model: '목표 PER', model_backtest_hit: 60.0 },
    '068270': { ticker: '068270', name: '셀트리온', sector: '바이오', price: 186500, chg_pct: 0.54, eps: 4850, bps: 78200, per: 38.5, pbr: 2.38, div: 0.5, roe: 6.2, target_per: 36.0, best_model: 'PBR-ROE', model_backtest_hit: 61.0 },
    '035420': { ticker: '035420', name: 'NAVER', sector: '플랫폼/AI', price: 204500, chg_pct: 0.98, eps: 11400, bps: 164000, per: 17.9, pbr: 1.25, div: 0.7, roe: 7.0, target_per: 20.5, best_model: 'S-RIM', model_backtest_hit: 62.0 },
    '373220': { ticker: '373220', name: 'LG에너지솔루션', sector: '2차전지', price: 378000, chg_pct: -0.66, eps: 4100, bps: 94500, per: 92.2, pbr: 4.00, div: 0.0, roe: 4.3, target_per: 35.0, best_model: 'PBR-ROE', model_backtest_hit: 56.5 },
    '005490': { ticker: '005490', name: 'POSCO홀딩스', sector: '철강/2차전지', price: 298000, chg_pct: -0.50, eps: 22800, bps: 695000, per: 13.1, pbr: 0.43, div: 3.3, roe: 3.3, target_per: 11.5, best_model: 'PBR-ROE', model_backtest_hit: 58.2 }
  };

  const BUILTIN_DRIVER_MAP = {
    schema_version: 'track-radar-driver-map/1.0',
    updated_at: '내장 기준 맵',
    drivers: [
      {
        driver_id: 'ai_memory_hbm',
        name: 'AI 메모리 · HBM 슈퍼사이클',
        sector_key: 'semi',
        summary: '글로벌 하이퍼스케일러 AI 서버 투자 확대에 따른 HBM·패키징·AI 기판 연쇄 수혜',
        leaders: [
          { ticker: '000660', name: 'SK하이닉스', role: 'HBM 글로벌 1위 대장주' },
          { ticker: '005930', name: '삼성전자', role: '메모리·파운드리 종합 대장주' }
        ],
        derivatives: [
          { ticker: '353200', name: '대덕전자', role: 'FC-BGA · AI 패키지기판', beta_tag: '핵심 소부장', lag_days: '1~3일' },
          { ticker: '042700', name: '한미반도체', role: 'HBM TC본더 핵심장비', beta_tag: '핵심 소부장', lag_days: '0~2일' },
          { ticker: '007660', name: '이수페타시스', role: 'AI 가속기 초다층 MLB', beta_tag: '밸류체인', lag_days: '1~3일' },
          { ticker: '058470', name: '리노공업', role: 'AI 칩 테스트 소켓', beta_tag: '밸류체인', lag_days: '2~5일' }
        ]
      },
      {
        driver_id: 'power_grid_ai',
        name: 'AI 데이터센터 전력망 · 변압기',
        sector_key: 'ind',
        summary: '북미 노후 전력망 교체 + AI 데이터센터 전력 수요 급증에 따른 초고압 변압기·전선·원전 수주',
        leaders: [
          { ticker: '267260', name: 'HD현대일렉트릭', role: '초고압 변압기 대장주' },
          { ticker: '298040', name: '효성중공업', role: '전력기기·차단기 선도주' }
        ],
        derivatives: [
          { ticker: '010120', name: 'LS ELECTRIC', role: '배전반 · 데이터센터 전력', beta_tag: '핵심 동조', lag_days: '1~2일' },
          { ticker: '034020', name: '두산에너빌리티', role: 'SMR · 가스터빈 발전', beta_tag: '밸류체인', lag_days: '2~5일' }
        ]
      },
      {
        driver_id: 'defense_export',
        name: 'K-방산 · 지상/항공 수출 랠리',
        sector_key: 'ind',
        summary: '유럽·중동 방위비 증액과 대규모 무기체계 수출 잔고 기반 이익 가시성 확대',
        leaders: [
          { ticker: '012450', name: '한화에어로스페이스', role: '방산·엔진 대표 대장주' },
          { ticker: '064350', name: '현대로템', role: 'K2 전차 수출 주도주' }
        ],
        derivatives: [
          { ticker: '079550', name: 'LIG넥스원', role: '유도무기 · 방공체계', beta_tag: '핵심 동조', lag_days: '1~3일' },
          { ticker: '047810', name: '한국항공우주', role: '전투기 · 항공우주 기체', beta_tag: '후발 동조', lag_days: '2~5일' }
        ]
      },
      {
        driver_id: 'valueup_auto_fin',
        name: '밸류업 · 주주환원 (자동차·금융)',
        sector_key: 'fin',
        summary: '저PBR 해소, 자사주 매입·소각 및 고배당 기조에 따른 멀티플 리레이팅',
        leaders: [
          { ticker: '105560', name: 'KB금융', role: '금융 밸류업 대표 대장주' },
          { ticker: '005380', name: '현대차', role: '완성차·주주환원 대장주' }
        ],
        derivatives: [
          { ticker: '000270', name: '기아', role: '고수익 완성차 · 고배당', beta_tag: '핵심 동조', lag_days: '0~2일' },
          { ticker: '055550', name: '신한지주', role: '대형 금융지주 밸류업', beta_tag: '밸류체인', lag_days: '1~3일' },
          { ticker: '086790', name: '하나금융지주', role: '저PBR 금융 리레이팅', beta_tag: '후발 동조', lag_days: '1~4일' }
        ]
      },
      {
        driver_id: 'bio_cdmo_platform',
        name: '바이오 CDMO · 플랫폼 기술수출',
        sector_key: 'bio',
        summary: '금리 안정 구간에서 글로벌 빅파마 위탁생산(CDMO) 수주 및 플랫폼 라이선스 아웃 모멘텀',
        leaders: [
          { ticker: '207940', name: '삼성바이오로직스', role: '글로벌 CDMO 대장주' },
          { ticker: '196170', name: '알테오젠', role: 'SC제형 플랫폼 대장주' }
        ],
        derivatives: [
          { ticker: '068270', name: '셀트리온', role: '바이오시밀러 · 직판 확대', beta_tag: '핵심 동조', lag_days: '1~3일' },
          { ticker: '035420', name: 'NAVER', role: '국내 AI 플랫폼 성장주', beta_tag: '성장 동조', lag_days: '2~5일' }
        ]
      },
      {
        driver_id: 'battery_rebound',
        name: '2차전지 · 양극재/소재 바닥 탈출',
        sector_key: 'battery',
        summary: '메탈가 안정 및 ESS 수요 확대에 따른 배터리 셀·소재 실적 턴어라운드 점검',
        leaders: [
          { ticker: '373220', name: 'LG에너지솔루션', role: '글로벌 배터리 셀 대장주' },
          { ticker: '005490', name: 'POSCO홀딩스', role: '리튬·철강 소재 대장주' }
        ],
        derivatives: [
          { ticker: '003670', name: '포스코퓨처엠', role: '양극재 · 음극재 핵심소재', beta_tag: '밸류체인', lag_days: '1~2일' }
        ]
      }
    ]
  };

  const BUILTIN_DRIVER_SIGNALS = {
    schema_version: 'track-radar-driver-signals/1.2',
    updated_at: '내장 기준 신호',
    source: 'builtin-fallback',
    confidence_threshold: 65,
    signals: [
      { driver_id: 'ai_memory_hbm', strength: 91, driver_confidence: 88, derivative_match_status: 'AUTO_MATCHED', regime: 'STRONG', momentum_5d: 4.6, foreign_flow_dir: 'INFLOW', inst_flow_dir: 'INFLOW', flow_summary: '외인 순매수 · 기관 순매수 (5일 평균 +4.6%)', catalyst: 'AI 서버 CAPEX 상향 및 HBM 공급 타이트 지속' },
      { driver_id: 'power_grid_ai', strength: 84, driver_confidence: 82, derivative_match_status: 'AUTO_MATCHED', regime: 'STRONG', momentum_5d: 3.1, foreign_flow_dir: 'INFLOW', inst_flow_dir: 'INFLOW', flow_summary: '외인 순매수 · 기관 순매수 (5일 평균 +3.1%)', catalyst: '북미 초고압 변압기 장기 수주 잔고 확대' },
      { driver_id: 'defense_export', strength: 80, driver_confidence: 79, derivative_match_status: 'AUTO_MATCHED', regime: 'STRONG', momentum_5d: 2.4, foreign_flow_dir: 'INFLOW', inst_flow_dir: 'MIXED', flow_summary: '외인 순매수 · 기관 혼조 (5일 평균 +2.4%)', catalyst: '유럽·중동 지상/유도무기 후속 수출 가시성' },
      { driver_id: 'valueup_auto_fin', strength: 72, driver_confidence: 70, derivative_match_status: 'AUTO_MATCHED', regime: 'NEUTRAL', momentum_5d: 1.1, foreign_flow_dir: 'MIXED', inst_flow_dir: 'INFLOW', flow_summary: '외인 혼조 · 기관 순매수 (5일 평균 +1.1%)', catalyst: '자사주·배당 주주환원 기조 속 선별 접근' },
      { driver_id: 'bio_cdmo_platform', strength: 66, driver_confidence: 60, derivative_match_status: 'NEEDS_CHECK', regime: 'NEUTRAL', momentum_5d: 0.8, foreign_flow_dir: 'MIXED', inst_flow_dir: 'MIXED', flow_summary: '외인 혼조 · 기관 혼조 (5일 평균 +0.8%)', catalyst: '대형 CDMO 수주 안정 — 신뢰도 65 미만(파생주 확인필요)' },
      { driver_id: 'battery_rebound', strength: 42, driver_confidence: 44, derivative_match_status: 'NEEDS_CHECK', regime: 'WEAK', momentum_5d: -1.9, foreign_flow_dir: 'OUTFLOW', inst_flow_dir: 'OUTFLOW', flow_summary: '외인 순매도 · 기관 순매도 (5일 평균 -1.9%)', catalyst: '단기 전기차 수요·실적 추정치 회복 지연(파생주 확인필요)' }
    ]
  };

  const DRIVER_CONFIDENCE_THRESHOLD = 65;

  const SECTOR_BENCHMARKS = {
    semi: { label: '반도체·IT·기판', per: 16.0, pbr: 2.4 },
    battery: { label: '2차전지·소재', per: 24.0, pbr: 2.5 },
    ind: { label: '방산·전력·자동차', per: 14.0, pbr: 1.8 },
    fin: { label: '금융·지주·배당', per: 7.0, pbr: 0.65 },
    bio: { label: '바이오·플랫폼', per: 28.0, pbr: 3.5 }
  };

  const KR_FALLBACK_META = {
    1: { tier: 1, code: 'KR_1_CONSENSUS', shortLabel: 'KR 1단계·컨센서스', desc: '실시간 시세·컨센서스 재무 직접 반영', pillClass: 'pill-green' },
    2: { tier: 2, code: 'KR_2_SNAPSHOT', shortLabel: 'KR 2단계·3년스냅샷', desc: '로컬 3년 AI 백테스트 스냅샷 반영', pillClass: 'pill-blue' },
    3: { tier: 3, code: 'KR_3_FALLBACK', shortLabel: 'KR 3단계·재무폴백', desc: '오프라인/직전 스냅샷 추정 재무 폴백', pillClass: 'pill-amber' }
  };

  const KR_FALLBACK_CODE_TO_NUM = {
    KR_1_CONSENSUS: 1,
    KR_2_SNAPSHOT: 2,
    KR_3_FALLBACK: 3
  };

  // 오프라인/CORS 환경에서도 기본 5종목이 즉시 계산되도록 보장하는 내장 기준 스냅샷
  const BUILTIN_SNAPSHOT_STOCKS = [
    {
      ticker: '005930', name: '삼성전자', sector: '반도체', price: 177900, chg_pct: 2.24,
      eps: 31809, bps: 92903, per: 5.6, pbr: 1.92, div: 3.4, roe: 34.2,
      target_per: 13.9, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 50, per: 15, pbr: 35 }, best_model: 'S-RIM', model_backtest_hit: 58.7,
      ai_val_reason: "최근 3년 백테스트 기준 'S-RIM' 설명력이 가장 높아 가중치(S-RIM 50% · PER 15% · PBR 35%)를 적용했습니다."
    },
    {
      ticker: '000660', name: 'SK하이닉스', sector: 'AI메모리', price: 1222000, chg_pct: 3.91,
      eps: 261625, bps: 433826, per: 4.67, pbr: 2.82, div: 1.92, roe: 60.3,
      target_per: 7.0, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 60, per: 25, pbr: 15 }, best_model: 'S-RIM', model_backtest_hit: 69.4,
      ai_val_reason: "최근 3년 백테스트 기준 'S-RIM' 설명력이 가장 높아 가중치(S-RIM 60% · PER 25% · PBR 15%)를 적용했습니다."
    },
    {
      ticker: '353200', name: '대덕전자', sector: 'PCB/AI기판', price: 85300, chg_pct: 1.67,
      eps: 3556, bps: 19955, per: 23.96, pbr: 4.27, div: 0.6, roe: 17.8,
      target_per: 39.8, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 25, per: 60, pbr: 15 }, best_model: '목표 PER', model_backtest_hit: 70.5,
      ai_val_reason: "최근 3년 백테스트 기준 '목표 PER' 설명력이 가장 높아 가중치(S-RIM 25% · PER 60% · PBR 15%)를 적용했습니다."
    },
    {
      ticker: '005380', name: '현대차', sector: '자동차', price: 264000, chg_pct: -0.75,
      eps: 28621, bps: 443872, per: 9.22, pbr: 0.59, div: 3.76, roe: 6.5,
      target_per: 5.4, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 35, per: 50, pbr: 15 }, best_model: '목표 PER', model_backtest_hit: 58.5,
      ai_val_reason: "최근 3년 백테스트 기준 '목표 PER' 설명력이 가장 높아 가중치(S-RIM 35% · PER 50% · PBR 15%)를 적용했습니다."
    },
    {
      ticker: '003670', name: '포스코퓨처엠', sector: '배터리소재', price: 183900, chg_pct: -0.92,
      eps: 503, bps: 44777, per: 365.21, pbr: 4.1, div: 0.14, roe: 1.1,
      target_per: 12.0, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 45, per: 35, pbr: 20 }, best_model: 'S-RIM', model_backtest_hit: 57.6,
      ai_val_reason: "최근 3년 백테스트 기준 'S-RIM' 설명력이 가장 높아 가중치(S-RIM 45% · PER 35% · PBR 20%)를 적용했습니다."
    }
  ];

  function toNum(v, fallback = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function clamp(val, minVal, maxVal) {
    return Math.max(minVal, Math.min(maxVal, val));
  }

  function padTicker(ticker) {
    const raw = String(ticker || '').trim();
    if (!raw) return '';
    return /^\d+$/.test(raw) ? raw.padStart(6, '0') : raw.toUpperCase();
  }

  function classifySectorKey(name = '', sectorText = '') {
    const txt = `${name} ${sectorText}`.toLowerCase();
    if (/반도체|하이닉스|삼성전자|기판|pcb|소부장|한미반도체|리노공업|이수페타시스|파두|대덕전자|hbm|메모리/.test(txt)) return 'semi';
    if (/배터리|2차전지|양극재|음극재|전해액|에코프로|포스코퓨처엠|lg에너지솔루션|엘앤에프|리튬|소재/.test(txt)) return 'battery';
    if (/방산|전력|변압기|전선|원전|자동차|기아|현대차|한화에어로|현대로템|electric|일렉트릭|중공업|에너빌리티|조선|항공우주|넥스원/.test(txt)) return 'ind';
    if (/금융|은행|증권|보험|지주|kb금융|신한|하나금융|밸류업/.test(txt)) return 'fin';
    return 'bio';
  }

  /**
   * (1-A) 업종·이익변동성 기반 3대 모델 적응형 가중치 [S-RIM, PER, PBR-ROE]
   */
  function resolveAdaptiveWeights(sectorText = '', earningsVolatility = 'MED', oneOffFlag = false) {
    const sk = classifySectorKey('', sectorText);
    let w = [0.45, 0.35, 0.20];
    if (sk === 'fin') w = [0.30, 0.25, 0.45];
    else if (sk === 'semi' || sk === 'bio') w = [0.35, 0.45, 0.20];
    else if (sk === 'battery' || sk === 'ind') w = [0.45, 0.25, 0.30];

    const vol = String(earningsVolatility || 'MED').toUpperCase();
    if (vol === 'HIGH' || oneOffFlag) {
      const shift = Math.min(w[1] - 0.10, oneOffFlag ? 0.18 : 0.12);
      if (shift > 0) {
        w = [w[0] + shift * 0.55, w[1] - shift, w[2] + shift * 0.45];
      }
    }
    const sum = w[0] + w[1] + w[2];
    return w.map((v) => Number((v / sum).toFixed(4)));
  }

  /**
   * README_MIGRATION.md 핵심 3대 적정주가 수식 + 적정주가 레인지(low/mid/high), 일회성 손익 방어, bias_factor
   */
  function computeFairPriceClient(
    price,
    eps,
    bps,
    roePct,
    targetPer,
    reqPct = DEFAULT_REQ_RETURN_PCT,
    weights = DEFAULT_WEIGHTS,
    options = null
  ) {
    const opts = options && typeof options === 'object' ? options : {};
    const p = Math.max(0, toNum(price, 0));
    const e = toNum(eps, 0);
    const b = Math.max(0, toNum(bps, 0));
    const tPer = Math.max(0, toNum(targetPer, 12));
    const r = Math.max(4.0, toNum(reqPct, DEFAULT_REQ_RETURN_PCT)) / 100;
    const biasFactor = Number(clamp(toNum(opts.biasFactor ?? opts.bias_factor, 1.0), 0.75, 1.25).toFixed(3));

    // ROE 미입력/NaN 시 (EPS/BPS)*100 자동 산출 및 -20%~35% 클램핑 (README 2-1)
    let resolvedRoePct = Number(roePct);
    if (!Number.isFinite(resolvedRoePct)) {
      resolvedRoePct = b > 0 ? clamp((e / b) * 100, -20, 35) : 8.0;
    }
    const roe = resolvedRoePct / 100;
    const w = 0.8;

    // 1. S-RIM 모델
    let srim = 0;
    if (b > 0) {
      const s1 = roe > r ? b + b * ((roe - r) / r) : b * (1 + (roe - r) / (r * 1.5));
      const s2 = b + b * (((roe - r) * w) / (1 + r - w));
      srim = Math.max(b * 0.45, (s1 + s2) / 2);
    }

    // 2. 목표 PER 모델 (적자 시 0 -> 가중 평균 제외)
    let perVal = e > 0 && tPer > 0 ? e * tPer : 0;

    // 3. PBR-ROE 모델
    const fairPbr = roe > 0 ? clamp(roe / r, 0.5, 3.5) : 0.7;
    const pbrVal = b > 0 ? b * fairPbr : 0;

    // 일회성 손익 방어 탐지 (options.oneOffDefense 활성화 또는 명시적 플래그)
    const curPbr = b > 0 && p > 0 ? p / b : 0;
    const curPer = e > 0 && p > 0 ? p / e : 0;
    let oneOffFlag = Boolean(opts.oneOffProfitFlag || opts.one_off_profit_flag);
    let oneOffReason = oneOffFlag ? '사용자/데이터 일회성 손익 방어 지정' : '';

    if (!oneOffFlag && opts.oneOffDefense) {
      if (resolvedRoePct > 35 && curPbr > 0 && curPbr < 1.2) {
        oneOffFlag = true;
        oneOffReason = '초고ROE 대비 저PBR(일회성 이익 의심) → PER 기여 축소';
      } else if (curPer > 0 && curPer < 3.5 && b > 0 && (e / b) > 0.35) {
        oneOffFlag = true;
        oneOffReason = '극저PER·급증EPS(일회성 이익 의심) → 자산가치 비중 확대';
      } else if (perVal > 0 && srim > 0 && perVal > srim * 2.4 && resolvedRoePct < 25) {
        oneOffFlag = true;
        oneOffReason = '목표PER 괴리 과다(S-RIM 2.4배 초과) → 보수적 상한 방어';
      }
    }

    if (oneOffFlag && perVal > 0 && (srim > 0 || pbrVal > 0)) {
      const assetAnchor = Math.max(srim, pbrVal);
      if (assetAnchor > 0) {
        perVal = Math.min(perVal, assetAnchor * 1.6);
      }
    }

    // 4. 업종/변동성 기반 가중치 또는 전달 가중치 적용
    const useAdaptive = Boolean(opts.adaptiveWeights) && !opts.preserveExactWeights;
    const earningsVol = opts.earningsVolatility || (resolvedRoePct > 30 || resolvedRoePct < 3 ? 'HIGH' : 'MED');
    let safeWeights = Array.isArray(weights) && weights.length === 3
      ? weights
      : resolveAdaptiveWeights(opts.sector || '', earningsVol, oneOffFlag);
    if (useAdaptive) {
      safeWeights = resolveAdaptiveWeights(opts.sector || '', earningsVol, oneOffFlag);
    } else if (oneOffFlag) {
      const shift = Math.min(safeWeights[1] * 0.4, 0.18);
      safeWeights = [safeWeights[0] + shift * 0.55, safeWeights[1] - shift, safeWeights[2] + shift * 0.45];
    }

    const [wS, wP, wB] = safeWeights;
    const pairs = [];
    if (srim > 0) pairs.push([srim, toNum(wS, 0.45)]);
    if (perVal > 0) pairs.push([perVal, toNum(wP, 0.35)]);
    if (pbrVal > 0) pairs.push([pbrVal, toNum(wB, 0.20)]);

    const wSum = pairs.reduce((acc, item) => acc + item[1], 0);
    const rawFairUnbiased = pairs.length && wSum > 0
      ? pairs.reduce((acc, item) => acc + item[0] * item[1], 0) / wSum
      : p;
    const rawFair = rawFairUnbiased * biasFactor;

    const fair = Math.max(0, Math.round(rawFair / 10) * 10);
    const upside = p > 0 ? Number((((fair / p) - 1) * 100).toFixed(1)) : 0;

    // 적정주가 레인지(low / mid / high)
    const biasedModels = [srim, perVal, pbrVal].filter((v) => v > 0).map((v) => v * biasFactor);
    const rawLow = biasedModels.length >= 2
      ? Math.min(rawFair * 0.92, Math.min(...biasedModels))
      : rawFair * 0.88;
    const rawHigh = biasedModels.length >= 2
      ? Math.max(rawFair * 1.08, Math.max(...biasedModels))
      : rawFair * 1.12;
    const fairRange = {
      low: Math.max(0, Math.min(fair, Math.round(rawLow / 10) * 10)),
      mid: fair,
      high: Math.max(fair, Math.round(rawHigh / 10) * 10)
    };

    // 5. 등급 및 코멘트 판정 (README 3-5)
    let grade = '적정구간';
    let status = 'WARN';
    let comment = `현재가가 적정주가 밴드(${upside >= 0 ? '+' : ''}${upside}%) 내에 위치합니다.`;
    if (e <= 0) {
      grade = '적자주의';
      status = 'FAIL';
      comment = '최근 순이익(EPS)이 적자 구간입니다. 흑자전환과 BPS 지지를 확인하세요.';
    } else if (upside >= 25) {
      grade = '초저평가';
      status = 'PASS';
      comment = `적정주가 대비 +${upside}% 안전마진이 확보된 구간입니다.`;
    } else if (upside >= 10) {
      grade = '저평가';
      status = 'PASS';
      comment = `적정가치 대비 +${upside}% 상승여력이 확인됩니다.`;
    } else if (upside < -10) {
      grade = '고평가경계';
      status = 'FAIL';
      comment = `현재가가 적정주가 대비 ${Math.abs(upside)}% 할증 거래 중입니다.`;
    }

    return {
      srim_price: srim > 0 ? Math.round((srim * biasFactor) / 10) * 10 : null,
      per_price: perVal > 0 ? Math.round((perVal * biasFactor) / 10) * 10 : null,
      pbr_price: pbrVal > 0 ? Math.round((pbrVal * biasFactor) / 10) * 10 : null,
      fair_price: fair,
      fair_range: fairRange,
      bias_factor: biasFactor,
      one_off_profit_flag: oneOffFlag,
      one_off_reason: oneOffReason,
      weights_used_pct: {
        srim: Math.round((wS / (wS + wP + wB)) * 100),
        per: Math.round((wP / (wS + wP + wB)) * 100),
        pbr: Math.round((wB / (wS + wP + wB)) * 100)
      },
      upside_pct: upside,
      roe_used: Number(resolvedRoePct.toFixed(1)),
      grade,
      status,
      comment
    };
  }

  /**
   * README 3-6 섹터 TOP 10 smart_score (5~99점)
   */
  function computeSmartScore(upsidePct, roePct, hitRate = 60) {
    const raw = 35
      + clamp(toNum(upsidePct, 0) * 0.85, -30, 60)
      + clamp((toNum(roePct, 8) - 8) * 0.9, -10, 20)
      + clamp((toNum(hitRate, 60) - 60) * 0.8, 0, 20);
    return Math.round(clamp(raw, 5, 99));
  }

  /**
   * (1) 하드 필터: 감사거절·자본잠식·상폐기준 종목 원천 배제
   */
  function evaluateHardFilter(stock) {
    const s = stock || {};
    const reasons = [];
    let auditOk = true;
    let capitalOk = true;
    let delistOk = true;

    const opinion = String(s.audit_opinion || '').trim().toUpperCase();
    const badAuditTokens = ['거절', '의견거절', '부적정', '한정', 'DISCLAIMER', 'ADVERSE', 'QUALIFIED'];
    if (
      s.audit_risk === true ||
      s.is_managed === true ||
      s.trading_halt === true ||
      badAuditTokens.some((tok) => opinion.includes(tok))
    ) {
      auditOk = false;
      reasons.push(s.is_managed ? '관리종목/감사의견 리스크' : '감사거절·한정의견 배제');
    }

    const bps = s.bps !== undefined && s.bps !== null && s.bps !== '' ? Number(s.bps) : NaN;
    const impairPct = Number(s.capital_impairment_pct);
    if ((Number.isFinite(bps) && bps <= 0) || (Number.isFinite(impairPct) && impairPct >= 50) || s.capital_impaired === true) {
      capitalOk = false;
      reasons.push(
        Number.isFinite(impairPct) && impairPct >= 50
          ? `자본잠식(${impairPct.toFixed(0)}%)`
          : '자본잠식(BPS ≤ 0)'
      );
    }

    const price = Number(s.price);
    const market = String(s.market || '').toUpperCase();
    const capEok = Number(s.market_cap_eok ?? s.cap_억 ?? s.cap_eok);
    const capFloor = market === 'KOSDAQ' ? 150 : 200; // KRX 강화 상폐 시총 기준(코스피 200억 / 코스닥 150억)
    const lossYears = Number(s.consecutive_loss_years);
    const nameStr = String(s.name || '');

    if (
      s.delist_risk === true ||
      (Number.isFinite(price) && price > 0 && price < 1000) ||
      (Number.isFinite(capEok) && capEok > 0 && capEok < capFloor) ||
      (Number.isFinite(lossYears) && lossYears >= 4) ||
      /정리매매|상장폐지|투자주의환기/.test(nameStr)
    ) {
      delistOk = false;
      if (Number.isFinite(price) && price > 0 && price < 1000) {
        reasons.push('상폐기준(1,000원 미만 동전주)');
      } else if (Number.isFinite(capEok) && capEok > 0 && capEok < capFloor) {
        reasons.push(`상폐기준(시총 ${Math.round(capEok)}억 < ${capFloor}억)`);
      } else if (Number.isFinite(lossYears) && lossYears >= 4) {
        reasons.push(`상폐기준(${lossYears}년 연속 영업적자)`);
      } else {
        reasons.push('상폐기준(정리매매/환기종목)');
      }
    }

    const passed = auditOk && capitalOk && delistOk;
    return {
      passed,
      excluded: !passed,
      safety_pass: passed,
      exclusion_reasons: reasons,
      reasons,
      checks: {
        audit_ok: auditOk,
        capital_ok: capitalOk,
        delist_ok: delistOk
      },
      badge_label: passed ? '하드필터 통과' : `배제 · ${reasons[0]}`
    };
  }

  /**
   * (3-A) 한국 3단계 폴백 배지 판정
   * - KR_1_CONSENSUS (1): 실시간 시세/컨센서스 재무 직접 확보
   * - KR_2_SNAPSHOT  (2): 로컬 data/valuation_data.json 3년 AI 스냅샷
   * - KR_3_FALLBACK  (3): 내장/오프라인/직전 보존 추정 재무 폴백
   */
  function resolveKrFallbackTier(tierOrMeta) {
    let tier = 3;
    if (typeof tierOrMeta === 'number' && KR_FALLBACK_META[tierOrMeta]) {
      tier = tierOrMeta;
    } else if (typeof tierOrMeta === 'string' && KR_FALLBACK_CODE_TO_NUM[tierOrMeta.trim().toUpperCase()]) {
      tier = KR_FALLBACK_CODE_TO_NUM[tierOrMeta.trim().toUpperCase()];
    } else if (tierOrMeta && typeof tierOrMeta === 'object') {
      const codeHit = KR_FALLBACK_CODE_TO_NUM[String(tierOrMeta.fallback_tier || '').trim().toUpperCase()];
      if (codeHit) {
        tier = codeHit;
      } else if (KR_FALLBACK_META[tierOrMeta.kr_fallback_tier]) {
        tier = tierOrMeta.kr_fallback_tier;
      } else if (tierOrMeta.isLive || tierOrMeta.hasConsensus) {
        tier = 1;
      } else if (tierOrMeta.hasLocalSnapshot) {
        tier = 2;
      } else {
        tier = 3;
      }
    }
    return { ...KR_FALLBACK_META[tier] };
  }

  /**
   * (3-B) 미래체력 (rerating_score, 0~100) 산출
   * 수익성 초과스프레드(35) + 밸류 리레이팅 여력(30) + 업황 드라이버(20) + 모델신뢰/방어력(15)
   */
  function computeReratingScore(stock, driverStrength = 55) {
    const s = stock || {};
    const hf = s.hard_filter || evaluateHardFilter(s);
    const roe = toNum(s.roe, 8);
    const eps = toNum(s.eps, 1);
    const upside = toNum(s.upside_pct, 0);
    const hit = toNum(s.model_backtest_hit, 60);
    const div = toNum(s.div, 0);
    const drv = clamp(toNum(driverStrength, 55), 0, 100);

    // 1) 수익성 체력 (ROE vs 요구수익률 8.5%)
    const roePart = clamp(16 + (roe - DEFAULT_REQ_RETURN_PCT) * 0.95, 0, 35);
    // 2) 밸류 리레이팅 여력 (적자 시 감점)
    const valPart = eps <= 0
      ? clamp(6 + upside * 0.08, 0, 10)
      : clamp(14 + upside * 0.35, 2, 30);
    // 3) 드라이버·업황 가속도
    const drvPart = clamp((drv / 100) * 20, 0, 20);
    // 4) 모델 신뢰도 + 배당 방어력
    const trustPart = clamp(((hit - 45) / 35) * 10 + Math.min(div, 5) * 1.0, 2, 15);

    let score = Math.round(clamp(roePart + valPart + drvPart + trustPart, 0, 99));
    if (hf.excluded) {
      score = Math.min(score, 15);
    }

    let grade = 'B';
    let label = '중립 체력';
    let pillClass = 'pill-amber';
    if (hf.excluded) {
      grade = 'X';
      label = '하드필터 배제';
      pillClass = 'pill-red';
    } else if (score >= 80) {
      grade = 'S';
      label = '강력 리레이팅';
      pillClass = 'pill-green';
    } else if (score >= 65) {
      grade = 'A';
      label = '우수 체력';
      pillClass = 'pill-blue';
    } else if (score < 45) {
      grade = 'C';
      label = '체력 약화';
      pillClass = 'pill-red';
    }

    return {
      score,
      grade,
      label,
      pillClass,
      breakdown: {
        roe: Math.round(roePart),
        valuation: Math.round(valPart),
        driver: Math.round(drvPart),
        trust: Math.round(trustPart)
      }
    };
  }

  /**
   * (2) data/driver_map.json · data/driver_signals.json 로드 (실패 시 내장 폴백)
   */
  async function loadDriverBundle() {
    const [mapJson, sigJson] = await Promise.all([
      fetchJsonSafe(`./data/driver_map.json?t=${Date.now()}`, 3500),
      fetchJsonSafe(`./data/driver_signals.json?t=${Date.now()}`, 3500)
    ]);

    const driverMap = (mapJson && Array.isArray(mapJson.drivers) && mapJson.drivers.length)
      ? mapJson
      : BUILTIN_DRIVER_MAP;
    const driverSignals = (sigJson && Array.isArray(sigJson.signals) && sigJson.signals.length)
      ? sigJson
      : BUILTIN_DRIVER_SIGNALS;

    return {
      driverMap,
      driverSignals,
      updated_at: driverSignals.updated_at || driverMap.updated_at || '',
      stale_fallback: Boolean(driverSignals.stale_fallback),
      stale_reason: driverSignals.stale_reason || '',
      source: (mapJson && sigJson) ? 'local-json' : 'builtin-fallback'
    };
  }

  function buildDriverSignalIndex(driverSignals) {
    const map = new Map();
    const list = Array.isArray(driverSignals?.signals) ? driverSignals.signals : [];
    list.forEach((s) => {
      if (s && s.driver_id) map.set(s.driver_id, s);
    });
    return map;
  }

  function findDriverContextByTicker(ticker, driverMap, driverSignals) {
    const t = padTicker(ticker);
    if (!t) return null;
    const dm = driverMap || BUILTIN_DRIVER_MAP;
    const sigMap = buildDriverSignalIndex(driverSignals || BUILTIN_DRIVER_SIGNALS);

    for (const drv of (dm.drivers || [])) {
      const sig = sigMap.get(drv.driver_id) || { strength: 55, regime: 'NEUTRAL', momentum_5d: 0, foreign_flow_dir: 'MIXED', catalyst: '' };
      const leaderHit = (drv.leaders || []).find((x) => padTicker(x.ticker) === t);
      if (leaderHit) {
        return {
          driver_id: drv.driver_id,
          driver_name: drv.name,
          role_type: 'LEADER',
          role_label: leaderHit.role || '대장주',
          strength: toNum(sig.strength, 55),
          regime: sig.regime || 'NEUTRAL',
          catalyst: sig.catalyst || drv.summary || '',
          derivatives: drv.derivatives || []
        };
      }
      const derivHit = (drv.derivatives || []).find((x) => padTicker(x.ticker) === t);
      if (derivHit) {
        return {
          driver_id: drv.driver_id,
          driver_name: drv.name,
          role_type: 'DERIVATIVE',
          role_label: derivHit.role || '파생주',
          beta_tag: derivHit.beta_tag || '밸류체인',
          lag_days: derivHit.lag_days || '',
          strength: toNum(sig.strength, 55),
          regime: sig.regime || 'NEUTRAL',
          catalyst: sig.catalyst || drv.summary || '',
          leaders: drv.leaders || []
        };
      }
    }
    return null;
  }

  /**
   * (3) 저평가 발굴 고도화: 섹터 대비 할인율 + 미래체력 결합 undervalued_score & VALUE_TRAP_WARN
   */
  function computeUndervaluedMetrics(stock, reratingScoreOverride = null) {
    const s = stock || {};
    const sk = s.sector_key && SECTOR_BENCHMARKS[s.sector_key]
      ? s.sector_key
      : classifySectorKey(s.name || '', s.sector || '');
    const bench = SECTOR_BENCHMARKS[sk] || SECTOR_BENCHMARKS.semi;

    const per = toNum(s.per, 0);
    const pbr = toNum(s.pbr, 0);
    const upside = toNum(s.upside_pct, 0);
    const roe = toNum(s.roe, 8);
    const eps = s.eps !== undefined ? toNum(s.eps, 1) : (per > 0 ? 1 : -1);
    const epsGrowth = s.eps_growth_pct !== undefined ? toNum(s.eps_growth_pct, 0) : 0;
    const reratingScore = reratingScoreOverride !== null
      ? toNum(reratingScoreOverride, 55)
      : toNum(s.rerating_score, computeReratingScore(s, 55).score);

    let sectorDiscountPct = 0;
    if (per > 0 && bench.per > 0) {
      sectorDiscountPct = clamp(((bench.per - per) / bench.per) * 100, -60, 60);
    } else if (pbr > 0 && bench.pbr > 0) {
      sectorDiscountPct = clamp(((bench.pbr - pbr) / bench.pbr) * 100, -60, 60);
    }
    sectorDiscountPct = Number(sectorDiscountPct.toFixed(1));

    const upsidePart = clamp(50 + upside * 0.9, 5, 99);
    const discPart = clamp(50 + sectorDiscountPct * 0.9, 10, 95);
    const rawUndervalued = 0.42 * upsidePart + 0.25 * discPart + 0.33 * reratingScore;

    // 싸기만 하고 실적이 악화되는 가치함정(VALUE_TRAP_WARN) 판정
    const looksCheap = upside >= 5 || sectorDiscountPct >= 15 || (pbr > 0 && pbr < 0.85);
    const earningsWeak = eps <= 0 || roe < 5.0 || epsGrowth <= -15 || reratingScore < 45 || s.earnings_trend === 'DOWN';
    const valueTrapWarn = Boolean(s.value_trap_warn) || (looksCheap && earningsWeak);
    let valueTrapReason = '';
    if (valueTrapWarn) {
      const rs = [];
      if (eps <= 0) rs.push('적자(EPS≤0)');
      if (roe < 5.0) rs.push(`저ROE(${roe}%)`);
      if (epsGrowth <= -15) rs.push(`이익역성장(${epsGrowth}%)`);
      if (reratingScore < 45) rs.push(`미래체력 약화(${reratingScore}점)`);
      valueTrapReason = rs.length ? rs.join(' · ') : '저평가 외형 대비 실적 둔화';
    }

    const undervaluedScore = Math.round(
      clamp(valueTrapWarn ? Math.min(rawUndervalued, 44) : rawUndervalued, 5, 99)
    );

    return {
      sector_key: sk,
      sector_bench_per: bench.per,
      sector_discount_pct: sectorDiscountPct,
      undervalued_score: undervaluedScore,
      value_trap_warn: valueTrapWarn,
      value_trap_reason: valueTrapReason
    };
  }

  /**
   * (2) 대장주 신고가 근접도 및 과열 이격 패널티 산출
   */
  function computeLeaderMomentumMetrics(stock, sig = {}) {
    const price = Math.max(1, toNum(stock.price, 1));
    const high52w = toNum(stock.high_52w, 0);
    const ma20 = toNum(stock.ma20_price, 0);
    const mom5d = toNum(stock.momentum_5d ?? sig.momentum_5d, toNum(stock.chg_pct, 0));

    // 52주 신고가 근접도 (high_52w 미제공 시 5일 모멘텀 기반 안전 추정)
    const high52wRatio = high52w > 0
      ? Number(clamp(price / high52w, 0.35, 1.05).toFixed(3))
      : Number(clamp(0.86 + mom5d * 0.015, 0.65, 0.99).toFixed(3));

    let nearHighBonus = 0;
    if (high52wRatio >= 0.92) nearHighBonus = 8;
    else if (high52wRatio >= 0.85) nearHighBonus = 4;
    else if (high52wRatio < 0.70) nearHighBonus = -4;

    // 20일 이동평균 과열 이격도 (%)
    const disparity20dPct = ma20 > 0
      ? Number((((price / ma20) - 1) * 100).toFixed(1))
      : Number(clamp(mom5d * 2.1 + toNum(stock.chg_pct, 0) * 0.8, -15, 30).toFixed(1));

    let overheatPenalty = 0;
    if (disparity20dPct >= 18) overheatPenalty = 12;
    else if (disparity20dPct >= 12) overheatPenalty = 6;

    return {
      high_52w_ratio: high52wRatio,
      near_high_bonus: nearHighBonus,
      disparity_20d_pct: disparity20dPct,
      overheat_penalty: overheatPenalty,
      momentum_5d: mom5d
    };
  }

  /**
   * (2) 드라이버 시그널 + 3대 적정주가 + 하드 필터 + 미래체력 + 신고가/과열/신뢰도/교체시그널 → 대장주 TOP 3 및 파생주 매칭
   */
  function buildLeaderTop3AndDerivatives(snapshotStocks, driverMap, driverSignals, selectedDriverId = 'ALL') {
    const dm = driverMap || BUILTIN_DRIVER_MAP;
    const ds = driverSignals || BUILTIN_DRIVER_SIGNALS;
    const sigMap = buildDriverSignalIndex(ds);
    const confThreshold = toNum(ds.confidence_threshold ?? dm.confidence_threshold, DRIVER_CONFIDENCE_THRESHOLD);

    const snapMap = new Map();
    (BUILTIN_SNAPSHOT_STOCKS || []).forEach((s) => {
      snapMap.set(padTicker(s.ticker), { ...s, _snapOrigin: 'builtin' });
    });
    Object.values(BUILTIN_DRIVER_PROFILES).forEach((s) => {
      const key = padTicker(s.ticker);
      if (!snapMap.has(key)) snapMap.set(key, { ...s, _snapOrigin: 'builtin' });
    });
    (snapshotStocks || []).forEach((s) => {
      if (!s || !s.ticker) return;
      snapMap.set(padTicker(s.ticker), { ...s, _snapOrigin: s._snapOrigin || 'local-json' });
    });

    const evalCandidate = (entry, drv, sig, driverConfidence, derivMatchStatus) => {
      const t = padTicker(entry.ticker);
      const hit = snapMap.get(t) || null;
      const tier = hit
        ? (hit.kr_fallback_tier || (hit._snapOrigin === 'live' ? 1 : hit._snapOrigin === 'local-json' ? 2 : 3))
        : 3;
      const evaluated = evaluateStockRecord(
        { ticker: t, name: entry.name, target_per: 'auto', kr_fallback_tier: tier },
        hit
      );
      const hardFilter = evaluateHardFilter({ ...hit, ...evaluated });
      const rerating = computeReratingScore({ ...evaluated, hard_filter: hardFilter }, sig.strength);
      const smartScore = computeSmartScore(evaluated.upside_pct, evaluated.roe, evaluated.model_backtest_hit || 60);
      const momMeta = computeLeaderMomentumMetrics({ ...hit, ...evaluated }, sig);
      const leaderScore = hardFilter.excluded
        ? 0
        : Math.round(clamp(
          sig.strength * 0.38
          + rerating.score * 0.32
          + smartScore * 0.22
          + momMeta.near_high_bonus
          - momMeta.overheat_penalty,
          0,
          99
        ));

      return {
        ...evaluated,
        role: entry.role || '',
        beta_tag: entry.beta_tag || '',
        lag_days: entry.lag_days || '',
        driver_id: drv.driver_id,
        driver_name: drv.name,
        driver_strength: toNum(sig.strength, 55),
        driver_confidence: driverConfidence,
        confidence_threshold: confThreshold,
        derivative_match_status: derivMatchStatus,
        driver_regime: sig.regime || 'NEUTRAL',
        driver_momentum_5d: toNum(sig.momentum_5d, 0),
        driver_foreign_flow: sig.foreign_flow_dir || 'MIXED',
        driver_inst_flow: sig.inst_flow_dir || 'MIXED',
        driver_flow_summary: sig.flow_summary || '',
        driver_evidence: sig.evidence || '',
        driver_catalyst: sig.catalyst || drv.summary || '',
        high_52w_ratio: momMeta.high_52w_ratio,
        near_high_bonus: momMeta.near_high_bonus,
        disparity_20d_pct: momMeta.disparity_20d_pct,
        overheat_penalty: momMeta.overheat_penalty,
        leader_shift_flag: false,
        leader_shift_reason: '',
        hard_filter: hardFilter,
        kr_fallback: resolveKrFallbackTier(hit?.fallback_tier || tier),
        kr_fallback_tier: tier,
        rerating_score: rerating.score,
        rerating,
        smart_score: smartScore,
        leader_score: leaderScore
      };
    };

    const driversRanked = [];
    const leaderPool = [];
    let hardFilterExcludedCount = 0;

    (dm.drivers || []).forEach((drv) => {
      const sig = sigMap.get(drv.driver_id) || {
        driver_id: drv.driver_id,
        strength: 55,
        driver_confidence: toNum(drv.base_confidence, 60),
        regime: 'NEUTRAL',
        momentum_5d: 0,
        foreign_flow_dir: 'MIXED',
        catalyst: drv.summary || ''
      };

      const driverConfidence = Math.round(clamp(
        toNum(sig.driver_confidence, toNum(drv.base_confidence, toNum(sig.strength, 60) * 0.92)),
        0,
        100
      ));
      const derivMatchStatus = driverConfidence < confThreshold ? 'NEEDS_CHECK' : 'AUTO_MATCHED';

      const leadersEval = (drv.leaders || []).map((l) => evalCandidate(l, drv, sig, driverConfidence, derivMatchStatus));
      const derivsEval = (drv.derivatives || []).map((d) => evalCandidate(d, drv, sig, driverConfidence, derivMatchStatus));

      hardFilterExcludedCount += leadersEval.filter((x) => x.hard_filter.excluded).length;
      hardFilterExcludedCount += derivsEval.filter((x) => x.hard_filter.excluded).length;

      const safeLeaders = leadersEval.filter((x) => x.hard_filter.passed).sort((a, b) => b.leader_score - a.leader_score);
      const safeDerivs = derivsEval.filter((x) => x.hard_filter.passed).sort((a, b) => b.rerating_score - a.rerating_score);

      // 동일 드라이버 내 2위 대장주가 추세·체력·수급 우위로 1위를 위협하는 경우 leader_shift_flag 기록
      if (safeLeaders.length >= 2) {
        const l1 = safeLeaders[0];
        const l2 = safeLeaders[1];
        const gap = l1.leader_score - l2.leader_score;
        const trendOvertake = (l2.high_52w_ratio > l1.high_52w_ratio && l2.overheat_penalty <= l1.overheat_penalty)
          || (l2.chg_pct > l1.chg_pct + 0.8 && l2.rerating_score >= l1.rerating_score);
        if (gap <= 8 && trendOvertake) {
          l2.leader_shift_flag = true;
          l2.leader_shift_reason = `${l1.name} 대비 격차 ${gap}점 · 추세/체력 역전 임박`;
          l1.leader_shift_flag = true;
          l1.leader_shift_reason = `2위 ${l2.name} 추격(격차 ${gap}점 · 추세/체력 우위)`;
        }
      }

      driversRanked.push({
        driver_id: drv.driver_id,
        name: drv.name,
        sector_key: drv.sector_key,
        strength: toNum(sig.strength, 55),
        driver_confidence: driverConfidence,
        derivative_match_status: derivMatchStatus,
        regime: sig.regime || 'NEUTRAL',
        momentum_5d: toNum(sig.momentum_5d, 0),
        foreign_flow_dir: sig.foreign_flow_dir || 'MIXED',
        catalyst: sig.catalyst || drv.summary || '',
        leader_count: safeLeaders.length,
        derivative_count: safeDerivs.length
      });

      if (selectedDriverId === 'ALL' || selectedDriverId === drv.driver_id) {
        if (selectedDriverId === 'ALL') {
          if (safeLeaders[0]) {
            leaderPool.push({
              ...safeLeaders[0],
              co_leaders: safeLeaders.slice(1),
              derivatives: safeDerivs
            });
          }
        } else {
          safeLeaders.forEach((ld) => {
            leaderPool.push({
              ...ld,
              co_leaders: [],
              derivatives: safeDerivs
            });
          });
        }
      }
    });

    driversRanked.sort((a, b) => b.strength - a.strength);
    leaderPool.sort((a, b) => (b.leader_score - a.leader_score) || (b.rerating_score - a.rerating_score));

    const top3 = leaderPool.slice(0, 3);
    // TOP 3 내 2·3위의 추세/수급 역전 감지 → leader_shift_flag 노출
    if (top3.length >= 2) {
      const rank1 = top3[0];
      const flowRank = { INFLOW: 2, MIXED: 1, OUTFLOW: 0 };
      for (let i = 1; i < top3.length; i += 1) {
        const ch = top3[i];
        const gap = rank1.leader_score - ch.leader_score;
        const chFlow = flowRank[ch.driver_foreign_flow] ?? 1;
        const r1Flow = flowRank[rank1.driver_foreign_flow] ?? 1;
        const momBetter = ch.driver_momentum_5d > rank1.driver_momentum_5d || ch.high_52w_ratio > rank1.high_52w_ratio + 0.02;
        const flowOrHealthBetter = chFlow > r1Flow || (chFlow === r1Flow && ch.rerating_score > rank1.rerating_score) || (rank1.overheat_penalty > ch.overheat_penalty);
        if (gap <= 8 && (momBetter || flowOrHealthBetter)) {
          ch.leader_shift_flag = true;
          ch.leader_shift_reason = `TOP ${i + 1} ${ch.name} 추세·수급 역전 조짐 (1위와 ${gap}점차)`;
        }
      }
    }

    return {
      updated_at: ds.updated_at || dm.updated_at || '',
      confidence_threshold: confThreshold,
      drivers: driversRanked,
      top3,
      any_leader_shift: top3.some((x) => x.leader_shift_flag),
      hard_filter_excluded_count: hardFilterExcludedCount
    };
  }

  function getWatchlist() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.WATCHLIST);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
      // 기존 수급 레이더 관심종목 자동 승계 (README 5-3)
      const legacy = localStorage.getItem(STORAGE_KEYS.LEGACY_WL);
      if (legacy) {
        const parsedLegacy = JSON.parse(legacy);
        if (Array.isArray(parsedLegacy) && parsedLegacy.length > 0) {
          localStorage.setItem(STORAGE_KEYS.WATCHLIST, JSON.stringify(parsedLegacy));
          return parsedLegacy;
        }
      }
    } catch {
      // ignore storage errors
    }
    return DEFAULT_WATCHLIST.map((x) => ({ ...x }));
  }

  function saveWatchlist(list) {
    try {
      localStorage.setItem(STORAGE_KEYS.WATCHLIST, JSON.stringify(list));
    } catch {
      // ignore storage errors
    }
  }

  function getSavedCalcs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SAVED_CALCS);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  }

  function saveSavedCalcs(list) {
    try {
      localStorage.setItem(STORAGE_KEYS.SAVED_CALCS, JSON.stringify(list.slice(0, 15)));
    } catch {
      // ignore
    }
  }

  async function fetchJsonSafe(url, timeoutMs = 4500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      clearTimeout(timer);
      return null;
    }
  }

  /**
   * 로컬 정적 스냅샷(./data/valuation_data.json) 로드 -> 실패 시 내장 기준 스냅샷 폴백
   */
  async function loadLocalValuationSnapshot() {
    const fetched = await fetchJsonSafe(`./data/valuation_data.json?t=${Date.now()}`, 3500);
    if (fetched && fetched.valuation && Array.isArray(fetched.valuation.stocks)) {
      const taggedStocks = fetched.valuation.stocks.map((s) => {
        const fb = resolveKrFallbackTier(s.fallback_tier || s.kr_fallback_tier || 2);
        return {
          ...s,
          _snapOrigin: 'local-json',
          kr_fallback_tier: fb.tier,
          fallback_tier: fb.code
        };
      });
      return {
        generated_at: fetched.updated_at || fetched.generated_at || '',
        updated_at: fetched.updated_at || fetched.generated_at || '',
        stale_fallback: Boolean(fetched.stale_fallback),
        stale_reason: fetched.stale_reason || '',
        required_return_pct: toNum(fetched.required_return_pct, DEFAULT_REQ_RETURN_PCT),
        stocks: taggedStocks,
        by_sector: fetched.valuation.ai_undervalued_by_sector?.by_sector || {},
        scanned_universe_count: toNum(fetched.valuation.ai_undervalued_by_sector?.scanned_universe_count, fetched.valuation.stocks.length),
        hard_filter_excluded_count: toNum(fetched.valuation.ai_undervalued_by_sector?.hard_filter_excluded_count, 0),
        source: 'local-json'
      };
    }
    return {
      generated_at: '내장 기준 스냅샷',
      updated_at: '내장 기준 스냅샷',
      stale_fallback: true,
      stale_reason: '로컬 data/valuation_data.json 로드 실패 — 내장 스냅샷 사용',
      required_return_pct: DEFAULT_REQ_RETURN_PCT,
      stocks: BUILTIN_SNAPSHOT_STOCKS.map((s) => evaluateStockRecord({ ...s, kr_fallback_tier: 3, fallback_tier: 'KR_3_FALLBACK' }, { ...s, _snapOrigin: 'builtin' })),
      by_sector: {},
      scanned_universe_count: BUILTIN_SNAPSHOT_STOCKS.length,
      hard_filter_excluded_count: 0,
      source: 'builtin-fallback'
    };
  }

  async function resolveTickerByName(queryName) {
    const q = String(queryName || '').trim();
    if (!q) return null;

    const exactKey = Object.keys(KNOWN_STOCKS).find((k) => k.toLowerCase() === q.toLowerCase());
    if (exactKey) return { name: exactKey, ...KNOWN_STOCKS[exactKey] };

    const byTicker = Object.entries(KNOWN_STOCKS).find(([, v]) => v.ticker === padTicker(q));
    if (byTicker) return { name: byTicker[0], ...byTicker[1] };

    const partialKey = Object.keys(KNOWN_STOCKS).find((k) => k.toLowerCase().includes(q.toLowerCase()));
    if (partialKey) return { name: partialKey, ...KNOWN_STOCKS[partialKey] };

    // CORS 허용 환경에서만 네이버 검색 보조 (실패 시 조용히 null 반환)
    const j = await fetchJsonSafe(`https://m.stock.naver.com/api/search/all?query=${encodeURIComponent(q)}`, 3000);
    if (j) {
      const list = (j.stocks || (j.result && j.result.d)) || [];
      const hit = list.find((it) => (it.code || it.cd) && /^[0-9A-Za-z]{6}$/.test(String(it.code || it.cd)));
      if (hit) {
        return {
          name: hit.name || hit.nm || q,
          ticker: padTicker(hit.code || hit.cd),
          sector: hit.marketName || hit.mks || '국내주식',
          aiPer: 12.5
        };
      }
    }
    return null;
  }

  /**
   * 관심종목 1건에 대해 스냅샷/사용자 목표 PER을 합쳐 3대 모델 적정주가 산출
   */
  function evaluateStockRecord(item, snapshotHit = null, reqPct = DEFAULT_REQ_RETURN_PCT) {
    const ticker = padTicker(item.ticker || snapshotHit?.ticker || '005930');
    const name = item.name || snapshotHit?.name || ticker;
    const known = KNOWN_STOCKS[name] || Object.values(KNOWN_STOCKS).find((x) => x.ticker === ticker);
    const sector = item.sector || snapshotHit?.sector || known?.sector || '국내주식';

    const aiAutoPer = toNum(snapshotHit?.target_per, known?.aiPer || 13.0);
    const isManual = typeof item.target_per === 'number' && Number.isFinite(item.target_per) && item.target_per > 0;
    const activePer = isManual ? Number(item.target_per.toFixed(1)) : Number(aiAutoPer.toFixed(1));

    const price = Math.max(1, toNum(item.price, toNum(snapshotHit?.price, 50000)));
    const chgPct = toNum(item.chg_pct, toNum(snapshotHit?.chg_pct, 0));
    const eps = toNum(item.eps, toNum(snapshotHit?.eps, Math.round(price / Math.max(activePer, 4))));
    const bps = Math.max(0, toNum(item.bps, toNum(snapshotHit?.bps, Math.round(price * 0.85))));
    const per = toNum(item.per, toNum(snapshotHit?.per, eps > 0 ? Number((price / eps).toFixed(2)) : 0));
    const pbr = toNum(item.pbr, toNum(snapshotHit?.pbr, bps > 0 ? Number((price / bps).toFixed(2)) : 0));
    const div = toNum(item.div, toNum(snapshotHit?.div, 1.2));

    // 스냅샷에 저장된 ROE가 있으면 우선 사용, 없으면 EPS/BPS 클램핑 산출
    const rawRoe = snapshotHit && Number.isFinite(Number(snapshotHit.roe))
      ? Number(snapshotHit.roe)
      : (bps > 0 ? clamp((eps / bps) * 100, -20, 35) : 8.0);
    const roe = Number(rawRoe.toFixed(1));

    const hasSnapshotWeights = Boolean(snapshotHit?.weights_pct);
    const adaptiveW = resolveAdaptiveWeights(sector, roe > 30 || roe < 3 ? 'HIGH' : 'MED', Boolean(item.one_off_profit_flag || snapshotHit?.one_off_profit_flag));
    const wtObj = hasSnapshotWeights
      ? snapshotHit.weights_pct
      : { srim: Math.round(adaptiveW[0] * 100), per: Math.round(adaptiveW[1] * 100), pbr: Math.round(adaptiveW[2] * 100) };
    const weights = [toNum(wtObj.srim, 45) / 100, toNum(wtObj.per, 35) / 100, toNum(wtObj.pbr, 20) / 100];
    const biasFactor = Number(clamp(toNum(item.bias_factor ?? snapshotHit?.bias_factor, 1.0), 0.75, 1.25).toFixed(3));

    const calc = computeFairPriceClient(price, eps, bps, roe, activePer, reqPct, weights, {
      biasFactor,
      oneOffDefense: true,
      oneOffProfitFlag: Boolean(item.one_off_profit_flag || snapshotHit?.one_off_profit_flag),
      sector,
      adaptiveWeights: !hasSnapshotWeights
    });

    // 스냅샷의 3년 백테스트 가중치 + AI 자동 PER 그대로인 경우 스냅샷 계산치 일관 유지
    const useSnapshotExact = Boolean(snapshotHit && !isManual && snapshotHit.fair_price > 0 && toNum(item.price, 0) === 0 && biasFactor === 1.0 && !calc.one_off_profit_flag);

    const krTierInput = item.fallback_tier
      || item.kr_fallback_tier
      || snapshotHit?.fallback_tier
      || snapshotHit?.kr_fallback_tier
      || (item._isLive ? 1 : snapshotHit?._snapOrigin === 'local-json' ? 2 : 3);
    const krFallback = resolveKrFallbackTier(krTierInput);

    const resolvedFair = useSnapshotExact ? snapshotHit.fair_price : calc.fair_price;
    const resolvedRange = (useSnapshotExact && snapshotHit.fair_range)
      ? snapshotHit.fair_range
      : calc.fair_range;

    const baseRecord = {
      ticker,
      name,
      sector,
      price,
      chg_pct: chgPct,
      high_52w: item.high_52w ?? snapshotHit?.high_52w ?? null,
      ma20_price: item.ma20_price ?? snapshotHit?.ma20_price ?? null,
      eps,
      bps,
      per,
      pbr,
      div,
      roe,
      market: item.market || snapshotHit?.market || '',
      market_cap_eok: item.market_cap_eok ?? snapshotHit?.market_cap_eok,
      audit_opinion: item.audit_opinion || snapshotHit?.audit_opinion || '적정',
      audit_risk: Boolean(item.audit_risk || snapshotHit?.audit_risk),
      is_managed: Boolean(item.is_managed || snapshotHit?.is_managed),
      capital_impairment_pct: item.capital_impairment_pct ?? snapshotHit?.capital_impairment_pct ?? 0,
      delist_risk: Boolean(item.delist_risk || snapshotHit?.delist_risk),
      consecutive_loss_years: item.consecutive_loss_years ?? snapshotHit?.consecutive_loss_years ?? 0,
      ai_auto_per: aiAutoPer,
      target_per: activePer,
      is_manual_per: isManual,
      target_per_source: isManual
        ? `직접수정 (AI추천 ${aiAutoPer}x)`
        : (snapshotHit?.target_per_source || 'AI 엔진 산출'),
      weights_pct: calc.weights_used_pct || wtObj,
      best_model: snapshotHit?.best_model || 'S-RIM',
      model_backtest_hit: snapshotHit?.model_backtest_hit ?? null,
      ai_val_reason: isManual
        ? `사용자 지정 목표 PER(${activePer}배)로 3대 모델을 재계산했습니다. [AI자동]으로 복원할 수 있습니다.`
        : (snapshotHit?.ai_val_reason || `업종·변동성 적응형 가중치(S-RIM ${wtObj.srim}% · PER ${wtObj.per}% · PBR ${wtObj.pbr}%) 및 목표 PER ${activePer}배 기준입니다.`),
      srim_price: useSnapshotExact ? snapshotHit.srim_price : calc.srim_price,
      per_price: useSnapshotExact ? snapshotHit.per_price : calc.per_price,
      pbr_price: useSnapshotExact ? snapshotHit.pbr_price : calc.pbr_price,
      fair_price: resolvedFair,
      fair_range: resolvedRange,
      bias_factor: biasFactor,
      one_off_profit_flag: Boolean(snapshotHit?.one_off_profit_flag || calc.one_off_profit_flag),
      one_off_reason: snapshotHit?.one_off_reason || calc.one_off_reason || '',
      upside_pct: useSnapshotExact ? snapshotHit.upside_pct : calc.upside_pct,
      grade: useSnapshotExact ? snapshotHit.grade : calc.grade,
      status: useSnapshotExact ? snapshotHit.status : calc.status,
      comment: useSnapshotExact ? snapshotHit.comment : calc.comment,
      kr_fallback_tier: krFallback.tier,
      kr_fallback: krFallback
    };

    const hardFilter = evaluateHardFilter(baseRecord);
    const drvCtx = findDriverContextByTicker(ticker);
    const rerating = computeReratingScore({ ...baseRecord, hard_filter: hardFilter }, drvCtx ? drvCtx.strength : 55);
    const underv = computeUndervaluedMetrics({ ...baseRecord, rerating_score: rerating.score }, rerating.score);

    return {
      ...baseRecord,
      hard_filter: hardFilter,
      rerating_score: rerating.score,
      rerating,
      ...underv,
      driver_context: drvCtx
    };
  }

  /**
   * 브라우저 네이버 실시간 조회 (CORS 차단 시 예외 없이 null 반환 -> 폴백 유지)
   */
  async function fetchLiveNaverStock(item, snapshotHit = null) {
    const t = padTicker(item.ticker);
    if (!t) return null;

    let price = 0;
    let chg = 0;
    let per = 0;
    let pbr = 0;
    let eps = 0;
    let bps = 0;
    let div = 0;

    const j1 = await fetchJsonSafe(`https://polling.finance.naver.com/api/realtime/domestic/stock/${t}`, 3000);
    if (j1 && Array.isArray(j1.datas) && j1.datas[0]) {
      price = parseFloat(String(j1.datas[0].closePrice || '0').replace(/,/g, '')) || 0;
      chg = parseFloat(String(j1.datas[0].fluctuationsRatio || '0').replace(/,/g, '')) || 0;
    }

    const j2 = await fetchJsonSafe(`https://m.stock.naver.com/api/stock/${t}/integration`, 3000);
    if (j2 && Array.isArray(j2.totalInfos)) {
      j2.totalInfos.forEach((info) => {
        const code = String(info.code || '').toLowerCase();
        const val = parseFloat(String(info.value || '').replace(/[^0-9.\-+]/g, ''));
        if (!Number.isFinite(val)) return;
        if (code === 'lastcloseprice' && !price) price = val;
        else if (code === 'per') per = val;
        else if (code === 'eps') eps = val;
        else if (code === 'pbr') pbr = val;
        else if (code === 'bps') bps = val;
        else if (code === 'dividendyieldratio') div = val;
      });
    }

    if (!price) return null;
    if (!eps && per > 0) eps = Math.round(price / per);
    if (!bps && pbr > 0) bps = Math.round(price / pbr);

    return evaluateStockRecord(
      {
        ...item,
        _isLive: true,
        kr_fallback_tier: 1,
        price: Math.round(price),
        chg_pct: Number(chg.toFixed(2)),
        eps: eps || snapshotHit?.eps,
        bps: bps || snapshotHit?.bps,
        per: per || snapshotHit?.per,
        pbr: pbr || snapshotHit?.pbr,
        div: div || snapshotHit?.div
      },
      snapshotHit
    );
  }

  /**
   * 적정주가 레코드를 Track Radar 표준 타깃(16필드) 기본 제안값으로 변환
   */
  function suggestTargetFromValuation(valStock, mode = 'hold') {
    const price = Math.max(1, Math.round(toNum(valStock.price, 50000)));
    const fair = Math.max(1, Math.round(toNum(valStock.fair_price, Math.round(price * 1.15))));
    const isSwing = mode === 'swing';

    const targetBuy = Math.round((price * (isSwing ? 0.985 : 0.97)) / 10) * 10;
    const stopLoss = Math.round((targetBuy * (isSwing ? 0.93 : 0.90)) / 10) * 10;
    // 적정가가 현재가보다 높으면 20D 예측/익절에 자연스럽게 반영 (과도한 괴리는 단기 스윙 시 현실적 상한 조정)
    const predicted20d = fair > price
      ? (isSwing ? Math.min(fair, Math.round((price * 1.25) / 10) * 10) : fair)
      : Math.round((price * 1.10) / 10) * 10;
    const takeProfit = Math.max(
      Math.round((targetBuy * 1.12) / 10) * 10,
      predicted20d
    );

    const earningsScore = Math.round(
      clamp(50 + toNum(valStock.roe, 8) * 1.1 + clamp(toNum(valStock.upside_pct, 0) * 0.4, -20, 25), 20, 98)
    );
    const upSigned = `${valStock.upside_pct >= 0 ? '+' : ''}${valStock.upside_pct}%`;

    return {
      ticker: padTicker(valStock.ticker),
      name: valStock.name || '',
      mode,
      base_price: price,
      current_price: price,
      predicted_price_20d: predicted20d,
      target_buy_price: targetBuy,
      stop_loss_price: stopLoss,
      take_profit_price: takeProfit,
      max_weight_pct: isSwing ? 12 : 18,
      momentum_score: 72,
      earnings_score: earningsScore,
      memo: `[적정주가 연동] 통합 적정가 ${fair.toLocaleString('ko-KR')}원 (안전마진 ${upSigned} · ${valStock.grade} · 최적 ${valStock.best_model || 'S-RIM'}).`
    };
  }

  window.TrackRadarValuation = {
    STORAGE_KEYS,
    DEFAULT_REQ_RETURN_PCT,
    DEFAULT_WEIGHTS,
    DEFAULT_WATCHLIST,
    KNOWN_STOCKS,
    BUILTIN_SNAPSHOT_STOCKS,
    BUILTIN_DRIVER_PROFILES,
    BUILTIN_DRIVER_MAP,
    BUILTIN_DRIVER_SIGNALS,
    DRIVER_CONFIDENCE_THRESHOLD,
    SECTOR_BENCHMARKS,
    KR_FALLBACK_META,
    padTicker,
    classifySectorKey,
    resolveAdaptiveWeights,
    computeFairPriceClient,
    computeSmartScore,
    computeUndervaluedMetrics,
    computeLeaderMomentumMetrics,
    evaluateHardFilter,
    resolveKrFallbackTier,
    computeReratingScore,
    loadDriverBundle,
    findDriverContextByTicker,
    buildLeaderTop3AndDerivatives,
    getWatchlist,
    saveWatchlist,
    getSavedCalcs,
    saveSavedCalcs,
    loadLocalValuationSnapshot,
    resolveTickerByName,
    evaluateStockRecord,
    fetchLiveNaverStock,
    suggestTargetFromValuation
  };
})();
