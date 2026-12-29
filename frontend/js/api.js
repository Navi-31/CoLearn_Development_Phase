/* ── API wrapper: calls backend REST endpoints ───────────────── */
/**
 * All fetch() calls route through this module.
 *
 * CONFIG.API_BASE is set in config.js and is derived from
 * window.location.origin at runtime, so it automatically resolves
 * to the correct LAN IP when opened from another device.
 *
 * Network error handling:
 *  If the backend is unreachable (server down, wrong IP, firewall),
 *  fetch() throws a TypeError. Each method catches it and rethrows
 *  with a user-friendly message so the view layer can display it.
 */

/* ── Shared fetch helper ─────────────────────────────────── */
let _tokenRefreshPromise = null;

async function _refreshFirebaseIdToken(forceRefresh = true) {
  if (_tokenRefreshPromise) return _tokenRefreshPromise;
  if (!window.fsAuth || !window.fsAuth.currentUser) return '';

  _tokenRefreshPromise = (async () => {
    try {
      const freshToken = await window.fsAuth.currentUser.getIdToken(Boolean(forceRefresh));
      if (freshToken && typeof AppState !== 'undefined') {
        AppState.token = freshToken;
        if (AppState.currentUser) AppState.currentUser.token = freshToken;
      }
      return freshToken || '';
    } catch (e) {
      console.warn('[CoLearn API] Firebase ID token refresh failed:', e.message);
      return '';
    } finally {
      _tokenRefreshPromise = null;
    }
  })();

  return _tokenRefreshPromise;
}

function _classifyHttpStatus(status) {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status >= 500) return 'SERVER_ERROR';
  if (status >= 400) return 'CLIENT_ERROR';
  return 'OK';
}

function _createApiError(message, category, status, url) {
  const err = new Error(message);
  err.category = category || 'UNKNOWN';
  if (status !== undefined) err.status = status;
  if (url) err.url = url;
  return err;
}

