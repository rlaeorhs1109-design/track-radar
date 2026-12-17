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
    '한미반도체': { ticker: '042700', sector: 'HBM장비', aiPer: 20.0 }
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

  /**
   * README_MIGRATION.md 핵심 3대 적정주가 수식 (S-RIM · 목표 PER · PBR-ROE)
   */
  function computeFairPriceClient(
    price,
    eps,
    bps,
    roePct,
    targetPer,
    reqPct = DEFAULT_REQ_RETURN_PCT,
    weights = DEFAULT_WEIGHTS
  ) {
    const p = Math.max(0, toNum(price, 0));
    const e = toNum(eps, 0);
    const b = Math.max(0, toNum(bps, 0));
    const tPer = Math.max(0, toNum(targetPer, 12));
    const r = Math.max(4.0, toNum(reqPct, DEFAULT_REQ_RETURN_PCT)) / 100;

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
    const perVal = e > 0 && tPer > 0 ? e * tPer : 0;

    // 3. PBR-ROE 모델
    const fairPbr = roe > 0 ? clamp(roe / r, 0.5, 3.5) : 0.7;
    const pbrVal = b > 0 ? b * fairPbr : 0;

    // 4. 3대 모델 가중 평균 (유효 양수 모델만 반영 후 10원 단위 반올림)
    const safeWeights = Array.isArray(weights) && weights.length === 3 ? weights : DEFAULT_WEIGHTS;
    const [wS, wP, wB] = safeWeights;
    const pairs = [];
    if (srim > 0) pairs.push([srim, toNum(wS, 0.45)]);
    if (perVal > 0) pairs.push([perVal, toNum(wP, 0.35)]);
    if (pbrVal > 0) pairs.push([pbrVal, toNum(wB, 0.20)]);

    const wSum = pairs.reduce((acc, item) => acc + item[1], 0);
    const rawFair = pairs.length && wSum > 0
      ? pairs.reduce((acc, item) => acc + item[0] * item[1], 0) / wSum
      : p;

    const fair = Math.max(0, Math.round(rawFair / 10) * 10);
    const upside = p > 0 ? Number((((fair / p) - 1) * 100).toFixed(1)) : 0;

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
      srim_price: srim > 0 ? Math.round(srim / 10) * 10 : null,
      per_price: perVal > 0 ? Math.round(perVal / 10) * 10 : null,
      pbr_price: pbrVal > 0 ? Math.round(pbrVal / 10) * 10 : null,
      fair_price: fair,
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
      return {
        generated_at: fetched.updated_at || fetched.generated_at || '',
        required_return_pct: toNum(fetched.required_return_pct, DEFAULT_REQ_RETURN_PCT),
        stocks: fetched.valuation.stocks,
        by_sector: fetched.valuation.ai_undervalued_by_sector?.by_sector || {},
        scanned_universe_count: toNum(fetched.valuation.ai_undervalued_by_sector?.scanned_universe_count, fetched.valuation.stocks.length),
        source: 'local-json'
      };
    }
    return {
      generated_at: '내장 기준 스냅샷',
      required_return_pct: DEFAULT_REQ_RETURN_PCT,
      stocks: BUILTIN_SNAPSHOT_STOCKS.map((s) => evaluateStockRecord(s, s)),
      by_sector: {},
      scanned_universe_count: BUILTIN_SNAPSHOT_STOCKS.length,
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

    const wtObj = snapshotHit?.weights_pct || { srim: 45, per: 35, pbr: 20 };
    const weights = [toNum(wtObj.srim, 45) / 100, toNum(wtObj.per, 35) / 100, toNum(wtObj.pbr, 20) / 100];

    const calc = computeFairPriceClient(price, eps, bps, roe, activePer, reqPct, weights);

    // 스냅샷의 3년 백테스트 가중치 + AI 자동 PER 그대로인 경우 스냅샷 계산치 일관 유지
    const useSnapshotExact = Boolean(snapshotHit && !isManual && snapshotHit.fair_price > 0 && toNum(item.price, 0) === 0);

    return {
      ticker,
      name,
      sector,
      price,
      chg_pct: chgPct,
      eps,
      bps,
      per,
      pbr,
      div,
      roe,
      ai_auto_per: aiAutoPer,
      target_per: activePer,
      is_manual_per: isManual,
      target_per_source: isManual
        ? `직접수정 (AI추천 ${aiAutoPer}x)`
        : (snapshotHit?.target_per_source || 'AI 엔진 산출'),
      weights_pct: wtObj,
      best_model: snapshotHit?.best_model || 'S-RIM',
      model_backtest_hit: snapshotHit?.model_backtest_hit ?? null,
      ai_val_reason: isManual
        ? `사용자 지정 목표 PER(${activePer}배)로 3대 모델을 재계산했습니다. [AI자동]으로 복원할 수 있습니다.`
        : (snapshotHit?.ai_val_reason || `기본 가중치(S-RIM ${wtObj.srim}% · PER ${wtObj.per}% · PBR ${wtObj.pbr}%) 및 목표 PER ${activePer}배 기준입니다.`),
      srim_price: useSnapshotExact ? snapshotHit.srim_price : calc.srim_price,
      per_price: useSnapshotExact ? snapshotHit.per_price : calc.per_price,
      pbr_price: useSnapshotExact ? snapshotHit.pbr_price : calc.pbr_price,
      fair_price: useSnapshotExact ? snapshotHit.fair_price : calc.fair_price,
      upside_pct: useSnapshotExact ? snapshotHit.upside_pct : calc.upside_pct,
      grade: useSnapshotExact ? snapshotHit.grade : calc.grade,
      status: useSnapshotExact ? snapshotHit.status : calc.status,
      comment: useSnapshotExact ? snapshotHit.comment : calc.comment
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
    padTicker,
    computeFairPriceClient,
    computeSmartScore,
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
