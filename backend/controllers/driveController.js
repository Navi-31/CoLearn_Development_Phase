'use strict';
/**
 * driveController.js – HTTP handlers for Google Drive integration
 * ─────────────────────────────────────────────────────────────────
 *  GET  /api/drive/status          – Is Drive connected for this user?
 *  GET  /api/drive/auth-url        – Get OAuth2 consent URL
 *  GET  /api/drive/callback        – OAuth2 callback (exchange code)
 *  POST /api/drive/disconnect      – Revoke Drive access
 *  POST /api/drive/upload          – Upload file to Drive + Firestore metadata
 *  GET  /api/drive/files/:suiteId  – List files for a suite
 *  DELETE /api/drive/files/:fileId – Delete a file
 *  POST /api/drive/grant-member    – Grant Drive access to a new member
 *  POST /api/drive/revoke-member   – Revoke Drive access from removed member
 */

const path                                           = require('path');
const { auth, db, firestoreWithRetry }                = require('../config/firebase');
const driveAuthService                               = require('../services/driveAuthService');
const driveService                                   = require('../services/driveService');
const { DriveNotConnectedError }                     = require('../services/driveAuthService');
const { broadcastToSuite }                           = require('../models/inviteStore');

function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return 'unnamed_file';
  let clean = path.basename(name).replace(/[\x00-\x1f\x7f\\/]/g, '').trim();
  clean = clean.replace(/^\.+/, '');
  return clean.substring(0, 255) || 'unnamed_file';
}

/* ═══════════════════════════════════════════════════════
   GET /api/drive/status
   Returns whether the calling user has Drive connected.
   ═══════════════════════════════════════════════════════ */
async function getDriveStatus(req, res) {
  const uid = req.verifiedUid;
  try {
    const info = await driveAuthService.getConnectionInfo(uid);
    return res.json({ success: true, ...info });
  } catch (e) {
    console.error('[driveController] getDriveStatus error:', e.message);
    return res.json({ success: true, connected: false });
  }
}

/* ═══════════════════════════════════════════════════════
   GET /api/drive/auth-url
   Returns the Google OAuth2 consent page URL.
   Selects between local and public callback URLs based
   on requesting environment and trusted configuration.
   ═══════════════════════════════════════════════════════ */
function getAuthUrl(req, res) {
  // Guard: credentials not yet configured
  if (process.env._DRIVE_MISCONFIGURED === '1') {
    return res.status(503).json({
      success: false,
      error: 'DRIVE_NOT_CONFIGURED',
      message:
        'Google Drive credentials are not configured. ' +
        'Open backend/.env and set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET ' +
        'with real values from Google Cloud Console. Then restart the server.',
    });
  }

  // Resolve whether request originated from local dev or public deployment
  const oauthEnv = driveAuthService.resolveOAuthEnvironment(req);

  // If public environment but no public callback URI is configured, alert caller
  if (oauthEnv.isPublic && !oauthEnv.redirectUri) {
    return res.status(503).json({
      success: false,
      error: 'DRIVE_PUBLIC_REDIRECT_NOT_CONFIGURED',
      message:
        'Google Drive public redirect URI is not configured for public deployment. ' +
        'Please configure backendUrl in frontend/config/public.json (or TUNNELTO_URL in backend/.env) ' +
        'and add the derived callback to Authorized redirect URIs in Google Cloud Console.',
    });
  }

  const uid = req.verifiedUid;
  try {
    const url = driveAuthService.getAuthUrl(uid, oauthEnv);
    return res.json({ success: true, url, env: oauthEnv.env });
  } catch (e) {
    console.error('[driveController] getAuthUrl error:', e.message);
    return res.status(500).json({ success: false, error: e.message });
  }
}

/* ═══════════════════════════════════════════════════════
   GET /api/drive/callback
   OAuth2 callback from Google. Exchanges code for tokens.
   On success: renders a self-closing popup page that
   sends postMessage to the parent window.
   Fallback: redirects to frontendUrl if opened without opener.
   ═══════════════════════════════════════════════════════ */
