import { submitAutoBugFirestore, submitFeedbackFirestore } from './firebase.js';

const STORAGE_KEY = 'app_charcuterie_feedbacks_v1';
const AUTO_FP_KEY = `${STORAGE_KEY}_auto_fp`;
const APP_ID = 'app-charcuterie';
const APP_NAME = "L'Affinoir";
const FINGERPRINT_TTL_MS = 24 * 60 * 60 * 1000;
const IGNORED_MSG_RX = [
  /^script error\.?$/i,
  /resizeobserver loop/i,
  /non-error promise rejection captured/i,
  /loading chunk \d+ failed/i,
  /chunkloaderror/i,
  /networkerror when attempting to fetch resource/i,
  /failed to fetch/i,
  /load failed/i,
  /the operation was aborted/i,
];
const IGNORED_SRC_RX = [
  /chrome-extension:\/\//i,
  /moz-extension:\/\//i,
  /safari-extension:\/\//i,
  /hub_feedbacks/i,
  /feedback\.js\b/i,
];

function fnv1aHex(input, seed) {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function normalizeErrorText(text) {
  return String(text || '')
    .replace(/:\d+:\d+/g, '')
    .replace(/https?:\/\/[^\s)]+/gi, (url) => {
      try {
        const u = new URL(url);
        const file = u.pathname.split('/').pop() || u.pathname;
        return file.replace(/-[a-z0-9_-]{6,}\.(js|ts|tsx|css)$/i, '.$1');
      } catch {
        return '<url>';
      }
    })
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d{4,}\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 240);
}

function computeAutoFingerprint(name, message, stack) {
  const normName = String(name || 'Error').trim().toLowerCase().slice(0, 60);
  const normMsg = normalizeErrorText(message);
  const stackLines = String(stack || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^error:?/i.test(l) && !/^[a-z]*error:/i.test(l));
  const topFrame = stackLines[0] ? normalizeErrorText(stackLines[0]) : '';
  const raw = `${APP_ID}|${normName}|${normMsg}|${topFrame}`;
  return `${fnv1aHex(raw, 0x811c9dc5)}${fnv1aHex(raw, 0x9e3779b9)}`;
}

