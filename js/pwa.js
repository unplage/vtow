/**
 * Progressive Web App integration: install prompt, service-worker updates,
 * share targets and manifest shortcuts.
 */
import { t } from './i18n.js';
import { showToast } from './ui.js';

let deferredPrompt = null;
const listeners = new Set();

function notify(event, detail) {
  listeners.forEach((fn) => {
    try {
      fn(event, detail);
    } catch (err) {
      console.error(`pwa listener failed for "${event}":`, err);
    }
  });
}

export function onPwaEvent(event, handler) {
  listeners.add((evt, detail) => {
    if (evt === event) handler(detail);
  });
}

/**
 * Registers the service worker and surfaces update notifications.
 */
export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  let controlled = !!navigator.serviceWorker.controller;

  return navigator.serviceWorker
    .register(new URL('../sw.js', import.meta.url), { scope: './' })
    .then((registration) => {
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            notify('update-available', { registration });
          }
        });
      });

      // Pick up a waiting worker that was installed in a previous session.
      if (registration.waiting && navigator.serviceWorker.controller) {
        notify('update-available', { registration });
      }

      let reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloading) return;
        // The first controllerchange is the initial install taking control;
        // later ones are updates and need a reload to pick up the new shell.
        if (!controlled) {
          controlled = true;
          return;
        }
        reloading = true;
        window.location.reload();
      });

      return registration;
    })
    .catch((err) => {
      console.error('Service worker registration failed:', err);
      return null;
    });
}

/** Activates a waiting service worker (triggers controllerchange -> reload). */
export function applyUpdate(registration) {
  if (!registration || !registration.waiting) {
    window.location.reload();
    return;
  }
  registration.waiting.postMessage({ type: 'SKIP_WAITING' });
}

/**
 * Captures the install prompt so the UI can offer an install button.
 */
export function watchInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    notify('install-available', {});
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notify('installed', {});
    showToast(t('installed'));
  });
}

export function canInstall() {
  return !!deferredPrompt;
}

export async function promptInstall() {
  if (!deferredPrompt) return false;
  deferredPrompt.prompt();
  const { outcome } = await deferredPrompt.userChoice;
  deferredPrompt = null;
  notify('install-dismissed', { outcome });
  return outcome === 'accepted';
}

/** Handles manifest shortcut / share-target entry points. */
export function handleLaunchParams() {
  const params = new URLSearchParams(window.location.search);
  const action = params.get('action');
  if (!action) return null;
  // Clean the URL so a reload does not re-trigger the action.
  const clean = new URL(window.location.href);
  clean.searchParams.delete('action');
  window.history.replaceState({}, '', clean.toString());
  return action;
}

const SHARE_AUDIO_KEY = '/__vtow_shared_audio__';
const SHARE_TEXT_KEY = '/__vtow_shared_text__';

function shareCacheName() {
  const base = new URL('./', window.location.href);
  const scopeKey = base.pathname === '/' ? 'root' : base.pathname.replace(/^\/+|\/+$/g, '');
  return `vtow-share::${scopeKey}`;
}

/** Removes share/error markers so a refresh never replays an old payload. */
function clearShareParams() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('share')) return;
    url.searchParams.delete('share');
    window.history.replaceState({}, '', url.toString());
  } catch {
    /* ignore malformed URLs */
  }
}

/**
 * Retrieves (and removes) a payload that another app shared with this one.
 * The service worker stores it while handling the POST share request.
 */
export async function consumeSharedPayload() {
  clearShareParams();
  if (!('caches' in window)) return null;
  try {
    const cache = await caches.open(shareCacheName());
    const [audioResponse, textResponse] = await Promise.all([
      cache.match(SHARE_AUDIO_KEY),
      cache.match(SHARE_TEXT_KEY),
    ]);
    const blob = audioResponse ? await audioResponse.blob() : null;
    const text = textResponse ? await textResponse.text() : '';
    await cache.delete(SHARE_AUDIO_KEY);
    await cache.delete(SHARE_TEXT_KEY);
    await caches.delete('vtow-share').catch(() => {});
    if (!blob && !text) return null;
    return { blob, text };
  } catch (err) {
    console.warn('读取分享内容失败:', err);
    return null;
  }
}

/** Backwards-compatible helper that returns only the shared audio file. */
export async function consumeSharedFile() {
  const payload = await consumeSharedPayload();
  return payload ? payload.blob : null;
}

/**
 * Handles files opened through the "open with" file handler / launch queue.
 */
export function watchLaunchQueue(onFiles) {
  if (!('launchQueue' in window) || !('setConsumer' in window.launchQueue)) return;
  window.launchQueue.setConsumer(async (params) => {
    try {
      if (params?.files?.length) {
        const files = [];
        for (const handle of params.files) {
          files.push(await handle.getFile());
        }
        if (files.length) await onFiles(files, null);
        return;
      }
      if (params?.targetURL) {
        await onFiles(null, params.targetURL);
      }
    } catch (err) {
      console.warn('launchQueue 处理失败:', err);
    }
  });
}

/** True when the app is running as an installed PWA. */
export function isStandalone() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}
