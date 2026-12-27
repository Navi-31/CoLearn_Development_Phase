/* ── video-call.js – CoLearn Video Call ───────────────────────
 *
 * Architecture: passive-first with clean active escalation.
 *
 * Every suite member joins the suite-scoped WebSocket video-signaling room passively
 * (receiveOnly: true) on suite entry. This allows receiving video
 * streams immediately when any member starts a call.
 *
 * When the user joins the video call:
 *  1. Camera + microphone stream is acquired via MediaManager.
 *  2. Active signaling room is joined with localStream.
 *  3. Offers are sent to all peers in the room.
 *  4. Video overlay is opened and tiles are rendered dynamically.
 *
 * Camera and Microphone toggling directly control track.enabled.
 * Leaving the call cleans up all tracks, connections, and listeners,
 * and restores passive reception.
 */

'use strict';

/* ── Module state ────────────────────────────────────────────── */
let _vcSuiteId      = null;
let _vcUserId       = null;
let _vcUserName     = null;
let _vcLocalStream  = null;
let _vcPassiveRoom  = null;
let _vcRoom         = null;
let _vcParticipants = {};  // { peerId: { stream, name, cameraOff } }
let _vcInitialised  = false;
let _vcInCall       = false;
let _vcMicMuted     = false;
let _vcCameraOff    = false;
let _vcPinnedPeer   = null;
let _vcPendingAudio = [];
let _vcAudioUnlockBound = false;
let _vcPassiveJoinPromise = null;
let _vcJoinPromise = null;
let _vcCallState = 'idle'; // 'idle' | 'ringing-out' | 'ringing-in' | 'active'
let _vcCallId = null;
let _vcIncomingInvite = null;
let _vcRingTimer = null;
let _vcLeaving = false;

function _genVideoCallId() {
  return 'vid_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
}

function _hideIncomingVideoBanner() {
  if (_vcRingTimer) {
    clearTimeout(_vcRingTimer);
    _vcRingTimer = null;
  }
  const el = document.getElementById('vc-incoming-banner');
  if (el) el.remove();
}

function _showIncomingVideoBanner(invite) {
  _hideIncomingVideoBanner();
  const callerName = _resolvePeerName(invite.fromUid) !== 'Member'
    ? _resolvePeerName(invite.fromUid)
    : (invite.fromName && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(invite.fromName) ? invite.fromName : 'Suite Member');

  const banner = document.createElement('div');
  banner.id = 'vc-incoming-banner';
  banner.style.cssText = 'position:fixed;top:64px;right:20px;z-index:2100;background:#FFFFFF;border:1.5px solid #0247AE;border-radius:12px;padding:0.85rem 1rem;box-shadow:0 12px 32px rgba(2,71,174,0.18);display:flex;align-items:center;gap:0.75rem;max-width:360px;';
  banner.innerHTML =
    '<div style="width:36px;height:36px;border-radius:50%;background:#EBF8FF;color:#0247AE;display:flex;align-items:center;justify-content:center;flex-shrink:0;">' +
      '<span class="material-symbols-outlined">videocam</span>' +
    '</div>' +
    '<div style="min-width:0;flex:1;">' +
      '<div style="font-size:0.82rem;font-weight:700;color:#2C2C2C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>' +
      '<div style="font-size:0.72rem;color:#587D90;">Incoming video call</div>' +
    '</div>' +
    '<div style="display:flex;gap:0.4rem;flex-shrink:0;">' +
      '<button type="button" id="btn-vc-accept" style="padding:0.35rem 0.65rem;border-radius:9999px;border:none;background:#16A34A;color:#fff;font-size:0.75rem;font-weight:700;cursor:pointer;">Accept</button>' +
      '<button type="button" id="btn-vc-decline" style="padding:0.35rem 0.65rem;border-radius:9999px;border:1px solid #E1DFE2;background:#F8F9FA;color:#BA1A1A;font-size:0.75rem;font-weight:600;cursor:pointer;">Decline</button>' +
    '</div>';
  banner.querySelector('div:nth-child(2) > div:first-child').textContent = callerName;
  document.body.appendChild(banner);

  banner.querySelector('#btn-vc-accept').onclick = () => acceptVideoCall();
  banner.querySelector('#btn-vc-decline').onclick = () => declineVideoCall();

  _vcRingTimer = setTimeout(() => {
    if (_vcCallState === 'ringing-in') {
      _vcCallState = 'idle';
      _vcIncomingInvite = null;
      _hideIncomingVideoBanner();
      if (typeof showToast === 'function') {
        showToast('main-toast', `📹 Missed video call from ${callerName}.`, 'dark');
      }
    }
  }, 30000);
}

/* ── Public: initVideoCall ───────────────────────────────────── */
async function initVideoCall(suiteId, userId, userName) {
  if (_vcInitialised && _vcSuiteId === suiteId) {
    console.info('[VideoCall] Already initialised for suite', suiteId);
    return;
  }
  _vcSuiteId     = suiteId;
  _vcUserId      = userId;
  _vcUserName    = userName;
  _vcInitialised = true;
  console.info(`[VideoCall] init — suite=${suiteId} user=${userId ? userId.slice(0,6) : 'anon'}`);

  await _joinVideoSignalingPassively();
  _updateCamBtnState(_vcInCall, _vcCameraOff);
  _updateMicBtnState(typeof _voiceMuted !== 'undefined' ? _voiceMuted : true);
}

