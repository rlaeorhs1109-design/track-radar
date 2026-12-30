(() => {
  'use strict';

  /**
   * Track Radar 시황 일지(블로그형 누적 피드) 독립 모듈 (briefings_view.js)
   * - 첫 진입 시 data/briefings/index.json + 최신 1개 월 파일(YYYY-MM.json)만 경량 로드
   * - 과거 월은 월 선택 칩 클릭 시에만 지연 로드(lazy fetch) 후 메모리 캐시
   * - valuation.js 및 백엔드 파이프라인과 완전 분리, 읽기 전용 바인딩
   */

  const INDEX_URL = './data/briefings/index.json';
  const BASE_DIR = './data/briefings';

  const state = {
    indexDoc: null,
    indexLoaded: false,
    indexOffline: false,
    monthCache: new Map(), // month -> { posts: [], updated_at_kst, offline: bool }
    selectedMonth: null,
    slotFilter: 'all', // 'all' | 'morning' | 'closing'
    expandedIds: new Set(),
    container: null
  };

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

  function fmtKRW(val, fallback = '-') {
    const n = safeNum(val);
    if (n === null || n <= 0) return fallback;
    return `${Math.round(n).toLocaleString('ko-KR')}원`;
  }

  function fmtPct(val, digits = 2, fallback = '-') {
    const n = safeNum(val);
    if (n === null) return fallback;
    return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`;
  }

  function fmtEok(val, fallback = '-') {
    const n = safeNum(val);
    if (n === null) return fallback;
    const r = Math.round(n);
    return `${r > 0 ? '+' : ''}${r.toLocaleString('ko-KR')}억`;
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

  async function loadIndex(force = false) {
    if (state.indexLoaded && !force) return state.indexDoc;
    const doc = await fetchJsonSafe(INDEX_URL);
    state.indexLoaded = true;
    if (doc && typeof doc === 'object') {
      state.indexDoc = doc;
      state.indexOffline = false;
      const months = Array.isArray(doc.months) ? doc.months : [];
      if (!state.selectedMonth || !months.includes(state.selectedMonth)) {
        state.selectedMonth = doc.latest_month || months[0] || null;
      }
    } else {
      state.indexOffline = true;
    }
    return state.indexDoc;
  }

  async function loadMonth(monthKey, force = false) {
    if (!monthKey) return null;
    if (!force && state.monthCache.has(monthKey)) {
      return state.monthCache.get(monthKey);
    }
    const url = `${BASE_DIR}/${encodeURIComponent(monthKey)}.json`;
    const doc = await fetchJsonSafe(url);
    if (doc && typeof doc === 'object' && Array.isArray(doc.posts)) {
      const entry = {
        month: monthKey,
        updated_at_kst: doc.updated_at_kst || '',
        posts: doc.posts,
        offline: false
      };
      state.monthCache.set(monthKey, entry);
      return entry;
    }
    const prev = state.monthCache.get(monthKey);
    if (prev) return { ...prev, offline: true };
    const emptyEntry = { month: monthKey, updated_at_kst: '', posts: [], offline: true };
    state.monthCache.set(monthKey, emptyEntry);
    return emptyEntry;
  }

  function renderPostDetailHtml(post) {
    const m = post.market_metrics || {};
    const ov = post.overnight || {};
    const holdings = Array.isArray(post.holdings) ? post.holdings : [];
    const dn = post.dart_news || {};
    const tips = Array.isArray(post.beginner_tips) ? post.beginner_tips : [];
    const fresh = post.data_freshness || {};

    const kospi = safeNum(m.kospi);
    const kospiPct = safeNum(m.kospi_pct);
    const kosdaq = safeNum(m.kosdaq);
    const kosdaqPct = safeNum(m.kosdaq_pct);
    const usdkrw = safeNum(m.usdkrw);
    const dep = safeNum(m.deposit_tril);
    const cred = safeNum(m.credit_tril);
    const credRatio = safeNum(m.credit_ratio);
    const valTril = safeNum(m.total_val_tril);

    const pctCls = (v) => {
      const n = safeNum(v);
      return n !== null ? (n > 0 ? 'kr-up' : n < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
    };

    const marketGrid = `
      <div class="br-sub-head">
        <strong>지수 · 수급 · 예탁금/신용 (T+1)</strong>
        <span class="muted-txt mts-num">기준일 ${esc(m.as_of_date || '-')} · 예탁/신용 ${esc(m.deposit_credit_lag || 'T+1')}</span>
      </div>
      <div class="br-kpi-grid">
        <div class="br-kpi-cell">
          <div class="br-kpi-lbl">KOSPI</div>
          <div class="br-kpi-val mts-num">${kospi !== null ? kospi.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) : '-'}</div>
          <div class="br-kpi-sub mts-num ${pctCls(kospiPct)}">${esc(fmtPct(kospiPct, 2))}</div>
        </div>
        <div class="br-kpi-cell">
          <div class="br-kpi-lbl">KOSDAQ</div>
          <div class="br-kpi-val mts-num">${kosdaq !== null ? kosdaq.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) : '-'}</div>
          <div class="br-kpi-sub mts-num ${pctCls(kosdaqPct)}">${esc(fmtPct(kosdaqPct, 2))}</div>
        </div>
        <div class="br-kpi-cell">
          <div class="br-kpi-lbl">원/달러 · 거래대금</div>
          <div class="br-kpi-val mts-num">${usdkrw !== null ? `${usdkrw.toLocaleString('ko-KR', { maximumFractionDigits: 1 })}원` : '-'}</div>
          <div class="br-kpi-sub mts-num muted-txt">${valTril !== null ? `거래 ${valTril.toFixed(2)}조` : '-'}</div>
        </div>
        <div class="br-kpi-cell">
          <div class="br-kpi-lbl">예탁금 · 신용 (T+1)</div>
          <div class="br-kpi-val mts-num">${dep !== null ? `${dep.toFixed(2)}조` : '-'}</div>
          <div class="br-kpi-sub mts-num ${credRatio !== null && credRatio >= 35 ? 'kr-warn' : 'kr-emerald'}">신용 ${cred !== null ? `${cred.toFixed(2)}조` : '-'} (${credRatio !== null ? `${credRatio.toFixed(1)}%` : '-'})</div>
        </div>
        <div class="br-kpi-cell">
          <div class="br-kpi-lbl">당일 코스피 외인 · 기관</div>
          <div class="br-kpi-val mts-num ${pctCls(m.day_foreign_kp_eok)}">외 ${esc(fmtEok(m.day_foreign_kp_eok))}</div>
          <div class="br-kpi-sub mts-num ${pctCls(m.day_inst_kp_eok)}">기 ${esc(fmtEok(m.day_inst_kp_eok))}</div>
        </div>
        <div class="br-kpi-cell">
          <div class="br-kpi-lbl">당일 코스닥 외인 · 기관</div>
          <div class="br-kpi-val mts-num ${pctCls(m.day_foreign_kd_eok)}">외 ${esc(fmtEok(m.day_foreign_kd_eok))}</div>
          <div class="br-kpi-sub mts-num ${pctCls(m.day_inst_kd_eok)}">기 ${esc(fmtEok(m.day_inst_kd_eok))}</div>
        </div>
      </div>
    `;

    // 중소형주 · 코스닥 중심 설명 & 섹터 순환매 섹션
    const ks = post.kosdaq_smallcap && typeof post.kosdaq_smallcap === 'object' ? post.kosdaq_smallcap : null;
    let kosdaqBlock = '';
    if (ks) {
      const spread = safeNum(ks.kosdaq_vs_kospi_spread_pp);
      const spreadCls = spread !== null ? (spread > 0 ? 'pill-kr-up' : spread < 0 ? 'pill-kr-down' : 'pill-neutral') : 'pill-neutral';
      const isStaleKs = ks.status === 'STALE_DELAYED';
      const strongArr = Array.isArray(ks.strong_sectors) ? ks.strong_sectors : [];
      const weakArr = Array.isArray(ks.weak_sectors) ? ks.weak_sectors : [];
      const sectorPills = [
        ...strongArr.map((s) => `<span class="pill pill-kr-up mts-num">${esc(s?.name || '-')}${safeNum(s?.momentum_5d) !== null ? ` ${esc(fmtPct(s.momentum_5d, 1))}` : ''}</span>`),
        ...weakArr.map((s) => `<span class="pill pill-kr-down mts-num">${esc(s?.name || '-')}${safeNum(s?.momentum_5d) !== null ? ` ${esc(fmtPct(s.momentum_5d, 1))}` : ''}</span>`)
      ].join('');

      kosdaqBlock = `
        <div class="br-sub-section">
          <div class="br-sub-head">
            <strong>중소형주 · 코스닥 흐름 &amp; 섹터 순환매</strong>
            <div style="display:flex; gap:5px; align-items:center; flex-wrap:wrap;">
              ${isStaleKs ? '<span class="pill pill-kr-warn">기준일 지연</span>' : ''}
              ${spread !== null ? `<span class="pill ${spreadCls} mts-num">코스닥 상대강도 ${spread > 0 ? '+' : ''}${spread.toFixed(2)}%p</span>` : ''}
            </div>
          </div>
          <div class="br-kosdaq-box ${isStaleKs ? 'is-stale' : ''}">
            <div class="br-kosdaq-headline">${esc(ks.headline || '')}</div>
            <div class="br-kosdaq-desc">${esc(ks.cause_summary || '')}</div>
            ${ks.sector_rotation_line ? `<div class="br-kosdaq-rot">${esc(ks.sector_rotation_line)}</div>` : ''}
            ${sectorPills ? `<div class="br-chip-wrap" style="margin-top:6px;">${sectorPills}</div>` : ''}
          </div>
        </div>
      `;
    }

    let ovBlock = '';
    if (ov.available) {
      const ovReg = String(ov.regime || 'NEUTRAL').toUpperCase();
      const ovCls = ovReg === 'RISK_ON' ? 'pill-kr-up' : ovReg === 'RISK_OFF' ? 'pill-kr-down' : 'pill-kr-warn';
      const ovScore = safeNum(ov.sentiment_score);
      const secDirObj = ov.sector_directions && typeof ov.sector_directions === 'object' ? ov.sector_directions : {};
      const secChips = Object.values(secDirObj).map((s) => {
        const dir = String(s?.direction || 'NEUTRAL').toUpperCase();
        const c = dir === 'TAILWIND' ? 'pill-kr-up' : dir === 'HEADWIND' ? 'pill-kr-down' : 'pill-neutral';
        const ko = dir === 'TAILWIND' ? '순풍' : dir === 'HEADWIND' ? '역풍' : '중립';
        return `<span class="pill ${c}">${esc(s?.label || '-')} ${ko}</span>`;
      }).join('');
      ovBlock = `
        <div class="br-sub-section">
          <div class="br-sub-head">
            <strong>해외 야간 오버나이트 (미국 기준일 ${esc(ov.us_trade_date || '-')})</strong>
            <span class="pill ${ovCls} mts-num">${esc(ovReg)}${ovScore !== null ? ` · ${ovScore.toFixed(1)}점` : ''}</span>
          </div>
          <div class="br-ov-strip mts-num">
            <span>S&amp;P500 <strong class="${pctCls(ov.sp500_pct)}">${esc(fmtPct(ov.sp500_pct, 2))}</strong></span>
            <span>나스닥 <strong class="${pctCls(ov.nasdaq_pct)}">${esc(fmtPct(ov.nasdaq_pct, 2))}</strong></span>
            <span>필라반도체 <strong class="${pctCls(ov.sox_pct)}">${esc(fmtPct(ov.sox_pct, 2))}</strong></span>
            <span>EWY <strong class="${pctCls(ov.ewy_pct)}">${esc(fmtPct(ov.ewy_pct, 2))}</strong></span>
          </div>
          ${secChips ? `<div class="br-chip-wrap">${secChips}</div>` : ''}
          ${ov.overlay_label ? `<div class="muted-txt" style="font-size:11px; margin-top:4px;">장전 참고: ${esc(ov.overlay_label)}</div>` : ''}
        </div>
      `;
    }

    const holdingsHtml = holdings.length
      ? `
        <div class="br-sub-section">
          <div class="br-sub-head">
            <strong>보유 ${holdings.length}종목 점검</strong>
            <span class="muted-txt mts-num">기준일 ${esc(fresh.risk_as_of || '-')}</span>
          </div>
          <div class="br-holdings-list">
            ${holdings.map((h) => {
              const up = safeNum(h.tier1_upside_pct);
              const actCode = String(h.action_code || '').toUpperCase();
              const actCls = actCode === 'STAGED_REVIEW' ? 'pill-emerald' : actCode === 'REVERIFY' ? 'pill-kr-warn' : actCode === 'HOLD_OFF' ? 'pill-kr-down' : 'pill-neutral';
              const wCap = safeNum(h.suggested_weight_cap_pct);
              return `
                <div class="br-holding-row">
                  <div class="br-holding-top">
                    <div>
                      <strong>${esc(h.name)}</strong>
                      <span class="mts-row-code mts-num">${esc(h.ticker)}</span>
                    </div>
                    <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                      <span class="mts-num" style="font-weight:700;">${esc(fmtKRW(h.current_price))}</span>
                      <span class="mts-num ${h.is_etf ? 'muted-txt' : pctCls(up)}">${h.is_etf ? 'ETF분리' : esc(fmtPct(up, 1))}</span>
                      <span class="pill ${actCls}">${esc(h.action_label)}</span>
                      ${wCap !== null ? `<span class="pill pill-neutral mts-num">상한 ${wCap.toFixed(0)}%</span>` : ''}
                    </div>
                  </div>
                  ${h.top_bear_reason ? `<div class="br-holding-bear">주의: ${esc(h.top_bear_reason)}</div>` : ''}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `
      : '';

    const dartList = Array.isArray(dn.dart_highlights) ? dn.dart_highlights : [];
    const newsList = Array.isArray(dn.news_highlights) ? dn.news_highlights : [];
    const dartNewsHtml = `
      <div class="br-sub-section">
        <div class="br-sub-head">
          <strong>공시(DART) · 뉴스 감성 요약</strong>
          <span class="muted-txt mts-num">공시 ${esc(dn.dart_as_of || '-')} · 뉴스 ${esc(dn.news_as_of || '-')}</span>
        </div>
        <div class="br-dn-grid">
          <div class="br-dn-box">
            <div class="br-dn-title">
              <span>DART 공시 (90일 유의미 ${safeNum(dn.dart_material_total) ?? 0}건)</span>
              ${dn.dart_stale ? '<span class="pill pill-kr-warn">STALE</span>' : '<span class="pill pill-neutral">정상</span>'}
            </div>
            ${dartList.length ? dartList.map((d) => `
              <div class="br-dn-line">
                <strong>${esc(d.name)}</strong>: ${d.material_count > 0 ? esc(d.latest_event || `유의미 ${d.material_count}건`) : `유의미 공시 없음 (노이즈 ${d.ignored_noise_count || 0}건)`}
              </div>
            `).join('') : '<div class="muted-txt" style="font-size:11px;">공시 데이터 준비 중</div>'}
          </div>
          <div class="br-dn-box">
            <div class="br-dn-title">
              <span>보유 종목 뉴스 감성</span>
              ${dn.news_stale ? '<span class="pill pill-kr-warn">STALE</span>' : '<span class="pill pill-neutral">정상</span>'}
            </div>
            ${newsList.length ? newsList.map((n) => {
              const s = String(n.top_sentiment || 'neu').toLowerCase();
              const sc = s === 'pos' ? 'pill-kr-up' : s === 'neg' ? 'pill-kr-down' : 'pill-neutral';
              return `
                <div class="br-dn-line">
                  <strong>${esc(n.name)}</strong>
                  <span class="muted-txt mts-num">(+${n.pos || 0}/·${n.neu || 0}/-${n.neg || 0})</span>
                  ${n.top_title ? ` <span class="pill ${sc}">${esc(s)}</span> ${esc(n.top_title)}` : ''}
                </div>
              `;
            }).join('') : '<div class="muted-txt" style="font-size:11px;">뉴스 데이터 준비 중</div>'}
          </div>
        </div>
      </div>
    `;

    const tipsHtml = tips.length
      ? `
        <div class="br-sub-section">
          <div class="br-sub-head"><strong>현인의 쉬운 용어 풀이</strong></div>
          <div class="br-tips-list">
            ${tips.map((t) => `
              <div class="br-tip-item">
                <strong>${esc(t?.term || '-')}</strong>
                <div>${esc(t?.explain || '')}</div>
              </div>
            `).join('')}
          </div>
        </div>
      `
      : '';

    const freshHtml = `
      <div class="br-fresh-bar mts-num">
        <span>지수 ${esc(fresh.index_as_of || fresh.market_data_as_of || '-')}${fresh.index_source ? ` (${esc(fresh.index_source)})` : ''}</span>
        <span>예탁·신용(T+1) ${esc(fresh.market_data_as_of || '-')}</span>
        <span>미국 ${esc(fresh.overnight_us_as_of || '-')}</span>
        <span>수급/리스크 ${esc(fresh.risk_as_of || fresh.flow_as_of || '-')}</span>
        <span>DART ${esc(fresh.dart_as_of || '-')}</span>
        <span>뉴스 ${esc(fresh.news_as_of || '-')}</span>
        <span>작성 ${esc(post.generated_at_kst || '-')}</span>
      </div>
    `;

    return `
      <div class="br-detail-body">
        <div class="br-sub-section">${marketGrid}</div>
        ${kosdaqBlock}
        ${ovBlock}
        ${holdingsHtml}
        ${dartNewsHtml}
        ${tipsHtml}
        ${freshHtml}
      </div>
    `;
  }

  function render() {
    const root = state.container;
    if (!root) return;

    const indexDoc = state.indexDoc;
    const months = Array.isArray(indexDoc?.months) ? indexDoc.months : [];
    const activeMonth = state.selectedMonth || months[0] || null;
    const monthEntry = activeMonth ? state.monthCache.get(activeMonth) : null;
    const allPosts = Array.isArray(monthEntry?.posts) ? monthEntry.posts : [];
    const filtered = state.slotFilter === 'all'
      ? allPosts
      : allPosts.filter((p) => String(p?.slot || '') === state.slotFilter);

    const monthChipsHtml = months.length
      ? months.map((m) => `
          <button type="button" class="mts-chip ${m === activeMonth ? 'active' : ''}" data-br-month="${esc(m)}">${esc(m)}</button>
        `).join('')
      : '<span class="muted-txt" style="font-size:11px;">저장된 월 없음</span>';

    const slotChips = [
      { key: 'all', label: '전체' },
      { key: 'morning', label: '장전 (08:15)' },
      { key: 'closing', label: '장마감 (17:15)' }
    ].map((s) => `
      <button type="button" class="mts-chip ${state.slotFilter === s.key ? 'active' : ''}" data-br-slot="${esc(s.key)}">${esc(s.label)}</button>
    `).join('');

    let feedHtml = '';
    if (state.indexOffline && !indexDoc) {
      feedHtml = '<div class="mkt-empty-fallback">시황 일지 인덱스를 불러올 수 없습니다 (오프라인 또는 미생성 상태).</div>';
    } else if (!filtered.length) {
      feedHtml = `<div class="mkt-empty-fallback">${activeMonth ? `${esc(activeMonth)} 월의 선택한 조건(${state.slotFilter === 'morning' ? '장전' : state.slotFilter === 'closing' ? '장마감' : '전체'}) 일지가 아직 없습니다.` : '아직 누적된 시황 일지가 없습니다.'}</div>`;
    } else {
      feedHtml = filtered.map((post) => {
        const pid = String(post.id || '');
        const isOpen = state.expandedIds.has(pid);
        const isMorning = post.slot === 'morning';
        const slotCls = isMorning ? 'pill-kr-warn' : 'pill-kr-up';
        const macroSig = String(post.macro?.signal || 'REDUCE').toUpperCase();
        const macroCls = macroSig === 'ALLOW' ? 'pill-emerald' : macroSig === 'BLOCK' ? 'pill-kr-down' : 'pill-kr-warn';
        const m = post.market_metrics || {};
        const ov = post.overnight || {};
        const isStaleDate = Boolean(post.date_mismatch_stale || m.date_mismatch_stale);
        const kpVal = safeNum(m.kospi);
        const kpPct = safeNum(m.kospi_pct);
        const kdVal = safeNum(m.kosdaq);
        const kdPct = safeNum(m.kosdaq_pct);
        const kpCls = kpPct !== null ? (kpPct > 0 ? 'kr-up' : kpPct < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
        const kdCls = kdPct !== null ? (kdPct > 0 ? 'kr-up' : kdPct < 0 ? 'kr-down' : 'muted-txt') : 'muted-txt';
        const credR = safeNum(m.credit_ratio);
        const depT = safeNum(m.deposit_tril);
        const idxAsOf = m.as_of_date || post.data_freshness?.index_as_of || '-';

        return `
          <article class="br-card ${isOpen ? 'expanded' : ''}" data-br-post-id="${esc(pid)}">
            <div class="br-card-top">
              <div class="br-card-meta">
                <span class="br-date mts-num">${esc(post.date || '-')}</span>
                <span class="pill ${slotCls}">${esc(post.slot_label || (isMorning ? '장전' : '장마감'))} · ${esc(post.slot_time_kst || '')}</span>
                <span class="pill ${macroCls}">${esc(macroSig)} · ${esc(post.macro?.label || '')}</span>
                ${isStaleDate ? `<span class="pill pill-kr-warn" data-br-stale-badge="1">${esc(post.stale_notice || `기준일 ${idxAsOf} 지연`)}</span>` : ''}
                <span class="pill pill-neutral">PROPOSAL_ONLY</span>
              </div>
              <button type="button" class="btn-sm ${isOpen ? 'primary' : ''}" data-br-toggle="${esc(pid)}" aria-expanded="${isOpen ? 'true' : 'false'}">
                ${isOpen ? '접기 ▴' : '상세 펼치기 ▾'}
              </button>
            </div>

            <h3 class="br-title">${esc(post.title || '시황 일지')}</h3>

            <div class="br-weather-box ${isStaleDate ? 'is-stale' : ''}">
              <span class="br-weather-ico" aria-hidden="true">${isStaleDate ? '⏳' : (isMorning ? '🌅' : '🌇')}</span>
              <span class="br-weather-txt">${esc(post.weather_line || '')}</span>
            </div>

            <p class="br-sage-summary">${esc(post.sage_summary || '')}</p>

            <div class="br-quick-strip mts-num">
              <span>KOSPI <strong class="${kpCls}">${kpVal !== null ? `${kpVal.toLocaleString('ko-KR', { maximumFractionDigits: 2 })} ` : ''}${esc(fmtPct(kpPct, 2))}</strong></span>
              <span>KOSDAQ <strong class="${kdCls}">${kdVal !== null ? `${kdVal.toLocaleString('ko-KR', { maximumFractionDigits: 2 })} ` : ''}${esc(fmtPct(kdPct, 2))}</strong></span>
              <span>예탁금(T+1) <strong>${depT !== null ? `${depT.toFixed(2)}조` : '-'}</strong></span>
              <span>신용비율(T+1) <strong>${credR !== null ? `${credR.toFixed(1)}%` : '-'}</strong></span>
              <span class="muted-txt">지수기준 ${esc(idxAsOf)}</span>
            </div>

            ${isOpen ? renderPostDetailHtml(post) : ''}
          </article>
        `;
      }).join('');
    }

    root.innerHTML = `
      <div class="mts-panel br-panel">
        <div class="mts-panel-head">
          <div>
            <span class="mts-panel-title">시황 일지 · 투자의 현인 누적 피드</span>
            <span class="muted-txt mts-num" style="font-size:11px; margin-left:6px;">
              총 ${safeNum(indexDoc?.total_posts) ?? allPosts.length}편 · 월별 지연 로드
            </span>
          </div>
          <button type="button" class="btn-sm" data-br-refresh="1" title="시황 일지 새로고침">↻</button>
        </div>

        <div class="br-controls">
          <div class="br-ctrl-group">
            <span class="br-ctrl-lbl">월 선택</span>
            <div class="mts-chip-row" role="group" aria-label="월 선택">${monthChipsHtml}</div>
          </div>
          <div class="br-ctrl-group">
            <span class="br-ctrl-lbl">구분</span>
            <div class="mts-chip-row" role="group" aria-label="장전 장마감 필터">${slotChips}</div>
          </div>
        </div>

        <div class="br-feed" id="briefingsFeedList">${feedHtml}</div>
      </div>
    `;

    // Bind events cleanly inside root
    root.querySelectorAll('[data-br-month]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const m = btn.getAttribute('data-br-month');
        if (!m || m === state.selectedMonth) return;
        state.selectedMonth = m;
        render();
        await loadMonth(m, false);
        render();
      });
    });

    root.querySelectorAll('[data-br-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.slotFilter = btn.getAttribute('data-br-slot') || 'all';
        render();
      });
    });

    root.querySelectorAll('[data-br-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.getAttribute('data-br-toggle');
        if (!pid) return;
        if (state.expandedIds.has(pid)) state.expandedIds.delete(pid);
        else state.expandedIds.add(pid);
        render();
      });
    });

    root.querySelector('[data-br-refresh]')?.addEventListener('click', async () => {
      await mount(root, true);
    });
  }

  async function mount(container, force = false) {
    if (!container) return;
    state.container = container;
    if (!state.indexLoaded || force) {
      container.innerHTML = '<div class="mkt-empty-fallback">시황 일지 불러오는 중...</div>';
      await loadIndex(force);
    }
    if (state.selectedMonth) {
      await loadMonth(state.selectedMonth, force);
    }
    render();
  }

  window.TrackRadarBriefingsView = {
    mount,
    refresh: () => (state.container ? mount(state.container, true) : loadIndex(true)),
    getLoadedMonths: () => Array.from(state.monthCache.keys())
  };
})();
