/**
 * Service worker.
 *
 * Caching strategy
 *   - navigation + static assets: cache-first from the versioned cache, so a
 *     document and its scripts are never paired across versions; a new build
 *     arrives only after the user activates the waiting service worker;
 *   - offline fallback: cached shell, then a styled offline page;
 *   - vendored engine files: cache-first (they are immutable and large).
 */

const BASE_PATH = self.location.pathname.replace(/[^/]+$/, '');
const VERSION = 'v2.2.0';

/** Identifies this app's cache scope, so sibling PWAs on the same origin are
 *  never touched. */
const SCOPE_KEY = BASE_PATH === '/' ? 'root' : BASE_PATH.replace(/^\/+|\/+$/g, '');
const CACHE_PREFIX = 'pwa-cache';
const CACHE_NAME = `${CACHE_PREFIX}::${SCOPE_KEY}::${VERSION}`;
/** Cache names used by earlier releases of this app. */
const LEGACY_PREFIX = `${CACHE_PREFIX}${BASE_PATH.replace(/\//g, '-')}`;

const PRECACHE_URLS = [
  '',
  'index.html',
  'offline.html',
  'manifest.json',
  'css/style.css',
  'js/app.js',
  'js/config.js',
  'js/i18n.js',
  'js/util.js',
  'js/ui.js',
  'js/pwa.js',
  'js/cloud.js',
  'js/history.js',
  'js/recorder.js',
  'js/pcm-worklet.js',
  'js/storage.js',
  'js/transcription.js',
  'js/uploader.js',
  'js/worker.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-192.png',
  'icons/icon-maskable-512.png',
  'icons/icon-monochrome.svg',
  'icons/mask-icon.svg',
  'icons/apple-touch-icon.png',
  'icons/favicon.ico',
  'icons/favicon-32.png',
  'icons/favicon-16.png',
];

/** Large, immutable engine files: cache-first, never revalidated. */
const VENDOR_URLS = [
  'vendor/transformers/transformers.bundle.js',
  'vendor/transformers/ort-wasm-simd-threaded.jsep.mjs',
  'vendor/transformers/ort-wasm-simd-threaded.jsep.wasm',
  'vendor/opencc/opencc.esm.js',
];

const STATIC_EXTENSIONS = new Set([
  'js', 'css', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'woff', 'woff2', 'ttf', 'eot', 'ico', 'mjs', 'wasm',
]);

function toAbsolute(path) {
  return new URL(path, self.registration.scope).toString();
}

function isStaticResource(url) {
  const ext = url.pathname.split('.').pop().toLowerCase();
  return STATIC_EXTENSIONS.has(ext);
}

function isVendorRequest(url) {
  return url.pathname.includes('/vendor/');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const urls = [...PRECACHE_URLS, ...VENDOR_URLS].map(toAbsolute);
      // A partial cache would pair a new shell with missing scripts. Fail the
      // install instead and keep the previous complete version active.
      await Promise.all(
        urls.map(async (url) => {
          const response = await fetch(url, { cache: 'reload' });
          if (!response.ok) throw new Error(`precache failed: ${url} (${response.status})`);
          await cache.put(url, response);
        })
      );
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const obsolete = keys.filter((key) => {
        if (key === CACHE_NAME) return false;
        // Current format, scoped to this app.
        if (key.startsWith(`${CACHE_PREFIX}::`)) {
          return key.includes(`::${SCOPE_KEY}::`);
        }
        // Legacy format -- only for non-root deployments, where the scope
        // token keeps us from touching a sibling app's cache.
        if (SCOPE_KEY !== 'root' && key.startsWith(LEGACY_PREFIX)) return true;
        return false;
      });
      await Promise.all(obsolete.map((key) => caches.delete(key)));
      if ('navigationPreload' in self.registration) {
        await self.registration.navigationPreload.enable().catch(() => {});
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/* ------------------------------------------------------------------ */
/* Share target                                                        */
/* ------------------------------------------------------------------ */

const SHARE_TARGET_PATH = `${BASE_PATH}share-target`;
/** Dedicated cache, scoped per app, so shared payloads cannot leak between
 *  sibling PWAs on the same origin. */
const SHARE_CACHE = `vtow-share::${SCOPE_KEY}`;
const SHARE_AUDIO_KEY = '/__vtow_shared_audio__';
const SHARE_TEXT_KEY = '/__vtow_shared_text__';

/**
 * Receives files shared from another app, stores them and redirects back to
 * the application. The app then picks the file up from the cache.
 */
async function handleShareTarget(request) {
  const cache = await caches.open(SHARE_CACHE);
  try {
    await cache.delete(SHARE_AUDIO_KEY);
    await cache.delete(SHARE_TEXT_KEY);
    const form = await request.formData();
    const file = form.get('audio') || form.get('files');
    if (file && typeof file.size === 'number' && file.size > 0) {
      await cache.put(
        SHARE_AUDIO_KEY,
        new Response(file, {
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
        })
      );
    }
    const text = form.get('text') || form.get('title');
    if (text) await cache.put(SHARE_TEXT_KEY, new Response(String(text)));
    return Response.redirect(new URL('./?share=1', self.registration.scope), 303);
  } catch (err) {
    console.warn('[sw] share target failed:', err);
    await cache.delete(SHARE_AUDIO_KEY).catch(() => {});
    await cache.delete(SHARE_TEXT_KEY).catch(() => {});
    return Response.redirect(new URL('./?share=error', self.registration.scope), 303);
  }
}

async function cacheFirstNavigation(request, preloadPromise) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    if (preloadPromise) {
      try {
        const preload = await preloadPromise;
        if (preload && preload.ok) {
          cache.put(request, preload.clone()).catch(() => {});
          return preload;
        }
      } catch {
        /* fall back to a normal network request */
      }
    }
    const response = await fetch(request);
    if (response && response.ok) cache.put(request, response.clone()).catch(() => {});
    return response;
  } catch {
    const shell = await cache.match(toAbsolute('index.html'));
    if (shell) return shell;
    const offline = await cache.match(toAbsolute('offline.html'));
    if (offline) return offline;
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>Offline</title>' +
        '<p style="font:16px system-ui;padding:24px">You are offline and this page has not been cached yet.</p>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response && response.ok) cache.put(request, response.clone()).catch(() => {});
    return response;
  } catch {
    return new Response('', { status: 504 });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  if (
    request.method === 'POST' &&
    (url.pathname === SHARE_TARGET_PATH || url.pathname === `${SHARE_TARGET_PATH}/`)
  ) {
    event.respondWith(handleShareTarget(request));
    return;
  }

  if (request.method !== 'GET') return;

  if (request.mode === 'navigate') {
    event.respondWith(cacheFirstNavigation(request, event.preloadResponse));
    return;
  }

  if (isVendorRequest(url)) {
    event.respondWith(cacheFirst(request));
    return;
  }

  if (url.pathname.endsWith('/manifest.json')) {
    event.respondWith(cacheFirst(request));
    return;
  }

  if (isStaticResource(url)) {
    event.respondWith(cacheFirst(request));
  }
});