/* ── Internal: passive join ──────────────────────────────────── */
async function _joinVideoSignalingPassively() {
  if (_vcPassiveRoom) {
    console.info('[VideoCall] Passive room already active — skipping duplicate join.');
    return _vcPassiveRoom;
  }
  if (_vcPassiveJoinPromise) return _vcPassiveJoinPromise;
  if (!_vcSuiteId || !_vcUserId || !window.RoomManager) {
    console.warn('[VideoCall] Suite credentials or WebRTC signaling are not ready — passive join deferred.');
    return null;
  }

  const path = 'suites/' + _vcSuiteId + '/videoSignaling';
  console.info(`[VideoCall] Joining videoSignaling passively (receiveOnly) — path=${path}`);

  _vcPassiveJoinPromise = (async function() {
    try {
      _vcPassiveRoom = await RoomManager.join({
      roomPath:    path,
      myUid:       _vcUserId,
      myName:      _vcUserName,
      localStream: null,
      receiveOnly: true,
      onTrack:     _vcOnTrackPassive,
      onPeerLeft:  _vcOnPeerLeft,
      onCallSignal: _handleVideoCallSignal,
      });

      if (_vcPassiveRoom) {
        console.info('[VideoCall] ✅ Passive signaling room joined. Ready to receive video.');
      }
      return _vcPassiveRoom;
    } catch (e) {
      console.error('[VideoCall] Passive join error:', e.message);
      return null;
    }
  })();
  try { return await _vcPassiveJoinPromise; }
  finally { _vcPassiveJoinPromise = null; }
}

/* ── Public: joinVideoCall ───────────────────────────────────── */
function joinVideoCall(targetUid, inviteContext) {
  if (_vcJoinPromise) return _vcJoinPromise;
  _vcJoinPromise = _startVideoCall(targetUid, inviteContext);
  return _vcJoinPromise.finally(function() { _vcJoinPromise = null; });
}

async function _startVideoCall(targetUid, inviteContext) {

  if (!_vcInitialised) {
    if (window.AppState && window.AppState.currentSuite && window.AppState.currentUser) {
      await initVideoCall(window.AppState.currentSuite.id, window.AppState.currentUser.uid, window.AppState.currentUser.name);
    } else {
      if (typeof showToast === 'function') showToast('main-toast', '⚠️ Video call not ready yet.', 'dark');
      return;
    }
  }

  if (_vcPassiveJoinPromise) await _vcPassiveJoinPromise;

  if (_vcInCall) {
    _showVCOverlay(true);
    return;
  }

  _updateCamBtnState(true, true);
  _setVCStatus('Requesting camera…');
  _showVCOverlay(true);

  // Acquire camera + mic stream (with audio-only fallback if camera unavailable)
  _vcLocalStream = await MediaManager.getCameraAndMic();
  if (!_vcLocalStream) {
    _setVCStatus('Camera & mic unavailable');
    _updateCamBtnState(false, false);
    _showVCOverlay(false);
    return;
  }

  const isAudioOnly = Boolean(_vcLocalStream._audioOnly || _vcLocalStream.getVideoTracks().length === 0);
  console.info(`[VideoCall] Media stream acquired (audioOnly=${isAudioOnly}). Upgrading to active signaling.`);
  _vcMicMuted  = false;
  _vcCameraOff = isAudioOnly;
  _vcInCall    = true;
  if (typeof AppState !== 'undefined') {
    AppState.camOn = !isAudioOnly;
    AppState.activeCallState = 'video';
  }
  if (typeof setVoiceMute === 'function') setVoiceMute(false);
  _updateMicBtnState(false);

  // Render local tile and any remote participants whose tracks already arrived
  _renderVCLocalTile();
  _renderExistingRemoteTiles();
  _setVCStatus(targetUid ? 'Calling…' : 'Connecting…');

  const path = 'suites/' + _vcSuiteId + '/videoSignaling';

  // Upgrade existing live passive signaling room in-place so we don't emit a
  // spurious peer-left to the remote caller/receiver during call setup.
  if (_vcPassiveRoom && _vcPassiveRoom.signal && typeof _vcPassiveRoom.signal.isAlive === 'function' && _vcPassiveRoom.signal.isAlive()) {
    console.info('[VideoCall] Upgrading existing passive videoSignaling connection to active sender.');
    _vcRoom = _vcPassiveRoom;
    _vcPassiveRoom = null;
    if (_vcRoom.pcm && typeof _vcRoom.pcm.upgradeToActive === 'function') {
      await _vcRoom.pcm.upgradeToActive(_vcLocalStream);
    }
  } else {
    if (_vcPassiveRoom) {
      try { await _vcPassiveRoom.leave(); } catch (_) {}
      _vcPassiveRoom = null;
    }

    console.info(`[VideoCall] Joining videoSignaling as ACTIVE sender — path=${path}`);
    try {
      _vcRoom = await RoomManager.join({
        roomPath:    path,
        myUid:       _vcUserId,
        myName:      _vcUserName,
        localStream: _vcLocalStream,
        receiveOnly: false,
        onTrack:     _vcOnTrack,
        onPeerLeft:  _vcOnPeerLeft,
        onCallSignal: _handleVideoCallSignal,
      });
    } catch (error) {
      console.error('[VideoCall] Active room join failed:', error.message);
      if (typeof showToast === 'function') showToast('main-toast', '❌ Could not connect to the video call. Check the server connection and try again.', 'dark');
      await _doLeaveVideoCall();
      return;
    }
  }

  if (!_vcRoom) {
    if (typeof showToast === 'function') showToast('main-toast', '❌ Could not join video room.', 'dark');
    await _doLeaveVideoCall();
    return;
  }

  _vcCallId = (inviteContext && inviteContext.callId) || _vcCallId || _genVideoCallId();
  _vcCallState = targetUid ? 'ringing-out' : 'active';
  if (_vcRoom.signal && typeof _vcRoom.signal.sendCallSignal === 'function') {
    if (inviteContext && inviteContext.acceptedFrom) {
      _vcRoom.signal.sendCallSignal('call-accept', { callId: _vcCallId, callType: 'video' }, inviteContext.acceptedFrom);
    } else {
      _vcRoom.signal.sendCallSignal('call-invite', { callId: _vcCallId, callType: 'video' }, targetUid || null);
    }
  }

  _setVCStatus(targetUid ? 'Ringing…' : 'Connected (waiting for peers)');
  _updateCamBtnState(true, _vcCameraOff);
  window.removeEventListener('beforeunload', cleanupVideoCall);
  window.addEventListener('beforeunload', cleanupVideoCall);
  console.info('[VideoCall] ✅ Active video call started.');
}

