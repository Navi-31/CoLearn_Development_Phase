'use strict';
/**
 * CoLearn – Authoritative Multi-Session Suite Presence Store
 * ───────────────────────────────────────────────────────────────────────────
 * Tracks active tab/device sessions per (suiteId, uid) with server-side
 * timestamps and automatic TTL pruning so:
 *  - Multiple tabs/devices for one user share online state; closing one tab
 *    only removes its sessionId and keeps the user online while another stays open.
 *  - Unexpected disconnects expire cleanly after PRESENCE_TTL_MS without
 *    immediately dropping users during brief network hiccups.
 */

const PRESENCE_TTL_MS = 45000;
const SWEEP_INTERVAL_MS = 15000;

// Map<suiteId, Map<uid, { uid, name, isHost, onlineAt, lastSeen, sessions: Map<sessionId, number> }>>
const suitePresence = new Map();

function pruneSuite(suiteId, now = Date.now()) {
  const users = suitePresence.get(suiteId);
  if (!users) return false;

  let changed = false;
  let expiredSessions = 0;
  for (const [uid, rec] of users.entries()) {
    for (const [sid, ts] of rec.sessions.entries()) {
      if (now - ts > PRESENCE_TTL_MS) {
        rec.sessions.delete(sid);
        expiredSessions++;
        changed = true;
      }
    }
    if (rec.sessions.size === 0) {
      users.delete(uid);
      changed = true;
    }
  }

  if (expiredSessions > 0) {
    console.info(`[PresenceStore] Pruned ${expiredSessions} stale session(s) in suite ${suiteId}`);
  }

  if (users.size === 0) {
    suitePresence.delete(suiteId);
  }
  return changed;
}

/**
 * Return a snapshot of currently online members in a suite after pruning
 * expired sessions.
 *
 * @param {string} suiteId
 * @returns {Record<string, { uid: string, name: string, isHost: boolean, online: boolean, onlineAt: number, lastSeen: number, sessionCount: number }>}
 */
function getSuitePresence(suiteId) {
  if (!suiteId) return {};
  pruneSuite(suiteId);
  const users = suitePresence.get(suiteId);
  if (!users) return {};

  const result = {};
  for (const [uid, rec] of users.entries()) {
    if (rec.sessions.size > 0) {
      result[uid] = {
        uid: rec.uid,
        name: rec.name,
        isHost: Boolean(rec.isHost),
        online: true,
        onlineAt: rec.onlineAt,
        lastSeen: rec.lastSeen,
        sessionCount: rec.sessions.size,
      };
    }
  }
  return result;
}

/**
 * Register, refresh, or remove a single tab/device session for a suite member.
 * A member remains online while at least one active session exists.
 *
 * @param {object} params
 * @param {string} params.suiteId
 * @param {string} params.uid
 * @param {string} params.sessionId
 * @param {'online'|'offline'} params.status
 * @param {string} [params.name]
 * @param {boolean} [params.isHost]
 * @returns {{ changed: boolean, presence: object }}
 */
function updatePresenceSession({ suiteId, uid, sessionId, status, name, isHost }) {
  if (!suiteId || !uid || !sessionId) {
    return { changed: false, presence: getSuitePresence(suiteId) };
  }

  const now = Date.now();
  let changed = pruneSuite(suiteId, now);

  let users = suitePresence.get(suiteId);
  if (!users) {
    if (status === 'offline') {
      return { changed, presence: {} };
    }
    users = new Map();
    suitePresence.set(suiteId, users);
  }

  const existing = users.get(uid);

  if (status === 'offline') {
    if (existing && existing.sessions.has(sessionId)) {
      existing.sessions.delete(sessionId);
      if (existing.sessions.size === 0) {
        users.delete(uid);
        changed = true;
      }
    }
    if (users.size === 0) suitePresence.delete(suiteId);
    return { changed, presence: getSuitePresence(suiteId) };
  }

  // status === 'online' (heartbeat or initial connect)
  if (!existing) {
    const sessions = new Map();
    sessions.set(sessionId, now);
    users.set(uid, {
      uid,
      name: name || 'User',
      isHost: Boolean(isHost),
      onlineAt: now,
      lastSeen: now,
      sessions,
    });
    changed = true;
  } else {
    const wasOnline = existing.sessions.size > 0;
    existing.sessions.set(sessionId, now);
    existing.lastSeen = now;
    if (name) existing.name = name;
    if (typeof isHost === 'boolean') existing.isHost = isHost;
    if (!wasOnline) {
      existing.onlineAt = now;
      changed = true;
    }
  }

  return { changed, presence: getSuitePresence(suiteId) };
}

// Background TTL sweep: broadcasts offline transitions when sessions expire
const _sweepTimer = setInterval(() => {
  if (suitePresence.size === 0) return;
  let inviteStore = null;
  try {
    inviteStore = require('./inviteStore');
  } catch (_) {}

  const now = Date.now();
  for (const suiteId of Array.from(suitePresence.keys())) {
    const changed = pruneSuite(suiteId, now);
    if (changed && inviteStore && typeof inviteStore.broadcastToSuite === 'function') {
      inviteStore.broadcastToSuite(suiteId, {
        type: 'presence',
        suiteId,
        presence: getSuitePresence(suiteId),
        serverTime: now,
      });
    }
  }
}, SWEEP_INTERVAL_MS);

if (typeof _sweepTimer.unref === 'function') {
  _sweepTimer.unref();
}

module.exports = {
  PRESENCE_TTL_MS,
  getSuitePresence,
  updatePresenceSession,
};
