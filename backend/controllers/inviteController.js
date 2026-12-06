'use strict';
/**
 * inviteController.js – Invite system business logic
 * ─────────────────────────────────────────────────────────────────
 *  POST /api/invite/send        – Generate invite + send email
 *  POST /api/invite/generate    – Generate invite only (no email)
 *  POST /api/invite/code        – Validate 5-digit code
 *  POST /api/invite/link        – Validate invite token
 *  POST /api/suite/join         – Join a suite (update Firestore)
 *  POST /api/invite/invalidate  – Host going offline
 */

const { admin, auth, db, firestoreWithRetry } = require('../config/firebase');
const inviteStore    = require('../models/inviteStore');
const emailService   = require('../services/emailService');
const driveController = require('./driveController');

/* ── URL builder ────────────────────────────────────────────────── */
/**
 * Build the invite URL.
 * Priority:
 *   1. FRONTEND_URL env var (e.g. Cloudflare Pages: https://colearn.pages.dev)
 *   2. APP_URL env var      (set on deployment host)
 *   3. x-forwarded-proto + host header (behind reverse proxy or in local development)
 */
function buildInviteUrl(req, token) {
  let base = (process.env.FRONTEND_URL || process.env.APP_URL || '').trim().replace(/\/$/, '');

  if (!base) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host  = req.headers['x-forwarded-host']  || req.headers.host || req.hostname;
    base = `${proto}://${host}`;
  }

  return `${base}/invite/${token}`;
}

/* ══════════════════════════════════════════════════════════════════
   POST /api/invite/send
   DISABLED: Email-based suite invitations have been removed.
   Suites can only be joined using a 5-digit suite code.
   ══════════════════════════════════════════════════════════════════ */
async function sendInvite(req, res) {
  return res.status(410).json({
    success: false,
    error: 'Email-based suite invitations have been removed. Please share the 5-digit suite code directly.',
  });
}

/* ══════════════════════════════════════════════════════════════════
   POST /api/invite/generate
   Body: { suiteId, uid }
   Generates invite code + link WITHOUT sending email (for display
   in the workspace invite panel on first open).
   ══════════════════════════════════════════════════════════════════ */
async function generateInvite(req, res) {
  const suiteId = (req.body.suiteId || '').trim();
  const uid     = (req.body.uid     || '').trim();
  const callerUid = req.verifiedUid || uid;

  if (!suiteId) return res.status(400).json({ success: false, error: 'suiteId is required.' });
  if (!callerUid) return res.status(401).json({ success: false, error: 'Authentication required.' });

  // Fetch suite
  let suite;
  try {
    const doc = await firestoreWithRetry(() => db.collection('suites').doc(suiteId).get());
    if (!doc.exists) {
      return res.status(404).json({ success: false, error: 'Suite not found.' });
    }
    suite = { id: doc.id, ...doc.data() };
  } catch (e) {
    console.error('[generateInvite] Firestore error. Message:', e.message, 'Code:', e.code, 'Details:', e.details);
    return res.status(500).json({ success: false, error: 'Server error.' });
  }

  // Authorisation: Only Host, Admin, or verified Suite Member can access/generate invites
  const isHost = suite.ownerUid === callerUid || suite.hostUid === callerUid;
  const adminUids = Array.isArray(suite.adminUids) ? suite.adminUids : [];
  const isAdmin = !isHost && adminUids.includes(callerUid);
  const memberUids = Array.isArray(suite.memberUids) ? suite.memberUids : [];
  const isMember = isHost || isAdmin || memberUids.includes(callerUid);

  if (!isMember) {
    return res.status(403).json({ success: false, error: 'You must be a member of this suite to access invitations.' });
  }

  const hostUid = suite.hostUid || suite.ownerUid;

  // Non-admin members can access the existing active invite code if one exists
  if (!isHost && !isAdmin) {
    const existing = inviteStore.getActiveInvite(suiteId, hostUid);
    if (existing) {
      return res.json({ success: true, inviteCode: existing.inviteCode });
    }
    return res.status(403).json({ success: false, error: 'Only the suite host or admins can generate new invitations.' });
  }

  const { inviteCode } = inviteStore.getOrCreateInvite(suiteId, suite.name, hostUid);

  return res.json({ success: true, inviteCode });
}

/* ══════════════════════════════════════════════════════════════════
   POST /api/invite/code
   Body: { code }
   Validates a 5-digit invite code.
   ══════════════════════════════════════════════════════════════════ */
function validateCode(req, res) {
  const code = String(req.body.code || '').replace(/[\s-]+/g, '').trim();

  if (!code || !/^\d{5}$/.test(code)) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_FORMAT',
      error: 'Please enter a valid 5-digit invite code.',
    });
  }

  const invite = inviteStore.getByCode(code);

  if (!invite) {
    if (typeof inviteStore.isExpiredCode === 'function' && inviteStore.isExpiredCode(code)) {
      return res.status(410).json({
        success: false,
        code: 'INVITE_EXPIRED',
        error: 'This invite code has expired or was revoked by the host.',
      });
    }
    return res.status(404).json({
      success: false,
      code: 'INVITE_INVALID',
      error: 'This invite code is invalid or no longer active.',
    });
  }

  return res.json({
    success:   true,
    suiteId:   invite.suiteId,
    suiteName: invite.suiteName,
  });
}