async function acceptVideoCall() {
  const invite = _vcIncomingInvite;
  _hideIncomingVideoBanner();
  if (!invite) return;
  _vcIncomingInvite = null;
  _vcCallState = 'active';
  await joinVideoCall(null, { callId: invite.callId || _genVideoCallId(), acceptedFrom: invite.fromUid });
}

function declineVideoCall() {
  const invite = _vcIncomingInvite;
  _hideIncomingVideoBanner();
  _vcIncomingInvite = null;
  _vcCallState = 'idle';

  const activeSig = (_vcRoom && _vcRoom.signal) || (_vcPassiveRoom && _vcPassiveRoom.signal);
  if (invite && activeSig && typeof activeSig.sendCallSignal === 'function') {
    activeSig.sendCallSignal('call-reject', { callId: invite.callId || null, callType: 'video' }, invite.fromUid || null);
  }
}

function _handleVideoCallSignal(type, msg) {
  if (!msg || !msg.fromUid || msg.fromUid === _vcUserId) return;
  if (msg.callType && msg.callType !== 'video') return;
  const peerName = _resolvePeerName(msg.fromUid) !== 'Member'
    ? _resolvePeerName(msg.fromUid)
    : (msg.fromName || 'Suite Member');

  if (type === 'call-invite') {
    if (_vcInCall || _vcCallState === 'active' || _vcCallState === 'ringing-out') {
      const sig = (_vcRoom && _vcRoom.signal) || (_vcPassiveRoom && _vcPassiveRoom.signal);
      if (msg.targetUid && sig && typeof sig.sendCallSignal === 'function') {
        sig.sendCallSignal('call-busy', { callId: msg.callId, callType: 'video' }, msg.fromUid);
      }
      return;
    }
    if (_vcCallState === 'ringing-in') return;
    _vcCallState = 'ringing-in';
    _vcIncomingInvite = msg;
    _showIncomingVideoBanner(msg);
  } else if (type === 'call-accept') {
    if (_vcCallState === 'ringing-out') _vcCallState = 'active';
    if (typeof showToast === 'function') {
      showToast('main-toast', `📹 ${peerName} joined the video call.`, 'green');
    }
  } else if (type === 'call-reject') {
    if (_vcCallState === 'ringing-out' && (!msg.callId || msg.callId === _vcCallId)) {
      if (typeof showToast === 'function') {
        showToast('main-toast', `📹 ${peerName} declined the video call.`, 'dark');
      }
      leaveVideoCall();
    }
  } else if (type === 'call-busy') {
    if (_vcCallState === 'ringing-out') {
      if (typeof showToast === 'function') {
        showToast('main-toast', `📹 ${peerName} is on another call.`, 'dark');
      }
      leaveVideoCall();
    }
  } else if (type === 'call-unavailable') {
    if (_vcCallState === 'ringing-out') {
      if (typeof showToast === 'function') {
        showToast('main-toast', `📹 ${peerName} is currently unavailable.`, 'dark');
      }
      leaveVideoCall();
    }
  } else if (type === 'call-end') {
    if (_vcCallState === 'ringing-in' && _vcIncomingInvite && _vcIncomingInvite.fromUid === msg.fromUid) {
      _vcCallState = 'idle';
      _vcIncomingInvite = null;
      _hideIncomingVideoBanner();
      if (typeof showToast === 'function') {
        showToast('main-toast', `📹 Missed video call from ${peerName}.`, 'dark');
      }
      return;
    }
    _vcOnPeerLeft(msg.fromUid);
  } else if (type === 'call-media-state') {
    const tile = document.getElementById('vc-tile-' + _vcSafeId(msg.fromUid));
    if (tile && typeof msg.cameraOff === 'boolean') {
      const v = tile.querySelector('video');
      let av = tile.querySelector('.vc-avatar-tile');
      if (msg.cameraOff) {
        if (!av) {
          av = _vcMakeAvatar(peerName, 'Camera Off');
          tile.appendChild(av);
        }
        if (v) v.style.display = 'none';
      } else {
        if (av) av.remove();
        if (v) v.style.display = 'block';
      }
    }
  }
}

