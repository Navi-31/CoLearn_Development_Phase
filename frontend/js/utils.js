/* ── Utility helpers ─────────────────────────────────────────── */

/** Show an alert banner inside an element */
function showAlert(el, type, html) {
  el.className = type === 'success' ? 'alert-success' : 'alert-error';
  el.innerHTML = html;
}

/** Show an error that auto-hides after `ms` milliseconds */
function showTempError(el, msg, ms) {
  showAlert(el, 'error', msg);
  setTimeout(() => { el.className = 'hidden'; el.innerHTML = ''; }, ms);
}

/** Show a toast notification */
const _toastTimers = {};
function showToast(id, text, type) {
  const el = document.getElementById(id) || document.getElementById('main-toast');
  if (!el) return;
  const key = el.id || id || 'main-toast';
  if (_toastTimers[key]) {
    clearTimeout(_toastTimers[key]);
  }
  let inner = el.querySelector('.toast-inner');
  if (!inner) {
    inner = document.createElement('div');
    inner.className = 'toast-inner';
    el.appendChild(inner);
  }
  if (text) inner.innerHTML = text;
  inner.className = 'toast-inner';
  if (type && type !== 'dark') inner.classList.add(type);
  el.style.display = 'block';
  _toastTimers[key] = setTimeout(() => {
    el.style.display = 'none';
    delete _toastTimers[key];
  }, 2800);
}

/** Open / close modal overlay with keyboard Escape & focus restoration */
const _modalFocusReturn = {};
function _bindModalEscape() {
  if (window._colearnModalEscapeBound) return;
  window._colearnModalEscapeBound = true;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const openModals = Array.from(document.querySelectorAll('.modal-overlay:not(.hidden)'));
    const topModal = openModals[openModals.length - 1];
    if (topModal && topModal.id) {
      closeModal(topModal.id);
    }
  });
}

function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  _bindModalEscape();
  if (document.activeElement && document.activeElement !== document.body) {
    _modalFocusReturn[id] = document.activeElement;
  }
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-hidden', 'false');
  el.classList.remove('hidden');
  requestAnimationFrame(() => {
    const focusTarget = el.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus({ preventScroll: true });
    }
  });
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add('hidden');
  el.setAttribute('aria-hidden', 'true');
  const prev = _modalFocusReturn[id];
  delete _modalFocusReturn[id];
  if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
    prev.focus({ preventScroll: true });
  }
}

/** Escape HTML to prevent XSS */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/** Copy text to clipboard */
async function copyToClipboard(text) {
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}
