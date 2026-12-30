const CACHE_NAME = 'track-radar-v2.8.6';
const ASSETS = [
  './',
  './index.html',
  './styles.css?v=2.8.6',
  './valuation.js?v=2.8.6',
  './forecast_view.js?v=2.8.6',
  './briefings_view.js?v=2.8.6',
  './app.js?v=2.8.6',
  './manifest.json',
  './icon.svg'
];

const DATA_ASSETS = [
  './data/market_data.json',
  './data/valuation_data.json',
  './data/consensus_cache.json',
  './data/krx_universe_index.json',
  './data/driver_map.json',
  './data/driver_signals.json',
  './data/learned_weights.json',
  './data/ma_snapshots.json',
  './data/dart_events_snapshots.json',
  './data/news_events_snapshots.json',
  './data/briefings/index.json'
];

const REPORT_ASSETS = [
  './reports/daily_briefing_latest.json',
  './reports/valuation_agent_latest.json',
  './reports/flow_agent_latest.json',
  './reports/risk_agent_latest.json',
  './reports/learning_agent_latest.json',
  './reports/feedback_summary_latest.json',
  './reports/overnight_latest.json',
  './reports/pipeline_last_run.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(ASSETS);
      // data/* 및 reports/* JSON은 개별 캐시해 1건 누락 시에도 SW 설치 중단 방지
      await Promise.allSettled(
        [...DATA_ASSETS, ...REPORT_ASSETS].map((url) =>
          fetch(url, { cache: 'no-store' })
            .then((res) => (res.ok ? cache.put(url, res) : null))
            .catch(() => null)
        )
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  const isDynamicJson = (reqUrl.pathname.includes('/reports/') || reqUrl.pathname.includes('/data/'))
    && reqUrl.pathname.endsWith('.json');

  if (isDynamicJson) {
    // data/*.json, reports/*.json은 네트워크 우선(최신 스냅샷 즉시 반영) + 쿼리 제거 키로 캐시 갱신 + 오프라인 폴백
    const cacheKey = `${reqUrl.origin}${reqUrl.pathname}`;
    event.respondWith(
      fetch(event.request, { cache: 'no-store' })
        .then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, clone));
          }
          return response;
        })
        .catch(() => caches.match(cacheKey).then((hit) => hit || caches.match(event.request)))
    );
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok && event.request.url.startsWith('http')) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