/* ── Public: leaveVideoCall ──────────────────────────────────── */
async function leaveVideoCall() {
  if (_vcLeaving) return;
  _vcLeaving = true;
  try {
    if (_vcInCall) await _doLeaveVideoCall();
    _hideIncomingVideoBanner();
    _vcCallState = 'idle';
    _vcCallId = null;
    _vcIncomingInvite = null;
    _vcParticipants = {};
    _clearAllVideoCallAudio();
    _showVCOverlay(false);
    _setVCStatus('');
    if (_vcInitialised && _vcSuiteId && _vcUserId && !_vcPassiveRoom) {
      _joinVideoSignalingPassively().catch(() => {});
    }
    console.info('[VideoCall] Left the video call and restored passive reception.');
  } finally {
    _vcLeaving = false;
  }
}

/* ── Internal: full active-call teardown ─────────────────────── */
async function _doLeaveVideoCall() {
  _vcInCall = false;
  _vcCallState = 'idle';
  if (typeof AppState !== 'undefined') {
    AppState.camOn = false;
    if (AppState.activeCallState === 'video') AppState.activeCallState = null;
  }

  if (_vcRoom) {
    const roomToClose = _vcRoom;
    _vcRoom = null;
    try {
      if (roomToClose.signal && typeof roomToClose.signal.sendCallSignal === 'function' && _vcCallId) {
        roomToClose.signal.sendCallSignal('call-end', { callId: _vcCallId, callType: 'video' });
      }
    } catch (_) {}
    try {
      if (roomToClose.pcm && typeof roomToClose.pcm.clearLocalTracks === 'function') {
        await roomToClose.pcm.clearLocalTracks();
      }
    } catch (_) {}
    try { await roomToClose.leave(); } catch (_) {}
  }

  const voiceSessionContinues = typeof _voiceActive !== 'undefined' && _voiceActive;
  if (!voiceSessionContinues && typeof setVoiceMute === 'function') setVoiceMute(true);
  MediaManager.stopStream(_vcLocalStream);
  _vcLocalStream = null;

  const grid = document.getElementById('vc-grid');
  if (grid) grid.innerHTML = '';
  _clearAllVideoCallAudio();
  _vcParticipants = {};
  _vcPinnedPeer   = null;

  _showVCOverlay(false);
  _updateCamBtnState(false, false);
  _vcMicMuted = voiceSessionContinues && typeof _voiceMuted !== 'undefined' ? _voiceMuted : true;
  _vcCameraOff = false;
  _updateMicBtnState(_vcMicMuted);

  window.removeEventListener('beforeunload', cleanupVideoCall);
  console.info('[VideoCall] Active call ended.');
}

/* ── Public: toggleVideoMic ──────────────────────────────────── */
function toggleVideoMic() {
  _vcMicMuted = !_vcMicMuted;
  if (_vcLocalStream) {
    _vcLocalStream.getAudioTracks().forEach(t => { t.enabled = !_vcMicMuted; });
  }
  if (typeof setVoiceMute === 'function') {
    setVoiceMute(_vcMicMuted);
  }
  _updateMicBtnState(_vcMicMuted);
  if (_vcRoom && _vcRoom.signal && typeof _vcRoom.signal.sendCallSignal === 'function') {
    _vcRoom.signal.sendCallSignal('call-media-state', { callType: 'video', micMuted: _vcMicMuted, cameraOff: _vcCameraOff });
  }
  console.info(`[VideoCall] Mic ${_vcMicMuted ? 'muted' : 'unmuted'}`);
  return true;
}

/* ── Public: toggleVideoCamera ───────────────────────────────── */
async function toggleVideoCamera() {
  if (!_vcInCall) {
    await joinVideoCall();
    return;
  }

  if (_vcLocalStream && _vcLocalStream.getVideoTracks().length === 0) {
    if (typeof showToast === 'function') {
      showToast('main-toast', '📹 No camera track available (audio-only mode).', 'dark');
    }
    return;
  }

  _vcCameraOff = !_vcCameraOff;
  if (typeof AppState !== 'undefined') AppState.camOn = !_vcCameraOff;
  if (_vcLocalStream) {
    _vcLocalStream.getVideoTracks().forEach(t => { t.enabled = !_vcCameraOff; });
  }

  _updateCamBtnState(true, _vcCameraOff);
  _updateVCLocalTile();
  if (_vcRoom && _vcRoom.signal && typeof _vcRoom.signal.sendCallSignal === 'function') {
    _vcRoom.signal.sendCallSignal('call-media-state', { callType: 'video', micMuted: _vcMicMuted, cameraOff: _vcCameraOff });
  }
  console.info(`[VideoCall] Camera ${_vcCameraOff ? 'off' : 'on'}`);
}

