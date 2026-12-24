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
    '한국항공우주': { ticker: '047810', sector: '방산/항공우주', aiPer: 16.5 },
    '스피어': { ticker: '347700', sector: '우주항공·특수합금', aiPer: 20.0 }
  };

  // Python 파이프라인(data/consensus_cache.json) 로드 실패·오프라인 시 내장 컨센서스 캐시 폴백
  const BUILTIN_CONSENSUS_CACHE = {
    '347700': {
      ticker: '347700',
      name: '스피어',
      sector: '우주항공·특수합금',
      price: 27000,
      eps: 1650,
      bps: 8200,
      per: 16.4,
      roe: 20.1,
      target_per: 20.0,
      estimates: {
        '2026E': { eps: 211, bps: 7200, per: 128.0, roe: 2.9 },
        '2027E': { eps: 1650, bps: 8200, per: 16.4, roe: 20.1 },
        '2028E': { eps: 2150, bps: 9800, per: 12.6, roe: 21.9 }
      },
      forward_estimate_year: '2027E',
      forward_eps: 1650,
      forward_per: 16.4,
      forward_roe: 20.1,
      consensus_eps_growth_2y: 30.3,
      forward_fair_value: 27620,
      forward_upside_pct: 2.3,
      forward_basis: 'CONSENSUS',
      revision_trend: 'UP',
      valuation_source: 'NAVER_CONSENSUS',
      data_status: 'OK',
      _fromConsensusCache: true
    }
  };

  /**
   * 연도별 추정치(2026E/2027E/2028E)가 있을 때 26E 대신 27E 우선(없으면 28E)으로 선행값 선택
   */
  function pickPreferredForwardEstimate(estimates, price = null) {
    const est = (estimates && typeof estimates === 'object') ? estimates : {};
    let chosenYear = null;
    let chosenRow = {};
    for (const yk of ['2027E', '2028E', '2026E']) {
      const row = est[yk];
      if (row && typeof row === 'object' && Number.isFinite(Number(row.eps)) && Number(row.eps) > 0) {
        chosenYear = yk;
        chosenRow = row;
        break;
      }
    }
    if (!chosenYear) {
      for (const yk of ['2027E', '2028E', '2026E']) {
        const row = est[yk];
        if (row && typeof row === 'object' && ['eps', 'bps', 'per', 'roe'].some((k) => row[k] !== null && row[k] !== undefined)) {
          chosenYear = yk;
          chosenRow = row;
          break;
        }
      }
    }
    const fwdEps = (Number.isFinite(Number(chosenRow.eps)) && Number(chosenRow.eps) > 0) ? Number(Number(chosenRow.eps).toFixed(1)) : null;
    const fwdBps = (Number.isFinite(Number(chosenRow.bps)) && Number(chosenRow.bps) > 0) ? Number(Number(chosenRow.bps).toFixed(1)) : null;
    let fwdPer = (Number.isFinite(Number(chosenRow.per)) && Number(chosenRow.per) > 0) ? Number(Number(chosenRow.per).toFixed(2)) : null;
    if (fwdPer === null && fwdEps && price && Number(price) > 0) {
      fwdPer = Number((Number(price) / fwdEps).toFixed(2));
    }
    let fwdRoe = (chosenRow.roe !== null && chosenRow.roe !== undefined && Number.isFinite(Number(chosenRow.roe)))
      ? Number(Number(chosenRow.roe).toFixed(1))
      : null;
    if (fwdRoe === null) {
      for (const yk of ['2027E', '2028E', '2026E']) {
        const r = est[yk]?.roe;
        if (r !== null && r !== undefined && Number.isFinite(Number(r))) {
          fwdRoe = Number(Number(r).toFixed(1));
          break;
        }
      }
    }
    return { year: chosenYear, forward_eps: fwdEps, forward_bps: fwdBps, forward_per: fwdPer, forward_roe: fwdRoe };
  }

  const consensusCacheMap = new Map(
    Object.entries(BUILTIN_CONSENSUS_CACHE).map(([tk, entry]) => [tk, { ...entry, _fromConsensusCache: true }])
  );
  let consensusCacheLoaded = false;
  let consensusCacheMeta = { updated_at: '', stale_fallback: false, source: 'builtin' };

  // 코스피·코스닥 전 상장 종목 경량 마스터 인덱스(./data/krx_universe_index.json) + O(1) Map / 초성 인덱스
  const CHOSEONG_LIST = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
  function extractChoseong(str) {
    const s = String(str || '');
    let out = '';
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      if (code >= 0xAC00 && code <= 0xD7A3) {
        out += CHOSEONG_LIST[Math.floor((code - 0xAC00) / 588)];
      } else if (code >= 0x3131 && code <= 0x314E) {
        out += s[i];
      }
    }
    return out;
  }
  function isChoseongQuery(str) {
    const s = String(str || '').trim();
    return s.length > 0 && /^[ㄱ-ㅎ]+$/.test(s);
  }

  const universeIndexMap = new Map();
  const universeNameMap = new Map();
  let universeStocksList = [];
  let searchPoolCache = null;
  let searchPoolDirty = true;
  let universeIndexLoaded = false;
  let universeIndexMeta = { updated_at: '', stale_fallback: false, total_count: 0, kospi_count: 0, kosdaq_count: 0, source: 'none' };
  let snapshotStocksCache = [];

  // 섹터별 저평가 TOP10 분류 및 O(1) 캐시 (2,711종목 마스터 인덱스 + consensus_cache 1층 엔진 기준)
  const SECTOR_TOP10_GROUPS = [
    { key: 'all', label: '전체' },
    { key: 'semi', label: '반도체' },
    { key: 'battery', label: '2차전지' },
    { key: 'ai_power', label: 'AI·전력' },
    { key: 'bio', label: '바이오' },
    { key: 'defense_space', label: '방산·우주' },
    { key: 'other', label: '기타' }
  ];
  let sectorTop10CacheKey = '';
  let sectorTop10CacheMap = new Map();
  let sectorTop10EvalByTicker = new Map();
  let sectorTop10Meta = { scanned_count: 0, undervalued_total: 0, counts_by_sector: {}, macro_signal: 'ALLOW' };

  // 드라이버 대장주·파생주 오프라인/초기 스냅샷 보조 프로파일 (valuation_data.json에 있으면 우선 반영)
  const BUILTIN_DRIVER_PROFILES = {
    '267260': { ticker: '267260', name: 'HD현대일렉트릭', sector: '전력기기', price: 382000, chg_pct: 1.86, eps: 16800, bps: 51200, per: 22.7, pbr: 7.46, div: 0.7, roe: 32.8, target_per: 25.0, best_model: '목표 PER', model_backtest_hit: 71.2, high_52w: 396000, ma20_price: 332000, ma60_price: 306000, ret_60d_pct: 24.8, rev_accel_pct: 26.5, opm_improve_pp: 4.8, turnover_surge_flag: true, backlog_to_mcap: 1.85 },
    '298040': { ticker: '298040', name: '효성중공업', sector: '전력기기', price: 448000, chg_pct: 1.35, eps: 24500, bps: 168000, per: 18.3, pbr: 2.67, div: 0.9, roe: 14.6, target_per: 21.0, best_model: 'S-RIM', model_backtest_hit: 66.5, high_52w: 472000, ma20_price: 425000, ma60_price: 405000, ret_60d_pct: 12.6, rev_accel_pct: 14.2, opm_improve_pp: 2.3, turnover_surge_flag: false, backlog_to_mcap: 1.45 },
    '010120': { ticker: '010120', name: 'LS ELECTRIC', sector: '전력기기', price: 174500, chg_pct: 0.92, eps: 10200, bps: 66500, per: 17.1, pbr: 2.62, div: 1.5, roe: 15.3, target_per: 18.5, best_model: 'S-RIM', model_backtest_hit: 64.0, high_52w: 192000, ma20_price: 168000, ma60_price: 162000, ret_60d_pct: 8.5, rev_accel_pct: 18.4, opm_improve_pp: 2.6, turnover_surge_flag: true, backlog_to_mcap: 1.25 },
    '034020': { ticker: '034020', name: '두산에너빌리티', sector: '원전/에너지', price: 21800, chg_pct: 1.16, eps: 780, bps: 12100, per: 27.9, pbr: 1.80, div: 0.0, roe: 6.4, target_per: 22.0, best_model: 'PBR-ROE', model_backtest_hit: 58.0, high_52w: 24500, ma20_price: 20900, ma60_price: 20100, ret_60d_pct: 9.0, rev_accel_pct: 6.2, opm_improve_pp: 0.9, turnover_surge_flag: false, backlog_to_mcap: 1.35 },
    '012450': { ticker: '012450', name: '한화에어로스페이스', sector: '방산/우주', price: 368000, chg_pct: 2.08, eps: 19200, bps: 96500, per: 19.2, pbr: 3.81, div: 0.6, roe: 19.9, target_per: 22.5, best_model: '목표 PER', model_backtest_hit: 72.4, high_52w: 382000, ma20_price: 342000, ma60_price: 318000, ret_60d_pct: 19.5, rev_accel_pct: 28.0, opm_improve_pp: 3.9, turnover_surge_flag: true, backlog_to_mcap: 2.10 },
    '064350': { ticker: '064350', name: '현대로템', sector: '방산/철도', price: 61500, chg_pct: 1.65, eps: 3550, bps: 18900, per: 17.3, pbr: 3.25, div: 0.5, roe: 18.8, target_per: 20.0, best_model: '목표 PER', model_backtest_hit: 68.8, high_52w: 65000, ma20_price: 58200, ma60_price: 54500, ret_60d_pct: 14.2, rev_accel_pct: 21.5, opm_improve_pp: 3.4, turnover_surge_flag: false, backlog_to_mcap: 2.40 },
    '079550': { ticker: '079550', name: 'LIG넥스원', sector: '방산/유도무기', price: 234000, chg_pct: 1.12, eps: 12400, bps: 58500, per: 18.9, pbr: 4.00, div: 0.9, roe: 21.2, target_per: 21.5, best_model: '목표 PER', model_backtest_hit: 67.5, high_52w: 256000, ma20_price: 224000, ma60_price: 216000, ret_60d_pct: 7.8, rev_accel_pct: 19.2, opm_improve_pp: 2.8, turnover_surge_flag: true, backlog_to_mcap: 2.65 },
    '047810': { ticker: '047810', name: '한국항공우주', sector: '방산/항공우주', price: 58900, chg_pct: 0.68, eps: 3150, bps: 21400, per: 18.7, pbr: 2.75, div: 1.0, roe: 14.7, target_per: 20.5, best_model: 'S-RIM', model_backtest_hit: 63.2, high_52w: 64200, ma20_price: 57200, ma60_price: 56000, ret_60d_pct: 4.5, rev_accel_pct: 11.4, opm_improve_pp: 1.5, turnover_surge_flag: false, backlog_to_mcap: 3.10 },
    '042700': { ticker: '042700', name: '한미반도체', sector: 'HBM장비', price: 112500, chg_pct: 2.45, eps: 4250, bps: 11200, per: 26.5, pbr: 10.04, div: 0.6, roe: 32.0, target_per: 30.0, best_model: '목표 PER', model_backtest_hit: 69.0, high_52w: 132000, ma20_price: 105500, ma60_price: 101000, ret_60d_pct: 10.2, rev_accel_pct: 34.5, opm_improve_pp: 6.2, turnover_surge_flag: true },
    '007660': { ticker: '007660', name: '이수페타시스', sector: 'AI기판', price: 42800, chg_pct: 1.90, eps: 1920, bps: 6950, per: 22.3, pbr: 6.16, div: 0.5, roe: 27.6, target_per: 25.0, best_model: '목표 PER', model_backtest_hit: 67.2, high_52w: 49500, ma20_price: 40600, ma60_price: 39200, ret_60d_pct: 8.8, rev_accel_pct: 27.0, opm_improve_pp: 4.1, turnover_surge_flag: true },
    '058470': { ticker: '058470', name: '리노공업', sector: '반도체소부장', price: 214000, chg_pct: 1.18, eps: 9600, bps: 44800, per: 22.3, pbr: 4.78, div: 1.5, roe: 21.4, target_per: 24.5, best_model: 'S-RIM', model_backtest_hit: 68.4, high_52w: 242000, ma20_price: 206000, ma60_price: 202000, ret_60d_pct: 6.4, rev_accel_pct: 15.6, opm_improve_pp: 2.2, turnover_surge_flag: false },
    '105560': { ticker: '105560', name: 'KB금융', sector: '금융/밸류업', price: 91200, chg_pct: 0.88, eps: 13100, bps: 148500, per: 6.96, pbr: 0.61, div: 3.8, roe: 8.8, target_per: 8.2, best_model: 'PBR-ROE', model_backtest_hit: 66.0, high_52w: 96500, ma20_price: 89200, ma60_price: 86500, ret_60d_pct: 7.4, rev_accel_pct: 6.5, opm_improve_pp: 0.8, turnover_surge_flag: false },
    '000270': { ticker: '000270', name: '기아', sector: '자동차', price: 102500, chg_pct: 0.49, eps: 24100, bps: 138000, per: 4.25, pbr: 0.74, div: 5.4, roe: 17.5, target_per: 6.0, best_model: 'S-RIM', model_backtest_hit: 65.2, high_52w: 118000, ma20_price: 100800, ma60_price: 99500, ret_60d_pct: 3.2, rev_accel_pct: 5.2, opm_improve_pp: 0.6, turnover_surge_flag: false },
    '055550': { ticker: '055550', name: '신한지주', sector: '금융/밸류업', price: 54800, chg_pct: 0.55, eps: 9100, bps: 108500, per: 6.02, pbr: 0.51, div: 4.1, roe: 8.4, target_per: 7.4, best_model: 'PBR-ROE', model_backtest_hit: 64.5, high_52w: 58900, ma20_price: 54000, ma60_price: 53200, ret_60d_pct: 4.1, rev_accel_pct: 4.8, opm_improve_pp: 0.4, turnover_surge_flag: false },
    '086790': { ticker: '086790', name: '하나금융지주', sector: '금융/밸류업', price: 62300, chg_pct: 0.64, eps: 12200, bps: 142000, per: 5.11, pbr: 0.44, div: 5.2, roe: 8.6, target_per: 6.8, best_model: 'PBR-ROE', model_backtest_hit: 64.8, high_52w: 66800, ma20_price: 61500, ma60_price: 60400, ret_60d_pct: 3.6, rev_accel_pct: 4.1, opm_improve_pp: 0.5, turnover_surge_flag: false },
    '207940': { ticker: '207940', name: '삼성바이오로직스', sector: '바이오/CDMO', price: 985000, chg_pct: 0.72, eps: 18900, bps: 162000, per: 52.1, pbr: 6.08, div: 0.0, roe: 11.7, target_per: 56.0, best_model: '목표 PER', model_backtest_hit: 62.5, high_52w: 1060000, ma20_price: 968000, ma60_price: 952000, ret_60d_pct: 5.1, rev_accel_pct: 14.0, opm_improve_pp: 1.9, turnover_surge_flag: false },
    '196170': { ticker: '196170', name: '알테오젠', sector: '바이오', price: 336000, chg_pct: 1.20, eps: 4200, bps: 11800, per: 80.0, pbr: 28.4, div: 0.0, roe: 26.0, target_per: 75.0, best_model: '목표 PER', model_backtest_hit: 60.0, high_52w: 398000, ma20_price: 324000, ma60_price: 315000, ret_60d_pct: 8.2, rev_accel_pct: 22.0, opm_improve_pp: 3.5, turnover_surge_flag: false },
    '068270': { ticker: '068270', name: '셀트리온', sector: '바이오', price: 186500, chg_pct: 0.54, eps: 4850, bps: 78200, per: 38.5, pbr: 2.38, div: 0.5, roe: 6.2, target_per: 36.0, best_model: 'PBR-ROE', model_backtest_hit: 61.0, high_52w: 208000, ma20_price: 184000, ma60_price: 182000, ret_60d_pct: 2.2, rev_accel_pct: 8.5, opm_improve_pp: 1.0, turnover_surge_flag: false },
    '035420': { ticker: '035420', name: 'NAVER', sector: '플랫폼/AI', price: 204500, chg_pct: 0.98, eps: 11400, bps: 164000, per: 17.9, pbr: 1.25, div: 0.7, roe: 7.0, target_per: 20.5, best_model: 'S-RIM', model_backtest_hit: 62.0, high_52w: 224000, ma20_price: 199000, ma60_price: 194000, ret_60d_pct: 6.0, rev_accel_pct: 9.2, opm_improve_pp: 1.4, turnover_surge_flag: false },
    '373220': { ticker: '373220', name: 'LG에너지솔루션', sector: '2차전지', price: 378000, chg_pct: -0.66, eps: 4100, bps: 94500, per: 92.2, pbr: 4.00, div: 0.0, roe: 4.3, target_per: 35.0, best_model: 'PBR-ROE', model_backtest_hit: 56.5, high_52w: 445000, ma20_price: 386000, ma60_price: 392000, ret_60d_pct: -5.4, rev_accel_pct: -8.0, opm_improve_pp: -2.1, turnover_surge_flag: false },
    '005490': { ticker: '005490', name: 'POSCO홀딩스', sector: '철강/2차전지', price: 298000, chg_pct: -0.50, eps: 22800, bps: 695000, per: 13.1, pbr: 0.43, div: 3.3, roe: 3.3, target_per: 11.5, best_model: 'PBR-ROE', model_backtest_hit: 58.2, high_52w: 412000, ma20_price: 306000, ma60_price: 318000, ret_60d_pct: -7.8, rev_accel_pct: -6.5, opm_improve_pp: -1.4, turnover_surge_flag: false }
  };

  const BUILTIN_DRIVER_MAP = {
    schema_version: 'track-radar-driver-map/1.2',
    updated_at: '내장 기준 맵',
    confidence_threshold: 65,
    drivers: [
      {
        driver_id: 'ai_memory_hbm',
        name: 'AI 메모리 · HBM 슈퍼사이클',
        sector_key: 'semi',
        base_confidence: 88,
        spec_upgrade_active: true,
        bottleneck_tags: ['HBM4_규격상향', 'FC-BGA_병목', 'TC본더_공급부족'],
        summary: '글로벌 하이퍼스케일러 AI 서버 투자 확대에 따른 HBM4 규격 상향·패키징·TC본더 공급 병목 수혜',
        leaders: [
          { ticker: '000660', name: 'SK하이닉스', role: 'HBM 글로벌 1위 대장주' },
          { ticker: '005930', name: '삼성전자', role: '메모리·파운드리 종합 대장주' }
        ],
        derivatives: [
          { ticker: '353200', name: '대덕전자', role: 'FC-BGA · AI 패키지기판', beta_tag: '핵심 소부장', lag_days: '1~3일', bottleneck_tag: 'FC-BGA_병목' },
          { ticker: '042700', name: '한미반도체', role: 'HBM TC본더 핵심장비', beta_tag: '핵심 소부장', lag_days: '0~2일', bottleneck_tag: 'TC본더_공급부족' },
          { ticker: '007660', name: '이수페타시스', role: 'AI 가속기 초다층 MLB', beta_tag: '밸류체인', lag_days: '1~3일', bottleneck_tag: 'HBM4_규격상향' },
          { ticker: '058470', name: '리노공업', role: 'AI 칩 테스트 소켓', beta_tag: '밸류체인', lag_days: '2~5일', bottleneck_tag: 'HBM4_규격상향' }
        ]
      },
      {
        driver_id: 'power_grid_ai',
        name: 'AI 데이터센터 전력망 · 변압기',
        sector_key: 'ind',
        base_confidence: 82,
        spec_upgrade_active: true,
        bottleneck_tags: ['초고압변압기_병목', 'HVDC_규격상향', '데이터센터_전력부족'],
        summary: '북미 노후 전력망 교체 + AI 데이터센터 전력 수요 급증에 따른 초고압 변압기·전선·원전 수주',
        leaders: [
          { ticker: '267260', name: 'HD현대일렉트릭', role: '초고압 변압기 대장주' },
          { ticker: '298040', name: '효성중공업', role: '전력기기·차단기 선도주' }
        ],
        derivatives: [
          { ticker: '010120', name: 'LS ELECTRIC', role: '배전반 · 데이터센터 전력', beta_tag: '핵심 동조', lag_days: '1~2일', bottleneck_tag: '데이터센터_전력부족' },
          { ticker: '034020', name: '두산에너빌리티', role: 'SMR · 가스터빈 발전', beta_tag: '밸류체인', lag_days: '2~5일', bottleneck_tag: 'HVDC_규격상향' }
        ]
      },
      {
        driver_id: 'defense_export',
        name: 'K-방산 · 지상/항공 수출 랠리',
        sector_key: 'ind',
        base_confidence: 79,
        spec_upgrade_active: true,
        bottleneck_tags: ['유도무기_증설병목', '지상화력_공급부족'],
        summary: '유럽·중동 방위비 증액과 대규모 무기체계 수출 잔고 기반 이익 가시성 확대',
        leaders: [
          { ticker: '012450', name: '한화에어로스페이스', role: '방산·엔진 대표 대장주' },
          { ticker: '064350', name: '현대로템', role: 'K2 전차 수출 주도주' }
        ],
        derivatives: [
          { ticker: '079550', name: 'LIG넥스원', role: '유도무기 · 방공체계', beta_tag: '핵심 동조', lag_days: '1~3일', bottleneck_tag: '유도무기_증설병목' },
          { ticker: '047810', name: '한국항공우주', role: '전투기 · 항공우주 기체', beta_tag: '후발 동조', lag_days: '2~5일', bottleneck_tag: '지상화력_공급부족' }
        ]
      },
      {
        driver_id: 'valueup_auto_fin',
        name: '밸류업 · 주주환원 (자동차·금융)',
        sector_key: 'fin',
        base_confidence: 70,
        spec_upgrade_active: false,
        bottleneck_tags: [],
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
        base_confidence: 62,
        spec_upgrade_active: true,
        bottleneck_tags: ['SC제형_규격전환'],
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
        base_confidence: 46,
        spec_upgrade_active: false,
        bottleneck_tags: [],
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
    schema_version: 'track-radar-driver-signals/1.3',
    updated_at: '내장 기준 신호',
    source: 'builtin-fallback',
    confidence_threshold: 65,
    signals: [
      { driver_id: 'ai_memory_hbm', strength: 91, driver_confidence: 88, derivative_match_status: 'AUTO_MATCHED', spec_upgrade_active: true, bottleneck_tags: ['HBM4_규격상향', 'FC-BGA_병목', 'TC본더_공급부족'], regime: 'STRONG', momentum_5d: 4.6, foreign_flow_dir: 'INFLOW', inst_flow_dir: 'INFLOW', flow_summary: '외인 순매수 · 기관 순매수 (5일 평균 +4.6%)', catalyst: 'AI 서버 CAPEX 상향 및 HBM4 규격 상향·FC-BGA/TC본더 공급 병목 지속' },
      { driver_id: 'power_grid_ai', strength: 84, driver_confidence: 82, derivative_match_status: 'AUTO_MATCHED', spec_upgrade_active: true, bottleneck_tags: ['초고압변압기_병목', 'HVDC_규격상향', '데이터센터_전력부족'], regime: 'STRONG', momentum_5d: 3.1, foreign_flow_dir: 'INFLOW', inst_flow_dir: 'INFLOW', flow_summary: '외인 순매수 · 기관 순매수 (5일 평균 +3.1%)', catalyst: '북미 초고압 변압기 장기 공급 병목 및 데이터센터 전력 인프라 증설' },
      { driver_id: 'defense_export', strength: 80, driver_confidence: 79, derivative_match_status: 'AUTO_MATCHED', spec_upgrade_active: true, bottleneck_tags: ['유도무기_증설병목', '지상화력_공급부족'], regime: 'STRONG', momentum_5d: 2.4, foreign_flow_dir: 'INFLOW', inst_flow_dir: 'MIXED', flow_summary: '외인 순매수 · 기관 혼조 (5일 평균 +2.4%)', catalyst: '유럽·중동 유도무기·지상화력 공급 병목 속 후속 수출 계약 가시화' },
      { driver_id: 'valueup_auto_fin', strength: 72, driver_confidence: 70, derivative_match_status: 'AUTO_MATCHED', spec_upgrade_active: false, bottleneck_tags: [], regime: 'NEUTRAL', momentum_5d: 1.1, foreign_flow_dir: 'MIXED', inst_flow_dir: 'INFLOW', flow_summary: '외인 혼조 · 기관 순매수 (5일 평균 +1.1%)', catalyst: '자사주·배당 주주환원 기조 속 선별 접근' },
      { driver_id: 'bio_cdmo_platform', strength: 66, driver_confidence: 60, derivative_match_status: 'NEEDS_CHECK', spec_upgrade_active: true, bottleneck_tags: ['SC제형_규격전환'], regime: 'NEUTRAL', momentum_5d: 0.8, foreign_flow_dir: 'MIXED', inst_flow_dir: 'MIXED', flow_summary: '외인 혼조 · 기관 혼조 (5일 평균 +0.8%)', catalyst: 'SC제형 규격 전환 — 신뢰도 65 미만(파생주 확인필요)' },
      { driver_id: 'battery_rebound', strength: 42, driver_confidence: 44, derivative_match_status: 'NEEDS_CHECK', spec_upgrade_active: false, bottleneck_tags: [], regime: 'WEAK', momentum_5d: -1.9, foreign_flow_dir: 'OUTFLOW', inst_flow_dir: 'OUTFLOW', flow_summary: '외인 순매도 · 기관 순매도 (5일 평균 -1.9%)', catalyst: '단기 전기차 수요·실적 추정치 회복 지연(파생주 확인필요)' }
    ]
  };

  // (1) 레짐·역할별 가중치 튜닝 상수 테이블 (매크로 신호등 ALLOW / REDUCE / BLOCK 연동)
  const REGIME_WEIGHT_PROFILES = {
    ALLOW: {
      signal: 'ALLOW',
      label: '공격·추세 확장',
      shortLabel: 'ALLOW 공격추세',
      leader: { driver: 0.42, rerating: 0.32, smart: 0.26, overheat_mult: 1.0 },
      rerating: { roe: 0.32, upside: 0.30, driver: 0.25, trust: 0.13 },
      undervalued: { upside: 0.44, discount: 0.22, rerating: 0.34 },
      explosive: { min_score: 70, dilution_cap: 48 }
    },
    REDUCE: {
      signal: 'REDUCE',
      label: '균형·방어 전환',
      shortLabel: 'REDUCE 균형방어',
      leader: { driver: 0.34, rerating: 0.36, smart: 0.30, overheat_mult: 1.25 },
      rerating: { roe: 0.36, upside: 0.26, driver: 0.18, trust: 0.20 },
      undervalued: { upside: 0.36, discount: 0.28, rerating: 0.36 },
      explosive: { min_score: 73, dilution_cap: 44 }
    },
    BLOCK: {
      signal: 'BLOCK',
      label: '고방어·안전마진 우선',
      shortLabel: 'BLOCK 고방어',
      leader: { driver: 0.26, rerating: 0.38, smart: 0.36, overheat_mult: 1.50 },
      rerating: { roe: 0.40, upside: 0.22, driver: 0.12, trust: 0.26 },
      undervalued: { upside: 0.30, discount: 0.32, rerating: 0.38 },
      explosive: { min_score: 76, dilution_cap: 40 }
    }
  };

  function getRegimeWeightProfile(macroSignal = 'ALLOW') {
    const up = String(macroSignal || 'ALLOW').trim().toUpperCase();
    if (up === 'REDUCE') return REGIME_WEIGHT_PROFILES.REDUCE;
    if (up === 'BLOCK' || up === 'HOLD_OFF') return REGIME_WEIGHT_PROFILES.BLOCK;
    return REGIME_WEIGHT_PROFILES.ALLOW;
  }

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

  const FORWARD_BASIS_META = {
    CONSENSUS: { code: 'CONSENSUS', shortLabel: 'CONSENSUS · 컨센서스', pillClass: 'pill-green' },
    BACKLOG_BOOST: { code: 'BACKLOG_BOOST', shortLabel: 'BACKLOG_BOOST · 수주잔고', pillClass: 'pill-violet' },
    TREND_PROXY: { code: 'TREND_PROXY', shortLabel: 'TREND_PROXY · 추세60%', pillClass: 'pill-blue' },
    FALLBACK: { code: 'FALLBACK', shortLabel: 'FALLBACK · 보수폴백', pillClass: 'pill-neutral' }
  };

  const REVISION_TREND_META = {
    UP: { code: 'UP', label: '추정치 상향 ▲', shortLabel: '상향 ▲', mult: 1.03, pillClass: 'pill-green' },
    FLAT: { code: 'FLAT', label: '추정치 보합 ─', shortLabel: '보합 ─', mult: 1.00, pillClass: 'pill-neutral' },
    DOWN: { code: 'DOWN', label: '추정치 하향 ▼', shortLabel: '하향 ▼', mult: 0.94, pillClass: 'pill-red' }
  };

  // 선행 적정주가 과대평가 방지 가드레일 상수 (valuation_engine.py와 100% 동일)
  const FORWARD_GUARDRAILS = {
    ROE_MAX: 30.0,
    EPS_GROWTH_TREND_MAX: 35.0,
    EPS_GROWTH_CONS_MAX: 45.0,
    EPS_DAMPEN: 0.50,
    BPS_RETENTION: 0.45,
    RELATIVE_CAP_MULT: 1.15,
    SOFT_CAP_START_PCT: 50.0,
    SOFT_CAP_SLOPE: 0.35,
    HARD_CAP_UPSIDE_PCT: 70.0
  };

  // 오프라인/CORS 환경에서도 기본 5종목이 즉시 계산되도록 보장하는 내장 기준 스냅샷
  const BUILTIN_SNAPSHOT_STOCKS = [
    {
      ticker: '005930', name: '삼성전자', sector: '반도체', price: 177900, chg_pct: 2.24,
      eps: 31809, bps: 92903, per: 5.6, pbr: 1.92, div: 3.4, roe: 34.2,
      high_52w: 185000, ma20_price: 168500, ma60_price: 158000, ret_60d_pct: 14.5, rev_accel_pct: 19.2, opm_improve_pp: 3.8, turnover_surge_flag: true,
      target_per: 13.9, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 50, per: 15, pbr: 35 }, best_model: 'S-RIM', model_backtest_hit: 58.7,
      ai_val_reason: "최근 3년 백테스트 기준 'S-RIM' 설명력이 가장 높아 가중치(S-RIM 50% · PER 15% · PBR 35%)를 적용했습니다."
    },
    {
      ticker: '000660', name: 'SK하이닉스', sector: 'AI메모리', price: 1222000, chg_pct: 3.91,
      eps: 261625, bps: 433826, per: 4.67, pbr: 2.82, div: 1.92, roe: 60.3,
      high_52w: 1245000, ma20_price: 1052000, ma60_price: 965000, ret_60d_pct: 28.4, rev_accel_pct: 36.0, opm_improve_pp: 7.4, turnover_surge_flag: true,
      target_per: 7.0, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 60, per: 25, pbr: 15 }, best_model: 'S-RIM', model_backtest_hit: 69.4,
      ai_val_reason: "최근 3년 백테스트 기준 'S-RIM' 설명력이 가장 높아 가중치(S-RIM 60% · PER 25% · PBR 15%)를 적용했습니다."
    },
    {
      ticker: '353200', name: '대덕전자', sector: 'PCB/AI기판', price: 85300, chg_pct: 1.67,
      eps: 3556, bps: 19955, per: 23.96, pbr: 4.27, div: 0.6, roe: 17.8,
      high_52w: 94000, ma20_price: 81200, ma60_price: 78500, ret_60d_pct: 9.8, rev_accel_pct: 22.8, opm_improve_pp: 3.6, turnover_surge_flag: true,
      target_per: 39.8, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 25, per: 60, pbr: 15 }, best_model: '목표 PER', model_backtest_hit: 70.5,
      ai_val_reason: "최근 3년 백테스트 기준 '목표 PER' 설명력이 가장 높아 가중치(S-RIM 25% · PER 60% · PBR 15%)를 적용했습니다."
    },
    {
      ticker: '005380', name: '현대차', sector: '자동차', price: 264000, chg_pct: -0.75,
      eps: 28621, bps: 443872, per: 9.22, pbr: 0.59, div: 3.76, roe: 6.5,
      high_52w: 298000, ma20_price: 261000, ma60_price: 258000, ret_60d_pct: 2.8, rev_accel_pct: 4.2, opm_improve_pp: 0.3, turnover_surge_flag: false,
      target_per: 5.4, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 35, per: 50, pbr: 15 }, best_model: '목표 PER', model_backtest_hit: 58.5,
      ai_val_reason: "최근 3년 백테스트 기준 '목표 PER' 설명력이 가장 높아 가중치(S-RIM 35% · PER 50% · PBR 15%)를 적용했습니다."
    },
    {
      ticker: '003670', name: '포스코퓨처엠', sector: '배터리소재', price: 183900, chg_pct: -0.92,
      eps: 503, bps: 44777, per: 365.21, pbr: 4.1, div: 0.14, roe: 1.1,
      high_52w: 282000, ma20_price: 191000, ma60_price: 204000, ret_60d_pct: -9.5, rev_accel_pct: -12.0, opm_improve_pp: -2.8, turnover_surge_flag: false,
      target_per: 12.0, target_per_source: 'AI 3년 자동학습',
      weights_pct: { srim: 45, per: 35, pbr: 20 }, best_model: 'S-RIM', model_backtest_hit: 57.6,
      ai_val_reason: "최근 3년 백테스트 기준 'S-RIM' 설명력이 가장 높아 가중치(S-RIM 45% · PER 35% · PBR 20%)를 적용했습니다."
    }
  ];

  function toNum(v, fallback = 0) {
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return fallback;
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
    if (['반도체','하이닉스','삼성전자','기판','pcb','소부장','한미반도체','리노공업','이수페타시스','파두','대덕전자','hbm','메모리','db하이텍','테크윙','주성'].some((k) => txt.includes(k))) return 'semi';
    if (['배터리','2차전지','양극재','음극재','전해액','에코프로','포스코퓨처엠','lg에너지솔루션','엘앤에프','리튬','소재','코스모신소재','화학'].some((k) => txt.includes(k))) return 'battery';
    if (['방산','전력','변압기','전선','원전','자동차','기아','현대차','한화에어로','현대로템','electric','일렉트릭','중공업','에너빌리티','조선','항공우주','넥스원','한화에어로스페이스','ls electric','hd현대일렉트릭','효성중공업','두산에너빌리티','hd한국조선해양','한화오션','해운'].some((k) => txt.includes(k))) return 'ind';
    if (['금융','은행','증권','보험','지주','kb금융','신한','하나금융','밸류업','신한지주','하나금융지주','우리금융지주','메리츠금융지주','기업은행','삼성생명','삼성화재'].some((k) => txt.includes(k))) return 'fin';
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
    const explicitOneOff = Boolean(opts.oneOffProfitFlag || opts.one_off_profit_flag);
    let oneOffFlag = explicitOneOff;
    let oneOffReason = oneOffFlag ? '사용자/데이터 일회성 손익 방어 지정' : '';

    // 컨센서스(27E/28E) 기반 성장주(forward_eps_growth_2y >= 20% 또는 revision_trend === 'UP') 또는 수동 입력 시
    // 일회성 방어 캡(S-RIM/PBR-ROE의 1.6배 강제 축소)에서 예외 처리
    const rawFwdEpsG = opts.forwardEpsGrowth2y ?? opts.forward_eps_growth_2y;
    const fwdEpsG = (rawFwdEpsG !== undefined && rawFwdEpsG !== null && rawFwdEpsG !== '') ? Number(rawFwdEpsG) : NaN;
    const revTrendUpper = String(opts.revisionTrend ?? opts.revision_trend ?? '').trim().toUpperCase();
    const fwdBasisUpper = String(opts.forwardBasis ?? opts.forward_basis ?? '').trim().toUpperCase();
    const isManualOvr = Boolean(opts.isManualOverride || opts.is_manual_override);
    const isConsensusGrowth = Boolean(
      isManualOvr
      || (
        (fwdBasisUpper === '' || fwdBasisUpper === 'CONSENSUS')
        && ((Number.isFinite(fwdEpsG) && fwdEpsG >= 20) || revTrendUpper === 'UP')
      )
    );

    if (!oneOffFlag && opts.oneOffDefense) {
      if (resolvedRoePct > 35 && curPbr > 0 && curPbr < 1.2) {
        oneOffFlag = true;
        oneOffReason = '초고ROE 대비 저PBR(일회성 이익 의심) → PER 기여 축소';
      } else if (curPer > 0 && curPer < 3.5 && b > 0 && (e / b) > 0.35) {
        oneOffFlag = true;
        oneOffReason = '극저PER·급증EPS(일회성 이익 의심) → 자산가치 비중 확대';
      } else if (!isConsensusGrowth && perVal > 0 && srim > 0 && perVal > srim * 2.4 && resolvedRoePct < 25) {
        oneOffFlag = true;
        oneOffReason = '목표PER 괴리 과다(S-RIM 2.4배 초과) → 보수적 상한 방어';
      }
    }

    if (oneOffFlag && (explicitOneOff || !isConsensusGrowth) && perVal > 0 && (srim > 0 || pbrVal > 0)) {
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
   * (4) 선행성(Forward) 적정주가 산출:
   * - forward_roe_1y / forward_eps_growth_2y (컨센서스 우선, 없으면 최근 분기 추세 보수적 60% 할인 폴백)
   * - revision_trend ("UP" | "FLAT" | "DOWN") 최근 추정치 방향 가중치
   * - backlog_to_mcap (수주잔고/시총 비율, 없으면 null 폴백)
   * - forward_basis ("CONSENSUS" | "TREND_PROXY" | "BACKLOG_BOOST" | "FALLBACK")
   */
  function computeForwardValuation(stock, trailingCalc = null, reqPct = DEFAULT_REQ_RETURN_PCT) {
    const s = stock || {};
    const price = Math.max(1, toNum(s.price, 1));
    const eps = toNum(s.eps, 0);
    const bps = Math.max(0, toNum(s.bps, 0));
    const rawTrailingRoe = s.roe;
    const trailingRoeInput = rawTrailingRoe !== undefined && rawTrailingRoe !== null
      && Number.isFinite(Number(rawTrailingRoe)) && Number(rawTrailingRoe) > 0
      ? Number(rawTrailingRoe)
      : null;
    const trailingRoe = trailingRoeInput !== null
      ? trailingRoeInput
      : (bps > 0 ? clamp((eps / bps) * 100, -20, 35) : 8.0);
    const targetPer = Math.max(1, toNum(s.target_per, 12));
    const trailingFair = Math.max(
      1,
      toNum(trailingCalc?.fair_price ?? s.fair_price, price)
    );
    const wtObj = s.weights_pct || trailingCalc?.weights_used_pct || { srim: 45, per: 35, pbr: 20 };
    const weights = [
      toNum(wtObj.srim, 45) / 100,
      toNum(wtObj.per, 35) / 100,
      toNum(wtObj.pbr, 20) / 100
    ];
    const biasFactor = Number(clamp(toNum(s.bias_factor ?? trailingCalc?.bias_factor, 1.0), 0.75, 1.25).toFixed(3));

    // 1) 컨센서스 vs 최근 추세(보수적 60% 할인) vs 폴백
    const rawConsRoe = s.consensus_roe_1y ?? s.forward_roe_1y_consensus;
    const rawConsEpsG = s.consensus_eps_growth_2y ?? s.forward_eps_growth_2y_consensus;
    const hasConsensusRoe = rawConsRoe !== undefined && rawConsRoe !== null && Number.isFinite(Number(rawConsRoe));
    const hasConsensusEpsG = rawConsEpsG !== undefined && rawConsEpsG !== null && Number.isFinite(Number(rawConsEpsG));
    const hasConsensus = hasConsensusRoe || hasConsensusEpsG;

    const hasRevAccel = s.rev_accel_pct !== undefined && s.rev_accel_pct !== null && Number.isFinite(Number(s.rev_accel_pct));
    const hasOpmImp = s.opm_improve_pp !== undefined && s.opm_improve_pp !== null && Number.isFinite(Number(s.opm_improve_pp));
    const hasEpsG = s.eps_growth_pct !== undefined && s.eps_growth_pct !== null && Number.isFinite(Number(s.eps_growth_pct));
    const hasTrendProxy = hasRevAccel || hasOpmImp || hasEpsG;

    const revAccel = hasRevAccel ? Number(s.rev_accel_pct) : 0;
    const opmImp = hasOpmImp ? Number(s.opm_improve_pp) : 0;
    const epsG = hasEpsG ? Number(s.eps_growth_pct) : null;

    let forwardRoe1y;
    if (hasConsensusRoe) {
      forwardRoe1y = clamp(Number(rawConsRoe), -20, FORWARD_GUARDRAILS.ROE_MAX);
    } else if (hasTrendProxy) {
      const trendRoeDelta = (opmImp * 0.6 + revAccel * 0.08) * 0.50;
      const baseRoe = Math.min(trailingRoe, 28);
      forwardRoe1y = clamp(baseRoe + trendRoeDelta, -20, FORWARD_GUARDRAILS.ROE_MAX);
    } else {
      forwardRoe1y = clamp(trailingRoe, -20, FORWARD_GUARDRAILS.ROE_MAX);
    }
    forwardRoe1y = Number(forwardRoe1y.toFixed(1));

    let forwardEpsGrowth2y;
    if (hasConsensusEpsG) {
      forwardEpsGrowth2y = clamp(Number(rawConsEpsG), -35, FORWARD_GUARDRAILS.EPS_GROWTH_CONS_MAX);
    } else if (hasTrendProxy) {
      const rawTrendGrowth = epsG !== null ? epsG : (revAccel * 0.85 + opmImp * 2.5);
      forwardEpsGrowth2y = clamp(rawTrendGrowth * 0.50, -30, FORWARD_GUARDRAILS.EPS_GROWTH_TREND_MAX);
    } else {
      forwardEpsGrowth2y = trailingRoe > DEFAULT_REQ_RETURN_PCT
        ? clamp((trailingRoe - DEFAULT_REQ_RETURN_PCT) * 0.25, -15, 12)
        : 0.0;
    }
    forwardEpsGrowth2y = Number(forwardEpsGrowth2y.toFixed(1));

    // 2) revision_trend ("UP" | "FLAT" | "DOWN") — 컨센서스 명시 상향 시에만 소폭(1.03x) 반영, 추세/폴백 중복 곱셈 제거
    const explicitRev = String(s.revision_trend || '').trim().toUpperCase();
    let revisionTrend = 'FLAT';
    if (explicitRev === 'UP' || explicitRev === 'FLAT' || explicitRev === 'DOWN') {
      revisionTrend = explicitRev;
    } else if (
      forwardEpsGrowth2y >= 8.0
      || (hasRevAccel && revAccel >= 10.0 && opmImp >= 1.5)
      || (forwardRoe1y > trailingRoe + 1.5)
    ) {
      revisionTrend = 'UP';
    } else if (
      forwardEpsGrowth2y <= -6.0
      || (hasRevAccel && revAccel <= -5.0)
      || (hasOpmImp && opmImp <= -1.0)
      || (forwardRoe1y < trailingRoe - 1.5)
    ) {
      revisionTrend = 'DOWN';
    }
    const revMeta = REVISION_TREND_META[revisionTrend] || REVISION_TREND_META.FLAT;
    const revMult = revisionTrend === 'UP'
      ? (hasConsensus ? revMeta.mult : 1.0)
      : revMeta.mult;

    // 3) backlog_to_mcap (수주잔고/시총 비율, 없으면 null 폴백)
    const rawBacklog = s.backlog_to_mcap;
    const backlogToMcap = (rawBacklog !== undefined && rawBacklog !== null && Number.isFinite(Number(rawBacklog)) && Number(rawBacklog) >= 0)
      ? Number(Number(rawBacklog).toFixed(2))
      : null;
    const backlogBoostActive = backlogToMcap !== null && backlogToMcap >= 1.2;
    const backlogMult = backlogBoostActive
      ? Number((1 + clamp((backlogToMcap - 1.0) * 0.04, 0.02, 0.08)).toFixed(4))
      : 1.0;

    // 4) forward_basis 배지 결정
    const explicitBasis = String(s.forward_basis || '').trim().toUpperCase();
    const isManualOvr = Boolean(s.is_manual_override);
    let forwardBasis = 'FALLBACK';
    if (hasConsensus || explicitBasis === 'CONSENSUS') {
      forwardBasis = 'CONSENSUS';
    } else if (backlogBoostActive) {
      forwardBasis = 'BACKLOG_BOOST';
    } else if (hasTrendProxy) {
      forwardBasis = 'TREND_PROXY';
    }
    const basisMeta = FORWARD_BASIS_META[forwardBasis] || FORWARD_BASIS_META.FALLBACK;

    // 5) 선행 3대 모델 적정주가 산출 (보수적 EPS/BPS 반영률 상한 적용)
    const fwdEps = eps > 0
      ? eps * (1 + clamp(forwardEpsGrowth2y, -30, 40) / 100 * FORWARD_GUARDRAILS.EPS_DAMPEN)
      : 0;
    const fwdBps = bps > 0
      ? bps * (1 + clamp(forwardRoe1y, -15, FORWARD_GUARDRAILS.ROE_MAX) / 100 * FORWARD_GUARDRAILS.BPS_RETENTION)
      : 0;

    let fwdCalc = null;
    let rawForwardFair = 0;
    if (fwdEps > 0 || fwdBps > 0) {
      fwdCalc = computeFairPriceClient(
        price,
        fwdEps,
        fwdBps,
        forwardRoe1y,
        targetPer,
        reqPct,
        weights,
        {
          biasFactor: 1.0,
          oneOffDefense: s.one_off_defense !== undefined ? Boolean(s.one_off_defense) : true,
          oneOffProfitFlag: Boolean(s.one_off_profit_flag),
          sector: s.sector || '',
          preserveExactWeights: true,
          forward_eps_growth_2y: forwardEpsGrowth2y,
          revision_trend: revisionTrend,
          forward_basis: forwardBasis,
          is_manual_override: isManualOvr
        }
      );
      rawForwardFair = fwdCalc.fair_price;
    } else {
      rawForwardFair = trailingFair;
    }

    // 6) 과대평가 방지 가드레일: 기준 가중합 대비 +15% 상대캡 + 극단 괴리율(+50% 초과분 35% 체감, 최대 +70%) 소프트캡
    const preCapFair = rawForwardFair * revMult * backlogMult * biasFactor;
    const relCapFair = trailingFair * FORWARD_GUARDRAILS.RELATIVE_CAP_MULT;
    let guardedFair = trailingFair > 0 ? Math.min(preCapFair, relCapFair) : preCapFair;
    let capApplied = trailingFair > 0 && preCapFair > relCapFair;

    const rawGuardedUpside = price > 0 ? ((guardedFair / price) - 1) * 100 : 0;
    if (rawGuardedUpside > FORWARD_GUARDRAILS.SOFT_CAP_START_PCT) {
      const softUpside = Math.min(
        FORWARD_GUARDRAILS.HARD_CAP_UPSIDE_PCT,
        FORWARD_GUARDRAILS.SOFT_CAP_START_PCT
          + (rawGuardedUpside - FORWARD_GUARDRAILS.SOFT_CAP_START_PCT) * FORWARD_GUARDRAILS.SOFT_CAP_SLOPE
      );
      guardedFair = price * (1 + softUpside / 100);
      capApplied = true;
    }

    const round10 = (v) => Math.max(0, Math.round(v / 10) * 10);
    const forwardFairValue = round10(guardedFair);
    const effScale = rawForwardFair > 0 ? (forwardFairValue / rawForwardFair) : 1.0;
    const forwardSrimPrice = (fwdCalc && fwdCalc.srim_price) ? round10(fwdCalc.srim_price * effScale) : null;
    const forwardPerPrice = (fwdCalc && fwdCalc.per_price) ? round10(fwdCalc.per_price * effScale) : null;
    const forwardPbrPrice = (fwdCalc && fwdCalc.pbr_price) ? round10(fwdCalc.pbr_price * effScale) : null;

    const forwardUpsidePct = price > 0
      ? Number((((forwardFairValue / price) - 1) * 100).toFixed(1))
      : 0;
    const forwardVsTrailingGapPct = trailingFair > 0
      ? Number((((forwardFairValue / trailingFair) - 1) * 100).toFixed(1))
      : 0;

    return {
      forward_fair_value: forwardFairValue,
      forward_upside_pct: forwardUpsidePct,
      forward_srim_price: forwardSrimPrice,
      forward_per_price: forwardPerPrice,
      forward_pbr_price: forwardPbrPrice,
      forward_cap_applied: capApplied,
      forward_vs_trailing_gap_pct: forwardVsTrailingGapPct,
      forward_roe_1y: forwardRoe1y,
      forward_eps_growth_2y: forwardEpsGrowth2y,
      revision_trend: revisionTrend,
      revision_trend_meta: revMeta,
      backlog_to_mcap: backlogToMcap,
      forward_basis: forwardBasis,
      forward_basis_meta: basisMeta
    };
  }

  /**
   * 2층 엔진: 1~3년 폭발형 리레이팅 시나리오 전망 (computeReratingProjection)
   * - 1Y / 2Y / 3Y 각각 { conservative, base, explosive, conservative_pct, base_pct, explosive_pct, assumptions } 산출
   * - dilution_risk 또는 hard_filter 탈락 시 상단(explosive) 전망 비활성화
   */
  function computeReratingProjection(stock, driverCtx = null, macroSignal = 'ALLOW') {
    const s = stock || {};
    const price = Math.max(1, toNum(s.price, 1));
    const baseFair = Math.max(1, toNum(s.forward_fair_value ?? s.fair_price, price));
    const hf = s.hard_filter || evaluateHardFilter(s);
    const hardFilterFailed = Boolean(hf && (hf.excluded || hf.passed === false));
    const hasDilutionRisk = Boolean(
      s.dilution_risk
      || s.cb_bw_overhang
      || s.paid_in_capital_increase
      || toNum(s.share_dilution_pct, 0) >= 10
    );
    const upsideDisabled = hardFilterFailed || hasDilutionRisk;
    const disabledReason = hardFilterFailed
      ? `하드필터 탈락(${(hf.reasons && hf.reasons[0]) || '재무·상폐 리스크'}) → 상단 전망 비활성화`
      : hasDilutionRisk
        ? '유증·희석 리스크(DILUTION_RISK) → 폭발형 상단 전망 비활성화'
        : '';

    const sig = String(macroSignal || 'ALLOW').toUpperCase();
    const macroGrowthMult = sig === 'BLOCK' ? 0.78 : sig === 'REDUCE' ? 0.90 : 1.0;
    const macroMultipleMult = sig === 'BLOCK' ? 0.88 : sig === 'REDUCE' ? 0.94 : 1.0;

    const ctx = driverCtx || s.driver_context || findDriverContextByTicker(s.ticker);
    const bottleneckActive = Boolean(ctx && ctx.spec_upgrade_active && Array.isArray(ctx.bottleneck_tags) && ctx.bottleneck_tags.length > 0);
    const driverTag = bottleneckActive
      ? (ctx.bottleneck_tag || ctx.bottleneck_tags[0] || ctx.driver_name || '')
      : (ctx?.driver_name || s.sector || '업종 평균');

    const roe = toNum(s.forward_roe ?? s.forward_roe_1y ?? s.roe, 10);
    const rawConsG = s.consensus_eps_growth_2y ?? s.forward_eps_growth_2y;
    const hasConsG = rawConsG !== undefined && rawConsG !== null && Number.isFinite(Number(rawConsG));
    const revTrend = String(s.revision_trend || 'FLAT').toUpperCase();
    const backlog = toNum(s.backlog_to_mcap, 0);
    const expScore = toNum(s.explosive_rerating_score, 50);

    // 연간 이익 복합성장률 추정 (보수 / 기본 / 폭발)
    const rawAnnualG = hasConsG
      ? clamp(Number(rawConsG), -10, 32)
      : clamp((roe > 0 ? roe * 0.55 : 5), 4, 22);
    const gBase = Number((rawAnnualG * macroGrowthMult).toFixed(1));
    const gCons = Number(clamp(gBase * 0.50, -10, 14).toFixed(1));
    const driverBonusG = (bottleneckActive ? 7 : 0) + (revTrend === 'UP' ? 5 : 0) + (backlog >= 1.2 ? 4 : 0) + (expScore >= 70 ? 4 : 0);
    const gExp = Number(clamp((Math.max(gBase * 1.35, gBase + 8) + driverBonusG) * macroGrowthMult, 14, 42).toFixed(1));

    const round10 = (v) => Math.max(0, Math.round(v / 10) * 10);
    const pctVsPrice = (v) => Number((((v / price) - 1) * 100).toFixed(1));

    // 연차별 멀티플 리레이팅 계수 (보수 할인 / 기본 유지 / 폭발 재평가)
    const multTable = {
      1: { cons: 0.90, base: 1.00, exp: 1.12 },
      2: { cons: 0.87, base: 1.03, exp: 1.24 },
      3: { cons: 0.84, base: 1.06, exp: 1.36 }
    };
    const driverMultBoost = (bottleneckActive ? 1.06 : 1.0) * (backlog >= 1.5 ? 1.04 : 1.0) * macroMultipleMult;
    const hardPriceCapByYear = { 1: price * 1.9, 2: price * 2.5, 3: price * 3.2 };

    const buildYear = (yr) => {
      const m = multTable[yr];
      const anchor = Math.max(baseFair, price * 0.65);
      const consRaw = anchor * Math.pow(1 + gCons / 100, yr * 0.75) * m.cons;
      const baseRaw = anchor * Math.pow(1 + gBase / 100, yr * 0.82) * m.base;
      const conservative = round10(Math.min(consRaw, baseRaw));
      const base = round10(Math.max(baseRaw, conservative));

      let explosive = null;
      let explosivePct = null;
      if (!upsideDisabled) {
        const expRaw = Math.max(anchor, price) * Math.pow(1 + gExp / 100, yr * 0.85) * m.exp * driverMultBoost;
        const cappedExp = Math.min(expRaw, hardPriceCapByYear[yr]);
        explosive = round10(Math.max(cappedExp, base * 1.08));
        explosivePct = pctVsPrice(explosive);
      }

      const assumptions = upsideDisabled
        ? `${yr}Y 보수 EPS ${gCons >= 0 ? '+' : ''}${gCons}%/년 · 상단 비활성(${disabledReason})`
        : `${yr}Y EPS 연 ${gBase >= 0 ? '+' : ''}${gBase}%(폭발 +${gExp}%) · 멀티플 ${m.exp.toFixed(2)}x${bottleneckActive ? ` · ${driverTag}` : ''}`;

      return {
        year: yr,
        conservative,
        base,
        explosive,
        conservative_pct: pctVsPrice(conservative),
        base_pct: pctVsPrice(base),
        explosive_pct: explosivePct,
        assumptions
      };
    };

    const y1 = buildYear(1);
    const y2 = buildYear(2);
    const y3 = buildYear(3);

    const summaryParts = [];
    if (upsideDisabled) {
      summaryParts.push(disabledReason);
    } else {
      summaryParts.push(`연 EPS 기본 ${gBase >= 0 ? '+' : ''}${gBase}% · 폭발 +${gExp}%`);
      if (bottleneckActive) summaryParts.push(`병목(${driverTag})`);
      else if (revTrend === 'UP') summaryParts.push('추정치 상향');
      if (backlog >= 1.2) summaryParts.push(`수주/시총 ${backlog.toFixed(1)}x`);
      if (sig !== 'ALLOW') summaryParts.push(`매크로 ${sig} 할인`);
    }

    const horizon = { '1Y': y1, '2Y': y2, '3Y': y3 };
    return {
      enabled: !hardFilterFailed,
      upside_disabled: upsideDisabled,
      disabled_reason: disabledReason,
      macro_signal: sig,
      driver_tag: driverTag,
      growth_rates_pct: { conservative: gCons, base: gBase, explosive: upsideDisabled ? null : gExp },
      '1Y': y1,
      '2Y': y2,
      '3Y': y3,
      horizon,
      summary_assumption: summaryParts.join(' · ')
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
    const impairRaw = s.capital_impairment_pct;
    const impairPct = impairRaw !== undefined && impairRaw !== null && impairRaw !== '' ? Number(impairRaw) : NaN;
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
      } else if (/정리매매|상장폐지|투자주의환기/.test(nameStr)) {
        reasons.push('상폐기준(정리매매/환기종목)');
      } else {
        reasons.push('상폐기준(상폐위험 신호)');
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
   * (3-B) 미래체력 (rerating_score, 0~99) — 매크로 레짐(ALLOW/REDUCE/BLOCK) 가중치 튜닝 연동
   */
  function computeReratingScore(stock, driverStrength = 55, macroSignal = 'ALLOW') {
    const s = stock || {};
    const hf = s.hard_filter || evaluateHardFilter(s);
    const rw = getRegimeWeightProfile(macroSignal).rerating;
    const roe = toNum(s.roe, 8);
    const eps = toNum(s.eps, 1);
    const upside = toNum(s.upside_pct, 0);
    const hit = toNum(s.model_backtest_hit, 60);
    const div = toNum(s.div, 0);
    const drv = clamp(toNum(driverStrength, 55), 0, 100);

    // 0~100 정규화 4축 점수
    const roeNorm = clamp(46 + (roe - DEFAULT_REQ_RETURN_PCT) * 2.7, 0, 100);
    const valNorm = eps <= 0
      ? clamp(20 + upside * 0.25, 0, 34)
      : clamp(46 + upside * 1.15, 8, 100);
    const drvNorm = clamp(drv, 0, 100);
    const trustNorm = clamp(((hit - 45) / 35) * 65 + Math.min(div, 5) * 7.0, 12, 100);

    const roePart = roeNorm * rw.roe;
    const valPart = valNorm * rw.upside;
    const drvPart = drvNorm * rw.driver;
    const trustPart = trustNorm * rw.trust;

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
      regime_signal: getRegimeWeightProfile(macroSignal).signal,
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
      const bTags = Array.isArray(sig.bottleneck_tags) ? sig.bottleneck_tags : (Array.isArray(drv.bottleneck_tags) ? drv.bottleneck_tags : []);
      const specActive = sig.spec_upgrade_active !== undefined ? Boolean(sig.spec_upgrade_active) : Boolean(drv.spec_upgrade_active);
      const leaderHit = (drv.leaders || []).find((x) => padTicker(x.ticker) === t);
      if (leaderHit) {
        return {
          driver_id: drv.driver_id,
          driver_name: drv.name,
          role_type: 'LEADER',
          role_label: leaderHit.role || '대장주',
          strength: toNum(sig.strength, 55),
          regime: sig.regime || 'NEUTRAL',
          spec_upgrade_active: specActive,
          bottleneck_tags: bTags,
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
          bottleneck_tag: derivHit.bottleneck_tag || bTags[0] || '',
          strength: toNum(sig.strength, 55),
          regime: sig.regime || 'NEUTRAL',
          spec_upgrade_active: specActive,
          bottleneck_tags: bTags,
          catalyst: sig.catalyst || drv.summary || '',
          leaders: drv.leaders || []
        };
      }
    }
    return null;
  }

  /**
   * (3) 저평가 발굴 고도화: 섹터 대비 할인율 + 미래체력 결합 undervalued_score (매크로 레짐 가중치 적용) & VALUE_TRAP_WARN
   */
  function computeUndervaluedMetrics(stock, reratingScoreOverride = null, macroSignal = 'ALLOW') {
    const s = stock || {};
    const uw = getRegimeWeightProfile(macroSignal).undervalued;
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
      : toNum(s.rerating_score, computeReratingScore(s, 55, macroSignal).score);

    let sectorDiscountPct = 0;
    if (per > 0 && bench.per > 0) {
      sectorDiscountPct = clamp(((bench.per - per) / bench.per) * 100, -60, 60);
    } else if (pbr > 0 && bench.pbr > 0) {
      sectorDiscountPct = clamp(((bench.pbr - pbr) / bench.pbr) * 100, -60, 60);
    }
    sectorDiscountPct = Number(sectorDiscountPct.toFixed(1));

    const upsidePart = clamp(50 + upside * 0.9, 5, 99);
    const discPart = clamp(50 + sectorDiscountPct * 0.9, 10, 95);
    const rawUndervalued = uw.upside * upsidePart + uw.discount * discPart + uw.rerating * reratingScore;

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
      value_trap_reason: valueTrapReason,
      regime_signal: getRegimeWeightProfile(macroSignal).signal
    };
  }

  /**
   * (1) 대장주 신고가 근접도 및 20/60일 이격 과열 패널티 산출 (레짐별 overheat_mult 연동)
   */
  function computeLeaderMomentumMetrics(stock, sig = {}, macroSignal = 'ALLOW') {
    const profile = getRegimeWeightProfile(macroSignal);
    const price = Math.max(1, toNum(stock.price, 1));
    const high52w = toNum(stock.high_52w, 0);
    const ma20 = toNum(stock.ma20_price, 0);
    const ma60 = toNum(stock.ma60_price, 0);
    const mom5d = toNum(stock.momentum_5d ?? sig.momentum_5d, toNum(stock.chg_pct, 0));

    // 52주 신고가 근접도 (high_52w 미제공 시 5일 모멘텀 기반 안전 추정)
    const high52wRatio = high52w > 0
      ? Number(clamp(price / high52w, 0.35, 1.05).toFixed(3))
      : Number(clamp(0.86 + mom5d * 0.015, 0.65, 0.99).toFixed(3));

    let nearHighBonus = 0;
    if (high52wRatio >= 0.92) nearHighBonus = 8;
    else if (high52wRatio >= 0.85) nearHighBonus = 4;
    else if (high52wRatio < 0.70) nearHighBonus = -4;

    // 20일·60일 이동평균 이격도 (%)
    const disparity20dPct = ma20 > 0
      ? Number((((price / ma20) - 1) * 100).toFixed(1))
      : Number(clamp(mom5d * 2.1 + toNum(stock.chg_pct, 0) * 0.8, -15, 30).toFixed(1));
    const disparity60dPct = ma60 > 0
      ? Number((((price / ma60) - 1) * 100).toFixed(1))
      : Number(clamp(toNum(stock.ret_60d_pct, disparity20dPct * 1.35), -25, 45).toFixed(1));

    const p20 = disparity20dPct >= 18 ? 10 : disparity20dPct >= 12 ? 5 : 0;
    const p60 = disparity60dPct >= 28 ? 8 : disparity60dPct >= 18 ? 4 : 0;
    const overheatPenalty = Math.round(Math.min(20, (p20 + p60) * profile.leader.overheat_mult));

    return {
      high_52w_ratio: high52wRatio,
      near_high_bonus: nearHighBonus,
      disparity_20d_pct: disparity20dPct,
      disparity_60d_pct: disparity60dPct,
      overheat_penalty: overheatPenalty,
      momentum_5d: mom5d
    };
  }

  /**
   * (2) 병목 리레이팅(EXPLOSIVE_RERATING) 선별 & DILUTION_RISK 경고/점수 캡
   */
  function computeExplosiveRerating(stock, driverCtx = null, leader60dRet = null, macroSignal = 'ALLOW') {
    const s = stock || {};
    const hf = s.hard_filter || evaluateHardFilter(s);
    const ctx = driverCtx || s.driver_context || null;

    // 1) driver_signals 병목·규격상향 태그 일치 (최대 30점)
    const tags = Array.isArray(ctx?.bottleneck_tags) ? ctx.bottleneck_tags : [];
    const specActive = Boolean(ctx?.spec_upgrade_active);
    const bottleneckMatched = specActive && tags.length > 0;
    const drvStr = toNum(ctx?.strength, 55);
    const bottleneckPts = bottleneckMatched ? (drvStr >= 70 ? 30 : 20) : 0;

    // 2) 최근 분기 매출 가속도 + 영업이익률 개선 신호 (최대 28점)
    const revAccel = s.rev_accel_pct !== undefined && s.rev_accel_pct !== null
      ? toNum(s.rev_accel_pct, 0)
      : Number(clamp((toNum(s.roe, 8) - 10) * 0.9, -10, 22).toFixed(1));
    const opmImprove = s.opm_improve_pp !== undefined && s.opm_improve_pp !== null
      ? toNum(s.opm_improve_pp, 0)
      : Number(clamp((toNum(s.roe, 8) - 12) * 0.2, -3, 5).toFixed(1));
    const revPts = revAccel > 0 ? clamp(revAccel * 0.65, 0, 14) : 0;
    const opmPts = opmImprove > 0 ? clamp(opmImprove * 3.5, 0, 14) : 0;

    // 3) 대장주 대비 60일 수익률 괴리율 + 거래대금 급증 플래그 (최대 27점)
    const stock60d = toNum(s.ret_60d_pct, toNum(s.chg_pct, 0) * 3.0);
    const refLeader60d = leader60dRet !== null && Number.isFinite(Number(leader60dRet))
      ? Number(leader60dRet)
      : (ctx?.role_type === 'DERIVATIVE' ? stock60d + 10.0 : stock60d);
    const gapVsLeader60d = Number((refLeader60d - stock60d).toFixed(1)); // 양수 = 대장주 대비 후발 괴리(따라잡기 여력)
    const catchupPts = gapVsLeader60d >= 8
      ? clamp(8 + (gapVsLeader60d - 8) * 0.6, 8, 15)
      : (stock60d >= 10 && ctx?.role_type === 'LEADER' ? 10 : clamp(gapVsLeader60d * 0.6, 0, 7));

    const volRatio = toNum(s.volume_ratio_20d, 1.0);
    const turnoverSurgeFlag = Boolean(s.turnover_surge_flag) || volRatio >= 1.8;
    const surgePts = turnoverSurgeFlag ? 12 : 0;

    // 4) 미래체력·안전마진 보강 (최대 15점)
    const rrScore = toNum(s.rerating_score, computeReratingScore(s, drvStr, macroSignal).score);
    const healthPts = clamp((rrScore - 45) * 0.35 + (toNum(s.upside_pct, 0) > 0 ? 4 : 0), 0, 15);

    // 5) 희석/유증 경고 (DILUTION_RISK) 탐지 및 점수 캡
    const dilutionPct = toNum(s.share_dilution_pct, 0);
    const nameMemo = `${s.name || ''} ${s.memo || ''}`;
    const dilutionRisk = Boolean(
      s.dilution_risk ||
      s.cb_bw_overhang ||
      s.paid_in_capital_increase ||
      dilutionPct >= 10 ||
      /유상증자|전환사채|신주인수권|희석/.test(nameMemo)
    );
    let dilutionReason = '';
    if (dilutionRisk) {
      if (s.paid_in_capital_increase) dilutionReason = '유상증자 진행/예고';
      else if (s.cb_bw_overhang) dilutionReason = 'CB/BW 대규모 오버행';
      else if (dilutionPct >= 10) dilutionReason = `주식수 희석률 ${dilutionPct.toFixed(1)}%`;
      else dilutionReason = '유증·희석 리스크 경고';
    }

    const regimeProf = getRegimeWeightProfile(macroSignal);
    const expCfg = regimeProf.explosive || { min_score: 70, dilution_cap: 48 };
    let score = Math.round(clamp(bottleneckPts + revPts + opmPts + catchupPts + surgePts + healthPts, 0, 99));
    if (hf.excluded) {
      score = Math.min(score, 15);
    } else if (dilutionRisk) {
      score = Math.min(score, expCfg.dilution_cap);
    }

    const accelSignal = revAccel >= 10 && opmImprove >= 1.5;
    const catchupSurgeSignal = gapVsLeader60d >= 8 && turnoverSurgeFlag;
    const explosiveSignalCount = Number(bottleneckMatched) + Number(accelSignal) + Number(catchupSurgeSignal);

    const qualified = Boolean(
      hf.passed
      && !dilutionRisk
      && score >= expCfg.min_score
      && (bottleneckMatched || explosiveSignalCount >= 2)
    );
    const reasons = [];
    if (bottleneckMatched) reasons.push(`병목태그(${ctx.bottleneck_tag || tags[0]})`);
    if (accelSignal) reasons.push(`매출+${revAccel}%·OPM+${opmImprove}%p`);
    if (gapVsLeader60d >= 8) reasons.push(`대장주60D괴리 +${gapVsLeader60d}%p`);
    if (turnoverSurgeFlag) reasons.push('거래대금 급증');
    if (dilutionRisk) reasons.push(`DILUTION_RISK(${dilutionReason})`);

    const dropReasons = [];
    if (hf.excluded) dropReasons.push('하드필터 배제');
    if (dilutionRisk) dropReasons.push(`희석리스크(${dilutionReason || 'DILUTION_RISK'})`);
    if (score < expCfg.min_score) dropReasons.push(`폭발점수 미달(${score}<${expCfg.min_score}점)`);
    if (!bottleneckMatched && explosiveSignalCount < 2) {
      dropReasons.push(`병목·가속 시그널 부족(${explosiveSignalCount}/3)`);
    }

    return {
      explosive_rerating_score: score,
      explosive_rerating_flag: qualified,
      explosive_min_score: expCfg.min_score,
      explosive_signal_count: explosiveSignalCount,
      drop_reasons: dropReasons,
      regime_signal: regimeProf.signal,
      bottleneck_matched: bottleneckMatched,
      matched_bottleneck_tags: tags,
      rev_accel_pct: revAccel,
      opm_improve_pp: opmImprove,
      ret_60d_pct: stock60d,
      ret_60d_gap_vs_leader: gapVsLeader60d,
      turnover_surge_flag: turnoverSurgeFlag,
      dilution_risk: dilutionRisk,
      dilution_reason: dilutionReason,
      explosive_reasons: reasons
    };
  }

  /**
   * (2) 드라이버 시그널 + 3대 적정주가 + 하드 필터 + 레짐 가중치 + 20/60일 과열 + 파생주 승격 + 병목 리레이팅
   */
  function buildLeaderTop3AndDerivatives(snapshotStocks, driverMap, driverSignals, selectedDriverId = 'ALL', macroSignal = 'ALLOW') {
    const dm = driverMap || BUILTIN_DRIVER_MAP;
    const ds = driverSignals || BUILTIN_DRIVER_SIGNALS;
    const sigMap = buildDriverSignalIndex(ds);
    const confThreshold = toNum(ds.confidence_threshold ?? dm.confidence_threshold, DRIVER_CONFIDENCE_THRESHOLD);
    const regimeProfile = getRegimeWeightProfile(macroSignal);
    const lw = regimeProfile.leader;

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
      const key = padTicker(s.ticker);
      // 로컬/실시간 스냅샷에 있는 종목은 내장 스냅샷의 구버전 추세 필드를 섞지 않고 그대로 사용해 경로별 불일치 제거
      snapMap.set(key, { ...s, _snapOrigin: s._snapOrigin || 'local-json' });
    });

    const evalCandidate = (entry, drv, sig, driverConfidence, derivMatchStatus, roleType, leader60dRef = null) => {
      const t = padTicker(entry.ticker);
      const hit = snapMap.get(t) || null;
      const tier = hit
        ? (hit.kr_fallback_tier || (hit._snapOrigin === 'live' ? 1 : hit._snapOrigin === 'local-json' ? 2 : 3))
        : 3;
      const evaluated = evaluateStockRecord(
        { ticker: t, name: entry.name, target_per: 'auto', kr_fallback_tier: tier },
        hit,
        DEFAULT_REQ_RETURN_PCT,
        macroSignal
      );
      const hardFilter = evaluateHardFilter({ ...hit, ...evaluated });
      const rerating = computeReratingScore({ ...evaluated, hard_filter: hardFilter }, sig.strength, macroSignal);
      const smartScore = computeSmartScore(evaluated.upside_pct, evaluated.roe, evaluated.model_backtest_hit || 60);
      const momMeta = computeLeaderMomentumMetrics({ ...hit, ...evaluated }, sig, macroSignal);
      const bTags = Array.isArray(sig.bottleneck_tags) ? sig.bottleneck_tags : (Array.isArray(drv.bottleneck_tags) ? drv.bottleneck_tags : []);
      const specActive = sig.spec_upgrade_active !== undefined ? Boolean(sig.spec_upgrade_active) : Boolean(drv.spec_upgrade_active);
      const drvCtx = {
        driver_id: drv.driver_id,
        driver_name: drv.name,
        role_type: roleType,
        strength: toNum(sig.strength, 55),
        spec_upgrade_active: specActive,
        bottleneck_tags: bTags,
        bottleneck_tag: entry.bottleneck_tag || bTags[0] || ''
      };
      const explosive = computeExplosiveRerating(
        { ...hit, ...evaluated, hard_filter: hardFilter, rerating_score: rerating.score },
        drvCtx,
        leader60dRef,
        macroSignal
      );

      const leaderScore = hardFilter.excluded
        ? 0
        : Math.round(clamp(
          sig.strength * lw.driver
          + rerating.score * lw.rerating
          + smartScore * lw.smart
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
        spec_upgrade_active: specActive,
        bottleneck_tags: bTags,
        high_52w_ratio: momMeta.high_52w_ratio,
        near_high_bonus: momMeta.near_high_bonus,
        disparity_20d_pct: momMeta.disparity_20d_pct,
        disparity_60d_pct: momMeta.disparity_60d_pct,
        overheat_penalty: momMeta.overheat_penalty,
        leader_shift_flag: false,
        leader_shift_reason: '',
        derivative_promotion_flag: false,
        promotion_reason: '',
        promoted_candidate: false,
        hard_filter: hardFilter,
        kr_fallback: resolveKrFallbackTier(hit?.fallback_tier || tier),
        kr_fallback_tier: tier,
        rerating_score: rerating.score,
        rerating,
        smart_score: smartScore,
        leader_score: leaderScore,
        ...explosive
      };
    };

    const driversRanked = [];
    const leaderPool = [];
    const explosivePool = [];
    const allCandMap = new Map();
    let hardFilterExcludedCount = 0;

    (dm.drivers || []).forEach((drv) => {
      const sig = sigMap.get(drv.driver_id) || {
        driver_id: drv.driver_id,
        strength: 55,
        driver_confidence: toNum(drv.base_confidence, 60),
        spec_upgrade_active: Boolean(drv.spec_upgrade_active),
        bottleneck_tags: drv.bottleneck_tags || [],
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

      const leadersEval = (drv.leaders || []).map((l) => evalCandidate(l, drv, sig, driverConfidence, derivMatchStatus, 'LEADER', null));
      const safeLeaders = leadersEval.filter((x) => x.hard_filter.passed).sort((a, b) => b.leader_score - a.leader_score);
      const leader60dRef = safeLeaders[0] ? safeLeaders[0].ret_60d_pct : null;

      const derivsEval = (drv.derivatives || []).map((d) => evalCandidate(d, drv, sig, driverConfidence, derivMatchStatus, 'DERIVATIVE', leader60dRef));
      const safeDerivs = derivsEval.filter((x) => x.hard_filter.passed).sort((a, b) => (b.explosive_rerating_score - a.explosive_rerating_score) || (b.rerating_score - a.rerating_score));

      hardFilterExcludedCount += leadersEval.filter((x) => x.hard_filter.excluded).length;
      hardFilterExcludedCount += derivsEval.filter((x) => x.hard_filter.excluded).length;

      // 1위 과열 패널티 또는 2위 추세/체력 역전 시 leader_shift_flag & 파생주 승격 신호
      if (safeLeaders.length >= 2) {
        const l1 = safeLeaders[0];
        const l2 = safeLeaders[1];
        const gap = l1.leader_score - l2.leader_score;
        const trendOvertake = (l1.overheat_penalty >= 6 && l2.overheat_penalty < l1.overheat_penalty)
          || (l2.high_52w_ratio > l1.high_52w_ratio && l2.overheat_penalty <= l1.overheat_penalty)
          || (l2.chg_pct > l1.chg_pct + 0.8 && l2.rerating_score >= l1.rerating_score);
        if (gap <= 10 && trendOvertake) {
          l2.leader_shift_flag = true;
          l2.leader_shift_reason = l1.overheat_penalty >= 6
            ? `1위 ${l1.name} 이격 과열(-${l1.overheat_penalty}점) → 2위 승격 시그널`
            : `${l1.name} 대비 격차 ${gap}점 · 추세/체력 역전 임박`;
          l1.leader_shift_flag = true;
          l1.leader_shift_reason = l1.overheat_penalty >= 6
            ? `20/60일 이격 과열(-${l1.overheat_penalty}점) · 2위 ${l2.name} 승격 경계`
            : `2위 ${l2.name} 추격(격차 ${gap}점 · 추세/체력 우위)`;
        }
      }

      // 드라이버 내 대장주 20/60일 이격 과열 발생 시 → 2위 승격(leader_shift_flag) 및 파생주 승격(derivative_promotion_flag) 노출
      const overheatedLeader = safeLeaders.find((l) => l.overheat_penalty >= 6);
      if (overheatedLeader && safeLeaders[0]) {
        if (safeLeaders[0].ticker !== overheatedLeader.ticker) {
          safeLeaders[0].leader_shift_flag = true;
          safeLeaders[0].leader_shift_reason = `${overheatedLeader.name} 20/60일 이격 과열(-${overheatedLeader.overheat_penalty}점) → 2위 대장주 승격`;
        }
        const promotable = safeDerivs.filter((d) => d.overheat_penalty === 0 && (d.rerating_score >= 65 || d.explosive_rerating_flag));
        if (promotable.length) {
          promotable.forEach((d) => { d.promoted_candidate = true; });
          safeLeaders[0].derivative_promotion_flag = true;
          safeLeaders[0].promotion_reason = `${overheatedLeader.name} 이격 과열(-${overheatedLeader.overheat_penalty}점) → 파생주 ${promotable[0].name} 승격 후보`;
        }
      }

      [...safeLeaders, ...safeDerivs].forEach((cand) => {
        if (cand.explosive_rerating_flag) explosivePool.push(cand);
        const key = padTicker(cand.ticker);
        const prev = allCandMap.get(key);
        if (!prev || toNum(cand.explosive_rerating_score) > toNum(prev.explosive_rerating_score)) {
          allCandMap.set(key, cand);
        }
      });

      driversRanked.push({
        driver_id: drv.driver_id,
        name: drv.name,
        sector_key: drv.sector_key,
        strength: toNum(sig.strength, 55),
        driver_confidence: driverConfidence,
        derivative_match_status: derivMatchStatus,
        spec_upgrade_active: Boolean(sig.spec_upgrade_active ?? drv.spec_upgrade_active),
        bottleneck_tags: Array.isArray(sig.bottleneck_tags) ? sig.bottleneck_tags : (drv.bottleneck_tags || []),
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
    // TOP 3 내 2·3위의 추세/수급 역전 또는 1위 이격 과열 시 leader_shift_flag 노출
    if (top3.length >= 2) {
      const rank1 = top3[0];
      const flowRank = { INFLOW: 2, MIXED: 1, OUTFLOW: 0 };
      for (let i = 1; i < top3.length; i += 1) {
        const ch = top3[i];
        const gap = rank1.leader_score - ch.leader_score;
        const chFlow = flowRank[ch.driver_foreign_flow] ?? 1;
        const r1Flow = flowRank[rank1.driver_foreign_flow] ?? 1;
        const momBetter = ch.driver_momentum_5d > rank1.driver_momentum_5d || ch.high_52w_ratio > rank1.high_52w_ratio + 0.02;
        const flowOrOverheatBetter = chFlow > r1Flow || (rank1.overheat_penalty >= 6 && ch.overheat_penalty < rank1.overheat_penalty) || (chFlow === r1Flow && ch.rerating_score > rank1.rerating_score);
        if (gap <= 10 && (momBetter || flowOrOverheatBetter)) {
          ch.leader_shift_flag = true;
          ch.leader_shift_reason = rank1.overheat_penalty >= 6 && ch.overheat_penalty < rank1.overheat_penalty
            ? `1위 ${rank1.name} 이격 과열(-${rank1.overheat_penalty}점) → TOP ${i + 1} 승격 후보`
            : `TOP ${i + 1} ${ch.name} 추세·수급 역전 조짐 (1위와 ${gap}점차)`;
        }
      }
    }

    const dedupExplosive = [];
    const seenT = new Set();
    explosivePool
      .sort((a, b) => (b.explosive_rerating_score - a.explosive_rerating_score) || (b.rerating_score - a.rerating_score))
      .forEach((c) => {
        if (!seenT.has(c.ticker)) {
          seenT.add(c.ticker);
          dedupExplosive.push(c);
        }
      });

    return {
      updated_at: ds.updated_at || dm.updated_at || '',
      confidence_threshold: confThreshold,
      regime_profile: regimeProfile,
      drivers: driversRanked,
      top3,
      explosive_candidates: dedupExplosive,
      all_candidates: Array.from(allCandMap.values()),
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
   * Python 수집기 생성 컨센서스 캐시(./data/consensus_cache.json) 로드
   * - 브라우저 CORS 크롤링 대신 2026E/2027E/2028E 추정치 및 선행 적정주가 우선 제공
   */
  async function loadConsensusCache(forceReload = false) {
    if (consensusCacheLoaded && !forceReload) {
      return {
        ...consensusCacheMeta,
        tickers: Object.fromEntries(consensusCacheMap.entries())
      };
    }
    const fetched = await fetchJsonSafe(`./data/consensus_cache.json?t=${Date.now()}`, 3500);
    if (fetched && fetched.tickers && typeof fetched.tickers === 'object') {
      Object.entries(fetched.tickers).forEach(([rawTk, entry]) => {
        if (!entry || typeof entry !== 'object') return;
        const tk = padTicker(entry.ticker || rawTk);
        if (!tk) return;
        consensusCacheMap.set(tk, {
          ...entry,
          ticker: tk,
          _snapOrigin: 'consensus-cache',
          _fromConsensusCache: true
        });
      });
      consensusCacheLoaded = true;
      sectorTop10CacheKey = '';
      consensusCacheMeta = {
        updated_at: fetched.updated_at || '',
        stale_fallback: Boolean(fetched.stale_fallback),
        source: 'local-json'
      };
    } else {
      consensusCacheLoaded = true;
      sectorTop10CacheKey = '';
      consensusCacheMeta = {
        updated_at: '내장 컨센서스 캐시',
        stale_fallback: true,
        source: 'builtin-fallback'
      };
    }
    return {
      ...consensusCacheMeta,
      tickers: Object.fromEntries(consensusCacheMap.entries())
    };
  }

  function getConsensusCacheEntry(tickerOrName) {
    const raw = String(tickerOrName || '').trim();
    if (!raw) return null;
    const digits = raw.replace(/[^0-9]/g, '');
    if (digits.length === 6) {
      const byTk = consensusCacheMap.get(digits);
      if (byTk) return byTk;
    }
    const qLower = raw.toLowerCase();
    for (const entry of consensusCacheMap.values()) {
      if (String(entry.name || '').toLowerCase() === qLower) return entry;
    }
    for (const entry of consensusCacheMap.values()) {
      if (String(entry.name || '').toLowerCase().includes(qLower)) return entry;
    }
    return null;
  }

  /**
   * 코스피·코스닥 전 상장 종목 경량 마스터 인덱스(./data/krx_universe_index.json) 로드
   * - 수천 건 로드 시에도 메인 스레드 블로킹을 막기 위해 Map 즉시 구축 + 초성 인덱스 청크 지연 보강
   */
  function scheduleChunkedChoseongIndex(items, chunkSize = 500) {
    let offset = 0;
    const step = () => {
      const end = Math.min(offset + chunkSize, items.length);
      for (let i = offset; i < end; i += 1) {
        const it = items[i];
        if (it && it._chosung === undefined) {
          it._chosung = extractChoseong(it.name);
        }
      }
      offset = end;
      if (offset < items.length) {
        setTimeout(step, 0);
      }
    };
    // 상위 시총 1개 청크는 즉시 색인, 나머지는 이벤트 루프 양보
    step();
  }

  async function loadUniverseIndex(forceReload = false) {
    if (universeIndexLoaded && !forceReload) {
      return { ...universeIndexMeta, stocks: universeStocksList };
    }
    const fetched = await fetchJsonSafe(`./data/krx_universe_index.json?t=${Date.now()}`, 5000);
    if (fetched && Array.isArray(fetched.stocks) && fetched.stocks.length > 0) {
      universeIndexMap.clear();
      universeNameMap.clear();
      const cleaned = [];
      for (let i = 0; i < fetched.stocks.length; i += 1) {
        const raw = fetched.stocks[i];
        if (!raw || typeof raw !== 'object') continue;
        const tk = padTicker(raw.ticker);
        if (!tk || !raw.name) continue;
        const nmLower = String(raw.name).toLowerCase();
        const item = {
          ...raw,
          ticker: tk,
          _nameLower: nmLower,
          _snapOrigin: 'krx-universe',
          _fromUniverseIndex: true
        };
        universeIndexMap.set(tk, item);
        if (!universeNameMap.has(nmLower)) universeNameMap.set(nmLower, item);
        cleaned.push(item);
      }
      universeStocksList = cleaned;
      searchPoolDirty = true;
      sectorTop10CacheKey = '';
      universeIndexLoaded = true;
      scheduleChunkedChoseongIndex(cleaned, 500);
      universeIndexMeta = {
        updated_at: fetched.updated_at || '',
        stale_fallback: Boolean(fetched.stale_fallback),
        total_count: cleaned.length,
        kospi_count: toNum(fetched.kospi_count, cleaned.filter((x) => x.market === 'KOSPI').length),
        kosdaq_count: toNum(fetched.kosdaq_count, cleaned.filter((x) => x.market === 'KOSDAQ').length),
        source: 'local-json'
      };
    } else {
      universeIndexLoaded = true;
      if (!universeStocksList.length) {
        // 인덱스 파일 로드 실패 시 내장 프로파일로 최소 인덱스 구성
        const fallbackMap = new Map();
        Object.values(BUILTIN_DRIVER_PROFILES).forEach((s) => {
          const tk = padTicker(s.ticker);
          fallbackMap.set(tk, { ...s, ticker: tk, market: 'KOSPI', _nameLower: String(s.name).toLowerCase(), _chosung: extractChoseong(s.name), _snapOrigin: 'builtin-universe', _fromUniverseIndex: true });
        });
        Object.entries(KNOWN_STOCKS).forEach(([nm, info]) => {
          const tk = padTicker(info.ticker);
          if (!fallbackMap.has(tk)) {
            fallbackMap.set(tk, { ticker: tk, name: nm, sector: info.sector, market: 'KOSPI', price: 0, _nameLower: nm.toLowerCase(), _chosung: extractChoseong(nm), _snapOrigin: 'builtin-universe', _fromUniverseIndex: true });
          }
        });
        universeIndexMap.clear();
        universeNameMap.clear();
        fallbackMap.forEach((v, k) => {
          universeIndexMap.set(k, v);
          universeNameMap.set(v._nameLower, v);
        });
        universeStocksList = Array.from(fallbackMap.values());
        searchPoolDirty = true;
      }
      universeIndexMeta = {
        updated_at: '내장 유니버스 폴백',
        stale_fallback: true,
        total_count: universeStocksList.length,
        kospi_count: universeStocksList.filter((x) => x.market === 'KOSPI').length,
        kosdaq_count: universeStocksList.filter((x) => x.market === 'KOSDAQ').length,
        source: 'builtin-fallback'
      };
    }
    return { ...universeIndexMeta, stocks: universeStocksList };
  }

  function getUniverseIndexEntry(tickerOrName) {
    const raw = String(tickerOrName || '').trim();
    if (!raw) return null;
    const digits = raw.replace(/[^0-9]/g, '');
    if (digits.length === 6) {
      const byTk = universeIndexMap.get(digits);
      if (byTk) return byTk;
    }
    const qLower = raw.toLowerCase();
    const exactByName = universeNameMap.get(qLower);
    if (exactByName) return exactByName;

    const chosungMode = isChoseongQuery(raw);
    for (let i = 0; i < universeStocksList.length; i += 1) {
      const entry = universeStocksList[i];
      if ((entry._nameLower || String(entry.name || '').toLowerCase()).includes(qLower)) return entry;
      if (chosungMode) {
        const ch = entry._chosung !== undefined ? entry._chosung : (entry._chosung = extractChoseong(entry.name));
        if (ch.includes(raw)) return entry;
      }
    }
    return null;
  }

  function ensureSearchPoolCache() {
    if (!searchPoolDirty && Array.isArray(searchPoolCache)) return searchPoolCache;
    const merged = new Map();
    const addCandidate = (entry, priority) => {
      if (!entry) return;
      const tk = padTicker(entry.ticker);
      if (!tk || !entry.name) return;
      const prev = merged.get(tk);
      if (!prev || priority < prev._prio) {
        const nm = String(entry.name);
        merged.set(tk, {
          ticker: tk,
          name: nm,
          _nameLower: entry._nameLower || nm.toLowerCase(),
          _chosung: entry._chosung !== undefined ? entry._chosung : undefined,
          market: entry.market || prev?.market || 'KOSPI',
          sector: entry.sector || prev?.sector || '국내주식',
          price: toNum(entry.price, prev?.price || 0),
          market_cap_eok: toNum(entry.market_cap_eok, prev?.market_cap_eok || 0),
          has_consensus: Boolean(entry._fromConsensusCache || prev?.has_consensus),
          _prio: priority
        });
      }
    };

    consensusCacheMap.forEach((v) => addCandidate(v, 1));
    snapshotStocksCache.forEach((v) => addCandidate(v, 2));
    for (let i = 0; i < universeStocksList.length; i += 1) addCandidate(universeStocksList[i], 3);
    Object.values(BUILTIN_DRIVER_PROFILES).forEach((v) => addCandidate(v, 4));
    Object.entries(KNOWN_STOCKS).forEach(([nm, info]) => addCandidate({ ticker: info.ticker, name: nm, sector: info.sector }, 5));

    searchPoolCache = Array.from(merged.values()).sort(
      (a, b) => (a._prio - b._prio) || (b.market_cap_eok - a.market_cap_eok)
    );
    searchPoolDirty = false;
    return searchPoolCache;
  }

  /**
   * 0ms 자동완성·에이전트 탐색: 6자리 코드 · 종목명 · 초성 · 부분일치 지원
   * ([consensus_cache → valuation_data → krx_universe_index → BUILTIN] Map 캐시 기반)
   */
  function searchUniverseIndex(query, limit = 10) {
    const all = ensureSearchPoolCache();
    const rawQ = String(query || '').trim();
    if (!rawQ) return all.slice(0, limit);

    const q = rawQ.toLowerCase();
    const qDigits = q.replace(/[^0-9]/g, '');
    const chosungMode = isChoseongQuery(rawQ);

    const hits = [];
    for (let i = 0; i < all.length; i += 1) {
      const s = all[i];
      let matched = s._nameLower.includes(q) || (qDigits && s.ticker.includes(qDigits)) || s.ticker.includes(q);
      if (!matched && chosungMode) {
        if (s._chosung === undefined) s._chosung = extractChoseong(s.name);
        matched = s._chosung.includes(rawQ);
      }
      if (matched) hits.push(s);
    }

    hits.sort((a, b) => {
      const aExact = Number(a._nameLower === q || (qDigits && a.ticker === qDigits) || (chosungMode && a._chosung === rawQ));
      const bExact = Number(b._nameLower === q || (qDigits && b.ticker === qDigits) || (chosungMode && b._chosung === rawQ));
      if (aExact !== bExact) return bExact - aExact;
      const aStarts = Number(a._nameLower.startsWith(q) || (qDigits && a.ticker.startsWith(qDigits)) || (chosungMode && (a._chosung || '').startsWith(rawQ)));
      const bStarts = Number(b._nameLower.startsWith(q) || (qDigits && b.ticker.startsWith(qDigits)) || (chosungMode && (b._chosung || '').startsWith(rawQ)));
      if (aStarts !== bStarts) return bStarts - aStarts;
      if (a._prio !== b._prio) return a._prio - b._prio;
      return b.market_cap_eok - a.market_cap_eok;
    });
    return hits.slice(0, limit);
  }

  /**
   * 로컬 정적 스냅샷(./data/valuation_data.json) + 컨센서스 캐시 + 전종목 마스터 인덱스 병렬 로드
   * -> 실패 시 내장 기준 스냅샷 폴백
   */
  async function loadLocalValuationSnapshot(macroSignal = 'ALLOW') {
    const [fetched, consensusCache, universeIndex] = await Promise.all([
      fetchJsonSafe(`./data/valuation_data.json?t=${Date.now()}`, 3500),
      loadConsensusCache(true),
      loadUniverseIndex(true)
    ]);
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
      snapshotStocksCache = taggedStocks;
      searchPoolDirty = true;
      sectorTop10CacheKey = '';
      return {
        generated_at: fetched.updated_at || fetched.generated_at || '',
        updated_at: fetched.updated_at || fetched.generated_at || '',
        stale_fallback: Boolean(fetched.stale_fallback),
        stale_reason: fetched.stale_reason || '',
        required_return_pct: toNum(fetched.required_return_pct, DEFAULT_REQ_RETURN_PCT),
        stocks: taggedStocks,
        consensus_cache: consensusCache,
        universe_index: universeIndex,
        by_sector: fetched.valuation.ai_undervalued_by_sector?.by_sector || {},
        scanned_universe_count: toNum(fetched.valuation.ai_undervalued_by_sector?.scanned_universe_count, fetched.valuation.stocks.length),
        hard_filter_excluded_count: toNum(fetched.valuation.ai_undervalued_by_sector?.hard_filter_excluded_count, 0),
        source: 'local-json'
      };
    }
    const builtinList = BUILTIN_SNAPSHOT_STOCKS.map((s) => evaluateStockRecord({ ...s, kr_fallback_tier: 3, fallback_tier: 'KR_3_FALLBACK' }, { ...s, _snapOrigin: 'builtin' }, DEFAULT_REQ_RETURN_PCT, macroSignal));
    snapshotStocksCache = builtinList;
    searchPoolDirty = true;
    sectorTop10CacheKey = '';
    return {
      generated_at: '내장 기준 스냅샷',
      updated_at: '내장 기준 스냅샷',
      stale_fallback: true,
      stale_reason: '로컬 data/valuation_data.json 로드 실패 — 내장 스냅샷 사용',
      required_return_pct: DEFAULT_REQ_RETURN_PCT,
      stocks: builtinList,
      consensus_cache: consensusCache,
      universe_index: universeIndex,
      by_sector: {},
      scanned_universe_count: BUILTIN_SNAPSHOT_STOCKS.length,
      hard_filter_excluded_count: 0,
      source: 'builtin-fallback'
    };
  }

  /**
   * 전 종목 에이전트 탐색 순서: [consensus_cache → valuation_data → krx_universe_index → BUILTIN]
   */
  async function resolveTickerByName(queryName) {
    const q = String(queryName || '').trim();
    if (!q) return null;

    if (!consensusCacheLoaded || !universeIndexLoaded) {
      await Promise.all([
        consensusCacheLoaded ? Promise.resolve() : loadConsensusCache(false),
        universeIndexLoaded ? Promise.resolve() : loadUniverseIndex(false)
      ]);
    }
    const qLower = q.toLowerCase();
    const qDigits = q.replace(/[^0-9]/g, '');

    // 1) consensus_cache (27E/28E 심층 컨센서스 우선)
    const cnsHit = getConsensusCacheEntry(q);
    if (cnsHit) {
      return {
        name: cnsHit.name || q,
        ticker: padTicker(cnsHit.ticker),
        market: cnsHit.market || 'KOSPI',
        sector: cnsHit.sector || '국내주식',
        aiPer: toNum(cnsHit.target_per, 14.0),
        fromConsensusCache: true,
        resolvedFrom: 'consensus_cache'
      };
    }

    // 2) valuation_data (일간 3년 AI 스냅샷)
    const valHit = snapshotStocksCache.find((s) =>
      (qDigits.length === 6 && padTicker(s.ticker) === qDigits)
      || String(s.name || '').toLowerCase() === qLower
    ) || snapshotStocksCache.find((s) => String(s.name || '').toLowerCase().includes(qLower));
    if (valHit) {
      return {
        name: valHit.name || q,
        ticker: padTicker(valHit.ticker),
        market: valHit.market || 'KOSPI',
        sector: valHit.sector || '국내주식',
        aiPer: toNum(valHit.target_per, 13.0),
        resolvedFrom: 'valuation_data'
      };
    }

    // 3) krx_universe_index (코스피·코스닥 전 상장 종목 마스터 인덱스)
    const uniHit = getUniverseIndexEntry(q);
    if (uniHit) {
      const skBench = SECTOR_BENCHMARKS[classifySectorKey(uniHit.name, uniHit.sector)] || SECTOR_BENCHMARKS.semi;
      const uniPer = (uniHit.per && uniHit.per >= 4 && uniHit.per <= 30) ? uniHit.per : skBench.per;
      return {
        name: uniHit.name || q,
        ticker: padTicker(uniHit.ticker),
        market: uniHit.market || 'KOSPI',
        sector: uniHit.sector || '국내주식',
        aiPer: Number(toNum(uniPer, 13.5).toFixed(1)),
        fromUniverseIndex: true,
        resolvedFrom: 'krx_universe_index'
      };
    }

    // 4) BUILTIN (KNOWN_STOCKS / BUILTIN_DRIVER_PROFILES)
    const exactKey = Object.keys(KNOWN_STOCKS).find((k) => k.toLowerCase() === qLower);
    if (exactKey) return { name: exactKey, ...KNOWN_STOCKS[exactKey], resolvedFrom: 'builtin' };

    const byTicker = Object.entries(KNOWN_STOCKS).find(([, v]) => v.ticker === padTicker(q));
    if (byTicker) return { name: byTicker[0], ...byTicker[1], resolvedFrom: 'builtin' };

    const partialKey = Object.keys(KNOWN_STOCKS).find((k) => k.toLowerCase().includes(qLower));
    if (partialKey) return { name: partialKey, ...KNOWN_STOCKS[partialKey], resolvedFrom: 'builtin' };

    // 5) CORS 허용 환경에서만 네이버 검색 보조 (실패 시 조용히 null 반환)
    const j = await fetchJsonSafe(`https://m.stock.naver.com/api/search/all?query=${encodeURIComponent(q)}`, 3000);
    if (j) {
      const list = (j.stocks || (j.result && j.result.d)) || [];
      const hit = list.find((it) => (it.code || it.cd) && /^[0-9A-Za-z]{6}$/.test(String(it.code || it.cd)));
      if (hit) {
        return {
          name: hit.name || hit.nm || q,
          ticker: padTicker(hit.code || hit.cd),
          market: hit.marketName || 'KOSPI',
          sector: hit.marketName || hit.mks || '국내주식',
          aiPer: 12.5,
          resolvedFrom: 'naver_search'
        };
      }
    }
    return null;
  }

  /**
   * 관심종목 1건에 대해 스냅샷/컨센서스 캐시/KRX 유니버스/사용자 목표 PER을 합쳐 1층 적정주가 + 2층 1~3년 전망 산출
   */
  function evaluateStockRecord(item, snapshotHit = null, reqPct = DEFAULT_REQ_RETURN_PCT, macroSignal = 'ALLOW') {
    const rawTicker = padTicker(item.ticker || snapshotHit?.ticker || '');
    const cnsFallback = getConsensusCacheEntry(rawTicker || item.name || snapshotHit?.name || '');
    const uniFallback = getUniverseIndexEntry(rawTicker || item.name || snapshotHit?.name || '');
    const effectiveSnap = snapshotHit || cnsFallback || uniFallback || null;
    const ticker = rawTicker || padTicker(effectiveSnap?.ticker || '005930');
    const name = item.name || effectiveSnap?.name || ticker;
    const known = KNOWN_STOCKS[name] || Object.values(KNOWN_STOCKS).find((x) => x.ticker === ticker);
    const sector = item.sector || effectiveSnap?.sector || known?.sector || '국내주식';
    const snap = effectiveSnap;

    // 추후 로컬 키움 JSON 연동용 컨센서스 오버라이드 안전 수용 (OCX 호출 없음)
    const kiwoomOvr = (item.kiwoom_consensus_override && typeof item.kiwoom_consensus_override === 'object')
      ? item.kiwoom_consensus_override
      : (snap?.kiwoom_consensus_override && typeof snap.kiwoom_consensus_override === 'object'
        ? snap.kiwoom_consensus_override
        : null);

    const aiAutoPer = toNum(snap?.target_per, known?.aiPer || 13.0);
    const hasManualForwardPer = typeof item.forward_target_per === 'number' && Number.isFinite(item.forward_target_per) && item.forward_target_per > 0;
    const kiwoomPer = Number(kiwoomOvr?.forward_per ?? kiwoomOvr?.target_per);
    const hasKiwoomPer = Number.isFinite(kiwoomPer) && kiwoomPer > 0;
    const isManual = hasManualForwardPer || hasKiwoomPer || (typeof item.target_per === 'number' && Number.isFinite(item.target_per) && item.target_per > 0);
    const activePer = hasManualForwardPer
      ? Number(item.forward_target_per.toFixed(1))
      : hasKiwoomPer
        ? Number(kiwoomPer.toFixed(1))
        : (typeof item.target_per === 'number' && Number.isFinite(item.target_per) && item.target_per > 0)
          ? Number(item.target_per.toFixed(1))
          : Number(aiAutoPer.toFixed(1));

    const rawPriceCandidate = (item.price !== undefined && item.price !== null && item.price !== '')
      ? Number(item.price)
      : (snap && snap.price !== undefined && snap.price !== null ? Number(snap.price) : NaN);
    const hasRawPrice = Number.isFinite(rawPriceCandidate) && rawPriceCandidate > 0;
    const price = hasRawPrice ? rawPriceCandidate : 50000;
    const chgPct = toNum(item.chg_pct, toNum(snap?.chg_pct, 0));

    const mergedEstimates = item.estimates || cnsFallback?.estimates || snap?.estimates || null;
    const pickedEst = mergedEstimates ? pickPreferredForwardEstimate(mergedEstimates, price) : { year: null, forward_eps: null, forward_bps: null, forward_per: null, forward_roe: null };
    const usePreferredEst = Boolean((pickedEst.year === '2027E' || pickedEst.year === '2028E') && pickedEst.forward_eps && pickedEst.forward_eps > 0);

    const cacheForwardEps = usePreferredEst
      ? pickedEst.forward_eps
      : ((snap?._fromConsensusCache && Number.isFinite(Number(snap.forward_eps)) && Number(snap.forward_eps) > 0)
        ? Number(snap.forward_eps)
        : NaN);
    // 명시적 사용자/키움 수동 오버라이드만 27E/28E 컨센서스 캐시보다 우선 (네이버 integration 26E cnsEps는 27E/28E를 덮어쓰지 못함)
    const explicitManualFwdEps = Number(item._manualForwardEps ?? kiwoomOvr?.forward_eps);
    const hasExplicitManualFwdEps = Number.isFinite(explicitManualFwdEps) && explicitManualFwdEps > 0;
    const itemFwdEps = Number(item.forward_eps);
    const hasItemFwdEps = Number.isFinite(itemFwdEps) && itemFwdEps > 0;
    const chosenForwardEps = hasExplicitManualFwdEps
      ? explicitManualFwdEps
      : (usePreferredEst && Number.isFinite(cacheForwardEps))
        ? cacheForwardEps
        : (hasItemFwdEps ? itemFwdEps : cacheForwardEps);
    const hasExplicitForwardEps = Number.isFinite(chosenForwardEps) && chosenForwardEps > 0;
    const manualForwardEps = hasExplicitManualFwdEps ? explicitManualFwdEps : NaN;

    const rawEpsCandidate = (item.eps !== undefined && item.eps !== null && item.eps !== '')
      ? Number(item.eps)
      : (snap && snap.eps !== undefined && snap.eps !== null ? Number(snap.eps) : NaN);
    const hasRawEps = Number.isFinite(rawEpsCandidate);
    const rawBpsCandidate = (usePreferredEst && pickedEst.forward_bps && !item._manualBps)
      ? pickedEst.forward_bps
      : ((item.bps !== undefined && item.bps !== null && item.bps !== '')
        ? Number(item.bps)
        : (snap && snap.bps !== undefined && snap.bps !== null ? Number(snap.bps) : NaN));
    const hasRawBps = Number.isFinite(rawBpsCandidate) && rawBpsCandidate > 0;

    const eps = hasExplicitForwardEps
      ? chosenForwardEps
      : (hasRawEps ? rawEpsCandidate : Math.round(price / Math.max(activePer, 4)));
    const bps = hasRawBps ? rawBpsCandidate : 0;
    const per = toNum(item.per, toNum((usePreferredEst ? pickedEst.forward_per : null) ?? snap?.per, eps > 0 ? Number((price / eps).toFixed(2)) : 0));
    const pbr = toNum(item.pbr, toNum(snap?.pbr, bps > 0 ? Number((price / bps).toFixed(2)) : 0));
    const div = toNum(item.div, toNum(snap?.div, 1.2));

    // 스냅샷·컨센서스 캐시에 저장된 ROE가 있으면 우선 사용, 없으면 EPS/BPS 클램핑 산출
    const rawRoe = (usePreferredEst && pickedEst.forward_roe !== null)
      ? pickedEst.forward_roe
      : ((snap?._fromConsensusCache && Number.isFinite(Number(snap.forward_roe ?? snap.roe)))
        ? Number(snap.forward_roe ?? snap.roe)
        : ((!hasExplicitForwardEps && snap && Number.isFinite(Number(snap.roe)))
          ? Number(snap.roe)
          : (bps > 0 ? clamp((eps / bps) * 100, -20, 35) : (hasExplicitForwardEps ? 15.0 : 8.0))));
    const roe = Number(rawRoe.toFixed(1));

    const derivedConsEpsG = item.consensus_eps_growth_2y ?? snap?.consensus_eps_growth_2y ?? (
      (mergedEstimates?.['2027E']?.eps && mergedEstimates?.['2028E']?.eps && mergedEstimates['2027E'].eps > 0)
        ? Number((((mergedEstimates['2028E'].eps / mergedEstimates['2027E'].eps) - 1) * 100).toFixed(1))
        : null
    );
    const derivedRevTrend = item.revision_trend ?? snap?.revision_trend ?? (
      (derivedConsEpsG !== null && Number(derivedConsEpsG) >= 20) ? 'UP' : null
    );
    const hasCnsBasis = Boolean(usePreferredEst || snap?._fromConsensusCache || hasExplicitForwardEps || derivedConsEpsG !== null);

    const hasSnapshotWeights = Boolean(snap?.weights_pct);
    const adaptiveW = resolveAdaptiveWeights(sector, roe > 30 || roe < 3 ? 'HIGH' : 'MED', Boolean(item.one_off_profit_flag || snap?.one_off_profit_flag));
    const wtObj = hasSnapshotWeights
      ? snap.weights_pct
      : { srim: Math.round(adaptiveW[0] * 100), per: Math.round(adaptiveW[1] * 100), pbr: Math.round(adaptiveW[2] * 100) };
    const weights = [toNum(wtObj.srim, 45) / 100, toNum(wtObj.per, 35) / 100, toNum(wtObj.pbr, 20) / 100];
    const biasFactor = Number(clamp(toNum(item.bias_factor ?? snap?.bias_factor, 1.0), 0.75, 1.25).toFixed(3));

    const calc = computeFairPriceClient(price, eps, bps, roe, activePer, reqPct, weights, {
      biasFactor,
      oneOffDefense: true,
      oneOffProfitFlag: Boolean(item.one_off_profit_flag || snap?.one_off_profit_flag),
      sector,
      adaptiveWeights: !hasSnapshotWeights,
      forward_eps_growth_2y: derivedConsEpsG,
      revision_trend: derivedRevTrend,
      forward_basis: hasCnsBasis ? 'CONSENSUS' : 'FALLBACK',
      is_manual_override: isManual || hasExplicitManualFwdEps
    });

    // 스냅샷의 3년 백테스트 가중치 + AI 자동 PER 그대로인 경우 스냅샷 계산치 일관 유지
    const useSnapshotExact = Boolean(snap && !snap._fromConsensusCache && !isManual && snap.fair_price > 0 && toNum(item.price, 0) === 0 && biasFactor === 1.0 && !calc.one_off_profit_flag);

    const krTierInput = item.fallback_tier
      || item.kr_fallback_tier
      || snap?.fallback_tier
      || snap?.kr_fallback_tier
      || (item._isLive || snap?._fromConsensusCache ? 1 : snap?._snapOrigin === 'local-json' ? 2 : 3);
    const krFallback = resolveKrFallbackTier(krTierInput);

    const resolvedFair = useSnapshotExact ? snap.fair_price : calc.fair_price;
    const resolvedRange = (useSnapshotExact && snap.fair_range)
      ? snap.fair_range
      : calc.fair_range;

    const baseRecord = {
      ticker,
      name,
      sector,
      price,
      chg_pct: chgPct,
      high_52w: item.high_52w ?? snap?.high_52w ?? null,
      ma20_price: item.ma20_price ?? snap?.ma20_price ?? null,
      ma60_price: item.ma60_price ?? snap?.ma60_price ?? null,
      ret_60d_pct: item.ret_60d_pct ?? snap?.ret_60d_pct,
      rev_accel_pct: item.rev_accel_pct ?? snap?.rev_accel_pct,
      opm_improve_pp: item.opm_improve_pp ?? snap?.opm_improve_pp,
      turnover_surge_flag: Boolean(item.turnover_surge_flag || snap?.turnover_surge_flag),
      volume_ratio_20d: item.volume_ratio_20d ?? snap?.volume_ratio_20d,
      consensus_roe_1y: item.consensus_roe_1y ?? kiwoomOvr?.forward_roe ?? snap?.consensus_roe_1y ?? snap?.forward_roe ?? null,
      consensus_eps_growth_2y: item.consensus_eps_growth_2y ?? snap?.consensus_eps_growth_2y ?? (
        (snap?.estimates?.['2027E']?.eps && snap?.estimates?.['2028E']?.eps && snap.estimates['2027E'].eps > 0)
          ? Number((((snap.estimates['2028E'].eps / snap.estimates['2027E'].eps) - 1) * 100).toFixed(1))
          : null
      ),
      estimates: item.estimates || snap?.estimates || cnsFallback?.estimates || null,
      _fromConsensusCache: Boolean(snap?._fromConsensusCache || cnsFallback?._fromConsensusCache),
      kiwoom_consensus_override: kiwoomOvr,
      revision_trend: item.revision_trend ?? snap?.revision_trend ?? null,
      backlog_to_mcap: item.backlog_to_mcap ?? snap?.backlog_to_mcap ?? null,
      dilution_risk: Boolean(item.dilution_risk || snap?.dilution_risk),
      cb_bw_overhang: Boolean(item.cb_bw_overhang || snap?.cb_bw_overhang),
      paid_in_capital_increase: Boolean(item.paid_in_capital_increase || snap?.paid_in_capital_increase),
      share_dilution_pct: item.share_dilution_pct ?? snap?.share_dilution_pct ?? 0,
      eps,
      bps,
      per,
      pbr,
      div,
      roe,
      market: item.market || snap?.market || '',
      market_cap_eok: item.market_cap_eok ?? snap?.market_cap_eok,
      audit_opinion: item.audit_opinion || snap?.audit_opinion || '적정',
      audit_risk: Boolean(item.audit_risk || snap?.audit_risk),
      is_managed: Boolean(item.is_managed || snap?.is_managed),
      capital_impairment_pct: item.capital_impairment_pct ?? snap?.capital_impairment_pct ?? 0,
      delist_risk: Boolean(item.delist_risk || snap?.delist_risk),
      consecutive_loss_years: item.consecutive_loss_years ?? snap?.consecutive_loss_years ?? 0,
      ai_auto_per: aiAutoPer,
      target_per: activePer,
      is_manual_per: isManual,
      target_per_source: isManual
        ? `직접수정 (AI추천 ${aiAutoPer}x)`
        : (snap?.target_per_source || (snap?._fromConsensusCache ? '컨센서스 캐시' : 'AI 엔진 산출')),
      weights_pct: calc.weights_used_pct || wtObj,
      best_model: snap?.best_model || 'S-RIM',
      model_backtest_hit: snap?.model_backtest_hit ?? null,
      ai_val_reason: isManual
        ? `사용자 지정 목표 PER(${activePer}배)로 3대 모델을 재계산했습니다. [AI자동]으로 복원할 수 있습니다.`
        : (snap?.ai_val_reason || `업종·변동성 적응형 가중치(S-RIM ${wtObj.srim}% · PER ${wtObj.per}% · PBR ${wtObj.pbr}%) 및 목표 PER ${activePer}배 기준입니다.`),
      srim_price: useSnapshotExact ? snap.srim_price : calc.srim_price,
      per_price: useSnapshotExact ? snap.per_price : calc.per_price,
      pbr_price: useSnapshotExact ? snap.pbr_price : calc.pbr_price,
      fair_price: resolvedFair,
      fair_range: resolvedRange,
      bias_factor: biasFactor,
      one_off_profit_flag: Boolean(snap?.one_off_profit_flag || calc.one_off_profit_flag),
      one_off_reason: snap?.one_off_reason || calc.one_off_reason || '',
      upside_pct: useSnapshotExact ? snap.upside_pct : calc.upside_pct,
      grade: useSnapshotExact ? snap.grade : calc.grade,
      status: useSnapshotExact ? snap.status : calc.status,
      comment: useSnapshotExact ? snap.comment : calc.comment,
      kr_fallback_tier: krFallback.tier,
      kr_fallback: krFallback
    };

    const hardFilter = evaluateHardFilter(baseRecord);
    const drvCtx = findDriverContextByTicker(ticker);
    const rerating = computeReratingScore({ ...baseRecord, hard_filter: hardFilter }, drvCtx ? drvCtx.strength : 55, macroSignal);
    const underv = computeUndervaluedMetrics({ ...baseRecord, rerating_score: rerating.score }, rerating.score, macroSignal);
    const explosive = computeExplosiveRerating({ ...baseRecord, hard_filter: hardFilter, rerating_score: rerating.score }, drvCtx, null, macroSignal);
    const forwardVal = computeForwardValuation(baseRecord, { fair_price: resolvedFair, bias_factor: biasFactor, weights_used_pct: baseRecord.weights_pct }, reqPct);

    // 미등록 종목 또는 EPS<=0·BPS 누락으로 신뢰도 있는 산출이 불가능할 때 처리
    // 단, krx_universe_index / 스냅샷 / 내장 목록에 존재하는 상장 종목은 결측·적자여도 반드시 1층+2층 산출 보장 (추정치 배지 표시)
    const isUniverseOrRegistered = Boolean(snap?._fromUniverseIndex || uniFallback || snap || known);
    const isRegisteredSource = Boolean(snap || known);
    const snapMarkedInsufficient = Boolean(
      snap && (snap.data_status === 'UNCONFIRMED' || snap.data_status === 'INSUFFICIENT' || snap.insufficient_data === true)
    );
    const skBench = SECTOR_BENCHMARKS[classifySectorKey(name, sector)] || SECTOR_BENCHMARKS.semi;
    const snapCompleteness = String(snap?.data_completeness || uniFallback?.data_completeness || '').toUpperCase();
    const isInterpolatedSnap = Boolean(
      !snap?._fromConsensusCache
      && (snapCompleteness === 'ESTIMATED' || snapCompleteness === 'PARTIAL' || (snap?._fromUniverseIndex && (eps <= 0 || !hasRawBps)))
    );

    // 1) 적자(eps<=0)지만 유효한 현재가·BPS가 있는 상장 종목 → 섹터 PBR 기준 1층 + 2층 1~3년 전망 보장
    if (!hasExplicitForwardEps && !snapMarkedInsufficient && hasRawPrice && (hasRawBps || isUniverseOrRegistered) && eps <= 0) {
      const safeBps = bps > 0 ? bps : Math.max(100, Math.round(price / Math.max(skBench.pbr, 0.5)));
      const sectorFair = Math.max(10, Math.round((safeBps * skBench.pbr) / 10) * 10);
      const sectorUp = Number((((sectorFair / price) - 1) * 100).toFixed(1));
      const sectorRec = {
        ...baseRecord,
        bps: safeBps,
        data_status: 'ESTIMATED',
        data_completeness: snapCompleteness || 'PARTIAL',
        is_interpolated_estimate: true,
        valuation_source: snap?._fromUniverseIndex ? 'UNIVERSE_INTERPOLATED' : 'SECTOR_AUTO_EST',
        insufficient_data: false,
        insufficient_reason: '',
        forward_eps: null,
        forward_per: skBench.per,
        forward_roe: Number(clamp(skBench.pbr * reqPct, 5, 25).toFixed(1)),
        fair_price: sectorFair,
        upside_pct: sectorUp,
        pbr_price: sectorFair,
        hard_filter: hardFilter,
        rerating_score: rerating.score,
        rerating,
        ...underv,
        ...explosive,
        ...forwardVal,
        forward_fair_value: sectorFair,
        forward_upside_pct: sectorUp,
        forward_srim_price: calc.srim_price || sectorFair,
        forward_per_price: null,
        forward_pbr_price: sectorFair,
        driver_context: drvCtx
      };
      if (!item._skipTier2Projection) {
        sectorRec.rerating_projection = computeReratingProjection(sectorRec, drvCtx, macroSignal);
      }
      return sectorRec;
    }

    const unreliableFinancials = !hasExplicitForwardEps && !isUniverseOrRegistered && (
      snapMarkedInsufficient
      || !hasRawPrice
      || (!hasRawEps && !hasRawBps)
      || (eps <= 0 && !hasRawBps)
      || (!isRegisteredSource && (eps <= 0 || !hasRawBps))
    );
    const extremeDeficitCollapse = !hasExplicitForwardEps && !isUniverseOrRegistered && (eps <= 0 || !hasRawBps) && forwardVal.forward_upside_pct <= -80;
    const insufficientData = Boolean(unreliableFinancials || extremeDeficitCollapse || (!isUniverseOrRegistered && !hasRawPrice));

    if (insufficientData) {
      const isCorsLimited = Boolean(item._corsLimited);
      const isUnconfirmed = !isRegisteredSource || snap?.data_status === 'UNCONFIRMED';
      const dataStatus = isCorsLimited ? 'CACHE_FALLBACK' : (isUnconfirmed ? 'UNCONFIRMED' : 'INSUFFICIENT');
      const reasonMsg = isCorsLimited
        ? '캐시/스냅샷 기준 조회'
        : isUnconfirmed
          ? '공시/컨센서스 미확인 (선행 EPS·목표 PER 입력 권장)'
          : '데이터 부족 (상세 수치 수동 입력)';
      return {
        ...baseRecord,
        data_status: dataStatus,
        valuation_source: snap?.valuation_source || 'STALE_CACHE',
        forward_eps: null,
        forward_per: null,
        forward_roe: null,
        insufficient_data: true,
        insufficient_reason: reasonMsg,
        fair_price: null,
        upside_pct: null,
        srim_price: null,
        per_price: null,
        pbr_price: null,
        grade: isCorsLimited ? '캐시/스냅샷 기준 조회' : (isUnconfirmed ? '공시/컨센서스 미확인' : '데이터 부족'),
        status: dataStatus,
        hard_filter: hardFilter,
        rerating_score: rerating.score,
        rerating,
        ...underv,
        ...explosive,
        ...forwardVal,
        forward_fair_value: null,
        forward_upside_pct: null,
        forward_srim_price: null,
        forward_per_price: null,
        forward_pbr_price: null,
        driver_context: drvCtx
      };
    }

    const resolvedValSource = item.valuation_source
      || (snap?._fromConsensusCache ? 'CONSENSUS_CACHE' : (isInterpolatedSnap ? 'UNIVERSE_INTERPOLATED' : (snap?._fromUniverseIndex ? 'KRX_UNIVERSE_INDEX' : snap?.valuation_source)))
      || (kiwoomOvr ? 'NAVER_CONSENSUS' : (forwardVal.forward_basis === 'CONSENSUS' ? 'NAVER_CONSENSUS' : (snap ? 'STALE_CACHE' : 'SECTOR_AUTO_EST')));
    const resolvedFwdEps = hasExplicitForwardEps
      ? chosenForwardEps
      : (snap?.forward_eps ?? (eps > 0 ? Math.round(eps * (1 + clamp(forwardVal.forward_eps_growth_2y, -30, 40) / 100 * 0.50)) : null));
    const resolvedFwdPer = hasManualForwardPer
      ? activePer
      : (snap?.forward_per ?? (resolvedFwdEps && resolvedFwdEps > 0 ? Number((price / resolvedFwdEps).toFixed(2)) : activePer));

    // 컨센서스 캐시(data/consensus_cache.json)의 사전 계산 선행 적정가가 있고 수동 덮어쓰기·실시간 가격 변동이 없을 때 일관 유지
    const useCacheForward = Boolean(
      snap?._fromConsensusCache
      && !isManual
      && !Number.isFinite(manualForwardEps)
      && toNum(item.price, 0) === 0
      && toNum(snap.forward_fair_value, 0) > 0
    );
    const finalForwardVal = useCacheForward
      ? {
          ...forwardVal,
          forward_fair_value: Math.round(Number(snap.forward_fair_value)),
          forward_upside_pct: Number(
            (snap.forward_upside_pct !== undefined && snap.forward_upside_pct !== null)
              ? Number(snap.forward_upside_pct).toFixed(1)
              : ((((Number(snap.forward_fair_value) / price) - 1) * 100).toFixed(1))
          ),
          forward_basis: snap.forward_basis || forwardVal.forward_basis || 'CONSENSUS',
          revision_trend: snap.revision_trend || forwardVal.revision_trend || 'FLAT'
        }
      : forwardVal;

    const evaluatedFinal = {
      ...baseRecord,
      data_status: 'OK',
      data_completeness: snapCompleteness || (snap?._fromConsensusCache ? 'FULL' : 'FULL'),
      is_interpolated_estimate: isInterpolatedSnap,
      valuation_source: resolvedValSource,
      forward_eps: resolvedFwdEps,
      forward_per: resolvedFwdPer,
      forward_roe: snap?.forward_roe ?? finalForwardVal.forward_roe_1y,
      insufficient_data: false,
      insufficient_reason: '',
      hard_filter: hardFilter,
      rerating_score: rerating.score,
      rerating,
      ...underv,
      ...explosive,
      ...finalForwardVal,
      driver_context: drvCtx
    };
    if (!item._skipTier2Projection) {
      evaluatedFinal.rerating_projection = computeReratingProjection(evaluatedFinal, drvCtx, macroSignal);
    }
    return evaluatedFinal;
  }

  function classifyScreenerSector(name = '', sectorText = '') {
    const t = `${name} ${sectorText}`.toLowerCase();
    if (/반도체|하이닉스|삼성전자|기판|pcb|hbm|전자부품|이수페타시스|대덕전자|한미반도체|리노공업|파두|테크윙|주성|원익|이오테크닉스|hpsp|isc|db하이텍/.test(t)) {
      return 'semi';
    }
    if (/2차전지|이차전지|배터리|양극재|음극재|전해액|분리막|리튬|에코프로|포스코퓨처엠|lg에너지솔루션|삼성sdi|엘앤에프|코스모신소재|posco홀딩스|엔켐|천보/.test(t)) {
      return 'battery';
    }
    if (/방산|우주|항공기|무기|유도|위성|특수합금|한화에어로|현대로템|lig넥스원|한국항공우주|한화시스템|스피어|풍산|쎄트렉아이|인텔리안테크|제노코/.test(t)) {
      return 'defense_space';
    }
    if (/전력|변압기|전선|원전|원자력|에너지|발전|전동기|전기 변환|절연선|전기업|가스|태양광|풍력|수소|일렉트릭|중공업|에너빌리티|효성중공업|ls electric|hd현대일렉트릭|두산에너빌리티|가온전선|대한전선|일진전기|제룡전기|산일전기|\bai\b|소프트웨어|프로그래밍|플랫폼|클라우드|통신|naver|카카오|크래프톤|더존|케이티|sk텔레콤/.test(t)) {
      return 'ai_power';
    }
    if (/바이오|의약|제약|의료|신약|진단|헬스케어|셀트리온|알테오젠|유한양행|한미약품|리가켐|hlb|클래시스|자연과학/.test(t)) {
      return 'bio';
    }
    return 'other';
  }

  function isNonEquityScreenerName(name = '') {
    return /(\bETF\b|\bETN\b|스팩|액티브|레버리지|인버스|^TIME\s)/i.test(String(name || '').trim());
  }

  /**
   * 2,711종목 마스터 인덱스 + consensus_cache.json + valuation_data.json 1층 적정주가 O(1) 캐시 구축
   */
  function buildUniverseSectorTop10Cache(options = {}) {
    const macroSignal = String(options.macroSignal || 'ALLOW').trim().toUpperCase();
    const force = Boolean(options.force);
    const cacheKey = `${universeIndexMeta.updated_at}|${universeStocksList.length}|${consensusCacheMeta.updated_at}|${consensusCacheMap.size}|${snapshotStocksCache.length}|${macroSignal}`;
    if (!force && sectorTop10CacheKey === cacheKey && sectorTop10CacheMap.size > 0) {
      return { map: sectorTop10CacheMap, meta: sectorTop10Meta };
    }

    const snapMap = new Map();
    snapshotStocksCache.forEach((s) => {
      const tk = padTicker(s?.ticker);
      if (tk) snapMap.set(tk, s);
    });

    // 유니버스 + 컨센서스 + 스냅샷 중복 제거 통합 풀
    const seen = new Set();
    const unified = [];
    for (let i = 0; i < universeStocksList.length; i += 1) {
      const u = universeStocksList[i];
      if (!u || !u.ticker) continue;
      const tk = padTicker(u.ticker);
      if (!tk || seen.has(tk)) continue;
      seen.add(tk);
      unified.push(u);
    }
    consensusCacheMap.forEach((c, tk) => {
      const ptk = padTicker(c?.ticker || tk);
      if (ptk && !seen.has(ptk)) {
        seen.add(ptk);
        unified.push(c);
      }
    });
    snapMap.forEach((s, tk) => {
      if (tk && !seen.has(tk)) {
        seen.add(tk);
        unified.push(s);
      }
    });

    const buckets = {};
    SECTOR_TOP10_GROUPS.forEach((g) => { buckets[g.key] = []; });
    const evalByTicker = new Map();

    for (let i = 0; i < unified.length; i += 1) {
      const base = unified[i];
      const tk = padTicker(base.ticker);
      const name = String(base.name || '').trim();
      if (!tk || !name || isNonEquityScreenerName(name)) continue;

      const cnsHit = consensusCacheMap.get(tk) || null;
      const snapHit = snapMap.get(tk) || null;
      const hit = cnsHit || snapHit || base;
      const ev = evaluateStockRecord(
        {
          ticker: tk,
          name: hit.name || name,
          sector: hit.sector || base.sector,
          market: hit.market || base.market,
          market_cap_eok: base.market_cap_eok ?? hit.market_cap_eok ?? 0,
          target_per: 'auto',
          _skipTier2Projection: true
        },
        hit,
        DEFAULT_REQ_RETURN_PCT,
        macroSignal
      );
      if (!ev || ev.insufficient_data || !ev.hard_filter?.passed) continue;
      const fwdFair = toNum(ev.forward_fair_value ?? ev.fair_price, 0);
      const fwdUp = toNum(ev.forward_upside_pct ?? ev.upside_pct, 0);
      if (ev.price <= 0 || fwdFair <= 0 || fwdUp <= 0) continue;

      const secKey = classifyScreenerSector(ev.name, ev.sector);
      const row = {
        ticker: tk,
        name: ev.name,
        market: ev.market || base.market || 'KOSPI',
        sector: ev.sector || base.sector || '국내주식',
        screener_sector: secKey,
        price: ev.price,
        forward_fair_value: fwdFair,
        forward_upside_pct: fwdUp,
        fair_price: fwdFair,
        upside_pct: fwdUp,
        valuation_source: ev.valuation_source || 'KRX_UNIVERSE_INDEX',
        data_completeness: ev.data_completeness || base.data_completeness || 'FULL',
        is_interpolated_estimate: Boolean(ev.is_interpolated_estimate),
        market_cap_eok: toNum(base.market_cap_eok ?? ev.market_cap_eok, 0)
      };
      evalByTicker.set(tk, row);
      buckets.all.push(row);
      if (buckets[secKey]) buckets[secKey].push(row);
    }

    const nextMap = new Map();
    const countsBySector = {};
    SECTOR_TOP10_GROUPS.forEach((g) => {
      const arr = buckets[g.key] || [];
      arr.sort((a, b) =>
        (Number(a.is_interpolated_estimate) - Number(b.is_interpolated_estimate))
        || (b.forward_upside_pct - a.forward_upside_pct)
        || (b.market_cap_eok - a.market_cap_eok)
      );
      countsBySector[g.key] = arr.length;
      nextMap.set(g.key, arr.slice(0, 10));
    });

    sectorTop10CacheKey = cacheKey;
    sectorTop10CacheMap = nextMap;
    sectorTop10EvalByTicker = evalByTicker;
    sectorTop10Meta = {
      scanned_count: unified.length,
      undervalued_total: countsBySector.all || 0,
      counts_by_sector: countsBySector,
      macro_signal: macroSignal
    };
    return { map: sectorTop10CacheMap, meta: sectorTop10Meta };
  }

  function getUniverseSectorTop10(sectorKey = 'all', limit = 10, options = {}) {
    buildUniverseSectorTop10Cache(options);
    const key = sectorTop10CacheMap.has(sectorKey) ? sectorKey : 'all';
    return (sectorTop10CacheMap.get(key) || []).slice(0, limit);
  }

  function getUniverseSectorTop10Meta(options = {}) {
    buildUniverseSectorTop10Cache(options);
    return { ...sectorTop10Meta };
  }

  /**
   * 브라우저 네이버 실시간 다중 조회 (시세·재무·추정치·연간 컨센서스 파싱, CORS 차단 시 안전 폴백)
   */
  async function fetchLiveNaverStock(item, snapshotHit = null, macroSignal = 'ALLOW') {
    const t = padTicker(item.ticker);
    if (!t) return null;

    let price = 0;
    let chg = 0;
    let per = 0;
    let pbr = 0;
    let eps = 0;
    let bps = 0;
    let div = 0;
    let cnsEps = null;
    let cnsPer = null;
    let cnsRoe = null;

    const [j1, j2, j3] = await Promise.all([
      fetchJsonSafe(`https://polling.finance.naver.com/api/realtime/domestic/stock/${t}`, 3000),
      fetchJsonSafe(`https://m.stock.naver.com/api/stock/${t}/integration`, 3000),
      fetchJsonSafe(`https://m.stock.naver.com/api/stock/${t}/finance/annual`, 3000)
    ]);

    if (j1 && Array.isArray(j1.datas) && j1.datas[0]) {
      price = parseFloat(String(j1.datas[0].closePrice || '0').replace(/,/g, '')) || 0;
      chg = parseFloat(String(j1.datas[0].fluctuationsRatio || '0').replace(/,/g, '')) || 0;
    }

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
        else if ((code === 'cnseps' || code === 'consensus_eps') && val > 0) cnsEps = val;
        else if ((code === 'cnsper' || code === 'consensus_per') && val > 0) cnsPer = val;
      });
    }

    let cnsEstimates = null;
    if (j3 && j3.financeInfo && Array.isArray(j3.financeInfo.trTitleList)) {
      const trList = j3.financeInfo.trTitleList;
      const cnsKeys = trList
        .filter((tr) => tr && tr.key && tr.isConsensus === 'Y')
        .map((tr) => tr.key);
      const yearKeyMap = {};
      trList.forEach((tr) => {
        if (!tr || !tr.key) return;
        const k = String(tr.key);
        const titleS = String(tr.title || k);
        ['2026', '2027', '2028'].forEach((yr) => {
          if (k.startsWith(yr) || titleS.includes(yr)) yearKeyMap[yr] = k;
        });
      });

      const estObj = {};
      const putEst = (yr, field, val) => {
        if (!Number.isFinite(val)) return;
        const yk = `${yr}E`;
        if (!estObj[yk]) estObj[yk] = { eps: null, bps: null, per: null, roe: null };
        if (estObj[yk][field] === null) estObj[yk][field] = Number(val.toFixed(field === 'per' || field === 'roe' ? 2 : 1));
      };

      if (Array.isArray(j3.financeInfo.rowList)) {
        j3.financeInfo.rowList.forEach((row) => {
          const title = String(row.title || '').trim().toUpperCase();
          const cols = row.columns || {};
          let field = null;
          if (title.includes('EPS')) field = 'eps';
          else if (title.includes('BPS')) field = 'bps';
          else if (title.startsWith('PER')) field = 'per';
          else if (title.includes('ROE')) field = 'roe';
          if (!field) return;

          Object.entries(yearKeyMap).forEach(([yr, colK]) => {
            const v = parseFloat(String((cols[colK] && cols[colK].value) || '').replace(/[^0-9.\-+]/g, ''));
            if (Number.isFinite(v) && !((field === 'bps' || field === 'per') && v <= 0)) {
              putEst(yr, field, v);
            }
          });

          if (cnsKeys.length) {
            const vals = cnsKeys
              .map((k) => parseFloat(String((cols[k] && cols[k].value) || '').replace(/[^0-9.\-+]/g, '')))
              .filter((v) => Number.isFinite(v));
            if (!vals.length) return;
            if (field === 'eps' && cnsEps === null && vals[vals.length - 1] > 0) cnsEps = vals[vals.length - 1];
            else if (field === 'per' && cnsPer === null && vals[vals.length - 1] > 0) cnsPer = vals[vals.length - 1];
            else if (field === 'roe' && cnsRoe === null) cnsRoe = vals[0];
          }
        });
      }

      if (Object.keys(estObj).length) {
        cnsEstimates = estObj;
        const picked = pickPreferredForwardEstimate(estObj, price);
        // 27E 우선(없으면 28E)으로 26E 단기 왜곡 덮어쓰기
        if (picked.year === '2027E' || picked.year === '2028E') {
          if (picked.forward_eps) cnsEps = picked.forward_eps;
          if (picked.forward_per) cnsPer = picked.forward_per;
          if (picked.forward_roe !== null) cnsRoe = picked.forward_roe;
        }
      }
    }

    if (!price) return null;
    if (!eps && per > 0) eps = Math.round(price / per);
    if (!bps && pbr > 0) bps = Math.round(price / pbr);

    // data/consensus_cache.json의 27E/28E 추정치가 있으면 네이버 integration의 26E 단기 왜곡(예: 211원/134.2배)보다 우선 주입
    const cnsCacheRef = snapshotHit?._fromConsensusCache ? snapshotHit : getConsensusCacheEntry(t);
    const mergedEst = cnsEstimates || cnsCacheRef?.estimates || snapshotHit?.estimates || null;
    const pickedLive = mergedEst ? pickPreferredForwardEstimate(mergedEst, price) : null;
    const has27or28 = Boolean(pickedLive && (pickedLive.year === '2027E' || pickedLive.year === '2028E') && pickedLive.forward_eps > 0);
    if (has27or28) {
      cnsEps = pickedLive.forward_eps;
      if (pickedLive.forward_per) cnsPer = pickedLive.forward_per;
      if (pickedLive.forward_roe !== null) cnsRoe = pickedLive.forward_roe;
      if (pickedLive.forward_bps && pickedLive.forward_bps > 0) bps = pickedLive.forward_bps;
    }

    const effectiveSnap = snapshotHit || cnsCacheRef || null;
    const hasNaverConsensus = Boolean((cnsEps && cnsEps > 0) || (cnsPer && cnsPer > 0) || cnsRoe !== null);
    const corsLimited = !j2 && !j3 && !effectiveSnap;
    const safeLiveTargetPer = (!has27or28 && cnsPer && cnsPer >= 3 && cnsPer <= 35) ? cnsPer : undefined;

    return evaluateStockRecord(
      {
        ...item,
        _isLive: true,
        _corsLimited: corsLimited,
        kr_fallback_tier: hasNaverConsensus ? 1 : (effectiveSnap ? 2 : 3),
        valuation_source: has27or28 && !cnsEstimates ? 'CONSENSUS_CACHE' : (hasNaverConsensus ? 'NAVER_CONSENSUS' : undefined),
        price: Math.round(price),
        chg_pct: Number(chg.toFixed(2)),
        eps: has27or28 ? pickedLive.forward_eps : (eps || effectiveSnap?.eps),
        bps: (has27or28 && pickedLive.forward_bps) ? pickedLive.forward_bps : (bps || effectiveSnap?.bps),
        per: (has27or28 && pickedLive.forward_per) ? pickedLive.forward_per : (per || effectiveSnap?.per),
        pbr: pbr || effectiveSnap?.pbr,
        div: div || effectiveSnap?.div,
        estimates: mergedEst || undefined,
        forward_eps: has27or28 ? pickedLive.forward_eps : (cnsEps || item.forward_eps),
        forward_target_per: item.forward_target_per || safeLiveTargetPer,
        consensus_roe_1y: cnsRoe !== null ? cnsRoe : (item.consensus_roe_1y ?? effectiveSnap?.consensus_roe_1y ?? effectiveSnap?.forward_roe ?? null)
      },
      effectiveSnap,
      DEFAULT_REQ_RETURN_PCT,
      macroSignal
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
    BUILTIN_CONSENSUS_CACHE,
    BUILTIN_SNAPSHOT_STOCKS,
    BUILTIN_DRIVER_PROFILES,
    BUILTIN_DRIVER_MAP,
    BUILTIN_DRIVER_SIGNALS,
    DRIVER_CONFIDENCE_THRESHOLD,
    REGIME_WEIGHT_PROFILES,
    SECTOR_BENCHMARKS,
    SECTOR_TOP10_GROUPS,
    KR_FALLBACK_META,
    FORWARD_BASIS_META,
    REVISION_TREND_META,
    padTicker,
    classifySectorKey,
    classifyScreenerSector,
    buildUniverseSectorTop10Cache,
    getUniverseSectorTop10,
    getUniverseSectorTop10Meta,
    getRegimeWeightProfile,
    resolveAdaptiveWeights,
    computeFairPriceClient,
    computeForwardValuation,
    computeReratingProjection,
    computeSmartScore,
    computeUndervaluedMetrics,
    computeLeaderMomentumMetrics,
    computeExplosiveRerating,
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
    loadConsensusCache,
    getConsensusCacheEntry,
    loadUniverseIndex,
    getUniverseIndexEntry,
    searchUniverseIndex,
    extractChoseong,
    pickPreferredForwardEstimate,
    loadLocalValuationSnapshot,
    resolveTickerByName,
    evaluateStockRecord,
    fetchLiveNaverStock,
    suggestTargetFromValuation
  };
})();
