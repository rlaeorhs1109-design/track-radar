(() => {
  'use strict';

  const ValEngine = window.TrackRadarValuation;
  if (!ValEngine) {
    console.error('TrackRadarValuation module failed to load.');
    return;
  }

  const STORAGE_KEYS = {
    TARGETS: 'track_radar_targets_v1',
    LOGS: 'track_radar_logs_v1',
    MACRO: 'track_radar_macro_v1',
    PAPER_MODE: 'track_radar_paper_mode_v1',
    SIDEBAR_COLLAPSED: 'track_radar_sidebar_collapsed_v1'
  };

  // 수급 레이더 공개 데이터: 로컬 스냅샷 우선 + 원격 폴백
  const LOCAL_MARKET_DATA_URL = './data/market_data.json';
  const MARKET_DATA_URL = 'https://rlaeorhs1109-design.github.io/stock-money/data/market_data.json';
  const PAPER_SEED_KRW = 10_000_000;

  // 대장주·적정주가 탭(#tab-val) 저평가 단일 판정 기준 (영구 숨김 금지, 매 렌더·갱신 시 최신값 기준 동적 판정)
  const UNDERVALUED_MIN_UPSIDE_PCT = 0;
  const EMPTY_UNDERVALUED_MSG = '현재 저평가 조건 충족 종목 없음 (갱신 시 자동 노출)';
  const UNCONFIRMED_STOCK_MSG = '공시/컨센서스 미확인 (선행 EPS·목표 PER 입력 권장)';

  function isUndervaluedStock(stock) {
    if (!stock || typeof stock !== 'object') return false;
    const rawFwdUp = stock.forward_upside_pct;
    if (rawFwdUp !== undefined && rawFwdUp !== null && rawFwdUp !== '') {
      const up = Number(rawFwdUp);
      if (!Number.isFinite(up)) return false;
      return up > UNDERVALUED_MIN_UPSIDE_PCT;
    }
    const rawFair = stock.forward_fair_value;
    const rawPrice = (stock.current_price !== undefined && stock.current_price !== null && stock.current_price !== '')
      ? stock.current_price
      : stock.price;
    const fair = Number(rawFair);
    const price = Number(rawPrice);
    if (!Number.isFinite(fair) || !Number.isFinite(price) || fair <= 0 || price <= 0) {
      return false;
    }
    const derivedUp = ((fair / price) - 1) * 100;
    return Number.isFinite(derivedUp) && derivedUp > UNDERVALUED_MIN_UPSIDE_PCT;
  }

  function formatRevisionMeta(rev) {
    const raw = String(rev || '').trim().toUpperCase();
    if (raw === 'UP' || raw === '상향') return { label: '상향', pill: 'pill-up' };
    if (raw === 'DOWN' || raw === '하향') return { label: '하향', pill: 'pill-down' };
    return { label: '보합', pill: 'pill-neutral' };
  }

  function buildEmptyTabReason(subTab, pool, regimeMinScore = 70) {
    const items = Array.isArray(pool) ? pool : [];
    if (!items.length) return EMPTY_UNDERVALUED_MSG;
    let overvalued = 0;
    let lowRerating = 0;
    let trapOrDilution = 0;
    let lowExplosive = 0;
    let weakSignals = 0;

    items.forEach((s) => {
      if (!isUndervaluedStock(s)) overvalued += 1;
      if (num(s.rerating_score ?? s.rerating?.score, 0) < 65) lowRerating += 1;
      if (s.value_trap_warn || s.dilution_risk || (s.hard_filter && s.hard_filter.excluded)) trapOrDilution += 1;
      const expMin = num(s.explosive_min_score, regimeMinScore);
      if (num(s.explosive_rerating_score) < expMin) lowExplosive += 1;
      if (!s.bottleneck_matched && num(s.explosive_signal_count) < 2) weakSignals += 1;
    });

    const parts = [];
    if (overvalued > 0) parts.push(`고평가 ${overvalued}`);
    if (subTab === 'rerating' && lowRerating > 0) parts.push(`체력미달 ${lowRerating}`);
    if (trapOrDilution > 0) parts.push(`리스크 ${trapOrDilution}`);
    if (subTab === 'explosive') {
      if (lowExplosive > 0) parts.push(`점수미달 ${lowExplosive}`);
      if (weakSignals > 0) parts.push(`시그널부족 ${weakSignals}`);
    }
    return parts.length ? `${EMPTY_UNDERVALUED_MSG} (${parts.join(' · ')})` : EMPTY_UNDERVALUED_MSG;
  }

  function filterBySubTab(subTab, pool) {
    const items = Array.isArray(pool) ? pool : [];
    if (subTab === 'rerating') {
      return items.filter((s) =>
        isUndervaluedStock(s)
        && num(s.rerating_score ?? s.rerating?.score, 0) >= 65
        && !s.value_trap_warn
        && (!s.hard_filter || s.hard_filter.passed)
      );
    }
    if (subTab === 'explosive') {
      return items.filter((s) =>
        isUndervaluedStock(s)
        && s.explosive_rerating_flag === true
        && !s.dilution_risk
        && (!s.hard_filter || s.hard_filter.passed)
      );
    }
    return items.filter((s) =>
      isUndervaluedStock(s)
      && !s.value_trap_warn
      && (!s.hard_filter || s.hard_filter.passed)
    );
  }

  const SIGNAL_META = {
    ALLOW: {
      label: '진입 허용',
      pillClass: 'pill-green',
      weightMultiplier: 1.0,
      filterOk: true,
      desc: '유동성 양호 · 계획된 최대 비중 내 신규 진입 허용'
    },
    REDUCE: {
      label: '비중 축소',
      pillClass: 'pill-amber',
      weightMultiplier: 0.5,
      filterOk: true,
      desc: '유동성 혼조 · 최대 비중 50% 축소 권고 및 분할 접근'
    },
    BLOCK: {
      label: '신규 매수 보류',
      pillClass: 'pill-red',
      weightMultiplier: 0.0,
      filterOk: false,
      desc: '유동성 위축 · 매크로 브레이크(BLOCK) 작동 — 신규 진입 기본 차단'
    }
  };

  const STANDARD_TARGET_FIELDS = [
    'ticker',
    'name',
    'mode',
    'base_price',
    'current_price',
    'predicted_price_20d',
    'target_buy_price',
    'stop_loss_price',
    'take_profit_price',
    'max_weight_pct',
    'momentum_score',
    'earnings_score',
    'market_filter_ok',
    'status',
    'memo',
    'created_at',
    'updated_at',
    'order_qty_mode',
    'split_count',
    'macro_signal'
  ];

  function normalizeMacroSignal(sig, fallback = 'BLOCK') {
    const upper = String(sig || '').trim().toUpperCase();
    if (upper === 'ALLOW') return 'ALLOW';
    if (upper === 'REDUCE') return 'REDUCE';
    if (upper === 'BLOCK' || upper === 'HOLD_OFF') return 'BLOCK';
    return fallback;
  }

  const STATUS_META = {
    WATCH: { label: 'WATCH', pill: 'pill-neutral', desc: '관찰' },
    READY: { label: 'READY', pill: 'pill-green', desc: '진입준비' },
    HOLDING: { label: 'HOLDING', pill: 'pill-blue', desc: '보유중' },
    STOP: { label: 'STOP', pill: 'pill-red', desc: '손절' },
    DONE: { label: 'DONE', pill: 'pill-violet', desc: '완료' }
  };

  const REASON_LABEL = {
    TAKE_PROFIT: '익절 도달',
    STOP_LOSS: '손절(무효화)',
    SCENARIO_END: '시나리오 청산',
    TIME_CUT: '기간 만료'
  };

  const SAMPLE_TARGETS = [
    {
      ticker: '005930',
      name: '삼성전자',
      mode: 'hold',
      base_price: 174000,
      current_price: 177900,
      predicted_price_20d: 215000,
      target_buy_price: 176000,
      stop_loss_price: 162000,
      take_profit_price: 218000,
      max_weight_pct: 20,
      momentum_score: 74,
      earnings_score: 88,
      market_filter_ok: false,
      status: 'READY',
      memo: 'HBM·메모리 실적 리레이팅 시나리오. 176,000원 부근 지지 및 외국인 순매수 전환 시 2회 분할 진입.',
      created_at: '2026-12-15T09:10:00.000Z',
      updated_at: '2026-12-17T09:25:00.000Z',
      order_qty_mode: 'pct',
      split_count: 2,
      macro_signal: 'BLOCK'
    },
    {
      ticker: '000660',
      name: 'SK하이닉스',
      mode: 'swing',
      base_price: 1180000,
      current_price: 1222000,
      predicted_price_20d: 1360000,
      target_buy_price: 1190000,
      stop_loss_price: 1120000,
      take_profit_price: 1350000,
      max_weight_pct: 15,
      momentum_score: 86,
      earnings_score: 92,
      market_filter_ok: false,
      status: 'HOLDING',
      memo: '단기 돌파 스윙 보유 중. 1,120,000원 종가 이탈 시 시나리오 무효화, 1,350,000원 1차 익절.',
      created_at: '2026-12-12T00:35:00.000Z',
      updated_at: '2026-12-17T09:25:00.000Z',
      order_qty_mode: 'pct',
      split_count: 1,
      macro_signal: 'BLOCK',
      paper_entry_price: 1190000,
      paper_weight_pct: 15,
      paper_entry_at: '2026-12-12T01:00:00.000Z'
    },
    {
      ticker: '353200',
      name: '대덕전자',
      mode: 'swing',
      base_price: 82500,
      current_price: 85300,
      predicted_price_20d: 99500,
      target_buy_price: 83000,
      stop_loss_price: 77500,
      take_profit_price: 98000,
      max_weight_pct: 10,
      momentum_score: 79,
      earnings_score: 76,
      market_filter_ok: false,
      status: 'WATCH',
      memo: 'AI 기판 수주 모멘텀 관찰 중. 눌림목 83,000원 도달 & 시장 신호등 비중축소 이상 전환 시 진입.',
      created_at: '2026-12-16T05:20:00.000Z',
      updated_at: '2026-12-17T09:25:00.000Z',
      order_qty_mode: 'pct',
      split_count: 1,
      macro_signal: 'BLOCK'
    }
  ];

  const SAMPLE_LOGS = [
    {
      id: 'log-sample-1',
      ticker: '005380',
      name: '현대차',
      mode: 'swing',
      entry_price: 248000,
      exit_price: 268500,
      return_pct: 8.27,
      weight_pct: 12,
      planned_rr: 2.35,
      reason: 'TAKE_PROFIT',
      macro_signal: 'REDUCE',
      review_memo: '비중 축소 구간이라 계획 대비 50% 비중만 진입. 1차 익절가 부근에서 규칙대로 분할 청산 완료.',
      entered_at: '2026-12-03T01:15:00.000Z',
      closed_at: '2026-12-11T05:40:00.000Z'
    }
  ];

  const state = {
    targets: [],
    logs: [],
    macro: {
      signal: 'BLOCK',
      score: null,
      phase: null,
      tradeDate: null,
      updatedAt: null,
      verdictTitle: '',
      source: 'loading' // 'live' | 'manual' | 'fallback' | 'loading'
    },
    valuation: {
      snapshotStocks: [],
      watchlist: [],
      cards: [],
      bySector: { all: [], semi: [], battery: [], ind: [], fin: [], bio: [] },
      scannedUniverseCount: 0,
      hardFilterExcludedCount: 0,
      snapshotLabel: '로딩 중',
      valUpdatedAt: '',
      valStaleFallback: false,
      valStaleReason: '',
      subTab: 'undervalued',
      valFilter: 'all',
      valSort: 'upside',
      sectorFilter: 'all',
      driverMap: null,
      driverSignals: null,
      driverUpdatedAt: '',
      driverStaleFallback: false,
      driverStaleReason: '',
      driverFilter: 'ALL',
      driverSource: 'builtin-fallback',
      leaderTop3: { updated_at: '', drivers: [], top3: [], hard_filter_excluded_count: 0 },
      lastQuickCalc: null
    },
    agent: {
      loaded: false,
      loading: false,
      subView: 'all', // 'all' | 'portfolio' | 'flow' | 'learning'
      fallback: false,
      fallbackReason: '',
      briefing: null,
      valuation: null,
      flow: null,
      risk: null,
      learning: null,
      pipeline: null
    },
    hub: {
      marketData: null,
      marketSource: 'loading', // 'local' | 'remote' | 'fallback' | 'loading'
      marketFallbackReason: '',
      feedback: null,
      flowByTicker: new Map(),
      radarFilter: 'all', // 'all' | 'stock_level' | 'accumulation' | 'trend'
      radarSort: 'stock_first' // 'stock_first' | 'upside' | 'flow'
    },
    modalValuation: null,
    paperMode: false,
    activeTab: 'market',
    sidebarCollapsed: false,
    drawerOpen: false,
    modeFilter: 'ALL',
    statusFilter: 'ALL',
    searchQuery: ''
  };

  // --- Utilities ---
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function num(val, fallback = 0) {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function fmtKRW(val) {
    const n = Math.round(num(val));
    return n.toLocaleString('ko-KR') + '원';
  }

  function fmtPct(val, digits = 1) {
    const n = num(val);
    const sign = n > 0 ? '+' : '';
    return `${sign}${n.toFixed(digits)}%`;
  }

  function fmtDateShort(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // --- Standard Target Normalization (Auto-trading bot contract: 20 fixed fields) ---
  function normalizeTarget(raw, currentMacroSig = null) {
    const mode = raw.mode === 'hold' ? 'hold' : 'swing';
    const validStatuses = ['WATCH', 'READY', 'HOLDING', 'STOP', 'DONE'];
    const status = validStatuses.includes(raw.status) ? raw.status : 'WATCH';
    const base_price = Math.max(1, num(raw.base_price, num(raw.current_price, 10000)));
    const current_price = Math.max(1, num(raw.current_price, base_price));
    const target_buy_price = Math.max(1, num(raw.target_buy_price, current_price));
    const stop_loss_price = Math.max(1, num(raw.stop_loss_price, Math.round(target_buy_price * 0.93)));
    const take_profit_price = Math.max(1, num(raw.take_profit_price, Math.round(target_buy_price * 1.15)));
    const predicted_price_20d = Math.max(1, num(raw.predicted_price_20d, take_profit_price));
    const nowIso = new Date().toISOString();
    const created_at = raw.created_at || nowIso;
    const updated_at = raw.updated_at || created_at;
    const order_qty_mode = raw.order_qty_mode === 'krw' ? 'krw' : 'pct';
    const split_count = Math.min(20, Math.max(1, Math.round(num(raw.split_count, 1))));
    const fallbackSig = currentMacroSig || state.macro?.signal || 'BLOCK';
    const macro_signal = normalizeMacroSignal(raw.macro_signal, fallbackSig);
    const market_filter_ok = typeof raw.market_filter_ok === 'boolean'
      ? raw.market_filter_ok
      : (SIGNAL_META[macro_signal]?.filterOk ?? false);

    const item = {
      ticker: ValEngine.padTicker(raw.ticker || ''),
      name: String(raw.name || '').trim(),
      mode,
      base_price,
      current_price,
      predicted_price_20d,
      target_buy_price,
      stop_loss_price,
      take_profit_price,
      max_weight_pct: Math.min(100, Math.max(1, num(raw.max_weight_pct, 10))),
      momentum_score: Math.min(100, Math.max(0, Math.round(num(raw.momentum_score, 50)))),
      earnings_score: Math.min(100, Math.max(0, Math.round(num(raw.earnings_score, 50)))),
      market_filter_ok,
      status,
      memo: String(raw.memo || '').trim(),
      created_at,
      updated_at,
      order_qty_mode,
      split_count,
      macro_signal
    };

    if (num(raw.paper_entry_price) > 0) {
      item.paper_entry_price = num(raw.paper_entry_price);
      item.paper_weight_pct = num(raw.paper_weight_pct, item.max_weight_pct);
      item.paper_entry_at = raw.paper_entry_at || item.created_at;
    }
    return item;
  }

  function toStandardExportTarget(t) {
    const sig = normalizeMacroSignal(t.macro_signal, state.macro.signal);
    return {
      ticker: t.ticker,
      name: t.name,
      mode: t.mode,
      base_price: t.base_price,
      current_price: t.current_price,
      predicted_price_20d: t.predicted_price_20d,
      target_buy_price: t.target_buy_price,
      stop_loss_price: t.stop_loss_price,
      take_profit_price: t.take_profit_price,
      max_weight_pct: t.max_weight_pct,
      momentum_score: t.momentum_score,
      earnings_score: t.earnings_score,
      market_filter_ok: Boolean(t.market_filter_ok),
      status: t.status,
      memo: t.memo,
      created_at: t.created_at,
      updated_at: t.updated_at || t.created_at,
      order_qty_mode: t.order_qty_mode === 'krw' ? 'krw' : 'pct',
      split_count: Math.max(1, Math.round(num(t.split_count, 1))),
      macro_signal: sig
    };
  }

  function findValuationByTicker(ticker) {
    const t = ValEngine.padTicker(ticker);
    if (!t) return null;
    const direct = state.valuation.cards.find((c) => ValEngine.padTicker(c.ticker) === t)
      || state.valuation.snapshotStocks.find((c) => ValEngine.padTicker(c.ticker) === t);
    if (direct) return direct;
    const top3List = state.valuation.leaderTop3?.top3 || [];
    for (const ld of top3List) {
      if (ValEngine.padTicker(ld.ticker) === t) return ld;
      const dHit = (ld.derivatives || []).find((d) => ValEngine.padTicker(d.ticker) === t);
      if (dHit) return dHit;
      const coHit = (ld.co_leaders || []).find((c) => ValEngine.padTicker(c.ticker) === t);
      if (coHit) return coHit;
    }
    const builtProf = ValEngine.BUILTIN_DRIVER_PROFILES?.[t];
    if (builtProf) {
      return ValEngine.evaluateStockRecord({ ...builtProf, kr_fallback_tier: 3 }, { ...builtProf, _snapOrigin: 'builtin' });
    }
    const cnsHit = typeof ValEngine.getConsensusCacheEntry === 'function' ? ValEngine.getConsensusCacheEntry(t) : null;
    const uniHit = typeof ValEngine.getUniverseIndexEntry === 'function' ? ValEngine.getUniverseIndexEntry(t) : null;
    const fallbackHit = cnsHit || uniHit;
    if (fallbackHit) {
      return ValEngine.evaluateStockRecord({ ticker: t, name: fallbackHit.name, sector: fallbackHit.sector, target_per: 'auto' }, fallbackHit, ValEngine.DEFAULT_REQ_RETURN_PCT, normalizeMacroSignal(state.macro.signal));
    }
    return null;
  }

  function computeMetrics(t) {
    const upsidePct = ((t.predicted_price_20d - t.current_price) / t.current_price) * 100;
    const tpUpsidePct = ((t.take_profit_price - t.current_price) / t.current_price) * 100;
    const baseDiffPct = ((t.current_price - t.base_price) / t.base_price) * 100;
    const stopBufferPct = ((t.current_price - t.stop_loss_price) / t.current_price) * 100;

    const refEntry = (t.status === 'HOLDING' && t.paper_entry_price) ? t.paper_entry_price : t.target_buy_price;
    const risk = refEntry - t.stop_loss_price;
    const reward = t.take_profit_price - refEntry;
    const rr = (risk > 0 && reward > 0) ? (reward / risk) : null;

    const span = t.take_profit_price - t.stop_loss_price;
    const progressRaw = span > 0 ? ((t.current_price - t.stop_loss_price) / span) * 100 : 50;
    const progressPct = Math.max(0, Math.min(100, progressRaw));
    const entryPosPct = span > 0 ? Math.max(0, Math.min(100, ((t.target_buy_price - t.stop_loss_price) / span) * 100)) : 35;

    const paperEntry = t.paper_entry_price || t.target_buy_price;
    const unrealizedPct = ((t.current_price - paperEntry) / paperEntry) * 100;
    const effMultiplier = SIGNAL_META[state.macro.signal]?.weightMultiplier ?? 1;
    const effectiveWeightPct = Math.round(t.max_weight_pct * effMultiplier * 10) / 10;

    return {
      upsidePct,
      tpUpsidePct,
      baseDiffPct,
      stopBufferPct,
      rr,
      progressPct,
      entryPosPct,
      unrealizedPct,
      effectiveWeightPct
    };
  }

  // --- Persistence ---
  function loadState() {
    try {
      const savedMacro = localStorage.getItem(STORAGE_KEYS.MACRO);
      if (savedMacro) {
        const parsed = JSON.parse(savedMacro);
        if (parsed) {
          const normalizedSig = normalizeMacroSignal(parsed.signal, '');
          if (SIGNAL_META[normalizedSig]) {
            state.macro = { ...state.macro, ...parsed, signal: normalizedSig };
          }
        }
      }
    } catch {
      // ignore
    }

    try {
      const savedTargets = localStorage.getItem(STORAGE_KEYS.TARGETS);
      if (savedTargets) {
        const parsed = JSON.parse(savedTargets);
        state.targets = Array.isArray(parsed)
          ? parsed.map((raw) => normalizeTarget(raw, state.macro.signal))
          : SAMPLE_TARGETS.map((raw) => normalizeTarget(raw, state.macro.signal));
      } else {
        state.targets = SAMPLE_TARGETS.map((raw) => normalizeTarget(raw, state.macro.signal));
        localStorage.setItem(STORAGE_KEYS.TARGETS, JSON.stringify(state.targets));
      }
    } catch {
      state.targets = SAMPLE_TARGETS.map((raw) => normalizeTarget(raw, state.macro.signal));
    }

    try {
      const savedLogs = localStorage.getItem(STORAGE_KEYS.LOGS);
      if (savedLogs) {
        const parsed = JSON.parse(savedLogs);
        state.logs = Array.isArray(parsed) ? parsed : [...SAMPLE_LOGS];
      } else {
        state.logs = [...SAMPLE_LOGS];
        localStorage.setItem(STORAGE_KEYS.LOGS, JSON.stringify(state.logs));
      }
    } catch {
      state.logs = [...SAMPLE_LOGS];
    }

    try {
      state.paperMode = localStorage.getItem(STORAGE_KEYS.PAPER_MODE) === '1';
    } catch {
      state.paperMode = false;
    }

    try {
      state.sidebarCollapsed = localStorage.getItem(STORAGE_KEYS.SIDEBAR_COLLAPSED) === '1';
    } catch {
      state.sidebarCollapsed = false;
    }

    syncTargetMarketFilters(state.macro.signal);

    state.valuation.watchlist = ValEngine.getWatchlist();
    // 0ms 즉시 렌더링: 내장 기준 스냅샷 및 드라이버 맵/시그널로 초기 페인트에 바로 표시
    state.valuation.snapshotStocks = (ValEngine.BUILTIN_SNAPSHOT_STOCKS || []).map((s) =>
      ValEngine.evaluateStockRecord({ ...s, kr_fallback_tier: 3 }, { ...s, _snapOrigin: 'builtin' })
    );
    state.valuation.driverMap = ValEngine.BUILTIN_DRIVER_MAP;
    state.valuation.driverSignals = ValEngine.BUILTIN_DRIVER_SIGNALS;
    state.valuation.snapshotLabel = '기준 스냅샷';
    rebuildValuationCardsFromSnapshot();
    rebuildLeaderTop3();
    populateValuationPresets();
  }

  function saveTargets() {
    try {
      localStorage.setItem(STORAGE_KEYS.TARGETS, JSON.stringify(state.targets));
    } catch {
      // ignore
    }
  }

  function saveLogs() {
    try {
      localStorage.setItem(STORAGE_KEYS.LOGS, JSON.stringify(state.logs));
    } catch {
      // ignore
    }
  }

  function saveMacro() {
    try {
      localStorage.setItem(STORAGE_KEYS.MACRO, JSON.stringify(state.macro));
    } catch {
      // ignore
    }
  }

  // --- Macro Brake (수급 레이더 PRO 유동성 점수·기준일 전용 연동) ---
  function scoreToSignal(score, phase) {
    if (Number.isFinite(score)) {
      if (score >= 70) return 'ALLOW';
      if (score >= 50) return 'REDUCE';
      return 'BLOCK';
    }
    if (phase === 'BULL') return 'ALLOW';
    if (phase === 'TRANSITION') return 'REDUCE';
    return 'BLOCK';
  }

  function syncTargetMarketFilters(signal) {
    const sig = normalizeMacroSignal(signal);
    const ok = SIGNAL_META[sig]?.filterOk ?? false;
    const nowIso = new Date().toISOString();
    let changed = false;
    state.targets.forEach((t) => {
      if (t.status === 'WATCH' || t.status === 'READY' || t.status === 'HOLDING') {
        if (t.market_filter_ok !== ok || t.macro_signal !== sig) {
          t.market_filter_ok = ok;
          t.macro_signal = sig;
          t.updated_at = nowIso;
          changed = true;
        }
      }
    });
    if (changed) saveTargets();
  }

  async function fetchMacroData(isManualRefresh = false) {
    const badge = $('macroSourceBadge');
    if (badge) {
      badge.textContent = '동기화 중...';
      badge.className = 'pill pill-neutral';
    }

    let data = null;
    let dataSource = 'fallback';

    // 1) 로컬 동기화 스냅샷(./data/market_data.json) 우선 조회 (CORS 무관·즉시 응답)
    data = await fetchJsonWithTimeout(`${LOCAL_MARKET_DATA_URL}?t=${Date.now()}`, 4500);
    if (data && typeof data === 'object') {
      dataSource = 'local';
    } else {
      // 2) 원격 수급 레이더 공개 JSON 폴백
      data = await fetchJsonWithTimeout(`${MARKET_DATA_URL}?t=${Date.now()}`, 6000);
      if (data && typeof data === 'object') {
        dataSource = 'remote';
      }
    }

    if (data) {
      const score = Number.isFinite(Number(data?.briefing?.score)) ? Number(data.briefing.score) : null;
      const phase = data?.briefing?.phase || null;
      const signal = scoreToSignal(score, phase);

      state.hub.marketData = data;
      state.hub.marketSource = dataSource;
      state.hub.marketFallbackReason = '';

      state.macro = {
        signal,
        score,
        phase,
        tradeDate: data?.latest_trade_date || null,
        updatedAt: data?.updated_at || null,
        verdictTitle: data?.briefing?.verdict_title || '',
        source: 'live'
      };

      syncTargetMarketFilters(signal);
      recomputeRegimeScores();
      saveMacro();
      renderAll();
      if (isManualRefresh) {
        showToast(`시장 수급 동기화 완료 (유동성 ${score ?? '-'}점 · ${SIGNAL_META[signal].label})`);
      }
    } else {
      if (state.macro.source === 'loading') {
        state.macro.signal = state.macro.signal || 'REDUCE';
      }
      state.macro.source = 'fallback';
      state.hub.marketSource = 'fallback';
      state.hub.marketFallbackReason = '시장 수급 데이터(data/market_data.json) 로드 실패 — 저장된 매크로 신호등 기준으로 표시합니다.';
      syncTargetMarketFilters(state.macro.signal);
      recomputeRegimeScores();
      saveMacro();
      renderAll();
      if (isManualRefresh) {
        showToast('시장 수급 네트워크/오프라인 — 폴백 모드로 표시 중');
      }
    }
  }

  function setManualMacroSignal(signal) {
    const sig = normalizeMacroSignal(signal, '');
    if (!SIGNAL_META[sig]) return;
    state.macro.signal = sig;
    state.macro.source = 'manual';
    syncTargetMarketFilters(sig);
    recomputeRegimeScores();
    saveMacro();
    renderAll();
    const prof = ValEngine.getRegimeWeightProfile(sig);
    showToast(`시장 신호등 전환: ${SIGNAL_META[sig].label} · 레짐 튜닝(${prof.shortLabel})`);
  }

  // --- Valuation Engine Integration ---
  function recomputeRegimeScores() {
    const macroSig = normalizeMacroSignal(state.macro.signal);
    rebuildValuationCardsFromSnapshot();
    rebuildLeaderTop3();
    if (typeof ValEngine.buildUniverseSectorTop10Cache === 'function') {
      ValEngine.buildUniverseSectorTop10Cache({ macroSignal: macroSig });
    }
  }

  function rebuildLeaderTop3() {
    const macroSig = normalizeMacroSignal(state.macro.signal);
    state.valuation.leaderTop3 = ValEngine.buildLeaderTop3AndDerivatives(
      state.valuation.snapshotStocks,
      state.valuation.driverMap,
      state.valuation.driverSignals,
      state.valuation.driverFilter,
      macroSig
    );
  }

  function rebuildValuationCardsFromSnapshot() {
    const macroSig = normalizeMacroSignal(state.macro.signal);
    const wl = state.valuation.watchlist;
    const snapMap = new Map(
      state.valuation.snapshotStocks.map((s) => [ValEngine.padTicker(s.ticker), s])
    );

    state.valuation.cards = wl.map((item) => {
      const hit = snapMap.get(ValEngine.padTicker(item.ticker)) || null;
      const evaluated = ValEngine.evaluateStockRecord(item, hit, ValEngine.DEFAULT_REQ_RETURN_PCT, macroSig);
      const drvCtx = ValEngine.findDriverContextByTicker(
        evaluated.ticker,
        state.valuation.driverMap,
        state.valuation.driverSignals
      );
      if (drvCtx) {
        const rr = ValEngine.computeReratingScore(evaluated, drvCtx.strength, macroSig);
        const underv = ValEngine.computeUndervaluedMetrics({ ...evaluated, rerating_score: rr.score }, rr.score, macroSig);
        const exp = ValEngine.computeExplosiveRerating({ ...evaluated, rerating_score: rr.score }, drvCtx, null, macroSig);
        return { ...evaluated, driver_context: drvCtx, rerating_score: rr.score, rerating: rr, ...underv, ...exp };
      }
      return evaluated;
    });
  }

  async function initValuationEngine() {
    const [snap, drvBundle] = await Promise.all([
      ValEngine.loadLocalValuationSnapshot(),
      ValEngine.loadDriverBundle()
    ]);

    state.valuation.driverMap = drvBundle.driverMap;
    state.valuation.driverSignals = drvBundle.driverSignals;
    state.valuation.driverSource = drvBundle.source;
    state.valuation.driverUpdatedAt = drvBundle.updated_at || '';
    state.valuation.driverStaleFallback = Boolean(drvBundle.stale_fallback);
    state.valuation.driverStaleReason = drvBundle.stale_reason || '';

    state.valuation.snapshotStocks = snap.stocks || [];
    state.valuation.consensusCache = snap.consensus_cache || null;
    state.valuation.universeIndex = snap.universe_index || null;
    populateUniverseAutocomplete();
    state.valuation.scannedUniverseCount = snap.scanned_universe_count || snap.stocks.length;
    state.valuation.hardFilterExcludedCount = snap.hard_filter_excluded_count || 0;
    state.valuation.valUpdatedAt = snap.updated_at || snap.generated_at || '';
    state.valuation.valStaleFallback = Boolean(snap.stale_fallback);
    state.valuation.valStaleReason = snap.stale_reason || '';
    state.valuation.snapshotLabel = snap.source === 'local-json'
      ? (state.valuation.valUpdatedAt ? state.valuation.valUpdatedAt.slice(5, 16) : '최신')
      : '기준가';

    const macroSig = normalizeMacroSignal(state.macro.signal);
    if (typeof ValEngine.buildUniverseSectorTop10Cache === 'function') {
      ValEngine.buildUniverseSectorTop10Cache({ macroSignal: macroSig });
    }

    rebuildValuationCardsFromSnapshot();
    rebuildLeaderTop3();
    populateValuationPresets();
    renderAll();
  }

  function populateValuationPresets() {
    const sel = $('fPresetSelect');
    if (!sel) return;
    const cards = state.valuation.cards || [];
    const saved = ValEngine.getSavedCalcs();

    const opts = ['<option value="">-- 직접 입력 또는 적정주가 분석 종목 선택 --</option>'];
    if (cards.length) {
      opts.push('<optgroup label="스냅샷 선행 적정주가">');
      cards.forEach((c, i) => {
        const fwdVal = c.forward_fair_value ?? c.fair_price;
        const fwdUp = c.forward_upside_pct ?? c.upside_pct;
        opts.push(
          `<option value="val:${i}">${escapeHtml(c.name)} (${escapeHtml(c.ticker)}) · 현재 ${fmtKRW(c.price)} / 선행 ${fmtKRW(fwdVal)} (${fmtPct(fwdUp, 1)})</option>`
        );
      });
      opts.push('</optgroup>');
    }
    if (saved.length) {
      opts.push('<optgroup label="즉석 계산기 선행 저장 메모">');
      saved.forEach((s, i) => {
        opts.push(
          `<option value="calc:${i}">${escapeHtml(s.name)} · 현재 ${fmtKRW(s.price)} / 선행 ${fmtKRW(s.forward_fair_value ?? s.fair)} (${fmtPct(s.forward_upside_pct ?? s.upside, 1)})</option>`
        );
      });
      opts.push('</optgroup>');
    }
    sel.innerHTML = opts.join('');
  }

  // --- Rendering ---
  function renderMacroBanner() {
    const m = state.macro;
    const sig = normalizeMacroSignal(m.signal);
    const meta = SIGNAL_META[sig] || SIGNAL_META.BLOCK;
    const banner = $('macroBanner');
    if (banner) banner.className = `macro-banner signal-${sig}`;

    const lg = $('lampGreen');
    const la = $('lampAmber');
    const lr = $('lampRed');
    if (lg) lg.className = `lamp-dot ${sig === 'ALLOW' ? 'on-green' : ''}`;
    if (la) la.className = `lamp-dot ${sig === 'REDUCE' ? 'on-amber' : ''}`;
    if (lr) lr.className = `lamp-dot ${sig === 'BLOCK' ? 'on-red' : ''}`;

    const verdictEl = $('macroVerdictText');
    if (verdictEl) {
      verdictEl.textContent = meta.label;
      verdictEl.className = `macro-verdict ${sig === 'ALLOW' ? 'macro-allow' : sig === 'REDUCE' ? 'warn-txt' : 'pos'}`;
    }

    const badge = $('macroSourceBadge');
    if (badge) {
      if (m.source === 'live') {
        badge.textContent = '수급 레이더 자동연동';
        badge.className = 'pill pill-blue';
      } else if (m.source === 'manual') {
        badge.textContent = '수동 선택';
        badge.className = 'pill pill-violet';
      } else {
        badge.textContent = '오프라인·폴백 (수동 가능)';
        badge.className = 'pill pill-amber';
      }
    }

    const metaEl = $('macroMetaText');
    if (metaEl) {
      const parts = [];
      if (m.score !== null) parts.push(`유동성 ${m.score}점`);
      if (m.tradeDate) parts.push(`기준일 ${m.tradeDate}`);
      if (m.verdictTitle && m.source === 'live') parts.push(m.verdictTitle);
      parts.push(meta.desc);
      metaEl.textContent = parts.join(' · ');
    }

    document.querySelectorAll('.sig-btn').forEach((btn) => {
      const sig = btn.dataset.signal;
      btn.className = `sig-btn ${sig === m.signal ? `active-${sig}` : ''}`;
    });
  }

  function renderPaperStrip() {
    const strip = $('paperStrip');
    const toggle = $('paperModeToggle');
    const badge = $('paperStateBadge');
    const sub = $('paperSubText');

    if (toggle) toggle.checked = state.paperMode;
    if (strip) strip.className = `paper-strip ${state.paperMode ? 'active' : ''}`;

    if (badge && sub) {
      if (state.paperMode) {
        badge.textContent = 'ON · 가상 매매 활성';
        badge.className = 'pill pill-violet';
        sub.textContent = '카드에서 가상 진입/청산 실행 가능 · 청산 시 완료/복기 로그 자동 누적';
      } else {
        badge.textContent = 'OFF · 추적 전용';
        badge.className = 'pill pill-neutral';
        sub.textContent = '켜면 카드에서 가상 진입·청산을 실행하고 완료/복기 로그에 자동 누적합니다.';
      }
    }

    const holdings = state.targets.filter((t) => t.status === 'HOLDING');
    const hcEl = $('psHoldingCount');
    if (hcEl) hcEl.textContent = `${holdings.length}건`;

    const totalLogs = state.logs.length;
    const wins = state.logs.filter((l) => num(l.return_pct) > 0).length;
    const weightedRet = state.logs.reduce((acc, l) => acc + (num(l.return_pct) * (num(l.weight_pct, 10) / 100)), 0);

    const pnlEl = $('psRealizedPnl');
    if (pnlEl) {
      pnlEl.textContent = fmtPct(weightedRet, 2);
      pnlEl.className = weightedRet > 0 ? 'pos' : weightedRet < 0 ? 'neg' : '';
    }
    const wrEl = $('psWinRate');
    if (wrEl) wrEl.textContent = totalLogs ? `${Math.round((wins / totalLogs) * 100)}%` : '-';
  }

  function renderBoardKPIs() {
    const active = state.targets.filter((t) => t.status !== 'DONE' && t.status !== 'STOP');
    const swingCnt = active.filter((t) => t.mode === 'swing').length;
    const holdCnt = active.filter((t) => t.mode === 'hold').length;
    const readyCnt = state.targets.filter((t) => t.status === 'READY').length;
    const holdingCnt = state.targets.filter((t) => t.status === 'HOLDING').length;
    const okCnt = active.filter((t) => t.market_filter_ok).length;

    if ($('kpiTotal')) $('kpiTotal').textContent = `${active.length}종목`;
    if ($('kpiModeSplit')) $('kpiModeSplit').textContent = `스윙 ${swingCnt} · 중기 ${holdCnt}`;
    if ($('kpiActionable')) $('kpiActionable').textContent = `${readyCnt} / ${holdingCnt}`;
    if ($('kpiFilterOk')) $('kpiFilterOk').textContent = `매크로 통과 ${okCnt}건`;

    const metricsList = active.map(computeMetrics);
    const avgUpside = metricsList.length
      ? metricsList.reduce((s, m) => s + m.upsidePct, 0) / metricsList.length
      : 0;
    const validRRs = metricsList.map((m) => m.rr).filter((v) => v !== null);
    const avgRR = validRRs.length
      ? validRRs.reduce((s, v) => s + v, 0) / validRRs.length
      : null;

    const upEl = $('kpiAvgUpside');
    if (upEl) {
      upEl.textContent = fmtPct(avgUpside, 1);
      upEl.className = `kpi-val ${avgUpside >= 0 ? 'ok' : 'neg'}`;
    }

    const rrEl = $('kpiAvgRR');
    if (rrEl) {
      rrEl.textContent = avgRR !== null ? `1 : ${avgRR.toFixed(2)}` : '-';
      rrEl.className = `kpi-val ${avgRR !== null && avgRR >= 2 ? 'ok' : avgRR !== null && avgRR >= 1.2 ? 'warn-txt' : ''}`;
    }
  }

  function getFilteredTargets() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.targets
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => {
        if (state.modeFilter !== 'ALL' && item.mode !== state.modeFilter) return false;
        if (state.statusFilter !== 'ALL' && item.status !== state.statusFilter) return false;
        if (q) {
          const hay = `${item.name} ${item.ticker} ${item.memo}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }

  function renderCards() {
    const grid = $('targetCardsGrid');
    if (!grid) return;
    const filtered = getFilteredTargets();

    if (!filtered.length) {
      grid.innerHTML = `
        <div class="empty-box" style="grid-column: 1 / -1;">
          <h3>조건에 맞는 추적 종목이 없습니다</h3>
          <p>필터를 초기화하거나 상단의 [+ 종목 추가] 버튼으로 새 추적 시나리오를 등록해 보세요.</p>
          <button type="button" class="btn-chip accent" data-action="empty-add">+ 새 추적 종목 등록</button>
        </div>
      `;
      return;
    }

    grid.innerHTML = filtered.map(({ item: t, idx }) => {
      const m = computeMetrics(t);
      const stMeta = STATUS_META[t.status] || STATUS_META.WATCH;
      const modePill = t.mode === 'swing'
        ? '<span class="pill pill-amber">스윙 5~15일</span>'
        : '<span class="pill pill-violet">중기 20~60일</span>';
      const activeSig = normalizeMacroSignal(state.macro.signal);
      const filterPill = t.market_filter_ok
        ? (activeSig === 'REDUCE'
          ? '<span class="pill pill-amber">비중축소(50%)</span>'
          : '<span class="pill pill-green">진입허용</span>')
        : '<span class="pill pill-red">BLOCK 차단</span>';
      const orderPill = `<span class="pill pill-neutral">${t.split_count || 1}분할·${t.order_qty_mode === 'krw' ? 'KRW' : '%'}</span>`;

      const stopClass = m.stopBufferPct <= 0 ? 'neg' : m.stopBufferPct < 3.5 ? 'warn-txt' : 'ok';
      const rrText = m.rr !== null ? `1 : ${m.rr.toFixed(2)}` : '-';
      const rrClass = m.rr === null ? '' : m.rr >= 2 ? 'ok' : m.rr >= 1.2 ? 'warn-txt' : 'neg';
      const fillBg = m.stopBufferPct <= 0
        ? 'var(--kr-down)'
        : m.progressPct >= 85
          ? 'var(--kr-up)'
          : 'var(--accent)';

      const weightSub = activeSig === 'REDUCE'
        ? `권고 ${m.effectiveWeightPct}% (50%)`
        : activeSig === 'BLOCK'
          ? '신규 보류'
          : '정상 허용';

      // 연동된 3대 선행 적정주가 모델 + 미래체력 + 한국 3단계 폴백 + 드라이버 참조 바
      const valHit = findValuationByTicker(t.ticker);
      const drvCtx = ValEngine.findDriverContextByTicker(
        t.ticker,
        state.valuation.driverMap,
        state.valuation.driverSignals
      );
      let valRefHtml = '';
      const fwdFairHit = valHit ? num(valHit.forward_fair_value ?? valHit.fair_price, 0) : 0;
      if (valHit && fwdFairHit > 0) {
        const liveMargin = Number((((fwdFairHit / t.current_price) - 1) * 100).toFixed(1));
        const hf = valHit.hard_filter || ValEngine.evaluateHardFilter(valHit);
        const rr = ValEngine.computeReratingScore(
          { ...valHit, upside_pct: liveMargin, hard_filter: hf },
          drvCtx ? drvCtx.strength : 55,
          state.macro.signal
        );
        const revMeta = formatRevisionMeta(valHit.revision_trend);
        const refTone = hf.excluded ? 'fail' : liveMargin >= 10 ? '' : liveMargin >= -10 ? 'warn' : 'fail';
        const refPill = liveMargin >= 10 ? 'pill-up' : liveMargin >= -10 ? 'pill-neutral' : 'pill-down';
        valRefHtml = `
          <div class="val-ref-bar ${refTone}">
            <div class="val-ref-info">
              <span>선행 적정 <strong class="num">${fmtKRW(fwdFairHit)}</strong></span>
              <span class="pill ${refPill}">${fmtPct(liveMargin, 1)}</span>
              <span class="pill ${revMeta.pill}">리비전 ${revMeta.label}</span>
              <span class="pill ${rr.pillClass}">체력 ${rr.score}점</span>
            </div>
            <button type="button" class="btn-sm" data-action="go-val" style="padding:3px 8px; font-size:10.5px;">선행모델</button>
          </div>
        `;
      }

      let macroWarnHtml = '';
      if (!t.market_filter_ok && (t.status === 'WATCH' || t.status === 'READY')) {
        macroWarnHtml = `<div class="macro-warn-note">🚫 매크로 브레이크(BLOCK) 작동 중 — 신규 진입 기본 차단(market_filter_ok: false). 수동 오버라이드 확인 시에만 진입할 수 있습니다.</div>`;
      } else if (activeSig === 'REDUCE' && (t.status === 'WATCH' || t.status === 'READY' || t.status === 'HOLDING')) {
        macroWarnHtml = `<div class="macro-reduce-note">⚠️ 비중 축소(REDUCE) 권고 · 최대 비중 ${t.max_weight_pct}% → 50% 축소 권고 <strong>${m.effectiveWeightPct}%</strong></div>`;
      }

      const holdingHtml = (t.status === 'HOLDING')
        ? `
          <div class="paper-holding-box">
            <span>보유 기준가 <strong>${fmtKRW(t.paper_entry_price || t.target_buy_price)}</strong> · 비중 ${t.paper_weight_pct || t.max_weight_pct}%</span>
            <strong class="${m.unrealizedPct >= 0 ? 'pos' : 'neg'}">평가 ${fmtPct(m.unrealizedPct, 2)}</strong>
          </div>
        `
        : '';

      let paperBtns = '';
      if (state.paperMode) {
        if (t.status === 'WATCH' || t.status === 'READY') {
          paperBtns = `<button type="button" class="btn-sm success" data-action="paper-entry" data-idx="${idx}">가상 진입</button>`;
        } else if (t.status === 'HOLDING') {
          paperBtns = `<button type="button" class="btn-sm warn" data-action="paper-exit" data-idx="${idx}">가상 청산·복기</button>`;
        } else {
          paperBtns = `<button type="button" class="btn-sm primary" data-action="reopen" data-idx="${idx}">재추적(WATCH)</button>`;
        }
      } else if (t.status === 'DONE' || t.status === 'STOP') {
        paperBtns = `<button type="button" class="btn-sm primary" data-action="reopen" data-idx="${idx}">재추적</button>`;
      }

      return `
        <article class="target-card status-${escapeHtml(t.status)}">
          <div class="tc-head">
            <div class="tc-identity">
              <div class="tc-name-row">
                <span class="tc-name">${escapeHtml(t.name)}</span>
                <span class="tc-ticker">${escapeHtml(t.ticker)}</span>
              </div>
              <div class="tc-badges">
                ${modePill}
                <span class="pill ${stMeta.pill}">${stMeta.label}</span>
                ${filterPill}
                ${orderPill}
              </div>
            </div>
            <div class="tc-price-col">
              <div class="tc-now-label">현재가</div>
              <div class="tc-now-price">${fmtKRW(t.current_price)}</div>
              <div class="tc-base-diff ${m.baseDiffPct >= 0 ? 'pos' : 'neg'}">기준 대비 ${fmtPct(m.baseDiffPct, 1)}</div>
            </div>
          </div>

          <div class="tc-metrics">
            <div class="tc-metric">
              <div class="tc-m-lbl">예상 수익률</div>
              <div class="tc-m-val ${m.upsidePct >= 0 ? 'ok' : 'neg'}">${fmtPct(m.upsidePct, 1)}</div>
              <div class="tc-m-sub">20D ${fmtKRW(t.predicted_price_20d)}</div>
            </div>
            <div class="tc-metric">
              <div class="tc-m-lbl">손절 여유</div>
              <div class="tc-m-val ${stopClass}">${m.stopBufferPct <= 0 ? '이탈' : fmtPct(m.stopBufferPct, 1)}</div>
              <div class="tc-m-sub">${fmtKRW(t.stop_loss_price)}</div>
            </div>
            <div class="tc-metric">
              <div class="tc-m-lbl">손익비 (R:R)</div>
              <div class="tc-m-val ${rrClass}">${rrText}</div>
              <div class="tc-m-sub">익절 ${fmtPct(m.tpUpsidePct, 1)}</div>
            </div>
            <div class="tc-metric">
              <div class="tc-m-lbl">최대 비중</div>
              <div class="tc-m-val">${t.max_weight_pct}%</div>
              <div class="tc-m-sub">${weightSub}</div>
            </div>
          </div>

          ${valRefHtml}

          <div class="range-box">
            <div class="range-top">
              <span>가격 구간 진행률 (손절 → 익절)</span>
              <strong>${Math.round(m.progressPct)}%</strong>
            </div>
            <div class="range-track">
              <div class="range-fill" style="width:${m.progressPct}%; background:${fillBg};"></div>
              <span class="range-marker entry" style="left:${m.entryPosPct}%;" title="목표 진입가 ${fmtKRW(t.target_buy_price)}"></span>
              <span class="range-marker now" style="left:${m.progressPct}%;" title="현재가 ${fmtKRW(t.current_price)}"></span>
            </div>
            <div class="range-ticks">
              <div class="tick-left">
                <span class="tick-lbl">손절가</span>
                <span class="tick-val neg">${fmtKRW(t.stop_loss_price)}</span>
              </div>
              <div class="tick-mid">
                <span class="tick-lbl">목표 진입가</span>
                <span class="tick-val warn-txt">${fmtKRW(t.target_buy_price)}</span>
              </div>
              <div class="tick-right">
                <span class="tick-lbl">익절가</span>
                <span class="tick-val ok">${fmtKRW(t.take_profit_price)}</span>
              </div>
            </div>
          </div>

          <div class="score-pair">
            <div class="score-mini">
              <div class="score-mini-head"><span>모멘텀 점수</span><strong class="num">${t.momentum_score}점</strong></div>
              <div class="mini-bar"><div class="mini-bar-fill" style="width:${t.momentum_score}%; background:var(--kr-up);"></div></div>
            </div>
            <div class="score-mini">
              <div class="score-mini-head"><span>실적 점수</span><strong class="num">${t.earnings_score}점</strong></div>
              <div class="mini-bar"><div class="mini-bar-fill" style="width:${t.earnings_score}%; background:var(--accent);"></div></div>
            </div>
          </div>

          ${holdingHtml}
          ${macroWarnHtml}
          ${t.memo ? `<div class="tc-memo">${escapeHtml(t.memo)}</div>` : ''}

          <div class="quick-price-bar">
            <label for="qp-${idx}">빠른 현재가 반영</label>
            <div class="quick-price-controls">
              <input type="number" class="quick-price-inp" id="qp-${idx}" value="${t.current_price}" min="1" step="any" data-qp-idx="${idx}" />
              <button type="button" class="btn-sm primary" data-action="apply-price" data-idx="${idx}">적용</button>
            </div>
          </div>

          <div class="tc-actions">
            <div class="tc-actions-left">
              ${paperBtns}
            </div>
            <div class="tc-actions-right">
              <button type="button" class="btn-sm" data-action="edit" data-idx="${idx}">수정</button>
              <button type="button" class="btn-sm danger" data-action="delete" data-idx="${idx}">삭제</button>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // --- Valuation Tab Rendering ---
  function renderLeaderTop3Section() {
    const data = state.valuation.leaderTop3 || { updated_at: '', drivers: [], top3: [], hard_filter_excluded_count: 0 };

    const regimeBadge = $('regimeTuningBadge');
    if (regimeBadge) {
      const prof = data.regime_profile || ValEngine.getRegimeWeightProfile(state.macro.signal);
      regimeBadge.textContent = `레짐 ${prof.shortLabel}`;
    }

    const drvStaleEl = $('driverStaleBadge');
    if (drvStaleEl) {
      if (state.valuation.driverStaleFallback) {
        drvStaleEl.style.display = 'inline-flex';
        drvStaleEl.textContent = '직전 신호 보존';
        drvStaleEl.title = state.valuation.driverStaleReason || '외부 소스 지연으로 직전 데이터 유지';
      } else {
        drvStaleEl.style.display = 'none';
      }
    }

    const filterRow = $('driverFilterRow');
    if (filterRow) {
      const cur = state.valuation.driverFilter || 'ALL';
      const chips = [
        `<button type="button" class="filter-btn ${cur === 'ALL' ? 'active' : ''}" data-driver-filter="ALL">전체 TOP 3</button>`
      ];
      (data.drivers || []).forEach((d) => {
        chips.push(
          `<button type="button" class="filter-btn ${cur === d.driver_id ? 'active' : ''}" data-driver-filter="${escapeHtml(d.driver_id)}">${escapeHtml(d.name.split('·')[0].trim())} ${d.strength}</button>`
        );
      });
      filterRow.innerHTML = chips.join('');
    }

    const box = $('leaderTop3Container');
    if (!box) return;
    const subTab = state.valuation.subTab || 'undervalued';
    const regimeMinScore = data.regime_profile?.explosive?.min_score ?? ValEngine.getRegimeWeightProfile(state.macro.signal).explosive.min_score;
    const rawTop3 = data.top3 || [];
    const top3 = rawTop3.filter((ld) => isUndervaluedStock(ld));
    if (!top3.length) {
      box.innerHTML = `
        <div class="empty-box empty-undervalued" style="grid-column:1 / -1;">
          <p class="num">${escapeHtml(buildEmptyTabReason(subTab, rawTop3, regimeMinScore))}</p>
        </div>
      `;
      return;
    }

    box.innerHTML = top3.map((ld, idx) => {
      const rank = idx + 1;
      const isTracked = state.targets.some((t) => ValEngine.padTicker(t.ticker) === ValEngine.padTicker(ld.ticker));
      const ldFwdFair = num(ld.forward_fair_value ?? ld.fair_price, 0);
      const ldFwdUp = num(ld.forward_upside_pct ?? ld.upside_pct, 0);
      const ldUpCls = ldFwdUp > 0 ? 'ok' : ldFwdUp < 0 ? 'neg' : 'muted-txt';
      const ldFlowHtml = renderFlowBadgesHtml(getFlowSignalByTicker(ld.ticker));

      const underDerivs = (ld.derivatives || []).filter((d) => isUndervaluedStock(d));
      const derivRows = underDerivs.slice(0, 3).map((d) => {
        const dTracked = state.targets.some((t) => ValEngine.padTicker(t.ticker) === ValEngine.padTicker(d.ticker));
        const dFwdFair = num(d.forward_fair_value ?? d.fair_price, 0);
        const dFwdUp = num(d.forward_upside_pct ?? d.upside_pct, 0);
        const dUpCls = dFwdUp > 0 ? 'ok' : dFwdUp < 0 ? 'neg' : 'muted-txt';
        const dFlowHtml = renderFlowBadgesHtml(getFlowSignalByTicker(d.ticker), true);
        return `
          <div class="deriv-row-line">
            <div class="deriv-line-left">
              <span class="deriv-line-name">${escapeHtml(d.name)}</span>
              <span class="deriv-line-code num">${escapeHtml(d.ticker)}</span>
              ${dFlowHtml}
            </div>
            <div class="deriv-line-right">
              <span class="deriv-line-code num">${fmtKRW(d.price)}→${fmtKRW(dFwdFair)}</span>
              <strong class="deriv-line-gap num ${dUpCls}">${fmtPct(dFwdUp, 1)}</strong>
              <button type="button" class="btn-sm ${dTracked ? 'success' : 'primary'}" data-leader-action="enroll-stock" data-ticker="${escapeHtml(d.ticker)}" style="padding:3px 7px; font-size:10.5px;">${dTracked ? '반영됨' : '+편입'}</button>
            </div>
          </div>
        `;
      }).join('');

      return `
        <article class="leader-card rank-${rank}">
          <div class="leader-head-row">
            <div class="leader-title-line">
              <span class="leader-rank">TOP ${rank}</span>
              <span class="stock-name">${escapeHtml(ld.name)}</span>
              <span class="leader-code num">${escapeHtml(ld.ticker)}</span>
            </div>
            <strong class="leader-score-num num">${ld.leader_score}</strong>
          </div>
          ${ldFlowHtml ? `<div class="flow-inline-badges">${ldFlowHtml}</div>` : ''}

          <div class="kw-price-strip num">
            <span>현재 <strong>${fmtKRW(ld.price)}</strong></span>
            <span>선행 <strong>${fmtKRW(ldFwdFair)}</strong></span>
            <strong class="lm-gap ${ldUpCls}">${fmtPct(ldFwdUp, 1)}</strong>
          </div>

          <div class="val-enroll-row">
            <button type="button" class="btn-enroll ${isTracked ? 'enrolled' : ''}" data-leader-action="enroll-stock" data-ticker="${escapeHtml(ld.ticker)}">${isTracked ? '편입됨' : '+ 편입'}</button>
            <button type="button" class="btn-sm" data-leader-action="detail-stock" data-ticker="${escapeHtml(ld.ticker)}">상세</button>
          </div>

          <div class="deriv-box">
            <div class="deriv-box-title">
              <span>파생주 (${underDerivs.length})</span>
            </div>
            ${derivRows || `<div class="deriv-sub">${EMPTY_UNDERVALUED_MSG}</div>`}
          </div>
        </article>
      `;
    }).join('');
  }

  function renderValuationTab() {
    renderLeaderTop3Section();
    renderScreenerList();
    renderSavedCalcs();
  }

  function formatScreenerBadge(row) {
    if (row.is_interpolated_estimate || row.valuation_source === 'UNIVERSE_INTERPOLATED' || row.valuation_source === 'SECTOR_AUTO_EST') {
      return { label: '추정치(보간)', cls: 'pill-amber' };
    }
    if (row.valuation_source === 'CONSENSUS_CACHE' || row.valuation_source === 'NAVER_CONSENSUS') {
      return { label: '27E/28E 캐시', cls: 'pill-blue' };
    }
    if (row.valuation_source === 'KRX_UNIVERSE_INDEX') {
      return { label: 'KRX 마스터', cls: 'pill-neutral' };
    }
    return { label: '스냅샷', cls: 'pill-neutral' };
  }

  function selectStockIntoQuickCalc(ticker, name) {
    switchTab('calc');
    const inp = $('cName');
    if (inp) inp.value = name || ticker || '';
    const fold = $('calcManualFold');
    if (fold) fold.open = false;
    hideCalcAutocomplete();
    handleQuickCalcRun();
    const calcCard = $('quickCalcCard');
    if (calcCard && typeof calcCard.scrollIntoView === 'function') {
      calcCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function renderScreenerList() {
    const container = $('undervaluedScanList');
    if (!container) return;

    const mode = state.valuation.sectorFilter || 'all';
    const macroSig = normalizeMacroSignal(state.macro.signal);
    const items = typeof ValEngine.getUniverseSectorTop10 === 'function'
      ? ValEngine.getUniverseSectorTop10(mode, 10, { macroSignal: macroSig })
      : [];
    const meta = typeof ValEngine.getUniverseSectorTop10Meta === 'function'
      ? ValEngine.getUniverseSectorTop10Meta({ macroSignal: macroSig })
      : null;

    const badge = $('sectorTop10MetaBadge');
    if (badge && meta) {
      const secCnt = meta.counts_by_sector?.[mode] ?? items.length;
      badge.textContent = meta.scanned_count > 0
        ? `${meta.scanned_count.toLocaleString('ko-KR')}종목 · 저평가 ${secCnt}건`
        : '전종목 스캔 중';
    }

    if (!items.length) {
      container.innerHTML = `
        <div class="empty-box empty-undervalued" style="padding:14px;">
          <p class="num">${escapeHtml(EMPTY_UNDERVALUED_MSG)}</p>
        </div>
      `;
      return;
    }

    container.innerHTML = items.map((r, idx) => {
      const fwdFair = num(r.forward_fair_value ?? r.fair_price, 0);
      const fwdUp = num(r.forward_upside_pct ?? r.upside_pct, 0);
      const upStr = fmtPct(fwdUp, 1);
      const upCls = fwdUp > 0 ? 'ok' : fwdUp < 0 ? 'neg' : 'muted-txt';
      const dataBadge = formatScreenerBadge(r);
      const flowBadges = renderFlowBadgesHtml(getFlowSignalByTicker(r.ticker), true);
      return `
        <div class="sector-top10-row" role="button" tabindex="0" data-top10-ticker="${escapeHtml(r.ticker)}" data-top10-name="${escapeHtml(r.name)}" title="클릭하면 적정주가 계산기·2층 전망에 자동 입력됩니다">
          <div class="s10-left">
            <span class="s10-rank num">${idx + 1}</span>
            <div class="s10-identity">
              <strong class="s10-name">${escapeHtml(r.name)}</strong>
              <span class="s10-code num">(${escapeHtml(r.ticker)})</span>
              ${flowBadges ? `<span class="flow-inline-badges">${flowBadges}</span>` : ''}
            </div>
          </div>
          <div class="s10-right num">
            <span class="s10-price">${fmtKRW(r.price)}</span>
            <span class="s10-arrow">→</span>
            <strong class="s10-fair">${fmtKRW(fwdFair)}</strong>
            <strong class="s10-upside ${upCls}">${upStr}</strong>
            <span class="pill ${dataBadge.cls} s10-badge">${escapeHtml(dataBadge.label)}</span>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderQuickCalcResult(payload) {
    const box = $('calcResult');
    if (!box || !payload) return;
    const { ticker, name, price, calc, insufficient_data, insufficient_reason, data_status } = payload;
    const isInsufficient = Boolean(insufficient_data || calc?.insufficient_data);
    if (isInsufficient) {
      const status = data_status || calc?.data_status || 'UNCONFIRMED';
      const isCacheFallback = status === 'CACHE_FALLBACK' || status === 'CORS_PENDING';
      const isUnconfirmed = status === 'UNCONFIRMED';
      const reasonText = insufficient_reason || calc?.insufficient_reason || (isCacheFallback ? '캐시/스냅샷 기준 조회' : isUnconfirmed ? UNCONFIRMED_STOCK_MSG : '데이터 부족 (상세 수치 수동 입력)');
      const badgeLabel = isCacheFallback ? '캐시/스냅샷 기준 조회' : (isUnconfirmed ? '공시/컨센서스 미확인' : '데이터 부족');
      box.style.display = 'block';
      box.innerHTML = `
        <div class="kw-card-head" style="margin-bottom:6px; justify-content:space-between;">
          <div style="display:flex; align-items:baseline; gap:6px;">
            <strong style="font-size:14px;">${escapeHtml(name)}</strong>
            ${ticker ? `<span class="leader-code num">${escapeHtml(ticker)}</span>` : ''}
          </div>
          <span class="pill pill-amber">${badgeLabel}</span>
        </div>
        <div class="kw-price-strip num" style="margin-bottom:6px;">
          <span>현재 <strong>${price > 0 ? fmtKRW(price) : '미확인'}</strong></span>
          <strong class="warn-txt">${escapeHtml(reasonText)}</strong>
        </div>
        <div style="font-size:11px; color:var(--muted);">
          아래 [상세 수치 수동 덮어쓰기]에 현재가·선행 EPS(27E/28E)·선행 목표 PER을 입력하면 즉시 재계산됩니다.
        </div>
      `;
      return;
    }

    const fwdFair = num(calc.forward_fair_value ?? calc.fair_price, 0);
    const fwdUp = num(calc.forward_upside_pct ?? calc.upside_pct, 0);
    const upSigned = fmtPct(fwdUp, 1);
    const upCls = fwdUp > 0 ? 'ok' : fwdUp < 0 ? 'neg' : 'muted-txt';
    const calcSrim = calc.forward_srim_price ?? calc.srim_price;
    const calcPer = calc.forward_per_price ?? calc.per_price;
    const calcPbr = calc.forward_pbr_price ?? calc.pbr_price;
    const srcLabelMap = {
      CONSENSUS_CACHE: '27E/28E 컨센서스 캐시',
      NAVER_CONSENSUS: '네이버 컨센서스',
      KRX_UNIVERSE_INDEX: 'KRX 전종목 마스터',
      UNIVERSE_INTERPOLATED: '추정치(인덱스 보간)',
      DART_FIN: 'DART 공시',
      SECTOR_AUTO_EST: '추정치(인덱스 보간)',
      MANUAL_OVERRIDE: '사용자 수동 입력',
      STALE_CACHE: '캐시/스냅샷 기준'
    };
    const srcTag = payload.manual_override
      ? '사용자 수동 입력'
      : (calc.is_interpolated_estimate
        ? '추정치(인덱스 보간)'
        : (srcLabelMap[calc.valuation_source] || (calc._fromConsensusCache ? '27E/28E 컨센서스 캐시' : '스냅샷 기준')));
    const est27 = calc.estimates?.['2027E'];
    const est28 = calc.estimates?.['2028E'];
    const cnsLineParts = [];
    if (est27?.eps) cnsLineParts.push(`27E EPS ${Math.round(num(est27.eps)).toLocaleString('ko-KR')}원`);
    if (est28?.eps) cnsLineParts.push(`28E EPS ${Math.round(num(est28.eps)).toLocaleString('ko-KR')}원`);
    if (calc.forward_roe) cnsLineParts.push(`선행ROE ${Number(calc.forward_roe).toFixed(1)}%`);
    const cnsLineHtml = cnsLineParts.length
      ? `<div class="num" style="font-size:11px; color:var(--muted); margin-top:4px;">${cnsLineParts.join(' · ')}</div>`
      : '';

    const macroSig = normalizeMacroSignal(state.macro.signal);
    const proj = calc.rerating_projection || (typeof ValEngine.computeReratingProjection === 'function'
      ? ValEngine.computeReratingProjection({ ...calc, ticker, name, price }, calc.driver_context || null, macroSig)
      : null);

    const tier2Html = proj
      ? (() => {
          const cols = ['1Y', '2Y', '3Y'].map((yk) => {
            const row = proj[yk] || proj.horizon?.[yk];
            if (!row) return '';
            const expValStr = (proj.upside_disabled || !row.explosive)
              ? '비활성'
              : `${fmtKRW(row.explosive)} (${fmtPct(row.explosive_pct, 0)})`;
            return `
              <div class="proj-col num">
                <div class="proj-yr">${yk} 전망</div>
                <div class="proj-row"><span>보수</span><strong>${fmtKRW(row.conservative)}</strong></div>
                <div class="proj-row"><span>기본</span><strong>${fmtKRW(row.base)}</strong></div>
                <div class="proj-row exp"><span>폭발</span><strong>${expValStr}</strong></div>
              </div>
            `;
          }).join('');
          const footHtml = proj.upside_disabled
            ? `<div class="proj-disabled-note">${escapeHtml(proj.disabled_reason || '리스크 경고로 상단 전망 비활성화')}</div>`
            : `<div class="proj-assumption" title="${escapeHtml(proj.summary_assumption || '')}">전제: ${escapeHtml(proj.summary_assumption || '')}</div>`;
          return `
            <div class="tier-panel">
              <div class="tier-head">
                <span class="tier-label">2층 · 1~3년 폭발형 리레이팅 전망</span>
                <span class="pill ${proj.upside_disabled ? 'pill-down' : 'pill-neutral'}">${proj.upside_disabled ? '상단 비활성' : `매크로 ${proj.macro_signal}`}</span>
              </div>
              <div class="proj-grid-3y">${cols}</div>
              ${footHtml}
            </div>
          `;
        })()
      : '';

    const marketBadge = calc.market ? `<span class="leader-code">${escapeHtml(calc.market)}</span>` : '';

    box.style.display = 'block';
    box.innerHTML = `
      <div class="kw-card-head" style="margin-bottom:6px; justify-content:space-between;">
        <div style="display:flex; align-items:baseline; gap:6px; flex-wrap:wrap;">
          <strong style="font-size:14px;">${escapeHtml(name)}</strong>
          ${ticker ? `<span class="leader-code num">${escapeHtml(ticker)}</span>` : ''}
          ${marketBadge}
        </div>
        ${srcTag ? `<span class="pill pill-neutral">${escapeHtml(srcTag)}</span>` : ''}
      </div>
      <div class="tier-panel" style="margin-top:0;">
        <div class="tier-head">
          <span class="tier-label">1층 · 현재 적정주가</span>
          <strong class="lm-gap num ${upCls}">${upSigned}</strong>
        </div>
        <div class="kw-price-strip num" style="margin-bottom:4px;">
          <span>현재 <strong>${fmtKRW(price)}</strong></span>
          <span>적정 <strong>${fmtKRW(fwdFair)}</strong></span>
          <strong class="lm-gap ${upCls}">${upSigned}</strong>
        </div>
        <div class="num" style="font-size:11px; color:var(--text-soft);">
          S-RIM ${calcSrim ? fmtKRW(calcSrim) : 'N/A'} ·
          목표PER ${calcPer ? fmtKRW(calcPer) : '적자'} ·
          PBR-ROE ${calcPbr ? fmtKRW(calcPbr) : 'N/A'}
        </div>
        ${cnsLineHtml}
      </div>
      ${tier2Html}
      <div style="display:flex; justify-content:flex-end; align-items:center; gap:6px; margin-top:8px;">
        <button type="button" class="btn-sm primary" id="btnSendQuickCalcToTarget">+ 편입</button>
      </div>
    `;

    const sendBtn = $('btnSendQuickCalcToTarget');
    if (sendBtn) {
      sendBtn.addEventListener('click', () => {
        openTargetModalWithValuation({
          ticker: ticker || '',
          name,
          price,
          forward_fair_value: fwdFair,
          forward_upside_pct: fwdUp,
          forward_basis: calc.forward_basis,
          revision_trend: calc.revision_trend,
          backlog_to_mcap: calc.backlog_to_mcap,
          fair_price: fwdFair,
          upside_pct: fwdUp,
          roe: num(calc.forward_roe_1y ?? calc.forward_roe, calc.roe_used),
          grade: calc.grade,
          best_model: '선행 3대모델',
          forward_srim_price: calcSrim,
          forward_per_price: calcPer,
          forward_pbr_price: calcPbr,
          srim_price: calcSrim,
          per_price: calcPer,
          pbr_price: calcPbr
        });
      });
    }
  }

  function renderSavedCalcs() {
    const el = $('savedCalcs');
    if (!el) return;
    const saved = ValEngine.getSavedCalcs();
    if (!saved.length) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML =
      `<div style="font-size:11.5px; color:var(--muted); margin-top:12px; font-weight:700;">💾 저장된 적정주가 계산 메모</div>` +
      saved.map((x, idx) => {
        const manualMeta = (x.forward_eps || x.forward_target_per)
          ? ` <span style="font-size:10.5px; color:var(--muted);">(${x.forward_eps ? `선행EPS ${Math.round(num(x.forward_eps)).toLocaleString('ko-KR')}` : ''}${x.forward_eps && x.forward_target_per ? ' · ' : ''}${x.forward_target_per ? `PER ${x.forward_target_per}x` : ''})</span>`
          : '';
        return `
        <div class="saved-item">
          <div>
            <strong>${escapeHtml(x.name)}</strong> · 현재 ${fmtKRW(x.price)} →
            <span class="ok" style="font-weight:800;">적정 ${fmtKRW(x.fair)} (${fmtPct(x.upside, 1)})</span>${manualMeta}
          </div>
          <div style="display:flex; gap:5px; flex-shrink:0;">
            <button type="button" class="btn-sm primary" data-calc-to-target="${idx}" style="padding:4px 7px; font-size:10.5px;">+ 추적</button>
            <button type="button" class="btn-sm danger" data-calc-del="${x.id}" style="padding:4px 7px; font-size:10.5px;">삭제</button>
          </div>
        </div>
      `;
      }).join('');
  }

  // --- Review Logs & Sync Tab ---
  function renderLogs() {
    const logs = state.logs;
    const total = logs.length;
    const tpCnt = logs.filter((l) => l.reason === 'TAKE_PROFIT').length;
    const slCnt = logs.filter((l) => l.reason === 'STOP_LOSS').length;
    const otherCnt = total - tpCnt - slCnt;
    const wins = logs.filter((l) => num(l.return_pct) > 0).length;
    const avgRet = total ? logs.reduce((s, l) => s + num(l.return_pct), 0) / total : 0;
    const weightedRet = logs.reduce((s, l) => s + num(l.return_pct) * (num(l.weight_pct, 10) / 100), 0);

    if ($('logKpiCount')) $('logKpiCount').textContent = `${total}건`;
    if ($('logKpiSplit')) $('logKpiSplit').textContent = `익절 ${tpCnt} · 손절 ${slCnt} · 기타 ${otherCnt}`;
    if ($('logKpiWinRate')) $('logKpiWinRate').textContent = total ? `${Math.round((wins / total) * 100)}%` : '-';

    const avgEl = $('logKpiAvgRet');
    if (avgEl) {
      avgEl.textContent = fmtPct(avgRet, 2);
      avgEl.className = `kpi-val ${avgRet > 0 ? 'pos' : avgRet < 0 ? 'neg' : ''}`;
    }

    const wtEl = $('logKpiWeighted');
    if (wtEl) {
      wtEl.textContent = fmtPct(weightedRet, 2);
      wtEl.className = `kpi-val ${weightedRet > 0 ? 'pos' : weightedRet < 0 ? 'neg' : ''}`;
    }

    const listEl = $('reviewLogList');
    if (!listEl) return;
    if (!logs.length) {
      listEl.innerHTML = `
        <div class="empty-box">
          <h3>아직 완료된 복기 로그가 없습니다</h3>
          <p>상단 [모의투자] 토글을 켠 뒤 종목을 가상 진입 → 가상 청산하면 이곳에 자동 누적됩니다.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = logs.map((l, idx) => {
      const ret = num(l.return_pct);
      const retCls = ret > 0 ? 'pos' : ret < 0 ? 'neg' : '';
      const reasonPill = l.reason === 'TAKE_PROFIT'
        ? 'pill-green'
        : l.reason === 'STOP_LOSS'
          ? 'pill-red'
          : 'pill-blue';
      const sigMeta = SIGNAL_META[normalizeMacroSignal(l.macro_signal, 'REDUCE')] || SIGNAL_META.REDUCE;

      return `
        <article class="log-card">
          <div class="log-head">
            <div>
              <div class="tc-name-row">
                <span class="tc-name" style="font-size:15px;">${escapeHtml(l.name)}</span>
                <span class="tc-ticker">${escapeHtml(l.ticker)}</span>
                <span class="pill ${l.mode === 'swing' ? 'pill-amber' : 'pill-violet'}">${l.mode === 'swing' ? '스윙' : '중기'}</span>
                <span class="pill ${reasonPill}">${REASON_LABEL[l.reason] || '완료'}</span>
              </div>
              <div style="font-size:11px; color:var(--muted); margin-top:4px;">
                ${fmtDateShort(l.entered_at)} → ${fmtDateShort(l.closed_at)} · 당시 신호등: ${sigMeta.label}
              </div>
            </div>
            <div style="text-align:right;">
              <div class="log-ret ${retCls}">${fmtPct(ret, 2)}</div>
              <button type="button" class="btn-sm danger" data-log-del="${idx}" style="margin-top:4px; padding:3px 7px; font-size:10.5px;">삭제</button>
            </div>
          </div>

          <div class="log-meta-grid">
            <div class="log-meta-item">
              <span>진입 → 청산가</span>
              <strong>${fmtKRW(l.entry_price)} → ${fmtKRW(l.exit_price)}</strong>
            </div>
            <div class="log-meta-item">
              <span>투입 비중</span>
              <strong>${num(l.weight_pct)}%</strong>
            </div>
            <div class="log-meta-item">
              <span>계획 손익비</span>
              <strong>${l.planned_rr ? `1 : ${num(l.planned_rr).toFixed(2)}` : '-'}</strong>
            </div>
          </div>

          ${l.review_memo ? `<div class="tc-memo">${escapeHtml(l.review_memo)}</div>` : ''}
        </article>
      `;
    }).join('');
  }

  function buildExportPayload() {
    const sig = normalizeMacroSignal(state.macro.signal);
    return {
      schema_version: 'track-radar/1.1',
      app: 'Track Radar v1.0',
      exported_at: new Date().toISOString(),
      macro_brake: {
        signal: sig,
        signal_label: SIGNAL_META[sig]?.label || '',
        liquidity_score: state.macro.score,
        trade_date: state.macro.tradeDate,
        source: state.macro.source,
        weight_multiplier: SIGNAL_META[sig]?.weightMultiplier ?? 0
      },
      targets: state.targets.map(toStandardExportTarget),
      review_logs: state.logs
    };
  }

  function renderSyncTab() {
    const valUpd = state.valuation.valUpdatedAt || state.valuation.snapshotLabel || '-';
    const drvUpd = state.valuation.driverUpdatedAt || state.valuation.leaderTop3?.updated_at || '-';
    if ($('syncValUpdatedText')) $('syncValUpdatedText').textContent = valUpd;
    if ($('syncDriverUpdatedText')) $('syncDriverUpdatedText').textContent = drvUpd;

    const valStaleBadge = $('syncValStaleBadge');
    if (valStaleBadge) {
      if (state.valuation.valStaleFallback) {
        valStaleBadge.className = 'pill pill-amber';
        valStaleBadge.textContent = '⚠️ stale_fallback (직전 보존)';
      } else {
        valStaleBadge.className = 'pill pill-green';
        valStaleBadge.textContent = '✓ 정상 스냅샷';
      }
    }

    const drvStaleBadge = $('syncDriverStaleBadge');
    if (drvStaleBadge) {
      if (state.valuation.driverStaleFallback) {
        drvStaleBadge.className = 'pill pill-amber';
        drvStaleBadge.textContent = '⚠️ stale_fallback (직전 보존)';
      } else {
        drvStaleBadge.className = 'pill pill-green';
        drvStaleBadge.textContent = '✓ 정상 드라이버 신호';
      }
    }

    const pipeBadge = $('syncPipelineBadge');
    if (pipeBadge) {
      const anyStale = state.valuation.valStaleFallback || state.valuation.driverStaleFallback;
      pipeBadge.className = `pill ${anyStale ? 'pill-amber' : 'pill-green'}`;
      pipeBadge.textContent = anyStale ? '⚠️ 일부 폴백 보존' : '✓ 최신 동기화 정상';
    }

    const payload = buildExportPayload();
    if ($('jsonTargetCount')) $('jsonTargetCount').textContent = `${payload.targets.length} targets · ${STANDARD_TARGET_FIELDS.length} fields`;
    if ($('jsonPreviewBox')) $('jsonPreviewBox').textContent = JSON.stringify(payload, null, 2);

    if ($('pythonSnippetBox')) {
      $('pythonSnippetBox').textContent = [
        'import json',
        'from pathlib import Path',
        '',
        'data = json.loads(Path("track_radar_export.json").read_text(encoding="utf-8"))',
        'macro = data["macro_brake"]',
        'weight_mult = macro["weight_multiplier"]  # ALLOW:1.0 / REDUCE:0.5 / BLOCK:0.0',
        '',
        'for t in data["targets"]:',
        '    # 키움 Open API+ 자동매매 조건 필터 (표준 20필드 스키마 track-radar/1.1)',
        '    if t["status"] == "READY" and t["market_filter_ok"] and t["macro_signal"] != "BLOCK" and weight_mult > 0:',
        '        eff_weight = t["max_weight_pct"] * weight_mult',
        '        mode = t["order_qty_mode"]  # "pct" | "krw"',
        '        splits = t["split_count"]   # 분할 매수 횟수',
        '        print(f"[BUY READY] {t[\'ticker\']} {t[\'name\']} | 진입가 {t[\'target_buy_price\']:,}원 | 손절 {t[\'stop_loss_price\']:,}원 | 비중 {eff_weight:.1f}% ({mode}, {splits}분할)")',
        '    elif t["status"] == "HOLDING" and t["current_price"] <= t["stop_loss_price"]:',
        '        print(f"[STOP ALERT] {t[\'ticker\']} {t[\'name\']} 손절 무효화가 도달")'
      ].join('\n');
    }
  }

  // --- Agent Tab (Phase 2~5 + 일일 파이프라인 정적 리포트 연동) ---
  async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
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

  // --- Hub Helpers (Phase 1~3 Real Flow, Risk/R:R Guard, Feedback Summary) ---
  function safeFinite(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function fmtKRWOpt(val, fallback = '-') {
    const n = safeFinite(val);
    if (n === null || n <= 0) return fallback;
    return fmtKRW(n);
  }

  function fmtPctOpt(val, digits = 1, fallback = '-') {
    const n = safeFinite(val);
    if (n === null) return fallback;
    return fmtPct(n, digits);
  }

  function rebuildFlowByTickerMap(flowReport) {
    const map = new Map();
    if (!flowReport || typeof flowReport !== 'object') {
      state.hub.flowByTicker = map;
      return;
    }
    const register = (item) => {
      if (!item || !item.ticker) return;
      const key = ValEngine.padTicker(item.ticker);
      if (!key) return;
      const prev = map.get(key) || {};
      map.set(key, {
        ...prev,
        ...item,
        ticker: key,
        technical: { ...(prev.technical || {}), ...(item.technical || {}) }
      });
    };
    (flowReport.all_tracked_flow_signals || []).forEach(register);
    (flowReport.portfolio_flow_signals || []).forEach(register);
    (flowReport.trend_reversal_summary?.candidates || []).forEach(register);
    state.hub.flowByTicker = map;
  }

  function getFlowSignalByTicker(ticker) {
    const key = ValEngine.padTicker(ticker || '');
    if (!key || !(state.hub.flowByTicker instanceof Map)) return null;
    return state.hub.flowByTicker.get(key) || null;
  }

  function getFlowSourceMeta(flowSource) {
    const src = String(flowSource || '').toUpperCase();
    if (src === 'STOCK_LEVEL') return { label: '실수급', cls: 'pill-flow-stock', rank: 2 };
    if (src === 'DRIVER_PROXY') return { label: '테마대리', cls: 'pill-flow-proxy', rank: 1 };
    return { label: '수급 미수집', cls: 'pill-neutral', rank: 0 };
  }

  function renderFlowBadgesHtml(flowItem, compact = false) {
    if (!flowItem || typeof flowItem !== 'object') return '';
    const badges = [];
    const srcMeta = getFlowSourceMeta(flowItem.flow_source);
    if (srcMeta.rank > 0 || !compact) {
      badges.push(`<span class="pill ${srcMeta.cls}">${escapeHtml(srcMeta.label)}</span>`);
    }
    const accFlag = Boolean(flowItem.accumulation_flag ?? flowItem.technical?.accumulation_flag);
    if (accFlag) {
      const accScore = safeFinite(flowItem.accumulation_score ?? flowItem.technical?.accumulation_score);
      const accLabel = accScore !== null ? `매집 ${Math.round(accScore)}점` : '매집 신호';
      badges.push(`<span class="pill pill-accum num">${escapeHtml(accLabel)}</span>`);
    }
    const slopeWarn = Boolean(flowItem.slope_warning ?? flowItem.technical?.slope_warning);
    if (slopeWarn) {
      badges.push('<span class="pill pill-warn-slope">가짜 반등 주의</span>');
    }
    const overFlag = Boolean(flowItem.overextended_flag ?? flowItem.technical?.overextended_flag);
    if (overFlag) {
      badges.push('<span class="pill pill-warn-over">과열/추격주의</span>');
    }
    return badges.join('');
  }

  function formatRiskRewardDisplay(rec) {
    const lbl = String(rec?.risk_reward_label || '').toUpperCase();
    const ratio = safeFinite(rec?.risk_reward_ratio);
    if (lbl === 'OVERVALUED_NA') {
      return { text: '고평가 구간 (R:R 미적용)', cls: 'muted-txt' };
    }
    if (lbl === 'VALID' && ratio !== null && ratio >= 0) {
      const cls = ratio >= 2.0 ? 'ok' : ratio >= 1.5 ? 'warn-txt' : 'neg';
      return { text: `R:R ${ratio.toFixed(2)}`, cls };
    }
    if (ratio !== null && ratio < 0) {
      return { text: '고평가 구간 (R:R 미적용)', cls: 'muted-txt' };
    }
    return { text: '산출 불가', cls: 'muted-txt' };
  }

  function sanitizeRiskReason(reason, rec) {
    let txt = String(reason || '').trim();
    if (!txt) return '';
    const lbl = String(rec?.risk_reward_label || '').toUpperCase();
    if (/R:R\s*-\d+(?:\.\d+)?/i.test(txt)) {
      if (lbl === 'OVERVALUED_NA' || txt.includes('손익비')) {
        return '고평가 구간 (R:R 미적용) — 1층 적정가 대비 현재가 상회';
      }
      txt = txt.replace(/R:R\s*-\d+(?:\.\d+)?/gi, '고평가 구간 (R:R 미적용)');
    }
    return txt;
  }

  function formatPhaseMeta(phase) {
    const p = String(phase || '').toUpperCase();
    if (p === 'BULL') return { label: 'BULL · 강세', cls: 'pill-green' };
    if (p === 'TRANSITION') return { label: 'TRANSITION · 혼조', cls: 'pill-amber' };
    if (p === 'BEAR') return { label: 'BEAR · 약세', cls: 'pill-red' };
    return { label: '국면 미확인', cls: 'pill-neutral' };
  }

  function formatFlowDirKo(dir) {
    const d = String(dir || '').toUpperCase();
    if (d === 'INFLOW' || d === 'BUY' || d === 'STRONG_BUY') return { label: '순매수', cls: 'ok' };
    if (d === 'OUTFLOW' || d === 'SELL' || d === 'STRONG_SELL') return { label: '순매도', cls: 'neg' };
    if (d === 'MIXED') return { label: '혼조', cls: 'warn-txt' };
    return { label: '중립', cls: 'muted-txt' };
  }

  function getStockFlowDisplay(fl) {
    if (!fl || typeof fl !== 'object') {
      return { foreign: { label: '미수집', cls: 'muted-txt' }, inst: { label: '미수집', cls: 'muted-txt' } };
    }
    const sf = fl.stock_flow || {};
    const fNet = safeFinite(sf.stock_foreign_5d_net);
    const iNet = safeFinite(sf.stock_inst_5d_net);
    const fConsec = safeFinite(sf.foreign_consec_buy_days);
    const iConsec = safeFinite(sf.inst_consec_buy_days);

    let foreign;
    if (fl.flow_source === 'STOCK_LEVEL' && fNet !== null) {
      if (fNet > 0) foreign = { label: fConsec >= 2 ? `순매수(${Math.round(fConsec)}일)` : '순매수', cls: 'ok' };
      else if (fNet < 0) foreign = { label: '순매도', cls: 'neg' };
      else foreign = { label: '보합', cls: 'muted-txt' };
    } else {
      foreign = formatFlowDirKo(fl.foreign_flow_dir);
    }

    let inst;
    if (fl.flow_source === 'STOCK_LEVEL' && iNet !== null) {
      if (iNet > 0) inst = { label: iConsec >= 2 ? `순매수(${Math.round(iConsec)}일)` : '순매수', cls: 'ok' };
      else if (iNet < 0) inst = { label: '순매도', cls: 'neg' };
      else inst = { label: '보합', cls: 'muted-txt' };
    } else {
      inst = formatFlowDirKo(fl.inst_flow_dir);
    }
    return { foreign, inst };
  }

  function formatTrendStateKo(code) {
    const map = {
      REVERSAL_TO_ALIGNED: '역배열→정배열 전환',
      ALIGNED_UP_EARLY: '정배열 초입',
      ALIGNED_UP: '정배열 상승',
      BASE_LINE_SUPPORT: '기준선 지지',
      MA20_SUPPORT: '20일선 지지',
      REVERSAL_WEAK_SLOPE: '반등 기울기 약함',
      REVERSE_ALIGNED: '역배열 구간',
      BELOW_MA20_MA60: '역배열·이평 하회',
      MA_DATA_UNAVAILABLE: '이동평균 미수집'
    };
    return map[String(code || '').toUpperCase()] || (code ? String(code) : '상태 미확인');
  }

  function renderMarketTab() {
    const mkt = state.hub.marketData || {};
    const briefing = mkt.briefing || {};
    const kpi = mkt.kpi || {};
    const aiMl = mkt.ai_ml || {};
    const flowMacro = state.agent.flow?.macro_liquidity || {};
    const drivers = Array.isArray(state.agent.flow?.driver_flow_signals) ? state.agent.flow.driver_flow_signals : [];

    const banner = $('marketFallbackBanner');
    if (banner) {
      if (state.hub.marketFallbackReason) {
        banner.style.display = 'block';
        banner.textContent = state.hub.marketFallbackReason;
      } else {
        banner.style.display = 'none';
      }
    }

    const tradeDate = mkt.latest_trade_date || flowMacro.trade_date || state.macro.tradeDate || '-';
    const updatedAt = mkt.updated_at || state.macro.updatedAt || '';
    if ($('mktTradeDateBadge')) {
      $('mktTradeDateBadge').textContent = `기준일 ${tradeDate}`;
      if (updatedAt) $('mktTradeDateBadge').title = `갱신: ${updatedAt}`;
    }

    const liqScore = safeFinite(briefing.score ?? flowMacro.liquidity_score ?? state.macro.score);
    if ($('mktLiquidityScore')) {
      $('mktLiquidityScore').textContent = liqScore !== null ? `${liqScore.toFixed(liqScore % 1 === 0 ? 0 : 1)}점` : '-';
    }

    const phaseMeta = formatPhaseMeta(briefing.phase || flowMacro.phase || state.macro.phase);
    if ($('mktPhaseBadge')) {
      $('mktPhaseBadge').textContent = phaseMeta.label;
      $('mktPhaseBadge').className = `pill ${phaseMeta.cls}`;
    }

    const macroSig = normalizeMacroSignal(flowMacro.macro_signal || state.macro.signal, 'REDUCE');
    const sigMeta = SIGNAL_META[macroSig] || SIGNAL_META.REDUCE;
    if ($('mktBrakeBadge')) {
      $('mktBrakeBadge').textContent = `${macroSig} · ${sigMeta.label}`;
      $('mktBrakeBadge').className = `pill ${sigMeta.pillClass}`;
    }

    if ($('mktVerdictTitle')) {
      $('mktVerdictTitle').textContent = briefing.verdict_title || sigMeta.desc;
    }
    if ($('mktVerdictMsg')) {
      $('mktVerdictMsg').textContent = briefing.verdict_msg || flowMacro.summary || '';
    }

    // 히스테리시스 안내
    const hystApplied = Boolean(flowMacro.hysteresis_applied);
    const prevSig = flowMacro.prev_macro_signal ? normalizeMacroSignal(flowMacro.prev_macro_signal, '') : '';
    const th = flowMacro.hysteresis_thresholds || {};
    const allowIn = safeFinite(th.allow_enter) ?? 72;
    const allowOut = safeFinite(th.allow_exit) ?? 67;
    const redIn = safeFinite(th.reduce_enter) ?? 52;
    const redOut = safeFinite(th.reduce_exit) ?? 47;

    if ($('mktHystStatus')) {
      if (flowMacro.macro_signal) {
        const prevTxt = prevSig ? ` (직전 ${prevSig})` : '';
        $('mktHystStatus').textContent = hystApplied
          ? `완충 구간 적용 중 · ${macroSig} 유지${prevTxt}`
          : `단일 기준 판정 · ${macroSig}${prevTxt}`;
      } else {
        $('mktHystStatus').textContent = `${macroSig} · ${sigMeta.label}`;
      }
    }
    if ($('mktHystRules')) {
      $('mktHystRules').textContent = `진입 ALLOW ≥${allowIn} / REDUCE ≥${redIn} · 이탈 <${allowOut} / <${redOut}`;
    }
    if ($('mktHystNote')) {
      $('mktHystNote').textContent = hystApplied
        ? '경계선 부근 노이즈로 신호등이 빈번하게 깜빡이지 않도록 히스테리시스 완충 구간을 적용하고 있습니다.'
        : '직전 상태가 없거나 경계 구간 밖으로 이동해 표준 임계값(70/50) 기준으로 판정했습니다.';
    }

    // 주요 시장 KPI 카드
    const kpiGrid = $('marketKpiGrid');
    if (kpiGrid) {
      const kospi = safeFinite(kpi.kospi);
      const kospiPct = safeFinite(kpi.kospi_pct);
      const kosdaq = safeFinite(kpi.kosdaq);
      const kosdaqPct = safeFinite(kpi.kosdaq_pct);
      const usdkrw = safeFinite(kpi.usdkrw);
      const dep = safeFinite(kpi.deposit_tril);
      const cred = safeFinite(kpi.credit_tril);
      const credRatio = safeFinite(kpi.credit_ratio);
      const bullProb = safeFinite(aiMl.bull_prob_20d);

      const tiles = [
        {
          lbl: '코스피 (KOSPI)',
          val: kospi !== null ? kospi.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) : '-',
          sub: kospiPct !== null ? fmtPct(kospiPct, 2) : '-',
          subCls: kospiPct !== null ? (kospiPct > 0 ? 'ok' : kospiPct < 0 ? 'neg' : 'muted-txt') : 'muted-txt'
        },
        {
          lbl: '코스닥 (KOSDAQ)',
          val: kosdaq !== null ? kosdaq.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) : '-',
          sub: kosdaqPct !== null ? fmtPct(kosdaqPct, 2) : '-',
          subCls: kosdaqPct !== null ? (kosdaqPct > 0 ? 'ok' : kosdaqPct < 0 ? 'neg' : 'muted-txt') : 'muted-txt'
        },
        {
          lbl: '원/달러 환율',
          val: usdkrw !== null ? `${usdkrw.toLocaleString('ko-KR', { maximumFractionDigits: 1 })}원` : '-',
          sub: updatedAt ? updatedAt.slice(0, 16) : '환율 스냅샷',
          subCls: 'muted-txt'
        },
        {
          lbl: '고객예탁금',
          val: dep !== null ? `${dep.toFixed(2)}조` : '-',
          sub: '증시 대기자금',
          subCls: 'muted-txt'
        },
        {
          lbl: '신용융자 · 비율',
          val: cred !== null ? `${cred.toFixed(2)}조` : '-',
          sub: credRatio !== null ? `예탁 대비 ${credRatio.toFixed(1)}%` : '-',
          subCls: credRatio !== null && credRatio >= 35 ? 'warn-txt' : 'muted-txt'
        },
        {
          lbl: 'AI 20D 강세 확률',
          val: bullProb !== null ? `${bullProb.toFixed(1)}%` : '-',
          sub: aiMl.signal_label || '모델 요약',
          subCls: bullProb !== null ? (bullProb >= 60 ? 'ok' : bullProb <= 40 ? 'neg' : 'warn-txt') : 'muted-txt'
        }
      ];

      kpiGrid.innerHTML = tiles.map((t) => `
        <div class="mkt-kpi-tile">
          <div class="mkt-kpi-lbl">${escapeHtml(t.lbl)}</div>
          <div class="mkt-kpi-val num">${escapeHtml(t.val)}</div>
          <div class="mkt-kpi-sub num ${t.subCls}">${escapeHtml(t.sub)}</div>
        </div>
      `).join('');
    }

    if ($('mktAiSignalBadge')) {
      const bp = safeFinite(aiMl.bull_prob_20d);
      $('mktAiSignalBadge').textContent = bp !== null ? `AI 20D ${bp.toFixed(0)}%` : '시장 진단';
    }

    const notesEl = $('mktBriefNotes');
    if (notesEl) {
      const notes = [];
      if (briefing.today_msg) notes.push(`<div class="mkt-note-item"><strong>당일 흐름:</strong> ${escapeHtml(briefing.today_msg)}</div>`);
      if (briefing.week_msg) notes.push(`<div class="mkt-note-item"><strong>주간 흐름:</strong> ${escapeHtml(briefing.week_msg)}</div>`);
      if (Array.isArray(briefing.action_guide) && briefing.action_guide.length) {
        notes.push(`<div class="mkt-note-item"><strong>행동 가이드:</strong> ${escapeHtml(briefing.action_guide.join(' · '))}</div>`);
      }
      notesEl.innerHTML = notes.join('') || '<div class="mkt-note-item muted-txt">수급 브리핑 요약이 준비되면 자동으로 표시됩니다.</div>';
    }

    const chkEl = $('mktChecklist');
    if (chkEl) {
      const list = Array.isArray(briefing.checklist) ? briefing.checklist : [];
      if (!list.length) {
        chkEl.innerHTML = '<div class="mkt-note-item muted-txt">체크리스트 데이터가 없습니다.</div>';
      } else {
        chkEl.innerHTML = list.map((c) => {
          const st = String(c.status || '').toUpperCase();
          const stCls = st === 'PASS' ? 'pill-green' : st === 'FAIL' ? 'pill-red' : 'pill-amber';
          return `
            <div class="mkt-check-row">
              <div class="mkt-check-main">
                <div class="mkt-check-title">${escapeHtml(c.title || '-')}</div>
                <div class="mkt-check-detail">${escapeHtml(c.detail || '')}</div>
              </div>
              <span class="pill ${stCls}">${escapeHtml(st || '-')}</span>
            </div>
          `;
        }).join('');
      }
    }

    if ($('mktSectorNote')) {
      $('mktSectorNote').textContent = briefing.stock_sector_msg || '드라이버별 외인·기관 수급과 강도 스냅샷입니다.';
    }
    if ($('mktDriverCountBadge')) {
      $('mktDriverCountBadge').textContent = drivers.length ? `${drivers.length}개 드라이버` : '드라이버 대기';
    }
    const drvGrid = $('mktDriverGrid');
    if (drvGrid) {
      if (!drivers.length) {
        drvGrid.innerHTML = '<div class="mkt-note-item muted-txt">드라이버 수급 스냅샷(flow_agent_latest.json)을 불러오면 표시됩니다.</div>';
      } else {
        drvGrid.innerHTML = drivers.map((d) => {
          const strVal = safeFinite(d.strength);
          const strCls = strVal !== null && strVal >= 75 ? 'pill-green' : strVal !== null && strVal >= 60 ? 'pill-blue' : 'pill-neutral';
          const fDir = formatFlowDirKo(d.foreign_flow_dir);
          const iDir = formatFlowDirKo(d.inst_flow_dir);
          return `
            <div class="mkt-driver-card">
              <div class="mkt-driver-head">
                <span class="mkt-driver-name">${escapeHtml(d.name || d.driver_id || '-')}</span>
                <span class="pill ${strCls} num">강도 ${strVal !== null ? strVal : '-'}</span>
              </div>
              <div class="mkt-driver-meta">
                외인 <strong class="${fDir.cls}">${fDir.label}</strong> · 기관 <strong class="${iDir.cls}">${iDir.label}</strong>
                ${d.regime ? ` · ${escapeHtml(d.regime)}` : ''}
              </div>
              ${d.flow_summary ? `<div class="mkt-driver-meta muted-txt" style="margin-top:2px;">${escapeHtml(d.flow_summary)}</div>` : ''}
            </div>
          `;
        }).join('');
      }
    }
  }

  function buildRadarCombinedItems() {
    const byTicker = new Map();
    const macroSig = normalizeMacroSignal(state.macro.signal);

    // 1) valuation_agent_latest.json (보유 5종목 + 섹터 상위 종목)
    const valAgent = state.agent.valuation || {};
    const valAgentItems = [
      ...(Array.isArray(valAgent.portfolio_diagnostics) ? valAgent.portfolio_diagnostics : []),
      ...(Array.isArray(valAgent.sector_undervalued_top10) ? valAgent.sector_undervalued_top10 : [])
    ];
    valAgentItems.forEach((v) => {
      const tk = ValEngine.padTicker(v.ticker || '');
      if (!tk) return;
      const t1 = v.tier1_valuation || {};
      byTicker.set(tk, {
        ticker: tk,
        name: v.name || tk,
        sector: v.sector || v.sector_label || '',
        price: safeFinite(v.current_price ?? v.price),
        fair: safeFinite(t1.fair_value ?? v.forward_fair_value ?? v.fair_price),
        upside: safeFinite(t1.upside_pct ?? v.forward_upside_pct ?? v.upside_pct),
        dataSource: v.data_completeness || 'AGENT'
      });
    });

    // 2) valuation.js 2,711종목 엔진 섹터 저평가 상위 20개 + 스냅샷
    const topUniverse = typeof ValEngine.getUniverseSectorTop10 === 'function'
      ? ValEngine.getUniverseSectorTop10('all', 20, { macroSignal: macroSig })
      : [];
    topUniverse.forEach((u) => {
      const tk = ValEngine.padTicker(u.ticker || '');
      if (!tk) return;
      const prev = byTicker.get(tk) || { ticker: tk, name: u.name || tk };
      byTicker.set(tk, {
        ...prev,
        name: u.name || prev.name,
        sector: u.sector || prev.sector || '',
        price: safeFinite(u.price) ?? prev.price ?? null,
        fair: safeFinite(u.forward_fair_value ?? u.fair_price) ?? prev.fair ?? null,
        upside: safeFinite(u.forward_upside_pct ?? u.upside_pct) ?? prev.upside ?? null
      });
    });

    // 3) flow_agent_latest.json 전 추적 종목 (Phase 2/3 실수급·매집·경고 매핑)
    if (state.hub.flowByTicker instanceof Map) {
      state.hub.flowByTicker.forEach((fl, tk) => {
        const prev = byTicker.get(tk) || {};
        const valHit = findValuationByTicker(tk);
        const price = prev.price ?? safeFinite(fl.current_price) ?? safeFinite(valHit?.price);
        const fair = prev.fair ?? safeFinite(valHit?.forward_fair_value ?? valHit?.fair_price);
        const upside = prev.upside ?? safeFinite(valHit?.forward_upside_pct ?? valHit?.upside_pct);
        byTicker.set(tk, {
          ticker: tk,
          name: fl.name || prev.name || valHit?.name || tk,
          sector: fl.driver_name || prev.sector || valHit?.sector || '',
          price,
          fair,
          upside,
          flow: fl
        });
      });
    }

    // 4) flow 매핑 최종 보강
    return Array.from(byTicker.values()).map((row) => {
      const fl = row.flow || getFlowSignalByTicker(row.ticker);
      const srcMeta = getFlowSourceMeta(fl?.flow_source);
      return {
        ...row,
        flow: fl,
        flow_source: fl?.flow_source || 'UNAVAILABLE',
        flow_source_rank: srcMeta.rank,
        flow_score: safeFinite(fl?.flow_score),
        accumulation_flag: Boolean(fl?.accumulation_flag ?? fl?.technical?.accumulation_flag),
        accumulation_score: safeFinite(fl?.accumulation_score ?? fl?.technical?.accumulation_score),
        slope_warning: Boolean(fl?.slope_warning ?? fl?.technical?.slope_warning),
        overextended_flag: Boolean(fl?.overextended_flag ?? fl?.technical?.overextended_flag),
        trend_candidate_flag: Boolean(fl?.technical?.trend_candidate_flag ?? fl?.trend_candidate_flag),
        trend_state: fl?.technical?.trend_alignment_state || fl?.trend_alignment_state || null,
        disparity_20d_pct: safeFinite(fl?.technical?.disparity_20d_pct ?? fl?.disparity_20d_pct),
        disparity_60d_pct: safeFinite(fl?.technical?.disparity_60d_pct ?? fl?.disparity_60d_pct)
      };
    });
  }

  function renderRadarTab() {
    const listEl = $('radarStockList');
    if (!listEl) return;

    const filter = state.hub.radarFilter || 'all';
    const sortMode = state.hub.radarSort || 'stock_first';

    $('radarFilterRow')?.querySelectorAll('[data-radar-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.radarFilter === filter);
    });
    $('radarSortRow')?.querySelectorAll('[data-radar-sort]').forEach((b) => {
      b.classList.toggle('active', b.dataset.radarSort === sortMode);
    });

    const allItems = buildRadarCombinedItems();
    const stockLevelCount = allItems.filter((x) => x.flow_source === 'STOCK_LEVEL').length;
    const accumCount = allItems.filter((x) => x.accumulation_flag).length;

    let filtered = allItems;
    if (filter === 'stock_level') {
      filtered = allItems.filter((x) => x.flow_source === 'STOCK_LEVEL');
    } else if (filter === 'accumulation') {
      filtered = allItems.filter((x) => x.accumulation_flag === true);
    } else if (filter === 'trend') {
      filtered = allItems.filter((x) => x.trend_candidate_flag === true);
    }

    filtered = filtered.slice().sort((a, b) => {
      if (sortMode === 'upside') {
        const ua = a.upside ?? -9999;
        const ub = b.upside ?? -9999;
        if (ub !== ua) return ub - ua;
        return (b.flow_score ?? -1) - (a.flow_score ?? -1);
      }
      if (sortMode === 'flow') {
        const fa = a.flow_score ?? -1;
        const fb = b.flow_score ?? -1;
        if (fb !== fa) return fb - fa;
        return b.flow_source_rank - a.flow_source_rank;
      }
      // stock_first: STOCK_LEVEL 우선 -> 매집 신호 우선 -> 수급점수 -> 괴리율
      if (b.flow_source_rank !== a.flow_source_rank) return b.flow_source_rank - a.flow_source_rank;
      if (Number(b.accumulation_flag) !== Number(a.accumulation_flag)) return Number(b.accumulation_flag) - Number(a.accumulation_flag);
      const fa = a.flow_score ?? -1;
      const fb = b.flow_score ?? -1;
      if (fb !== fa) return fb - fa;
      return (b.upside ?? -9999) - (a.upside ?? -9999);
    });

    if ($('radarCountBadge')) {
      $('radarCountBadge').textContent = `표시 ${filtered.length}건 · 실수급 ${stockLevelCount} · 매집 ${accumCount}`;
    }

    if (!filtered.length) {
      const emptyMsg = filter === 'accumulation'
        ? '현재 매집 신호(accumulation_flag)를 충족한 종목이 없습니다.'
        : filter === 'stock_level'
          ? '실수급(STOCK_LEVEL) 데이터가 확보된 종목이 없습니다.'
          : '표시할 종목 데이터가 없습니다. 리포트 갱신 후 다시 확인해 주세요.';
      listEl.innerHTML = `<div class="empty-box" style="padding:18px;"><p>${escapeHtml(emptyMsg)}</p></div>`;
      return;
    }

    listEl.innerHTML = filtered.map((item) => {
      const fl = item.flow;
      const badgesHtml = fl
        ? renderFlowBadgesHtml(fl)
        : '<span class="pill pill-neutral">수급 미수집</span>';
      const upCls = item.upside !== null ? (item.upside > 0 ? 'ok' : item.upside < 0 ? 'neg' : 'muted-txt') : 'muted-txt';
      const sfDisp = getStockFlowDisplay(fl);
      const fDir = sfDisp.foreign;
      const iDir = sfDisp.inst;
      const d20 = fmtPctOpt(item.disparity_20d_pct, 1, '-');
      const d60 = fmtPctOpt(item.disparity_60d_pct, 1, '-');
      const trendLabel = item.trend_state ? formatTrendStateKo(item.trend_state) : '-';
      const noteText = fl?.flow_summary || fl?.technical?.trend_note || '';

      return `
        <article class="radar-row-card" role="button" tabindex="0" data-radar-ticker="${escapeHtml(item.ticker)}" data-radar-name="${escapeHtml(item.name)}" title="클릭하면 적정주가 계산기에서 상세 분석합니다">
          <div class="radar-row-top">
            <div class="radar-row-id">
              <strong class="radar-row-name">${escapeHtml(item.name)}</strong>
              <span class="leader-code num">${escapeHtml(item.ticker)}</span>
              ${item.sector ? `<span class="pill pill-neutral">${escapeHtml(item.sector)}</span>` : ''}
            </div>
            <div class="meta-chip-row">
              ${item.flow_score !== null ? `<span class="pill pill-blue num">수급 ${Math.round(item.flow_score)}점</span>` : ''}
            </div>
          </div>

          <div class="radar-row-badges">${badgesHtml}</div>

          <div class="radar-row-metrics num">
            <div class="radar-metric-item">
              <div class="radar-metric-lbl">현재가</div>
              <div class="radar-metric-val">${fmtKRWOpt(item.price)}</div>
            </div>
            <div class="radar-metric-item">
              <div class="radar-metric-lbl">1층 적정 · 괴리율</div>
              <div class="radar-metric-val ${upCls}">${item.fair !== null ? `${fmtKRW(item.fair)} (${fmtPctOpt(item.upside, 1)})` : '산출 불가'}</div>
            </div>
            <div class="radar-metric-item">
              <div class="radar-metric-lbl">외인 · 기관 수급</div>
              <div class="radar-metric-val">
                <span class="${fDir.cls}">외 ${fDir.label}</span> · <span class="${iDir.cls}">기 ${iDir.label}</span>
              </div>
            </div>
            <div class="radar-metric-item">
              <div class="radar-metric-lbl">추세 · 이격(20/60)</div>
              <div class="radar-metric-val">${escapeHtml(trendLabel)} (${d20}/${d60})</div>
            </div>
          </div>

          ${noteText ? `<div class="radar-row-foot">${escapeHtml(noteText)}</div>` : ''}
        </article>
      `;
    }).join('');
  }

  function renderPortfolioTab() {
    const risk = state.agent.risk || null;
    const fb = state.hub.feedback || null;
    const banner = $('portfolioFallbackBanner');

    if ($('portfolioAsOfMeta')) {
      const closeDate = risk?.market_close_date || state.agent.briefing?.market_close_date || '-';
      const mSig = risk?.macro_brake?.signal ? `${risk.macro_brake.signal} · ${risk.macro_brake.label || ''}` : '';
      $('portfolioAsOfMeta').textContent = `기준일 ${closeDate}${mSig ? ` · ${mSig}` : ''}`;
    }

    if (banner) {
      if (!risk) {
        banner.style.display = 'block';
        banner.textContent = '리스크 리포트(reports/risk_agent_latest.json)를 불러오지 못했습니다. 파이프라인 실행 후 갱신됩니다.';
      } else {
        banner.style.display = 'none';
      }
    }

    // 1) 섹터 편중 & weighting_mode 카드
    const conc = risk?.portfolio_concentration || {};
    const weightMode = String(conc.weighting_mode || '').toUpperCase();
    const isActualWeight = weightMode === 'ACTUAL_VALUE';
    if ($('pfWeightModeBadge')) {
      $('pfWeightModeBadge').textContent = risk
        ? (isActualWeight ? '실평가비중 (ACTUAL_VALUE)' : '동일비중 폴백 (EQUAL_COUNT)')
        : '비중 기준 미확인';
      $('pfWeightModeBadge').className = `pill ${isActualWeight ? 'pill-green' : 'pill-amber'}`;
    }
    const concLevel = String(conc.concentration_level || '').toUpperCase();
    if ($('pfConcLevelBadge')) {
      $('pfConcLevelBadge').textContent = concLevel ? `편중도 ${concLevel}` : '편중도 -';
      $('pfConcLevelBadge').className = `pill ${concLevel === 'HIGH' ? 'pill-red' : concLevel === 'MEDIUM' ? 'pill-amber' : 'pill-green'}`;
    }

    const concBody = $('pfConcBody');
    if (concBody) {
      if (!risk) {
        concBody.innerHTML = '<div class="empty-box" style="padding:14px;"><p>포트폴리오 편중 진단 데이터가 없습니다.</p></div>';
      } else {
        let sectorDist = '-';
        if (Array.isArray(conc.sector_distribution) && conc.sector_distribution.length) {
          sectorDist = conc.sector_distribution.map((s) => {
            const lbl = s.sector_label || s.sector_key || '기타';
            const sh = safeFinite(s.share_pct);
            const pctStr = sh !== null ? `${sh.toFixed(sh % 1 === 0 ? 0 : 1)}%` : '-';
            return `${lbl} ${pctStr}${s.limit_breached ? ' (초과)' : ''}`;
          }).join(' · ');
        } else if (conc.sector_distribution && typeof conc.sector_distribution === 'object') {
          sectorDist = Object.entries(conc.sector_distribution).map(([k, v]) => `${k} ${v}%`).join(' · ');
        }

        const rawHints = Array.isArray(risk.rebalance_priority_hint)
          ? risk.rebalance_priority_hint
          : (Array.isArray(conc.policy_draft_evaluation?.rebalance_priority_hint)
            ? conc.policy_draft_evaluation.rebalance_priority_hint
            : []);
        let hintHtml = '';
        if (rawHints.length) {
          const hintLines = rawHints.map((h) => {
            if (h.summary_hint) {
              return `<div>• ${escapeHtml(String(h.summary_hint).replace(/REVERSE_ALIGNED/g, '역배열'))}</div>`;
            }
            const keepTxt = (h.hold_or_watch_priority || []).map((x) => `${x.name}(${fmtPctOpt(x.tier1_upside_pct, 1)})`).join(', ') || '없음';
            const trimTxt = (h.trim_review_priority || []).map((x) => `${x.name}(${fmtPctOpt(x.tier1_upside_pct, 1)})`).join(', ') || '없음';
            return `<div>• [${escapeHtml(h.sector_label || '-')} ${h.current_share_pct ?? '-'}% &gt; 상한 ${h.limit_pct ?? '-'}%] 유지 우선: <strong>${escapeHtml(keepTxt)}</strong> / 축소 검토: <strong>${escapeHtml(trimTxt)}</strong></div>`;
          }).join('');
          hintHtml = `
            <div class="pf-conc-hint">
              <strong>리밸런싱 검토 우선순위 제안 (PROPOSAL_ONLY · 자동매도 금지)</strong>
              ${hintLines}
            </div>
          `;
        }

        const hhiVal = safeFinite(conc.hhi);
        const hhiStr = hhiVal !== null ? (hhiVal <= 1 ? hhiVal.toFixed(2) : String(Math.round(hhiVal))) : '-';

        concBody.innerHTML = `
          <div class="pf-conc-grid num">
            <div class="pf-conc-box">
              <div class="pf-metric-lbl">보유 구성</div>
              <div class="pf-metric-val">총 ${num(conc.holding_count, 0)}종목</div>
              <div class="pf-metric-sub">개별주 ${num(conc.equity_count, 0)} · ETF ${num(conc.etf_count, 0)}</div>
            </div>
            <div class="pf-conc-box">
              <div class="pf-metric-lbl">최대 섹터 비중</div>
              <div class="pf-metric-val">${safeFinite(conc.max_sector_share_pct) !== null ? `${Number(conc.max_sector_share_pct).toFixed(1)}%` : '-'}</div>
              <div class="pf-metric-sub">HHI ${hhiStr}</div>
            </div>
            <div class="pf-conc-box">
              <div class="pf-metric-lbl">이상치 밀도</div>
              <div class="pf-metric-val">${safeFinite(conc.anomaly_density_pct) !== null ? `${Number(conc.anomaly_density_pct).toFixed(1)}%` : '-'}</div>
              <div class="pf-metric-sub">${isActualWeight ? '실제 평가금액 반영' : '수량 미등록으로 동일비중 계산'}</div>
            </div>
            <div class="pf-conc-box">
              <div class="pf-metric-lbl">섹터 분포</div>
              <div class="pf-metric-val" style="font-size:11px; font-weight:600; line-height:1.45;">${escapeHtml(sectorDist)}</div>
            </div>
          </div>
          ${hintHtml}
        `;
      }
    }

    // 2) 보유 5종목 카드
    const recs = Array.isArray(risk?.stock_recommendations) ? risk.stock_recommendations : [];
    const macroSig = normalizeMacroSignal(risk?.macro_brake?.signal || state.macro.signal, 'REDUCE');

    if ($('pfActionSummaryBadge')) {
      const counts = { STAGED_REVIEW: 0, WATCH: 0, REVERIFY: 0, HOLD_OFF: 0 };
      recs.forEach((r) => {
        const code = String(r.action_code || '').toUpperCase();
        if (counts[code] !== undefined) counts[code] += 1;
      });
      const parts = [];
      if (counts.STAGED_REVIEW) parts.push(`분할검토 ${counts.STAGED_REVIEW}`);
      if (counts.WATCH) parts.push(`관찰 ${counts.WATCH}`);
      if (counts.REVERIFY) parts.push(`재검증 ${counts.REVERIFY}`);
      if (counts.HOLD_OFF) parts.push(`보류 ${counts.HOLD_OFF}`);
      $('pfActionSummaryBadge').textContent = parts.length ? parts.join(' · ') : `${recs.length}종목`;
    }

    const grid = $('pfHoldingsGrid');
    if (grid) {
      if (!recs.length) {
        grid.innerHTML = '<div class="empty-box" style="padding:18px; grid-column:1 / -1;"><p>보유 종목 리스크 권고 데이터가 없습니다.</p></div>';
      } else {
        grid.innerHTML = recs.map((r) => {
          const fl = getFlowSignalByTicker(r.ticker);
          const flowBadges = renderFlowBadgesHtml(fl || {
            flow_source: r.flow_source,
            accumulation_flag: r.accumulation_flag,
            accumulation_score: r.accumulation_score,
            overextended_flag: r.overextended_flag
          });
          const actionCls = agentActionPillClass(r.action_code);
          const riskCls = agentRiskPillClass(r.risk_level);
          const rrDisp = formatRiskRewardDisplay(r);

          const isBlockMode = macroSig === 'BLOCK' || String(r.action_code || '').toUpperCase() === 'HOLD_OFF';
          const newCap = safeFinite(r.new_entry_cap_pct) ?? 0;
          const holdCap = safeFinite(r.existing_hold_max_pct) ?? safeFinite(r.suggested_weight_cap_pct) ?? 0;
          const sugCap = safeFinite(r.suggested_weight_cap_pct) ?? holdCap;

          const weightPrimary = isBlockMode
            ? `신규 ${newCap}% · 보유 상한 ${holdCap}%`
            : `권고 ${sugCap}%`;
          const weightSub = isBlockMode
            ? 'BLOCK/보류: 신규 매수 중단 · 기존 보유 한도 분리'
            : `신규 ${newCap}% · 보유 상한 ${holdCap}%`;

          const t1Up = safeFinite(r.tier1_upside_pct);
          const t1UpCls = t1Up !== null ? (t1Up > 0 ? 'ok' : t1Up < 0 ? 'neg' : 'muted-txt') : 'muted-txt';
          const t1Text = r.is_etf
            ? 'ETF 별도 기준'
            : (safeFinite(r.tier1_fair_value) !== null ? `${fmtKRW(r.tier1_fair_value)} (${fmtPctOpt(t1Up, 1)})` : '산출 불가');

          // 이벤트/리스크 태그 (EARNINGS_SOON, DILUTION_RISK 등 강조)
          const rawTags = Array.isArray(r.anomaly_tags) ? [...r.anomaly_tags] : [];
          if (safeFinite(r.next_earnings_dday) !== null && Number(r.next_earnings_dday) <= 14 && !rawTags.includes('EARNINGS_SOON')) {
            rawTags.unshift('EARNINGS_SOON');
          }
          if (safeFinite(r.cb_bw_dilution_pct) !== null && Number(r.cb_bw_dilution_pct) >= 5 && !rawTags.includes('DILUTION_RISK')) {
            rawTags.unshift('DILUTION_RISK');
          }
          const tagLabelMap = {
            EARNINGS_SOON: safeFinite(r.next_earnings_dday) !== null ? `실적임박 D-${Math.round(Number(r.next_earnings_dday))}` : '실적발표 임박',
            DILUTION_RISK: safeFinite(r.cb_bw_dilution_pct) !== null ? `희석위험 ${Number(r.cb_bw_dilution_pct).toFixed(1)}%` : '희석/CB·BW 주의',
            EXTREME_GAP: '극단 괴리',
            TURNAROUND_CHECK: '턴어라운드 점검',
            HARD_FILTER_WARN: '하드필터 경고',
            DATA_ESTIMATED: '추정치 포함'
          };
          const eventChipsHtml = rawTags.map((tag) => {
            const upTag = String(tag || '').toUpperCase();
            const isCritical = upTag === 'EARNINGS_SOON' || upTag === 'DILUTION_RISK' || upTag === 'HARD_FILTER_WARN';
            return `<span class="pf-alert-chip ${isCritical ? '' : 'warn'}">${escapeHtml(tagLabelMap[upTag] || tag)}</span>`;
          }).join('');

          const cleanReasons = (Array.isArray(r.reasons) ? r.reasons : [])
            .map((rs) => sanitizeRiskReason(rs, r))
            .filter(Boolean)
            .slice(0, 3);

          return `
            <article class="pf-holding-card">
              <div class="pf-card-head">
                <div class="pf-card-title">
                  <strong>${escapeHtml(r.name || r.ticker)}</strong>
                  <span class="leader-code num">${escapeHtml(r.ticker)}</span>
                  <span class="pill pill-neutral">${escapeHtml(r.is_etf ? 'ETF' : (r.sector_label || '개별주'))}</span>
                </div>
                <div class="pf-card-badges">
                  <span class="pill ${actionCls}">${escapeHtml(r.action_label || r.action_code || '-')}</span>
                  <span class="pill ${riskCls} num">리스크 ${num(r.risk_score, 0)} · ${escapeHtml(r.risk_level || '-')}</span>
                </div>
              </div>

              ${flowBadges ? `<div class="flow-inline-badges" style="margin-bottom:7px;">${flowBadges}</div>` : ''}
              ${eventChipsHtml ? `<div class="pf-event-tags">${eventChipsHtml}</div>` : ''}

              <div class="pf-metrics-grid num">
                <div class="pf-metric-tile">
                  <div class="pf-metric-lbl">현재가 (종가)</div>
                  <div class="pf-metric-val">${fmtKRWOpt(r.current_price)}</div>
                  <div class="pf-metric-sub">${escapeHtml(formatTrendStateKo(r.trend_alignment_state))}</div>
                </div>
                <div class="pf-metric-tile">
                  <div class="pf-metric-lbl">1층 적정 · 괴리율</div>
                  <div class="pf-metric-val ${t1UpCls}">${escapeHtml(t1Text)}</div>
                  <div class="pf-metric-sub">3Y 폭발 ${fmtKRWOpt(r.tier2_3y_explosive, '-')}</div>
                </div>
                <div class="pf-metric-tile">
                  <div class="pf-metric-lbl">권고 비중 상한</div>
                  <div class="pf-metric-val">${escapeHtml(weightPrimary)}</div>
                  <div class="pf-metric-sub">${escapeHtml(weightSub)}</div>
                </div>
                <div class="pf-metric-tile">
                  <div class="pf-metric-lbl">제안 손절가</div>
                  <div class="pf-metric-val">${fmtKRWOpt(r.suggested_stop_loss_price, '미산출')}</div>
                  <div class="pf-metric-sub">${escapeHtml(r.stop_loss_basis || '손절 기준 대기')}</div>
                </div>
                <div class="pf-metric-tile">
                  <div class="pf-metric-lbl">손익비 (R:R)</div>
                  <div class="pf-metric-val ${rrDisp.cls}">${escapeHtml(rrDisp.text)}</div>
                  <div class="pf-metric-sub">1층 적정가 대비 기준</div>
                </div>
                <div class="pf-metric-tile">
                  <div class="pf-metric-lbl">수급 점수</div>
                  <div class="pf-metric-val">${safeFinite(r.flow_score) !== null ? `${Math.round(Number(r.flow_score))}점` : '-'}</div>
                  <div class="pf-metric-sub">${escapeHtml(getFlowSourceMeta(r.flow_source).label)}</div>
                </div>
              </div>

              ${cleanReasons.length ? `<div class="pf-reasons-list">${cleanReasons.map((rs) => `<div>• ${escapeHtml(rs)}</div>`).join('')}</div>` : ''}

              <div class="pf-card-foot">
                <span class="muted-txt" style="font-size:10.5px;">PROPOSAL_ONLY · 자동 주문 없음</span>
                <button type="button" class="btn-sm primary" data-pf-calc-ticker="${escapeHtml(r.ticker)}" data-pf-calc-name="${escapeHtml(r.name)}">🧮 계산기 상세</button>
              </div>
            </article>
          `;
        }).join('');
      }
    }

    // 3) 하단 피드백 요약 카드 (reports/feedback_summary_latest.json)
    const fbBody = $('pfFeedbackBody');
    const fbBadge = $('pfFeedbackStatusBadge');
    if (fbBody) {
      if (!fb) {
        if (fbBadge) {
          fbBadge.textContent = '미로드';
          fbBadge.className = 'pill pill-neutral';
        }
        fbBody.innerHTML = '<div class="empty-box" style="padding:14px;"><p>피드백 요약(reports/feedback_summary_latest.json)을 불러오지 못했습니다.</p></div>';
      } else {
        const status = String(fb.sample_status || 'INSUFFICIENT_HISTORY').toUpperCase();
        const isInsufficient = status !== 'SUFFICIENT_HISTORY';
        const perf = fb.overall_performance || {};
        const verifiable = num(perf.verifiable_count, 0);
        const minSamples = num(fb.min_completed_samples, 5);
        const minDays = num(fb.min_elapsed_days, 5);
        const totalRecs = num(fb.total_ledger_records, 0);
        const sigCounts = fb.signal_counts || {};

        if (fbBadge) {
          fbBadge.textContent = isInsufficient ? '표본 축적 중' : '검증 가능';
          fbBadge.className = `pill ${isInsufficient ? 'pill-amber' : 'pill-green'}`;
        }

        const countPills = [
          { key: 'STAGED_REVIEW', label: '분할 검토', cls: 'pill-green' },
          { key: 'WATCH', label: '관찰', cls: 'pill-blue' },
          { key: 'REVERIFY', label: '재검증', cls: 'pill-amber' },
          { key: 'HOLD_OFF', label: '보류', cls: 'pill-red' }
        ].filter((x) => num(sigCounts[x.key], 0) > 0)
          .map((x) => `<span class="pill ${x.cls} num">${x.label} ${num(sigCounts[x.key], 0)}건</span>`)
          .join('');

        if (isInsufficient) {
          fbBody.innerHTML = `
            <div class="pf-feedback-box">
              <div class="pf-feedback-headline num">표본 축적 중 (검증 가능 ${verifiable} / 최소 ${minSamples}건)</div>
              <div class="pf-feedback-sub">
                ${escapeHtml(fb.sample_status_note || `예측 원장 ${totalRecs}건 누적 · 최소 ${minDays}일 경과 후 사후 적중률을 산출합니다.`)}
                <br />원장 누적 ${totalRecs}건 · 고유 기준일 ${num(fb.unique_dates, 0)}일 · 기준일 ${escapeHtml(fb.as_of_date || '-')} (가짜 적중률 미표시)
              </div>
              <div class="pf-feedback-counts">
                <span class="pill pill-neutral">PROPOSAL_ONLY</span>
                ${countPills || '<span class="muted-txt" style="font-size:11px;">기록된 권고 없음</span>'}
              </div>
            </div>
          `;
        } else {
          const winRate = safeFinite(perf.win_rate_pct);
          const avgRet = safeFinite(perf.avg_return_pct);
          const mdd = safeFinite(perf.max_drawdown_pct);
          fbBody.innerHTML = `
            <div class="pf-feedback-box">
              <div class="pf-feedback-headline num">사후 적중률 요약 (검증 완료 ${verifiable}건)</div>
              <div class="pf-conc-grid num" style="margin-top:8px;">
                <div class="pf-conc-box">
                  <div class="pf-metric-lbl">승률</div>
                  <div class="pf-metric-val ok">${winRate !== null ? `${winRate.toFixed(1)}%` : '-'}</div>
                </div>
                <div class="pf-conc-box">
                  <div class="pf-metric-lbl">평균 수익률</div>
                  <div class="pf-metric-val">${avgRet !== null ? fmtPct(avgRet, 2) : '-'}</div>
                </div>
                <div class="pf-conc-box">
                  <div class="pf-metric-lbl">최대 낙폭</div>
                  <div class="pf-metric-val neg">${mdd !== null ? fmtPct(mdd, 2) : '-'}</div>
                </div>
                <div class="pf-conc-box">
                  <div class="pf-metric-lbl">원장 누적</div>
                  <div class="pf-metric-val">${totalRecs}건</div>
                </div>
              </div>
              <div class="pf-feedback-counts" style="margin-top:6px;">
                <span class="pill pill-neutral">PROPOSAL_ONLY</span>
                ${countPills}
              </div>
            </div>
          `;
        }
      }
    }
  }

  async function fetchAgentReports(showNotice = false) {
    if (state.agent.loading) return;
    state.agent.loading = true;
    const ts = Date.now();
    const [briefing, valuation, flow, risk, learning, pipeline, feedback] = await Promise.all([
      fetchJsonWithTimeout(`./reports/daily_briefing_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/valuation_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/flow_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/risk_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/learning_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/pipeline_last_run.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/feedback_summary_latest.json?t=${ts}`)
    ]);
    state.agent.loading = false;
    state.agent.loaded = true;

    const loadedCount = [briefing, valuation, flow, risk, learning, pipeline, feedback].filter(Boolean).length;
    if (loadedCount > 0) {
      state.agent.briefing = briefing || state.agent.briefing;
      state.agent.valuation = valuation || state.agent.valuation;
      state.agent.flow = flow || state.agent.flow;
      state.agent.risk = risk || state.agent.risk;
      state.agent.learning = learning || state.agent.learning;
      state.agent.pipeline = pipeline || state.agent.pipeline;
      state.hub.feedback = feedback || state.hub.feedback;
      rebuildFlowByTickerMap(state.agent.flow);
      state.agent.fallback = loadedCount < 7;
      state.agent.fallbackReason = loadedCount < 7
        ? `일부 에이전트 리포트(${7 - loadedCount}건) 로드 실패 — 확보된 리포트 기준으로 표시합니다.`
        : '';
    } else {
      state.agent.fallback = true;
      state.agent.fallbackReason = '오프라인 또는 reports/*.json 미생성 상태입니다. (python scripts/run_daily_agents.py 실행 후 갱신)';
    }

    renderMarketTab();
    renderRadarTab();
    renderPortfolioTab();
    renderLeaderTop3Section();
    renderScreenerList();
    renderAgentTab();
    if (showNotice) {
      showToast(loadedCount > 0 ? `리포트 ${loadedCount}/7건 최신 동기화 완료` : '리포트 로드 실패 — 안전 폴백 표시 중');
    }
  }

  function agentActionPillClass(actionCode) {
    const code = String(actionCode || '').toUpperCase();
    if (code === 'STAGED_REVIEW') return 'pill-green';
    if (code === 'HOLD_OFF') return 'pill-red';
    if (code === 'REVERIFY') return 'pill-amber';
    return 'pill-blue';
  }

  function agentRiskPillClass(level) {
    const lv = String(level || '').toUpperCase();
    if (lv === 'LOW') return 'pill-green';
    if (lv === 'CRITICAL' || lv === 'HIGH') return 'pill-red';
    return 'pill-amber';
  }

  function renderAgentTab() {
    const ag = state.agent;
    const banner = $('agentFallbackBanner');
    if (banner) {
      if (ag.fallback && ag.fallbackReason) {
        banner.style.display = 'block';
        banner.textContent = ag.fallbackReason;
      } else {
        banner.style.display = 'none';
      }
    }

    const briefing = ag.briefing || {};
    const valuation = ag.valuation || {};
    const flow = ag.flow || {};
    const risk = ag.risk || {};
    const learning = ag.learning || {};
    const pipeline = ag.pipeline || {};

    const hasAnyReport = Boolean(ag.briefing || ag.valuation || ag.flow || ag.risk || ag.learning || ag.pipeline);

    const closeDate = briefing.market_close_date || valuation.market_close_date || risk.market_close_date || '-';
    const genAt = briefing.generated_at || pipeline.finished_at || (ag.loading ? '리포트 로딩 중' : '미생성');
    if ($('agCloseDate')) $('agCloseDate').textContent = closeDate;
    if ($('agGeneratedAt')) $('agGeneratedAt').textContent = hasAnyReport ? `생성 ${genAt}` : '로컬/오프라인 대기';

    const macro = risk.macro_brake || briefing.macro_brake || {};
    const mSig = String(macro.signal || '').toUpperCase();
    const mLbl = macro.label || '-';
    const mScore = macro.liquidity_score !== undefined && macro.liquidity_score !== null ? `${macro.liquidity_score}점` : '-';
    if ($('agMacroSummary')) {
      $('agMacroSummary').textContent = mSig ? `${mSig} · ${mScore}` : '-';
      $('agMacroSummary').className = `kpi-val num ${mSig === 'ALLOW' ? 'ok' : mSig === 'BLOCK' ? 'neg' : 'warn-txt'}`;
    }
    if ($('agMacroGuide')) $('agMacroGuide').textContent = mSig ? `${mLbl} · ${macro.guide || ''}` : '매크로 리포트 없음';

    const pStatus = String(pipeline.overall_status || '').toUpperCase();
    const pDur = pipeline.total_duration_sec !== undefined && pipeline.total_duration_sec !== null
      ? `${Number(pipeline.total_duration_sec).toFixed(2)}s`
      : '';
    if ($('agPipelineSummary')) {
      $('agPipelineSummary').textContent = pStatus ? `${pStatus}${pDur ? ` · ${pDur}` : ''}` : '-';
      $('agPipelineSummary').className = `kpi-val num ${pStatus === 'SUCCESS' ? 'ok' : pStatus === 'FAILED' ? 'neg' : 'warn-txt'}`;
    }
    if ($('agPipelineSub')) {
      const sc = pipeline.stage_counts;
      $('agPipelineSub').textContent = sc
        ? `6단계 (성공 ${sc.success} · 생략 ${sc.skipped} · 실패 ${sc.failed})`
        : '6단계 일일 에이전트 러너';
    }

    const lStats = learning.ledger_stats || pipeline.ledger_summary || {};
    const conc = risk.portfolio_concentration || briefing.portfolio_concentration || {};
    if ($('agLedgerCount')) {
      $('agLedgerCount').textContent = lStats.total_records !== undefined ? `${lStats.total_records}건` : '-';
    }
    if ($('agConcentrationSub')) {
      $('agConcentrationSub').textContent = conc.level
        ? `편중 ${conc.level} · 이상치 ${num(conc.anomaly_density_pct, 0)}%`
        : 'prediction_ledger.jsonl';
    }

    // 서브뷰 필터 토글
    const subView = ag.subView || 'all';
    if ($('agentPortfolioCard')) $('agentPortfolioCard').style.display = (subView === 'all' || subView === 'portfolio') ? '' : 'none';
    if ($('agentFlowCard')) $('agentFlowCard').style.display = (subView === 'all' || subView === 'flow') ? '' : 'none';
    if ($('agentLearningCard')) $('agentLearningCard').style.display = (subView === 'all' || subView === 'learning') ? '' : 'none';

    // 1) 보유·관심 4종목 행동 권고 표
    const pWrap = $('agentPortfolioTableWrap');
    const pReasons = $('agentPortfolioReasons');
    const actions = Array.isArray(briefing.portfolio_actions) && briefing.portfolio_actions.length
      ? briefing.portfolio_actions
      : (Array.isArray(risk.stock_recommendations) ? risk.stock_recommendations : []);

    if (pWrap) {
      if (!actions.length) {
        pWrap.innerHTML = `<div class="empty-box" style="padding:14px;"><p>에이전트 종목 권고 데이터가 없습니다. 일일 파이프라인 실행 후 자동 표시됩니다.</p></div>`;
      } else {
        const rowsHtml = actions.map((r) => {
          const up = num(r.tier1_upside_pct, 0);
          const upCls = up > 0 ? 'ok' : up < 0 ? 'neg' : 'muted-txt';
          const tags = Array.isArray(r.anomaly_tags) ? r.anomaly_tags : [];
          const tagsHtml = tags.length
            ? tags.map((t) => `<span class="agent-tag-chip">${escapeHtml(t)}</span>`).join('')
            : '<span class="muted-txt">-</span>';
          const riskDisp = `${num(r.risk_score, 0)} · ${escapeHtml(r.risk_level || '-')}`;
          return `
            <tr class="agent-row-clickable" role="button" tabindex="0" data-agent-ticker="${escapeHtml(r.ticker)}" data-agent-name="${escapeHtml(r.name)}" title="클릭하면 주가계산 > 적정주가 계산기에서 즉시 분석합니다">
              <td>
                <div class="agent-stock-cell">
                  <strong>${escapeHtml(r.name)}</strong>
                  <span class="leader-code num">${escapeHtml(r.ticker)}</span>
                </div>
              </td>
              <td class="num right">${fmtKRW(r.current_price)}</td>
              <td class="num right">
                <div>${fmtKRW(r.tier1_fair_value)}</div>
                <div class="agent-sub-num ${upCls}">${fmtPct(up, 1)}</div>
              </td>
              <td class="num right">${r.tier2_3y_explosive ? fmtKRW(r.tier2_3y_explosive) : '-'}</td>
              <td class="num center"><span class="pill ${agentRiskPillClass(r.risk_level)}">${riskDisp}</span></td>
              <td class="num right">${num(r.suggested_weight_cap_pct, 0)}%</td>
              <td class="center"><span class="pill ${agentActionPillClass(r.action_code)}">${escapeHtml(r.action_label || '-')}</span></td>
              <td><div class="agent-tag-wrap">${tagsHtml}</div></td>
            </tr>
          `;
        }).join('');
        pWrap.innerHTML = `
          <table class="agent-table">
            <thead>
              <tr>
                <th>종목</th>
                <th class="right">종가</th>
                <th class="right">1층 적정(괴리)</th>
                <th class="right">3Y 폭발</th>
                <th class="center">리스크</th>
                <th class="right">비중상한</th>
                <th class="center">권고</th>
                <th>이상치 태그</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        `;
      }
    }

    if (pReasons) {
      pReasons.innerHTML = actions.map((r) => {
        const rawReason = r.primary_reason || (Array.isArray(r.reasons) ? r.reasons[0] : '') || '-';
        const reason = sanitizeRiskReason(rawReason, r) || '-';
        return `
          <div class="agent-reason-row">
            <span class="pill ${agentActionPillClass(r.action_code)}">${escapeHtml(r.action_label || '-')}</span>
            <strong>${escapeHtml(r.name)}</strong>
            <span class="agent-reason-txt">${escapeHtml(reason)}</span>
          </div>
        `;
      }).join('');
    }

    // 2) 수급·추세 전환 상위 5선 + 4종목 수급 상태
    const trendSum = flow.trend_reversal_summary || briefing.trend_candidates_status || {};
    const topTrend = Array.isArray(briefing.top_trend_candidates) && briefing.top_trend_candidates.length
      ? briefing.top_trend_candidates.slice(0, 5)
      : (Array.isArray(flow.trend_reversal_summary?.candidates) ? flow.trend_reversal_summary.candidates.slice(0, 5) : []);

    if ($('agTrendStatusBadge')) {
      const cnt = trendSum.candidate_count ?? trendSum.total_candidates ?? topTrend.length;
      $('agTrendStatusBadge').textContent = topTrend.length ? `상위 5선 (총 ${cnt}건)` : (trendSum.status || '후보 없음');
    }

    const tWrap = $('agentTrendTableWrap');
    if (tWrap) {
      if (!topTrend.length) {
        tWrap.innerHTML = `<div class="empty-box" style="padding:14px;"><p>${escapeHtml(trendSum.status_message || '수급·추세 전환 충족 후보가 없습니다.')}</p></div>`;
      } else {
        const tRows = topTrend.map((c, idx) => {
          const stLabel = c.trend_state_ko || c.trend_alignment_state || '-';
          const d20 = c.disparity_20d_pct !== undefined && c.disparity_20d_pct !== null ? fmtPct(c.disparity_20d_pct, 1) : '-';
          const d60 = c.disparity_60d_pct !== undefined && c.disparity_60d_pct !== null ? fmtPct(c.disparity_60d_pct, 1) : '-';
          return `
            <tr class="agent-row-clickable" role="button" tabindex="0" data-agent-ticker="${escapeHtml(c.ticker)}" data-agent-name="${escapeHtml(c.name)}" title="클릭하면 적정주가 계산기에서 즉시 분석합니다">
              <td class="num center"><strong>${idx + 1}</strong></td>
              <td>
                <div class="agent-stock-cell">
                  <strong>${escapeHtml(c.name)}</strong>
                  <span class="leader-code num">${escapeHtml(c.ticker)}</span>
                </div>
              </td>
              <td class="num right">${fmtKRW(c.current_price)}</td>
              <td class="num center"><span class="pill pill-green">${num(c.flow_score, 0)}점</span></td>
              <td><span class="pill pill-blue">${escapeHtml(stLabel)}</span></td>
              <td class="num right">${d20} / ${d60}</td>
            </tr>
          `;
        }).join('');
        tWrap.innerHTML = `
          <table class="agent-table">
            <thead>
              <tr>
                <th class="center">순위</th>
                <th>종목</th>
                <th class="right">현재가</th>
                <th class="center">수급점수</th>
                <th>추세 상태</th>
                <th class="right">이격 (20D/60D)</th>
              </tr>
            </thead>
            <tbody>${tRows}</tbody>
          </table>
        `;
      }
    }

    const pfGrid = $('agentPortfolioFlowGrid');
    if (pfGrid) {
      const pFlows = Array.isArray(flow.portfolio_flow_signals) ? flow.portfolio_flow_signals : [];
      pfGrid.innerHTML = pFlows.map((pf) => {
        const fg = String(pf.flow_grade || 'NO_DRIVER_FLOW');
        const fgCls = fg === 'STRONG_INFLOW' ? 'pill-green' : fg === 'WEAK_OUTFLOW' ? 'pill-red' : 'pill-neutral';
        return `
          <div class="agent-mini-card">
            <div class="agent-mini-head">
              <div class="agent-stock-cell">
                <strong>${escapeHtml(pf.name)}</strong>
                <span class="leader-code num">${escapeHtml(pf.ticker)}</span>
              </div>
              <span class="pill ${fgCls} num">수급 ${num(pf.flow_score, 0)}점</span>
            </div>
            <div class="agent-mini-line">${escapeHtml(pf.flow_summary || '-')}</div>
            <div class="agent-mini-line muted-txt">${escapeHtml(pf.technical?.trend_note || '-')}</div>
          </div>
        `;
      }).join('');
    }

    // 3) 학습·복기 제안 (PROPOSAL_ONLY — 자동 적용 버튼 없음)
    const guardMode = learning.guardrail_policy?.mode || 'PROPOSAL_ONLY';
    if ($('agGuardrailBadge')) $('agGuardrailBadge').textContent = `${guardMode} · 제안 전용`;

    const lSum = $('agentLedgerSummary');
    if (lSum) {
      const realCnt = num(learning.ex_post_evaluation?.matured_count, 0);
      const test30 = learning.self_test_snapshot_verification?.horizon_30d || {};
      lSum.innerHTML = `
        <div class="agent-mini-card">
          <div class="agent-mini-head">
            <strong>prediction_ledger.jsonl</strong>
            <span class="pill pill-green num">${num(lStats.total_records, 0)}건 누적</span>
          </div>
          <div class="agent-mini-line num">
            고유 기준일 ${num(lStats.unique_dates, 0)}일 · 고유 종목 ${num(lStats.unique_tickers, 0)}종목 · 실측 30D/90D 경과 ${realCnt}건
          </div>
          <div class="agent-mini-line muted-txt">
            자체 테스트 검증: 괴리율 MAE ${test30.upside_mae_pp ?? '-'}%p · 적중률 ${test30.direction_hit_rate_pct ?? '-'}% (자동 가중치·필터 변경 없음)
          </div>
        </div>
      `;
    }

    const pList = $('agentProposalsList');
    if (pList) {
      const proposals = Array.isArray(learning.calibration_proposals) ? learning.calibration_proposals : [];
      if (!proposals.length) {
        pList.innerHTML = `<div class="empty-box" style="padding:14px;"><p>표시할 학습·복기 보정 제안이 없습니다.</p></div>`;
      } else {
        pList.innerHTML = proposals.map((p, idx) => {
          const prio = String(p.priority || 'MEDIUM').toUpperCase();
          const pCls = prio === 'HIGH' ? 'pill-red' : 'pill-amber';
          return `
            <article class="agent-proposal-card">
              <div class="agent-prop-head">
                <div class="agent-prop-title">
                  <span class="pill ${pCls}">${escapeHtml(prio)}</span>
                  <strong>${idx + 1}. ${escapeHtml(p.target || p.id)}</strong>
                  <span class="leader-code num">${escapeHtml(p.id || '')}</span>
                </div>
                <span class="pill pill-blue">${escapeHtml(guardMode)}</span>
              </div>
              <div class="agent-mini-line"><strong>관측:</strong> ${escapeHtml(p.observation || '-')}</div>
              <div class="agent-mini-line"><strong>제안:</strong> ${escapeHtml(p.proposal || '-')}</div>
            </article>
          `;
        }).join('');
      }
    }
  }

  function getHubGroupForTab(tabId) {
    const t = tabId || 'market';
    if (t === 'market') return 'market';
    if (t === 'radar' || t === 'calc' || t === 'leaders' || t === 'sector') return 'radar';
    return 'portfolio';
  }

  function renderSubTabBar() {
    const bar = $('subTabBar');
    if (!bar) return;
    const tab = state.activeTab || 'market';
    const group = getHubGroupForTab(tab);
    if (group === 'market') {
      bar.innerHTML = `
        <button type="button" class="subtab-pill active" role="tab" aria-selected="true" data-subtab-switch="market">시장 유동성 · 매크로 브레이크</button>
      `;
    } else if (group === 'radar') {
      const radarTabs = [
        { key: 'radar', label: '실수급 · 종목 레이더' },
        { key: 'calc', label: '적정주가 계산기' },
        { key: 'leaders', label: '대장주 Top3' },
        { key: 'sector', label: '섹터별 저평가 Top10' }
      ];
      bar.innerHTML = radarTabs.map((item) => `
        <button type="button" class="subtab-pill ${tab === item.key ? 'active' : ''}" role="tab" aria-selected="${tab === item.key ? 'true' : 'false'}" data-subtab-switch="${item.key}">${escapeHtml(item.label)}</button>
      `).join('');
    } else {
      const pfTabs = [
        { key: 'portfolio', label: '보유 5종목 · 리스크' },
        { key: 'board', label: '추적 보드' },
        { key: 'agent', label: '에이전트 전체' },
        { key: 'logs', label: '완료/복기' },
        { key: 'sync', label: 'JSON·연동' }
      ];
      bar.innerHTML = pfTabs.map((item) => `
        <button type="button" class="subtab-pill ${tab === item.key ? 'active' : ''}" role="tab" aria-selected="${tab === item.key ? 'true' : 'false'}" data-subtab-switch="${item.key}">${escapeHtml(item.label)}</button>
      `).join('');
    }
  }

  function setSectorFilter(sectorKey) {
    state.valuation.sectorFilter = sectorKey || 'all';
    $('sectorFilterRow')?.querySelectorAll('[data-sector-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.sectorFilter === state.valuation.sectorFilter);
    });
    renderSubTabBar();
    renderScreenerList();
  }

  function applySidebarState() {
    const shell = $('appShell');
    const btn = $('btnSidebarToggle');
    if (shell) shell.classList.toggle('sidebar-collapsed', Boolean(state.sidebarCollapsed));
    if (btn) btn.textContent = state.sidebarCollapsed ? '⟩' : '⟨';
  }

  function clearResidualOverlays() {
    state.drawerOpen = false;
    const drawer = $('mobileDrawer');
    const bd = $('drawerBackdrop');
    const toggle = $('btnMobileDrawerToggle');
    if (drawer) {
      drawer.classList.remove('open', 'active', 'show');
      drawer.setAttribute('aria-hidden', 'true');
    }
    if (bd) {
      bd.classList.remove('open', 'active', 'show');
      bd.setAttribute('aria-hidden', 'true');
    }
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.textContent = '☰';
    }
    document.querySelectorAll('.drawer-backdrop, .mobile-drawer').forEach((el) => {
      el.classList.remove('open', 'active', 'show');
      el.setAttribute('aria-hidden', 'true');
    });
    document.body?.classList?.remove('drawer-open');
  }

  function setMobileDrawer(open) {
    if (!open) {
      clearResidualOverlays();
      return;
    }
    state.drawerOpen = true;
    const drawer = $('mobileDrawer');
    const bd = $('drawerBackdrop');
    const toggle = $('btnMobileDrawerToggle');
    if (drawer) {
      drawer.classList.add('open');
      drawer.setAttribute('aria-hidden', 'false');
    }
    if (bd) {
      bd.classList.add('open');
      bd.setAttribute('aria-hidden', 'false');
    }
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'true');
      toggle.textContent = '✕';
    }
    document.body?.classList?.add('drawer-open');
  }

  function renderAll() {
    applySidebarState();
    renderSubTabBar();
    renderMacroBanner();
    renderMarketTab();
    renderRadarTab();
    renderPortfolioTab();
    renderPaperStrip();
    renderBoardKPIs();
    renderCards();
    renderValuationTab();
    renderAgentTab();
    renderLogs();
    renderSyncTab();
  }

  // --- Tabs & Modals ---
  function switchTab(tabId) {
    const normalized = tabId === 'val' ? 'radar' : (tabId || 'market');
    state.activeTab = normalized;
    const hubGroup = getHubGroupForTab(normalized);
    clearResidualOverlays();
    document.querySelectorAll('.tab-pane').forEach((el) => {
      el.classList.toggle('active', el.id === `tab-${normalized}`);
    });
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      if (btn.classList.contains('hub-tab-btn')) {
        const isGroupActive = btn.dataset.hubGroup === hubGroup;
        btn.classList.toggle('active', isGroupActive);
        btn.setAttribute('aria-selected', isGroupActive ? 'true' : 'false');
      } else if (btn.classList.contains('nav-btn') && btn.dataset.hubGroup) {
        const isDirect = btn.dataset.tab === normalized;
        const isGroupActive = btn.dataset.hubGroup === hubGroup && normalized !== 'calc';
        btn.classList.toggle('active', isDirect || isGroupActive);
      } else {
        btn.classList.toggle('active', btn.dataset.tab === normalized);
      }
    });
    renderSubTabBar();
    if (normalized === 'market') renderMarketTab();
    if (normalized === 'radar') renderRadarTab();
    if (normalized === 'portfolio') {
      renderPortfolioTab();
      if (!state.agent.loaded && !state.agent.loading) fetchAgentReports(false);
    }
    if (normalized === 'sector') renderScreenerList();
    if (normalized === 'leaders') renderLeaderTop3Section();
    if (normalized === 'agent') {
      renderAgentTab();
      if (!state.agent.loaded && !state.agent.loading) fetchAgentReports(false);
    }
  }

  function openModal(id) {
    const el = $(id);
    if (el) el.classList.add('open');
  }

  function closeModal(id) {
    const el = $(id);
    if (el) el.classList.remove('open');
  }

  function setFormMode(mode) {
    if ($('fMode')) $('fMode').value = mode;
    if ($('btnModeSwing')) $('btnModeSwing').className = `mode-opt ${mode === 'swing' ? 'active-swing' : ''}`;
    if ($('btnModeHold')) $('btnModeHold').className = `mode-opt ${mode === 'hold' ? 'active-hold' : ''}`;
  }

  // --- Target Modal Valuation Reference Panel ---
  function renderModalValuationPanel(valObj) {
    state.modalValuation = valObj || null;
    const badge = $('mvGradeBadge');
    const srimEl = $('mvSrim');
    const perEl = $('mvPer');
    const pbrEl = $('mvPbr');
    const fairEl = $('mvFairMargin');

    const fwdVal = valObj ? num(valObj.forward_fair_value ?? valObj.fair_price, 0) : 0;
    if (!valObj || !fwdVal) {
      if (badge) { badge.textContent = '종목 선택/재무 입력 시 표시'; badge.className = 'pill pill-neutral'; }
      if (srimEl) srimEl.textContent = '-';
      if (perEl) perEl.textContent = '-';
      if (pbrEl) pbrEl.textContent = '-';
      if (fairEl) { fairEl.textContent = '-'; fairEl.className = 'mv-val'; }
      return;
    }

    const curPrice = num($('fCurrentPrice')?.value, num(valObj.price, 0));
    const marginPct = curPrice > 0 ? Number((((fwdVal / curPrice) - 1) * 100).toFixed(1)) : num(valObj.forward_upside_pct ?? valObj.upside_pct, 0);
    const grade = ((valObj.forward_eps ?? valObj.eps) !== undefined && (valObj.forward_eps ?? valObj.eps) <= 0)
      ? '적자주의'
      : marginPct >= 25
        ? '초저평가'
        : marginPct >= 10
          ? '저평가'
          : marginPct < -10
            ? '고평가경계'
            : '적정구간';

    if (badge) {
      badge.textContent = `${grade} · 선행여력 ${fmtPct(marginPct, 1)}${valObj.revision_trend ? ` · ${valObj.revision_trend}` : ''}`;
      badge.className = `pill ${marginPct >= 10 ? 'pill-up' : marginPct >= -10 ? 'pill-neutral' : 'pill-down'}`;
    }
    const mvSrimVal = valObj.forward_srim_price ?? valObj.srim_price;
    const mvPerVal = valObj.forward_per_price ?? valObj.per_price;
    const mvPbrVal = valObj.forward_pbr_price ?? valObj.pbr_price;
    if (srimEl) srimEl.textContent = mvSrimVal ? fmtKRW(mvSrimVal) : 'N/A';
    if (perEl) perEl.textContent = mvPerVal ? fmtKRW(mvPerVal) : '적자/N/A';
    if (pbrEl) pbrEl.textContent = mvPbrVal ? fmtKRW(mvPbrVal) : 'N/A';
    if (fairEl) {
      fairEl.textContent = `${fmtKRW(fwdVal)}`;
      fairEl.className = `mv-val ${marginPct >= 10 ? 'ok' : marginPct >= -10 ? 'muted-txt' : 'neg'}`;
    }

    // 인라인 재무 입력 필드에도 값이 있으면 동기화
    if (valObj.eps !== undefined && $('mvEpsInp')) $('mvEpsInp').value = valObj.eps;
    if (valObj.bps !== undefined && $('mvBpsInp')) $('mvBpsInp').value = valObj.bps;
    if (valObj.roe !== undefined && $('mvRoeInp')) $('mvRoeInp').value = valObj.roe;
    if (valObj.target_per !== undefined && $('mvTargetPerInp')) $('mvTargetPerInp').value = valObj.target_per;
  }

  function syncModalValuationByTicker() {
    const ticker = $('fTicker')?.value || '';
    const hit = findValuationByTicker(ticker);
    if (hit) {
      renderModalValuationPanel(hit);
    } else if (state.modalValuation && !state.modalValuation._manualInline) {
      renderModalValuationPanel(null);
    }
  }

  function runModalInlineValuationCalc() {
    const cur = num($('fCurrentPrice')?.value, num($('fBasePrice')?.value, 0));
    const eps = num($('mvEpsInp')?.value, 0);
    const bps = num($('mvBpsInp')?.value, 0);
    const roeRaw = $('mvRoeInp')?.value;
    const roePct = roeRaw !== '' && Number.isFinite(Number(roeRaw)) ? Number(roeRaw) : NaN;
    const targetPer = num($('mvTargetPerInp')?.value, 12);
    const reqPct = num($('mvReqInp')?.value, 8.5);

    if (cur <= 0 || (!eps && !bps)) {
      showToast('현재가와 EPS 또는 BPS를 입력해 주세요.');
      return;
    }

    const calc = ValEngine.computeForwardValuation(
      { price: cur, eps, bps, forward_roe: Number.isFinite(roePct) ? roePct : undefined },
      { targetPer, reqPct, oneOffDefense: true }
    );
    renderModalValuationPanel({
      _manualInline: true,
      price: cur,
      eps,
      bps,
      roe: calc.forward_roe,
      target_per: targetPer,
      ...calc
    });
    showToast(`선행 적정주가 ${fmtKRW(calc.forward_fair_value)} (선행여력 ${fmtPct(calc.forward_upside_pct, 1)})`);
  }

  function updateModalLivePreview() {
    const cur = num($('fCurrentPrice')?.value);
    const pred = num($('fPredicted20d')?.value);
    const buy = num($('fTargetBuy')?.value);
    const sl = num($('fStopLoss')?.value);
    const tp = num($('fTakeProfit')?.value);

    const upEl = $('lpUpside');
    if (upEl) {
      if (cur > 0 && pred > 0) {
        const pct = ((pred - cur) / cur) * 100;
        upEl.textContent = fmtPct(pct, 1);
        upEl.className = `lp-val ${pct >= 0 ? 'ok' : 'neg'}`;
      } else {
        upEl.textContent = '-';
        upEl.className = 'lp-val';
      }
    }

    const sbEl = $('lpStopBuffer');
    if (sbEl) {
      if (cur > 0 && sl > 0) {
        const pct = ((cur - sl) / cur) * 100;
        sbEl.textContent = pct <= 0 ? '손절 이탈' : fmtPct(pct, 1);
        sbEl.className = `lp-val ${pct <= 0 ? 'pos' : pct < 3.5 ? 'warn-txt' : 'ok'}`;
      } else {
        sbEl.textContent = '-';
        sbEl.className = 'lp-val';
      }
    }

    const rrEl = $('lpRR');
    if (rrEl) {
      if (buy > 0 && sl > 0 && tp > 0 && buy > sl && tp > buy) {
        const rr = (tp - buy) / (buy - sl);
        rrEl.textContent = `1 : ${rr.toFixed(2)}`;
        rrEl.className = `lp-val ${rr >= 2 ? 'ok' : rr >= 1.2 ? 'warn-txt' : 'pos'}`;
      } else {
        rrEl.textContent = '-';
        rrEl.className = 'lp-val';
      }
    }

    if (state.modalValuation && state.modalValuation.fair_price) {
      renderModalValuationPanel(state.modalValuation);
    }
  }

  function refreshModalMacroGuards() {
    const sig = normalizeMacroSignal(state.macro.signal);
    const meta = SIGNAL_META[sig] || SIGNAL_META.BLOCK;

    const filterChk = $('fMarketFilterOk');
    if (filterChk) filterChk.checked = meta.filterOk;

    const filterLbl = $('fMarketFilterLabel');
    if (filterLbl) {
      filterLbl.textContent = `매크로 필터 자동 판정 (market_filter_ok) — ${sig} (${meta.label}) → ${meta.filterOk ? '통과(true)' : '차단(false)'}`;
    }

    const reduceBox = $('fReduceWarnBox');
    const reduceText = $('fReduceWarnText');
    if (reduceBox && reduceText) {
      if (sig === 'REDUCE') {
        const w = Math.min(100, Math.max(1, num($('fMaxWeight')?.value, 15)));
        const recW = Math.round(w * 0.5 * 10) / 10;
        reduceBox.style.display = 'block';
        reduceText.innerHTML = `⚠️ <strong>비중 축소(REDUCE) 권고:</strong> 최대 비중 ${w}% → 50% 축소 권고 <strong>${recW}%</strong> 이하 분할 접근을 권장합니다.`;
      } else {
        reduceBox.style.display = 'none';
      }
    }

    const blockBox = $('fBlockOverrideBox');
    const blockChk = $('fBlockOverrideCheck');
    if (blockBox) {
      const editIdx = Number($('fEditIndex')?.value);
      const prev = editIdx >= 0 ? state.targets[editIdx] : null;
      const nextStatus = $('fStatus')?.value || 'WATCH';
      const isNewEntry = nextStatus === 'HOLDING' && (!prev || prev.status !== 'HOLDING');
      if (sig === 'BLOCK' && isNewEntry) {
        blockBox.style.display = 'block';
      } else {
        blockBox.style.display = 'none';
        if (blockChk) blockChk.checked = false;
      }
    }
  }

  function openTargetModal(editIdx = -1) {
    if ($('fEditIndex')) $('fEditIndex').value = String(editIdx);
    if ($('fPresetSelect')) $('fPresetSelect').value = '';
    if ($('modalInlineCalcBox')) $('modalInlineCalcBox').style.display = 'none';
    if ($('fBlockOverrideCheck')) $('fBlockOverrideCheck').checked = false;

    if (editIdx >= 0 && state.targets[editIdx]) {
      const t = state.targets[editIdx];
      $('targetModalTitle').textContent = `${t.name} (${t.ticker}) 수정`;
      setFormMode(t.mode);
      $('fTicker').value = t.ticker;
      $('fName').value = t.name;
      $('fBasePrice').value = t.base_price;
      $('fCurrentPrice').value = t.current_price;
      $('fPredicted20d').value = t.predicted_price_20d;
      $('fTargetBuy').value = t.target_buy_price;
      $('fStopLoss').value = t.stop_loss_price;
      $('fTakeProfit').value = t.take_profit_price;
      $('fMaxWeight').value = t.max_weight_pct;
      $('fStatus').value = t.status;
      $('fMomentum').value = t.momentum_score;
      $('fEarnings').value = t.earnings_score;
      if ($('fOrderQtyMode')) $('fOrderQtyMode').value = t.order_qty_mode === 'krw' ? 'krw' : 'pct';
      if ($('fSplitCount')) $('fSplitCount').value = Math.max(1, Math.round(num(t.split_count, 1)));
      $('fMemo').value = t.memo;
      renderModalValuationPanel(findValuationByTicker(t.ticker));
    } else {
      $('targetModalTitle').textContent = '새 추적 종목 추가';
      $('targetForm')?.reset();
      setFormMode('swing');
      $('fMaxWeight').value = 15;
      $('fMomentum').value = 75;
      $('fEarnings').value = 75;
      $('fStatus').value = 'WATCH';
      if ($('fOrderQtyMode')) $('fOrderQtyMode').value = 'pct';
      if ($('fSplitCount')) $('fSplitCount').value = 1;
      renderModalValuationPanel(null);
    }

    refreshModalMacroGuards();
    updateModalLivePreview();
    openModal('targetModal');
  }

  function enrollValuationDirectlyToBoard(valStock) {
    if (!valStock) return;
    const ticker = ValEngine.padTicker(valStock.ticker || '');
    const existingIdx = ticker
      ? state.targets.findIndex((t) => ValEngine.padTicker(t.ticker) === ticker)
      : -1;
    const sig = normalizeMacroSignal(state.macro.signal);
    const filterOk = SIGNAL_META[sig]?.filterOk ?? false;
    const nowIso = new Date().toISOString();

    if (existingIdx >= 0) {
      const existing = state.targets[existingIdx];
      const suggested = ValEngine.suggestTargetFromValuation(valStock, existing.mode);
      existing.current_price = suggested.current_price;
      existing.predicted_price_20d = suggested.predicted_price_20d;
      existing.earnings_score = suggested.earnings_score;
      existing.market_filter_ok = filterOk;
      existing.macro_signal = sig;
      existing.updated_at = nowIso;
      saveTargets();
      renderAll();
      showToast(`${existing.name} 최신 시세·적정가(${fmtKRW(valStock.fair_price)})를 추적 보드에 반영했습니다.`);
      return;
    }

    const suggested = ValEngine.suggestTargetFromValuation(valStock, 'hold');
    const newTarget = normalizeTarget({
      ...suggested,
      market_filter_ok: filterOk,
      macro_signal: sig,
      order_qty_mode: 'pct',
      split_count: 1,
      status: 'WATCH',
      created_at: nowIso,
      updated_at: nowIso
    }, sig);
    state.targets.unshift(newTarget);
    saveTargets();
    renderAll();
    showToast(`${newTarget.name} (${newTarget.ticker}) 추적 보드에 표준 JSON으로 편입 완료!`);
  }

  function openTargetModalWithValuation(valStock) {
    const ticker = ValEngine.padTicker(valStock.ticker || '');
    const existingIdx = ticker
      ? state.targets.findIndex((t) => ValEngine.padTicker(t.ticker) === ticker)
      : -1;

    openTargetModal(existingIdx);

    const mode = existingIdx >= 0 ? state.targets[existingIdx].mode : 'hold';
    const suggested = ValEngine.suggestTargetFromValuation(valStock, mode);

    if (existingIdx < 0) {
      setFormMode(suggested.mode);
      $('fTicker').value = suggested.ticker;
      $('fName').value = suggested.name;
      $('fBasePrice').value = suggested.base_price;
      $('fCurrentPrice').value = suggested.current_price;
      $('fPredicted20d').value = suggested.predicted_price_20d;
      $('fTargetBuy').value = suggested.target_buy_price;
      $('fStopLoss').value = suggested.stop_loss_price;
      $('fTakeProfit').value = suggested.take_profit_price;
      $('fMaxWeight').value = suggested.max_weight_pct;
      $('fMomentum').value = suggested.momentum_score;
      $('fEarnings').value = suggested.earnings_score;
      $('fMemo').value = suggested.memo;
    } else {
      $('fCurrentPrice').value = valStock.price || $('fCurrentPrice').value;
    }

    renderModalValuationPanel(valStock);
    updateModalLivePreview();
    switchTab('board');
  }

  function openPaperEntryModal(idx) {
    const t = state.targets[idx];
    if (!t) return;
    const sig = normalizeMacroSignal(state.macro.signal);
    $('peTargetIndex').value = String(idx);
    $('paperEntryTitle').textContent = `${t.name} (${t.ticker}) 가상 진입`;
    $('pePrice').value = t.current_price;

    const mult = SIGNAL_META[sig]?.weightMultiplier ?? 1;
    const recWeight = mult > 0 ? Math.max(1, Math.round(t.max_weight_pct * mult)) : t.max_weight_pct;
    $('peWeight').value = recWeight;

    const warnEl = $('peMacroWarning');
    const overrideWrap = $('peOverrideWrap');
    const overrideCheck = $('peOverrideCheck');
    const submitBtn = $('btnPaperEntrySubmit');

    if (overrideCheck) overrideCheck.checked = false;

    if (sig === 'BLOCK') {
      if (warnEl) {
        warnEl.className = 'macro-warn-note';
        warnEl.style.display = 'block';
        warnEl.textContent = '🚫 매크로 브레이크(BLOCK) 작동 중: 현재 시장 신호등이 [신규 매수 보류] 상태입니다. 기본값은 신규 진입 차단이며, 아래 수동 오버라이드 체크 시에만 강제 가상 진입을 허용합니다.';
      }
      if (overrideWrap) overrideWrap.style.display = 'block';
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'BLOCK 차단됨 (오버라이드 체크 필요)';
      }
    } else if (sig === 'REDUCE') {
      if (warnEl) {
        warnEl.className = 'macro-reduce-note';
        warnEl.style.display = 'block';
        warnEl.textContent = `⚠️ 비중 축소(REDUCE) 구간: 최대 비중 ${t.max_weight_pct}%의 50%인 ${recWeight}%가 권고 비중으로 자동 제안되었습니다.`;
      }
      if (overrideWrap) overrideWrap.style.display = 'none';
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = '가상 매수 체결 (HOLDING)';
      }
    } else {
      if (warnEl) warnEl.style.display = 'none';
      if (overrideWrap) overrideWrap.style.display = 'none';
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = '가상 매수 체결 (HOLDING)';
      }
    }
    openModal('paperEntryModal');
  }

  function updatePaperExitPreview() {
    const idx = Number($('pxTargetIndex')?.value);
    const t = state.targets[idx];
    if (!t) return;
    const entry = t.paper_entry_price || t.target_buy_price;
    const exit = num($('pxPrice')?.value);
    const weight = t.paper_weight_pct || t.max_weight_pct;

    if ($('pxEntryDisp')) $('pxEntryDisp').textContent = fmtKRW(entry);
    if (exit > 0 && entry > 0) {
      const ret = ((exit - entry) / entry) * 100;
      const won = Math.round(PAPER_SEED_KRW * (weight / 100) * (ret / 100));
      const retEl = $('pxRetDisp');
      if (retEl) {
        retEl.textContent = fmtPct(ret, 2);
        retEl.className = `lp-val ${ret >= 0 ? 'pos' : 'neg'}`;
      }
      const wonEl = $('pxWonDisp');
      if (wonEl) {
        wonEl.textContent = `${won >= 0 ? '+' : ''}${won.toLocaleString('ko-KR')}원`;
        wonEl.className = `lp-val ${won >= 0 ? 'pos' : 'neg'}`;
      }
    }
  }

  function openPaperExitModal(idx) {
    const t = state.targets[idx];
    if (!t) return;
    $('pxTargetIndex').value = String(idx);
    $('paperExitTitle').textContent = `${t.name} (${t.ticker}) 가상 청산 · 복기`;
    $('pxPrice').value = t.current_price;

    if (t.current_price >= t.take_profit_price) {
      $('pxReason').value = 'TAKE_PROFIT';
    } else if (t.current_price <= t.stop_loss_price) {
      $('pxReason').value = 'STOP_LOSS';
    } else {
      $('pxReason').value = 'SCENARIO_END';
    }
    $('pxReviewMemo').value = '';
    updatePaperExitPreview();
    openModal('paperExitModal');
  }

  // --- Actions ---
  function handleApplyQuickPrice(idx) {
    const t = state.targets[idx];
    const inp = document.querySelector(`[data-qp-idx="${idx}"]`);
    if (!t || !inp) return;
    const newPrice = num(inp.value);
    if (newPrice <= 0) {
      showToast('올바른 가격을 입력해 주세요.');
      return;
    }

    t.current_price = newPrice;
    t.updated_at = new Date().toISOString();
    t.macro_signal = normalizeMacroSignal(state.macro.signal);
    let extraMsg = '';

    if (newPrice <= t.stop_loss_price && (t.status === 'HOLDING' || t.status === 'READY')) {
      t.status = 'STOP';
      extraMsg = ' · 손절가 이탈 → STOP 전환';
    } else if (newPrice <= t.target_buy_price && newPrice > t.stop_loss_price && t.status === 'WATCH') {
      t.status = 'READY';
      extraMsg = ' · 목표 진입가 도달 → READY 전환';
    } else if (newPrice >= t.take_profit_price && t.status === 'HOLDING') {
      extraMsg = ' · 익절 목표가 도달!';
    }

    saveTargets();
    renderAll();
    showToast(`${t.name} 현재가 ${fmtKRW(newPrice)} 반영${extraMsg}`);
  }

  function downloadJsonExport() {
    const payload = buildExportPayload();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    a.href = url;
    a.download = `track_radar_export_${dateTag}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('표준 JSON 파일 다운로드 완료');
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(okMsg);
    }
  }

  function showImportStatus(kind, html) {
    const box = $('jsonImportStatusBox');
    if (!box) return;
    box.className = `import-status-box ${kind}`;
    box.innerHTML = html;
    box.style.display = 'block';
  }

  function validateAndMigrateImportPayload(rawText) {
    const errors = [];
    const warnings = [];
    const defaultedFieldsSet = new Set();
    let defaultedCount = 0;
    let migratedLegacyCount = 0;

    if (typeof rawText !== 'string' || !rawText.trim()) {
      return { ok: false, errors: ['JSON 텍스트가 비어 있습니다.'], warnings: [], targets: [], logs: null, defaultedFields: [], defaultedCount: 0, migratedLegacyCount: 0 };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      return { ok: false, errors: [`JSON 구문 오류: ${err.message}`], warnings: [], targets: [], logs: null, defaultedFields: [], defaultedCount: 0, migratedLegacyCount: 0 };
    }

    let rawTargets = null;
    let importedLogs = null;
    let fallbackMacroSig = normalizeMacroSignal(state.macro.signal);

    if (Array.isArray(parsed)) {
      rawTargets = parsed;
    } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (!Array.isArray(parsed.targets)) {
        errors.push('최상위 객체에는 targets 배열 필드가 필요합니다.');
      } else {
        rawTargets = parsed.targets;
      }
      if (parsed.macro_brake && parsed.macro_brake.signal !== undefined) {
        const rawBrake = String(parsed.macro_brake.signal).trim().toUpperCase();
        if (['ALLOW', 'REDUCE', 'BLOCK', 'HOLD_OFF'].includes(rawBrake)) {
          fallbackMacroSig = normalizeMacroSignal(rawBrake, fallbackMacroSig);
          if (rawBrake === 'HOLD_OFF') {
            migratedLegacyCount += 1;
            warnings.push('macro_brake.signal "HOLD_OFF" → "BLOCK" 자동 마이그레이션');
          }
        } else {
          errors.push(`macro_brake.signal 값이 올바르지 않습니다: "${parsed.macro_brake.signal}" (ALLOW|REDUCE|BLOCK)`);
        }
      }
      if (parsed.review_logs !== undefined) {
        if (!Array.isArray(parsed.review_logs)) {
          errors.push('review_logs 필드는 배열이어야 합니다.');
        } else {
          importedLogs = parsed.review_logs;
        }
      }
    } else {
      errors.push('최상위 JSON은 타깃 배열([...]) 또는 {"targets": [...]} 객체여야 합니다.');
    }

    if (errors.length) {
      return { ok: false, errors, warnings, targets: [], logs: null, defaultedFields: [], defaultedCount: 0, migratedLegacyCount };
    }

    if (!rawTargets || !rawTargets.length) {
      return { ok: false, errors: ['불러올 targets 배열이 비어 있습니다.'], warnings, targets: [], logs: null, defaultedFields: [], defaultedCount: 0, migratedLegacyCount };
    }

    const validModes = ['swing', 'hold'];
    const validStatuses = ['WATCH', 'READY', 'HOLDING', 'STOP', 'DONE'];
    const validQtyModes = ['pct', 'krw'];
    const validSignals = ['ALLOW', 'REDUCE', 'BLOCK', 'HOLD_OFF'];
    const priceFields = ['base_price', 'current_price', 'predicted_price_20d', 'target_buy_price', 'stop_loss_price', 'take_profit_price'];
    const cleaned = [];

    rawTargets.forEach((row, idx) => {
      const prefix = `targets[${idx}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(`${prefix}: 객체(Object) 형식이 아닙니다.`);
        return;
      }

      const tickerRaw = row.ticker === undefined || row.ticker === null ? '' : String(row.ticker).trim();
      const nameRaw = row.name === undefined || row.name === null ? '' : String(row.name).trim();
      if (!tickerRaw) errors.push(`${prefix}.ticker: 종목코드가 비어 있습니다.`);
      if (!nameRaw) errors.push(`${prefix}.name: 종목명이 비어 있습니다.`);

      if (row.mode !== undefined && !validModes.includes(row.mode)) {
        errors.push(`${prefix}.mode: "${row.mode}" 허용 불가 (swing | hold)`);
      }
      if (row.status !== undefined && !validStatuses.includes(row.status)) {
        errors.push(`${prefix}.status: "${row.status}" 허용 불가 (WATCH|READY|HOLDING|STOP|DONE)`);
      }
      if (row.order_qty_mode !== undefined && !validQtyModes.includes(row.order_qty_mode)) {
        errors.push(`${prefix}.order_qty_mode: "${row.order_qty_mode}" 허용 불가 (pct | krw)`);
      }
      if (row.macro_signal !== undefined) {
        const up = String(row.macro_signal).trim().toUpperCase();
        if (!validSignals.includes(up)) {
          errors.push(`${prefix}.macro_signal: "${row.macro_signal}" 허용 불가 (ALLOW|REDUCE|BLOCK)`);
        } else if (up === 'HOLD_OFF') {
          migratedLegacyCount += 1;
        }
      }
      if (row.market_filter_ok !== undefined && typeof row.market_filter_ok !== 'boolean') {
        errors.push(`${prefix}.market_filter_ok: boolean(true/false) 타입이어야 합니다.`);
      }

      priceFields.forEach((pf) => {
        if (row[pf] !== undefined && row[pf] !== null && row[pf] !== '') {
          const v = Number(row[pf]);
          if (typeof row[pf] === 'boolean' || !Number.isFinite(v) || v <= 0) {
            errors.push(`${prefix}.${pf}: 0보다 큰 숫자여야 합니다 (입력값: ${JSON.stringify(row[pf])})`);
          }
        }
      });

      if (row.max_weight_pct !== undefined && row.max_weight_pct !== null && row.max_weight_pct !== '') {
        const v = Number(row.max_weight_pct);
        if (typeof row.max_weight_pct === 'boolean' || !Number.isFinite(v) || v < 1 || v > 100) {
          errors.push(`${prefix}.max_weight_pct: 1~100 사이 숫자여야 합니다.`);
        }
      }

      ['momentum_score', 'earnings_score'].forEach((sf) => {
        if (row[sf] !== undefined && row[sf] !== null && row[sf] !== '') {
          const v = Number(row[sf]);
          if (typeof row[sf] === 'boolean' || !Number.isFinite(v) || v < 0 || v > 100) {
            errors.push(`${prefix}.${sf}: 0~100 사이 숫자여야 합니다.`);
          }
        }
      });

      if (row.split_count !== undefined && row.split_count !== null && row.split_count !== '') {
        const v = Number(row.split_count);
        if (typeof row.split_count === 'boolean' || !Number.isInteger(v) || v < 1 || v > 20) {
          errors.push(`${prefix}.split_count: 1~20 사이 정수여야 합니다 (입력값: ${JSON.stringify(row.split_count)})`);
        }
      }

      STANDARD_TARGET_FIELDS.forEach((field) => {
        if (row[field] === undefined || row[field] === null || row[field] === '') {
          if (field !== 'memo') {
            defaultedFieldsSet.add(field);
            defaultedCount += 1;
          }
        }
      });

      const normalized = normalizeTarget(row, fallbackMacroSig);
      if (normalized.stop_loss_price >= normalized.take_profit_price) {
        errors.push(`${prefix}: stop_loss_price(${normalized.stop_loss_price})는 take_profit_price(${normalized.take_profit_price})보다 낮아야 합니다.`);
      }
      cleaned.push(normalized);
    });

    if (errors.length) {
      return {
        ok: false,
        errors,
        warnings,
        targets: [],
        logs: null,
        defaultedFields: Array.from(defaultedFieldsSet),
        defaultedCount,
        migratedLegacyCount
      };
    }

    return {
      ok: true,
      errors: [],
      warnings,
      targets: cleaned,
      logs: importedLogs,
      defaultedFields: Array.from(defaultedFieldsSet),
      defaultedCount,
      migratedLegacyCount
    };
  }

  function importJsonString(rawText) {
    const result = validateAndMigrateImportPayload(rawText);
    if (!result.ok) {
      const previewErrs = result.errors.slice(0, 6).map((e) => `<li>${escapeHtml(e)}</li>`).join('');
      const more = result.errors.length > 6 ? `<li>… 외 ${result.errors.length - 6}건</li>` : '';
      showImportStatus(
        'err',
        `<strong>❌ JSON 스키마 검증 실패 (기존 데이터 유지됨)</strong><ul style="margin:6px 0 0 16px; padding:0;">${previewErrs}${more}</ul>`
      );
      showToast(`JSON 오류: ${result.errors[0]}`);
      return false;
    }

    state.targets = result.targets;
    syncTargetMarketFilters(state.macro.signal);
    saveTargets();
    if (result.logs) {
      state.logs = result.logs;
      saveLogs();
    }
    renderAll();

    const notes = [];
    if (result.defaultedFields.length) {
      notes.push(`누락 필드 기본값 자동 보정(${result.defaultedFields.join(', ')})`);
    }
    if (result.migratedLegacyCount > 0) {
      notes.push(`구버전 HOLD_OFF → BLOCK ${result.migratedLegacyCount}건 변환`);
    }
    const statusKind = notes.length ? 'warn' : 'ok';
    const noteHtml = notes.length ? `<div style="margin-top:4px;">• ${escapeHtml(notes.join(' / '))}</div>` : '';
    showImportStatus(
      statusKind,
      `<strong>✅ JSON 불러오기 완료 (${result.targets.length}종목 · 20필드 표준화 · 매크로 ${state.macro.signal} 동기화)</strong>${noteHtml}`
    );
    showToast(`JSON 불러오기 완료 (${result.targets.length}종목 반영)`);
    return true;
  }

  function runRoundTripValidationTest() {
    const exported = buildExportPayload();
    const raw = JSON.stringify(exported, null, 2);
    const check = validateAndMigrateImportPayload(raw);

    if (!check.ok) {
      showImportStatus('err', `<strong>❌ 왕복 검증 실패</strong><div>${escapeHtml(check.errors.join(' / '))}</div>`);
      showToast('JSON 왕복 검증 실패');
      return false;
    }

    const reExported = check.targets.map(toStandardExportTarget);
    const schemaErrors = [];
    reExported.forEach((item, i) => {
      const keys = Object.keys(item);
      const missing = STANDARD_TARGET_FIELDS.filter((k) => !keys.includes(k));
      if (missing.length || keys.length !== STANDARD_TARGET_FIELDS.length) {
        schemaErrors.push(`targets[${i}] 필드 불일치 (누락: ${missing.join(', ') || '없음'}, 개수: ${keys.length})`);
      }
    });

    const exactMatch = JSON.stringify(exported.targets) === JSON.stringify(reExported);
    if (!exactMatch) {
      schemaErrors.push('직렬화 → 역직렬화 → 재직렬화 결과에 차이가 발생했습니다.');
    }

    if (schemaErrors.length) {
      showImportStatus('err', `<strong>❌ 왕복 스키마 불일치</strong><div>${escapeHtml(schemaErrors.join(' / '))}</div>`);
      showToast('JSON 왕복 스키마 불일치');
      return false;
    }

    showImportStatus(
      'ok',
      `<strong>✅ JSON 내보내기 ↔ 불러오기 왕복 검증 통과</strong><div style="margin-top:4px;">스키마 <code>${escapeHtml(exported.schema_version)}</code> · ${reExported.length}종목 × ${STANDARD_TARGET_FIELDS.length}필드 100% 일치 · 매크로 <code>${escapeHtml(exported.macro_brake.signal)}</code> · 크기 ${raw.length.toLocaleString('ko-KR')}자</div>`
    );
    showToast(`JSON 왕복 검증 통과 (${reExported.length}종목 × 20필드)`);
    return true;
  }

  let lastQuickCalcQuery = '';

  function populateUniverseAutocomplete() {
    const dl = $('krxUniverseDatalist');
    const badge = $('universeCountBadge');
    const uni = state.valuation.universeIndex;
    const totalCnt = Math.max(num(uni?.total_count, 0), (uni?.stocks || []).length);
    if (badge) {
      badge.textContent = totalCnt > 0 ? `전종목 ${totalCnt.toLocaleString('ko-KR')}` : 'AI 자동 채움';
    }
    if (dl) {
      // 대용량(2,000+ 종목) 인덱스 로드 시 초기 렌더 블로킹 방지를 위해 다음 틱에 상위 200건만 datalist 반영
      // 실제 검색·초성·코드·부분일치는 커스텀 0ms 드롭다운(searchUniverseIndex)이 전 종목 대상으로 처리
      setTimeout(() => {
        const topList = typeof ValEngine.searchUniverseIndex === 'function'
          ? ValEngine.searchUniverseIndex('', 200)
          : (uni?.stocks || []).slice(0, 200);
        if (!topList.length) return;
        dl.innerHTML = topList.map((s) =>
          `<option value="${escapeHtml(s.name)}">${escapeHtml(s.ticker)} · ${escapeHtml(s.market || 'KRX')}</option>`
        ).join('');
      }, 0);
    }
  }

  function hideCalcAutocomplete() {
    const listEl = $('calcAutoCompleteList');
    if (listEl) listEl.style.display = 'none';
  }

  function renderCalcAutocomplete(rawQuery) {
    const listEl = $('calcAutoCompleteList');
    if (!listEl || typeof ValEngine.searchUniverseIndex !== 'function') return;
    const q = String(rawQuery || '').trim();
    if (!q) {
      hideCalcAutocomplete();
      return;
    }
    const matches = ValEngine.searchUniverseIndex(q, 8);
    if (!matches.length) {
      hideCalcAutocomplete();
      return;
    }
    listEl.innerHTML = matches.map((m) => `
      <button type="button" class="ac-item" data-ac-name="${escapeHtml(m.name)}" data-ac-ticker="${escapeHtml(m.ticker)}" role="option">
        <span class="ac-item-left">
          <span class="ac-item-name">${escapeHtml(m.name)}</span>
          <span class="ac-item-meta num">${escapeHtml(m.ticker)} · ${escapeHtml(m.market || 'KRX')}</span>
        </span>
        <span class="ac-item-right num">
          ${m.price > 0 ? `<span>${fmtKRW(m.price)}</span>` : ''}
        </span>
      </button>
    `).join('');
    listEl.style.display = 'block';
  }

  function clearQuickCalcAutoFields() {
    ['cPrice', 'cBps', 'cEps', 'cRoe', 'cTargetPer', 'cForwardEps', 'cForwardTargetPer', 'cBacklogMcap'].forEach((id) => {
      const el = $(id);
      if (el) {
        el.value = '';
        if (el.dataset) delete el.dataset.autoVal;
      }
    });
  }

  async function autoResolveQuickCalcInput(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return null;

    if (q !== lastQuickCalcQuery) {
      clearQuickCalcAutoFields();
    }

    // 1) KNOWN_STOCKS / 코드 / 초성 / 전종목 인덱스 매칭
    let resolved = await ValEngine.resolveTickerByName(q);
    if (!resolved && typeof ValEngine.searchUniverseIndex === 'function') {
      const topMatch = ValEngine.searchUniverseIndex(q, 1)[0];
      if (topMatch) {
        resolved = {
          name: topMatch.name,
          ticker: topMatch.ticker,
          market: topMatch.market,
          sector: topMatch.sector,
          aiPer: 13.5,
          resolvedFrom: 'universe_search'
        };
      }
    }
    const digits = q.replace(/[^0-9]/g, '');
    if (!resolved && digits.length === 6) {
      resolved = { name: q, ticker: digits, sector: '반도체', aiPer: 13.0 };
    }

    const ticker = resolved ? ValEngine.padTicker(resolved.ticker) : '';
    const qLower = q.toLowerCase();

    // 2) consensus_cache + krx_universe_index 로드 보장 후 [consensus_cache → valuation_data → krx_universe_index → BUILTIN] 순서 탐색
    await Promise.all([
      typeof ValEngine.loadConsensusCache === 'function' ? ValEngine.loadConsensusCache(false) : Promise.resolve(),
      typeof ValEngine.loadUniverseIndex === 'function' ? ValEngine.loadUniverseIndex(false) : Promise.resolve()
    ]);
    const cnsCacheHit = typeof ValEngine.getConsensusCacheEntry === 'function'
      ? ValEngine.getConsensusCacheEntry(ticker || q)
      : null;
    const uniHit = typeof ValEngine.getUniverseIndexEntry === 'function'
      ? ValEngine.getUniverseIndexEntry(ticker || q)
      : null;

    const findHit = () => {
      const pools = [
        cnsCacheHit ? [cnsCacheHit] : [],
        state.valuation.snapshotStocks || [],
        state.valuation.cards || [],
        uniHit ? [uniHit] : [],
        state.valuation.leaderTop3?.all_candidates || [],
        Object.values(ValEngine.BUILTIN_DRIVER_PROFILES || {}),
        ValEngine.BUILTIN_SNAPSHOT_STOCKS || []
      ];
      for (const arr of pools) {
        const hit = arr.find((s) =>
          (ticker && ValEngine.padTicker(s.ticker) === ticker)
          || String(s.name || '').toLowerCase() === qLower
          || String(s.name || '').toLowerCase().includes(qLower)
        );
        if (hit) return hit;
      }
      return null;
    };

    const baseHit = findHit();
    // consensus_cache.json에 27E/28E 추정치가 있으면 스냅샷/라이브 26E보다 27E/28E 컨센서스 필드를 우선 주입
    const cnsPicked = (cnsCacheHit?.estimates && typeof ValEngine.pickPreferredForwardEstimate === 'function')
      ? ValEngine.pickPreferredForwardEstimate(cnsCacheHit.estimates, baseHit?.price || cnsCacheHit.price)
      : null;
    const hasCache27or28 = Boolean(cnsPicked && (cnsPicked.year === '2027E' || cnsPicked.year === '2028E') && cnsPicked.forward_eps > 0);
    const snapHit = (baseHit && cnsCacheHit && hasCache27or28 && baseHit !== cnsCacheHit)
      ? {
          ...baseHit,
          market: baseHit.market || uniHit?.market || cnsCacheHit.market,
          estimates: cnsCacheHit.estimates,
          forward_estimate_year: cnsPicked.year,
          forward_eps: cnsPicked.forward_eps,
          forward_per: cnsPicked.forward_per ?? cnsCacheHit.forward_per,
          forward_roe: cnsPicked.forward_roe ?? cnsCacheHit.forward_roe,
          consensus_eps_growth_2y: cnsCacheHit.consensus_eps_growth_2y ?? baseHit.consensus_eps_growth_2y,
          revision_trend: cnsCacheHit.revision_trend ?? baseHit.revision_trend,
          target_per: baseHit.target_per || cnsCacheHit.target_per,
          _fromConsensusCache: true
        }
      : (baseHit || cnsCacheHit || uniHit);
    const finalTicker = ticker || (snapHit ? ValEngine.padTicker(snapHit.ticker) : '');
    const finalName = resolved?.name || snapHit?.name || q;
    const finalSector = snapHit?.sector || resolved?.sector || '반도체';
    const macroSig = normalizeMacroSignal(state.macro.signal);

    // 3) 네이버 실시간 보조 조회 시도 (CORS/오프라인 실패 시 캐시/스냅샷 기준 조회 폴백)
    let evaluated = null;
    if (finalTicker) {
      try {
        evaluated = await ValEngine.fetchLiveNaverStock(
          { ticker: finalTicker, name: finalName, sector: finalSector, target_per: 'auto' },
          snapHit,
          macroSig
        );
      } catch {}
    }
    if (!evaluated && snapHit) {
      evaluated = ValEngine.evaluateStockRecord(
        { ticker: finalTicker, name: finalName, sector: finalSector, target_per: 'auto' },
        snapHit,
        ValEngine.DEFAULT_REQ_RETURN_PCT,
        macroSig
      );
    }

    lastQuickCalcQuery = q;
    if (!evaluated) {
      const isCorsBlocked = !snapHit;
      return {
        ticker: finalTicker,
        name: finalName,
        price: 0,
        data_status: isCorsBlocked ? 'CACHE_FALLBACK' : 'UNCONFIRMED',
        insufficient_data: true,
        insufficient_reason: isCorsBlocked ? '캐시/스냅샷 기준 조회' : UNCONFIRMED_STOCK_MSG,
        evaluated: null
      };
    }

    // 상세 수동 입력 필드에 자동 조회 결과 채움 (27E/28E 선행 EPS 우선 자동 채움 + autoVal 구분)
    const preferred27Eps = hasCache27or28 ? cnsPicked.forward_eps : evaluated.forward_eps;
    const preferred27Roe = (hasCache27or28 && cnsPicked.forward_roe !== null)
      ? cnsPicked.forward_roe
      : (evaluated.forward_roe ?? evaluated.forward_roe_1y ?? evaluated.roe ?? '');
    if ($('cPrice') && evaluated.price > 0) $('cPrice').value = evaluated.price;
    if ($('cBps') && evaluated.bps > 0) $('cBps').value = evaluated.bps;
    if ($('cEps') && Number.isFinite(Number(preferred27Eps || evaluated.eps)) && Number(preferred27Eps || evaluated.eps) !== 0) {
      $('cEps').value = preferred27Eps || evaluated.eps;
    }
    if ($('cRoe') && !evaluated.insufficient_data) $('cRoe').value = preferred27Roe;
    if ($('cTargetPer') && evaluated.target_per > 0) $('cTargetPer').value = evaluated.target_per;
    if ($('cForwardEps') && preferred27Eps > 0) {
      $('cForwardEps').value = preferred27Eps;
      if ($('cForwardEps').dataset) $('cForwardEps').dataset.autoVal = String(preferred27Eps);
      $('cForwardEps').placeholder = `캐시 27E/28E: ${Math.round(preferred27Eps).toLocaleString('ko-KR')}`;
    }
    if ($('cForwardTargetPer') && evaluated.target_per > 0) {
      $('cForwardTargetPer').placeholder = `캐시 기준: ${evaluated.target_per}`;
    }
    if ($('cReq') && !$('cReq').value) $('cReq').value = '8.5';
    if ($('cBacklogMcap')) $('cBacklogMcap').value = evaluated.backlog_to_mcap ?? '';
    if ($('cRevisionTrend')) {
      const rUp = String(evaluated.revision_trend || 'FLAT').toUpperCase();
      $('cRevisionTrend').value = (rUp === 'UP' || rUp === 'DOWN') ? rUp : 'FLAT';
    }
    if ($('cSector')) {
      const sk = ValEngine.classifySectorKey(finalName, finalSector);
      $('cSector').value = sk === 'fin' ? '금융' : (sk === 'ind' || sk === 'battery') ? '자동차' : '반도체';
    }
    return {
      ticker: finalTicker,
      name: finalName,
      price: num(evaluated.price, 0),
      data_status: evaluated.data_status || (evaluated.insufficient_data ? 'UNCONFIRMED' : 'OK'),
      insufficient_data: Boolean(evaluated.insufficient_data),
      insufficient_reason: evaluated.insufficient_reason || '',
      evaluated
    };
  }

  async function handleQuickCalcRun() {
    const rawQuery = ($('cName')?.value || '').trim();
    const manualOpen = Boolean($('calcManualFold')?.open);
    const rawFwdEps = parseFloat($('cForwardEps')?.value);
    const rawFwdPer = parseFloat($('cForwardTargetPer')?.value);
    const autoFwdEpsVal = $('cForwardEps')?.dataset?.autoVal || '';
    const autoFwdPerVal = $('cForwardTargetPer')?.dataset?.autoVal || '';
    const hasManualForwardEps = Number.isFinite(rawFwdEps) && rawFwdEps > 0 && String(rawFwdEps) !== autoFwdEpsVal;
    const hasManualForwardPer = Number.isFinite(rawFwdPer) && rawFwdPer > 0 && String(rawFwdPer) !== autoFwdPerVal;
    const isSameQuery = rawQuery === lastQuickCalcQuery;
    const hasManualOverride = isSameQuery && (manualOpen || hasManualForwardEps || hasManualForwardPer);

    let autoHit = null;
    if (rawQuery && (!hasManualOverride || !parseFloat($('cPrice')?.value))) {
      autoHit = await autoResolveQuickCalcInput(rawQuery);
    }
    const cachedRef = rawQuery
      ? (
        (typeof ValEngine.getConsensusCacheEntry === 'function' ? ValEngine.getConsensusCacheEntry(rawQuery) : null)
        || (state.valuation.lastQuickCalc?.name === rawQuery ? state.valuation.lastQuickCalc.calc : null)
      )
      : null;

    const name = autoHit?.name || cachedRef?.name || rawQuery || '직접입력 종목';
    const ticker = autoHit?.ticker || (cachedRef?.ticker ? ValEngine.padTicker(cachedRef.ticker) : '') || (state.valuation.lastQuickCalc?.name === rawQuery ? state.valuation.lastQuickCalc.ticker : '');
    const price = parseFloat($('cPrice')?.value);
    const bps = parseFloat($('cBps')?.value) || 0;
    const eps = parseFloat($('cEps')?.value) || 0;
    const fwdEpsInput = parseFloat($('cForwardEps')?.value);
    const fwdTargetPerInput = parseFloat($('cForwardTargetPer')?.value);
    const useFwdEps = Number.isFinite(fwdEpsInput) && fwdEpsInput > 0 ? fwdEpsInput : null;
    const useFwdPer = Number.isFinite(fwdTargetPerInput) && fwdTargetPerInput > 0 ? fwdTargetPerInput : null;
    const roeRaw = $('cRoe')?.value;
    const roePct = roeRaw !== '' && Number.isFinite(Number(roeRaw)) ? Number(roeRaw) : NaN;
    const targetPer = useFwdPer || parseFloat($('cTargetPer')?.value) || 12;
    const reqPct = parseFloat($('cReq')?.value) || 8.5;
    const biasFactor = parseFloat($('cBiasFactor')?.value) || 1.0;
    const sector = $('cSector')?.value || '반도체';
    const revisionTrend = $('cRevisionTrend')?.value || 'FLAT';
    const backlogRaw = $('cBacklogMcap')?.value;
    const backlogToMcap = backlogRaw !== '' && Number.isFinite(Number(backlogRaw)) && Number(backlogRaw) > 0 ? Number(backlogRaw) : null;
    const oneOffDefense = $('cOneOffDefense') ? $('cOneOffDefense').checked : true;

    // 1) 수동 선행 EPS/PER이 없는 상태에서 미등록·데이터 부족이면 -80% 붕괴 대신 명확한 안내 표시
    const effectiveEps = useFwdEps !== null ? useFwdEps : eps;
    const isAutoFilledOnly = Boolean(autoHit?.evaluated && !autoHit.insufficient_data && !hasManualOverride);
    const hasManualConsensus = hasManualForwardEps || hasManualForwardPer || (!autoHit?.evaluated && (useFwdEps !== null || useFwdPer !== null));
    if (
      (autoHit?.insufficient_data && !hasManualConsensus)
      || (!Number.isFinite(price) || price <= 0)
      || (effectiveEps <= 0 && bps <= 0)
      || (!hasManualConsensus && !autoHit?.evaluated && (effectiveEps <= 0 || bps <= 0))
    ) {
      if ($('calcManualFold')) $('calcManualFold').open = true;
      const status = autoHit?.data_status || (!autoHit?.evaluated ? 'UNCONFIRMED' : 'INSUFFICIENT');
      const reason = autoHit?.insufficient_reason || (status === 'UNCONFIRMED' ? UNCONFIRMED_STOCK_MSG : '데이터 부족 (상세 수치 수동 입력)');
      const failPayload = {
        ticker,
        name,
        price: Number.isFinite(price) && price > 0 ? price : num(autoHit?.price, 0),
        data_status: status,
        insufficient_data: true,
        insufficient_reason: reason,
        calc: null
      };
      state.valuation.lastQuickCalc = failPayload;
      renderQuickCalcResult(failPayload);
      return;
    }

    let calc = null;
    if (isAutoFilledOnly) {
      calc = autoHit.evaluated;
    } else if (useFwdEps !== null && bps <= 0) {
      // BPS 없이 선행 EPS(27E/28E) + 선행 목표 PER 수동 입력 시 컨센서스 PER 기준 정상 산출
      const rawPerFair = useFwdEps * targetPer * biasFactor;
      const rawUp = ((rawPerFair / price) - 1) * 100;
      const guardedFair = rawUp > 50
        ? price * (1 + Math.min(70, 50 + (rawUp - 50) * 0.35) / 100)
        : rawPerFair;
      const fairRounded = Math.max(0, Math.round(guardedFair / 10) * 10);
      const fwdUp = Number((((fairRounded / price) - 1) * 100).toFixed(1));
      calc = {
        price,
        eps: useFwdEps,
        bps: 0,
        target_per: targetPer,
        forward_eps: useFwdEps,
        forward_target_per: useFwdPer,
        forward_fair_value: fairRounded,
        forward_upside_pct: fwdUp,
        forward_srim_price: null,
        forward_per_price: fairRounded,
        forward_pbr_price: null,
        srim_price: null,
        per_price: fairRounded,
        pbr_price: null,
        fair_price: fairRounded,
        upside_pct: fwdUp,
        forward_basis: 'CONSENSUS',
        revision_trend: revisionTrend,
        backlog_to_mcap: backlogToMcap,
        roe_used: Number.isFinite(roePct) ? roePct : 15.0,
        forward_roe_1y: Number.isFinite(roePct) ? roePct : 15.0,
        grade: fwdUp >= 25 ? '초저평가' : fwdUp >= 10 ? '저평가' : fwdUp >= -10 ? '적정구간' : '고평가경계',
        insufficient_data: false
      };
    } else {
      const resolvedRoe = Number.isFinite(roePct)
        ? roePct
        : (bps > 0 ? Math.max(-20, Math.min(35, (effectiveEps / bps) * 100)) : 12.0);
      const refConsEpsG = autoHit?.evaluated?.forward_eps_growth_2y
        ?? autoHit?.evaluated?.consensus_eps_growth_2y
        ?? cachedRef?.consensus_eps_growth_2y
        ?? cachedRef?.forward_eps_growth_2y
        ?? null;
      const refConsRoe = Number.isFinite(roePct)
        ? roePct
        : (autoHit?.evaluated?.forward_roe ?? cachedRef?.forward_roe ?? resolvedRoe);
      const isManualMode = Boolean(hasManualOverride || hasManualConsensus);
      const resolvedFwdBasis = (isManualMode || useFwdEps !== null || refConsEpsG !== null) ? 'CONSENSUS' : 'FALLBACK';
      const trailing = ValEngine.computeFairPriceClient(
        price,
        effectiveEps,
        bps,
        resolvedRoe,
        targetPer,
        reqPct,
        ValEngine.DEFAULT_WEIGHTS,
        {
          biasFactor,
          oneOffDefense,
          sector,
          adaptiveWeights: true,
          forward_eps_growth_2y: refConsEpsG,
          revision_trend: revisionTrend,
          forward_basis: resolvedFwdBasis,
          is_manual_override: isManualMode
        }
      );
      const fwd = ValEngine.computeForwardValuation(
        {
          price,
          eps: effectiveEps,
          bps,
          roe: resolvedRoe,
          target_per: targetPer,
          weights_pct: trailing.weights_used_pct,
          sector,
          consensus_roe_1y: refConsRoe,
          consensus_eps_growth_2y: refConsEpsG,
          revision_trend: revisionTrend,
          backlog_to_mcap: backlogToMcap,
          bias_factor: biasFactor,
          one_off_defense: oneOffDefense,
          one_off_profit_flag: trailing.one_off_profit_flag,
          forward_basis: resolvedFwdBasis,
          is_manual_override: isManualMode
        },
        trailing,
        reqPct
      );
      // 수동 선행 EPS 없이 적자/BPS 누락으로 -80% 이하 붕괴 시 데이터 부족 처리
      if (!hasManualConsensus && (effectiveEps <= 0 || bps <= 0) && fwd.forward_upside_pct <= -80) {
        if ($('calcManualFold')) $('calcManualFold').open = true;
        const failPayload = {
          ticker,
          name,
          price,
          insufficient_data: true,
          insufficient_reason: '데이터 부족 (상세 수치 수동 입력)',
          calc: null
        };
        state.valuation.lastQuickCalc = failPayload;
        renderQuickCalcResult(failPayload);
        return;
      }
      calc = {
        ...trailing,
        ...fwd,
        market: autoHit?.evaluated?.market || cachedRef?.market || '',
        estimates: autoHit?.evaluated?.estimates || cachedRef?.estimates || null,
        forward_roe: refConsRoe,
        forward_eps: useFwdEps,
        forward_target_per: useFwdPer,
        insufficient_data: false
      };
    }

    const finalPrice = num(calc.price, price);
    const macroSigNow = normalizeMacroSignal(state.macro.signal);
    const drvCtxNow = ticker ? ValEngine.findDriverContextByTicker(ticker, state.valuation.driverMap, state.valuation.driverSignals) : null;
    if (!calc.rerating_projection && typeof ValEngine.computeReratingProjection === 'function') {
      calc.rerating_projection = ValEngine.computeReratingProjection(
        { ...calc, ticker, name, price: finalPrice },
        drvCtxNow,
        macroSigNow
      );
    }
    state.valuation.lastQuickCalc = {
      ticker,
      name,
      price: finalPrice,
      manual_override: Boolean(hasManualOverride || hasManualConsensus),
      calc
    };
    renderQuickCalcResult(state.valuation.lastQuickCalc);

    const saved = ValEngine.getSavedCalcs();
    saved.unshift({
      id: Date.now(),
      ticker,
      name,
      price: finalPrice,
      eps: num(calc.eps, effectiveEps),
      bps: num(calc.bps, bps),
      roe: num(calc.forward_roe_1y ?? calc.roe, roePct || 0),
      target_per: num(calc.target_per, targetPer),
      forward_eps: useFwdEps,
      forward_target_per: useFwdPer,
      manual_override: Boolean(hasManualConsensus || manualOpen),
      forward_fair_value: calc.forward_fair_value,
      forward_upside_pct: calc.forward_upside_pct,
      forward_basis: calc.forward_basis,
      revision_trend: calc.revision_trend,
      backlog_to_mcap: calc.backlog_to_mcap,
      fair: calc.forward_fair_value,
      srim_price: calc.forward_srim_price ?? calc.srim_price,
      per_price: calc.forward_per_price ?? calc.per_price,
      pbr_price: calc.forward_pbr_price ?? calc.pbr_price,
      upside: calc.forward_upside_pct,
      grade: calc.grade
    });
    ValEngine.saveSavedCalcs(saved);
    populateValuationPresets();
    renderSavedCalcs();
    showToast(`${name} 선행 적정 ${fmtKRW(calc.forward_fair_value)}`);
  }

  // --- Event Binding ---
  function bindEvents() {
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('btnSidebarToggle')?.addEventListener('click', () => {
      state.sidebarCollapsed = !state.sidebarCollapsed;
      try { localStorage.setItem(STORAGE_KEYS.SIDEBAR_COLLAPSED, state.sidebarCollapsed ? '1' : '0'); } catch {}
      applySidebarState();
    });
    $('btnMobileDrawerToggle')?.addEventListener('click', () => setMobileDrawer(!state.drawerOpen));
    $('drawerBackdrop')?.addEventListener('click', () => setMobileDrawer(false));

    $('subTabBar')?.addEventListener('click', (e) => {
      const switchBtn = e.target.closest('[data-subtab-switch]');
      if (switchBtn) {
        switchTab(switchBtn.dataset.subtabSwitch);
        return;
      }
      const secBtn = e.target.closest('[data-subtab-sector]');
      if (secBtn) {
        setSectorFilter(secBtn.dataset.subtabSector);
        return;
      }
      const agBtn = e.target.closest('[data-subtab-agent]');
      if (agBtn) {
        state.agent.subView = agBtn.dataset.subtabAgent || 'all';
        renderSubTabBar();
        renderAgentTab();
      }
    });

    $('btnRefreshMarketHub')?.addEventListener('click', () => {
      fetchMacroData(true);
      fetchAgentReports(false);
    });
    $('btnRefreshPortfolioHub')?.addEventListener('click', () => fetchAgentReports(true));
    $('btnGoQuickCalcFromRadar')?.addEventListener('click', () => switchTab('calc'));

    $('radarFilterRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-radar-filter]');
      if (!btn) return;
      state.hub.radarFilter = btn.dataset.radarFilter || 'all';
      renderRadarTab();
    });
    $('radarSortRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-radar-sort]');
      if (!btn) return;
      state.hub.radarSort = btn.dataset.radarSort || 'stock_first';
      renderRadarTab();
    });
    $('radarStockList')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-radar-ticker]');
      if (!card) return;
      selectStockIntoQuickCalc(card.dataset.radarTicker, card.dataset.radarName);
    });
    $('radarStockList')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('[data-radar-ticker]');
      if (!card) return;
      e.preventDefault();
      selectStockIntoQuickCalc(card.dataset.radarTicker, card.dataset.radarName);
    });
    $('pfHoldingsGrid')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pf-calc-ticker]');
      if (!btn) return;
      selectStockIntoQuickCalc(btn.dataset.pfCalcTicker, btn.dataset.pfCalcName);
    });

    $('btnRefreshAgentReports')?.addEventListener('click', () => fetchAgentReports(true));

    ['agentPortfolioTableWrap', 'agentTrendTableWrap'].forEach((wrapId) => {
      $(wrapId)?.addEventListener('click', (e) => {
        const row = e.target.closest('[data-agent-ticker]');
        if (!row) return;
        selectStockIntoQuickCalc(row.dataset.agentTicker, row.dataset.agentName);
      });
      $(wrapId)?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('[data-agent-ticker]');
        if (!row) return;
        e.preventDefault();
        selectStockIntoQuickCalc(row.dataset.agentTicker, row.dataset.agentName);
      });
    });

    $('btnAddTarget')?.addEventListener('click', () => openTargetModal(-1));
    $('btnSidebarAddTarget')?.addEventListener('click', () => openTargetModal(-1));
    $('btnQuickExport')?.addEventListener('click', downloadJsonExport);
    $('btnSidebarExport')?.addEventListener('click', downloadJsonExport);
    $('btnQuickImport')?.addEventListener('click', () => $('jsonFileInput')?.click());
    $('btnSidebarImport')?.addEventListener('click', () => $('jsonFileInput')?.click());

    document.querySelectorAll('.sig-btn').forEach((btn) => {
      btn.addEventListener('click', () => setManualMacroSignal(btn.dataset.signal));
    });
    $('btnRefreshMacro')?.addEventListener('click', () => fetchMacroData(true));

    $('paperModeToggle')?.addEventListener('change', (e) => {
      state.paperMode = e.target.checked;
      try { localStorage.setItem(STORAGE_KEYS.PAPER_MODE, state.paperMode ? '1' : '0'); } catch {}
      renderAll();
      showToast(state.paperMode ? '모의투자 모드 ON (가상 진입·청산 활성화)' : '모의투자 모드 OFF');
    });

    $('modeFilterRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode-filter]');
      if (!btn) return;
      state.modeFilter = btn.dataset.modeFilter;
      $('modeFilterRow').querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderCards();
    });

    $('statusFilterRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-status-filter]');
      if (!btn) return;
      state.statusFilter = btn.dataset.statusFilter;
      $('statusFilterRow').querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderCards();
    });

    $('searchInput')?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderCards();
    });

    // Target Card Delegation
    $('targetCardsGrid')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'empty-add') {
        openTargetModal(-1);
        return;
      }
      if (action === 'go-val') {
        switchTab('val');
        return;
      }

      const idx = Number(btn.dataset.idx);
      const t = state.targets[idx];
      if (!t) return;

      if (action === 'edit') {
        openTargetModal(idx);
      } else if (action === 'delete') {
        if (confirm(`'${t.name} (${t.ticker})' 추적 타깃을 삭제할까요?`)) {
          state.targets.splice(idx, 1);
          saveTargets();
          renderAll();
          showToast(`${t.name} 삭제 완료`);
        }
      } else if (action === 'apply-price') {
        handleApplyQuickPrice(idx);
      } else if (action === 'paper-entry') {
        openPaperEntryModal(idx);
      } else if (action === 'paper-exit') {
        openPaperExitModal(idx);
      } else if (action === 'reopen') {
        const sig = normalizeMacroSignal(state.macro.signal);
        t.status = 'WATCH';
        delete t.paper_entry_price;
        delete t.paper_weight_pct;
        delete t.paper_entry_at;
        t.market_filter_ok = SIGNAL_META[sig]?.filterOk ?? false;
        t.macro_signal = sig;
        t.updated_at = new Date().toISOString();
        saveTargets();
        renderAll();
        showToast(`${t.name} 상태를 WATCH로 복원했습니다.`);
      }
    });

    $('targetCardsGrid')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('[data-qp-idx]')) {
        e.preventDefault();
        handleApplyQuickPrice(Number(e.target.dataset.qpIdx));
      }
    });

    // Valuation Tab Events
    $('driverFilterRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-driver-filter]');
      if (!btn) return;
      state.valuation.driverFilter = btn.dataset.driverFilter;
      rebuildLeaderTop3();
      renderLeaderTop3Section();
    });

    $('leaderTop3Container')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-leader-action]');
      if (!btn) return;
      const action = btn.dataset.leaderAction;
      const ticker = btn.dataset.ticker;
      const card = findValuationByTicker(ticker);
      if (!card) return;
      if (action === 'enroll-stock') {
        enrollValuationDirectlyToBoard(card);
      } else if (action === 'detail-stock') {
        openTargetModalWithValuation(card);
      }
    });

    $('sectorFilterRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sector-filter]');
      if (!btn) return;
      setSectorFilter(btn.dataset.sectorFilter);
    });

    $('undervaluedScanList')?.addEventListener('click', (e) => {
      const row = e.target.closest('[data-top10-ticker]');
      if (!row) return;
      selectStockIntoQuickCalc(row.dataset.top10Ticker, row.dataset.top10Name);
    });

    $('undervaluedScanList')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = e.target.closest('[data-top10-ticker]');
      if (!row) return;
      e.preventDefault();
      selectStockIntoQuickCalc(row.dataset.top10Ticker, row.dataset.top10Name);
    });

    $('btnRunQuickCalc')?.addEventListener('click', () => {
      hideCalcAutocomplete();
      handleQuickCalcRun();
    });
    $('cName')?.addEventListener('input', (e) => {
      renderCalcAutocomplete(e.target.value);
    });
    $('cName')?.addEventListener('focus', (e) => {
      if ((e.target.value || '').trim()) renderCalcAutocomplete(e.target.value);
    });
    $('cName')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        hideCalcAutocomplete();
        handleQuickCalcRun();
      } else if (e.key === 'Escape') {
        hideCalcAutocomplete();
      }
    });
    $('cName')?.addEventListener('change', () => {
      if (($('cName')?.value || '').trim()) {
        hideCalcAutocomplete();
        handleQuickCalcRun();
      }
    });
    $('calcAutoCompleteList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ac-name]');
      if (!btn) return;
      const chosenName = btn.dataset.acName || btn.dataset.acTicker || '';
      if ($('cName')) $('cName').value = chosenName;
      hideCalcAutocomplete();
      handleQuickCalcRun();
    });
    document.addEventListener('click', (e) => {
      const wrap = $('calcAutoCompleteList')?.parentElement;
      if (wrap && !wrap.contains(e.target)) hideCalcAutocomplete();
    });
    ['cForwardEps', 'cForwardTargetPer'].forEach((id) => {
      $(id)?.addEventListener('change', () => {
        if (parseFloat($('cPrice')?.value) > 0 && parseFloat($('cForwardEps')?.value) > 0) {
          handleQuickCalcRun();
        }
      });
      $(id)?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleQuickCalcRun();
        }
      });
    });

    $('savedCalcs')?.addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-calc-del]');
      if (delBtn) {
        const id = Number(delBtn.dataset.calcDel);
        const next = ValEngine.getSavedCalcs().filter((x) => x.id !== id);
        ValEngine.saveSavedCalcs(next);
        populateValuationPresets();
        renderSavedCalcs();
        return;
      }
      const addBtn = e.target.closest('[data-calc-to-target]');
      if (addBtn) {
        const idx = Number(addBtn.dataset.calcToTarget);
        const item = ValEngine.getSavedCalcs()[idx];
        if (item) {
          openTargetModalWithValuation({
            ticker: '',
            name: item.name,
            price: item.price,
            eps: item.eps,
            bps: item.bps,
            roe: item.roe,
            target_per: item.target_per,
            fair_price: item.fair,
            srim_price: item.srim_price,
            per_price: item.per_price,
            pbr_price: item.pbr_price,
            upside_pct: item.upside,
            grade: item.grade,
            best_model: '즉석 계산기'
          });
        }
      }
    });

    // Modal Close & Backdrop
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) closeModal(bd.id);
      });
    });

    // Target Modal Controls
    $('btnModeSwing')?.addEventListener('click', () => setFormMode('swing'));
    $('btnModeHold')?.addEventListener('click', () => setFormMode('hold'));
    $('fTicker')?.addEventListener('input', syncModalValuationByTicker);

    $('btnToggleInlineValCalc')?.addEventListener('click', () => {
      const box = $('modalInlineCalcBox');
      if (!box) return;
      box.style.display = box.style.display === 'none' ? 'grid' : 'none';
    });
    $('btnRecalcInlineVal')?.addEventListener('click', runModalInlineValuationCalc);

    $('btnApplyFairTo20d')?.addEventListener('click', () => {
      if (!state.modalValuation?.fair_price) {
        showToast('먼저 적정주가 종목을 선택하거나 재무 수치를 계산해 주세요.');
        return;
      }
      $('fPredicted20d').value = state.modalValuation.fair_price;
      updateModalLivePreview();
      showToast(`예상 도달가 20D에 적정가 ${fmtKRW(state.modalValuation.fair_price)} 반영`);
    });

    $('btnApplyFairToTp')?.addEventListener('click', () => {
      if (!state.modalValuation?.fair_price) {
        showToast('먼저 적정주가 종목을 선택하거나 재무 수치를 계산해 주세요.');
        return;
      }
      $('fTakeProfit').value = state.modalValuation.fair_price;
      updateModalLivePreview();
      showToast(`익절가에 적정가 ${fmtKRW(state.modalValuation.fair_price)} 반영`);
    });

    $('btnApplyFairAutoPlan')?.addEventListener('click', () => {
      if (!state.modalValuation?.fair_price) {
        showToast('먼저 적정주가 종목을 선택하거나 재무 수치를 계산해 주세요.');
        return;
      }
      const mode = $('fMode')?.value || 'hold';
      const curPrice = num($('fCurrentPrice')?.value, num(state.modalValuation.price));
      const suggested = ValEngine.suggestTargetFromValuation({ ...state.modalValuation, price: curPrice }, mode);
      $('fTargetBuy').value = suggested.target_buy_price;
      $('fStopLoss').value = suggested.stop_loss_price;
      $('fPredicted20d').value = suggested.predicted_price_20d;
      $('fTakeProfit').value = suggested.take_profit_price;
      $('fEarnings').value = suggested.earnings_score;
      updateModalLivePreview();
      showToast('적정주가·안전마진 기준으로 진입·손절·익절가를 제안 반영했습니다.');
    });

    $('fPresetSelect')?.addEventListener('change', (e) => {
      const raw = e.target.value;
      if (!raw) return;
      const [kind, idxStr] = raw.split(':');
      const idx = Number(idxStr);
      let picked = null;
      if (kind === 'val') {
        picked = state.valuation.cards[idx] || null;
      } else if (kind === 'calc') {
        const c = ValEngine.getSavedCalcs()[idx];
        if (c) {
          picked = {
            ticker: '',
            name: c.name,
            price: c.price,
            eps: c.eps,
            bps: c.bps,
            roe: c.roe,
            target_per: c.target_per,
            fair_price: c.fair,
            srim_price: c.srim_price,
            per_price: c.per_price,
            pbr_price: c.pbr_price,
            upside_pct: c.upside,
            grade: c.grade,
            best_model: '즉석 계산기'
          };
        }
      }
      if (!picked) return;

      const mode = $('fMode')?.value || 'hold';
      const suggested = ValEngine.suggestTargetFromValuation(picked, mode);
      if (suggested.ticker) $('fTicker').value = suggested.ticker;
      if (suggested.name) $('fName').value = suggested.name;
      $('fBasePrice').value = suggested.base_price;
      $('fCurrentPrice').value = suggested.current_price;
      $('fPredicted20d').value = suggested.predicted_price_20d;
      $('fTargetBuy').value = suggested.target_buy_price;
      $('fStopLoss').value = suggested.stop_loss_price;
      $('fTakeProfit').value = suggested.take_profit_price;
      $('fEarnings').value = suggested.earnings_score;
      if (!$('fMemo').value.trim()) $('fMemo').value = suggested.memo;

      renderModalValuationPanel(picked);
      updateModalLivePreview();
      showToast(`${picked.name} 적정주가(${fmtKRW(picked.fair_price)}) 참고값 반영 완료`);
    });

    ['fCurrentPrice', 'fPredicted20d', 'fTargetBuy', 'fStopLoss', 'fTakeProfit'].forEach((id) => {
      $(id)?.addEventListener('input', updateModalLivePreview);
    });
    $('fStatus')?.addEventListener('change', refreshModalMacroGuards);
    $('fMaxWeight')?.addEventListener('input', refreshModalMacroGuards);

    $('peOverrideCheck')?.addEventListener('change', (e) => {
      const submitBtn = $('btnPaperEntrySubmit');
      if (!submitBtn || normalizeMacroSignal(state.macro.signal) !== 'BLOCK') return;
      submitBtn.disabled = !e.target.checked;
      submitBtn.textContent = e.target.checked
        ? '강제 가상 매수 체결 (수동 오버라이드)'
        : 'BLOCK 차단됨 (오버라이드 체크 필요)';
    });

    // Target Form Submit
    $('targetForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const editIdx = Number($('fEditIndex').value);
      const prev = editIdx >= 0 ? state.targets[editIdx] : null;
      const sig = normalizeMacroSignal(state.macro.signal);
      const nextStatus = $('fStatus').value;
      const isNewEntry = nextStatus === 'HOLDING' && (!prev || prev.status !== 'HOLDING');

      if (sig === 'BLOCK' && isNewEntry && !$('fBlockOverrideCheck')?.checked) {
        refreshModalMacroGuards();
        showToast('🚫 BLOCK 상태에서는 신규 HOLDING 진입이 차단됩니다. 수동 오버라이드를 체크해 주세요.');
        $('fBlockOverrideCheck')?.focus();
        return;
      }

      const nowIso = new Date().toISOString();
      const targetObj = normalizeTarget({
        ticker: $('fTicker').value,
        name: $('fName').value,
        mode: $('fMode').value,
        base_price: $('fBasePrice').value,
        current_price: $('fCurrentPrice').value,
        predicted_price_20d: $('fPredicted20d').value,
        target_buy_price: $('fTargetBuy').value,
        stop_loss_price: $('fStopLoss').value,
        take_profit_price: $('fTakeProfit').value,
        max_weight_pct: $('fMaxWeight').value,
        momentum_score: $('fMomentum').value,
        earnings_score: $('fEarnings').value,
        market_filter_ok: SIGNAL_META[sig]?.filterOk ?? false,
        status: nextStatus,
        memo: $('fMemo').value,
        created_at: prev?.created_at || nowIso,
        updated_at: nowIso,
        order_qty_mode: $('fOrderQtyMode')?.value || 'pct',
        split_count: $('fSplitCount')?.value || 1,
        macro_signal: sig,
        paper_entry_price: prev?.paper_entry_price,
        paper_weight_pct: prev?.paper_weight_pct,
        paper_entry_at: prev?.paper_entry_at
      }, sig);

      if (targetObj.stop_loss_price >= targetObj.take_profit_price) {
        showToast('손절가는 익절가보다 낮아야 합니다.');
        return;
      }

      if (editIdx >= 0 && state.targets[editIdx]) {
        state.targets[editIdx] = targetObj;
        showToast(`${targetObj.name} 수정 완료`);
      } else {
        state.targets.unshift(targetObj);
        showToast(`${targetObj.name} 추적 타깃 추가 완료`);
      }

      saveTargets();
      closeModal('targetModal');
      renderAll();
    });

    // Paper Entry Form Submit
    $('paperEntryForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const idx = Number($('peTargetIndex').value);
      const t = state.targets[idx];
      if (!t) return;

      const sig = normalizeMacroSignal(state.macro.signal);
      if (sig === 'BLOCK' && !$('peOverrideCheck')?.checked) {
        showToast('🚫 매크로 브레이크(BLOCK) 차단 중 — 수동 오버라이드 체크 후 진행하세요.');
        $('peOverrideCheck')?.focus();
        return;
      }

      const entryPrice = num($('pePrice').value);
      const weight = Math.min(100, Math.max(1, num($('peWeight').value, t.max_weight_pct)));
      if (entryPrice <= 0) return;

      const nowIso = new Date().toISOString();
      t.status = 'HOLDING';
      t.current_price = entryPrice;
      t.paper_entry_price = entryPrice;
      t.paper_weight_pct = weight;
      t.paper_entry_at = nowIso;
      t.updated_at = nowIso;
      t.macro_signal = sig;
      t.market_filter_ok = SIGNAL_META[sig]?.filterOk ?? false;

      saveTargets();
      closeModal('paperEntryModal');
      renderAll();
      showToast(`${t.name} 가상 진입 체결 (${fmtKRW(entryPrice)}, 비중 ${weight}%)`);
    });

    // Paper Exit Form
    $('pxPrice')?.addEventListener('input', updatePaperExitPreview);
    $('paperExitForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const idx = Number($('pxTargetIndex').value);
      const t = state.targets[idx];
      if (!t) return;

      const exitPrice = num($('pxPrice').value);
      const reason = $('pxReason').value;
      const reviewMemo = $('pxReviewMemo').value.trim();
      const entryPrice = t.paper_entry_price || t.target_buy_price;
      const weight = t.paper_weight_pct || t.max_weight_pct;
      const retPct = ((exitPrice - entryPrice) / entryPrice) * 100;
      const m = computeMetrics(t);
      const sig = normalizeMacroSignal(state.macro.signal);
      const nowIso = new Date().toISOString();

      const logItem = {
        id: `log-${Date.now()}`,
        ticker: t.ticker,
        name: t.name,
        mode: t.mode,
        entry_price: entryPrice,
        exit_price: exitPrice,
        return_pct: Math.round(retPct * 100) / 100,
        weight_pct: weight,
        planned_rr: m.rr ? Math.round(m.rr * 100) / 100 : null,
        reason,
        macro_signal: sig,
        review_memo: reviewMemo || `${REASON_LABEL[reason] || '청산'} 처리 완료.`,
        entered_at: t.paper_entry_at || t.created_at,
        closed_at: nowIso
      };

      state.logs.unshift(logItem);
      t.current_price = exitPrice;
      t.status = reason === 'STOP_LOSS' ? 'STOP' : 'DONE';
      t.updated_at = nowIso;
      t.macro_signal = sig;

      saveLogs();
      saveTargets();
      closeModal('paperExitModal');
      renderAll();
      showToast(`${t.name} 가상 청산(${fmtPct(retPct, 2)}) · 완료/복기 로그 저장됨`);
    });

    // Review Log Actions
    $('reviewLogList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-log-del]');
      if (!btn) return;
      const idx = Number(btn.dataset.logDel);
      if (confirm('이 복기 로그를 삭제할까요?')) {
        state.logs.splice(idx, 1);
        saveLogs();
        renderAll();
        showToast('복기 로그 삭제 완료');
      }
    });

    $('btnExportLogsJson')?.addEventListener('click', () => {
      copyText(JSON.stringify(state.logs, null, 2), '복기 로그 JSON 클립보드 복사 완료');
    });

    $('btnClearLogs')?.addEventListener('click', () => {
      if (!state.logs.length) return;
      if (confirm('완료/복기 로그를 모두 비울까요?')) {
        state.logs = [];
        saveLogs();
        renderAll();
        showToast('복기 로그를 모두 비웠습니다.');
      }
    });

    // Sync / JSON Tab Actions
    $('btnDownloadJson')?.addEventListener('click', downloadJsonExport);
    $('btnCopyJson')?.addEventListener('click', () => {
      copyText(JSON.stringify(buildExportPayload(), null, 2), '표준 JSON 클립보드 복사 완료');
    });
    $('btnCopyPython')?.addEventListener('click', () => {
      copyText($('pythonSnippetBox')?.textContent || '', 'Python 연동 스니펫 복사 완료');
    });
    $('btnTriggerFileImport')?.addEventListener('click', () => $('jsonFileInput')?.click());
    $('btnRoundTripCheck')?.addEventListener('click', runRoundTripValidationTest);

    $('jsonFileInput')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        importJsonString(String(reader.result || ''));
        e.target.value = '';
      };
      reader.readAsText(file, 'utf-8');
    });

    $('btnImportFromPaste')?.addEventListener('click', () => {
      const txt = ($('jsonPasteInput')?.value || '').trim();
      if (!txt) {
        showToast('붙여넣은 JSON 내용이 비어 있습니다.');
        return;
      }
      if (importJsonString(txt)) {
        $('jsonPasteInput').value = '';
      }
    });

    $('btnResetSamples')?.addEventListener('click', () => {
      if (confirm('현재 목록을 기본 샘플 데이터(3종목 + 복기 1건)로 복원할까요?')) {
        state.targets = SAMPLE_TARGETS.map((raw) => normalizeTarget(raw, state.macro.signal));
        state.logs = [...SAMPLE_LOGS];
        syncTargetMarketFilters(state.macro.signal);
        saveTargets();
        saveLogs();
        renderAll();
        showImportStatus('ok', '<strong>✅ 기본 샘플 데이터(3종목 · 20필드) 복원 완료</strong>');
        showToast('샘플 데이터를 복원했습니다.');
      }
    });
  }

  // --- PWA Registration ---
  function registerServiceWorker() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  // --- Init ---
  function init() {
    loadState();
    bindEvents();
    renderAll();
    initValuationEngine();
    fetchAgentReports(false);
    fetchMacroData(false);
    registerServiceWorker();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