/* ── Public: pinParticipant ──────────────────────────────────── */
function pinParticipant(peerId) {
  if (_vcPinnedPeer === peerId) {
    _vcPinnedPeer = null;
    document.querySelectorAll('.vc-tile').forEach(t => t.classList.remove('pinned'));
    console.info('[VideoCall] Unpinned', peerId ? peerId.slice(0,6) : 'local');
  } else {
    _vcPinnedPeer = peerId;
    document.querySelectorAll('.vc-tile').forEach(t => t.classList.remove('pinned'));
    const safeId = peerId === 'local' ? 'local' : _vcSafeId(peerId);
    const tile = document.getElementById('vc-tile-' + safeId);
    if (tile) tile.classList.add('pinned');
    console.info('[VideoCall] Pinned', peerId ? peerId.slice(0,6) : 'local');
  }
}

/* ── Public: cleanupVideoCall ────────────────────────────────── */
async function cleanupVideoCall() {
  console.info('[VideoCall] Full cleanup (suite leave).');

  if (_vcInCall) await _doLeaveVideoCall();

  if (_vcPassiveRoom) {
    try { await _vcPassiveRoom.leave(); } catch (_) {}
    _vcPassiveRoom = null;
  }

  _clearAllVideoCallAudio();
  _vcInitialised = false;
  _vcParticipants = {};
}

/* ══════════════════════════════════════════════════════════════
   TRACK HANDLERS & TILE MANAGEMENT
   ══════════════════════════════════════════════════════════════ */

function _resolvePeerName(peerId) {
  if (window.AppState && window.AppState.currentSuite && Array.isArray(window.AppState.currentSuite.members)) {
    const member = window.AppState.currentSuite.members.find(m => (m.uid === peerId || m.id === peerId));
    if (member && member.name) return member.name;
  }
  if (window._cachedWorkspaceMembers && Array.isArray(window._cachedWorkspaceMembers)) {
    const member = window._cachedWorkspaceMembers.find(m => (m.uid === peerId || m.id === peerId));
    if (member && member.name) return member.name;
  }
  if (window._suitePresenceMap && window._suitePresenceMap[peerId] && window._suitePresenceMap[peerId].name) {
    return window._suitePresenceMap[peerId].name;
  }
  if (_vcParticipants[peerId] && _vcParticipants[peerId].name && _vcParticipants[peerId].name !== peerId) {
    return _vcParticipants[peerId].name;
  }
  return 'Member';
}

function _renderExistingRemoteTiles() {
  Object.keys(_vcParticipants).forEach(peerId => {
    const p = _vcParticipants[peerId];
    if (p && p.stream) {
      const vTrack = p.stream.getVideoTracks ? p.stream.getVideoTracks()[0] : null;
      _renderOrUpdateRemoteTile(peerId, p.stream, vTrack || null);
    }
  });
}

function _vcOnTrackPassive(peerId, stream, track) {
  console.info(`[VideoCall] 📹 PASSIVE onTrack ← ${peerId.slice(0,6)} (kind=${track ? track.kind : 'stream'})`);

  const peerName = _resolvePeerName(peerId);
  if (!_vcParticipants[peerId]) {
    _vcParticipants[peerId] = { stream: stream, name: peerName, cameraOff: false };
  } else {
    _vcParticipants[peerId].stream = stream;
    _vcParticipants[peerId].name = peerName;
  }

  // If an incoming call banner is waiting for user acceptance, buffer the stream
  // without prematurely opening the video call overlay until the user accepts.
  if (_vcCallState === 'ringing-in') {
    _playVideoCallAudio(peerId, stream);
    return;
  }

  _showVCOverlay(true);
  _setVCStatus('Receiving video…');

  _renderOrUpdateRemoteTile(peerId, stream, track);
  _setVCStatus('In call');
}

function _vcOnTrack(peerId, stream, track) {
  console.info(`[VideoCall] 📹 ACTIVE onTrack ← ${peerId.slice(0,6)} (kind=${track ? track.kind : 'stream'})`);

  const peerName = _resolvePeerName(peerId);
  if (!_vcParticipants[peerId]) {
    _vcParticipants[peerId] = { stream: stream, name: peerName, cameraOff: false };
  } else {
    _vcParticipants[peerId].stream = stream;
    _vcParticipants[peerId].name = peerName;
  }

  _renderOrUpdateRemoteTile(peerId, stream, track);
  _setVCStatus('In call');
}