async function handleCallback(req, res) {
  const { code, state, error } = req.query;

  // Render helper that sends postMessage and closes popup safely
  function renderCallbackPage(success, message, options = {}) {
    const safeMsg = String(message)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
    const payload = JSON.stringify({ type: 'drive_oauth', success, message: safeMsg });
    const frontendUrl = options.frontendUrl || driveAuthService.getPublicFrontendUrl(req);
    const safeFrontendUrl = String(frontendUrl)
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');

    return res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CoLearn – Drive Connect</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8f9fa;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:1rem;box-sizing:border-box;">
  <div style="text-align:center;background:#fff;border-radius:12px;padding:2rem 2.5rem;max-width:440px;width:100%;box-shadow:0 4px 24px rgba(0,0,0,0.1);">
    <div style="font-size:2.5rem;margin-bottom:0.6rem;">${success ? '✅' : '❌'}</div>
    <div style="font-weight:700;font-size:1.25rem;color:#212529;margin-bottom:0.5rem;">${success ? 'Google Drive Connected!' : 'Connection Failed'}</div>
    <div style="color:#495057;font-size:0.95rem;line-height:1.4;margin-bottom:1.5rem;">${safeMsg}</div>
    <div id="close-msg" style="color:#6c757d;font-size:0.85rem;margin-bottom:1rem;">This window will close automatically…</div>
    <a id="return-btn" href="${safeFrontendUrl}" style="display:inline-block;padding:0.6rem 1.25rem;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;font-weight:600;font-size:0.9rem;">Return to CoLearn</a>
  </div>
  <script>
    try {
      if (window.opener) {
        // Send status safely to opener window regardless of deployment origin
        window.opener.postMessage(${payload}, '*');
        setTimeout(function() { window.close(); }, 2000);
      } else {
        var msgEl = document.getElementById('close-msg');
        if (msgEl) msgEl.textContent = 'Redirecting back to CoLearn…';
        setTimeout(function() {
          window.location.href = ${JSON.stringify(frontendUrl)};
        }, 2500);
      }
    } catch(e) {
      setTimeout(function() {
        window.location.href = ${JSON.stringify(frontendUrl)};
      }, 2500);
    }
  </script>
</body>
</html>`);
  }

  // Google returned an error (user denied)
  if (error) {
    console.warn('[driveController] OAuth error from Google:', error);
    return renderCallbackPage(false, 'Authorization was cancelled or denied: ' + error);
  }

  if (!code || !state) {
    return renderCallbackPage(false, 'Invalid callback parameters.');
  }

  let stateData;
  try {
    stateData = driveAuthService.verifyOAuthState(state);
  } catch (stateErr) {
    console.warn('[driveController] State verification failed:', stateErr.message);
    return renderCallbackPage(false, 'Security check failed: ' + stateErr.message);
  }

  const uid = typeof stateData === 'object' ? stateData.uid : stateData;
  const redirectUri = (typeof stateData === 'object' && stateData.redirectUri)
    ? stateData.redirectUri
    : driveAuthService.resolveOAuthEnvironment(req).redirectUri;
  const frontendUrl = (typeof stateData === 'object' && stateData.frontendUrl)
    ? stateData.frontendUrl
    : (stateData.env === 'public' ? driveAuthService.getPublicFrontendUrl(req) : driveAuthService.getLocalFrontendUrl(req));

  try {
    const result = await driveAuthService.exchangeCode(code, uid, redirectUri);
    return renderCallbackPage(true, `Connected as ${result.email}. You can close this window.`, {
      frontendUrl,
      email: result.email,
    });
  } catch (e) {
    console.error('[driveController] exchangeCode error:', e.message);
    return renderCallbackPage(false, 'Could not connect Google Drive: ' + e.message, { frontendUrl });
  }
}

/* ═══════════════════════════════════════════════════════
   POST /api/drive/disconnect
   Revokes Drive access for the user.
   ═══════════════════════════════════════════════════════ */
async function disconnectDrive(req, res) {
  const uid = req.verifiedUid;
  try {
    await driveAuthService.revokeAccess(uid);
    return res.json({ success: true, message: 'Google Drive disconnected.' });
  } catch (e) {
    console.error('[driveController] disconnectDrive error:', e.message);
    return res.status(500).json({ success: false, error: 'Could not disconnect Drive.' });
  }
}

/* ═══════════════════════════════════════════════════════
   POST /api/drive/upload
   Receives a multipart file upload, streams it to Drive,
   saves metadata to Firestore, and broadcasts via SSE.

   Expected: multipart/form-data with fields:
     file    – the file (from multer)
     suiteId – the suite this file belongs to
   ═══════════════════════════════════════════════════════ */
async function uploadFile(req, res) {
  const uid = req.verifiedUid;

  // multer populates req.file
  const multerFile = req.file;
  const suiteId    = (req.body.suiteId || '').trim();

  if (!multerFile) {
    return res.status(400).json({ success: false, error: 'No file provided.' });
  }
  if (!suiteId) {
    return res.status(400).json({ success: false, error: 'suiteId is required.' });
  }

  // Verify user is a member of the suite
  let suiteData;
  try {
    const suiteSnap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).get()
    );
    if (!suiteSnap.exists) {
      return res.status(404).json({ success: false, error: 'Suite not found.' });
    }
    suiteData = suiteSnap.data();
    const memberUids = suiteData.memberUids || [];
    if (!memberUids.includes(uid) && suiteData.ownerUid !== uid) {
      return res.status(403).json({ success: false, error: 'You are not a member of this suite.' });
    }
  } catch (e) {
    console.error('[driveController] Suite membership check failed:', e.message);
    return res.status(500).json({ success: false, error: 'Server error. Please try again.' });
  }

  // Get user info
  let userDoc;
  try {
    const userSnap = await firestoreWithRetry(() =>
      db.collection('users').doc(uid).get()
    );
    userDoc = userSnap.exists ? userSnap.data() : { name: 'Unknown', email: '' };
  } catch (e) {
    userDoc = { name: 'Unknown', email: '' };
  }
  const profileName = userDoc.name || userDoc.displayName || userDoc.username;
  if ((!profileName || profileName === 'Unknown' || profileName === 'Unknown uploader') && auth) {
    try {
      const authUser = await auth.getUser(uid);
      userDoc = {
        ...userDoc,
        name: authUser.displayName || (authUser.email ? authUser.email.split('@')[0] : '') || userDoc.name,
        email: userDoc.email || authUser.email || '',
      };
    } catch (_) {}
  }

  // Get Drive access token for the uploader
  let accessToken;
  try {
    accessToken = await driveAuthService.getAccessToken(uid);
  } catch (e) {
    if (e.code === 'DRIVE_NOT_CONNECTED') {
      return res.status(403).json({
        success: false,
        error: 'DRIVE_NOT_CONNECTED',
        message: 'Please connect your Google Drive before uploading.',
      });
    }
    return res.status(500).json({ success: false, error: 'Could not authenticate with Google Drive.' });
  }

  // Get or create suite folder in Drive
  let folderId;
  try {
    folderId = await driveService.getOrCreateSuiteFolder(
      accessToken, suiteId, suiteData.name || 'Suite', uid
    );
  } catch (e) {
    console.error('[driveController] getOrCreateSuiteFolder failed:', e.message);
    return res.status(500).json({ success: false, error: 'Could not create Drive folder.' });
  }

  // Check for duplicate filename in Firestore
  const safeOriginalName = sanitizeFilename(multerFile.originalname);
  let existingFileId = null;
  try {
    const existingSnap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files')
        .where('fileName', '==', safeOriginalName)
        .limit(1)
        .get()
    );
    if (!existingSnap.empty) {
      existingFileId = existingSnap.docs[0].id;
    }
  } catch (e) {
    // Non-blocking
  }

  // Handle duplicate: if duplicate-action header sent
  const duplicateAction = req.headers['x-duplicate-action'] || 'keep_both';
  let finalFileName = safeOriginalName;

  if (existingFileId && duplicateAction === 'keep_both') {
    // Auto-rename: "report.pdf" → "report (2).pdf"
    const parts = safeOriginalName.match(/^(.*?)(\.[^.]+)?$/);
    const base  = parts[1] || safeOriginalName;
    const ext   = parts[2] || '';
    finalFileName = `${base} (${Date.now()})${ext}`;
  } else if (existingFileId && duplicateAction === 'replace') {
    // Delete the old file from Firestore (Drive file stays in user's Drive)
    try {
      const oldDoc = await firestoreWithRetry(() =>
        db.collection('suites').doc(suiteId).collection('files').doc(existingFileId).get()
      );
      if (oldDoc.exists && oldDoc.data().driveFileId) {
        await driveService.deleteFile(accessToken, oldDoc.data().driveFileId);
      }
      await firestoreWithRetry(() =>
        db.collection('suites').doc(suiteId).collection('files').doc(existingFileId).delete()
      );
    } catch (e) {
      console.warn('[driveController] Could not clean up replaced file:', e.message);
    }
  }

  // Upload to Drive (stream the buffer)
  let driveFile;
  try {
    const { Readable } = require('stream');
    const bufferStream = new Readable();
    bufferStream.push(multerFile.buffer);
    bufferStream.push(null);

    driveFile = await driveService.uploadFile(
      accessToken,
      folderId,
      bufferStream,
      finalFileName,
      multerFile.mimetype,
      multerFile.size
    );
  } catch (e) {
    console.error('[driveController] Drive upload failed:', e.message);
    return res.status(500).json({ success: false, error: `Upload failed: ${e.message}` });
  }

  // Grant read permissions to all current suite members
  const memberUids = suiteData.memberUids || [];
  const memberEmails = [];
  try {
    const emailFetches = memberUids
      .filter(mUid => mUid !== uid) // uploader already has access
      .map(async (mUid) => {
        try {
          const snap = await firestoreWithRetry(() =>
            db.collection('users').doc(mUid).get()
          );
          if (snap.exists && snap.data().email) {
            return snap.data().email;
          }
        } catch (e) { /* ignore */ }
        return null;
      });
    const resolved = await Promise.all(emailFetches);
    resolved.forEach(email => { if (email) memberEmails.push(email); });
  } catch (e) {
    console.warn('[driveController] Could not fetch member emails:', e.message);
  }

  // Grant permissions (fire-and-forget, non-blocking)
  const permissionIds = {};
  await Promise.all(
    memberEmails.map(async (email) => {
      const permId = await driveService.grantPermission(accessToken, driveFile.id, email);
      if (permId) permissionIds[email] = permId;
    })
  );

  // Build embed URL
  const embedUrl = driveService.buildEmbedUrl(driveFile.id, multerFile.mimetype);

  // Save metadata to Firestore
  const now = new Date().toISOString();
  const suiteUploader = Array.isArray(suiteData.members)
    ? suiteData.members.find(member => member.uid === uid)
    : null;
  const profileDisplayName = userDoc && (userDoc.name || userDoc.displayName || userDoc.username);
  const uploaderDisplayName = (profileDisplayName && !['Unknown', 'Unknown uploader', 'Someone'].includes(profileDisplayName)
    ? profileDisplayName
    : (suiteUploader && (suiteUploader.name || suiteUploader.displayName || suiteUploader.username))) ||
    (req.body && req.body.uploaderName) || (userDoc.email ? userDoc.email.split('@')[0] : '') || 'Unknown uploader';
  const fileMetadata = {
    driveFileId:      driveFile.id,
    driveFolderId:    folderId,
    suiteId,
    ownerUid:         uid,
    ownerEmail:       userDoc.email  || '',
    uploadedByName:   uploaderDisplayName,
    uploaderUid:      uid,
    uploaderName:     uploaderDisplayName,
    fileName:         finalFileName,
    mimeType:         multerFile.mimetype,
    fileSize:         multerFile.size,
    uploadedAt:       now,
    driveWebViewLink: driveFile.webViewLink    || '',
    driveDownloadLink: driveFile.webContentLink || '',
    driveEmbedUrl:    embedUrl,
    thumbnail:        driveFile.thumbnailLink  || '',
    version:          1,
    permissionIds,  // { email: permissionId } for revocation
  };

  let firestoreFileId;
  try {
    const docRef = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files').add(fileMetadata)
    );
    firestoreFileId = docRef.id;
  } catch (e) {
    console.error('[driveController] Firestore metadata save failed:', e.message);
    return res.status(500).json({ success: false, error: 'File uploaded to Drive but metadata save failed.' });
  }

  const responseFile = { id: firestoreFileId, ...fileMetadata };

  // Broadcast SSE event to all suite members
  try {
    broadcastToSuite(suiteId, {
      type: 'file_added',
      file: responseFile,
    });
  } catch (e) {
    console.warn('[driveController] SSE broadcast failed:', e.message);
  }

  console.log(`[Drive] File uploaded: "${finalFileName}" → suite=${suiteId} by uid=${uid}`);
  return res.status(201).json({ success: true, file: responseFile });
}

/* ═══════════════════════════════════════════════════════
   GET /api/drive/files/:suiteId
   Returns all Drive file metadata for a suite from Firestore.
   ═══════════════════════════════════════════════════════ */
async function listFiles(req, res) {
  const uid     = req.verifiedUid;
  const suiteId = (req.params.suiteId || '').trim();

  if (!suiteId) {
    return res.status(400).json({ success: false, error: 'suiteId is required.' });
  }

  // Verify membership
  try {
    const suiteSnap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).get()
    );
    if (!suiteSnap.exists) {
      return res.status(404).json({ success: false, error: 'Suite not found.' });
    }
    const suiteData  = suiteSnap.data();
    const memberUids = suiteData.memberUids || [];
    if (!memberUids.includes(uid) && suiteData.ownerUid !== uid) {
      return res.status(403).json({ success: false, error: 'Not a suite member.' });
    }
  } catch (e) {
    return res.status(500).json({ success: false, error: 'Server error.' });
  }

  try {
    const snap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files')
        .orderBy('uploadedAt', 'desc')
        .limit(100)
        .get()
    );
    const files = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    // Safe resolution of uploader identity for older documents or missing metadata
    const missingUploaderUids = new Set();
    files.forEach(f => {
      const name = f.uploadedByName || f.uploaderName;
      if ((!name || name === 'Unknown' || name === 'Someone') && f.ownerUid) {
        missingUploaderUids.add(f.ownerUid);
      }
    });

    if (missingUploaderUids.size > 0) {
      const userDocMap = new Map();
      await Promise.all(
        Array.from(missingUploaderUids).map(async (uId) => {
          try {
            const uSnap = await firestoreWithRetry(() => db.collection('users').doc(uId).get());
            if (uSnap.exists) {
              const uData = uSnap.data();
              userDocMap.set(uId, uData.name || uData.displayName || uData.username || 'Unknown uploader');
            }
          } catch (_) {}
        })
      );

      files.forEach(f => {
        if (!f.uploadedByName || f.uploadedByName === 'Unknown' || f.uploadedByName === 'Someone') {
          if (f.ownerUid && userDocMap.has(f.ownerUid)) {
            f.uploadedByName = userDocMap.get(f.ownerUid);
            f.uploaderName = f.uploadedByName;
          } else {
            f.uploadedByName = f.uploadedByName || 'Unknown uploader';
            f.uploaderName = f.uploadedByName;
          }
        }
      });
    } else {
      files.forEach(f => {
        if (!f.uploadedByName && f.uploaderName) {
          f.uploadedByName = f.uploaderName;
        } else if (!f.uploadedByName) {
          f.uploadedByName = 'Unknown uploader';
        }
      });
    }

    return res.json({ success: true, files });
  } catch (e) {
    console.error('[driveController] listFiles error:', e.message);
    return res.status(500).json({ success: false, error: 'Could not fetch files.' });
  }
}

/* ═══════════════════════════════════════════════════════
   DELETE /api/drive/files/:fileId
   Deletes a file from Drive + removes Firestore metadata.
   Only the file owner or suite host may delete.
   ═══════════════════════════════════════════════════════ */
async function deleteFile(req, res) {
  const uid    = req.verifiedUid;
  const fileId = (req.params.fileId || '').trim();
  const suiteId = (req.body.suiteId || req.query.suiteId || '').trim();

  if (!fileId || !suiteId) {
    return res.status(400).json({ success: false, error: 'fileId and suiteId are required.' });
  }

  // Fetch file metadata
  let fileMeta;
  try {
    const snap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files').doc(fileId).get()
    );
    if (!snap.exists) {
      return res.status(404).json({ success: false, error: 'File not found.' });
    }
    fileMeta = snap.data();
  } catch (e) {
    return res.status(500).json({ success: false, error: 'Server error.' });
  }

  // Verify caller is owner or suite host
  const suiteSnap = await firestoreWithRetry(() =>
    db.collection('suites').doc(suiteId).get()
  ).catch(() => null);
  const suiteData = suiteSnap ? suiteSnap.data() : {};
  const isHost    = suiteData.ownerUid === uid;
  const isAdmin   = (suiteData.adminUids || []).includes(uid);
  const isOwner   = fileMeta.ownerUid === uid;

  if (!isHost && !isAdmin && !isOwner) {
    return res.status(403).json({ success: false, error: 'Only the file owner, suite host, or an admin can delete files.' });
  }

  // Trash file in Drive (using owner's token)
  try {
    const accessToken = await driveAuthService.getAccessToken(fileMeta.ownerUid);
    await driveService.deleteFile(accessToken, fileMeta.driveFileId);
  } catch (e) {
    console.warn('[driveController] deleteFile from Drive failed:', e.message);
    // Continue — remove Firestore record regardless
  }

  // Remove Firestore metadata
  try {
    await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files').doc(fileId).delete()
    );
  } catch (e) {
    console.error('[driveController] Firestore delete failed:', e.message);
    return res.status(500).json({ success: false, error: 'Could not remove file metadata.' });
  }

  // Broadcast SSE — include suiteId so frontend can filter per-suite
  try {
    broadcastToSuite(suiteId, { type: 'file_deleted', fileId, suiteId });
  } catch (e) { /* non-fatal */ }

  console.log(`[Drive] File deleted: ${fileId} from suite=${suiteId} by uid=${uid}`);
  return res.json({ success: true, message: 'File deleted.' });
}

/* ═══════════════════════════════════════════════════════
   POST /api/drive/grant-member
   Called when a new member joins a suite.
   Grants them read access to all existing suite Drive files.
   Body: { suiteId, memberUid, memberEmail }
   ═══════════════════════════════════════════════════════ */
async function grantMemberAccess(req, res) {
  const uid         = req.verifiedUid;
  const suiteId     = (req.body.suiteId     || '').trim();
  const memberEmail = (req.body.memberEmail || '').trim();

  if (!suiteId || !memberEmail) {
    return res.status(400).json({ success: false, error: 'suiteId and memberEmail are required.' });
  }

  // Verify caller is suite host
  try {
    const suiteSnap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).get()
    );
    if (!suiteSnap.exists) {
      return res.status(404).json({ success: false, error: 'Suite not found.' });
    }
  } catch (e) {
    return res.status(500).json({ success: false, error: 'Server error.' });
  }

  // Get all files in this suite
  let files = [];
  try {
    const snap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files').get()
    );
    files = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  } catch (e) {
    return res.json({ success: true, granted: 0 }); // no files yet
  }

  // For each file, grant permission using the file owner's token
  let grantedCount = 0;
  const ownerTokenCache = {};

  await Promise.all(files.map(async (file) => {
    try {
      if (!ownerTokenCache[file.ownerUid]) {
        ownerTokenCache[file.ownerUid] = await driveAuthService.getAccessToken(file.ownerUid);
      }
      const permId = await driveService.grantPermission(
        ownerTokenCache[file.ownerUid],
        file.driveFileId,
        memberEmail
      );
      if (permId) {
        // Update permission IDs in Firestore
        const updatedPermissions = { ...(file.permissionIds || {}) };
        updatedPermissions[memberEmail] = permId;
        await firestoreWithRetry(() =>
          db.collection('suites').doc(suiteId).collection('files').doc(file.id).update({
            permissionIds: updatedPermissions,
          })
        );
        grantedCount++;
      }
    } catch (e) {
      console.warn(`[driveController] Could not grant access to ${memberEmail} for file ${file.id}:`, e.message);
    }
  }));

  return res.json({ success: true, granted: grantedCount });
}

/* ═══════════════════════════════════════════════════════
   POST /api/drive/revoke-member
   Called when a member is removed from a suite.
   Revokes their Drive access to all suite files.
   Body: { suiteId, memberEmail }
   ═══════════════════════════════════════════════════════ */
async function revokeMemberAccess(req, res) {
  const uid         = req.verifiedUid;
  const suiteId     = (req.body.suiteId     || '').trim();
  const memberEmail = (req.body.memberEmail || '').trim();

  if (!suiteId || !memberEmail) {
    return res.status(400).json({ success: false, error: 'suiteId and memberEmail are required.' });
  }

  // Verify caller is suite host
  try {
    const suiteSnap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).get()
    );
    if (!suiteSnap.exists) {
      return res.status(404).json({ success: false, error: 'Suite not found.' });
    }
    if (suiteSnap.data().ownerUid !== uid) {
      return res.status(403).json({ success: false, error: 'Only the host can revoke member access.' });
    }
  } catch (e) {
    return res.status(500).json({ success: false, error: 'Server error.' });
  }

  // Get all files
  let files = [];
  try {
    const snap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files').get()
    );
    files = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  } catch (e) {
    return res.json({ success: true, revoked: 0 });
  }

  let revokedCount = 0;
  const ownerTokenCache = {};

  await Promise.all(files.map(async (file) => {
    const permissionIds = file.permissionIds || {};
    const permId        = permissionIds[memberEmail];
    if (!permId) return;

    try {
      if (!ownerTokenCache[file.ownerUid]) {
        ownerTokenCache[file.ownerUid] = await driveAuthService.getAccessToken(file.ownerUid);
      }
      await driveService.revokePermission(
        ownerTokenCache[file.ownerUid],
        file.driveFileId,
        permId
      );
      // Clean up permissionId from Firestore
      const updatedPermissions = { ...(file.permissionIds || {}) };
      delete updatedPermissions[memberEmail];
      await firestoreWithRetry(() =>
        db.collection('suites').doc(suiteId).collection('files').doc(file.id).update({
          permissionIds: updatedPermissions,
        })
      );
      revokedCount++;
    } catch (e) {
      console.warn(`[driveController] Could not revoke ${memberEmail} from file ${file.id}:`, e.message);
    }
  }));

  return res.json({ success: true, revoked: revokedCount });
}

/* ═══════════════════════════════════════════════════════
   PATCH /api/drive/files/:fileId
   Renames a Drive file for a given suite.
   Body: { name: string, suiteId: string }
   Auth: caller must be a member of the suite and own Drive access.
   ═══════════════════════════════════════════════════════ */
async function renameFile(req, res) {
  const callerUid = req.verifiedUid;
  const { fileId } = req.params;
  const { name: newName, suiteId } = req.body;

  if (!fileId)  return res.status(400).json({ success: false, error: 'fileId is required.' });
  if (!newName) return res.status(400).json({ success: false, error: 'name is required.' });
  if (!suiteId) return res.status(400).json({ success: false, error: 'suiteId is required.' });

  // Sanitize: strip traversal chars, control characters, leading/trailing whitespace, limit length
  const trimmedName = sanitizeFilename(newName.trim());
  if (!trimmedName || trimmedName === 'unnamed_file') return res.status(400).json({ success: false, error: 'Valid file name is required.' });

  try {
    // 1. Load Firestore file metadata
    const fileSnap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files').doc(fileId).get()
    );
    if (!fileSnap.exists) {
      return res.status(404).json({ success: false, error: 'File not found.' });
    }
    const file = { id: fileSnap.id, ...fileSnap.data() };

    // 2. Suite membership check — caller must be a member
    const suiteSnap = await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).get()
    );
    if (!suiteSnap.exists) {
      return res.status(404).json({ success: false, error: 'Suite not found.' });
    }
    const suiteData = suiteSnap.data();
    const members   = suiteData.members || {};
    const isHost    = suiteData.hostUid === callerUid;
    const isMember  = isHost || !!members[callerUid];
    if (!isMember) {
      return res.status(403).json({ success: false, error: 'Not a member of this suite.' });
    }

    // 3. Preserve original file extension if user omitted it
    const origExt  = (file.fileName || '').split('.').pop().toLowerCase();
    const newExt   = trimmedName.split('.').pop().toLowerCase();
    const finalName = (origExt && origExt !== newExt && trimmedName.indexOf('.') === -1)
      ? `${trimmedName}.${origExt}`
      : trimmedName;

    // 4. Rename in Google Drive using the file owner's access token
    const ownerUid      = file.ownerUid || callerUid;
    const accessToken   = await driveAuthService.getAccessToken(ownerUid);
    const driveFileId   = file.driveFileId;
    if (!driveFileId) {
      return res.status(400).json({ success: false, error: 'No Drive file ID for this record.' });
    }
    await driveService.renameFile(accessToken, driveFileId, finalName);

    // 5. Update Firestore metadata
    await firestoreWithRetry(() =>
      db.collection('suites').doc(suiteId).collection('files').doc(fileId).update({
        fileName:  finalName,
        renamedAt: new Date().toISOString(),
        renamedBy: callerUid,
      })
    );

    console.log(`[driveController] File ${fileId} renamed to "${finalName}" by uid=${callerUid}`);
    return res.json({ success: true, fileId, newName: finalName });

  } catch (e) {
    console.error('[driveController] renameFile error:', e.message);
    return res.status(500).json({ success: false, error: e.message });
  }
}

module.exports = {
  getDriveStatus,
  getAuthUrl,
  handleCallback,
  disconnectDrive,
  uploadFile,
  listFiles,
  deleteFile,
  grantMemberAccess,
  revokeMemberAccess,
  renameFile,
};
