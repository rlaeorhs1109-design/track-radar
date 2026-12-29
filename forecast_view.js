(() => {
  'use strict';

  /**
   * Track Radar Read-Only Forecast View Module (forecast_view.js)
   * - 기존 생성된 JSON/리포트(learned_weights, ma_snapshots, dart_events_snapshots,
   *   news_events_snapshots, risk_agent_latest, flow_agent_latest, feedback_summary_latest)만
   *   읽기 전용으로 바인딩하여 종목 상세 시트 내부에 '예측 차트' 뷰를 렌더링한다.
   * - valuation.js 계산식·백엔드 파이프라인·수급 레이더 탭 코드와 완전 분리.
   */

  const DATA_URLS = {
    learnedWeights: './data/learned_weights.json',
    maSnapshots: './data/ma_snapshots.json',
    dartEvents: './data/dart_events_snapshots.json',
    newsEvents: './data/news_events_snapshots.json'
  };

  const cache = {
    loaded: false,
    loadingPromise: null,
    offlineFlags: {
      learnedWeights: false,
      maSnapshots: false,
      dartEvents: false,
      newsEvents: false
    },
    learnedWeights: null,
    maSnapshots: null,
    dartEvents: null,
    newsEvents: null
  };

  // 종목별 AUTO/수동 가중치 상태 (세션 내 유지, 저장/자동적용 없음 — PROPOSAL_ONLY)
  const uiStateByTicker = new Map();

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeNum(val) {
    if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function padTicker(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    return /^\d+$/.test(s) ? s.padStart(6, '0') : s.toUpperCase();
  }

  function fmtKRW(val, fallback = '-') {
    const n = safeNum(val);
    if (n === null || n <= 0) return fallback;
    return `${Math.round(n).toLocaleString('ko-KR')}원`;
  }

  function fmtPct(val, digits = 1, fallback = '-') {
    const n = safeNum(val);
    if (n === null) return fallback;
    const sign = n > 0 ? '+' : '';
    return `${sign}${n.toFixed(digits)}%`;
  }

  async function fetchJsonSafe(url, timeoutMs = 4500) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const sep = url.includes('?') ? '&' : '?';
      const res = await fetch(`${url}${sep}t=${Date.now()}`, {
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (_) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function ensureDataLoaded(force = false) {
    if (cache.loaded && !force) return cache;
    if (cache.loadingPromise && !force) return cache.loadingPromise;

    cache.loadingPromise = (async () => {
      const [lw, ma, dart, news] = await Promise.all([
        fetchJsonSafe(DATA_URLS.learnedWeights),
        fetchJsonSafe(DATA_URLS.maSnapshots),
        fetchJsonSafe(DATA_URLS.dartEvents),
        fetchJsonSafe(DATA_URLS.newsEvents)
      ]);

      cache.learnedWeights = lw || cache.learnedWeights;
      cache.maSnapshots = ma || cache.maSnapshots;
      cache.dartEvents = dart || cache.dartEvents;
      cache.newsEvents = news || cache.newsEvents;

      cache.offlineFlags.learnedWeights = !lw;
      cache.offlineFlags.maSnapshots = !ma;
      cache.offlineFlags.dartEvents = !dart;
      cache.offlineFlags.newsEvents = !news;
      cache.loaded = true;
      cache.loadingPromise = null;
      return cache;
    })();

    return cache.loadingPromise;
  }

  function normalizeWeights(raw, isEtf, hasConsTarget) {
    const w = {
      val: isEtf ? 0 : Math.max(0, safeNum(raw?.val) ?? 0),
      flow: Math.max(0, safeNum(raw?.flow) ?? 0),
      cons: hasConsTarget ? Math.max(0, safeNum(raw?.cons) ?? 0) : 0,
      news: Math.max(0, safeNum(raw?.news) ?? 0)
    };
    const sum = w.val + w.flow + w.cons + w.news;
    if (sum <= 0) {
      return isEtf
        ? { val: 0, flow: 0.65, cons: 0, news: 0.35 }
        : { val: 0.5, flow: 0.4, cons: 0, news: 0.1 };
    }
    return {
      val: w.val / sum,
      flow: w.flow / sum,
      cons: w.cons / sum,
      news: w.news / sum
    };
  }

  function buildStockModel(detailData, reports) {
    const tk = padTicker(detailData?.ticker || '');
    const lwDoc = cache.learnedWeights || {};
    const lwTickers = lwDoc.tickers && typeof lwDoc.tickers === 'object' ? lwDoc.tickers : {};
    const maTickers = cache.maSnapshots?.tickers && typeof cache.maSnapshots.tickers === 'object' ? cache.maSnapshots.tickers : {};
    const dartTickers = cache.dartEvents?.tickers && typeof cache.dartEvents.tickers === 'object' ? cache.dartEvents.tickers : {};
    const newsTickers = cache.newsEvents?.tickers && typeof cache.newsEvents.tickers === 'object' ? cache.newsEvents.tickers : {};

    const riskRecs = Array.isArray(reports?.risk?.stock_recommendations) ? reports.risk.stock_recommendations : [];
    const rr = detailData?.risk || riskRecs.find((x) => padTicker(x?.ticker) === tk) || {};
    const fl = detailData?.flow || {};
    const lw = lwTickers[tk] || null;
    const mr = maTickers[tk] || {};
    const dr = dartTickers[tk] || null;
    const nr = newsTickers[tk] || null;

    const isEtf = Boolean(detailData?.is_etf || rr.is_etf || lw?.bucket === 'ETF_SEPARATED');
    const curPrice = safeNum(detailData?.price ?? rr.current_price ?? mr.close_price);
    const tier1Fair = isEtf ? null : safeNum(detailData?.fair ?? rr.tier1_fair_value);
    const tier1Upside = isEtf ? null : safeNum(detailData?.upside ?? rr.tier1_upside_pct);
    const flowScore = safeNum(fl.flow_score ?? rr.flow_score);
    const consTarget = safeNum(lw?.consensus_target_price);

    let stopLossPrice = safeNum(rr.suggested_stop_loss_price);
    let stopLossBasis = rr.stop_loss_basis || 'PROPOSED';
    if (stopLossPrice === null && curPrice !== null && curPrice > 0) {
      stopLossPrice = Math.round((curPrice * 0.93) / 10) * 10;
      stopLossBasis = 'DEFAULT_MINUS_7PCT';
    }

    const weeklyRaw = Array.isArray(mr.weekly_closes)
      ? mr.weekly_closes.map(safeNum).filter((v) => v !== null && v > 0)
      : [];
    const histCloses = weeklyRaw.slice(-20);
    if (curPrice !== null && curPrice > 0 && (!histCloses.length || Math.round(histCloses[histCloses.length - 1]) !== Math.round(curPrice))) {
      histCloses.push(Math.round(curPrice));
    }

    const defaultWeights = lw?.weights
      ? normalizeWeights(lw.weights, isEtf, consTarget !== null && consTarget > 0)
      : normalizeWeights(
        isEtf
          ? { val: 0, flow: 0.65, cons: 0, news: 0.35 }
          : { val: 0.55, flow: 0.37, cons: 0, news: 0.08 },
        isEtf,
        consTarget !== null && consTarget > 0
      );

    const online = lwDoc.online_learning && typeof lwDoc.online_learning === 'object' ? lwDoc.online_learning : {};
    const feedback = reports?.feedback && typeof reports.feedback === 'object' ? reports.feedback : {};
    const maturedCount = Math.max(0, Math.round(safeNum(online.matured_count ?? feedback.matured_count) ?? 0));
    const minSamples = Math.max(1, Math.round(safeNum(online.min_samples ?? feedback.min_samples) ?? 20));
    const sampleStatus = String(lwDoc.sample_status || feedback.sample_status || (maturedCount < minSamples ? 'INSUFFICIENT_HISTORY' : 'ACTIVE')).toUpperCase();

    return {
      ticker: tk,
      name: detailData?.name || rr.name || lw?.name || tk,
      isEtf,
      bucket: lw?.bucket || (isEtf ? 'ETF_SEPARATED' : 'UNTRACKED_PRIOR'),
      hasLearnedEntry: Boolean(lw),
      currentPrice: curPrice,
      tier1Fair,
      tier1Upside,
      flowScore,
      flowSource: fl.flow_source || rr.flow_source || 'UNAVAILABLE',
      actionLabel: rr.action_label || '관찰 참고',
      stopLossPrice,
      stopLossBasis,
      consensusTarget: consTarget,
      sigmaDailyPct: safeNum(lw?.sigma_daily_pct),
      bandSigmaMult: safeNum(lw?.band_sigma_mult) ?? 1.0,
      defaultWeights,
      qualityFlags: Array.isArray(lw?.quality_flags) ? lw.quality_flags : [],
      trace: Array.isArray(lw?.trace) ? lw.trace : [],
      histCloses,
      hasWeeklyHistory: weeklyRaw.length >= 2,
      scorecard: {
        sampleStatus,
        maturedCount,
        minSamples,
        mapePct: safeNum(online.mape_pct),
        hit3Pct: safeNum(online.within_3pct_hit_rate_pct),
        asOfDate: lwDoc.as_of_date || feedback.as_of_date || null,
        offline: cache.offlineFlags.learnedWeights
      },
      dart: {
        available: Boolean(dr),
        source: dr?.source || (cache.offlineFlags.dartEvents ? 'OFFLINE' : 'UNAVAILABLE'),
        stale: Boolean(dr ? dr.stale_fallback : true) || cache.offlineFlags.dartEvents,
        cbBwDilutionPct: safeNum(dr?.cb_bw_dilution_pct),
        shareCancelPct: safeNum(dr?.share_cancel_pct),
        ignoredNoiseCount: Math.round(safeNum(dr?.ignored_noise_count) ?? 0),
        materialEvents: Array.isArray(dr?.material_events) ? dr.material_events : [],
        dartEventHint: rr.dart_event_hint || null
      },
      news: {
        available: Boolean(nr),
        sourceChannel: nr?.source_channel || (cache.offlineFlags.newsEvents ? 'OFFLINE' : 'UNAVAILABLE'),
        stale: Boolean(nr ? nr.stale : true) || cache.offlineFlags.newsEvents || Boolean(cache.newsEvents?.stale),
        sentimentBalance: safeNum(nr?.sentiment_balance) ?? 0,
        posCount: Math.round(safeNum(nr?.pos_count) ?? 0),
        neuCount: Math.round(safeNum(nr?.neu_count) ?? 0),
        negCount: Math.round(safeNum(nr?.neg_count) ?? 0),
        items: Array.isArray(nr?.items) ? nr.items.slice(0, 5) : []
      },
      bearCaseReasons: Array.isArray(rr.bear_case_reasons) && rr.bear_case_reasons.length
        ? rr.bear_case_reasons
        : ['근거 데이터 축적 중'],
      thesisBreakRules: Array.isArray(rr.thesis_break_exit_rules) ? rr.thesis_break_exit_rules : []
    };
  }

  function computeHorizons(model, weights) {
    const p0 = safeNum(model.currentPrice);
    if (p0 === null || p0 <= 0) return null;

    const t1Fair = (model.tier1Fair !== null && model.tier1Fair > 0 && !model.isEtf) ? model.tier1Fair : p0;
    const valDrift90 = Math.max(-0.25, Math.min(0.28, ((t1Fair / p0) - 1) * 0.45));

    const fScore = model.flowScore !== null ? model.flowScore : 50;
    const flowDrift90 = Math.max(-0.14, Math.min(0.14, ((fScore - 50) / 50) * 0.12));

    let consDrift90 = 0;
    if (model.consensusTarget !== null && model.consensusTarget > 0) {
      consDrift90 = Math.max(-0.25, Math.min(0.28, ((model.consensusTarget / p0) - 1) * 0.50));
    }

    const newsDrift90 = Math.max(-0.08, Math.min(0.08, (model.news.sentimentBalance || 0) * 0.08));
    const drift90 = (weights.val * valDrift90) + (weights.flow * flowDrift90) + (weights.cons * consDrift90) + (weights.news * newsDrift90);

    const sigmaDaily = (model.sigmaDailyPct !== null && model.sigmaDailyPct > 0)
      ? (model.sigmaDailyPct / 100.0)
      : 0.022;
    const bandMult = model.bandSigmaMult > 0 ? model.bandSigmaMult : 1.0;

    const horizons = [30, 60, 90].map((days) => {
      const frac = days / 90.0;
      const tradingDays = Math.round(days * (21.0 / 30.0));
      const sigmaH = sigmaDaily * bandMult * Math.sqrt(tradingDays);
      const mid = Math.max(10, Math.round((p0 * (1 + drift90 * frac)) / 10) * 10);
      const low = Math.max(10, Math.round((mid * Math.max(0.45, 1 - sigmaH)) / 10) * 10);
      const high = Math.max(10, Math.round((mid * (1 + sigmaH)) / 10) * 10);
      return {
        days,
        conservative: low,
        neutral: mid,
        optimistic: high,
        midChgPct: Number((((mid / p0) - 1) * 100).toFixed(1)),
        sigmaPct: Number((sigmaH * 100).toFixed(1))
      };
    });

    return {
      p0,
      horizons,
      sigmaDailyPct: Number((sigmaDaily * 100).toFixed(2)),
      bandMult
    };
  }

  function renderForecastSvg(model, fc) {
    if (!fc) {
      return '<div class="mkt-empty-fallback">현재가 데이터 부족으로 예측 차트를 표시할 수 없습니다.</div>';
    }
    const hist = model.histCloses.length ? model.histCloses.slice(-20) : [fc.p0];
    const hDays = fc.horizons;
    const allVals = hist.slice();
    hDays.forEach((h) => allVals.push(h.conservative, h.neutral, h.optimistic));
    if (model.stopLossPrice !== null && model.stopLossPrice > 0) allVals.push(model.stopLossPrice);
    if (model.consensusTarget !== null && model.consensusTarget > 0) allVals.push(model.consensusTarget);

    let minV = Math.min(...allVals) * 0.94;
    let maxV = Math.max(...allVals) * 1.06;
    if (!Number.isFinite(minV) || !Number.isFinite(maxV) || maxV <= minV) {
      minV = fc.p0 * 0.85;
      maxV = fc.p0 * 1.15;
    }

    const W = 640;
    const H = 236;
    const padL = 68;
    const padR = 54;
    const padT = 18;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const totalSlots = hist.length + 3; // +30d, +60d, +90d

    const xAt = (idx) => padL + (idx / Math.max(1, totalSlots - 1)) * plotW;
    const yAt = (v) => padT + (1 - ((v - minV) / Math.max(1, maxV - minV))) * plotH;

    const nowIdx = hist.length - 1;
    const histPath = hist.map((v, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');

    const midPts = [[nowIdx, fc.p0], ...hDays.map((h, i) => [nowIdx + i + 1, h.neutral])];
    const hiPts = [[nowIdx, fc.p0], ...hDays.map((h, i) => [nowIdx + i + 1, h.optimistic])];
    const loPts = [[nowIdx, fc.p0], ...hDays.map((h, i) => [nowIdx + i + 1, h.conservative])];

    const toPath = (pts) => pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${xAt(pt[0]).toFixed(1)},${yAt(pt[1]).toFixed(1)}`).join(' ');
    const bandPoly = [
      ...hiPts.map((pt) => `${xAt(pt[0]).toFixed(1)},${yAt(pt[1]).toFixed(1)}`),
      ...loPts.slice().reverse().map((pt) => `${xAt(pt[0]).toFixed(1)},${yAt(pt[1]).toFixed(1)}`)
    ].join(' ');

    let gridHtml = '';
    for (let g = 0; g <= 4; g += 1) {
      const gv = minV + ((maxV - minV) * g) / 4;
      const gy = yAt(gv).toFixed(1);
      gridHtml += `<line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="#1E293B" stroke-dasharray="3,3" />`;
      gridHtml += `<text x="${padL - 6}" y="${(Number(gy) + 3.5).toFixed(1)}" text-anchor="end" fill="#7C8BA1" font-size="10" font-variant-numeric="tabular-nums">${Math.round(gv).toLocaleString('ko-KR')}</text>`;
    }

    let stopHtml = '';
    if (model.stopLossPrice !== null && model.stopLossPrice > 0) {
      const sy = yAt(model.stopLossPrice).toFixed(1);
      stopHtml = `
        <line x1="${padL}" y1="${sy}" x2="${W - padR}" y2="${sy}" stroke="#F59E0B" stroke-width="1.3" stroke-dasharray="5,4" />
        <text x="${W - padR + 4}" y="${(Number(sy) + 3).toFixed(1)}" fill="#FBBF24" font-size="9.5" font-weight="700">손절</text>
      `;
    }

    let consHtml = '';
    if (model.consensusTarget !== null && model.consensusTarget > 0) {
      const cy = yAt(model.consensusTarget).toFixed(1);
      consHtml = `
        <line x1="${padL}" y1="${cy}" x2="${W - padR}" y2="${cy}" stroke="#A78BFA" stroke-width="1.2" stroke-dasharray="2,3" />
        <text x="${W - padR + 4}" y="${(Number(cy) + 3).toFixed(1)}" fill="#C4B5FD" font-size="9.5">목표</text>
      `;
    }

    const end90 = hDays[2];
    const midStroke = end90.neutral >= fc.p0 ? '#FF4B5C' : '#3B82F6';
    const bandFill = end90.neutral >= fc.p0 ? 'rgba(255, 75, 92, 0.14)' : 'rgba(59, 130, 246, 0.15)';

    const xLabels = `
      <text x="${xAt(0).toFixed(1)}" y="${H - 7}" fill="#7C8BA1" font-size="9.5">${model.hasWeeklyHistory ? '과거 주봉' : '기준'}</text>
      <text x="${xAt(nowIdx).toFixed(1)}" y="${H - 7}" text-anchor="middle" fill="#E2E8F0" font-size="10" font-weight="700">현재</text>
      ${hDays.map((h, i) => `<text x="${xAt(nowIdx + i + 1).toFixed(1)}" y="${H - 7}" text-anchor="middle" fill="#93C5FD" font-size="10">+${h.days}일</text>`).join('')}
    `;

    return `
      <svg class="fc-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(model.name)} 30 60 90일 예측 주가 차트">
        <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#0B0F17" stroke="#1E293B" rx="4" />
        ${gridHtml}
        <polygon points="${bandPoly}" fill="${bandFill}" />
        ${stopHtml}
        ${consHtml}
        <line x1="${xAt(nowIdx).toFixed(1)}" y1="${padT}" x2="${xAt(nowIdx).toFixed(1)}" y2="${H - padB}" stroke="#334155" stroke-dasharray="3,3" />
        <path d="${histPath}" fill="none" stroke="#E2E8F0" stroke-width="1.9" />
        <path d="${toPath(hiPts)}" fill="none" stroke="#FF4B5C" stroke-width="1.2" stroke-dasharray="4,3" opacity="0.85" />
        <path d="${toPath(midPts)}" fill="none" stroke="${midStroke}" stroke-width="2.3" />
        <path d="${toPath(loPts)}" fill="none" stroke="#3B82F6" stroke-width="1.2" stroke-dasharray="4,3" opacity="0.85" />
        <circle cx="${xAt(nowIdx).toFixed(1)}" cy="${yAt(fc.p0).toFixed(1)}" r="3.5" fill="#F8FAFC" />
        <text x="${(xAt(nowIdx + 3) + 4).toFixed(1)}" y="${(yAt(end90.optimistic) + 3).toFixed(1)}" fill="#FF7A86" font-size="9.5">+1σ</text>
        <text x="${(xAt(nowIdx + 3) + 4).toFixed(1)}" y="${(yAt(end90.neutral) + 3).toFixed(1)}" fill="${midStroke}" font-size="10" font-weight="700">중립</text>
        <text x="${(xAt(nowIdx + 3) + 4).toFixed(1)}" y="${(yAt(end90.conservative) + 3).toFixed(1)}" fill="#60A5FA" font-size="9.5">-1σ</text>
        ${xLabels}
      </svg>
    `;
  }

  function getTickerUiState(model) {
    let st = uiStateByTicker.get(model.ticker);
    if (!st) {
      st = {
        manualMode: false,
        manualWeights: { ...model.defaultWeights }
      };
      uiStateByTicker.set(model.ticker, st);
    }
    return st;
  }

  function renderForecastInner(container, model) {
    const uiSt = getTickerUiState(model);
    const hasCons = model.consensusTarget !== null && model.consensusTarget > 0;
    const effWeights = uiSt.manualMode
      ? normalizeWeights(uiSt.manualWeights, model.isEtf, hasCons)
      : model.defaultWeights;
    const fc = computeHorizons(model, effWeights);
    const sc = model.scorecard;
    const isInsuff = sc.maturedCount < sc.minSamples || sc.sampleStatus === 'INSUFFICIENT_HISTORY';

    const pVal = Math.round(effWeights.val * 100);
    const pFlow = Math.round(effWeights.flow * 100);
    const pCons = Math.round(effWeights.cons * 100);
    const pNews = Math.round(effWeights.news * 100);

    // 1) Horizon summary strip
    let horizonHtml = '';
    if (fc) {
      horizonHtml = `
        <div class="fc-horizon-grid">
          ${fc.horizons.map((h) => {
            const cls = h.midChgPct > 0 ? 'kr-up' : h.midChgPct < 0 ? 'kr-down' : 'muted-txt';
            return `
              <div class="fc-horizon-cell">
                <div class="fc-h-lbl">+${h.days}일 중립</div>
                <div class="fc-h-val ${cls}">${esc(fmtKRW(h.neutral))}</div>
                <div class="fc-h-sub mts-num">${esc(fmtPct(h.midChgPct, 1))} · ±${h.sigmaPct}%</div>
                <div class="fc-h-band mts-num">${esc(fmtKRW(h.conservative))} ~ ${esc(fmtKRW(h.optimistic))}</div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    // 2) Model Scorecard
    const mapeText = isInsuff
      ? `누적 중 (${sc.maturedCount}/${sc.minSamples})`
      : (sc.mapePct !== null ? `${sc.mapePct.toFixed(1)}%` : '-');
    const hit3Text = isInsuff
      ? `누적 중 (${sc.maturedCount}/${sc.minSamples})`
      : (sc.hit3Pct !== null ? `${sc.hit3Pct.toFixed(1)}%` : '-');

    // 3) DART & News Fact Feed
    const dart = model.dart;
    const dartStatusBadge = dart.stale
      ? `<span class="pill pill-kr-warn">${esc(dart.source === 'OFFLINE' ? 'OFFLINE' : 'STALE')}</span>`
      : `<span class="pill pill-neutral">${esc(dart.source)}</span>`;
    const dartBody = dart.materialEvents.length
      ? dart.materialEvents.slice(0, 4).map((e) => `
          <div class="fc-feed-item">
            <span class="pill ${safeNum(e?.impact_pct) !== null && safeNum(e?.impact_pct) < 0 ? 'pill-kr-up' : 'pill-kr-down'}">${esc(e?.event_type || 'EVENT')}</span>
            <span>${esc(e?.report_nm || '-')}</span>
            <span class="muted-txt mts-num">(${esc(e?.rcept_dt || '-')} · ${esc(fmtPct(e?.impact_pct, 2))})</span>
          </div>
        `).join('')
      : `<div class="muted-txt" style="font-size:11px;">${dart.available ? `최근 90일 유의미 공시(≥0.5%) 없음 · 노이즈 필터 ${dart.ignoredNoiseCount}건` : '공시 스냅샷 미수집 종목 (데이터 준비 중)'}</div>`;

    const news = model.news;
    const newsStatusBadge = news.stale
      ? `<span class="pill pill-kr-warn">${esc(news.sourceChannel === 'OFFLINE' ? 'OFFLINE' : 'STALE')}</span>`
      : `<span class="pill pill-neutral">${esc(news.sourceChannel)}</span>`;
    const newsBody = news.items.length
      ? news.items.map((it) => {
          const sent = String(it?.sentiment || 'neu').toLowerCase();
          const sCls = sent === 'pos' ? 'pill-kr-up' : (sent === 'neg' ? 'pill-kr-down' : 'pill-neutral');
          return `
            <div class="fc-feed-item">
              <span class="pill ${sCls}">${esc(sent)}</span>
              <a href="${esc(it?.url || '#')}" target="_blank" rel="noopener noreferrer" class="fc-news-link">${esc(it?.title || '-')}</a>
              <span class="muted-txt mts-num">(${esc(it?.source || '-')} · ${esc(it?.date || '-')})</span>
            </div>
          `;
        }).join('')
      : `<div class="muted-txt" style="font-size:11px;">수집된 뉴스 피드 없음 (${news.stale ? 'stale/미수집' : '0건'})</div>`;

    // 4) Bear Case & Thesis Break Rules
    const bearHtml = model.bearCaseReasons.map((reason, idx) => `
      <div class="fc-bear-row">
        <span class="pill pill-kr-down mts-num">#${idx + 1}</span>
        <span>${esc(reason)}</span>
      </div>
    `).join('');

    const tbHtml = model.thesisBreakRules.length
      ? model.thesisBreakRules.map((r) => {
          const stCode = String(r?.current_status || 'DATA_NEEDED').toUpperCase();
          const stCls = stCode === 'TRIGGERED'
            ? 'pill-kr-down'
            : stCode === 'WARN'
              ? 'pill-kr-warn'
              : stCode === 'OK'
                ? 'pill-emerald'
                : 'pill-neutral';
          return `
            <div class="fc-tb-card">
              <div class="fc-tb-head">
                <strong>${esc(r?.metric_name || r?.condition_type || '-')}</strong>
                <span class="pill ${stCls}">${esc(stCode)}</span>
              </div>
              <div class="fc-tb-rule">${esc(r?.trigger_rule || '-')}</div>
              ${r?.current_evidence ? `<div class="fc-tb-ev mts-num">현재: ${esc(r.current_evidence)}</div>` : ''}
            </div>
          `;
        }).join('')
      : '<div class="muted-txt" style="font-size:11px;">논리 훼손 조건 데이터 축적 중 (보유·추적 진단 대상 외 종목)</div>';

    // 5) Trace fold
    const traceHtml = model.trace.length
      ? model.trace.map((tr) => {
          const tw = tr?.weights || {};
          return `
            <div class="fc-trace-step">
              <div class="fc-tb-head">
                <strong>${esc(tr?.stage)}단계 · ${esc(tr?.name || '-')}</strong>
                <span class="pill pill-neutral mts-num">V ${Math.round((safeNum(tw.val) ?? 0) * 100)} / F ${Math.round((safeNum(tw.flow) ?? 0) * 100)} / C ${Math.round((safeNum(tw.cons) ?? 0) * 100)} / N ${Math.round((safeNum(tw.news) ?? 0) * 100)}</span>
              </div>
              <div class="muted-txt" style="font-size:11px; margin-top:2px;">${esc(tr?.detail || '-')}</div>
            </div>
          `;
        }).join('')
      : '<div class="muted-txt" style="font-size:11px;">동적 가중치 trace 데이터 없음 (기본 사전 분포 적용)</div>';

    container.innerHTML = `
      <div class="fc-root" data-fc-ticker="${esc(model.ticker)}">
        <div class="fc-section-head">
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            <strong class="fc-title">30·60·90일 예측 차트 · ±1σ 밴드</strong>
            <span class="pill pill-kr-warn">PROPOSAL_ONLY</span>
            ${isInsuff ? '<span class="pill pill-kr-warn" data-fc-insuff-badge="1">INSUFFICIENT_HISTORY</span>' : '<span class="pill pill-emerald">ONLINE_ACTIVE</span>'}
          </div>
          <span class="muted-txt mts-num" style="font-size:10.5px;">손절선 ${esc(fmtKRW(model.stopLossPrice))} (${esc(model.stopLossBasis)})</span>
        </div>

        <div class="fc-chart-box">
          <div class="mkt-chart-legend" style="margin-bottom:4px;">
            <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#E2E8F0;"></span>주간 종가</span>
            <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#FF4B5C;"></span>상승/+1σ</span>
            <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#3B82F6;"></span>하락/-1σ</span>
            <span class="mkt-legend-item"><span class="mkt-legend-dot" style="background:#F59E0B;"></span>손절선</span>
            <span class="muted-txt mts-num">일σ ${model.sigmaDailyPct !== null ? `${model.sigmaDailyPct}%` : '기본 2.2%'} (×${fc ? fc.bandMult : 1})</span>
          </div>
          ${renderForecastSvg(model, fc)}
        </div>

        ${horizonHtml}

        <!-- AUTO / 수동 가중치 슬라이더 -->
        <div class="fc-card">
          <div class="fc-card-head">
            <div class="fc-mode-group" role="group" aria-label="가중치 모드">
              <button type="button" class="mts-chip ${!uiSt.manualMode ? 'active' : ''}" data-fc-mode="auto">AUTO</button>
              <button type="button" class="mts-chip ${uiSt.manualMode ? 'active' : ''}" data-fc-mode="manual">수동</button>
            </div>
            <span class="pill pill-neutral mts-num" data-fc-weight-summary="1">
              ${uiSt.manualMode ? 'MANUAL' : 'AUTO'} · V ${pVal}% · F ${pFlow}% · C ${pCons}% · N ${pNews}%
            </span>
          </div>
          <div class="fc-sliders" data-fc-sliders="1" style="display:${uiSt.manualMode ? 'grid' : 'none'};">
            <label class="fc-slider-row">
              <span>밸류(val)${model.isEtf ? ' · ETF제외' : ''}</span>
              <input type="range" min="0" max="100" step="1" value="${pVal}" data-fc-slider="val" ${model.isEtf ? 'disabled' : ''} />
              <strong class="mts-num">${pVal}%</strong>
            </label>
            <label class="fc-slider-row">
              <span>수급(flow)</span>
              <input type="range" min="0" max="100" step="1" value="${pFlow}" data-fc-slider="flow" />
              <strong class="mts-num">${pFlow}%</strong>
            </label>
            <label class="fc-slider-row">
              <span>컨센서스(cons)${!hasCons ? ' · 미제공' : ''}</span>
              <input type="range" min="0" max="100" step="1" value="${pCons}" data-fc-slider="cons" ${!hasCons ? 'disabled' : ''} />
              <strong class="mts-num">${pCons}%</strong>
            </label>
            <label class="fc-slider-row">
              <span>뉴스(news)</span>
              <input type="range" min="0" max="100" step="1" value="${pNews}" data-fc-slider="news" />
              <strong class="mts-num">${pNews}%</strong>
            </label>
          </div>
        </div>

        <!-- 모델 성적표 카드 -->
        <div class="fc-card">
          <div class="fc-card-head">
            <strong>모델 성적표 (MAPE · ±3% 적중률)</strong>
            <span class="pill ${isInsuff ? 'pill-kr-warn' : 'pill-emerald'} mts-num">${esc(sc.sampleStatus)}</span>
          </div>
          <div class="fc-scorecard-grid">
            <div class="fc-sc-cell">
              <div class="fc-sc-lbl">평균 절대오차 (MAPE)</div>
              <div class="fc-sc-val mts-num">${esc(mapeText)}</div>
            </div>
            <div class="fc-sc-cell">
              <div class="fc-sc-lbl">±3% 방향 적중률</div>
              <div class="fc-sc-val mts-num">${esc(hit3Text)}</div>
            </div>
          </div>
          ${isInsuff ? `<div class="muted-txt" style="font-size:10.5px; margin-top:5px;">실측 만기 표본 20건 미만 구간 — 허위 적중률 표기 없이 표본을 누적 중입니다.</div>` : ''}
        </div>

        <!-- 반대 논리 & 논리 훼손 매도 기준 -->
        <div class="fc-two-col">
          <div class="fc-card">
            <div class="fc-card-head">
              <strong>반대 논리 (Bear Case)</strong>
              <span class="pill pill-kr-down">확증편향 방지</span>
            </div>
            <div class="fc-bear-list">${bearHtml}</div>
          </div>
          <div class="fc-card">
            <div class="fc-card-head">
              <strong>논리 훼손 매도/재검증 기준</strong>
              <span class="pill pill-kr-warn">PROPOSAL_ONLY</span>
            </div>
            <div class="fc-tb-list">${tbHtml}</div>
          </div>
        </div>

        <!-- DART 공시 · 뉴스 감성 피드 -->
        <div class="fc-two-col">
          <div class="fc-card">
            <div class="fc-card-head">
              <strong>DART 공시 이벤트 (90일)</strong>
              ${dartStatusBadge}
            </div>
            ${dartBody}
          </div>
          <div class="fc-card">
            <div class="fc-card-head">
              <strong>뉴스 감성 피드</strong>
              <div style="display:flex; gap:4px; align-items:center;">
                <span class="pill pill-neutral mts-num">+${news.posCount} / ·${news.neuCount} / -${news.negCount}</span>
                ${newsStatusBadge}
              </div>
            </div>
            ${newsBody}
          </div>
        </div>

        <!-- trace[] 근거 접기/펼치기 -->
        <details class="fc-trace-fold">
          <summary>가중치 산출 근거 trace[] (${model.trace.length}단계 · ${esc(model.bucket)})</summary>
          <div class="fc-trace-body">${traceHtml}</div>
        </details>
      </div>
    `;

    // Wire AUTO / Manual toggle & sliders cleanly inside this container
    container.querySelectorAll('[data-fc-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-fc-mode');
        uiSt.manualMode = mode === 'manual';
        if (uiSt.manualMode) {
          uiSt.manualWeights = { ...effWeights };
        }
        renderForecastInner(container, model);
      });
    });

    container.querySelectorAll('[data-fc-slider]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const key = inp.getAttribute('data-fc-slider');
        if (!key) return;
        uiSt.manualMode = true;
        const vVal = safeNum(container.querySelector('[data-fc-slider="val"]')?.value) ?? 0;
        const vFlow = safeNum(container.querySelector('[data-fc-slider="flow"]')?.value) ?? 0;
        const vCons = safeNum(container.querySelector('[data-fc-slider="cons"]')?.value) ?? 0;
        const vNews = safeNum(container.querySelector('[data-fc-slider="news"]')?.value) ?? 0;
        uiSt.manualWeights = {
          val: vVal / 100.0,
          flow: vFlow / 100.0,
          cons: vCons / 100.0,
          news: vNews / 100.0
        };
        renderForecastInner(container, model);
      });
    });
  }

  async function mount(container, detailData, reports = {}) {
    if (!container || !detailData || !detailData.ticker) return;
    const reqTicker = padTicker(detailData.ticker);
    container.setAttribute('data-fc-loading-ticker', reqTicker);
    if (!cache.loaded) {
      container.innerHTML = '<div class="mkt-empty-fallback">예측 차트 데이터 불러오는 중...</div>';
      await ensureDataLoaded(false);
    }
    if (container.getAttribute('data-fc-loading-ticker') !== reqTicker) return;
    const model = buildStockModel(detailData, reports);
    renderForecastInner(container, model);
  }

  window.TrackRadarForecastView = {
    preload: () => ensureDataLoaded(false),
    refresh: () => ensureDataLoaded(true),
    mount
  };
})();