function _renderOrUpdateRemoteTile(peerId, stream, track) {
  const grid = document.getElementById('vc-grid');
  if (!grid || !stream) return;

  const peerName = _resolvePeerName(peerId);
  const tileId = 'vc-tile-' + _vcSafeId(peerId);
  let tile = document.getElementById(tileId);
  let video = tile ? tile.querySelector('video') : null;

  const ensurePlay = (vid) => {
    if (!vid || !vid.srcObject) return;
    vid.play().catch(err => {
      if (err && err.name === 'AbortError') return;
      if (err && err.name === 'NotAllowedError') {
        const resume = () => { vid.play().catch(() => {}); };
        document.addEventListener('click', resume, { once: true });
        document.addEventListener('touchstart', resume, { once: true });
      } else {
        console.warn(`[VideoCall] Remote video play error (${peerId.slice(0,6)}):`, err.name, err.message);
      }
    });
  };

  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'vc-tile';
    tile.id = tileId;
    tile.onclick = () => pinParticipant(peerId);

    video = document.createElement('video');
    video.autoplay    = true;
    video.muted       = true; // audio is played through a separate element below
    video.playsInline = true;
    video.style.display = 'block';
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.srcObject   = stream;
    video.addEventListener('loadedmetadata', () => {
      video.style.display = 'block';
      const av = tile.querySelector('.vc-avatar-tile');
      if (av) av.remove();
      ensurePlay(video);
    });
    tile.appendChild(video);

    const lbl = document.createElement('div');
    lbl.className = 'vc-tile-label';
    const dot = document.createElement('span');
    dot.className = 'vc-tile-dot';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = peerName;
    lbl.appendChild(dot);
    lbl.appendChild(nameSpan);
    tile.appendChild(lbl);

    const audioBtn = document.createElement('button');
    audioBtn.type = 'button';
    audioBtn.className = 'vc-tile-audio-btn';
    audioBtn.title = 'Mute remote audio';
    audioBtn.innerHTML = '<span class="material-symbols-outlined">volume_up</span>';
    audioBtn.onclick = (e) => {
      e.stopPropagation();
      _toggleRemotePeerAudio(peerId, audioBtn);
    };
    tile.appendChild(audioBtn);

    grid.appendChild(tile);
    ensurePlay(video);
  } else {
    if (video) {
      const needsRebind = (video.srcObject !== stream) || (track && track.kind === 'video' && video.videoWidth === 0);
      if (needsRebind) {
        if (video.srcObject === stream) video.srcObject = null;
        video.srcObject = stream;
      }
      if (track && track.kind === 'video' && track.readyState === 'live' && !track.muted) {
        video.style.display = 'block';
        const av = tile.querySelector('.vc-avatar-tile');
        if (av) av.remove();
      }
      ensurePlay(video);
    }
    const lbl = tile.querySelector('.vc-tile-label');
    if (lbl) lbl.textContent = peerName;
  }

  _playVideoCallAudio(peerId, stream);

  if (track && track.kind === 'video') {
    track.onmute = () => {
      const hasOtherLiveVideo = stream.getVideoTracks && stream.getVideoTracks().some(t => t !== track && t.readyState === 'live' && !t.muted);
      if (hasOtherLiveVideo) return;
      console.info(`[VideoCall] Peer ${peerId.slice(0,6)} muted video track.`);
      const t = document.getElementById(tileId);
      if (t) {
        let av = t.querySelector('.vc-avatar-tile');
        if (!av) {
          av = _vcMakeAvatar(peerName, 'Camera Off');
          t.appendChild(av);
        }
        const v = t.querySelector('video');
        if (v) v.style.display = 'none';
      }
    };
    track.onunmute = () => {
      console.info(`[VideoCall] Peer ${peerId.slice(0,6)} unmuted video track.`);
      const t = document.getElementById(tileId);
      if (t) {
        const av = t.querySelector('.vc-avatar-tile');
        if (av) av.remove();
        const v = t.querySelector('video');
        if (v) {
          v.style.display = 'block';
          ensurePlay(v);
        }
      }
    };
  }

  _updateVCGridLayout();
}

function _toggleRemotePeerAudio(peerId, btn) {
  const audio = document.getElementById('vc-audio-' + _vcSafeId(peerId));
  if (!audio) return;
  audio.muted = !audio.muted;
  if (btn) {
    btn.title = audio.muted ? 'Unmute remote audio' : 'Mute remote audio';
    btn.classList.toggle('is-muted', audio.muted);
    btn.innerHTML = audio.muted
      ? '<span class="material-symbols-outlined">volume_off</span>'
      : '<span class="material-symbols-outlined">volume_up</span>';
  }
}

function _playVideoCallAudio(peerId, stream) {
  if (!stream || !stream.getAudioTracks || !stream.getAudioTracks().length) return;
  const audioId = 'vc-audio-' + _vcSafeId(peerId);
  let audio = document.getElementById(audioId);
  if (!audio) {
    audio = document.createElement('audio');
    audio.id = audioId;
    audio.autoplay = true;
    audio.playsInline = true;
    audio.dataset.vcPeer = peerId;
    audio.style.display = 'none';
    document.body.appendChild(audio);
  }
  if (audio.srcObject !== stream) audio.srcObject = stream;
  audio.play().then(() => {
    _vcPendingAudio = _vcPendingAudio.filter(item => item !== audio);
  }).catch(() => {
    if (!_vcPendingAudio.includes(audio)) _vcPendingAudio.push(audio);
    _setupVideoAudioUnlock();
    if (typeof showToast === 'function') {
      showToast('main-toast', '🔊 Click anywhere in the room to enable call audio.', 'dark');
    }
  });
}

function _setupVideoAudioUnlock() {
  if (_vcAudioUnlockBound) return;
  _vcAudioUnlockBound = true;
  const unlock = function() {
    _vcPendingAudio.forEach(audio => audio.play().catch(() => {}));
    _vcPendingAudio = [];
    _vcAudioUnlockBound = false;
  };
  document.addEventListener('click', unlock, { once: true });
  document.addEventListener('keydown', unlock, { once: true });
  document.addEventListener('touchstart', unlock, { once: true });
}

function _clearVideoCallAudio(peerId) {
  const audio = document.getElementById('vc-audio-' + _vcSafeId(peerId));
  if (audio) {
    try { audio.pause(); audio.srcObject = null; audio.remove(); } catch (_) {}
  }
  _vcPendingAudio = _vcPendingAudio.filter(item => item !== audio);
}