async function apiFetch(path, options = {}) {
  // Await centralized configuration readiness before dispatching API requests
  if (typeof window.ensureConfigReady === 'function') {
    try {
      await window.ensureConfigReady();
    } catch (_) {}
  }

  // Guard against unconfigured production backend
  if (window.CONFIG && window.CONFIG.IS_PRODUCTION && !window.CONFIG.API_BASE) {
    const configError = '❌ Production backend URL is not configured. Please ensure frontend/config/public.json has a valid backendUrl.';
    console.error('[CoLearn API]', { category: 'CONFIG_MISSING', configError });
    throw _createApiError(configError, 'CONFIG_MISSING');
  }

  const base = (window.CONFIG && window.CONFIG.API_BASE) || '';
  if (window.CONFIG && window.CONFIG.MIXED_CONTENT_BLOCKED) {
    const mixedMsg = `❌ Mixed-content blocked: HTTPS frontend cannot connect to HTTP backend (${base}). Use an HTTPS backend URL (e.g. Tailscale Serve/Funnel or Tunnelto).`;
    console.error('[CoLearn API]', { category: 'MIXED_CONTENT', base });
    throw _createApiError(mixedMsg, 'MIXED_CONTENT', undefined, base);
  }

  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${base}${cleanPath}`;

  // Auto-inject token & current user UID so requireAuth middleware always has them
  const uid = (typeof AppState !== 'undefined' && AppState.currentUser)
    ? AppState.currentUser.uid
    : '';
  let token = (typeof AppState !== 'undefined' && AppState.token)
    ? AppState.token
    : ((typeof AppState !== 'undefined' && AppState.currentUser && AppState.currentUser.token) ? AppState.currentUser.token : '');
  if (!token && window.fsAuth && window.fsAuth.currentUser) {
    token = await _refreshFirebaseIdToken(false);
  }

  // CoLearn uses Bearer token / X-FS-UID headers (no cookies), so 'same-origin'
  // avoids mobile cross-site cookie/ITP blocks on cross-origin requests.
  const credentialsMode = options.credentials || 'same-origin';
  const method = (options.method || 'GET').toUpperCase();
  const isIdempotent = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

  const defaults = {
    headers: {
      'Content-Type': 'application/json',
      ...(base.includes('ngrok') ? { 'ngrok-skip-browser-warning': 'true' } : {}),
      ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
      ...(uid ? { 'X-FS-UID': uid } : {}),
    },
    credentials: credentialsMode,
  };

  // For GET requests with a uid-based route, append uid to query string
  // so requireAuth can extract it from req.query
  let finalUrl = url;
  if (uid && method === 'GET' && !url.includes('uid=')) {
    const sep = url.includes('?') ? '&' : '?';
    finalUrl = `${url}${sep}uid=${encodeURIComponent(uid)}`;
  }

  // Merge caller options over defaults
  const config = {
    ...defaults,
    ...options,
    headers: { ...defaults.headers, ...(options.headers || {}) },
  };

  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 12000;
  const maxAttempts = isIdempotent ? 2 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const attemptConfig = controller ? { ...config, signal: controller.signal } : config;

    try {
      const res = await fetch(finalUrl, attemptConfig);
      if (timer) clearTimeout(timer);

      // Retry safe idempotent requests once on transient 502/503/504 gateway errors
      if (isIdempotent && attempt < maxAttempts && (res.status === 502 || res.status === 503 || res.status === 504)) {
        console.warn(`[CoLearn API] ${method} ${cleanPath} returned HTTP ${res.status}, retrying…`);
        continue;
      }

      // Single-flight Firebase ID token refresh on 401 (one retry only)
      if (res.status === 401 && !options._authRetried && window.fsAuth && window.fsAuth.currentUser) {
        const refreshed = await _refreshFirebaseIdToken(true);
        if (refreshed && refreshed !== token) {
          console.info(`[CoLearn API] Refreshed Firebase ID token after 401; retrying ${method} ${cleanPath}`);
          return apiFetch(path, {
            ...options,
            _authRetried: true,
            headers: { ...(options.headers || {}), 'Authorization': `Bearer ${refreshed}` },
          });
        }
      }

      // Parse JSON even on non-2xx so error bodies reach the caller
      let data;
      try {
        data = await res.json();
      } catch (_) {
        data = {
          success: false,
          status: res.status,
          error: res.statusText ? `Server returned status ${res.status}: ${res.statusText}` : `Server returned HTTP ${res.status}`,
          message: res.statusText ? `Server returned status ${res.status}: ${res.statusText}` : `Server returned HTTP ${res.status}`,
        };
      }

      if (!res.ok) {
        const category = _classifyHttpStatus(res.status);
        if (data && typeof data === 'object') {
          if (data.status === undefined) data.status = res.status;
          if (data.category === undefined) data.category = category;
        }
        console.warn('[CoLearn API] HTTP error →', { path: cleanPath, method, status: res.status, category });
      }

      if (!data.success && res.status === 401 && uid) {
        console.warn('[CoLearn API] 401 on authenticated request — session may be stale');
      }

      return data;
    } catch (err) {
      if (timer) clearTimeout(timer);
      const isAbort = err && (err.name === 'AbortError' || String(err.message).toLowerCase().includes('abort'));

      if (isIdempotent && attempt < maxAttempts) {
        console.warn(`[CoLearn API] ${method} ${cleanPath} attempt ${attempt} failed (${isAbort ? 'timeout' : err.message}), retrying…`);
        continue;
      }

      if (err.category) throw err;
      const isProd = window.CONFIG && window.CONFIG.IS_PRODUCTION;
      const isTunnelUrl = base.includes('.tunnel.to');
      const category = isAbort ? 'TIMEOUT' : (isTunnelUrl ? 'TUNNEL_UNREACHABLE' : 'NETWORK_OR_CORS');
      const message = isAbort
        ? `❌ Request to backend server (${base || 'configured endpoint'}) timed out after ${Math.round(timeoutMs / 1000)}s. Please check your mobile network or Tailscale/tunnel connection.`
        : (isProd
            ? (isTunnelUrl
                ? `❌ Cannot reach Tunnelto backend at ${base}. The tunnel may be offline or restarted — verify public.json matches the active backend tunnel.`
                : `❌ Cannot connect to backend server at ${base || 'configured endpoint'}. Please check your network, Tailscale/tunnel status, or CORS settings.`)
            : `❌ Cannot connect to server at ${base}.\n` +
              `Make sure:\n` +
              `  • The backend server is running (npm run dev in /backend)\n` +
              `  • Both devices are on the same Wi-Fi / LAN network\n` +
              `  • No firewall is blocking port ${(base.split(':').pop() || '3000')}`);
      console.error('[CoLearn API] Request failure →', { url: finalUrl, category, detail: err.message });
      throw _createApiError(message, category, undefined, finalUrl);
    }
  }
}


/* ── API object ──────────────────────────────────────────────── */
const API = {

  /* ── Signup OTP ──────────────────────────────────────────────── */

  /** POST /api/send-otp → { success, message } | { success: false, error } */
  async sendOTP(email) {
    return apiFetch('/api/send-otp', {
      method: 'POST',
      body:   JSON.stringify({ email }),
    });
  },

  /** POST /api/verify-otp → { success } | { success: false, error } */
  async verifyOTP(email, otp) {
    return apiFetch('/api/verify-otp', {
      method: 'POST',
      body:   JSON.stringify({ email, otp }),
    });
  },

  /* ── Authentication ──────────────────────────────────────────── */

  /**
   * GET /api/config/firebase
   * → { success: true, firebase: { apiKey, authDomain, projectId, databaseURL } }
   */
  async getFirebaseConfig() {
    return apiFetch('/api/config/firebase');
  },

  /**
   * POST /api/auth/register
   * → { success, message, user: { uid, name, username, email } }
   * → { success: false, error }
   */
  async register({ name, username, email, password, confirm }) {
    return apiFetch('/api/auth/register', {
      method: 'POST',
      body:   JSON.stringify({ name, username, email, password, confirm }),
    });
  },

  /**
   * POST /api/auth/login
   * Authenticates user session using Firebase ID token (Admin SDK verification).
   * → { success, message, user: { uid, name, username, email } }
   * → { success: false, error }
   */
  async login({ email, password, idToken }) {
    return apiFetch('/api/auth/login', {
      method: 'POST',
      body:   JSON.stringify({ email, password, idToken }),
    });
  },

  /* ── Password Reset ──────────────────────────────────────────── */

  /**
   * POST /api/auth/send-reset-otp  – Check email exists, send OTP
   * → { success, message } | { success: false, error }
   */
  async sendResetOTP(email) {
    return apiFetch('/api/auth/send-reset-otp', {
      method: 'POST',
      body:   JSON.stringify({ email }),
    });
  },

  /**
   * POST /api/auth/verify-reset-otp
   * → { success } | { success: false, error }
   */
  async verifyResetOTP(email, otp) {
    return apiFetch('/api/auth/verify-reset-otp', {
      method: 'POST',
      body:   JSON.stringify({ email, otp }),
    });
  },

  /**
   * POST /api/auth/reset-password
   * → { success, message } | { success: false, error }
   */
  async resetPassword({ email, newPassword, confirm }) {
    return apiFetch('/api/auth/reset-password', {
      method: 'POST',
      body:   JSON.stringify({ email, newPassword, confirm }),
    });
  },

  /* ── Suites ─────────────────────────────────────────────── */

  /**
   * GET /api/suites?uid=<uid>
   * Returns the current user's suites.
   */
  async getSuites(uid) {
    return apiFetch(`/api/suites?uid=${encodeURIComponent(uid)}`, { method: 'GET' });
  },

  /**
   * GET /api/suites/:id
   * Returns the details of a specific suite.
   */
  async getSuite(suiteId) {
    return apiFetch(`/api/suites/${encodeURIComponent(suiteId)}`, { method: 'GET' });
  },

  /**
   * GET /api/suite/:id/members
   * Returns the members of a specific suite.
   */
  async getSuiteMembers(suiteId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/members`, { method: 'GET' });
  },

  /**
   * POST /api/suites
   * Body: { uid, name, isPrivate, description?, adminLimit? }
   * Creates a suite in Firestore.
   */
  async createSuite({ uid, name, isPrivate, description, adminLimit }) {
    return apiFetch('/api/suites', {
      method: 'POST',
      body:   JSON.stringify({
        uid,
        name,
        isPrivate,
        description: description || '',
        adminLimit: adminLimit !== undefined ? Number(adminLimit) : 3,
      }),
    });
  },

  /**
   * PATCH /api/suite/:suiteId/settings
   * Host edits suite name and/or admin limit.
   */
  async updateSuiteSettings(suiteId, { name, adminLimit }) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify({ name, adminLimit }),
    });
  },

  /**
   * DELETE /api/suites/:id
   * Body: { uid } — must be the suite owner.
   */
  async deleteSuite(suiteId, uid) {
    return apiFetch(`/api/suites/${encodeURIComponent(suiteId)}`, {
      method: 'DELETE',
      body:   JSON.stringify({ uid }),
    });
  },

  /* ── Join Requests ─────────────────────────────────────────── */
  async getJoinRequests(suiteId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/join-requests`, { method: 'GET' });
  },

  async approveJoinRequest(suiteId, requestId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/join-requests/${encodeURIComponent(requestId)}/approve`, { method: 'POST' });
  },

  async rejectJoinRequest(suiteId, requestId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/join-requests/${encodeURIComponent(requestId)}/reject`, { method: 'POST' });
  },

  /* ── Invites ─────────────────────────────────────────────── */

  /**
   * POST /api/invite/generate
   * Body: { suiteId, uid }
   * Generates 5-digit suite invite code.
   * Returns { success, inviteCode }
   */
  async generateInvite({ suiteId, uid }) {
    return apiFetch('/api/invite/generate', {
      method: 'POST',
      body:   JSON.stringify({ suiteId, uid }),
    });
  },

  /**
   * POST /api/invite/code
   * Body: { code }
   * Validates a 5-digit invite code.
   * Returns { success, suiteId, suiteName } | { success: false, error }
   */
  async validateInviteCode(code) {
    return apiFetch('/api/invite/code', {
      method: 'POST',
      body:   JSON.stringify({ code }),
    });
  },

  /**
   * POST /api/invite/link
   * Obsolete: Join with Link has been removed.
   */
  async validateInviteToken(token) {
    return { success: false, error: 'Join with Link has been removed. Please use a 5-digit code.' };
  },

  /**
   * POST /api/invite/send
   * Obsolete: Email invitations have been removed.
   */
  async sendInvite({ suiteId, uid, email }) {
    return { success: false, error: 'Email invitations have been removed. Please share the 5-digit suite code.' };
  },

  /**
   * POST /api/suite/join
   * Body: { uid, suiteId }
   * Adds user to suite members in Firestore.
   * Returns { success, suite, member } | { success: false, error }
   */
  async joinSuite({ uid, suiteId }) {
    return apiFetch('/api/suite/join', {
      method: 'POST',
      body:   JSON.stringify({ uid, suiteId }),
    });
  },

  /**
   * POST /api/invite/invalidate
   * Body: { uid }
   * Invalidates all active invites created by this host.
   */
  async invalidateHostInvites(uid) {
    return apiFetch('/api/invite/invalidate', {
      method: 'POST',
      body:   JSON.stringify({ uid }),
    });
  },

  /* ── Roles & Member Management ─────────────────────────────── */

  async promoteAdmin(suiteId, memberId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/promote/${encodeURIComponent(memberId)}`, { method: 'POST' });
  },

  async demoteAdmin(suiteId, memberId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/demote/${encodeURIComponent(memberId)}`, { method: 'POST' });
  },

  async banMember(suiteId, memberId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/ban/${encodeURIComponent(memberId)}`, { method: 'POST' });
  },

  async removeMember(suiteId, memberId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/members/${encodeURIComponent(memberId)}`, { method: 'DELETE' });
  },

  /* ── Suite Presence ────────────────────────────────────────── */

  async getSuitePresence(suiteId) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/presence`, { method: 'GET' });
  },

  async updateSuitePresence(suiteId, { sessionId, status, name, keepalive = false }) {
    return apiFetch(`/api/suite/${encodeURIComponent(suiteId)}/presence`, {
      method: 'POST',
      keepalive: Boolean(keepalive),
      body: JSON.stringify({ sessionId, status, name }),
    });
  },

  /* ── Health ─────────────────────────────────────────────── */

  /** GET /api/health → { status, uptime, … } */
  async health() {
    return apiFetch('/api/health', { method: 'GET' });
  },

  /* ── Google Drive ─────────────────────────────────────────── */

  /**
   * GET /api/drive/status
   * Returns { success, connected, googleEmail, connectedAt }
   */
  async getDriveStatus() {
    return apiFetch('/api/drive/status', { method: 'GET' });
  },

  /**
   * GET /api/drive/auth-url
   * Returns { success, url, env } – Google OAuth2 consent URL
   */
  async getDriveAuthUrl() {
    const isPublic = Boolean(window.CONFIG && !window.CONFIG.IS_LOCAL);
    const envParam = isPublic ? '?env=public' : '?env=local';
    return apiFetch(`/api/drive/auth-url${envParam}`, { method: 'GET' });
  },

  /**
   * POST /api/drive/disconnect
   * Revokes Drive access for the current user.
   */
  async disconnectDrive() {
    const uid = (typeof AppState !== 'undefined' && AppState.currentUser)
      ? AppState.currentUser.uid : '';
    return apiFetch('/api/drive/disconnect', {
      method: 'POST',
      body:   JSON.stringify({ uid }),
    });
  },

  /**
   * POST /api/drive/upload (multipart/form-data)
   * Uploads a file to the user's Google Drive.
   * Uses XMLHttpRequest for upload progress tracking.
   * onProgress(pct) is called with 0-100.
   *
   * Returns a Promise<{ success, file }> | Promise<{ success:false, error }>
   */
  uploadDriveFile(file, suiteId, onProgress) {
    let activeSuiteId = suiteId;
    if (!activeSuiteId && typeof AppState !== 'undefined' && AppState.currentSuite) {
      activeSuiteId = AppState.currentSuite.id || AppState.currentSuite.suiteId;
    }
    if (!activeSuiteId && typeof window !== 'undefined' && window.AppState && window.AppState.currentSuite) {
      activeSuiteId = window.AppState.currentSuite.id || window.AppState.currentSuite.suiteId;
    }
    if (!activeSuiteId && typeof localStorage !== 'undefined') {
      try {
        const raw = localStorage.getItem('fs_suite');
        if (raw) {
          const s = JSON.parse(raw);
          if (s) activeSuiteId = s.id || s.suiteId;
        }
      } catch (e) {}
    }

    const userProfile = (typeof AppState !== 'undefined' && AppState.currentUser)
      ? AppState.currentUser
      : ((typeof window !== 'undefined' && window.AppState && window.AppState.currentUser)
        ? window.AppState.currentUser
        : (typeof localStorage !== 'undefined' && localStorage.getItem('fs_user') ? (JSON.parse(localStorage.getItem('fs_user') || '{}')) : null));
    let authToken = userProfile ? (userProfile.token || userProfile.idToken || userProfile.accessToken || userProfile.uid) : '';
    if (!authToken && typeof window !== 'undefined' && window.fsAuth && window.fsAuth.currentUser) {
      authToken = window.fsAuth.currentUser.uid || '';
    }

    const uid     = userProfile ? (userProfile.uid || userProfile.id) : ((typeof window !== 'undefined' && window.fsAuth && window.fsAuth.currentUser) ? window.fsAuth.currentUser.uid : '');
    const apiBase = (typeof CONFIG !== 'undefined' && CONFIG.API_BASE) ? CONFIG.API_BASE : '';

    if (window.CONFIG && window.CONFIG.IS_PRODUCTION && !apiBase) {
      return Promise.reject(new Error('Production backend URL is not configured.'));
    }

    return new Promise(function (resolve, reject) {
      const formData = new FormData();
      formData.append('file',    file);
      formData.append('suiteId', activeSuiteId || '');
      if (uid) formData.append('uid', uid);

      const xhr = new XMLHttpRequest();
      if (window.CONFIG && window.CONFIG.IS_CROSS_ORIGIN) {
        xhr.withCredentials = true;
      }

      if (typeof onProgress === 'function') {
        xhr.upload.onprogress = function (e) {
          if (e.lengthComputable) {
            onProgress(Math.round((e.loaded / e.total) * 100));
          }
        };
      }

      xhr.onload = function () {
        try {
          const data = JSON.parse(xhr.responseText);
          resolve(data);
        } catch (e) {
          resolve({ success: false, error: 'Invalid server response' });
        }
      };

      xhr.onerror   = function () { reject(new Error('Network error during Drive upload.')); };
      xhr.ontimeout = function () { reject(new Error('Drive upload timed out.')); };

      xhr.open('POST', apiBase + '/api/drive/upload');
      if (uid) xhr.setRequestHeader('X-FS-UID', uid);
      if (activeSuiteId) xhr.setRequestHeader('X-Suite-ID', activeSuiteId);
      if (authToken) {
        xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);
      }
      xhr.timeout = 5 * 60 * 1000; // 5 minutes
      xhr.send(formData);
    });
  },

  /**
   * GET /api/drive/files/:suiteId
   * Returns { success, files: [...] } – Drive file metadata from Firestore
   */
  async getDriveFiles(suiteId) {
    return apiFetch(`/api/drive/files/${encodeURIComponent(suiteId)}`, { method: 'GET' });
  },

  /**
   * DELETE /api/drive/files/:fileId
   * Deletes a Drive file. Body: { suiteId }
   */
  async deleteDriveFile(fileId, suiteId) {
    const uid = (typeof AppState !== 'undefined' && AppState.currentUser)
      ? AppState.currentUser.uid : '';
    return apiFetch(`/api/drive/files/${encodeURIComponent(fileId)}?suiteId=${encodeURIComponent(suiteId)}`, {
      method: 'DELETE',
      body:   JSON.stringify({ uid, suiteId }),
    });
  },

  /**
   * POST /api/drive/grant-member
   * Grants Drive access to a new suite member.
   * Body: { suiteId, memberEmail }
   */
  async grantDriveMember({ suiteId, memberEmail }) {
    return apiFetch('/api/drive/grant-member', {
      method: 'POST',
      body:   JSON.stringify({ suiteId, memberEmail }),
    });
  },

  /**
   * POST /api/drive/revoke-member
   * Revokes Drive access from a removed member.
   * Body: { suiteId, memberEmail }
   */
  async revokeDriveMember({ suiteId, memberEmail }) {
    return apiFetch('/api/drive/revoke-member', {
      method: 'POST',
      body:   JSON.stringify({ suiteId, memberEmail }),
    });
  },

  /**
   * POST /api/ai/recognize-strokes
   * Sends actual whiteboard handwriting ink strokes for recognition.
   */
  async recognizeHandwritingStrokes(ink, width, height, language = 'en') {
    try {
      const res = await apiFetch('/api/ai/recognize-strokes', {
        method: 'POST',
        body:   JSON.stringify({ ink, width, height, language }),
      });
      if (res && res.success && Array.isArray(res.candidates)) {
        return res.candidates;
      }
    } catch (err) {
      console.warn('[API] Backend recognize-strokes error, attempting direct Google Input Tools fallback:', err.message);
    }

    // Client-side fallback to direct Google Input Tools IME
    try {
      const directPayload = {
        options: 'enable_pre_space',
        requests: [
          {
            writing_guide: {
              writing_area_width: Math.max(100, Math.round(width || 1600)),
              writing_area_height: Math.max(100, Math.round(height || 1200))
            },
            ink: ink,
            language: language || 'en'
          }
        ]
      };
      const directRes = await fetch('https://inputtools.google.com/request?ime=handwriting&app=mobilesearch&cs=1&oe=UTF-8', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(directPayload)
      });
      if (directRes.ok) {
        const directJson = await directRes.json();
        if (Array.isArray(directJson) && directJson[0] === 'SUCCESS' && Array.isArray(directJson[1]) && directJson[1][0] && Array.isArray(directJson[1][0][1])) {
          return directJson[1][0][1];
        }
      }
    } catch (directErr) {
      console.error('[API] Direct handwriting recognition fallback error:', directErr);
    }
    return [];
  },

  /**
   * POST /api/ai/chat
   * Proxies AI requests to OpenRouter.
   * Body: { messages, model }
   */
  async chatWithAI(messages, model) {
    return apiFetch('/api/ai/chat', {
      method: 'POST',
      body:   JSON.stringify({ messages, model }),
    });
  },

  /* ── Task Planner APIs ───────────────────────────────────── */
  async getProjects() {
    return apiFetch('/api/projects');
  },

  async createProject(payload) {
    return apiFetch('/api/projects', {
      method: 'POST',
      body:   JSON.stringify(payload),
    });
  },

  async getProject(projectId) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
  },

  async updateProject(projectId, payload) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body:   JSON.stringify(payload),
    });
  },

  async deleteProject(projectId) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    });
  },

  async joinProjectByCode(code) {
    return apiFetch('/api/projects/join-by-code', {
      method: 'POST',
      body:   JSON.stringify({ code }),
    });
  },

  async respondProjectJoinRequest(projectId, reqId, action) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/join-requests/${encodeURIComponent(reqId)}/respond`, {
      method: 'POST',
      body:   JSON.stringify({ action }),
    });
  },

  async removeProjectMember(projectId, memberId) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(memberId)}`, {
      method: 'DELETE',
    });
  },

  async requestOwnershipTransfer(projectId, toUid) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/transfer-ownership`, {
      method: 'POST',
      body:   JSON.stringify({ toUid }),
    });
  },

  async respondOwnershipTransfer(projectId, accept) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/transfer-ownership/respond`, {
      method: 'POST',
      body:   JSON.stringify({ accept }),
    });
  },

  async createTask(projectId, payload) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: 'POST',
      body:   JSON.stringify(payload),
    });
  },

  async updateTask(projectId, taskId, payload) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body:   JSON.stringify(payload),
    });
  },

  async addTaskNote(projectId, taskId, note) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/notes`, {
      method: 'POST',
      body:   JSON.stringify({ note }),
    });
  },

  async deleteTask(projectId, taskId) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
    });
  },

  async checkProjectReminders(projectId) {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/reminders/check`, {
      method: 'POST',
      body:   JSON.stringify({}),
    });
  },
};


