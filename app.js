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
    SIDEBAR_COLLAPSED: 'track_radar_sidebar_collapsed_v1',
    RECENT_STOCKS: 'track_radar_recent_v1',
    PORTFOLIO_HOLDINGS: 'track_radar_portfolio_v1'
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
      marketSubTab: 'briefing', // 'briefing' | 'chart' | 'history_ai'
      detailSubTab: 'summary', // 'summary' | 'forecast'
      overnight: null,
      feedback: null,
      flowByTicker: new Map(),
      radarFilter: 'stock_level', // 'stock_level' | 'all' | 'accumulation' | 'early_up' | 'no_over'
      radarSort: 'composite', // 'composite' | 'upside' | 'accum' | 'flow'
      selectedTicker: null,
      searchQuery: '',
      searchSelectedTicker: null,
      recentStocks: [],
      customPortfolio: null, // null | { unit: 'pct' | 'krw', holdings: [{ ticker, name, value, sector, is_etf }] }
      editorDraft: { unit: 'pct', holdings: [] }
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
    const isFlowStale = Boolean(flowItem.flow_stale_fallback ?? flowItem.stale_fallback ?? flowItem.stock_flow?.stale_fallback);
    if (srcMeta.rank > 0 || !compact) {
      const lbl = (srcMeta.rank === 2 && isFlowStale) ? '실수급(보존)' : srcMeta.label;
      badges.push(`<span class="pill ${srcMeta.cls}">${escapeHtml(lbl)}</span>`);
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

  function loadRecentStocks() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.RECENT_STOCKS) || '[]');
      if (Array.isArray(raw)) {
        state.hub.recentStocks = raw
          .filter((x) => x && x.ticker)
          .slice(0, 10)
          .map((x) => ({ ticker: ValEngine.padTicker(x.ticker), name: String(x.name || x.ticker) }));
      }
    } catch {
      state.hub.recentStocks = [];
    }
  }

  function recordRecentStock(ticker, name) {
    const tk = ValEngine.padTicker(ticker || '');
    if (!tk) return;
    const label = String(name || tk).trim();
    const list = (state.hub.recentStocks || []).filter((x) => x.ticker !== tk);
    list.unshift({ ticker: tk, name: label });
    state.hub.recentStocks = list.slice(0, 10);
    try {
      localStorage.setItem(STORAGE_KEYS.RECENT_STOCKS, JSON.stringify(state.hub.recentStocks));
    } catch {}
    renderRecentStocksStrip();
  }

  function formatEokSigned(val) {
    const n = safeFinite(val);
    if (n === null) return '-';
    const rounded = Math.round(n);
    const sign = rounded > 0 ? '+' : '';
    return `${sign}${rounded.toLocaleString('ko-KR')}억`;
  }

  function formatSharesSigned(val) {
    const n = safeFinite(val);
    if (n === null) return '-';
    const rounded = Math.round(n);
    const sign = rounded > 0 ? '+' : '';
    if (Math.abs(rounded) >= 10000) {
      return `${sign}${(rounded / 10000).toFixed(1)}만주`;
    }
    return `${sign}${rounded.toLocaleString('ko-KR')}주`;
  }

  function renderMicroFlowBadges(flowItem) {
    if (!flowItem || typeof flowItem !== 'object') {
      return '<span class="mbadge mbadge-muted">수급 미수집</span>';
    }
    const parts = [];
    const src = String(flowItem.flow_source || '').toUpperCase();
    const isFlowStale = Boolean(flowItem.flow_stale_fallback ?? flowItem.stale_fallback ?? flowItem.stock_flow?.stale_fallback);
    if (src === 'STOCK_LEVEL') {
      parts.push(`<span class="mbadge mbadge-real">${isFlowStale ? '실수급(보존)' : '실수급'}</span>`);
    } else if (src === 'DRIVER_PROXY') {
      parts.push('<span class="mbadge mbadge-proxy">테마대리</span>');
    } else {
      parts.push('<span class="mbadge mbadge-muted">미수집</span>');
    }
    const accFlag = Boolean(flowItem.accumulation_flag ?? flowItem.technical?.accumulation_flag);
    if (accFlag) {
      const accScore = safeFinite(flowItem.accumulation_score ?? flowItem.technical?.accumulation_score);
      parts.push(`<span class="mbadge mbadge-accum mts-num">${accScore !== null ? `매집 ${Math.round(accScore)}` : '매집'}</span>`);
    }
    const slopeWarn = Boolean(flowItem.slope_warning ?? flowItem.technical?.slope_warning);
    if (slopeWarn) {
      parts.push('<span class="mbadge mbadge-slope">가짜반등주의</span>');
    }
    const overFlag = Boolean(flowItem.overextended_flag ?? flowItem.technical?.overextended_flag);
    if (overFlag) {
      parts.push('<span class="mbadge mbadge-over">과열주의</span>');
    }
    return parts.join('');
  }

  function renderMarketOvernightCard() {
    const badgeEl = $('mktOvernightBadge');
    const cardEl = $('mktOvernightCard');
    if (!cardEl) return;

    const ov = state.hub.overnight;
    if (!ov || typeof ov !== 'object') {
      if (badgeEl) {
        badgeEl.textContent = '데이터 준비 중';
        badgeEl.className = 'pill pill-neutral';
      }
      cardEl.innerHTML = '<div class="mkt-empty-fallback">장전 오버나이트 데이터 준비 중</div>';
      return;
    }

    const gs = ov.global_sentiment || {};
    const inputs = ov.overnight_inputs || {};
    const overlay = ov.overlay_hint || {};
    const sectors = ov.sector_hints || {};
    const regime = String(gs.regime || 'NEUTRAL').toUpperCase();
    const score = safeFinite(gs.sentiment_score);
    const regimeCls = regime === 'RISK_ON' ? 'pill-kr-up' : regime === 'RISK_OFF' ? 'pill-kr-down' : 'pill-kr-warn';

    if (badgeEl) {
      badgeEl.textContent = `${regime}${score !== null ? ` · ${score.toFixed(1)}pt` : ''}`;
      badgeEl.className = `pill ${regimeCls} num`;
    }

    const fmtOvPct = (v) => {
      const n = safeFinite(v);
      if (n === null) return { txt: '-', cls: 'muted-txt' };
      return { txt: `${n > 0 ? '+' : ''}${n.toFixed(2)}%`, cls: n > 0 ? 'kr-up' : n < 0 ? 'kr-down' : 'muted-txt' };
    };

    const sox = fmtOvPct(inputs.SOX);
    const ewy = fmtOvPct(inputs.EWY);
    const sp500 = fmtOvPct(inputs.SP500);
    const nasdaq = fmtOvPct(inputs.NASDAQ);
    const fxClose = safeFinite(inputs.USDKRW_close);
    const fxPct = safeFinite(inputs.USDKRW_pct);
    const us10y = safeFinite(inputs.US10Y_close);
    const us10yBp = safeFinite(inputs.US10Y_bp);

    const sectorKeys = ['semiconductor', 'battery', 'bio_growth', 'fin_value'];
    const sectorChips = sectorKeys.map((k) => {
      const s = sectors[k];
      if (!s || typeof s !== 'object') return '';
      const dir = String(s.direction || '').toUpperCase();
      const cls = dir === 'TAILWIND' ? 'pill-kr-up' : dir === 'HEADWIND' ? 'pill-kr-down' : 'pill-neutral';
      const dirKo = dir === 'TAILWIND' ? '순풍' : dir === 'HEADWIND' ? '역풍' : '중립';
      return `<span class="pill ${cls}">${escapeHtml(s.sector_label || k)} ${dirKo}</span>`;
    }).filter(Boolean).join('');

    const dtLabel = ov.target_kr_trade_date || ov.us_trade_date || '-';
    const proxyTxt = gs.kr_proxy_used === 'EWY_PROXY' ? 'EWY 프록시' : (gs.kr_proxy_used || '-');

    cardEl.innerHTML = `
      <div class="mkt-overnight-box">
        <div class="mkt-ov-top">
          <span class="pill pill-neutral num">대상일 ${escapeHtml(dtLabel)} · ${escapeHtml(proxyTxt)}</span>
          <span class="pill pill-kr-warn">PROPOSAL_ONLY</span>
        </div>
        <div class="mkt-ov-metrics">
          <div class="mkt-ov-cell"><div class="mkt-ov-lbl">필라반도체</div><div class="mkt-ov-val ${sox.cls}">${escapeHtml(sox.txt)}</div></div>
          <div class="mkt-ov-cell"><div class="mkt-ov-lbl">MSCI Korea</div><div class="mkt-ov-val ${ewy.cls}">${escapeHtml(ewy.txt)}</div></div>
          <div class="mkt-ov-cell"><div class="mkt-ov-lbl">나스닥</div><div class="mkt-ov-val ${nasdaq.cls}">${escapeHtml(nasdaq.txt)}</div></div>
          <div class="mkt-ov-cell"><div class="mkt-ov-lbl">S&amp;P 500</div><div class="mkt-ov-val ${sp500.cls}">${escapeHtml(sp500.txt)}</div></div>
          <div class="mkt-ov-cell"><div class="mkt-ov-lbl">USD/KRW</div><div class="mkt-ov-val">${fxClose !== null ? `${Math.round(fxClose).toLocaleString('ko-KR')}` : '-'}${fxPct !== null ? ` (${fxPct > 0 ? '+' : ''}${fxPct.toFixed(2)}%)` : ''}</div></div>
          <div class="mkt-ov-cell"><div class="mkt-ov-lbl">미10년물</div><div class="mkt-ov-val">${us10y !== null ? `${us10y.toFixed(2)}%` : '-'}${us10yBp !== null ? ` (${us10yBp > 0 ? '+' : ''}${us10yBp.toFixed(1)}bp)` : ''}</div></div>
        </div>
        ${sectorChips ? `<div class="mkt-ov-sectors">${sectorChips}</div>` : ''}
        <div class="mkt-ov-note"><strong>${escapeHtml(overlay.overlay_label || '장전 참고')}</strong>${overlay.rationale ? ` — ${escapeHtml(overlay.rationale)}` : ''}</div>
      </div>
    `;
  }

  function renderMarketFlowSvg(dailyTable) {
    const wrap = $('mktFlowSvgContainer');
    const badge = $('mktFlowChartRangeBadge');
    if (!wrap) return;

    const rows = Array.isArray(dailyTable) ? dailyTable.slice().reverse() : [];
    if (!rows.length) {
      if (badge) badge.textContent = '데이터 준비 중';
      wrap.innerHTML = '<div class="mkt-empty-fallback">외인·기관·선물 시계열 데이터 준비 중</div>';
      return;
    }

    const firstDate = String(rows[0]?.date || '-');
    const lastDate = String(rows[rows.length - 1]?.date || '-');
    if (badge) badge.textContent = `${firstDate} ~ ${lastDate} (${rows.length}일)`;

    const W = 680;
    const padL = 56;
    const padR = 14;
    const plotW = W - padL - padR;
    const trackH = 82;
    const trackGap = 28;
    const topPad = 24;
    const totalH = topPad + (trackH + trackGap) * 3 + 12;
    const n = rows.length;
    const step = plotW / Math.max(1, n);
    const barW = Math.max(6, Math.min(20, step * 0.64));

    const tracks = [
      { key: 'kp_f', label: '외인 코스피 현물', latest: safeFinite(rows[n - 1]?.kp_f) },
      { key: 'kp_inst', label: '기관 코스피 현물', latest: safeFinite(rows[n - 1]?.kp_inst) },
      { key: 'fut_f', label: '외인 코스피200 선물', latest: safeFinite(rows[n - 1]?.fut_f) }
    ];

    const svgTracks = tracks.map((tr, tIdx) => {
      const yTop = topPad + tIdx * (trackH + trackGap);
      const yZero = yTop + trackH / 2;
      const vals = rows.map((r) => safeFinite(r?.[tr.key]));
      const validAbs = vals.filter((v) => v !== null).map((v) => Math.abs(v));
      const maxAbs = Math.max(1000, ...validAbs);
      const sum5 = vals.slice(-5).reduce((acc, v) => acc + (v ?? 0), 0);
      const latestTxt = formatEokSigned(tr.latest);
      const sum5Txt = formatEokSigned(sum5);
      const latestColor = tr.latest !== null ? (tr.latest > 0 ? '#FF4B5C' : tr.latest < 0 ? '#3B82F6' : '#94A3B8') : '#94A3B8';

      const bars = vals.map((v, i) => {
        if (v === null) return '';
        const h = Math.max(1.5, (Math.abs(v) / maxAbs) * (trackH / 2 - 4));
        const x = padL + i * step + (step - barW) / 2;
        const y = v >= 0 ? yZero - h : yZero;
        const fill = v >= 0 ? '#FF4B5C' : '#3B82F6';
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${fill}" opacity="0.92"><title>${escapeHtml(String(rows[i]?.date || ''))} ${escapeHtml(tr.label)}: ${escapeHtml(formatEokSigned(v))}</title></rect>`;
      }).join('');

      const maxLabel = `+${Math.round(maxAbs / 1000)}천`;
      const minLabel = `-${Math.round(maxAbs / 1000)}천`;

      return `
        <g>
          <text x="${padL}" y="${(yTop - 6).toFixed(1)}" fill="#E2E8F0" font-size="11" font-weight="700">${escapeHtml(tr.label)}</text>
          <text x="${W - padR}" y="${(yTop - 6).toFixed(1)}" text-anchor="end" fill="${latestColor}" font-size="10.5" font-weight="700" font-variant-numeric="tabular-nums">당일 ${escapeHtml(latestTxt)} · 5일 ${escapeHtml(sum5Txt)}</text>
          <rect x="${padL}" y="${yTop}" width="${plotW}" height="${trackH}" fill="#0F1520" stroke="#1E293B" stroke-width="1" rx="4" />
          <line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="#334155" stroke-width="1" stroke-dasharray="3 3" />
          <text x="${padL - 5}" y="${(yTop + 10).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="9.5">${escapeHtml(maxLabel)}</text>
          <text x="${padL - 5}" y="${(yZero + 3).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="9.5">0</text>
          <text x="${padL - 5}" y="${(yTop + trackH - 3).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="9.5">${escapeHtml(minLabel)}</text>
          ${bars}
        </g>
      `;
    }).join('');

    const tickIndices = Array.from(new Set([0, Math.floor((n - 1) / 3), Math.floor(((n - 1) * 2) / 3), n - 1]));
    const xTicks = tickIndices.map((idx) => {
      const cx = padL + idx * step + step / 2;
      return `<text x="${cx.toFixed(1)}" y="${totalH - 3}" text-anchor="middle" fill="#94A3B8" font-size="10">${escapeHtml(String(rows[idx]?.date || ''))}</text>`;
    }).join('');

    wrap.innerHTML = `
      <div class="mkt-chart-legend">
        <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#FF4B5C;"></span>순매수 (+)</span>
        <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#3B82F6;"></span>순매도 (-)</span>
        <span class="muted-txt">단위: 억 원 (좌측 축: 천억)</span>
      </div>
      <svg class="mkt-chart-svg" viewBox="0 0 ${W} ${totalH}" role="img" aria-label="외인 기관 선물 일별 순매수 막대 차트">
        ${svgTracks}
        ${xTicks}
      </svg>
    `;
  }

  function renderMarketLiquiditySvg(chart) {
    const wrap = $('mktLiqSvgContainer');
    const badge = $('mktLiqChartLatestBadge');
    if (!wrap) return;

    const dates = Array.isArray(chart?.dates) ? chart.dates : [];
    const deposits = Array.isArray(chart?.deposit_tril) ? chart.deposit_tril.map(safeFinite) : [];
    const credits = Array.isArray(chart?.credit_tril) ? chart.credit_tril.map(safeFinite) : [];
    const vals = Array.isArray(chart?.val_tril) ? chart.val_tril.map(safeFinite) : [];

    if (!dates.length || (!deposits.some((v) => v !== null) && !credits.some((v) => v !== null))) {
      if (badge) badge.textContent = '데이터 준비 중';
      wrap.innerHTML = '<div class="mkt-empty-fallback">예탁금·신용융자 시계열 데이터 준비 중</div>';
      return;
    }

    const n = dates.length;
    const latestDep = deposits[n - 1] ?? null;
    const latestCred = credits[n - 1] ?? null;
    const latestVal = vals[n - 1] ?? null;
    if (badge) {
      badge.textContent = `예탁 ${latestDep !== null ? `${latestDep.toFixed(2)}조` : '-'} · 신용 ${latestCred !== null ? `${latestCred.toFixed(2)}조` : '-'}`;
    }

    const W = 680;
    const padL = 54;
    const padR = 14;
    const plotW = W - padL - padR;
    const trackH = 112;
    const gap = 36;
    const topY = 24;
    const totalH = topY + trackH * 2 + gap + 22;

    const xAt = (i) => padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);

    const buildLineTrack = (series, y0, title, stroke, fillArea, extraBars = null) => {
      const valid = series.filter((v) => v !== null);
      if (!valid.length) return '';
      const rawMin = Math.min(...valid);
      const rawMax = Math.max(...valid);
      const pad = Math.max(0.4, (rawMax - rawMin) * 0.18);
      const lo = rawMin - pad;
      const hi = rawMax + pad;
      const yAt = (v) => y0 + trackH - ((v - lo) / Math.max(0.0001, hi - lo)) * (trackH - 12) - 6;

      const pts = [];
      series.forEach((v, i) => {
        if (v !== null) pts.push({ x: xAt(i), y: yAt(v), v, d: dates[i] });
      });
      const polyPts = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      const areaD = pts.length >= 2
        ? `M ${pts[0].x.toFixed(1)} ${(y0 + trackH).toFixed(1)} L ${pts.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' L ')} L ${pts[pts.length - 1].x.toFixed(1)} ${(y0 + trackH).toFixed(1)} Z`
        : '';

      let barSvg = '';
      if (Array.isArray(extraBars) && extraBars.some((v) => v !== null)) {
        const bMax = Math.max(1, ...extraBars.filter((v) => v !== null));
        const bw = Math.max(5, Math.min(16, (plotW / Math.max(1, n)) * 0.52));
        barSvg = extraBars.map((bv, i) => {
          if (bv === null) return '';
          const bh = (bv / bMax) * (trackH * 0.42);
          return `<rect x="${(xAt(i) - bw / 2).toFixed(1)}" y="${(y0 + trackH - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="#3B82F6" opacity="0.22"><title>${escapeHtml(String(dates[i] || ''))} 거래대금: ${bv.toFixed(2)}조</title></rect>`;
        }).join('');
      }

      const lastP = pts[pts.length - 1];
      const dots = pts.map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.2" fill="${stroke}"><title>${escapeHtml(String(p.d || ''))} ${escapeHtml(title)}: ${p.v.toFixed(2)}조</title></circle>`).join('');

      return `
        <g>
          <text x="${padL}" y="${(y0 - 6).toFixed(1)}" fill="#E2E8F0" font-size="11" font-weight="700">${escapeHtml(title)}</text>
          <text x="${W - padR}" y="${(y0 - 6).toFixed(1)}" text-anchor="end" fill="${stroke}" font-size="10.5" font-weight="700" font-variant-numeric="tabular-nums">최신 ${lastP ? `${lastP.v.toFixed(2)}조` : '-'} (범위 ${rawMin.toFixed(1)}~${rawMax.toFixed(1)}조)</text>
          <rect x="${padL}" y="${y0}" width="${plotW}" height="${trackH}" fill="#0F1520" stroke="#1E293B" stroke-width="1" rx="4" />
          <line x1="${padL}" y1="${(y0 + trackH / 2).toFixed(1)}" x2="${W - padR}" y2="${(y0 + trackH / 2).toFixed(1)}" stroke="#1E293B" stroke-width="1" stroke-dasharray="3 3" />
          <text x="${padL - 5}" y="${(y0 + 11).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="9.5">${hi.toFixed(1)}조</text>
          <text x="${padL - 5}" y="${(y0 + trackH - 3).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="9.5">${lo.toFixed(1)}조</text>
          ${barSvg}
          ${areaD ? `<path d="${areaD}" fill="${fillArea}" />` : ''}
          ${polyPts ? `<polyline points="${polyPts}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />` : ''}
          ${dots}
        </g>
      `;
    };

    const track1 = buildLineTrack(deposits, topY, '고객예탁금 추이 (대기 실탄)', '#10B981', 'rgba(16,185,129,0.12)');
    const track2 = buildLineTrack(credits, topY + trackH + gap, '신용융자 추이 (+ 거래대금 배경막대)', '#F59E0B', 'rgba(245,158,11,0.10)', vals);

    const tickIndices = Array.from(new Set([0, Math.floor((n - 1) / 3), Math.floor(((n - 1) * 2) / 3), n - 1]));
    const xTicks = tickIndices.map((idx) => `<text x="${xAt(idx).toFixed(1)}" y="${totalH - 4}" text-anchor="middle" fill="#94A3B8" font-size="10">${escapeHtml(String(dates[idx] || ''))}</text>`).join('');

    wrap.innerHTML = `
      <div class="mkt-chart-legend">
        <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#10B981;"></span>고객예탁금 (${latestDep !== null ? `${latestDep.toFixed(2)}조` : '-'})</span>
        <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#F59E0B;"></span>신용융자 (${latestCred !== null ? `${latestCred.toFixed(2)}조` : '-'})</span>
        <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:rgba(59,130,246,0.55);"></span>거래대금 (${latestVal !== null ? `${latestVal.toFixed(2)}조` : '-'})</span>
      </div>
      <svg class="mkt-chart-svg" viewBox="0 0 ${W} ${totalH}" role="img" aria-label="고객예탁금 신용융자 거래대금 추이 차트">
        ${track1}
        ${track2}
        ${xTicks}
      </svg>
    `;
  }

  function renderMarketDailyTable(dailyTable) {
    const wrap = $('mktDailyTableWrap');
    const meta = $('mktDailyTableMeta');
    if (!wrap) return;

    const rows = Array.isArray(dailyTable) ? dailyTable.slice(0, 10) : [];
    if (!rows.length) {
      if (meta) meta.textContent = '데이터 준비 중';
      wrap.innerHTML = '<div class="mkt-empty-fallback">일별 수급 스냅샷 데이터 준비 중</div>';
      return;
    }

    if (meta) meta.textContent = `최근 ${rows.length}거래일`;
    const cellHtml = (v) => {
      const n = safeFinite(v);
      const cls = n !== null ? (n > 0 ? 'kr-up' : n < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
      return `<td class="${cls}">${escapeHtml(formatEokSigned(n))}</td>`;
    };

    wrap.innerHTML = `
      <table class="mkt-daily-table">
        <thead>
          <tr>
            <th>거래일</th>
            <th>외인 코스피</th>
            <th>기관 코스피</th>
            <th>외인 선물</th>
            <th>외인 코스닥</th>
            <th>거래대금</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((r) => {
            const vt = safeFinite(r?.val_tril);
            return `
              <tr>
                <td>${escapeHtml(String(r?.date || '-'))}</td>
                ${cellHtml(r?.kp_f)}
                ${cellHtml(r?.kp_inst)}
                ${cellHtml(r?.fut_f)}
                ${cellHtml(r?.kd_f)}
                <td>${vt !== null ? `${vt.toFixed(2)}조` : '-'}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `;
  }

  function renderMarketHistoryAiSubtab(mkt) {
    const aiBody = $('mktAiMlBody');
    const aiBadge = $('mktAiModelBadge');
    const histBody = $('mktHistoryBody');
    const histBadge = $('mktHistoryCycleBadge');

    const aiMl = mkt?.ai_ml && typeof mkt.ai_ml === 'object' ? mkt.ai_ml : null;
    const coach = mkt?.gemini_coach && typeof mkt.gemini_coach === 'object' ? mkt.gemini_coach : null;
    const briefing = mkt?.briefing && typeof mkt.briefing === 'object' ? mkt.briefing : {};
    const history = mkt?.history && typeof mkt.history === 'object' ? mkt.history : null;
    const marketVal = mkt?.valuation?.market && typeof mkt.valuation.market === 'object' ? mkt.valuation.market : null;

    if (aiBody) {
      if (!aiMl || safeFinite(aiMl.bull_prob_20d) === null) {
        if (aiBadge) aiBadge.textContent = '데이터 준비 중';
        aiBody.innerHTML = '<div class="mkt-empty-fallback">AI · ML 확률 및 코멘트 데이터 준비 중</div>';
      } else {
        const prob = safeFinite(aiMl.bull_prob_20d);
        const hiTh = safeFinite(aiMl.high_conf_threshold_pct) ?? 62;
        const loTh = 100 - hiTh;
        const probCls = prob >= hiTh ? 'kr-up' : prob <= loTh ? 'kr-down' : 'kr-warn';
        const meterColor = prob >= hiTh ? '#FF4B5C' : prob <= loTh ? '#3B82F6' : '#F59E0B';
        const sigCode = String(aiMl.signal_code || 'NEUTRAL').toUpperCase();
        const sigPillCls = sigCode === 'BULL' ? 'pill-kr-up' : sigCode === 'BEAR' ? 'pill-kr-down' : 'pill-kr-warn';

        if (aiBadge) {
          aiBadge.textContent = aiMl.last_retrained ? `재학습 ${aiMl.last_retrained}` : (aiMl.model_name || 'AI ML');
        }

        const valAcc = safeFinite(aiMl.val_accuracy);
        const hcAcc = safeFinite(aiMl.high_conf_accuracy);
        const samples = safeFinite(aiMl.train_samples);
        const covPct = safeFinite(aiMl.high_conf_coverage_pct);
        const feats = Array.isArray(aiMl.feature_importance) ? aiMl.feature_importance : [];
        const maxW = Math.max(1, ...feats.map((f) => safeFinite(f?.weight) ?? 0));
        const auditLog = Array.isArray(aiMl.audit_log) ? aiMl.audit_log.slice(0, 6) : [];
        const auditStats = aiMl.audit_stats && typeof aiMl.audit_stats === 'object' ? aiMl.audit_stats : {};

        const coachHtml = coach
          ? `
            <div class="mkt-coach-card">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                <strong>코치 엔진: ${escapeHtml(String(coach.engine_label || coach.model || '-'))}</strong>
                <span class="pill ${coach.enabled ? 'pill-emerald' : 'pill-neutral'}">${escapeHtml(String(coach.status || (coach.enabled ? 'ENABLED' : 'FALLBACK')))}</span>
              </div>
              <div>${escapeHtml(String(aiMl.audit_learning_comment || briefing.audit_learning_note || coach.fallback_reason || '코멘트 데이터 준비 중'))}</div>
            </div>
          `
          : '<div class="mkt-coach-card">AI 코치 메타 데이터 준비 중</div>';

        aiBody.innerHTML = `
          <div class="mkt-ai-hero">
            <div>
              <div class="muted-txt" style="font-size:11px;">${escapeHtml(String(aiMl.model_name || 'ML 20일 상승확률'))}</div>
              <div class="mkt-ai-prob ${probCls}">${prob.toFixed(1)}%</div>
            </div>
            <div style="text-align:right;">
              <span class="pill ${sigPillCls}">${escapeHtml(String(aiMl.signal_label || sigCode))}</span>
              <div class="muted-txt num" style="font-size:10.5px; margin-top:4px;">고신뢰 기준 ≥${hiTh}% / ≤${loTh}%</div>
            </div>
          </div>
          <div class="mkt-ai-meter">
            <div class="mkt-ai-meter-fill" style="width:${Math.min(100, Math.max(0, prob)).toFixed(1)}%; background:${meterColor};"></div>
          </div>
          <div class="mkt-ai-stats" style="margin-top:8px;">
            <div class="mkt-ai-stat-cell"><div class="mkt-ai-stat-lbl">고신뢰 적중률</div><div class="mkt-ai-stat-val">${hcAcc !== null ? `${hcAcc.toFixed(1)}%` : '-'}</div></div>
            <div class="mkt-ai-stat-cell"><div class="mkt-ai-stat-lbl">검증 정확도</div><div class="mkt-ai-stat-val">${valAcc !== null ? `${valAcc.toFixed(1)}%` : '-'}</div></div>
            <div class="mkt-ai-stat-cell"><div class="mkt-ai-stat-lbl">학습 표본</div><div class="mkt-ai-stat-val">${samples !== null ? `${Math.round(samples)}일` : '-'}</div></div>
            <div class="mkt-ai-stat-cell"><div class="mkt-ai-stat-lbl">고신뢰 커버리지</div><div class="mkt-ai-stat-val">${covPct !== null ? `${covPct.toFixed(1)}%` : '-'}</div></div>
          </div>
          ${aiMl.ai_comment ? `<div class="mkt-ai-comment">${escapeHtml(String(aiMl.ai_comment))}</div>` : ''}
          ${coachHtml}
          ${feats.length ? `
            <div class="mkt-guide-title" style="margin-bottom:6px;">핵심 피처 중요도 (%)</div>
            <div class="mkt-feat-list">
              ${feats.map((f) => {
                const w = safeFinite(f?.weight);
                const pct = w !== null ? Math.min(100, (w / maxW) * 100) : 0;
                const catCls = String(f?.category || '') === 'valuation' ? 'cat-val' : '';
                return `
                  <div class="mkt-feat-row">
                    <span class="mkt-feat-lbl">${escapeHtml(String(f?.label || f?.key || '-'))}</span>
                    <div class="mkt-feat-track"><div class="mkt-feat-fill ${catCls}" style="width:${pct.toFixed(1)}%;"></div></div>
                    <span class="mts-num" style="text-align:right; color:#E2E8F0;">${w !== null ? `${w.toFixed(1)}%` : '-'}</span>
                  </div>
                `;
              }).join('')}
            </div>
          ` : ''}
          ${auditLog.length ? `
            <div class="mkt-guide-title" style="margin-bottom:5px;">최근 오답노트 검증 로그 (누적 ${safeFinite(auditStats.total_logged) ?? auditLog.length}건 · 대기 ${safeFinite(auditStats.pending) ?? auditLog.length}건)</div>
            <div class="mkt-table-scroll">
              <table class="mkt-daily-table" style="min-width:340px;">
                <thead><tr><th>기준일</th><th>상승확률</th><th>판정</th><th>실제 20D</th><th>결과</th></tr></thead>
                <tbody>
                  ${auditLog.map((row) => {
                    const p = safeFinite(row?.pred_prob);
                    const ar = safeFinite(row?.actual_ret);
                    return `
                      <tr>
                        <td>${escapeHtml(String(row?.date || '-'))}</td>
                        <td>${p !== null ? `${p.toFixed(1)}%` : '-'}</td>
                        <td>${escapeHtml(String(row?.pred_dir || '-'))}</td>
                        <td>${ar !== null ? fmtPct(ar, 1) : '대기중'}</td>
                        <td>${escapeHtml(String(row?.result || '-'))}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          ` : ''}
        `;
      }
    }

    if (histBody) {
      if (!history) {
        if (histBadge) histBadge.textContent = '데이터 준비 중';
        histBody.innerHTML = '<div class="mkt-empty-fallback">역사적 유사 국면 데이터 준비 중</div>';
      } else {
        const stage = safeFinite(history.cycle_stage);
        if (histBadge) histBadge.textContent = stage !== null ? `사이클 ${Math.round(stage)}단계` : '사이클 매칭';

        const axesObj = history.current_axes && typeof history.current_axes === 'object' ? history.current_axes : {};
        const axesEntries = Object.entries(axesObj);
        const axesHtml = axesEntries.length
          ? `
            <div class="mkt-guide-title" style="margin-bottom:6px;">현재 5축 수급 포지션 (-2.0 ~ +2.0)</div>
            <div class="mkt-axes-list">
              ${axesEntries.map(([k, rawV]) => {
                const v = safeFinite(rawV);
                const w = v !== null ? Math.min(50, (Math.abs(v) / 2.2) * 50) : 0;
                const fillCls = v !== null && v >= 0 ? 'buy' : 'sell';
                const valCls = v !== null ? (v > 0 ? 'kr-up' : v < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
                return `
                  <div class="mts-flow-row">
                    <span class="mts-flow-lbl">${escapeHtml(k)}</span>
                    <div class="mts-bar-track">
                      <span class="mts-bar-center"></span>
                      ${w > 0 ? `<span class="mts-bar-fill ${fillCls}" style="width:${w.toFixed(1)}%;"></span>` : ''}
                    </div>
                    <span class="mts-bar-val ${valCls}">${v !== null ? `${v > 0 ? '+' : ''}${v.toFixed(2)}` : '-'}</span>
                  </div>
                `;
              }).join('')}
            </div>
          `
          : '';

        const matches = Array.isArray(history.top_matches) ? history.top_matches : [];
        const matchesHtml = matches.length
          ? `
            <div class="mkt-guide-title" style="margin-bottom:6px;">역사적 유사 국면 TOP ${matches.length}</div>
            <div class="mkt-match-list">
              ${matches.map((m) => {
                const sim = safeFinite(m?.similarity);
                return `
                  <article class="mkt-match-card">
                    <div class="mkt-match-head">
                      <div class="mkt-match-title">${escapeHtml(String(m?.title || '-'))}</div>
                      <span class="pill pill-kr-up num">${sim !== null ? `유사도 ${sim.toFixed(1)}%` : '-'}</span>
                    </div>
                    <div class="mkt-match-period">${escapeHtml(String(m?.period || '-'))}${m?.region ? ` · ${escapeHtml(String(m.region))}` : ''}</div>
                    <div class="mkt-match-body">${escapeHtml(String(m?.summary || m?.match_point || ''))}</div>
                    <div class="mkt-match-rets">
                      <div class="mkt-ret-chip"><span>3개월 후</span><strong>${escapeHtml(String(m?.after_3m ?? '-'))}</strong></div>
                      <div class="mkt-ret-chip"><span>6개월 후</span><strong>${escapeHtml(String(m?.after_6m ?? '-'))}</strong></div>
                      <div class="mkt-ret-chip"><span>12개월 후</span><strong>${escapeHtml(String(m?.after_12m ?? '-'))}</strong></div>
                    </div>
                    ${m?.lesson ? `<div class="mkt-match-lesson">교훈: ${escapeHtml(String(m.lesson))}</div>` : ''}
                  </article>
                `;
              }).join('')}
            </div>
          `
          : '<div class="mkt-empty-fallback">유사 국면 매칭 데이터 준비 중</div>';

        const valMarketHtml = marketVal
          ? `
            <div class="mkt-coach-card" style="margin-top:10px; margin-bottom:0;">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; margin-bottom:4px;">
                <strong>시장 밸류에이션: ${escapeHtml(String(marketVal.grade || '-'))}</strong>
                <span class="pill pill-neutral num">${safeFinite(marketVal.valuation_score) !== null ? `${Math.round(safeFinite(marketVal.valuation_score))}점` : '-'}</span>
              </div>
              <div>${escapeHtml(String(marketVal.comment || ''))}</div>
            </div>
          `
          : '';

        histBody.innerHTML = `
          <div class="mkt-cycle-banner">
            <div class="mkt-cycle-name">${escapeHtml(String(history.cycle_name || '국면 정보 준비 중'))}</div>
            <div class="mkt-cycle-desc">${escapeHtml(String(history.cycle_desc || ''))}</div>
          </div>
          ${axesHtml}
          ${matchesHtml}
          ${valMarketHtml}
        `;
      }
    }
  }

  function setMarketSubTab(subKey) {
    const valid = ['briefing', 'chart', 'history_ai', 'briefings'];
    const target = valid.includes(subKey) ? subKey : 'briefing';
    state.hub.marketSubTab = target;
    $('marketSubTabBar')?.querySelectorAll('[data-market-subtab]').forEach((btn) => {
      const isAct = btn.dataset.marketSubtab === target;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    valid.forEach((k) => {
      const pane = $(`mktSub-${k}`);
      if (!pane) return;
      const isAct = k === target;
      pane.classList.toggle('active', isAct);
      pane.hidden = !isAct;
    });
    if (target === 'briefings' && window.TrackRadarBriefingsView) {
      window.TrackRadarBriefingsView.mount($('briefingsViewContainer'));
    }
    renderMarketTab();
  }

  function renderMarketTab() {
    const mkt = state.hub.marketData || {};
    const briefing = mkt.briefing || {};
    const kpi = mkt.kpi || {};
    const aiMl = mkt.ai_ml || {};
    const marketVal = mkt.valuation?.market || {};
    const dailyTable = Array.isArray(mkt.daily_table) ? mkt.daily_table : [];
    const flowMacro = state.agent.flow?.macro_liquidity || {};
    const drivers = Array.isArray(state.agent.flow?.driver_flow_signals) ? state.agent.flow.driver_flow_signals : [];

    // 서브탭 활성 상태 동기화
    const validSubs = ['briefing', 'chart', 'history_ai', 'briefings'];
    const activeSub = validSubs.includes(state.hub.marketSubTab) ? state.hub.marketSubTab : 'briefing';
    $('marketSubTabBar')?.querySelectorAll('[data-market-subtab]').forEach((btn) => {
      const isAct = btn.dataset.marketSubtab === activeSub;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    validSubs.forEach((k) => {
      const pane = $(`mktSub-${k}`);
      if (!pane) return;
      pane.classList.toggle('active', k === activeSub);
      pane.hidden = k !== activeSub;
    });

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
    if ($('mktTradeDateBadge')) {
      $('mktTradeDateBadge').textContent = `기준일 ${tradeDate}`;
    }

    // 1) 대형 유동성 점수 게이지 (0~100 SVG Arc)
    const liqScore = safeFinite(briefing.score ?? flowMacro.liquidity_score ?? state.macro.score);
    if ($('mktLiquidityScore')) {
      $('mktLiquidityScore').textContent = liqScore !== null ? String(Math.round(liqScore)) : '-';
    }
    const gaugeArc = $('mktGaugeArc');
    if (gaugeArc) {
      const arcLen = 282.743;
      const pct = liqScore !== null ? Math.min(100, Math.max(0, liqScore)) / 100 : 0;
      gaugeArc.setAttribute('stroke-dashoffset', (arcLen * (1 - pct)).toFixed(2));
      const strokeColor = liqScore === null
        ? '#7C8BA1'
        : liqScore >= 70
          ? '#10B981'
          : liqScore >= 50
            ? '#F59E0B'
            : '#3B82F6';
      gaugeArc.setAttribute('stroke', strokeColor);
    }

    const phase = String(briefing.phase || flowMacro.phase || state.macro.phase || '').toUpperCase();
    const phaseMeta = phase === 'BULL'
      ? { label: 'BULL · 강세', cls: 'pill-kr-up' }
      : phase === 'BEAR'
        ? { label: 'BEAR · 약세', cls: 'pill-kr-down' }
        : phase === 'TRANSITION'
          ? { label: 'TRANSITION · 전환', cls: 'pill-kr-warn' }
          : { label: '국면 미확인', cls: 'pill-neutral' };
    if ($('mktPhaseBadge')) {
      $('mktPhaseBadge').textContent = phaseMeta.label;
      $('mktPhaseBadge').className = `pill ${phaseMeta.cls}`;
    }

    const macroSig = normalizeMacroSignal(flowMacro.macro_signal || state.macro.signal, 'REDUCE');
    const brakeCls = macroSig === 'ALLOW' ? 'pill-emerald' : macroSig === 'BLOCK' ? 'pill-kr-down' : 'pill-kr-warn';
    const brakeKo = macroSig === 'ALLOW' ? '진입허용' : macroSig === 'BLOCK' ? '신규보류' : '비중축소';
    if ($('mktBrakeBadge')) {
      $('mktBrakeBadge').textContent = `${macroSig} · ${brakeKo}`;
      $('mktBrakeBadge').className = `pill ${brakeCls}`;
    }

    // 2) 매크로 브레이크 3단 시그널 바
    $('mktBrake3Seg')?.querySelectorAll('[data-brake-seg]').forEach((seg) => {
      seg.classList.toggle('active', seg.dataset.brakeSeg === macroSig);
    });

    const hystApplied = Boolean(flowMacro.hysteresis_applied);
    const prevSig = flowMacro.prev_macro_signal ? normalizeMacroSignal(flowMacro.prev_macro_signal, '') : '';
    const th = flowMacro.hysteresis_thresholds || {};
    const allowIn = safeFinite(th.allow_enter) ?? 72;
    const allowOut = safeFinite(th.allow_exit) ?? 67;
    const redIn = safeFinite(th.reduce_enter) ?? 52;
    const redOut = safeFinite(th.reduce_exit) ?? 47;

    if ($('mktHystStatus')) {
      $('mktHystStatus').textContent = hystApplied
        ? `히스테리시스 완충 유지${prevSig ? ` (${prevSig})` : ''}`
        : `표준 컷오프 판정 (${macroSig})`;
    }
    if ($('mktHystRules')) {
      $('mktHystRules').textContent = `진입 ${allowIn}/${redIn} · 이탈 ${allowOut}/${redOut}`;
    }
    if ($('mktVerdictTitle')) {
      $('mktVerdictTitle').textContent = briefing.verdict_title || `${macroSig} ${brakeKo}`;
    }

    // 2-b) 한줄 결론 & 당일/주간 수급 브리핑 요약
    const verdictBox = $('mktBriefingVerdictBox');
    if (verdictBox) {
      const vTitle = briefing.verdict_title || `${macroSig} · ${brakeKo}`;
      const vMsg = briefing.verdict_msg || '';
      const todayMsg = briefing.today_msg || '';
      const weekMsg = briefing.week_msg || '';
      if (!vMsg && !todayMsg && !weekMsg) {
        verdictBox.innerHTML = '<div class="muted-txt">수급 브리핑 요약 데이터 준비 중</div>';
      } else {
        verdictBox.innerHTML = `
          <div class="mkt-verdict-headline">${escapeHtml(vTitle)}</div>
          ${vMsg ? `<div>${escapeHtml(vMsg)}</div>` : ''}
          ${(todayMsg || weekMsg) ? `
            <div class="mkt-verdict-sub">
              ${todayMsg ? `<div><strong>당일 수급:</strong> ${escapeHtml(todayMsg)}</div>` : ''}
              ${weekMsg ? `<div><strong>5일 추세:</strong> ${escapeHtml(weekMsg)}</div>` : ''}
            </div>
          ` : ''}
        `;
      }
    }

    // 3) 외인·기관 수급 막대 (market_data.json daily_table 실데이터 기반)
    const barsEl = $('mktFlowBars');
    if (barsEl) {
      if (!dailyTable.length) {
        barsEl.innerHTML = '<div class="mts-compact-item muted-txt">외인·기관 수급 데이터(daily_table) 없음</div>';
      } else {
        const d0 = dailyTable[0] || {};
        const last5 = dailyTable.slice(0, 5);
        const sumField = (k) => last5.reduce((acc, row) => acc + (safeFinite(row[k]) ?? 0), 0);
        const rows = [
          { lbl: `당일 외인 (${d0.date || '-'})`, val: safeFinite(d0.kp_f) },
          { lbl: `당일 기관 (${d0.date || '-'})`, val: safeFinite(d0.kp_inst) },
          { lbl: `당일 선물 (${d0.date || '-'})`, val: safeFinite(d0.fut_f) },
          { lbl: '5일 외인 코스피', val: sumField('kp_f') },
          { lbl: '5일 기관 코스피', val: sumField('kp_inst') },
          { lbl: '5일 외인 코스닥', val: sumField('kd_f') }
        ];
        const maxAbs = Math.max(1000, ...rows.map((r) => Math.abs(r.val ?? 0)));
        barsEl.innerHTML = rows.map((r) => {
          const v = r.val;
          const isBuy = v !== null && v > 0;
          const isSell = v !== null && v < 0;
          const w = v !== null ? Math.max(3, Math.min(50, (Math.abs(v) / maxAbs) * 50)) : 0;
          const valCls = isBuy ? 'kr-up' : isSell ? 'kr-down' : 'muted-txt';
          const fillCls = isBuy ? 'buy' : 'sell';
          return `
            <div class="mts-flow-row">
              <span class="mts-flow-lbl">${escapeHtml(r.lbl)}</span>
              <div class="mts-bar-track">
                <span class="mts-bar-center"></span>
                ${w > 0 ? `<span class="mts-bar-fill ${fillCls}" style="width:${w.toFixed(1)}%;"></span>` : ''}
              </div>
              <span class="mts-bar-val ${valCls}">${escapeHtml(formatEokSigned(v))}</span>
            </div>
          `;
        }).join('');
      }
    }

    // 4) 핵심 시장 KPI 스트립
    if ($('mktAiSignalBadge')) {
      const bp = safeFinite(aiMl.bull_prob_20d);
      $('mktAiSignalBadge').textContent = bp !== null ? `AI 20D ${bp.toFixed(1)}%` : 'AI 20D -';
      $('mktAiSignalBadge').className = `pill num ${bp !== null ? (bp >= 58 ? 'pill-kr-up' : bp <= 42 ? 'pill-kr-down' : 'pill-kr-warn') : 'pill-neutral'}`;
    }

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
      const valTril = safeFinite(kpi.total_val_tril);
      const yieldGap = safeFinite(marketVal.yield_gap);
      const kospiPbr = safeFinite(marketVal.kospi_pbr);

      const cells = [
        {
          name: 'KOSPI',
          val: kospi !== null ? kospi.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) : '-',
          chg: fmtPctOpt(kospiPct, 2),
          cls: kospiPct !== null ? (kospiPct > 0 ? 'kr-up' : kospiPct < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt'
        },
        {
          name: 'KOSDAQ',
          val: kosdaq !== null ? kosdaq.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) : '-',
          chg: fmtPctOpt(kosdaqPct, 2),
          cls: kosdaqPct !== null ? (kosdaqPct > 0 ? 'kr-up' : kosdaqPct < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt'
        },
        {
          name: '원/달러',
          val: usdkrw !== null ? `${usdkrw.toLocaleString('ko-KR', { maximumFractionDigits: 1 })}` : '-',
          chg: 'KRW',
          cls: 'muted-txt'
        },
        {
          name: '거래대금',
          val: valTril !== null ? `${valTril.toFixed(2)}조` : '-',
          chg: '당일 회전',
          cls: 'muted-txt'
        },
        {
          name: '고객예탁금',
          val: dep !== null ? `${dep.toFixed(2)}조` : '-',
          chg: '대기 실탄',
          cls: 'kr-emerald'
        },
        {
          name: '신용융자',
          val: cred !== null ? `${cred.toFixed(2)}조` : '-',
          chg: '레버리지',
          cls: 'muted-txt'
        },
        {
          name: '신용비율',
          val: credRatio !== null ? `${credRatio.toFixed(1)}%` : '-',
          chg: credRatio !== null && credRatio >= 35 ? '과열 경계' : '건전 구간',
          cls: credRatio !== null && credRatio >= 35 ? 'kr-warn' : 'kr-emerald'
        },
        {
          name: '일드갭 / PBR',
          val: yieldGap !== null ? `${yieldGap > 0 ? '+' : ''}${yieldGap.toFixed(2)}%p` : '-',
          chg: kospiPbr !== null ? `PBR ${kospiPbr.toFixed(2)}x` : '-',
          cls: yieldGap !== null && yieldGap > 0 ? 'kr-up' : 'muted-txt'
        }
      ];

      kpiGrid.innerHTML = cells.map((c) => `
        <div class="mts-kpi-cell">
          <div class="mts-kpi-name">${escapeHtml(c.name)}</div>
          <div class="mts-kpi-val">${escapeHtml(c.val)}</div>
          <div class="mts-kpi-chg ${c.cls}">${escapeHtml(c.chg)}</div>
        </div>
      `).join('');
    }

    const guideBox = $('mktActionGuideBox');
    if (guideBox) {
      const guides = Array.isArray(briefing.action_guide) ? briefing.action_guide.filter(Boolean) : [];
      if (guides.length) {
        guideBox.style.display = 'block';
        guideBox.innerHTML = `
          <div class="mkt-guide-title">오늘의 대응 가이드</div>
          <ul class="mkt-guide-list">
            ${guides.map((g) => `<li>${escapeHtml(String(g))}</li>`).join('')}
          </ul>
        `;
      } else {
        guideBox.style.display = 'none';
      }
    }

    // 4-b) 장전 오버나이트 결론 카드
    renderMarketOvernightCard();

    // 5) 체크리스트 & 드라이버 수급 강도 (고밀도 1행 요약)
    const chkEl = $('mktChecklist');
    if (chkEl) {
      const list = Array.isArray(briefing.checklist) ? briefing.checklist : [];
      chkEl.innerHTML = list.length
        ? list.map((c) => {
          const st = String(c.status || '').toUpperCase();
          const stCls = st === 'PASS' ? 'pill-emerald' : st === 'FAIL' ? 'pill-kr-down' : 'pill-kr-warn';
          return `
            <div class="mts-compact-item">
              <div class="mts-compact-item-l">
                <div class="mts-compact-item-title">${escapeHtml(c.title || '-')}</div>
                <div class="mts-compact-item-sub">${escapeHtml(c.detail || '')}</div>
              </div>
              <span class="pill ${stCls}">${escapeHtml(st || '-')}</span>
            </div>
          `;
        }).join('')
        : '<div class="mts-compact-item muted-txt">체크리스트 데이터 없음</div>';
    }

    if ($('mktDriverCountBadge')) {
      $('mktDriverCountBadge').textContent = drivers.length ? `${drivers.length}개 드라이버` : '대기';
    }
    const drvGrid = $('mktDriverGrid');
    if (drvGrid) {
      drvGrid.innerHTML = drivers.length
        ? drivers.map((d) => {
          const strVal = safeFinite(d.strength);
          const strCls = strVal !== null && strVal >= 70 ? 'pill-kr-up' : strVal !== null && strVal >= 50 ? 'pill-kr-warn' : 'pill-kr-down';
          const fDir = formatFlowDirKo(d.foreign_flow_dir);
          const iDir = formatFlowDirKo(d.inst_flow_dir);
          const shortName = String(d.name || d.driver_id || '-').split('·')[0].trim();
          return `
            <div class="mts-compact-item">
              <div class="mts-compact-item-l">
                <div class="mts-compact-item-title">${escapeHtml(shortName)}</div>
                <div class="mts-compact-item-sub">외 <span class="${fDir.cls}">${fDir.label}</span> · 기 <span class="${iDir.cls}">${iDir.label}</span></div>
              </div>
              <span class="pill ${strCls} num">${strVal !== null ? `${strVal}점` : '-'}</span>
            </div>
          `;
        }).join('')
        : '<div class="mts-compact-item muted-txt">드라이버 수급 스냅샷 대기 중</div>';
    }

    // 6) 서브탭 2 (수급 차트 SVG) & 서브탭 3 (역사·AI 조회) 렌더링
    renderMarketFlowSvg(dailyTable);
    renderMarketLiquiditySvg(mkt.chart || {});
    renderMarketDailyTable(dailyTable);
    renderMarketHistoryAiSubtab(mkt);
  }

  function resolveStockDetailData(ticker, fallbackName = '') {
    const tk = ValEngine.padTicker(ticker || '');
    const fl = getFlowSignalByTicker(tk);
    const valAgent = state.agent.valuation || {};
    const valAgentItem = [
      ...(Array.isArray(valAgent.portfolio_diagnostics) ? valAgent.portfolio_diagnostics : []),
      ...(Array.isArray(valAgent.sector_undervalued_top10) ? valAgent.sector_undervalued_top10 : [])
    ].find((x) => ValEngine.padTicker(x.ticker || '') === tk) || null;
    const riskItem = (Array.isArray(state.agent.risk?.stock_recommendations) ? state.agent.risk.stock_recommendations : [])
      .find((x) => ValEngine.padTicker(x.ticker || '') === tk) || null;
    const valSnap = findValuationByTicker(tk);
    const uniEntry = typeof ValEngine.getUniverseIndexEntry === 'function' ? ValEngine.getUniverseIndexEntry(tk) : null;
    const consEntry = typeof ValEngine.getConsensusCacheEntry === 'function' ? ValEngine.getConsensusCacheEntry(tk) : null;

    // valuation.js 읽기 전용 계산 호출 (valuation.js 미수정!)
    let evaluated = valSnap || null;
    if (!evaluated && (uniEntry || consEntry)) {
      try {
        const baseObj = { ...(uniEntry || {}), ...(consEntry || {}), ticker: tk };
        evaluated = ValEngine.evaluateStockRecord(baseObj, baseObj, ValEngine.DEFAULT_REQ_RETURN_PCT, normalizeMacroSignal(state.macro.signal));
      } catch {
        evaluated = null;
      }
    }

    const t1 = valAgentItem?.tier1_valuation || {};
    const name = fl?.name || riskItem?.name || valAgentItem?.name || evaluated?.name || uniEntry?.name || fallbackName || tk;
    const price = safeFinite(riskItem?.current_price ?? fl?.current_price ?? valAgentItem?.current_price ?? evaluated?.price ?? uniEntry?.price);
    const fair = safeFinite(t1.fair_value ?? riskItem?.tier1_fair_value ?? evaluated?.forward_fair_value ?? evaluated?.fair_price);
    const upside = safeFinite(t1.upside_pct ?? riskItem?.tier1_upside_pct ?? evaluated?.forward_upside_pct ?? evaluated?.upside_pct);

    const srim = safeFinite(evaluated?.forward_srim_price ?? evaluated?.srim_price ?? t1.models?.srim);
    const perModel = safeFinite(evaluated?.forward_per_price ?? evaluated?.per_price ?? t1.models?.target_per);
    const pbrModel = safeFinite(evaluated?.forward_pbr_price ?? evaluated?.pbr_price ?? t1.models?.pbr_roe);

    let tier2 = valAgentItem?.tier2_projection || null;
    if (!tier2 && evaluated && typeof ValEngine.computeReratingProjection === 'function') {
      try {
        tier2 = ValEngine.computeReratingProjection(evaluated, null, normalizeMacroSignal(state.macro.signal));
      } catch {
        tier2 = null;
      }
    }

    const tech = fl?.technical || {};
    const sf = fl?.stock_flow || {};
    return {
      ticker: tk,
      name,
      sector: riskItem?.sector_label || fl?.driver_name || uniEntry?.sector || evaluated?.sector || '',
      is_etf: Boolean(riskItem?.is_etf),
      price,
      fair,
      upside,
      srim,
      perModel,
      pbrModel,
      tier2,
      flow: fl,
      risk: riskItem,
      tech,
      sf,
      evaluated
    };
  }

  function buildStockDetailHtml(ticker, fallbackName = '', isSheet = false) {
    if (!ticker) {
      return `
        <div class="empty-box" style="padding:26px 14px;">
          <p>종목을 선택하면 적정주가·기술지표·실수급 상세가 표시됩니다.</p>
        </div>
      `;
    }
    const d = resolveStockDetailData(ticker, fallbackName);
    const upCls = d.upside !== null ? (d.upside > 0 ? 'kr-up' : d.upside < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
    const d20 = fmtPctOpt(d.tech.disparity_20d_pct ?? d.flow?.disparity_20d_pct, 1);
    const d60 = fmtPctOpt(d.tech.disparity_60d_pct ?? d.flow?.disparity_60d_pct, 1);
    const slope = safeFinite(d.tech.ma20_slope_5d_pct);
    const obv = d.tech.obv_trend_20d || '-';
    const vcp = safeFinite(d.tech.vcp_contraction_ratio);
    const udVol = safeFinite(d.tech.up_down_vol_ratio_20d);
    const fNet = safeFinite(d.sf.stock_foreign_5d_net);
    const iNet = safeFinite(d.sf.stock_inst_5d_net);
    const fConsec = safeFinite(d.sf.foreign_consec_buy_days);
    const iConsec = safeFinite(d.sf.inst_consec_buy_days);

    const obvCls = obv === 'UP' ? 'kr-up' : obv === 'DOWN' ? 'kr-down' : 'muted-txt';
    const slopeCls = slope !== null ? (slope > 0 ? 'kr-up' : slope < -1 ? 'kr-down' : 'muted-txt') : 'muted-txt';
    const fCls = fNet !== null ? (fNet > 0 ? 'kr-up' : fNet < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
    const iCls = iNet !== null ? (iNet > 0 ? 'kr-up' : iNet < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';

    const t2y1 = safeFinite(d.tier2?.['1Y']?.explosive ?? d.tier2?.horizons?.['1Y']?.explosive);
    const t2y2 = safeFinite(d.tier2?.['2Y']?.explosive ?? d.tier2?.horizons?.['2Y']?.explosive);
    const t2y3 = safeFinite(d.tier2?.['3Y']?.explosive ?? d.tier2?.horizons?.['3Y']?.explosive ?? d.risk?.tier2_3y_explosive);
    const activeDetailTab = state.hub.detailSubTab === 'forecast' ? 'forecast' : 'summary';

    return `
      <div class="mts-detail-head">
        <div>
          <div class="mts-row-title">
            <strong style="font-size:15px;">${escapeHtml(d.name)}</strong>
            <span class="mts-row-code mts-num">${escapeHtml(d.ticker)}</span>
            ${d.sector ? `<span class="mbadge mbadge-muted">${escapeHtml(d.sector)}</span>` : ''}
          </div>
          <div class="mts-micro-badges" style="margin-top:5px;">
            ${renderMicroFlowBadges(d.flow)}
            ${d.flow?.flow_score !== undefined && d.flow?.flow_score !== null ? `<span class="mbadge mbadge-proxy mts-num">수급 ${Math.round(Number(d.flow.flow_score))}점</span>` : ''}
          </div>
        </div>
        <div style="text-align:right;">
          <div class="mts-price" style="font-size:16px;">${fmtKRWOpt(d.price)}</div>
          <div class="mts-pct ${upCls}">${d.is_etf ? 'ETF 별도' : (d.upside !== null ? `적정대비 ${fmtPct(d.upside, 1)}` : '괴리 미산출')}</div>
          ${isSheet ? '<button type="button" class="btn-sm" data-close-detail-sheet="1" style="margin-top:4px;">닫기 ✕</button>' : ''}
        </div>
      </div>

      <div class="mts-detail-subtabs" role="tablist" aria-label="종목 상세 서브탭">
        <button type="button" class="mts-detail-subtab-btn ${activeDetailTab === 'summary' ? 'active' : ''}" role="tab" aria-selected="${activeDetailTab === 'summary' ? 'true' : 'false'}" data-detail-subtab="summary" data-detail-ticker="${escapeHtml(d.ticker)}" data-detail-name="${escapeHtml(d.name)}">종목 요약</button>
        <button type="button" class="mts-detail-subtab-btn ${activeDetailTab === 'forecast' ? 'active' : ''}" role="tab" aria-selected="${activeDetailTab === 'forecast' ? 'true' : 'false'}" data-detail-subtab="forecast" data-detail-ticker="${escapeHtml(d.ticker)}" data-detail-name="${escapeHtml(d.name)}">예측 차트</button>
      </div>

      <div class="mts-detail-summary-pane" data-detail-pane="summary" ${activeDetailTab !== 'summary' ? 'hidden' : ''}>
        <div class="mts-detail-grid">
          <div class="mts-det-tile">
            <div class="mts-det-lbl">1층 선행 적정주가</div>
            <div class="mts-det-val ${upCls}">${d.is_etf ? 'ETF 별도 기준' : fmtKRWOpt(d.fair, '산출 불가')}</div>
            <div class="mts-det-sub mts-num">S-RIM ${fmtKRWOpt(d.srim)} · PER ${fmtKRWOpt(d.perModel)}</div>
          </div>
          <div class="mts-det-tile">
            <div class="mts-det-lbl">PBR-ROE · 추세상태</div>
            <div class="mts-det-val">${fmtKRWOpt(d.pbrModel)}</div>
            <div class="mts-det-sub">${escapeHtml(formatTrendStateKo(d.tech.trend_alignment_state || d.flow?.trend_alignment_state))}</div>
          </div>
          <div class="mts-det-tile">
            <div class="mts-det-lbl">20일 / 60일 이격률</div>
            <div class="mts-det-val mts-num">${d20} / ${d60}</div>
            <div class="mts-det-sub">20일선 기울기 <strong class="${slopeCls}">${slope !== null ? `${slope > 0 ? '+' : ''}${slope.toFixed(2)}%` : '-'}</strong></div>
          </div>
          <div class="mts-det-tile">
            <div class="mts-det-lbl">OBV · VCP · 거래량비</div>
            <div class="mts-det-val mts-num"><span class="${obvCls}">${escapeHtml(obv)}</span> · ${vcp !== null ? vcp.toFixed(2) : '-'}</div>
            <div class="mts-det-sub">상승/하락 거래량비 ${udVol !== null ? `${udVol.toFixed(2)}x` : '-'}</div>
          </div>
          <div class="mts-det-tile">
            <div class="mts-det-lbl">외국인 5일 순매수</div>
            <div class="mts-det-val ${fCls}">${formatSharesSigned(fNet)}</div>
            <div class="mts-det-sub">${fConsec !== null && fConsec > 0 ? `연속 순매수 ${Math.round(fConsec)}일` : '실수급 집계 기준'}</div>
          </div>
          <div class="mts-det-tile">
            <div class="mts-det-lbl">기관 5일 순매수</div>
            <div class="mts-det-val ${iCls}">${formatSharesSigned(iNet)}</div>
            <div class="mts-det-sub">${iConsec !== null && iConsec > 0 ? `연속 순매수 ${Math.round(iConsec)}일` : '실수급 집계 기준'}</div>
          </div>
        </div>

        ${(t2y1 || t2y2 || t2y3) ? `
          <div class="mts-tier2-mini">
            <div class="mts-det-tile">
              <div class="mts-det-lbl">1Y 폭발 전망</div>
              <div class="mts-det-val kr-up">${fmtKRWOpt(t2y1)}</div>
            </div>
            <div class="mts-det-tile">
              <div class="mts-det-lbl">2Y 폭발 전망</div>
              <div class="mts-det-val kr-up">${fmtKRWOpt(t2y2)}</div>
            </div>
            <div class="mts-det-tile">
              <div class="mts-det-lbl">3Y 폭발 전망</div>
              <div class="mts-det-val kr-up">${fmtKRWOpt(t2y3)}</div>
            </div>
          </div>
        ` : ''}
      </div>

      <div class="mts-detail-forecast-pane" data-detail-pane="forecast" data-fc-mount-ticker="${escapeHtml(d.ticker)}" data-fc-mount-name="${escapeHtml(d.name)}" ${activeDetailTab !== 'forecast' ? 'hidden' : ''}></div>

      <div class="mts-detail-actions">
        <button type="button" class="btn-sm primary" data-detail-calc-ticker="${escapeHtml(d.ticker)}" data-detail-calc-name="${escapeHtml(d.name)}">🧮 계산기 정밀편집</button>
        <button type="button" class="btn-sm" data-detail-enroll-ticker="${escapeHtml(d.ticker)}" data-detail-enroll-name="${escapeHtml(d.name)}">+ 추적보드 편입</button>
      </div>
    `;
  }

  function mountDetailForecastIfActive(containerEl) {
    if (!containerEl || state.hub.detailSubTab !== 'forecast') return;
    const mountEl = containerEl.querySelector('[data-fc-mount-ticker]');
    if (!mountEl || !window.TrackRadarForecastView) return;
    const tk = mountEl.getAttribute('data-fc-mount-ticker');
    const nm = mountEl.getAttribute('data-fc-mount-name') || '';
    if (!tk) return;
    const detailData = resolveStockDetailData(tk, nm);
    window.TrackRadarForecastView.mount(mountEl, detailData, {
      risk: state.agent.risk,
      flow: state.agent.flow,
      feedback: state.hub.feedback
    });
  }

  function openStockDetail(ticker, name, preferInlineTarget = null) {
    const tk = ValEngine.padTicker(ticker || '');
    if (!tk) return;
    state.hub.selectedTicker = tk;
    recordRecentStock(tk, name);

    // PC 분할 패널 또는 검색 상세 패널 갱신
    if (preferInlineTarget && $(preferInlineTarget)) {
      $(preferInlineTarget).innerHTML = buildStockDetailHtml(tk, name, false);
      mountDetailForecastIfActive($(preferInlineTarget));
      if (window.innerWidth >= 1200) return;
    }

    if (window.innerWidth >= 1200 && state.activeTab === 'radar' && $('radarDetailPanel')) {
      $('radarDetailPanel').innerHTML = buildStockDetailHtml(tk, name, false);
      mountDetailForecastIfActive($('radarDetailPanel'));
      $('radarStockList')?.querySelectorAll('.mts-stock-row').forEach((r) => {
        r.classList.toggle('selected', r.dataset.radarTicker === tk);
      });
      return;
    }

    // 모바일(또는 기타 탭)에서는 하단 슬라이드 상세 시트 열기
    const sheet = $('stockDetailSheet');
    const body = $('stockDetailSheetBody');
    if (sheet && body) {
      body.innerHTML = buildStockDetailHtml(tk, name, true);
      mountDetailForecastIfActive(body);
      sheet.classList.add('open');
      sheet.setAttribute('aria-hidden', 'false');
    }
  }

  function closeStockDetailSheet() {
    const sheet = $('stockDetailSheet');
    if (sheet) {
      sheet.classList.remove('open');
      sheet.setAttribute('aria-hidden', 'true');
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

    const earlyUpStates = new Set(['REVERSAL_TO_ALIGNED', 'ALIGNED_UP_EARLY', 'BASE_LINE_SUPPORT', 'MA20_SUPPORT']);

    return Array.from(byTicker.values()).map((row) => {
      const fl = row.flow || getFlowSignalByTicker(row.ticker);
      const srcMeta = getFlowSourceMeta(fl?.flow_source);
      const trendState = fl?.technical?.trend_alignment_state || fl?.trend_alignment_state || null;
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
        early_up_flag: Boolean(fl?.technical?.trend_candidate_flag || earlyUpStates.has(String(trendState || '').toUpperCase())),
        trend_state: trendState,
        disparity_20d_pct: safeFinite(fl?.technical?.disparity_20d_pct ?? fl?.disparity_20d_pct),
        disparity_60d_pct: safeFinite(fl?.technical?.disparity_60d_pct ?? fl?.disparity_60d_pct)
      };
    });
  }

  function renderRadarTab() {
    const listEl = $('radarStockList');
    if (!listEl) return;

    const filter = state.hub.radarFilter || 'stock_level';
    const sortMode = state.hub.radarSort || 'composite';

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
    } else if (filter === 'early_up') {
      filtered = allItems.filter((x) => x.early_up_flag === true);
    } else if (filter === 'no_over') {
      filtered = allItems.filter((x) => !x.overextended_flag);
    }

    filtered = filtered.slice().sort((a, b) => {
      if (sortMode === 'upside') {
        const ua = a.upside ?? -9999;
        const ub = b.upside ?? -9999;
        if (ub !== ua) return ub - ua;
        return (b.flow_score ?? -1) - (a.flow_score ?? -1);
      }
      if (sortMode === 'accum') {
        const aa = a.accumulation_score ?? -1;
        const ab = b.accumulation_score ?? -1;
        if (ab !== aa) return ab - aa;
        return b.flow_source_rank - a.flow_source_rank;
      }
      if (sortMode === 'flow') {
        const fa = a.flow_score ?? -1;
        const fb = b.flow_score ?? -1;
        if (fb !== fa) return fb - fa;
        return b.flow_source_rank - a.flow_source_rank;
      }
      // composite: 실수급·매집·상승여력순
      if (b.flow_source_rank !== a.flow_source_rank) return b.flow_source_rank - a.flow_source_rank;
      if (Number(b.accumulation_flag) !== Number(a.accumulation_flag)) return Number(b.accumulation_flag) - Number(a.accumulation_flag);
      const aa = a.accumulation_score ?? -1;
      const ab = b.accumulation_score ?? -1;
      if (ab !== aa) return ab - aa;
      return (b.upside ?? -9999) - (a.upside ?? -9999);
    });

    if ($('radarCountBadge')) {
      const hiddenNonStock = Math.max(0, allItems.length - stockLevelCount);
      $('radarCountBadge').textContent = (filter === 'stock_level' && hiddenNonStock > 0)
        ? `실수급 ${filtered.length}/${allItems.length} · 매집 ${accumCount}`
        : `${filtered.length}/${allItems.length}종목 · 실수급 ${stockLevelCount} · 매집 ${accumCount}`;
    }

    if (!filtered.length) {
      const switchAllBtn = (filter !== 'all' && allItems.length > 0)
        ? `<div style="margin-top:10px;"><button type="button" class="btn-sm primary" data-radar-reset-all="1">전체 종목 보기 (${allItems.length})</button></div>`
        : '';
      listEl.innerHTML = `<div class="empty-box" style="padding:20px; border:none;"><p>선택한 조건에 해당하는 종목이 없습니다.</p>${switchAllBtn}</div>`;
      if ($('radarDetailPanel')) $('radarDetailPanel').innerHTML = buildStockDetailHtml(null);
      return;
    }

    const activeTk = state.hub.selectedTicker && filtered.some((x) => x.ticker === state.hub.selectedTicker)
      ? state.hub.selectedTicker
      : filtered[0].ticker;
    state.hub.selectedTicker = activeTk;

    listEl.innerHTML = filtered.map((item) => {
      const upCls = item.upside !== null ? (item.upside > 0 ? 'kr-up' : item.upside < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
      const pctText = item.upside !== null ? fmtPct(item.upside, 1) : '미산출';
      const isSelected = item.ticker === activeTk;
      return `
        <div class="mts-stock-row ${isSelected ? 'selected' : ''}" role="button" tabindex="0" data-radar-ticker="${escapeHtml(item.ticker)}" data-radar-name="${escapeHtml(item.name)}">
          <div class="mts-row-left">
            <div class="mts-row-title">
              <span class="mts-row-name">${escapeHtml(item.name)}</span>
              <span class="mts-row-code mts-num">${escapeHtml(item.ticker)}</span>
            </div>
            <div class="mts-micro-badges">${renderMicroFlowBadges(item.flow)}</div>
          </div>
          <div class="mts-row-right">
            <div class="mts-price">${fmtKRWOpt(item.price)}</div>
            <div class="mts-pct ${upCls}">${escapeHtml(pctText)}</div>
          </div>
        </div>
      `;
    }).join('');

    // PC 우측 상세 패널 자동 동기화
    const detailPanel = $('radarDetailPanel');
    if (detailPanel) {
      const sel = filtered.find((x) => x.ticker === activeTk) || filtered[0];
      detailPanel.innerHTML = buildStockDetailHtml(sel.ticker, sel.name, false);
      mountDetailForecastIfActive(detailPanel);
    }
  }

  // --- v2.8.1 User Portfolio Editor & Real-Time Concentration Recalculation ---
  function loadCustomPortfolio() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.PORTFOLIO_HOLDINGS) || 'null');
      if (raw && Array.isArray(raw.holdings) && raw.holdings.length > 0) {
        const unit = raw.unit === 'krw' ? 'krw' : 'pct';
        const seen = new Set();
        const holdings = [];
        raw.holdings.forEach((h) => {
          const tk = ValEngine.padTicker(h?.ticker || '');
          if (!tk || seen.has(tk)) return;
          seen.add(tk);
          const v = safeFinite(h?.value);
          holdings.push({
            ticker: tk,
            name: String(h?.name || tk).trim(),
            value: (v !== null && v > 0) ? v : null,
            sector: String(h?.sector || '').trim(),
            is_etf: Boolean(h?.is_etf)
          });
        });
        state.hub.customPortfolio = holdings.length ? { unit, holdings } : null;
        return;
      }
    } catch {}
    state.hub.customPortfolio = null;
  }

  function saveCustomPortfolio(payload) {
    if (!payload || !Array.isArray(payload.holdings) || !payload.holdings.length) {
      state.hub.customPortfolio = null;
      try { localStorage.removeItem(STORAGE_KEYS.PORTFOLIO_HOLDINGS); } catch {}
      return;
    }
    state.hub.customPortfolio = payload;
    try {
      localStorage.setItem(STORAGE_KEYS.PORTFOLIO_HOLDINGS, JSON.stringify(payload));
    } catch {}
  }

  function detectEtfHolding(ticker, name, rawAssetType = '', rawSector = '') {
    const tk = ValEngine.padTicker(ticker || '');
    if (tk === '487240') return true;
    if (String(rawAssetType || '').toUpperCase().includes('ETF')) return true;
    const text = `${name || ''} ${rawSector || ''}`.toUpperCase();
    return /\b(ETF|KODEX|TIGER|ACE|RISE|SOL|KBSTAR|HANARO|ARIRANG|PLUS|TIMEFOLIO|KOSEF)\b/.test(text)
      || text.includes('ETF');
  }

  function classifyPortfolioSectorBucket(ticker, name, rawSector = '', isEtf = false) {
    if (isEtf) {
      return { sector_key: 'etf', sector_label: 'ETF(분산바스켓)', asset_class: 'ETF_SEPARATED' };
    }
    const labelMap = {
      semi: '반도체',
      battery: '2차전지',
      ai_power: 'AI·전력',
      bio: '바이오',
      defense_space: '방산·우주',
      fin: '금융',
      auto: '자동차',
      other: '기타'
    };
    const combined = `${name || ''} ${rawSector || ''}`;
    let key = 'other';
    if (typeof ValEngine.classifyScreenerSector === 'function') {
      key = ValEngine.classifyScreenerSector({ ticker, name, sector: rawSector }) || 'other';
    }
    if (key === 'other') {
      if (/반도체|하이닉스|기판|HBM|메모리/i.test(combined)) key = 'semi';
      else if (/2차전지|양극재|음극재|배터리|에코프로|포스코퓨처/i.test(combined)) key = 'battery';
      else if (/전력|변압기|중공업|원전|에너지|LS\s*ELECTRIC/i.test(combined)) key = 'ai_power';
      else if (/바이오|제약|셀트리온|CDMO|신약/i.test(combined)) key = 'bio';
      else if (/방산|우주|항공|한화에어로|현대로템/i.test(combined)) key = 'defense_space';
      else if (/은행|금융|증권|보험|지주/i.test(combined)) key = 'fin';
      else if (/자동차|현대차|기아|모비스/i.test(combined)) key = 'auto';
    }
    return {
      sector_key: key,
      sector_label: labelMap[key] || (rawSector ? String(rawSector).split('·')[0].trim() : '기타'),
      asset_class: 'EQUITY'
    };
  }

  function buildEffectivePortfolioRecord(entry, risk, macroSig) {
    const tk = ValEngine.padTicker(entry.ticker || '');
    const riskRecs = Array.isArray(risk?.stock_recommendations) ? risk.stock_recommendations : [];
    const hitRisk = riskRecs.find((x) => ValEngine.padTicker(x.ticker || '') === tk) || null;
    if (hitRisk) {
      return {
        ...hitRisk,
        _source_tier: 'RISK_AGENT',
        _user_value: safeFinite(entry.value)
      };
    }

    // Priority 2: flow_agent_latest.json OR valuation.js / universe
    const det = resolveStockDetailData(tk, entry.name);
    const hasLiveOrFlow = Boolean(det.flow || det.evaluated || det.price !== null);
    const isEtf = Boolean(entry.is_etf || detectEtfHolding(tk, det.name || entry.name, '', det.sector || entry.sector));
    const bucket = classifyPortfolioSectorBucket(tk, det.name || entry.name, det.sector || entry.sector, isEtf);

    const isBlock = macroSig === 'BLOCK';
    const isReduce = macroSig === 'REDUCE';
    const newCap = isBlock ? 0 : (isReduce ? 10 : 20);
    const holdCap = isBlock ? 10 : (isReduce ? 20 : 25);
    const sugCap = isBlock ? 0 : (isReduce ? 15 : 20);

    if (hasLiveOrFlow) {
      const rrLabel = (!isEtf && det.upside !== null && det.upside <= 0) ? 'OVERVALUED_NA' : 'UNAVAILABLE';
      return {
        ticker: tk,
        name: det.name || entry.name || tk,
        is_etf: isEtf,
        asset_type: isEtf ? 'ETF' : 'EQUITY',
        sector_label: bucket.sector_label,
        sector_key: bucket.sector_key,
        current_price: det.price,
        tier1_fair_value: det.fair,
        tier1_upside_pct: det.upside,
        tier2_3y_explosive: safeFinite(det.tier2?.['3Y']?.explosive ?? det.tier2?.horizons?.['3Y']?.explosive),
        flow_source: det.flow?.flow_source || 'UNAVAILABLE',
        flow_score: safeFinite(det.flow?.flow_score),
        accumulation_flag: Boolean(det.flow?.accumulation_flag ?? det.tech?.accumulation_flag),
        accumulation_score: safeFinite(det.flow?.accumulation_score ?? det.tech?.accumulation_score),
        slope_warning: Boolean(det.flow?.slope_warning ?? det.tech?.slope_warning),
        overextended_flag: Boolean(det.flow?.overextended_flag ?? det.tech?.overextended_flag),
        trend_alignment_state: det.tech?.trend_alignment_state || det.flow?.trend_alignment_state || null,
        suggested_stop_loss_price: null,
        stop_loss_basis: '정밀분석 대기',
        risk_reward_ratio: null,
        risk_reward_label: rrLabel,
        risk_score: null,
        risk_level: null,
        action_code: isBlock ? 'HOLD_OFF' : 'LIVE_PENDING',
        action_label: isBlock ? '보류 (BLOCK · 정밀분석 대기)' : '실시간 조회 · 에이전트 정밀분석 대기',
        suggested_weight_cap_pct: sugCap,
        new_entry_cap_pct: newCap,
        existing_hold_max_pct: holdCap,
        anomaly_tags: [],
        _flow_obj: det.flow,
        _source_tier: 'LIVE_OR_FLOW',
        _user_value: safeFinite(entry.value)
      };
    }

    // Priority 3: 완전히 미확보 종목 안전 폴백
    return {
      ticker: tk,
      name: entry.name || tk,
      is_etf: isEtf,
      asset_type: isEtf ? 'ETF' : 'EQUITY',
      sector_label: bucket.sector_label,
      sector_key: bucket.sector_key,
      current_price: null,
      tier1_fair_value: null,
      tier1_upside_pct: null,
      tier2_3y_explosive: null,
      flow_source: 'UNAVAILABLE',
      flow_score: null,
      accumulation_flag: false,
      accumulation_score: null,
      slope_warning: false,
      overextended_flag: false,
      trend_alignment_state: null,
      suggested_stop_loss_price: null,
      stop_loss_basis: '데이터 대기',
      risk_reward_ratio: null,
      risk_reward_label: 'UNAVAILABLE',
      risk_score: null,
      risk_level: null,
      action_code: 'DATA_PENDING',
      action_label: '데이터 대기',
      suggested_weight_cap_pct: sugCap,
      new_entry_cap_pct: newCap,
      existing_hold_max_pct: holdCap,
      anomaly_tags: [],
      _flow_obj: null,
      _source_tier: 'FALLBACK_EMPTY',
      _user_value: safeFinite(entry.value)
    };
  }

  function computeClientPortfolioConcentration(effectiveRecs, macroSig) {
    const totalCount = effectiveRecs.length;
    if (!totalCount) {
      return {
        holding_count: 0,
        equity_count: 0,
        etf_count: 0,
        weighting_mode: 'EQUAL_COUNT_FALLBACK',
        sector_distribution: [],
        max_sector_share_pct: 0,
        concentration_level: 'LOW',
        rebalance_summary: ''
      };
    }

    const sectorLimitPct = macroSig === 'ALLOW' ? 45.0 : macroSig === 'BLOCK' ? 25.0 : 35.0;
    const allHaveValues = effectiveRecs.every((r) => safeFinite(r._user_value) !== null && Number(r._user_value) > 0);
    const weightingMode = allHaveValues ? 'ACTUAL_VALUE' : 'EQUAL_COUNT_FALLBACK';
    const totalVal = allHaveValues
      ? effectiveRecs.reduce((acc, r) => acc + Number(r._user_value), 0)
      : totalCount;

    const bucketMap = new Map();
    let equityCount = 0;
    let etfCount = 0;

    effectiveRecs.forEach((r) => {
      const sharePct = allHaveValues && totalVal > 0
        ? (Number(r._user_value) / totalVal) * 100
        : (100 / totalCount);
      r._computed_share_pct = Math.round(sharePct * 10) / 10;

      const isEtf = Boolean(r.is_etf || detectEtfHolding(r.ticker, r.name, r.asset_type, r.sector_label));
      if (isEtf) etfCount += 1;
      else equityCount += 1;

      const bucket = classifyPortfolioSectorBucket(r.ticker, r.name, r.sector_label || '', isEtf);
      const prev = bucketMap.get(bucket.sector_key) || {
        sector_key: bucket.sector_key,
        sector_label: bucket.sector_label,
        asset_class: bucket.asset_class,
        count: 0,
        share_pct: 0,
        limit_pct: isEtf ? null : sectorLimitPct,
        limit_breached: false,
        tickers: []
      };
      prev.count += 1;
      prev.share_pct += sharePct;
      prev.tickers.push(r.ticker);
      bucketMap.set(bucket.sector_key, prev);
    });

    const dist = Array.from(bucketMap.values())
      .map((b) => {
        const rounded = Math.round(b.share_pct * 10) / 10;
        const isEtf = b.asset_class === 'ETF_SEPARATED';
        return {
          ...b,
          share_pct: rounded,
          limit_breached: !isEtf && rounded > sectorLimitPct
        };
      })
      .sort((a, b) => {
        if (a.asset_class === 'ETF_SEPARATED' && b.asset_class !== 'ETF_SEPARATED') return 1;
        if (b.asset_class === 'ETF_SEPARATED' && a.asset_class !== 'ETF_SEPARATED') return -1;
        return b.share_pct - a.share_pct;
      });

    const equityBuckets = dist.filter((b) => b.asset_class !== 'ETF_SEPARATED');
    const maxEquityShare = equityBuckets.length ? Math.max(...equityBuckets.map((b) => b.share_pct)) : 0;
    const breached = equityBuckets.filter((b) => b.limit_breached);
    const level = breached.length > 0 || maxEquityShare >= 40 ? 'HIGH' : maxEquityShare >= 30 ? 'MEDIUM' : 'LOW';
    const rebalanceSummary = breached.length
      ? breached.map((b) => `[${b.sector_label} ${b.share_pct}% > ${macroSig} 상한 ${sectorLimitPct}% (+${(b.share_pct - sectorLimitPct).toFixed(1)}%p)] 비중 분산 검토 제안`).join(' · ')
      : `모든 개별 섹터가 ${macroSig} 상한(${sectorLimitPct}%) 이내입니다.`;

    return {
      holding_count: totalCount,
      equity_count: equityCount,
      etf_count: etfCount,
      weighting_mode: weightingMode,
      sector_distribution: dist,
      max_sector_share_pct: maxEquityShare,
      concentration_level: level,
      rebalance_summary: rebalanceSummary
    };
  }

  function renderPortfolioEditorList() {
    const listEl = $('pfEditorList');
    const draft = state.hub.editorDraft || { unit: 'pct', holdings: [] };
    const unit = draft.unit === 'krw' ? 'krw' : 'pct';
    const placeholder = unit === 'krw' ? '평가액(원)' : '비중(%)';

    $('pfEditorUnitSeg')?.querySelectorAll('[data-pf-unit]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.pfUnit === unit);
    });

    const allFilled = draft.holdings.length > 0
      && draft.holdings.every((h) => safeFinite(h.value) !== null && Number(h.value) > 0);
    if ($('pfEditorCountText')) {
      $('pfEditorCountText').textContent = `총 ${draft.holdings.length}종목`;
    }
    if ($('pfEditorModeHint')) {
      $('pfEditorModeHint').textContent = allFilled
        ? '모드: 실평가비중 (ACTUAL_VALUE) 적용 예정'
        : '모드: 동일비중 폴백 (빈 칸이 있으면 균등 계산)';
    }

    if (!listEl) return;
    if (!draft.holdings.length) {
      listEl.innerHTML = '<div class="mts-compact-item muted-txt">보유 종목이 비어 있습니다. 상단에서 KRX 종목을 검색해 추가하세요.</div>';
      return;
    }

    listEl.innerHTML = draft.holdings.map((h, idx) => {
      const valStr = safeFinite(h.value) !== null ? String(h.value) : '';
      const isEtf = Boolean(h.is_etf || detectEtfHolding(h.ticker, h.name, '', h.sector));
      return `
        <div class="pf-editor-item">
          <div class="pf-editor-item-info">
            <div class="mts-row-title">
              <strong style="font-size:12.5px;">${escapeHtml(h.name || h.ticker)}</strong>
              <span class="mts-row-code mts-num">${escapeHtml(h.ticker)}</span>
              ${isEtf ? '<span class="mbadge mbadge-real">ETF</span>' : ''}
            </div>
          </div>
          <div class="pf-editor-item-controls">
            <input type="number" class="pf-weight-inp" data-pf-edit-idx="${idx}" min="0" step="any" placeholder="${placeholder}" value="${escapeHtml(valStr)}" aria-label="${escapeHtml(h.name)} ${placeholder}" />
            <button type="button" class="pf-del-btn" data-pf-del-idx="${idx}" title="삭제" aria-label="${escapeHtml(h.name)} 삭제">×</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderPortfolioEditorSearchDropdown(query) {
    const dd = $('pfEditSearchDropdown');
    if (!dd) return;
    const q = String(query || '').trim();
    if (!q) {
      dd.style.display = 'none';
      dd.innerHTML = '';
      return;
    }

    const matches = [];
    const seen = new Set();
    const pushItem = (ticker, name, sector, price, isEtfFlag) => {
      const tk = ValEngine.padTicker(ticker || '');
      if (!tk || seen.has(tk)) return;
      seen.add(tk);
      matches.push({
        ticker: tk,
        name: String(name || tk).trim(),
        sector: String(sector || '').trim(),
        price: safeFinite(price),
        is_etf: Boolean(isEtfFlag || detectEtfHolding(tk, name, '', sector))
      });
    };

    // 1) KRX 2,711종목 인덱스 검색
    if (typeof ValEngine.searchUniverseIndex === 'function') {
      ValEngine.searchUniverseIndex(q, 15).forEach((u) => {
        pushItem(u.ticker, u.name, u.sector, u.price, false);
      });
    }
    // 2) 추적/리스크 종목(ETF 487240 등 포함) 보강 검색
    const ql = q.toLowerCase();
    (state.agent.risk?.stock_recommendations || []).forEach((r) => {
      if (String(r.name || '').toLowerCase().includes(ql) || String(r.ticker || '').includes(q)) {
        pushItem(r.ticker, r.name, r.sector_label, r.current_price, r.is_etf);
      }
    });
    buildRadarCombinedItems().forEach((r) => {
      if (String(r.name || '').toLowerCase().includes(ql) || String(r.ticker || '').includes(q)) {
        pushItem(r.ticker, r.name, r.sector, r.price, false);
      }
    });

    if (!matches.length) {
      // 6자리 숫자 직접 입력 시 미등록 종목도 추가 가능(Priority 3 데이터 대기 테스트·실전 지원)
      if (/^\d{6}$/.test(q)) {
        dd.style.display = 'block';
        dd.innerHTML = `
          <button type="button" class="ac-item" data-pf-add-ticker="${escapeHtml(q)}" data-pf-add-name="${escapeHtml(q)}" data-pf-add-sector="" data-pf-add-etf="0">
            <span class="ac-name">코드 직접 추가 (${escapeHtml(q)})</span>
            <span class="ac-meta">데이터 대기</span>
          </button>
        `;
        return;
      }
      dd.style.display = 'none';
      dd.innerHTML = '';
      return;
    }

    dd.style.display = 'block';
    dd.innerHTML = matches.slice(0, 12).map((m) => `
      <button type="button" class="ac-item" data-pf-add-ticker="${escapeHtml(m.ticker)}" data-pf-add-name="${escapeHtml(m.name)}" data-pf-add-sector="${escapeHtml(m.sector)}" data-pf-add-etf="${m.is_etf ? '1' : '0'}">
        <span class="ac-name">${escapeHtml(m.name)} <small class="muted-txt mts-num">${escapeHtml(m.ticker)}</small></span>
        <span class="ac-meta mts-num">${m.price !== null ? fmtKRW(m.price) : (m.is_etf ? 'ETF' : 'KRX')}</span>
      </button>
    `).join('');
  }

  function openPortfolioEditorModal() {
    const custom = state.hub.customPortfolio;
    if (custom && Array.isArray(custom.holdings) && custom.holdings.length) {
      state.hub.editorDraft = {
        unit: custom.unit === 'krw' ? 'krw' : 'pct',
        holdings: custom.holdings.map((h) => ({ ...h }))
      };
    } else {
      const defaults = Array.isArray(state.agent.risk?.stock_recommendations)
        ? state.agent.risk.stock_recommendations
        : [];
      state.hub.editorDraft = {
        unit: 'pct',
        holdings: defaults.map((r) => ({
          ticker: ValEngine.padTicker(r.ticker || ''),
          name: r.name || r.ticker,
          value: null,
          sector: r.sector_label || '',
          is_etf: Boolean(r.is_etf)
        }))
      };
    }
    if ($('pfEditSearchInput')) $('pfEditSearchInput').value = '';
    if ($('pfEditSearchDropdown')) $('pfEditSearchDropdown').style.display = 'none';
    renderPortfolioEditorList();
    openModal('portfolioEditorModal');
  }

  function renderPortfolioTab() {
    const risk = state.agent.risk || null;
    const fb = state.hub.feedback || null;
    const banner = $('portfolioFallbackBanner');
    const macroSig = normalizeMacroSignal(risk?.macro_brake?.signal || state.macro.signal, 'REDUCE');

    const custom = state.hub.customPortfolio;
    const isCustom = Boolean(custom && Array.isArray(custom.holdings) && custom.holdings.length > 0);

    if ($('pfCustomBadge')) {
      $('pfCustomBadge').style.display = isCustom ? 'inline-flex' : 'none';
    }
    if ($('portfolioAsOfMeta')) {
      const closeDate = risk?.market_close_date || state.agent.briefing?.market_close_date || '-';
      $('portfolioAsOfMeta').textContent = `${closeDate} · ${macroSig}`;
    }
    if (banner) {
      if (!risk && !isCustom) {
        banner.style.display = 'block';
        banner.textContent = '리스크 리포트(reports/risk_agent_latest.json) 미로드 — 폴백 표시 중';
      } else {
        banner.style.display = 'none';
      }
    }

    // 활성 보유 종목 리스트 구성 (사용자 편집 우선 / 기본값 risk_agent 5종목)
    let recs = [];
    let conc = null;
    let hintLineText = '';

    if (isCustom) {
      recs = custom.holdings.map((entry) => buildEffectivePortfolioRecord(entry, risk, macroSig));
      conc = computeClientPortfolioConcentration(recs, macroSig);
      hintLineText = conc.rebalance_summary || '';
    } else {
      recs = Array.isArray(risk?.stock_recommendations) ? risk.stock_recommendations : [];
      conc = risk?.portfolio_concentration || {};
      const hints = Array.isArray(risk?.rebalance_priority_hint)
        ? risk.rebalance_priority_hint
        : (Array.isArray(conc.policy_draft_evaluation?.rebalance_priority_hint) ? conc.policy_draft_evaluation.rebalance_priority_hint : []);
      hintLineText = hints.length && hints[0].summary_hint
        ? String(hints[0].summary_hint).replace(/REVERSE_ALIGNED/g, '역배열')
        : '';
    }

    if ($('pfHoldingsTitle')) {
      $('pfHoldingsTitle').textContent = `보유 ${recs.length}종목 행동 권고 · 손절 · R:R`;
    }

    // 1) weighting_mode + 가로 누적 섹터 편중 바
    const isActualWeight = String(conc?.weighting_mode || '').toUpperCase() === 'ACTUAL_VALUE';
    if ($('pfWeightModeBadge')) {
      $('pfWeightModeBadge').textContent = (risk || isCustom)
        ? (isActualWeight ? '실평가비중' : '동일비중 폴백')
        : '비중 미확인';
      $('pfWeightModeBadge').className = `pill ${isActualWeight ? 'pill-emerald' : 'pill-kr-warn'}`;
    }
    const concLevel = String(conc?.concentration_level || '').toUpperCase();
    if ($('pfConcLevelBadge')) {
      $('pfConcLevelBadge').textContent = concLevel ? `편중 ${concLevel}` : '편중 -';
      $('pfConcLevelBadge').className = `pill ${concLevel === 'HIGH' ? 'pill-kr-up' : concLevel === 'MEDIUM' ? 'pill-kr-warn' : 'pill-emerald'}`;
    }

    const concBody = $('pfConcBody');
    if (concBody) {
      if (!recs.length) {
        concBody.innerHTML = '<div class="mts-compact-item muted-txt">섹터 편중 데이터 없음</div>';
      } else {
        const dist = Array.isArray(conc?.sector_distribution) ? conc.sector_distribution : [];
        let normalIdx = 0;
        const segsHtml = dist.map((s) => {
          const share = safeFinite(s.share_pct) ?? 0;
          const isEtf = String(s.asset_class || '').toUpperCase() === 'ETF_SEPARATED' || String(s.sector_key || '').toLowerCase() === 'etf';
          const cls = s.limit_breached
            ? 'breached'
            : isEtf
              ? 'etf-sep'
              : (++normalIdx % 2 === 1 ? 'normal-1' : 'normal-2');
          const lbl = s.sector_label || s.sector_key || '기타';
          return `<div class="sec-bar-seg ${cls}" style="width:${Math.max(8, share)}%;" title="${escapeHtml(lbl)} ${share}%">${escapeHtml(lbl.replace(/\(.*\)/, ''))} ${Math.round(share)}%</div>`;
        }).join('');

        const legendHtml = dist.map((s) => {
          const share = safeFinite(s.share_pct) ?? 0;
          const isEtf = String(s.asset_class || '').toUpperCase() === 'ETF_SEPARATED' || String(s.sector_key || '').toLowerCase() === 'etf';
          const color = s.limit_breached ? '#FF4B5C' : isEtf ? '#0F766E' : '#475569';
          const lbl = s.sector_label || s.sector_key || '기타';
          return `<span class="mts-num"><i class="mts-legend-dot" style="background:${color};"></i>${escapeHtml(lbl)} <strong>${share.toFixed(0)}%</strong>${s.limit_breached ? ' (초과)' : ''}</span>`;
        }).join('');

        const hintHtml = hintLineText
          ? `<div class="mts-compact-item" style="margin-top:8px;"><span class="mts-compact-item-sub" style="white-space:normal; color:var(--text-soft);">${escapeHtml(hintLineText)}</span></div>`
          : '';

        concBody.innerHTML = `
          <div class="mts-stacked-bar-wrap">
            <div class="mts-stacked-bar">${segsHtml || '<div class="sec-bar-seg normal-1" style="width:100%;">집계 없음</div>'}</div>
            <div class="mts-stacked-legend">${legendHtml}</div>
          </div>
          ${hintHtml}
        `;
      }
    }

    // 2) 보유 종목 압축 카드
    if ($('pfActionSummaryBadge')) {
      const counts = { STAGED_REVIEW: 0, WATCH: 0, REVERIFY: 0, HOLD_OFF: 0, LIVE_PENDING: 0, DATA_PENDING: 0 };
      recs.forEach((r) => {
        const c = String(r.action_code || '').toUpperCase();
        if (counts[c] !== undefined) counts[c] += 1;
      });
      const parts = [];
      if (counts.STAGED_REVIEW) parts.push(`분할검토 ${counts.STAGED_REVIEW}`);
      if (counts.WATCH) parts.push(`관찰 ${counts.WATCH}`);
      if (counts.REVERIFY) parts.push(`재검증 ${counts.REVERIFY}`);
      if (counts.HOLD_OFF) parts.push(`보류 ${counts.HOLD_OFF}`);
      if (counts.LIVE_PENDING) parts.push(`실시간조회 ${counts.LIVE_PENDING}`);
      if (counts.DATA_PENDING) parts.push(`데이터대기 ${counts.DATA_PENDING}`);
      $('pfActionSummaryBadge').textContent = parts.length ? parts.join(' · ') : `${recs.length}종목`;
    }

    const grid = $('pfHoldingsGrid');
    if (grid) {
      if (!recs.length) {
        grid.innerHTML = '<div class="empty-box" style="padding:16px; grid-column:1/-1;"><p>보유 종목 데이터가 없습니다. 상단 [종목 편집]에서 추가하세요.</p></div>';
      } else {
        grid.innerHTML = recs.map((r) => {
          const code = String(r.action_code || '').toUpperCase();
          const actionCls = code === 'STAGED_REVIEW'
            ? 'pill-emerald'
            : (code === 'REVERIFY' || code === 'LIVE_PENDING')
              ? 'pill-kr-warn'
              : code === 'HOLD_OFF'
                ? 'pill-kr-down'
                : 'pill-neutral';
          const isBlock = macroSig === 'BLOCK' || code === 'HOLD_OFF';
          const newCap = safeFinite(r.new_entry_cap_pct) ?? 0;
          const holdCap = safeFinite(r.existing_hold_max_pct) ?? safeFinite(r.suggested_weight_cap_pct) ?? 0;
          const sugCap = safeFinite(r.suggested_weight_cap_pct) ?? holdCap;

          const userShare = safeFinite(r._computed_share_pct);
          const capText = isBlock ? `신규 ${newCap}% · 보유 ${holdCap}%` : `권고 ${sugCap}%`;
          const capSub = isBlock
            ? '신규 매수 중단 분리'
            : (userShare !== null ? `보유비중 ${userShare.toFixed(1)}% · 상한 ${holdCap}%` : `보유상한 ${holdCap}%`);

          // 엄격한 R:R 배지 (VALID=숫자 / OVERVALUED_NA=고평가 구간 / UNAVAILABLE=산출불가)
          const rrLabel = String(r.risk_reward_label || '').toUpperCase();
          const rrNum = safeFinite(r.risk_reward_ratio);
          let rrText = '산출불가';
          let rrCls = 'muted-txt';
          if (rrLabel === 'OVERVALUED_NA' || (rrNum !== null && rrNum < 0)) {
            rrText = '고평가 구간';
            rrCls = 'kr-down';
          } else if (rrLabel === 'VALID' && rrNum !== null && rrNum >= 0) {
            rrText = `R:R ${rrNum.toFixed(2)}`;
            rrCls = rrNum >= 2 ? 'kr-up' : rrNum >= 1.5 ? 'kr-warn' : 'kr-down';
          }

          const t1Up = safeFinite(r.tier1_upside_pct);
          const t1Cls = t1Up !== null ? (t1Up > 0 ? 'kr-up' : t1Up < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
          const t1Sub = r.is_etf
            ? 'ETF 별도'
            : (r._source_tier === 'FALLBACK_EMPTY' ? '데이터 대기' : fmtPctOpt(t1Up, 1, '괴리 미산출'));

          const rawTags = Array.isArray(r.anomaly_tags) ? [...r.anomaly_tags] : [];
          if (safeFinite(r.next_earnings_dday) !== null && Number(r.next_earnings_dday) <= 14 && !rawTags.includes('EARNINGS_SOON')) {
            rawTags.unshift('EARNINGS_SOON');
          }
          if (safeFinite(r.cb_bw_dilution_pct) !== null && Number(r.cb_bw_dilution_pct) >= 5 && !rawTags.includes('DILUTION_RISK')) {
            rawTags.unshift('DILUTION_RISK');
          }
          const tagHtml = rawTags.map((tg) => {
            const up = String(tg || '').toUpperCase();
            const map = {
              EARNINGS_SOON: safeFinite(r.next_earnings_dday) !== null ? `EARNINGS_SOON D-${Math.round(Number(r.next_earnings_dday))}` : 'EARNINGS_SOON',
              DILUTION_RISK: 'DILUTION_RISK',
              EXTREME_GAP: '극단괴리',
              TURNAROUND_CHECK: '턴어라운드',
              HARD_FILTER_WARN: '하드필터경고',
              DATA_ESTIMATED: '추정치'
            };
            const isCrit = up === 'EARNINGS_SOON' || up === 'DILUTION_RISK' || up === 'HARD_FILTER_WARN';
            return `<span class="mbadge ${isCrit ? 'mbadge-over' : 'mbadge-slope'}">${escapeHtml(map[up] || tg)}</span>`;
          }).join('');

          const liveFlowHtml = r._source_tier === 'LIVE_OR_FLOW' && r._flow_obj
            ? renderMicroFlowBadges(r._flow_obj)
            : '';
          const riskBadgeHtml = safeFinite(r.risk_score) !== null
            ? `<span class="mbadge mbadge-proxy mts-num">리스크 ${num(r.risk_score, 0)}</span>`
            : (r._source_tier === 'FALLBACK_EMPTY'
              ? '<span class="mbadge mbadge-muted">데이터 대기</span>'
              : '<span class="mbadge mbadge-slope">간이조회</span>');

          return `
            <article class="mts-pf-card" role="button" tabindex="0" data-pf-detail-ticker="${escapeHtml(r.ticker)}" data-pf-detail-name="${escapeHtml(r.name)}">
              <div class="mts-pf-head">
                <div class="mts-row-title">
                  <strong>${escapeHtml(r.name || r.ticker)}</strong>
                  <span class="mts-row-code mts-num">${escapeHtml(r.ticker)}</span>
                  <span class="mbadge mbadge-muted">${escapeHtml(r.is_etf ? 'ETF' : (r.sector_label || '개별주'))}</span>
                </div>
                <div class="meta-chip-row">
                  <span class="pill ${actionCls}">${escapeHtml(r.action_label || code || '-')}</span>
                  ${riskBadgeHtml}
                </div>
              </div>

              ${(tagHtml || liveFlowHtml) ? `<div class="mts-micro-badges" style="margin-bottom:6px;">${liveFlowHtml}${tagHtml}</div>` : ''}

              <div class="mts-pf-stats">
                <div class="mts-pf-stat">
                  <div class="pf-stat-lbl">현재가</div>
                  <div class="pf-stat-val">${fmtKRWOpt(r.current_price, r._source_tier === 'FALLBACK_EMPTY' ? '데이터 대기' : '-')}</div>
                  <div class="pf-stat-sub ${t1Cls}">${escapeHtml(t1Sub)}</div>
                </div>
                <div class="mts-pf-stat">
                  <div class="pf-stat-lbl">비중 한도</div>
                  <div class="pf-stat-val">${escapeHtml(capText)}</div>
                  <div class="pf-stat-sub">${escapeHtml(capSub)}</div>
                </div>
                <div class="mts-pf-stat">
                  <div class="pf-stat-lbl">제안 손절가</div>
                  <div class="pf-stat-val">${fmtKRWOpt(r.suggested_stop_loss_price, '미산출')}</div>
                  <div class="pf-stat-sub">${escapeHtml(r.stop_loss_basis || '-')}</div>
                </div>
                <div class="mts-pf-stat">
                  <div class="pf-stat-lbl">R:R 배지</div>
                  <div class="pf-stat-val ${rrCls}">${escapeHtml(rrText)}</div>
                  <div class="pf-stat-sub">1층 적정 기준</div>
                </div>
              </div>
            </article>
          `;
        }).join('');
      }
    }

    // 3) 최하단 컴팩트 피드백 요약 카드 (feedback_summary_latest.json)
    const fbBody = $('pfFeedbackBody');
    const fbBadge = $('pfFeedbackStatusBadge');
    if (fbBody) {
      if (!fb) {
        if (fbBadge) { fbBadge.textContent = '미로드'; fbBadge.className = 'pill pill-neutral'; }
        fbBody.innerHTML = '<div class="mts-compact-item muted-txt">피드백 요약(feedback_summary_latest.json) 없음</div>';
      } else {
        const isInsuff = String(fb.sample_status || 'INSUFFICIENT_HISTORY').toUpperCase() !== 'SUFFICIENT_HISTORY';
        const perf = fb.overall_performance || {};
        const verifiable = num(perf.verifiable_count, 0);
        const minSamples = num(fb.min_completed_samples, 5);
        const sigCounts = fb.signal_counts || {};
        if (fbBadge) {
          fbBadge.textContent = isInsuff ? `표본 축적 중 ${verifiable}/${minSamples}건` : `검증 완료 ${verifiable}건`;
          fbBadge.className = `pill num ${isInsuff ? 'pill-kr-warn' : 'pill-emerald'}`;
        }
        const pills = [
          { k: 'STAGED_REVIEW', l: '분할검토', c: 'pill-emerald' },
          { k: 'WATCH', l: '관찰', c: 'pill-neutral' },
          { k: 'REVERIFY', l: '재검증', c: 'pill-kr-warn' },
          { k: 'HOLD_OFF', l: '보류', c: 'pill-kr-down' }
        ].filter((x) => num(sigCounts[x.k], 0) > 0)
          .map((x) => `<span class="pill ${x.c} num">${x.l} ${num(sigCounts[x.k], 0)}</span>`)
          .join('');

        if (isInsuff) {
          fbBody.innerHTML = `
            <div class="mts-compact-item" style="flex-wrap:wrap;">
              <div class="mts-compact-item-l">
                <div class="mts-compact-item-title mts-num">표본 축적 중 ${verifiable}/${minSamples}건 · 원장 ${num(fb.total_ledger_records, 0)}건</div>
                <div class="mts-compact-item-sub">최소 ${num(fb.min_elapsed_days, 5)}일 경과 후 사후 적중률 산출 (가짜 적중률 미표시)</div>
              </div>
              <div class="meta-chip-row">${pills}</div>
            </div>
          `;
        } else {
          const wr = safeFinite(perf.win_rate_pct);
          const ar = safeFinite(perf.avg_return_pct);
          const md = safeFinite(perf.max_drawdown_pct);
          fbBody.innerHTML = `
            <div class="mts-compact-item" style="flex-wrap:wrap;">
              <div class="mts-compact-item-l mts-num">
                <div class="mts-compact-item-title">승률 ${wr !== null ? `${wr.toFixed(1)}%` : '-'} · 평균 ${ar !== null ? fmtPct(ar, 2) : '-'} · MDD ${md !== null ? fmtPct(md, 2) : '-'}</div>
              </div>
              <div class="meta-chip-row">${pills}</div>
            </div>
          `;
        }
      }
    }
  }

  function renderRecentStocksStrip() {
    const strip = $('recentStocksStrip');
    if (!strip) return;
    const list = state.hub.recentStocks || [];
    if (!list.length) {
      strip.innerHTML = '<span class="muted-txt" style="font-size:11px;">최근 본 종목 없음 — 종목 클릭 시 자동 기록</span>';
      return;
    }
    strip.innerHTML = `<span class="muted-txt" style="font-size:10.5px; font-weight:600;">최근</span>` + list.map((item) => `
      <button type="button" class="mts-recent-chip" data-recent-ticker="${escapeHtml(item.ticker)}" data-recent-name="${escapeHtml(item.name)}">
        ${escapeHtml(item.name)} <span class="muted-txt mts-num">${escapeHtml(item.ticker)}</span>
      </button>
    `).join('');
  }

  function renderSearchTab() {
    renderRecentStocksStrip();
    const q = (state.hub.searchQuery || '').trim();
    const listEl = $('searchResultsList');
    const detailPane = $('searchDetailPane');
    const uniBadge = $('searchUniverseBadge');
    const titleEl = $('searchListTitle');
    if (!listEl) return;

    const uniMeta = typeof ValEngine.getUniverseSectorTop10Meta === 'function'
      ? ValEngine.getUniverseSectorTop10Meta({ macroSignal: normalizeMacroSignal(state.macro.signal) })
      : null;
    const uniCount = num(uniMeta?.scanned_count, 0);
    if (uniBadge) uniBadge.textContent = uniCount > 0 ? `KRX ${uniCount.toLocaleString('ko-KR')}종목` : '전종목 대기';

    let rows = [];
    if (q) {
      if (titleEl) titleEl.textContent = `'${q}' 검색 결과`;
      const uniMatches = typeof ValEngine.searchUniverseIndex === 'function' ? ValEngine.searchUniverseIndex(q, 25) : [];
      const seen = new Set();
      uniMatches.forEach((m) => {
        const tk = ValEngine.padTicker(m.ticker || '');
        if (!tk || seen.has(tk)) return;
        seen.add(tk);
        const fl = getFlowSignalByTicker(tk);
        const valHit = findValuationByTicker(tk);
        rows.push({
          ticker: tk,
          name: m.name || tk,
          price: safeFinite(fl?.current_price ?? m.price ?? valHit?.price),
          upside: safeFinite(valHit?.forward_upside_pct ?? valHit?.upside_pct),
          flow: fl
        });
      });
      // tracked 목록에서도 부분 일치 보강
      buildRadarCombinedItems().forEach((r) => {
        if (seen.has(r.ticker)) return;
        if (r.name.toLowerCase().includes(q.toLowerCase()) || r.ticker.includes(q)) {
          seen.add(r.ticker);
          rows.unshift(r);
        }
      });
    } else {
      if (titleEl) titleEl.textContent = '실수급 · 주요 추적 종목 빠른 선택';
      rows = buildRadarCombinedItems().slice(0, 20);
    }

    if (!rows.length) {
      listEl.innerHTML = '<div class="empty-box" style="padding:18px; border:none;"><p>일치하는 종목이 없습니다.</p></div>';
    } else {
      const selTk = state.hub.searchSelectedTicker || state.hub.selectedTicker || rows[0].ticker;
      state.hub.searchSelectedTicker = selTk;
      listEl.innerHTML = rows.map((item) => {
        const upCls = item.upside !== null ? (item.upside > 0 ? 'kr-up' : item.upside < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
        const pctTxt = item.upside !== null ? fmtPct(item.upside, 1) : '상세조회';
        return `
          <div class="mts-stock-row ${item.ticker === selTk ? 'selected' : ''}" role="button" tabindex="0" data-search-ticker="${escapeHtml(item.ticker)}" data-search-name="${escapeHtml(item.name)}">
            <div class="mts-row-left">
              <div class="mts-row-title">
                <span class="mts-row-name">${escapeHtml(item.name)}</span>
                <span class="mts-row-code mts-num">${escapeHtml(item.ticker)}</span>
              </div>
              <div class="mts-micro-badges">${renderMicroFlowBadges(item.flow)}</div>
            </div>
            <div class="mts-row-right">
              <div class="mts-price">${fmtKRWOpt(item.price)}</div>
              <div class="mts-pct ${upCls}">${escapeHtml(pctTxt)}</div>
            </div>
          </div>
        `;
      }).join('');

      if (detailPane) {
        const chosen = rows.find((x) => x.ticker === selTk) || rows[0];
        detailPane.innerHTML = buildStockDetailHtml(chosen.ticker, chosen.name, false);
        mountDetailForecastIfActive(detailPane);
      }
    }
  }

  async function fetchAgentReports(showNotice = false) {
    if (state.agent.loading) return;
    state.agent.loading = true;
    const ts = Date.now();
    const [briefing, valuation, flow, risk, learning, pipeline, feedback, overnight] = await Promise.all([
      fetchJsonWithTimeout(`./reports/daily_briefing_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/valuation_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/flow_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/risk_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/learning_agent_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/pipeline_last_run.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/feedback_summary_latest.json?t=${ts}`),
      fetchJsonWithTimeout(`./reports/overnight_latest.json?t=${ts}`)
    ]);
    state.agent.loading = false;
    state.agent.loaded = true;

    if (overnight) {
      state.hub.overnight = overnight;
    }
    if (window.TrackRadarForecastView) {
      window.TrackRadarForecastView.preload();
    }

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
    renderSearchTab();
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
    if (t === 'radar' || t === 'leaders' || t === 'sector') return 'radar';
    if (t === 'search' || t === 'calc') return 'search';
    return 'portfolio';
  }

  function renderSubTabBar() {
    const bar = $('subTabBar');
    if (!bar) return;
    const tab = state.activeTab || 'market';
    const group = getHubGroupForTab(tab);
    if (group === 'market') {
      bar.innerHTML = `
        <button type="button" class="subtab-pill active" role="tab" aria-selected="true" data-subtab-switch="market">수급 레이더 · 매크로 브레이크</button>
      `;
    } else if (group === 'radar') {
      const radarTabs = [
        { key: 'radar', label: '종목레이더' },
        { key: 'leaders', label: '대장주 Top3' },
        { key: 'sector', label: '섹터별 저평가 Top10' }
      ];
      bar.innerHTML = radarTabs.map((item) => `
        <button type="button" class="subtab-pill ${tab === item.key ? 'active' : ''}" role="tab" aria-selected="${tab === item.key ? 'true' : 'false'}" data-subtab-switch="${item.key}">${escapeHtml(item.label)}</button>
      `).join('');
    } else if (group === 'search') {
      const searchTabs = [
        { key: 'search', label: '즉시 검색 · 상세' },
        { key: 'calc', label: '적정주가 계산기' }
      ];
      bar.innerHTML = searchTabs.map((item) => `
        <button type="button" class="subtab-pill ${tab === item.key ? 'active' : ''}" role="tab" aria-selected="${tab === item.key ? 'true' : 'false'}" data-subtab-switch="${item.key}">${escapeHtml(item.label)}</button>
      `).join('');
    } else {
      const pfTabs = [
        { key: 'portfolio', label: '보유·리스크' },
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
    renderSearchTab();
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
    closeStockDetailSheet();
    document.querySelectorAll('.tab-pane').forEach((el) => {
      el.classList.toggle('active', el.id === `tab-${normalized}`);
    });
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      if ((btn.classList.contains('mts-pc-tab') || btn.classList.contains('nav-btn')) && btn.dataset.hubGroup) {
        const isGroupActive = btn.dataset.hubGroup === hubGroup;
        btn.classList.toggle('active', isGroupActive);
      } else {
        btn.classList.toggle('active', btn.dataset.tab === normalized);
      }
    });
    renderSubTabBar();
    if (normalized === 'market') renderMarketTab();
    if (normalized === 'radar') renderRadarTab();
    if (normalized === 'search') renderSearchTab();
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
    $('marketSubTabBar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-market-subtab]');
      if (!btn) return;
      setMarketSubTab(btn.dataset.marketSubtab);
    });
    $('btnOpenBriefings')?.addEventListener('click', () => {
      switchTab('market');
      setMarketSubTab('briefings');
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
      state.hub.radarSort = btn.dataset.radarSort || 'composite';
      renderRadarTab();
    });
    $('radarStockList')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-radar-reset-all]')) {
        state.hub.radarFilter = 'all';
        renderRadarTab();
        return;
      }
      const row = e.target.closest('[data-radar-ticker]');
      if (!row) return;
      openStockDetail(row.dataset.radarTicker, row.dataset.radarName);
    });
    $('radarStockList')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = e.target.closest('[data-radar-ticker]');
      if (!row) return;
      e.preventDefault();
      openStockDetail(row.dataset.radarTicker, row.dataset.radarName);
    });
    $('pfHoldingsGrid')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-pf-detail-ticker]');
      if (!card) return;
      openStockDetail(card.dataset.pfDetailTicker, card.dataset.pfDetailName);
    });
    $('pfHoldingsGrid')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('[data-pf-detail-ticker]');
      if (!card) return;
      e.preventDefault();
      openStockDetail(card.dataset.pfDetailTicker, card.dataset.pfDetailName);
    });

    // 검색/상세 탭 이벤트
    $('mtsSearchInput')?.addEventListener('input', (e) => {
      state.hub.searchQuery = e.target.value || '';
      renderSearchTab();
    });
    $('btnMtsSearchClear')?.addEventListener('click', () => {
      state.hub.searchQuery = '';
      if ($('mtsSearchInput')) $('mtsSearchInput').value = '';
      renderSearchTab();
    });
    $('recentStocksStrip')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-recent-ticker]');
      if (!chip) return;
      state.hub.searchSelectedTicker = chip.dataset.recentTicker;
      openStockDetail(chip.dataset.recentTicker, chip.dataset.recentName, 'searchDetailPane');
      renderSearchTab();
    });
    $('searchResultsList')?.addEventListener('click', (e) => {
      const row = e.target.closest('[data-search-ticker]');
      if (!row) return;
      state.hub.searchSelectedTicker = row.dataset.searchTicker;
      openStockDetail(row.dataset.searchTicker, row.dataset.searchName, 'searchDetailPane');
      renderSearchTab();
    });

    // 상세 패널 & 바텀 시트 내부 액션 (서브탭 전환 / 계산기 이동 / 추적보드 편입 / 닫기)
    const handleDetailAction = (e) => {
      if (e.target.closest('[data-close-detail-sheet]')) {
        closeStockDetailSheet();
        return;
      }
      const subTabBtn = e.target.closest('[data-detail-subtab]');
      if (subTabBtn) {
        const targetSub = subTabBtn.dataset.detailSubtab === 'forecast' ? 'forecast' : 'summary';
        state.hub.detailSubTab = targetSub;
        const container = e.currentTarget;
        if (container) {
          container.querySelectorAll('[data-detail-subtab]').forEach((b) => {
            const isAct = b.dataset.detailSubtab === targetSub;
            b.classList.toggle('active', isAct);
            b.setAttribute('aria-selected', isAct ? 'true' : 'false');
          });
          const sumPane = container.querySelector('[data-detail-pane="summary"]');
          const fcPane = container.querySelector('[data-detail-pane="forecast"]');
          if (sumPane) sumPane.hidden = targetSub !== 'summary';
          if (fcPane) fcPane.hidden = targetSub !== 'forecast';
          if (targetSub === 'forecast') {
            mountDetailForecastIfActive(container);
          }
        }
        return;
      }
      const calcBtn = e.target.closest('[data-detail-calc-ticker]');
      if (calcBtn) {
        closeStockDetailSheet();
        selectStockIntoQuickCalc(calcBtn.dataset.detailCalcTicker, calcBtn.dataset.detailCalcName);
        return;
      }
      const enrollBtn = e.target.closest('[data-detail-enroll-ticker]');
      if (enrollBtn) {
        const tk = enrollBtn.dataset.detailEnrollTicker;
        const nm = enrollBtn.dataset.detailEnrollName;
        const detail = resolveStockDetailData(tk, nm);
        closeStockDetailSheet();
        openTargetModalWithValuation(detail.evaluated || {
          ticker: detail.ticker,
          name: detail.name,
          price: detail.price || 10000,
          fair_price: detail.fair || detail.price || 10000,
          forward_fair_value: detail.fair || detail.price || 10000,
          upside_pct: detail.upside || 0
        });
      }
    };
    $('radarDetailPanel')?.addEventListener('click', handleDetailAction);
    $('searchDetailPane')?.addEventListener('click', handleDetailAction);
    $('stockDetailSheetBody')?.addEventListener('click', handleDetailAction);
    $('stockDetailSheet')?.addEventListener('click', (e) => {
      if (e.target === $('stockDetailSheet')) closeStockDetailSheet();
    });

    // v2.8.1 보유 종목 편집 모달 이벤트
    $('btnOpenPortfolioEditor')?.addEventListener('click', openPortfolioEditorModal);
    $('pfEditorUnitSeg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pf-unit]');
      if (!btn) return;
      state.hub.editorDraft.unit = btn.dataset.pfUnit === 'krw' ? 'krw' : 'pct';
      renderPortfolioEditorList();
    });
    $('pfEditSearchInput')?.addEventListener('input', (e) => {
      renderPortfolioEditorSearchDropdown(e.target.value);
    });
    $('pfEditSearchDropdown')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pf-add-ticker]');
      if (!btn) return;
      const tk = ValEngine.padTicker(btn.dataset.pfAddTicker || '');
      const nm = btn.dataset.pfAddName || tk;
      const sec = btn.dataset.pfAddSector || '';
      const isEtf = btn.dataset.pfAddEtf === '1';
      if (state.hub.editorDraft.holdings.some((x) => x.ticker === tk)) {
        showToast(`${nm} (${tk})은 이미 보유 목록에 있습니다.`);
        return;
      }
      state.hub.editorDraft.holdings.push({ ticker: tk, name: nm, value: null, sector: sec, is_etf: isEtf });
      if ($('pfEditSearchInput')) $('pfEditSearchInput').value = '';
      if ($('pfEditSearchDropdown')) $('pfEditSearchDropdown').style.display = 'none';
      renderPortfolioEditorList();
      showToast(`${nm} (${tk}) 추가됨`);
    });
    $('pfEditorList')?.addEventListener('input', (e) => {
      const inp = e.target.closest('[data-pf-edit-idx]');
      if (!inp) return;
      const idx = Number(inp.dataset.pfEditIdx);
      const item = state.hub.editorDraft.holdings[idx];
      if (!item) return;
      const v = safeFinite(inp.value);
      item.value = (v !== null && v > 0) ? v : null;
      const allFilled = state.hub.editorDraft.holdings.length > 0
        && state.hub.editorDraft.holdings.every((h) => safeFinite(h.value) !== null && Number(h.value) > 0);
      if ($('pfEditorModeHint')) {
        $('pfEditorModeHint').textContent = allFilled
          ? '모드: 실평가비중 (ACTUAL_VALUE) 적용 예정'
          : '모드: 동일비중 폴백 (빈 칸이 있으면 균등 계산)';
      }
    });
    $('pfEditorList')?.addEventListener('click', (e) => {
      const del = e.target.closest('[data-pf-del-idx]');
      if (!del) return;
      const idx = Number(del.dataset.pfDelIdx);
      if (idx >= 0 && idx < state.hub.editorDraft.holdings.length) {
        const removed = state.hub.editorDraft.holdings.splice(idx, 1)[0];
        renderPortfolioEditorList();
        showToast(`${removed?.name || ''} 제거됨`);
      }
    });
    $('btnPfEditorSave')?.addEventListener('click', () => {
      const holdings = (state.hub.editorDraft.holdings || []).map((h) => ({
        ticker: ValEngine.padTicker(h.ticker),
        name: h.name || h.ticker,
        value: (safeFinite(h.value) !== null && Number(h.value) > 0) ? Number(h.value) : null,
        sector: h.sector || '',
        is_etf: Boolean(h.is_etf)
      }));
      if (!holdings.length) {
        showToast('최소 1개 이상의 보유 종목을 추가해 주세요.');
        return;
      }
      saveCustomPortfolio({ unit: state.hub.editorDraft.unit === 'krw' ? 'krw' : 'pct', holdings });
      closeModal('portfolioEditorModal');
      renderPortfolioTab();
      showToast(`사용자 보유 목록 ${holdings.length}종목 저장·재계산 완료`);
    });
    $('btnPfEditorReset')?.addEventListener('click', () => {
      saveCustomPortfolio(null);
      closeModal('portfolioEditorModal');
      renderPortfolioTab();
      showToast('기본 5종목(risk_agent_latest.json)으로 복원했습니다.');
    });
    $('btnPfEditorCopyCode')?.addEventListener('click', () => {
      const lines = (state.hub.editorDraft.holdings || []).map((h) => `    "${ValEngine.padTicker(h.ticker)}",  # ${h.name || h.ticker}`);
      const snippet = `DEFAULT_PORTFOLIO_TICKERS = [\n${lines.join('\n')}\n]`;
      copyText(snippet, 'portfolio_config.py DEFAULT_PORTFOLIO_TICKERS 코드 복사 완료');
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
    loadRecentStocks();
    loadCustomPortfolio();
    bindEvents();
    renderAll();
    initValuationEngine();
    fetchAgentReports(false);
    fetchMacroData(false);
    registerServiceWorker();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