function _clearAllVideoCallAudio() {
  document.querySelectorAll('audio[data-vc-peer]').forEach(audio => {
    try { audio.pause(); audio.srcObject = null; audio.remove(); } catch (_) {}
  });
  _vcPendingAudio = [];
}

function _vcOnPeerLeft(peerId) {
  console.info(`[VideoCall] Peer left: ${peerId.slice(0,6)}`);
  delete _vcParticipants[peerId];
  _clearVideoCallAudio(peerId);

  const tile = document.getElementById('vc-tile-' + _vcSafeId(peerId));
  if (tile) {
    tile.style.opacity = '0';
    setTimeout(() => {
      tile.remove();
      _updateVCGridLayout();

      const grid = document.getElementById('vc-grid');
      if (grid && grid.querySelectorAll('.vc-tile').length === 0 && !_vcInCall) {
        _showVCOverlay(false);
        _setVCStatus('');
      } else if (_vcInCall) {
        _updateVCGridLayout();
      }
    }, 200);
  }

  if (_vcPinnedPeer === peerId) _vcPinnedPeer = null;
}

/* ── Tile Rendering Helpers ──────────────────────────────────── */
function _vcBuildTileLabel(text) {
  const lbl = document.createElement('div');
  lbl.className = 'vc-tile-label';
  const dot = document.createElement('span');
  dot.className = 'vc-tile-dot';
  const span = document.createElement('span');
  span.textContent = text;
  lbl.appendChild(dot);
  lbl.appendChild(span);
  return lbl;
}

function _renderVCLocalTile() {
  const grid = document.getElementById('vc-grid');
  if (!grid) return;
  const existing = document.getElementById('vc-tile-local');
  if (existing) existing.remove();

  const camOn = !_vcCameraOff && _vcLocalStream;
  const tile = document.createElement('div');
  tile.className = 'vc-tile' + (camOn ? '' : ' vc-tile-cam-off');
  tile.id = 'vc-tile-local';
  tile.onclick = () => pinParticipant('local');

  if (camOn) {
    const v = document.createElement('video');
    v.autoplay    = true;
    v.muted       = true;
    v.playsInline = true;
    v.srcObject   = _vcLocalStream;
    tile.appendChild(v);
  } else {
    tile.appendChild(_vcMakeAvatar(_vcUserName, 'Camera Off'));
  }

  tile.appendChild(_vcBuildTileLabel((_vcUserName || 'You') + ' (You)'));

  grid.insertBefore(tile, grid.firstChild);
  _updateVCGridLayout();
  _updateMinimizedVideoPreview();
}

function _updateVCLocalTile() {
  const tile = document.getElementById('vc-tile-local');
  if (!tile) return;
  tile.innerHTML = '';

  const camOn = !_vcCameraOff && _vcLocalStream;
  tile.classList.toggle('vc-tile-cam-off', !camOn);

  if (camOn) {
    const v = document.createElement('video');
    v.autoplay = true; v.muted = true; v.playsInline = true;
    v.srcObject = _vcLocalStream;
    tile.appendChild(v);
  } else {
    tile.appendChild(_vcMakeAvatar(_vcUserName, 'Camera Off'));
  }

  tile.appendChild(_vcBuildTileLabel((_vcUserName || 'You') + ' (You)'));
  _updateMinimizedVideoPreview();
}

function _updateVCGridLayout() {
  const grid = document.getElementById('vc-grid');
  if (!grid) return;
  const count = grid.querySelectorAll('.vc-tile').length;
  grid.dataset.count = String(Math.min(count, 9));
  const titleEl = document.getElementById('vc-suite-title');
  if (titleEl) {
    const suiteName = window.AppState && window.AppState.currentSuite
      ? (window.AppState.currentSuite.name || window.AppState.currentSuite.title || '')
      : '';
    titleEl.textContent = suiteName ? `${suiteName} — Live Video Call` : 'Live Video Call';
  }
  if (_vcInCall) {
    _setVCStatus(count === 1 ? '1 Participant' : `${count} Participants`);
  }
  _updateMinimizedVideoPreview();
}

function _updateMinimizedVideoPreview() {
  const miniVideo = document.getElementById('vc-mini-video');
  const miniPlaceholder = document.getElementById('vc-mini-placeholder');
  const miniAvatar = document.getElementById('vc-mini-avatar');
  const miniName = document.getElementById('vc-mini-name');
  if (!miniVideo || !miniPlaceholder) return;

  let targetName = _vcUserName || 'You';
  let targetStream = (!_vcCameraOff && _vcLocalStream) ? _vcLocalStream : null;
  let isHost = !!(window.AppState && window.AppState.currentSuite && window.AppState.currentUser &&
    window.AppState.currentSuite.hostUid === window.AppState.currentUser.uid);

  const remoteEntries = Object.entries(_vcParticipants || {});
  if (_vcPinnedPeer && _vcPinnedPeer !== 'local' && _vcParticipants[_vcPinnedPeer]) {
    const p = _vcParticipants[_vcPinnedPeer];
    targetName = p.name || _resolvePeerName(_vcPinnedPeer);
    targetStream = p.stream || null;
    isHost = false;
  } else if (!targetStream && remoteEntries.length > 0) {
    const [peerId, p] = remoteEntries[0];
    targetName = p.name || _resolvePeerName(peerId);
    targetStream = p.stream || null;
    isHost = false;
  }

  if (miniName) {
    miniName.innerHTML = '';
    const nSpan = document.createElement('span');
    nSpan.textContent = targetName;
    miniName.appendChild(nSpan);
    if (isHost) {
      const hSpan = document.createElement('span');
      hSpan.className = 'text-[10px] text-[#E1DFE2] ml-1';
      hSpan.textContent = '(Host)';
      miniName.appendChild(hSpan);
    }
  }

  if (miniAvatar) {
    miniAvatar.textContent = (targetName || '?')[0].toUpperCase();
  }

  const hasLiveVideo = targetStream && targetStream.getVideoTracks().some(t => t.readyState === 'live' && t.enabled);
  if (hasLiveVideo) {
    if (miniVideo.srcObject !== targetStream) {
      miniVideo.srcObject = targetStream;
    }
    miniVideo.classList.remove('hidden');
    miniPlaceholder.classList.add('hidden');
    miniVideo.play().catch(() => {});
  } else {
    miniVideo.srcObject = null;
    miniVideo.classList.add('hidden');
    miniPlaceholder.classList.remove('hidden');
  }
}

