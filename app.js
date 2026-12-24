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
    PAPER_MODE: 'track_radar_paper_mode_v1'
  };

  // 수급 레이더 공개 데이터: 유동성 점수·기준일 매크로 신호등 전용 (코드 중복 없이 단일 fetch)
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
    modalValuation: null,
    paperMode: false,
    activeTab: 'val',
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

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);

    try {
      const res = await fetch(`${MARKET_DATA_URL}?t=${Date.now()}`, {
        cache: 'no-store',
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      const score = Number.isFinite(Number(data?.briefing?.score)) ? Number(data.briefing.score) : null;
      const phase = data?.briefing?.phase || null;
      const signal = scoreToSignal(score, phase);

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
        showToast(`수급 레이더 연동 완료 (유동성 ${score ?? '-'}점 · ${SIGNAL_META[signal].label})`);
      }
    } catch {
      clearTimeout(timer);
      if (state.macro.source === 'loading') {
        state.macro.signal = state.macro.signal || 'REDUCE';
      }
      state.macro.source = 'fallback';
      syncTargetMarketFilters(state.macro.signal);
      recomputeRegimeScores();
      saveMacro();
      renderAll();
      if (isManualRefresh) {
        showToast('수급 레이더 네트워크/CORS 실패 — 수동 신호등 폴백으로 전환됨');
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
    const keys = ['all', 'semi', 'battery', 'ind', 'fin', 'bio'];
    keys.forEach((k) => {
      const arr = state.valuation.bySector[k];
      if (!Array.isArray(arr) || !arr.length) return;
      state.valuation.bySector[k] = arr
        .map((r) => {
          const drvCtx = ValEngine.findDriverContextByTicker(r.ticker, state.valuation.driverMap, state.valuation.driverSignals);
          const rr = ValEngine.computeReratingScore(r, drvCtx ? drvCtx.strength : 55, macroSig);
          const underv = ValEngine.computeUndervaluedMetrics({ ...r, rerating_score: rr.score }, rr.score, macroSig);
          const exp = ValEngine.computeExplosiveRerating({ ...r, rerating_score: rr.score }, drvCtx, null, macroSig);
          return {
            ...r,
            rerating_score: rr.score,
            rerating: rr,
            sector_discount_pct: underv.sector_discount_pct,
            undervalued_score: underv.undervalued_score,
            value_trap_warn: underv.value_trap_warn,
            value_trap_reason: underv.value_trap_reason,
            ...exp
          };
        })
        .sort((a, b) => (Number(a.value_trap_warn) - Number(b.value_trap_warn)) || (b.undervalued_score - a.undervalued_score) || (b.upside_pct - a.upside_pct));
    });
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

    const keys = ['all', 'semi', 'battery', 'ind', 'fin', 'bio'];
    const normalizedSector = {};
    const tierDefault = snap.source === 'local-json' ? 2 : 3;
    keys.forEach((k) => {
      const arr = Array.isArray(snap.by_sector?.[k]) ? snap.by_sector[k] : [];
      normalizedSector[k] = arr
        .map((s) => {
          const fwdVal = num(s.forward_fair_value, num(s.fair_price, num(s.price)));
          const fwdUp = s.forward_upside_pct !== undefined ? num(s.forward_upside_pct) : num(s.upside_pct);
          const base = {
            ticker: ValEngine.padTicker(s.ticker),
            name: s.name || '',
            sector: s.sector || '국내주식',
            sector_key: s.sector_key || k,
            price: num(s.price),
            forward_fair_value: fwdVal,
            forward_upside_pct: fwdUp,
            forward_basis: s.forward_basis || 'TREND_ADJ_EST',
            revision_trend: s.revision_trend || (typeof ValEngine.normalizeRevisionTrend === 'function'
              ? ValEngine.normalizeRevisionTrend(null, num(s.rev_accel_pct), num(s.opm_improve_pp))
              : (num(s.rev_accel_pct) >= 10 && num(s.opm_improve_pp) >= 1.5 ? 'UP' : num(s.rev_accel_pct) <= -5 ? 'DOWN' : 'FLAT')),
            backlog_to_mcap: s.backlog_to_mcap ?? null,
            fair_price: fwdVal,
            upside_pct: fwdUp,
            roe: num(s.roe, 8),
            eps: s.eps !== undefined ? num(s.eps) : undefined,
            bps: s.bps !== undefined ? num(s.bps) : undefined,
            per: num(s.per),
            pbr: num(s.pbr),
            target_per: num(s.target_per, 12),
            best_model: s.best_model || 'S-RIM',
            smart_score: num(s.smart_score, ValEngine.computeSmartScore(fwdUp, s.roe)),
            audit_opinion: s.audit_opinion,
            audit_risk: s.audit_risk,
            is_managed: s.is_managed,
            capital_impairment_pct: s.capital_impairment_pct,
            delist_risk: s.delist_risk,
            consecutive_loss_years: s.consecutive_loss_years,
            market_cap_eok: s.market_cap_eok,
            market: s.market
          };
          const hf = s.hard_filter || ValEngine.evaluateHardFilter(base);
          const drvCtx = ValEngine.findDriverContextByTicker(base.ticker, state.valuation.driverMap, state.valuation.driverSignals);
          const rr = ValEngine.computeReratingScore({ ...base, hard_filter: hf }, drvCtx ? drvCtx.strength : 55);
          const underv = ValEngine.computeUndervaluedMetrics({ ...base, rerating_score: rr.score }, rr.score);
          const krFb = ValEngine.resolveKrFallbackTier(s.fallback_tier || s.kr_fallback_tier || tierDefault);
          return {
            ...base,
            hard_filter: hf,
            rerating_score: num(s.rerating_score, rr.score),
            rerating: rr,
            sector_discount_pct: s.sector_discount_pct !== undefined ? num(s.sector_discount_pct) : underv.sector_discount_pct,
            undervalued_score: s.undervalued_score !== undefined ? num(s.undervalued_score) : underv.undervalued_score,
            value_trap_warn: Boolean(s.value_trap_warn !== undefined ? s.value_trap_warn : underv.value_trap_warn),
            value_trap_reason: s.value_trap_reason || underv.value_trap_reason,
            kr_fallback_tier: krFb.tier,
            kr_fallback: krFb
          };
        })
        .filter((s) => s.hard_filter.passed)
        .sort((a, b) => (Number(a.value_trap_warn) - Number(b.value_trap_warn)) || (b.undervalued_score - a.undervalued_score) || (b.upside_pct - a.upside_pct))
        .slice(0, 10);
    });
    if (!normalizedSector.all.length && state.valuation.snapshotStocks.length) {
      normalizedSector.all = state.valuation.snapshotStocks
        .map((s) => {
          const hf = s.hard_filter || ValEngine.evaluateHardFilter(s);
          const drvCtx = ValEngine.findDriverContextByTicker(s.ticker, state.valuation.driverMap, state.valuation.driverSignals);
          const rr = ValEngine.computeReratingScore({ ...s, hard_filter: hf }, drvCtx ? drvCtx.strength : 55);
          const underv = ValEngine.computeUndervaluedMetrics({ ...s, rerating_score: rr.score }, rr.score);
          const krFb = ValEngine.resolveKrFallbackTier(s.fallback_tier || s.kr_fallback_tier || tierDefault);
          const fwdVal = num(s.forward_fair_value, num(s.fair_price));
          const fwdUp = s.forward_upside_pct !== undefined ? num(s.forward_upside_pct) : num(s.upside_pct);
          return {
            ticker: ValEngine.padTicker(s.ticker),
            name: s.name,
            sector: s.sector || '국내주식',
            sector_key: 'all',
            price: num(s.price),
            forward_fair_value: fwdVal,
            forward_upside_pct: fwdUp,
            forward_basis: s.forward_basis || 'TREND_ADJ_EST',
            revision_trend: s.revision_trend || '보합',
            backlog_to_mcap: s.backlog_to_mcap ?? null,
            fair_price: fwdVal,
            upside_pct: fwdUp,
            roe: num(s.roe, 8),
            eps: s.eps !== undefined ? num(s.eps) : undefined,
            per: num(s.per),
            pbr: num(s.pbr),
            target_per: num(s.target_per, 12),
            best_model: s.best_model || 'S-RIM',
            smart_score: ValEngine.computeSmartScore(s.upside_pct, s.roe, s.model_backtest_hit || 60),
            hard_filter: hf,
            rerating_score: rr.score,
            rerating: rr,
            sector_discount_pct: underv.sector_discount_pct,
            undervalued_score: underv.undervalued_score,
            value_trap_warn: underv.value_trap_warn,
            value_trap_reason: underv.value_trap_reason,
            kr_fallback_tier: krFb.tier,
            kr_fallback: krFb
          };
        })
        .filter((s) => s.hard_filter.passed)
        .sort((a, b) => (Number(a.value_trap_warn) - Number(b.value_trap_warn)) || (b.undervalued_score - a.undervalued_score) || (b.upside_pct - a.upside_pct))
        .slice(0, 10);
    }
    state.valuation.bySector = normalizedSector;

    rebuildValuationCardsFromSnapshot();
    rebuildLeaderTop3();
    populateValuationPresets();
    renderAll();
  }

  async function refreshWatchlistLive(showNotice = false) {
    const wl = state.valuation.watchlist;
    const snapMap = new Map(
      state.valuation.snapshotStocks.map((s) => [ValEngine.padTicker(s.ticker), s])
    );
    let liveHitCount = 0;

    const updated = await Promise.all(
      wl.map(async (item) => {
        const hit = snapMap.get(ValEngine.padTicker(item.ticker)) || null;
        const live = await ValEngine.fetchLiveNaverStock(item, hit);
        if (live) {
          liveHitCount += 1;
          return live;
        }
        return ValEngine.evaluateStockRecord(item, hit);
      })
    );

    state.valuation.cards = updated;
    if (liveHitCount > 0) {
      const liveMap = new Map(updated.map((u) => [ValEngine.padTicker(u.ticker), u]));
      state.valuation.snapshotStocks = state.valuation.snapshotStocks.map((s) => {
        const hit = liveMap.get(ValEngine.padTicker(s.ticker));
        return hit ? { ...hit, _snapOrigin: 'live', kr_fallback_tier: 1 } : s;
      });
    }
    rebuildLeaderTop3();
    populateValuationPresets();
    renderAll();

    if (showNotice) {
      showToast(
        liveHitCount > 0
          ? `실시간 시세 ${liveHitCount}종목 반영 완료`
          : '브라우저 CORS 제한으로 로컬 스냅샷 기준을 유지합니다.'
      );
    }
  }

  async function refreshScreenerLive(showNotice = false) {
    const keys = ['all', 'semi', 'battery', 'ind', 'fin', 'bio'];
    const uniqueTickers = new Set();
    keys.forEach((k) => (state.valuation.bySector[k] || []).forEach((r) => uniqueTickers.add(r.ticker)));

    let liveHitCount = 0;
    const livePriceMap = {};
    await Promise.all(
      Array.from(uniqueTickers).map(async (t) => {
        const live = await ValEngine.fetchLiveNaverStock({ ticker: t }, null);
        if (live && live.price > 0) {
          livePriceMap[t] = live.price;
          liveHitCount += 1;
        }
      })
    );

    if (liveHitCount > 0) {
      keys.forEach((k) => {
        state.valuation.bySector[k] = (state.valuation.bySector[k] || [])
          .map((r) => {
            const lp = livePriceMap[r.ticker];
            if (!lp) return r;
            const fwdFair = num(r.forward_fair_value, r.fair_price || lp);
            const fwdUp = Number((((fwdFair / lp) - 1) * 100).toFixed(1));
            const sc = ValEngine.computeSmartScore(fwdUp, r.roe, 75);
            return { ...r, price: lp, forward_upside_pct: fwdUp, upside_pct: fwdUp, smart_score: sc };
          })
          .sort((a, b) => (b.smart_score - a.smart_score) || (num(b.forward_upside_pct ?? b.upside_pct) - num(a.forward_upside_pct ?? a.upside_pct)));
      });
    }

    renderScreenerList();
    if (showNotice) {
      showToast(
        liveHitCount > 0
          ? `섹터 TOP 10 실시간 시세 ${liveHitCount}종목 반영 완료`
          : 'CORS/오프라인 환경으로 스냅샷 기준 시세를 유지합니다.'
      );
    }
  }

  function populateValuationPresets() {
    const sel = $('fPresetSelect');
    if (!sel) return;
    const cards = state.valuation.cards || [];
    const saved = ValEngine.getSavedCalcs();

    const opts = ['<option value="">-- 직접 입력 또는 적정주가 분석 종목 선택 --</option>'];
    if (cards.length) {
      opts.push('<optgroup label="관심종목 3대 모델 선행 적정주가">');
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

      const underDerivs = (ld.derivatives || []).filter((d) => isUndervaluedStock(d));
      const derivRows = underDerivs.slice(0, 3).map((d) => {
        const dTracked = state.targets.some((t) => ValEngine.padTicker(t.ticker) === ValEngine.padTicker(d.ticker));
        const dFwdFair = num(d.forward_fair_value ?? d.fair_price, 0);
        const dFwdUp = num(d.forward_upside_pct ?? d.upside_pct, 0);
        const dUpCls = dFwdUp > 0 ? 'ok' : dFwdUp < 0 ? 'neg' : 'muted-txt';
        return `
          <div class="deriv-row-line">
            <div class="deriv-line-left">
              <span class="deriv-line-name">${escapeHtml(d.name)}</span>
              <span class="deriv-line-code num">${escapeHtml(d.ticker)}</span>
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

    const wl = state.valuation.watchlist;
    const cardByTicker = new Map(
      (state.valuation.cards || []).map((c) => [ValEngine.padTicker(c.ticker), c])
    );
    const visibleWlItems = wl
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => isUndervaluedStock(cardByTicker.get(ValEngine.padTicker(item.ticker))));

    if ($('wlCountBadge')) {
      const hiddenCnt = wl.length - visibleWlItems.length;
      $('wlCountBadge').textContent = hiddenCnt > 0
        ? `저평가 ${visibleWlItems.length}/${wl.length}종목`
        : `${visibleWlItems.length}종목`;
      $('wlCountBadge').title = hiddenCnt > 0
        ? `고평가 ${hiddenCnt}종목 숨김 중 (선행 괴리율 > ${UNDERVALUED_MIN_UPSIDE_PCT}% 전환 시 자동 노출)`
        : '';
    }
    if ($('valSnapshotBadge')) $('valSnapshotBadge').textContent = state.valuation.snapshotLabel;
    const valStaleEl = $('valStaleBadge');
    if (valStaleEl) {
      if (state.valuation.valStaleFallback) {
        valStaleEl.style.display = 'inline-flex';
        valStaleEl.textContent = '⚠️ 직전 스냅샷 보존 (stale_fallback)';
        valStaleEl.title = state.valuation.valStaleReason || '외부 수집 지연으로 직전 스냅샷 유지';
      } else {
        valStaleEl.style.display = 'none';
      }
    }

    const chipsEl = $('watchlistChips');
    if (chipsEl) {
      chipsEl.innerHTML = visibleWlItems.map(({ item, idx }) => {
        const perTag = (typeof item.target_per === 'number' && item.target_per > 0)
          ? `PER ${item.target_per}x(수정)`
          : 'PER AI자동';
        return `
          <span class="wl-chip" data-wl-focus="${escapeHtml(item.ticker)}" title="클릭하면 아래 3대 모델 카드로 이동">
            ${escapeHtml(item.name)} (${escapeHtml(item.ticker)}) · ${perTag}
            <button type="button" title="삭제" data-wl-del="${idx}">×</button>
          </span>
        `;
      }).join('');
    }

    const subTab = state.valuation.subTab || 'undervalued';
    const regimeProf = ValEngine.getRegimeWeightProfile(state.macro.signal);
    const regimeMinScore = regimeProf?.explosive?.min_score ?? 70;

    // 서브탭 버튼 활성 상태 동기화
    const subTabBar = $('valSubTabBar');
    if (subTabBar) {
      subTabBar.querySelectorAll('[data-val-subtab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.valSubtab === subTab);
      });
    }

    // 통합 후보 풀 생성 (관심종목 우선 + 폭발형/드라이버 후보 병합)
    const wlCards = state.valuation.cards || [];
    const mergedPoolMap = new Map();
    wlCards.forEach((c) => mergedPoolMap.set(ValEngine.padTicker(c.ticker), c));
    if (subTab === 'explosive' || state.valuation.valFilter === 'explosive') {
      (state.valuation.leaderTop3?.all_candidates || []).forEach((c) => {
        const key = ValEngine.padTicker(c.ticker);
        if (!mergedPoolMap.has(key)) mergedPoolMap.set(key, c);
      });
      (state.valuation.leaderTop3?.explosive_candidates || []).forEach((c) => {
        const key = ValEngine.padTicker(c.ticker);
        if (!mergedPoolMap.has(key)) mergedPoolMap.set(key, c);
      });
    }
    const activePool = (subTab === 'explosive' || state.valuation.valFilter === 'explosive')
      ? Array.from(mergedPoolMap.values())
      : wlCards;

    let list = filterBySubTab(subTab, activePool);
    if (state.valuation.valFilter === 'under') {
      list = list.filter((s) => num(s.forward_upside_pct ?? s.upside_pct) >= 10);
    }

    const sortBy = state.valuation.valSort || (subTab === 'rerating' ? 'rerating' : subTab === 'explosive' ? 'explosive' : 'upside');
    if (subTab === 'explosive' || sortBy === 'explosive') {
      list.sort((a, b) =>
        (Number(isUndervaluedStock(b)) - Number(isUndervaluedStock(a))) ||
        (num(b.explosive_rerating_score) - num(a.explosive_rerating_score)) ||
        (num(b.forward_upside_pct ?? b.upside_pct) - num(a.forward_upside_pct ?? a.upside_pct))
      );
    } else if (subTab === 'rerating' || sortBy === 'rerating') {
      list.sort((a, b) =>
        (num(b.rerating_score ?? b.rerating?.score) - num(a.rerating_score ?? a.rerating?.score)) ||
        (num(b.forward_upside_pct ?? b.upside_pct) - num(a.forward_upside_pct ?? a.upside_pct))
      );
    } else {
      list.sort((a, b) => num(b.forward_upside_pct ?? b.upside_pct) - num(a.forward_upside_pct ?? a.upside_pct));
    }

    const container = $('watchlistContainer');
    if (container) {
      if (!list.length) {
        const emptyDetail = buildEmptyTabReason(subTab, activePool, regimeMinScore);
        container.innerHTML = `
          <div class="empty-box empty-undervalued" style="grid-column:1 / -1;">
            <p class="num">${escapeHtml(emptyDetail)}</p>
          </div>
        `;
      } else {
        container.innerHTML = list.map((s) => {
          const fwdFair = num(s.forward_fair_value ?? s.fair_price, 0);
          const fwdUp = num(s.forward_upside_pct ?? s.upside_pct, 0);
          const upCls = fwdUp > 0 ? 'ok' : fwdUp < 0 ? 'neg' : 'muted-txt';
          const upSigned = fmtPct(fwdUp, 1);
          const trackedIdx = state.targets.findIndex((t) => ValEngine.padTicker(t.ticker) === ValEngine.padTicker(s.ticker));
          const isTracked = trackedIdx >= 0;

          return `
            <article class="stock-val-card kw-card" id="val-card-${escapeHtml(s.ticker)}">
              <div class="kw-card-head">
                <span class="stock-name">${escapeHtml(s.name)}</span>
                <span class="leader-code num">${escapeHtml(s.ticker)}</span>
              </div>

              <div class="kw-price-strip num">
                <span>현재 <strong>${fmtKRW(s.price)}</strong></span>
                <span>선행 적정 <strong>${fmtKRW(fwdFair)}</strong></span>
                <strong class="lm-gap ${upCls}">${upSigned}</strong>
              </div>

              <div class="val-enroll-row">
                <button type="button" class="btn-enroll ${isTracked ? 'enrolled' : ''}" data-val-action="enroll-direct" data-ticker="${escapeHtml(s.ticker)}">${isTracked ? '편입됨' : '+ 편입'}</button>
                <button type="button" class="btn-sm" data-val-action="send-to-target" data-ticker="${escapeHtml(s.ticker)}">상세</button>
                ${isTracked ? '<button type="button" class="btn-sm primary" data-val-action="go-board">보드</button>' : ''}
              </div>
            </article>
          `;
        }).join('');
      }
    }

    renderScreenerList();
    renderSavedCalcs();
  }

  function renderScreenerList() {
    const container = $('undervaluedScanList');
    if (!container) return;

    const mode = state.valuation.sectorFilter;
    const subTab = state.valuation.subTab || 'undervalued';
    const regimeMinScore = ValEngine.getRegimeWeightProfile(state.macro.signal)?.explosive?.min_score ?? 70;
    const sourceArr = mode === 'explosive'
      ? (state.valuation.leaderTop3?.explosive_candidates || [])
      : (state.valuation.bySector[mode] || []);
    const rawList = sourceArr
      .map((r, origIdx) => ({ r, origIdx }))
      .filter(({ r }) => (!r.hard_filter || r.hard_filter.passed) && isUndervaluedStock(r));
    if (!rawList.length) {
      container.innerHTML = `
        <div class="empty-box empty-undervalued" style="padding:14px;">
          <p class="num">${escapeHtml(buildEmptyTabReason(mode === 'explosive' ? 'explosive' : subTab, sourceArr, regimeMinScore))}</p>
        </div>
      `;
      return;
    }

    const cleanItems = rawList.filter(({ r }) => !r.value_trap_warn).slice(0, 10);
    const renderRow = ({ r, origIdx }, rankLabel) => {
      const fwdFair = num(r.forward_fair_value ?? r.fair_price, 0);
      const fwdUp = num(r.forward_upside_pct ?? r.upside_pct, 0);
      const upStr = fmtPct(fwdUp, 1);
      const upColor = fwdUp > 0 ? 'var(--kr-up-soft)' : fwdUp < 0 ? 'var(--kr-down-soft)' : 'var(--kr-flat)';
      return `
        <div class="saved-item">
          <div style="min-width:0; flex:1;">
            <div class="screener-head-row">
              <strong class="num" style="color:var(--kr-up-soft);">${rankLabel}</strong>
              <strong>${escapeHtml(r.name)}</strong>
              <span class="leader-code num">${escapeHtml(r.ticker)}</span>
            </div>
            <div class="num" style="font-size:11.5px; color:var(--text-soft); margin-top:4px;">
              현재 ${fmtKRW(r.price)} · 선행 적정 <strong style="color:${upColor};">${fmtKRW(fwdFair)}</strong> · <strong style="color:${upColor};">${upStr}</strong>
            </div>
          </div>
          <div style="display:flex; gap:5px; flex-shrink:0;">
            <button type="button" class="btn-sm" data-scr-action="add-wl" data-sec="${escapeHtml(mode)}" data-idx="${origIdx}">+ 관심</button>
            <button type="button" class="btn-sm primary" data-scr-action="add-target" data-sec="${escapeHtml(mode)}" data-idx="${origIdx}">+ 편입</button>
          </div>
        </div>
      `;
    };

    if (!cleanItems.length) {
      container.innerHTML = `
        <div class="empty-box empty-undervalued" style="padding:14px;">
          <p class="num">${escapeHtml(buildEmptyTabReason(mode === 'explosive' ? 'explosive' : subTab, sourceArr, regimeMinScore))}</p>
        </div>
      `;
      return;
    }
    container.innerHTML = cleanItems.map((entry, idx) => renderRow(entry, `TOP ${idx + 1}`)).join('');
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

  function renderAll() {
    renderMacroBanner();
    renderPaperStrip();
    renderBoardKPIs();
    renderCards();
    renderValuationTab();
    renderLogs();
    renderSyncTab();
  }

  // --- Tabs & Modals ---
  function switchTab(tabId) {
    state.activeTab = tabId;
    document.querySelectorAll('.tab-pane').forEach((el) => {
      el.classList.toggle('active', el.id === `tab-${tabId}`);
    });
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabId);
    });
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

  // --- Valuation Watchlist Actions ---
  let lookupTimer = null;
  function handleValNamePreview() {
    clearTimeout(lookupTimer);
    lookupTimer = setTimeout(async () => {
      const nameInp = $('mName');
      const hintEl = $('mAutoPreview');
      const perInp = $('mTargetPer');
      if (!nameInp || !hintEl || !perInp) return;

      const q = (nameInp.value || '').trim();
      if (!q) {
        hintEl.textContent = '종목명을 입력하면 6자리 코드와 AI 추천 목표 PER이 자동 매칭됩니다. (비워두면 AI 자동, 숫자를 적으면 직접 기준 적용)';
        perInp.placeholder = 'AI 자동';
        return;
      }
      const found = await ValEngine.resolveTickerByName(q);
      if (found) {
        hintEl.innerHTML = `✅ 자동 매칭: <strong>${escapeHtml(found.name)}</strong> (코드 <code>${escapeHtml(found.ticker)}</code> · ${escapeHtml(found.sector)}) · AI 추천 목표 PER <strong>${found.aiPer}배</strong>`;
        if (!perInp.value) perInp.placeholder = `AI ${found.aiPer}배`;
      } else {
        hintEl.innerHTML = `🔍 '<strong>${escapeHtml(q)}</strong>' — 추가 버튼을 누르면 6자리 코드 또는 기본 추산으로 등록합니다.`;
      }
    }, 180);
  }

  async function handleAddValuationStock() {
    const nameInp = $('mName');
    const perInp = $('mTargetPer');
    if (!nameInp || !perInp) return;
    const rawInput = nameInp.value.trim();
    const customPerRaw = parseFloat(perInp.value);

    if (!rawInput) {
      showToast('종목명 또는 6자리 코드를 입력해 주세요.');
      return;
    }

    let resolved = await ValEngine.resolveTickerByName(rawInput);
    if (!resolved) {
      const digits = rawInput.replace(/[^0-9]/g, '');
      resolved = {
        name: rawInput,
        ticker: digits.length === 6 ? digits : '005930',
        sector: '관심종목',
        aiPer: 13.0
      };
    }

    const target_per = (!Number.isNaN(customPerRaw) && customPerRaw > 0)
      ? Number(customPerRaw.toFixed(1))
      : 'auto';

    const wl = state.valuation.watchlist.filter(
      (x) => ValEngine.padTicker(x.ticker) !== ValEngine.padTicker(resolved.ticker)
    );
    wl.unshift({
      ticker: ValEngine.padTicker(resolved.ticker),
      name: resolved.name,
      target_per,
      sector: resolved.sector
    });

    state.valuation.watchlist = wl;
    ValEngine.saveWatchlist(wl);
    nameInp.value = '';
    perInp.value = '';

    rebuildValuationCardsFromSnapshot();
    populateValuationPresets();
    renderAll();
    showToast(`${resolved.name} (${resolved.ticker}) 적정주가 목록에 추가됨`);
    refreshWatchlistLive(false);
  }

  function handleUpdateValTargetPer(ticker, valRaw) {
    const val = parseFloat(valRaw);
    if (!Number.isFinite(val) || val < 0.5 || val > 150) {
      showToast('0.5 ~ 150 사이의 목표 PER을 입력해 주세요.');
      return;
    }
    const t = ValEngine.padTicker(ticker);
    state.valuation.watchlist = state.valuation.watchlist.map((item) =>
      ValEngine.padTicker(item.ticker) === t ? { ...item, target_per: Number(val.toFixed(1)) } : item
    );
    ValEngine.saveWatchlist(state.valuation.watchlist);
    rebuildValuationCardsFromSnapshot();
    populateValuationPresets();
    renderAll();
    showToast(`목표 PER ${val.toFixed(1)}배 적용 완료`);
  }

  function handleResetValTargetPer(ticker) {
    const t = ValEngine.padTicker(ticker);
    state.valuation.watchlist = state.valuation.watchlist.map((item) =>
      ValEngine.padTicker(item.ticker) === t ? { ...item, target_per: 'auto' } : item
    );
    ValEngine.saveWatchlist(state.valuation.watchlist);
    rebuildValuationCardsFromSnapshot();
    populateValuationPresets();
    renderAll();
    showToast('AI 자동 목표 PER로 복원했습니다.');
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

    $('btnAddTarget')?.addEventListener('click', () => openTargetModal(-1));
    $('btnQuickExport')?.addEventListener('click', downloadJsonExport);
    $('btnQuickImport')?.addEventListener('click', () => $('jsonFileInput')?.click());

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

    $('mName')?.addEventListener('input', handleValNamePreview);
    $('btnAddValStock')?.addEventListener('click', handleAddValuationStock);
    $('btnRefreshValLive')?.addEventListener('click', () => refreshWatchlistLive(true));
    $('btnRefreshScreener')?.addEventListener('click', () => refreshScreenerLive(true));

    $('btnToggleWlJson')?.addEventListener('click', () => {
      const box = $('wlJsonExportBox');
      const codeEl = $('wlJsonExportCode');
      if (!box || !codeEl) return;
      const isOpen = box.style.display === 'block';
      if (isOpen) {
        box.style.display = 'none';
        return;
      }
      codeEl.textContent = JSON.stringify({
        description: '적정주가 AI 자동 분석 관심종목 목록입니다.',
        required_return_pct: 8.5,
        stocks: state.valuation.watchlist
      }, null, 2);
      box.style.display = 'block';
    });

    $('btnCopyWlJson')?.addEventListener('click', () => {
      const code = $('wlJsonExportCode')?.textContent || '';
      if (code) copyText(code, 'watchlist.json 코드 복사 완료');
    });

    $('watchlistChips')?.addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-wl-del]');
      if (delBtn) {
        e.stopPropagation();
        const idx = Number(delBtn.dataset.wlDel);
        if (state.valuation.watchlist.length <= 1) {
          showToast('최소 1개 이상의 관심종목이 필요합니다.');
          return;
        }
        state.valuation.watchlist.splice(idx, 1);
        ValEngine.saveWatchlist(state.valuation.watchlist);
        rebuildValuationCardsFromSnapshot();
        populateValuationPresets();
        renderAll();
        showToast('관심종목 삭제 완료');
        return;
      }

      const chip = e.target.closest('[data-wl-focus]');
      if (!chip) return;
      const ticker = chip.dataset.wlFocus;
      const cardEl = document.getElementById(`val-card-${ticker}`);
      if (cardEl) {
        cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        cardEl.classList.add('val-highlight');
        setTimeout(() => cardEl.classList.remove('val-highlight'), 1400);
      }
    });

    $('valSubTabBar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-val-subtab]');
      if (!btn) return;
      const nextSub = btn.dataset.valSubtab;
      if (!['undervalued', 'rerating', 'explosive'].includes(nextSub)) return;
      state.valuation.subTab = nextSub;
      state.valuation.valFilter = nextSub === 'explosive' ? 'explosive' : 'all';
      state.valuation.valSort = nextSub === 'rerating' ? 'rerating' : nextSub === 'explosive' ? 'explosive' : 'upside';
      $('valSubTabBar').querySelectorAll('[data-val-subtab]').forEach((b) => b.classList.toggle('active', b === btn));
      $('valFilterRow')?.querySelectorAll('.seg-tab, .filter-btn').forEach((b) => {
        const match = (nextSub === 'explosive' && b.dataset.valFilter === 'explosive')
          || (nextSub === 'rerating' && b.dataset.valSort === 'rerating')
          || (nextSub === 'undervalued' && b.dataset.valFilter === 'all' && b.dataset.valSort === 'upside');
        b.classList.toggle('active', match);
      });
      renderValuationTab();
    });

    $('valFilterRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-val-filter], [data-val-sort]');
      if (!btn) return;
      if (btn.dataset.valFilter) {
        state.valuation.valFilter = btn.dataset.valFilter;
      }
      state.valuation.valSort = btn.dataset.valSort || (state.valuation.valFilter === 'explosive' ? 'explosive' : 'upside');
      if (state.valuation.valFilter === 'explosive') {
        state.valuation.subTab = 'explosive';
      } else if (state.valuation.valSort === 'rerating') {
        state.valuation.subTab = 'rerating';
      } else {
        state.valuation.subTab = 'undervalued';
      }
      $('valFilterRow').querySelectorAll('.seg-tab, .filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderValuationTab();
    });

    $('watchlistContainer')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-val-action]');
      if (!btn) return;
      const action = btn.dataset.valAction;
      if (action === 'go-board') {
        switchTab('board');
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      const ticker = btn.dataset.ticker;
      if (action === 'apply-per') {
        const inp = document.querySelector(`[data-per-input="${ticker}"]`);
        if (inp) handleUpdateValTargetPer(ticker, inp.value);
      } else if (action === 'reset-per') {
        handleResetValTargetPer(ticker);
      } else if (action === 'enroll-direct') {
        const card = findValuationByTicker(ticker);
        if (card) enrollValuationDirectlyToBoard(card);
      } else if (action === 'send-to-target') {
        const card = findValuationByTicker(ticker);
        if (card) openTargetModalWithValuation(card);
      }
    });

    $('sectorFilterRow')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sector-filter]');
      if (!btn) return;
      state.valuation.sectorFilter = btn.dataset.sectorFilter;
      $('sectorFilterRow').querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderScreenerList();
    });

    $('undervaluedScanList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-scr-action]');
      if (!btn) return;
      const action = btn.dataset.scrAction;
      const sec = btn.dataset.sec;
      const idx = Number(btn.dataset.idx);
      const pool = sec === 'explosive'
        ? (state.valuation.leaderTop3?.explosive_candidates || [])
        : (state.valuation.bySector[sec] || []);
      const cand = pool[idx];
      if (!cand) return;

      if (action === 'add-wl') {
        const t = ValEngine.padTicker(cand.ticker);
        const wl = state.valuation.watchlist.filter((x) => ValEngine.padTicker(x.ticker) !== t);
        wl.unshift({ ticker: t, name: cand.name, target_per: cand.target_per || 'auto', sector: cand.sector });
        state.valuation.watchlist = wl;
        ValEngine.saveWatchlist(wl);
        rebuildValuationCardsFromSnapshot();
        populateValuationPresets();
        renderAll();
        showToast(`${cand.name} 관심종목에 추가됨`);
      } else if (action === 'add-target') {
        openTargetModalWithValuation(cand);
      }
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
    fetchMacroData(false);
    registerServiceWorker();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