/* ══════════════════════════════════════════════════════════════════
   POST /api/invite/link
   DISABLED: Join with Link has been removed.
   Suites can only be joined using a 5-digit suite code.
   ══════════════════════════════════════════════════════════════════ */
function validateToken(req, res) {
  return res.status(410).json({
    success: false,
    error: 'Join with Link has been removed. Please join using a 5-digit suite code.',
  });
}

/* ══════════════════════════════════════════════════════════════════
   POST /api/suite/join
   Body: { uid, suiteId }
   Adds the user to the suite's members array in Firestore.
   If suite is private, requires approval unless caller is Host/Admin,
   creating a pending join request.
   ══════════════════════════════════════════════════════════════ */
async function joinSuite(req, res) {
  const uid     = (req.verifiedUid || req.body.uid || '').trim();
  const suiteId = (req.body.suiteId || '').trim();

  if (!uid)     return res.status(401).json({ success: false, error: 'Authentication required.' });
  if (!suiteId) return res.status(400).json({ success: false, error: 'suiteId is required.' });

  // Fetch suite
  let suiteDoc;
  try {
    const ref = db.collection('suites').doc(suiteId);
    suiteDoc  = await firestoreWithRetry(() => ref.get());
    if (!suiteDoc.exists) {
      return res.status(404).json({ success: false, error: 'Suite not found.' });
    }
  } catch (e) {
    console.error('[joinSuite] Firestore fetch error. Message:', e.message, 'Code:', e.code, 'Details:', e.details);
    return res.status(500).json({ success: false, error: 'Server error.' });
  }

  const suiteData = suiteDoc.data();

// Fetch user profile
let userDoc;
try {
  const snap = await firestoreWithRetry(() => db.collection('users').doc(uid).get());
  if (!snap.exists) {
    let authUser = null;
    try {
      if (auth) authUser = await auth.getUser(uid);
    } catch (_) {}
    const placeholder = {
      uid,
      name: (authUser && authUser.displayName) ? authUser.displayName : ('User_' + uid.slice(0, 5)),
      username: (authUser && authUser.email) ? authUser.email.split('@')[0] : ('user_' + uid.slice(0, 5)),
      email: (authUser && authUser.email) ? authUser.email : '',
      createdAt: new Date().toISOString(),
      lastLogin: new Date().toISOString(),
      emailVerified: false,
    };
    await firestoreWithRetry(() => db.collection('users').doc(uid).set(placeholder));
    userDoc = placeholder;
  } else {
    userDoc = snap.data();
  }
} catch (e) {
  console.error('[joinSuite] User fetch error. Message:', e.message, 'Code:', e.code, 'Details:', e.details);
  return res.status(500).json({ success: false, error: 'Server error.' });
}

  const members    = Array.isArray(suiteData.members)    ? [...suiteData.members] : [];
  const memberUids = Array.isArray(suiteData.memberUids) ? [...suiteData.memberUids] : [];
  const ownerUid   = suiteData.ownerUid;

  // Ensure owner is in members list and memberUids
  if (!members.find(m => m.uid === ownerUid)) {
    try {
      const ownerSnap = await firestoreWithRetry(() => db.collection('users').doc(ownerUid).get());
      if (ownerSnap.exists) {
        const o = ownerSnap.data();
        members.unshift({ uid: ownerUid, name: o.name, username: o.username, isHost: true });
      }
    } catch (e) {
      console.error('[joinSuite] Owner fetch error. Message:', e.message, 'Code:', e.code, 'Details:', e.details);
    }
  }
  if (!memberUids.includes(ownerUid)) {
    memberUids.unshift(ownerUid);
  }

  // Check if already a member (prevent duplicates)
  if (members.find(m => m.uid === uid) || memberUids.includes(uid) || ownerUid === uid) {
    return res.status(409).json({ success: false, error: "You're already a member of this suite." });
  }

  // Check if suite is private: additions require approval by host/admin
  if (suiteData.isPrivate) {
    // Check if a pending join request already exists
    const existingReq = await db.collection('suites').doc(suiteId)
      .collection('joinRequests')
      .where('requesterUid', '==', uid)
      .where('status', '==', 'pending')
      .get();

    if (!existingReq.empty) {
      return res.status(202).json({
        success: true,
        pending: true,
        message: 'Your join request is awaiting host/admin approval.',
        requestId: existingReq.docs[0].id,
      });
    }

    const reqData = {
      suiteId,
      requesterUid: uid,
      targetUid: uid,
      requesterName: userDoc.name || 'Member',
      requesterUsername: userDoc.username || '',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };

    const ref = await db.collection('suites').doc(suiteId).collection('joinRequests').add(reqData);

    // Notify Host and Admins
    const notifyUids = [suiteData.ownerUid, ...(suiteData.adminUids || [])].filter(Boolean);
    for (const nUid of notifyUids) {
      try {
        await db.collection('notifications').doc(nUid).collection('items').add({
          type: 'join_request',
          title: 'New Join Request',
          body: `${userDoc.name || 'Someone'} requested to join "${suiteData.name}"`,
          icon: '👥',
          data: { suiteId, requestId: ref.id, requesterUid: uid },
          timestamp: admin.firestore.FieldValue.serverTimestamp(),
          read: false,
        });
      } catch (_) {}
    }

    return res.status(202).json({
      success: true,
      pending: true,
      message: 'Private suite: your request to join has been sent to the host/admins for approval.',
      requestId: ref.id,
    });
  }

  // Public suite: persist membership atomically in a Firestore transaction
  const newMember = {
    uid,
    name:     userDoc.name,
    username: userDoc.username,
    isHost:   false,
    role:     'MEMBER',
    joinedAt: new Date().toISOString(),
  };

  let txResult;
  try {
    const suiteRef = db.collection('suites').doc(suiteId);
    txResult = await firestoreWithRetry(() => db.runTransaction(async (tx) => {
      const latestSnap = await tx.get(suiteRef);
      if (!latestSnap.exists) {
        const notFoundErr = new Error('Suite not found.');
        notFoundErr.statusCode = 404;
        throw notFoundErr;
      }
      const latest = latestSnap.data();
      const curMembers = Array.isArray(latest.members) ? [...latest.members] : [];
      const curMemberUids = Array.isArray(latest.memberUids) ? [...latest.memberUids] : [];
      const curOwnerUid = latest.ownerUid;

      if (curOwnerUid && !curMemberUids.includes(curOwnerUid)) {
        curMemberUids.unshift(curOwnerUid);
      }
      if (curMembers.find(m => m && m.uid === uid) || curMemberUids.includes(uid) || curOwnerUid === uid) {
        const dupErr = new Error("You're already a member of this suite.");
        dupErr.statusCode = 409;
        throw dupErr;
      }

      // Preserve owner entry if missing
      const ownerEntry = members.find(m => m && m.uid === curOwnerUid);
      if (curOwnerUid && ownerEntry && !curMembers.find(m => m && m.uid === curOwnerUid)) {
        curMembers.unshift(ownerEntry);
      }

      curMembers.push(newMember);
      curMemberUids.push(uid);

      tx.update(suiteRef, {
        members: curMembers,
        memberUids: curMemberUids,
        updatedAt: new Date().toISOString(),
      });

      return {
        suite: {
          id: suiteId,
          ...latest,
          hostUid: latest.hostUid || curOwnerUid,
          adminUids: Array.isArray(latest.adminUids) ? latest.adminUids : [],
          adminLimit: typeof latest.adminLimit === 'number' ? latest.adminLimit : 3,
          members: curMembers,
          memberUids: curMemberUids,
        },
        members: curMembers,
      };
    }));
  } catch (e) {
    if (e.statusCode === 409) {
      return res.status(409).json({ success: false, code: 'ALREADY_MEMBER', error: e.message });
    }
    if (e.statusCode === 404) {
      return res.status(404).json({ success: false, code: 'SUITE_NOT_FOUND', error: e.message });
    }
    console.error('[joinSuite] Firestore transaction error. Message:', e.message, 'Code:', e.code, 'Details:', e.details);
    return res.status(500).json({ success: false, code: 'JOIN_FAILED', error: 'Failed to join suite.' });
  }

  // Broadcast via SSE to all clients watching this suite
  broadcastMembers(suiteId, txResult.members);

  // Grant Google Drive access to all existing suite files (fire-and-forget)
  const memberEmail = userDoc.email || '';
  if (memberEmail) {
    driveController.grantMemberAccess(
      { verifiedUid: ownerUid, body: { suiteId, memberEmail } },
      { json: () => {} }
    ).catch(e => {
      console.warn('[joinSuite] Could not grant Drive access to new member:', e.message);
    });
  }

  console.log(`[Suite] ${userDoc.name} (uid=${uid}) joined suite=${suiteId}`);
  return res.json({
    success: true,
    suite:   txResult.suite,
    member:  newMember,
  });
}

/* ══════════════════════════════════════════════════════════════════
   POST /api/invite/invalidate
   Body: { uid }
   Called when host logs out / leaves suite.
   ══════════════════════════════════════════════════════════════════ */
function invalidateHostInvites(req, res) {
  const uid = (req.body.uid || '').trim();
  if (!uid) return res.status(400).json({ success: false, error: 'uid is required.' });

  const count = inviteStore.invalidateHostInvites(uid);
  return res.json({ success: true, invalidated: count });
}

/* ── SSE broadcast helper ────────────────────────────────────────── */
function broadcastMembers(suiteId, members) {
  const clients = inviteStore.sseClients.get(suiteId);
  if (!clients || clients.size === 0) return;

  const payload = `data: ${JSON.stringify({ type: 'members', members })}\n\n`;
  for (const clientRes of clients) {
    try {
      clientRes.write(payload);
    } catch (_) {
      clients.delete(clientRes);
    }
  }
}

module.exports = {
  sendInvite,
  generateInvite,
  validateCode,
  validateToken,
  joinSuite,
  invalidateHostInvites,
  broadcastMembers,
};