function _vcMakeAvatar(name, sub) {
  const wrap = document.createElement('div');
  wrap.className = 'vc-avatar-tile';

  const av = document.createElement('div');
  av.className = 'member-avatar';
  av.textContent = (name || '?')[0].toUpperCase();
  wrap.appendChild(av);

  if (sub) {
    const s = document.createElement('span');
    s.className = 'text-xs font-medium text-[#587D90]';
    s.textContent = sub;
    wrap.appendChild(s);
  }
  return wrap;
}

/* ── UI state updaters ──────────────────────────────────────── */
function _showVCOverlay(show) {
  const el = document.getElementById('video-call-overlay');
  if (el) {
    if (show && el.classList.contains('hidden') && typeof window.setMediaOverlayMode === 'function') {
      window.setMediaOverlayMode(el.id, 'floating');
    }
    el.classList.toggle('hidden', !show);
  }
  const toolbar = document.querySelector('.bottom-toolbar');
  if (toolbar) {
    if (show) {
      toolbar.style.display = 'flex';
      if (!window.AppState || window.AppState.wsCurrentState !== 'whiteboard') {
        toolbar.classList.remove('wb-auto-hidden');
        toolbar.classList.add('wb-auto-visible');
      }
    }
  }
}

function _setVCStatus(text) {
  const el = document.getElementById('vc-status');
  if (el) el.textContent = text;
}

function _updateCamBtnState(inCall, camOff) {
  const tbCam = document.getElementById('tb-btn-cam');
  if (tbCam) {
    if (!inCall) {
      tbCam.classList.remove('active-tool', 'muted');
      tbCam.style.color = 'var(--fl-text-hi, #333)';
      tbCam.title = 'Start Video Call';
    } else if (camOff) {
      tbCam.classList.add('muted');
      tbCam.style.color = '#dc3545';
      tbCam.title = 'Turn Camera On';
    } else {
      tbCam.classList.remove('muted');
      tbCam.classList.add('active-tool');
      tbCam.style.color = '#2563eb';
      tbCam.title = 'Turn Camera Off';
    }
  }
  const vcCam = document.getElementById('vc-btn-cam');
  if (vcCam) {
    if (!inCall) {
      vcCam.title = 'Start Video Call';
      vcCam.innerHTML = '<span class="material-symbols-outlined text-base text-[#0247AE]">videocam</span><span>Camera On</span>';
    } else if (camOff) {
      vcCam.title = 'Turn Camera On';
      vcCam.innerHTML = '<span class="material-symbols-outlined text-base text-[#BA1A1A]">videocam_off</span><span>Camera Off</span>';
    } else {
      vcCam.title = 'Turn Camera Off';
      vcCam.innerHTML = '<span class="material-symbols-outlined text-base text-[#0247AE]">videocam</span><span>Camera On</span>';
    }
  }
}

function _updateMicBtnState(muted) {
  const tbMic = document.getElementById('tb-btn-mic');
  if (tbMic) {
    tbMic.classList.toggle('muted', muted);
    tbMic.style.color = muted ? '#dc3545' : 'var(--fl-text-hi, #333)';
    tbMic.title = muted ? 'Unmute Microphone' : 'Mute Microphone';
  }
  const vcMic = document.getElementById('vc-btn-mic');
  if (vcMic) {
    vcMic.title = muted ? 'Unmute Microphone' : 'Mute Microphone';
    vcMic.innerHTML = muted
      ? '<span class="material-symbols-outlined text-base text-[#BA1A1A]">mic_off</span><span>Mic Off</span>'
      : '<span class="material-symbols-outlined text-base text-[#0247AE]">mic</span><span>Mic On</span>';
  }
}

function _vcSafeId(id) {
  return (id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Global window attachments
window.initVideoCall      = initVideoCall;
window.joinVideoCall      = joinVideoCall;
window.acceptVideoCall    = acceptVideoCall;
window.declineVideoCall   = declineVideoCall;
window.leaveVideoCall     = leaveVideoCall;
window.toggleVideoMic     = toggleVideoMic;
window.toggleVideoCamera  = toggleVideoCamera;
window.pinParticipant     = pinParticipant;
window.cleanupVideoCall   = cleanupVideoCall;
window._updateMinimizedVideoPreview = _updateMinimizedVideoPreview;
