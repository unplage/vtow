/**
 * UI primitives: theme, toasts and the modal dialog.
 */
import { STORAGE_KEYS } from './config.js';
import { t, applyTranslations } from './i18n.js';
import { escapeHtml, safeStorage } from './util.js';

const THEME_KEY = STORAGE_KEYS.theme;

/** 'light' | 'dark' | 'system' */
let themePref = safeStorage.getItem(THEME_KEY) || 'system';
let mediaQuery = null;

const themeListeners = new Set();

function systemPrefersDark() {
  return !!(mediaQuery && mediaQuery.matches);
}

export function getThemePreference() {
  return themePref;
}

export function getEffectiveTheme() {
  if (themePref === 'system') return systemPrefersDark() ? 'dark' : 'light';
  return themePref;
}

export function setThemePreference(pref) {
  themePref = pref;
  safeStorage.setItem(THEME_KEY, pref);
  applyTheme();
}

export function cycleTheme() {
  const order = ['system', 'light', 'dark'];
  const next = order[(order.indexOf(themePref) + 1) % order.length];
  setThemePreference(next);
  return next;
}

export function applyTheme() {
  const theme = getEffectiveTheme();
  document.documentElement.setAttribute('data-theme', theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#1e293b' : '#4f46e5');
  themeListeners.forEach((fn) => fn(theme, themePref));
}

export function onThemeChange(fn) {
  themeListeners.add(fn);
  return () => themeListeners.delete(fn);
}

export function initTheme() {
  mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = () => {
    if (themePref === 'system') applyTheme();
  };
  if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', onChange);
  else if (mediaQuery.addListener) mediaQuery.addListener(onChange);
  applyTheme();
}

/* ------------------------------------------------------------------ */
/* Toasts                                                             */
/* ------------------------------------------------------------------ */

let toastEl = null;
let toastTimer = null;

function ensureToast() {
  if (toastEl && document.body.contains(toastEl)) return toastEl;
  toastEl = document.getElementById('toast');
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.id = 'toast';
    document.body.appendChild(toastEl);
  }
  toastEl.setAttribute('role', 'status');
  toastEl.setAttribute('aria-live', 'polite');
  return toastEl;
}

export function showToast(message, duration = 2600) {
  const el = ensureToast();
  el.textContent = message;
  el.classList.remove('error');
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
  }, duration);
}

export function showErrorToast(message) {
  const el = ensureToast();
  el.textContent = message;
  el.classList.add('show', 'error');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show', 'error');
  }, 3600);
}

/* ------------------------------------------------------------------ */
/* Modal dialog                                                       */
/* ------------------------------------------------------------------ */

let dialogState = null;

function focusableIn(container) {
  return Array.from(
    container.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => !el.disabled && el.offsetParent !== null);
}

function closeDialog(result) {
  if (!dialogState) return;
  const { modal, resolve, onClose, cleanup } = dialogState;
  dialogState = null;
  if (cleanup) cleanup();
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('modal-open');
  if (onClose) onClose();
  resolve(result);
}

function handleDialogKeydown(event) {
  if (!dialogState) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDialog(false);
    return;
  }
  if (event.key !== 'Tab') return;
  const items = focusableIn(dialogState.modal);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

document.addEventListener('keydown', handleDialogKeydown);

/**
 * Opens the shared modal.
 *
 * @param {object} options
 * @param {string} options.title
 * @param {string} options.body
 * @param {string} [options.confirmLabel]
 * @param {string} [options.cancelLabel]
 * @param {boolean} [options.danger]
 * @param {boolean} [options.showCancel]
 */
export function showDialog({
  title,
  body,
  confirmLabel,
  cancelLabel,
  danger = false,
  showCancel = true,
} = {}) {
  if (dialogState) closeDialog(false);

  const modal = document.getElementById('appModal');
  if (!modal) return Promise.resolve(false);

  const header = document.getElementById('appModalHeader');
  const bodyEl = document.getElementById('appModalBody');
  const footer = document.getElementById('appModalFooter');
  const confirmBtn = document.getElementById('appModalConfirm');
  const cancelBtn = document.getElementById('appModalCancel');

  if (header) header.textContent = title || '';
  if (bodyEl) bodyEl.innerHTML = escapeHtml(body || '').replace(/\n/g, '<br>');
  if (footer) footer.classList.remove('hidden');
  if (confirmBtn) {
    confirmBtn.textContent = confirmLabel || 'OK';
    confirmBtn.classList.toggle('danger', danger);
  }
  if (cancelBtn) {
    cancelBtn.textContent = cancelLabel || t('btnCancel');
    cancelBtn.classList.toggle('hidden', !showCancel);
  }

  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  document.body.classList.add('modal-open');

  const previouslyFocused = document.activeElement;
  requestAnimationFrame(() => {
    const items = focusableIn(modal);
    (items[0] || modal).focus();
  });

  return new Promise((resolve) => {
    const onConfirm = () => closeDialog(true);
    const onCancel = () => closeDialog(false);
    const cleanup = () => {
      if (confirmBtn) confirmBtn.removeEventListener('click', onConfirm);
      if (cancelBtn) cancelBtn.removeEventListener('click', onCancel);
    };

    dialogState = {
      modal,
      resolve,
      cleanup,
      onClose: () => {
        if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
      },
    };

    if (confirmBtn) confirmBtn.addEventListener('click', onConfirm);
    if (cancelBtn) cancelBtn.addEventListener('click', onCancel);
  });
}

export function closeOpenDialog() {
  closeDialog(false);
}

/* ------------------------------------------------------------------ */
/* Model download progress                                             */
/* ------------------------------------------------------------------ */

export function showDownloadProgress(percent, loaded, total) {
  const modal = document.getElementById('downloadModal');
  const fill = document.getElementById('downloadProgressFill');
  const text = document.getElementById('downloadProgressText');
  if (!modal) return;
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  document.body.classList.add('modal-open');
  if (fill) fill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
  if (text) {
    const l = loaded ? formatSize(loaded) : '—';
    const tt = total ? formatSize(total) : '—';
    text.textContent = `${l} / ${tt} (${Math.round(percent)}%)`;
  }
}

export function hideDownloadProgress() {
  const modal = document.getElementById('downloadModal');
  if (!modal) return;
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');
  if (!dialogState) document.body.classList.remove('modal-open');
}

function formatSize(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export { applyTranslations };