function loadFpCache() {
  try {
    const raw = localStorage.getItem(AUTO_FP_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const now = Date.now();
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && now - v < FINGERPRINT_TTL_MS) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveFpCache(cache) {
  try {
    const entries = Object.entries(cache).sort((a, b) => b[1] - a[1]).slice(0, 100);
    localStorage.setItem(AUTO_FP_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

let currentType = 'evolution';

function loadLocalFeedbacks() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLocalFeedbacks(items) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, 30)));
  } catch {
    // Ignore storage quota errors
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderFeedbackHistory() {
  const listEl = document.getElementById('feedback-history-list');
  const wrapEl = document.getElementById('feedback-history-wrap');
  if (!listEl || !wrapEl) return;

  const items = loadLocalFeedbacks();
  if (items.length === 0) {
    wrapEl.style.display = 'none';
    listEl.innerHTML = '';
    return;
  }

  wrapEl.style.display = 'block';
  listEl.innerHTML = items
    .slice(0, 8)
    .map((item) => {
      const isBug = item.type === 'bug';
      const dateStr = new Date(item.createdAt).toLocaleDateString('fr-FR');
      return `
        <div style="padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);font-size:0.8rem;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
            <span style="font-weight:700;font-size:0.74rem;color:${isBug ? '#ef4444' : 'var(--accent)'};">
              ${isBug ? 'Bug' : 'Évolution'}${Array.isArray(item.tags) && item.tags.includes('auto') ? ' <span style="margin-left:4px;padding:1px 5px;border-radius:4px;background:rgba(245,158,11,0.18);color:#d97706;font-size:0.65rem;">auto</span>' : ''}
            </span>
            <span style="font-size:0.72rem;color:var(--text-muted);">
              ${item.synced ? 'Envoyé' : 'Local'} · ${escapeHtml(dateStr)}
            </span>
          </div>
          <div style="white-space:pre-wrap;word-break:break-word;">${escapeHtml(item.comment)}</div>
        </div>
      `;
    })
    .join('');
}

async function flushPendingFeedbacks() {
  const items = loadLocalFeedbacks();
  const pending = items.filter((item) => !item.synced);
  if (pending.length === 0) return;

  let changed = false;
  for (const item of pending) {
    try {
      const ok = item.fingerprint && Array.isArray(item.tags) && item.tags.includes('auto')
        ? await submitAutoBugFirestore({
            appId: APP_ID,
            appName: APP_NAME,
            comment: item.comment,
            context: item.context || '',
            fingerprint: item.fingerprint,
          })
        : await submitFeedbackFirestore({
            appId: APP_ID,
            appName: APP_NAME,
            type: item.type,
            comment: item.comment,
            context: item.context || '',
          });
      if (ok) {
        item.synced = true;
        changed = true;
      }
    } catch {
      // Retry later
    }
  }
  if (changed) {
    saveLocalFeedbacks(items);
    renderFeedbackHistory();
  }
}

export function setFeedbackType(type) {
  currentType = type === 'bug' ? 'bug' : 'evolution';
  const btnEvol = document.getElementById('btn-fb-type-evol');
  const btnBug = document.getElementById('btn-fb-type-bug');
  const textarea = document.getElementById('feedback-comment-input');
  if (btnEvol) {
    btnEvol.style.borderColor = currentType === 'evolution' ? 'var(--accent)' : 'var(--border)';
    btnEvol.style.background = currentType === 'evolution' ? 'rgba(139, 92, 246, 0.12)' : 'transparent';
    btnEvol.style.color = currentType === 'evolution' ? 'var(--accent)' : 'var(--text)';
  }
  if (btnBug) {
    btnBug.style.borderColor = currentType === 'bug' ? '#ef4444' : 'var(--border)';
    btnBug.style.background = currentType === 'bug' ? 'rgba(239, 68, 68, 0.12)' : 'transparent';
    btnBug.style.color = currentType === 'bug' ? '#ef4444' : 'var(--text)';
  }
  if (textarea) {
    textarea.placeholder =
      currentType === 'evolution'
        ? "Décrivez l'amélioration ou la nouvelle fonctionnalité souhaitée..."
        : 'Décrivez le problème rencontré et comment le reproduire...';
  }
}

export function ouvrirModalFeedback() {
  const modal = document.getElementById('modal-feedback');
  if (!modal) return;
  const errEl = document.getElementById('feedback-error-msg');
  const okEl = document.getElementById('feedback-success-msg');
  if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
  if (okEl) { okEl.style.display = 'none'; okEl.textContent = ''; }
  setFeedbackType(currentType);
  renderFeedbackHistory();
  modal.classList.add('open');
  flushPendingFeedbacks();
}

export function fermerModalFeedback() {
  const modal = document.getElementById('modal-feedback');
  if (modal) modal.classList.remove('open');
}

export async function envoyerFeedbackPWA(event) {
  if (event) event.preventDefault();
  const textarea = document.getElementById('feedback-comment-input');
  const errEl = document.getElementById('feedback-error-msg');
  const okEl = document.getElementById('feedback-success-msg');
  const submitBtn = document.getElementById('btn-feedback-submit');
  if (!textarea) return;

  const trimmed = textarea.value.trim();
  if (!trimmed) {
    if (errEl) { errEl.textContent = 'Veuillez saisir un commentaire.'; errEl.style.display = 'block'; }
    return;
  }

  if (errEl) errEl.style.display = 'none';
  if (okEl) okEl.style.display = 'none';
  if (submitBtn) submitBtn.disabled = true;

  let synced = false;
  try {
    synced = await submitFeedbackFirestore({
      appId: APP_ID,
      appName: APP_NAME,
      type: currentType,
      comment: trimmed,
      context: window.location.hash || '',
    });
  } catch {
    synced = false;
  }

  const nextItem = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type: currentType,
    comment: trimmed,
    createdAt: new Date().toISOString(),
    synced,
    context: window.location.hash || '',
  };
  const nextHistory = [nextItem, ...loadLocalFeedbacks()].slice(0, 30);
  saveLocalFeedbacks(nextHistory);
  renderFeedbackHistory();
  textarea.value = '';
  const counterEl = document.getElementById('feedback-char-count');
  if (counterEl) counterEl.textContent = '0 / 2000';
  if (submitBtn) submitBtn.disabled = false;
  if (okEl) {
    okEl.textContent = synced
      ? 'Feedback envoyé avec succès !'
      : 'Feedback enregistré localement. Il sera envoyé dès la connexion au Cloud.';
    okEl.style.display = 'block';
  }
}

window.ouvrirModalFeedback = ouvrirModalFeedback;
window.fermerModalFeedback = fermerModalFeedback;
window.setFeedbackType = setFeedbackType;
window.envoyerFeedbackPWA = envoyerFeedbackPWA;
window.updateFeedbackCharCount = function () {
  const textarea = document.getElementById('feedback-comment-input');
  const counterEl = document.getElementById('feedback-char-count');
  if (textarea && counterEl) {
    counterEl.textContent = `${textarea.value.length} / 2000`;
  }
};

// Auto-reporting des erreurs non gérées (avec tag 'auto' et déduplication)
(function installAutoErrorReporterCharcuterie() {
  const sessionSeen = new Set();
  const recentTs = [];
  let sessionCount = 0;
  let isReporting = false;

  async function reportAutoError({ source, name, message, stack, filename, lineno, colno }) {
    if (isReporting) return;
    const msg = String(message || '').trim();
    if (!msg || msg.length < 3) return;
    if (IGNORED_MSG_RX.some((rx) => rx.test(msg))) return;
    const combined = `${filename || ''}\n${stack || ''}\n${msg}`;
    if (IGNORED_SRC_RX.some((rx) => rx.test(combined))) return;

    const now = Date.now();
    if (sessionCount >= 10) return;
    while (recentTs.length > 0 && now - recentTs[0] > 60_000) recentTs.shift();
    if (recentTs.length >= 5) return;

    const fingerprint = computeAutoFingerprint(name, msg, stack);
    if (sessionSeen.has(fingerprint)) return;
    const fpCache = loadFpCache();
    if (fpCache[fingerprint]) {
      sessionSeen.add(fingerprint);
      return;
    }
    const existingLocal = loadLocalFeedbacks();
    if (existingLocal.some((item) => item.fingerprint === fingerprint)) {
      sessionSeen.add(fingerprint);
      fpCache[fingerprint] = now;
      saveFpCache(fpCache);
      return;
    }

    sessionSeen.add(fingerprint);
    fpCache[fingerprint] = now;
    saveFpCache(fpCache);
    recentTs.push(now);
    sessionCount++;

    const lines = [`[Auto] ${name || 'Error'}: ${msg}`, `Source : ${source}`];
    const loc = `${window.location.pathname}${window.location.hash || ''}`;
    if (loc) lines.push(`Page : ${loc}`);
    if (filename) lines.push(`Fichier : ${filename}${lineno ? `:${lineno}${colno ? `:${colno}` : ''}` : ''}`);
    if (stack) {
      const stackLines = String(stack).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 6);
      if (stackLines.length) {
        lines.push('Pile :');
        stackLines.forEach((sl) => lines.push(`  ${sl}`));
      }
    }
    const comment = lines.join('\n').slice(0, 2000);
    const context = window.location.hash || '';

    isReporting = true;
    try {
      let synced = false;
      try {
        synced = await submitAutoBugFirestore({
          appId: APP_ID,
          appName: APP_NAME,
          comment,
          context,
          fingerprint,
        });
      } catch {
        synced = false;
      }
      const nextItem = {
        id: `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type: 'bug',
        comment,
        createdAt: new Date().toISOString(),
        synced,
        context,
        tags: ['auto'],
        fingerprint,
      };
      saveLocalFeedbacks([nextItem, ...loadLocalFeedbacks()].slice(0, 30));
      renderFeedbackHistory();
    } finally {
      isReporting = false;
    }
  }

  window.addEventListener('error', (event) => {
    const err = event.error;
    reportAutoError({
      source: 'window.error',
      name: err?.name || 'Error',
      message: err?.message || event.message || '',
      stack: err?.stack,
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const r = event.reason;
    const isErr = r instanceof Error;
    reportAutoError({
      source: 'unhandledrejection',
      name: isErr ? r.name : (r?.name || 'Error'),
      message: isErr ? r.message : (typeof r?.message === 'string' ? r.message : String(r ?? '')),
      stack: isErr ? r.stack : r?.stack,
    });
  });

  window.addEventListener('online', () => {
    flushPendingFeedbacks();
  });
})();
