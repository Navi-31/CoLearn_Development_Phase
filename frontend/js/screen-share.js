/* ── screen-share.js – CoLearn Screen Sharing ─────────────────
 *
 * Provides reliable screen capture and real-time viewing via WebRTC.
 *
 * PRESENTER:
 *   startScreenShare() -> acquires display media -> writes active presenter to RTDB
 *   -> joins screenSignaling as active sender -> sends screen stream to viewers.
 *   Stream track 'ended' event (native browser UI stop) automatically triggers stopScreenShare().
 *
 * VIEWER:
 *   Joins the suite-scoped screenSignaling room as receiveOnly on workspace
 *   entry. The RTDB listener supplies presenter labels and stale-session
 *   cleanup; the actual screen stream is negotiated directly over WebRTC.
 *   This supports both existing members and members joining during a share.
 */

'use strict';

/* ── Module state ────────────────────────────────────────────── */
var _ssSuiteId      = null;
var _ssUserId       = null;
var _ssUserName     = null;
var _ssStream       = null;   // presenter's MediaStream
var _ssRoom         = null;   // RoomManager room handle (presenter OR viewer)
var _ssJoinPromise  = null;   // Prevent overlapping passive viewer joins
var _ssRtdbRef      = null;   // RTDB ref for onDisconnect cleanup
var _ssRtdbListener = null;   // RTDB value listener ref
var _ssInitialised  = false;
var _ssIsPresenting = false;
var _ssStartPending = false;
var _ssStopping     = false;
var _ssFsTimer      = null;
var _ssSessionGeneration = 0;
var _ssRemoteStream = null;   // latest remote MediaStream received by viewer
var _ssRemotePeerId = null;   // presenter UID for active remote stream
var _ssRtdbSawActive = false; // whether RTDB active flag has been observed true
var _ssPresenterUid = null;   // authoritative presenter UID for active session
var _ssPresenterName = null;  // authoritative presenter display name for active session

function _ssSanitizeDisplayName(rawName, peerId) {
  if (typeof rawName !== 'string') return '';
  var trimmed = rawName.trim();
  if (!trimmed) return '';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return '';
  if (peerId && trimmed === peerId) return '';
  if (_ssUserId && trimmed === _ssUserId) return '';
  var lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'member' || lower === 'user' || lower === 'suite participant') return '';
  return trimmed;
}

function _ssResolveSelfName(rawName) {
  var u = window.AppState && window.AppState.currentUser;
  var candidates = [rawName, u && u.name, u && u.displayName, u && u.username];
  for (var i = 0; i < candidates.length; i++) {
    var clean = _ssSanitizeDisplayName(candidates[i], _ssUserId);
    if (clean) return clean;
  }
  return 'Host';
}

function _ssIsKnownSuiteMember(uid) {
  if (!uid) return false;
  var suite = window.AppState && window.AppState.currentSuite;
  var lists = [
    suite && Array.isArray(suite.members) ? suite.members : null,
    Array.isArray(window._cachedWorkspaceMembers) ? window._cachedWorkspaceMembers : null,
  ];
  var hasMemberList = false;
  for (var i = 0; i < lists.length; i++) {
    var list = lists[i];
    if (list && list.length > 0) {
      hasMemberList = true;
      for (var j = 0; j < list.length; j++) {
        var m = list[j];
        if (m && (m.uid === uid || m.id === uid)) return true;
      }
    }
  }
  if (suite && (suite.ownerUid === uid || suite.hostUid === uid)) return true;
  if (suite && Array.isArray(suite.memberUids) && suite.memberUids.length > 0) {
    return suite.memberUids.includes(uid);
  }
  // If member directory has not finished loading yet, allow signaling peer validation
  return !hasMemberList;
}

function _ssResolvePresenterName(peerId, candidateName) {
  if (peerId && _ssUserId && peerId === _ssUserId) {
    return _ssResolveSelfName(_ssUserName);
  }
  var selfClean = _ssSanitizeDisplayName(_ssUserName, _ssUserId);
  var suite = window.AppState && window.AppState.currentSuite;
  var memberLists = [
    suite && Array.isArray(suite.members) ? suite.members : null,
    Array.isArray(window._cachedWorkspaceMembers) ? window._cachedWorkspaceMembers : null,
  ];
  for (var i = 0; i < memberLists.length; i++) {
    var list = memberLists[i];
    if (!list) continue;
    for (var j = 0; j < list.length; j++) {
      var m = list[j];
      if (m && (m.uid === peerId || m.id === peerId)) {
        var memberName = _ssSanitizeDisplayName(m.name || m.displayName || m.username, peerId);
        if (memberName) return memberName;
      }
    }
  }
  if (window._suitePresenceMap && peerId && window._suitePresenceMap[peerId]) {
    var presName = _ssSanitizeDisplayName(window._suitePresenceMap[peerId].name, peerId);
    if (presName) return presName;
  }
  if (_ssRoom && _ssRoom.signal && typeof _ssRoom.signal.getPeerName === 'function' && peerId) {
    var sigName = _ssSanitizeDisplayName(_ssRoom.signal.getPeerName(peerId), peerId);
    if (sigName) return sigName;
  }
  var fallback = _ssSanitizeDisplayName(candidateName, peerId);
  if (fallback && (!selfClean || fallback !== selfClean || !peerId)) {
    return fallback;
  }
  return 'Suite Participant';
}

/* ── Public: initScreenShare ─────────────────────────────────── */
function initScreenShare(suiteId, userId, userName) {
  if (_ssInitialised && _ssSuiteId && _ssSuiteId !== suiteId) {
    cleanupScreenShare();
  }
  _ssSuiteId     = suiteId;
  _ssUserId      = userId;
  _ssUserName    = _ssResolveSelfName(userName);
  _ssRemoteStream = null;
  _ssRemotePeerId = null;
  _ssRtdbSawActive = false;
  _ssPresenterUid = null;
  _ssPresenterName = null;
  _ssInitialised = true;
  _listenForActiveSS();
  // Keep a receive-only connection open while this member is in the suite.
  // WebRTC delivery then does not depend on the separate RTDB active-share
  // update arriving before the presenter starts negotiating.
  _ssJoinAsViewer();
  _initScreenShareFullscreenHandlers();
  console.info('[ScreenShare] Initialised — suite=' + suiteId + ' user=' + (userId ? userId.slice(0,6) : 'anon'));
}

/* ── Public: toggleScreenShare ───────────────────────────────── */
function toggleScreenShare() {
  if (_ssIsPresenting) {
    return stopScreenShare();
  }
  return startScreenShare();
}

function _ssShowCapabilityFallback(errInfo) {
  if (!errInfo) return;
  var icon = '📺';
  if (errInfo.code === 'insecure-context' || errInfo.reason === 'insecure-context') icon = '🔒';
  else if (errInfo.code === 'permission-denied') icon = '🚫';
  else if (errInfo.code === 'cancelled') {
    if (typeof showToast === 'function') showToast('main-toast', '📺 Screen sharing cancelled.', 'dark');
    return;
  }

  var msg = errInfo.message || 'Screen sharing is unavailable in this browser.';
  if (typeof showToast === 'function') {
    showToast('main-toast', icon + ' ' + msg, 'dark');
  }
}

/* ── Public: startScreenShare ────────────────────────────────── */
async function startScreenShare() {
  if (!_ssInitialised) {
    if (window.AppState && window.AppState.currentSuite && window.AppState.currentUser) {
      initScreenShare(window.AppState.currentSuite.id, window.AppState.currentUser.uid, window.AppState.currentUser.name);
    } else {
      if (typeof showToast === 'function') showToast('main-toast', '⚠️ Screen share not ready.', 'dark');
      return;
    }
  }

  if (_ssIsPresenting) return;

  // Synchronous capability check before any await so unsupported mobile browsers
  // get an accurate explanation (without falsely blaming HTTPS) and normal
  // calls / remote screen viewing remain unaffected.
  if (typeof MediaManager.getDisplayMediaCapability === 'function') {
    var cap = MediaManager.getDisplayMediaCapability();
    if (!cap.supported) {
      _ssShowCapabilityFallback(cap);
      return;
    }
  }

  // Invoke getDisplayMedia() directly from the user gesture before awaiting
  // signaling cleanup, preserving mobile browser user-activation requirements.
  console.info('[ScreenShare] Requesting display media…');
  console.log('[ScreenRTC] starting screen share');
  var capturedStream = await MediaManager.getDisplayMedia();
  if (!capturedStream) {
    var lastErr = (typeof MediaManager.getLastDisplayMediaError === 'function')
      ? MediaManager.getLastDisplayMediaError()
      : null;
    if (lastErr) {
      _ssShowCapabilityFallback(lastErr);
    }
    return;
  }

  if (_ssJoinPromise) await _ssJoinPromise.catch(function() {});

  // Prevent duplicate streams: if already presenting, clean up prior stream first
  if (_ssIsPresenting || _ssStream) {
    await stopScreenShare();
  }

  _ssStream = capturedStream;
  var vt = _ssStream.getVideoTracks()[0];
  if (!vt || vt.readyState !== 'live') {
    console.error('[ScreenShare] Acquired display stream has no live video track.');
    MediaManager.stopStream(_ssStream);
    _ssStream = null;
    if (typeof showToast === 'function') {
      showToast('main-toast', '📺 Screen capture did not provide a live video track.', 'dark');
    }
    return;
  }
  vt.enabled = true;
  var vtSettings = (typeof vt.getSettings === 'function') ? vt.getSettings() : {};
  console.info('[ScreenShare] ✅ Screen stream acquired:', {
    label: vt.label || 'screen',
    readyState: vt.readyState,
    enabled: vt.enabled,
    muted: vt.muted,
    width: vtSettings.width || null,
    height: vtSettings.height || null,
    frameRate: vtSettings.frameRate || null,
    audioTracks: _ssStream.getAudioTracks().length,
  });
  if (!_ssStream.getAudioTracks().length && typeof showToast === 'function') {
    showToast('main-toast', '🔊 For shared tab audio, choose a browser tab and enable “Share tab audio” in the browser picker.', 'dark');
  }

  _ssIsPresenting = true;
  _ssStartPending = true;
  _ssPresenterUid = _ssUserId;
  _ssPresenterName = _ssResolveSelfName(_ssUserName);
  var sessionGeneration = ++_ssSessionGeneration;
  _ssUpdateBtn(true);
  _ssAttachUnloadCleanup();

  // Install the browser-level stop handler immediately, while signaling is
  // still connecting, so stopping from Chrome's sharing indicator also
  // cancels an in-progress start cleanly.
  vt.onended = function() {
    console.info('[ScreenShare] Native stream track ended — stopping share.');
    stopScreenShare();
  };

  // Show the local preview as soon as capture succeeds. Cloud metadata and
  // signaling can take longer, but must not delay the presenter's popup.
  _ssShowOverlay(true, _ssUserName, true);

  // ── Join signaling room as ACTIVE presenter ────────────────
  console.info('[ScreenShare] Joining screenSignaling as presenter…');
  // initScreenShare keeps a passive receiver connected; replace it with this
  // sending connection before publishing screen tracks.
  if (_ssRoom) {
    var previousRoom = _ssRoom;
    _ssRoom = null;
    try { await previousRoom.leave(); } catch (_) {}
  }
  var sendingRoom;
  try {
    sendingRoom = await RoomManager.join({
      roomPath:    'suites/' + _ssSuiteId + '/screenSignaling',
      myUid:       _ssUserId,
      myName:      _ssUserName,
      localStream: _ssStream,
      receiveOnly: false,
      onTrack:     function(peerId, stream) {},
      onPeerLeft:  function(peerId) {
        console.info('[ScreenShare] Viewer left:', peerId.slice(0,6));
      },
    });
  } catch (error) {
    console.error('[ScreenShare] Could not join share signaling room:', error.message);
    if (typeof showToast === 'function') {
      showToast('main-toast', '📺 Screen captured, but WebRTC transmission failed to connect. Please try again.', 'dark');
    }
    _ssStartPending = false;
    if (sessionGeneration === _ssSessionGeneration) await stopScreenShare();
    else if (_ssInitialised) _ssJoinAsViewer();
    return;
  }
  if (sessionGeneration !== _ssSessionGeneration || !_ssIsPresenting) {
    try { await sendingRoom.leave(); } catch (_) {}
    _ssStartPending = false;
    if (_ssInitialised) _ssJoinAsViewer();
    return;
  }
  _ssRoom = sendingRoom;
  _ssStartPending = false;

  // Presence is only used for the label and stale-session cleanup. Start it
  // after WebRTC has begun negotiating so slow or denied Firebase writes do
  // not block media delivery to the room.
  _ssPublishActive(sessionGeneration);

  _ssUpdateIndicator(true, _ssUserName, true);

  console.info('[ScreenShare] ✅ Screen sharing started.');
}

function _ssHandleBeforeUnload() {
  if (!_ssIsPresenting) return;
  try {
    if (_ssRoom && _ssRoom.signal && typeof _ssRoom.signal.sendScreenShareStop === 'function') {
      _ssRoom.signal.sendScreenShareStop(_ssSessionGeneration);
    }
  } catch (_) {}
  try {
    if (_ssStream) {
      MediaManager.stopStream(_ssStream);
    }
  } catch (_) {}
  try {
    if (_ssRtdbRef) {
      _ssRtdbRef.remove().catch(function() {});
    }
  } catch (_) {}
}

function _ssAttachUnloadCleanup() {
  window.removeEventListener('beforeunload', _ssHandleBeforeUnload);
  window.addEventListener('beforeunload', _ssHandleBeforeUnload);
}

function _ssDetachUnloadCleanup() {
  window.removeEventListener('beforeunload', _ssHandleBeforeUnload);
}

/* ── Public: stopScreenShare ─────────────────────────────────── */
async function stopScreenShare() {
  if (_ssStopping) return;
  if (!_ssIsPresenting && !_ssStream && !_ssRoom) {
    _ssShowOverlay(false);
    _ssUpdateIndicator(false);
    _ssUpdateBtn(false);
    return;
  }

  _ssStopping = true;
  try {
    console.info('[ScreenShare] Stopping screen share…');
    _ssIsPresenting = false;
    _ssStartPending = false;
    var stoppingGen = ++_ssSessionGeneration;
    _ssDetachUnloadCleanup();
    _ssUpdateBtn(false);
    _ssUpdateIndicator(false);

    // Close the local preview and stop all display tracks immediately.
    var streamToStop = _ssStream;
    _ssStream = null;
    _ssRemoteStream = null;
    _ssRemotePeerId = null;
    _ssRtdbSawActive = false;
    _ssPresenterUid = null;
    _ssPresenterName = null;
    var roomToLeave = _ssRoom;
    _ssRoom = null;
    _ssShowOverlay(false);

    if (streamToStop) {
      streamToStop.getTracks().forEach(function(track) {
        track.onended = null;
        try { track.stop(); } catch (_) {}
      });
      MediaManager.stopStream(streamToStop);
    }

    // Exit fullscreen if active
    if (document.fullscreenElement) {
      try { document.exitFullscreen().catch(function() {}); } catch (_) {}
    }

    // Explicitly detach RTCRtpSender tracks and broadcast stop signal BEFORE leaving.
    var removeRef = _ssRtdbRef;
    _ssRtdbRef = null;
    var removePresence = (async function() {
      if (removeRef) { try { await removeRef.remove(); } catch (_) {} }
      if (window.fsDb && _ssSuiteId) {
        try { await window.fsDb.collection('screenSharing').doc(_ssSuiteId).delete(); } catch (_) {}
      }
    })();

    if (roomToLeave) {
      try {
        if (roomToLeave.pcm && typeof roomToLeave.pcm.clearLocalTracks === 'function') {
          await roomToLeave.pcm.clearLocalTracks();
        }
      } catch (err) {
        console.warn('[ScreenShare] clearLocalTracks warning:', err.message);
      }
      try {
        if (roomToLeave.signal && typeof roomToLeave.signal.sendScreenShareStop === 'function') {
          roomToLeave.signal.sendScreenShareStop(stoppingGen);
        }
      } catch (_) {}
      try { await roomToLeave.leave(); } catch (_) {}
    }
    await removePresence;

    // Keep the host able to view a later participant's share while remaining
    // in the suite, using a fresh passive signaling connection.
    if (_ssInitialised && !_ssStartPending) _ssJoinAsViewer();

    if (typeof _vcInCall !== 'undefined' && _vcInCall && typeof showToast === 'function') {
      showToast('main-toast', 'Screen sharing stopped. Your video call is still active; choose Leave Call to close it.', 'dark');
    }

    var video = document.getElementById('screen-share-video');
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
      } catch (_) {}
    }

    console.info('[ScreenShare] ✅ Screen sharing stopped.');
  } finally {
    _ssStopping = false;
  }
}

async function _ssPublishActive(sessionGeneration) {
  if (window.fsRtdb && _ssSuiteId) {
    var ref = window.fsRtdb.ref('suites/' + _ssSuiteId + '/screenShare/active');
    _ssRtdbRef = ref;
    try {
      await ref.onDisconnect().remove();
      if (sessionGeneration !== _ssSessionGeneration || !_ssIsPresenting) return;
      await ref.set({
        presenterUid: _ssUserId,
        presenterName: _ssUserName,
        startedAt: Date.now(),
      });
      if (sessionGeneration !== _ssSessionGeneration || !_ssIsPresenting) {
        await ref.remove();
        return;
      }
      console.info('[ScreenShare] RTDB active-share state published.');
    } catch (error) {
      console.warn('[ScreenShare] RTDB active-share state error:', error.message);
    }
  }

  if (window.fsDb && _ssSuiteId) {
    try {
      await window.fsDb.collection('screenSharing').doc(_ssSuiteId).set({
        isSharing: true,
        presenterUid: _ssUserId,
        presenterName: _ssUserName,
        startedAt: firebase.firestore.FieldValue.serverTimestamp(),
        suiteId: _ssSuiteId,
      });
      if (sessionGeneration !== _ssSessionGeneration || !_ssIsPresenting) {
        await window.fsDb.collection('screenSharing').doc(_ssSuiteId).delete();
      }
    } catch (error) {
      console.warn('[ScreenShare] Firestore active-share state error:', error.message);
    }
  }
}

/* ── Public: cleanupScreenShare ──────────────────────────────── */
async function cleanupScreenShare() {
  console.info('[ScreenShare] Cleanup (suite leave).');
  _ssInitialised = false;

  if (_ssRtdbListener && window.fsRtdb && _ssSuiteId) {
    try {
      window.fsRtdb.ref('suites/' + _ssSuiteId + '/screenShare/active').off('value', _ssRtdbListener);
    } catch (_) {}
    _ssRtdbListener = null;
  }

  if (_ssIsPresenting) {
    await stopScreenShare();
  } else if (_ssRoom) {
    try { await _ssRoom.leave(); } catch (_) {}
    _ssRoom = null;
  }

  _ssRemoteStream = null;
  _ssRemotePeerId = null;
  _ssRtdbSawActive = false;
  _ssPresenterUid = null;
  _ssPresenterName = null;
  _ssShowOverlay(false);
  _ssUpdateIndicator(false);
  _ssInitialised = false;
}

function _ssHasLiveRemoteVideo() {
  if (!_ssRemoteStream || typeof _ssRemoteStream.getVideoTracks !== 'function') return false;
  return _ssRemoteStream.getVideoTracks().some(function(track) {
    return track && track.readyState === 'live';
  });
}

/* ── Internal: RTDB listener for active screen share ────────── */
function _listenForActiveSS() {
  if (!window.fsRtdb || !_ssSuiteId) {
    return;
  }

  var ref = window.fsRtdb.ref('suites/' + _ssSuiteId + '/screenShare/active');
  if (_ssRtdbListener) {
    try { ref.off('value', _ssRtdbListener); } catch (_) {}
    _ssRtdbListener = null;
  }

  _ssRtdbListener = ref.on('value', function(snap) {
    var data = snap.val();

    if (data && data.presenterUid && data.presenterUid !== _ssUserId) {
      if (!_ssIsKnownSuiteMember(data.presenterUid)) {
        console.warn('[ScreenShare] Ignoring active-share metadata from non-member UID.');
        return;
      }
      var resolvedName = _ssResolvePresenterName(data.presenterUid, data.presenterName);
      console.info('[ScreenShare] Active presenter detected:', resolvedName);
      _ssRtdbSawActive = true;
      _ssPresenterUid = data.presenterUid;
      _ssPresenterName = resolvedName;

      var overlay = document.getElementById('screen-share-overlay');
      if (overlay && overlay.classList.contains('hidden')) {
        _ssShowOverlay(true, resolvedName, false);
      } else {
        // Update header identity without touching the active video element
        _ssUpdateIndicator(true, resolvedName, false);
      }

      _ssJoinAsViewer();
    } else if (!data && !_ssIsPresenting) {
      var shouldHide = _ssRtdbSawActive || !_ssHasLiveRemoteVideo();
      _ssRtdbSawActive = false;
      if (shouldHide) {
        console.info('[ScreenShare] Active share ended — hiding overlay.');
        _ssRemoteStream = null;
        _ssRemotePeerId = null;
        _ssPresenterUid = null;
        _ssPresenterName = null;
        _ssUpdateIndicator(false);
        _ssShowOverlay(false);
      }
      // Stay connected as a passive receiver so a later share can be
      // negotiated immediately without waiting for another presence event.
    }
  });
}

function _ssTeardownRemoteSession(peerId, reason) {
  if (_ssIsPresenting) return;
  if (peerId && _ssRemotePeerId && peerId !== _ssRemotePeerId && peerId !== _ssPresenterUid) {
    return;
  }
  console.info('[ScreenShare] Tearing down remote session (' + (reason || 'ended') + ') peer=' + (peerId ? peerId.slice(0, 6) : 'none'));
  _ssRemoteStream = null;
  _ssRemotePeerId = null;
  _ssPresenterUid = null;
  _ssPresenterName = null;
  _ssRtdbSawActive = false;

  if (_ssRoom && _ssRoom.pcm && peerId) {
    try { _ssRoom.pcm.closePeer(peerId); } catch (_) {}
  }

  _ssUpdateIndicator(false);
  _ssShowOverlay(false);
}

function _ssJoinAsViewer() {
  if (!_ssInitialised || _ssIsPresenting) return null;
  if (_ssRoom) {
    if (_ssRoom.signal && typeof _ssRoom.signal.isAlive === 'function' && !_ssRoom.signal.isAlive()) {
      console.info('[ScreenShare] Passive viewer signaling disconnected — reconnecting…');
      if (typeof _ssRoom.signal.ensureConnected === 'function') {
        return _ssRoom.signal.ensureConnected().catch(function(err) {
          console.warn('[ScreenShare] Viewer reconnect error:', err.message);
        });
      }
    }
    return Promise.resolve(_ssRoom);
  }
  if (_ssJoinPromise) return _ssJoinPromise;
  _ssJoinPromise = RoomManager.join({
    roomPath:    'suites/' + _ssSuiteId + '/screenSignaling',
    myUid:       _ssUserId,
    myName:      _ssUserName,
    localStream: null,
    receiveOnly: true,
    onTrack:     _ssOnTrack,
    onScreenShareStop: function(peerId) {
      _ssTeardownRemoteSession(peerId, 'stop-signal');
    },
    onPeerLeft:  function(peerId) {
      console.info('[ScreenShare] Peer left screenSignaling:', peerId.slice(0,6));
      _ssTeardownRemoteSession(peerId, 'peer-left');
    },
  }).then(function(room) {
    _ssRoom = room;
    console.info('[ScreenShare] ✅ Viewer joined screenSignaling.');
    return room;
  }).catch(function(error) {
    console.error('[ScreenShare] Viewer join error:', error.message);
    throw error;
  }).finally(function() {
    _ssJoinPromise = null;
  });
  return _ssJoinPromise;
}

function _ssSetViewerStatus(mode, title, sub) {
  var box = document.getElementById('ss-viewer-status');
  if (!box) return;
  if (mode === 'hidden') {
    box.classList.add('hidden');
    box.classList.remove('is-error');
    return;
  }
  var titleEl = document.getElementById('ss-viewer-status-title');
  var subEl = document.getElementById('ss-viewer-status-sub');
  var iconEl = box.querySelector('.material-symbols-outlined');
  box.classList.remove('hidden');
  box.classList.toggle('is-error', mode === 'error');
  if (iconEl) iconEl.textContent = mode === 'error' ? 'error_outline' : 'cast_connected';
  if (titleEl) titleEl.textContent = title || (mode === 'error' ? 'Screen share unavailable' : 'Connecting to shared screen…');
  if (subEl) subEl.textContent = sub || (mode === 'error' ? 'The stream ended or failed to connect.' : 'Waiting for video stream from presenter.');
}

function _ssSyncViewerAudioButton(hasAudio) {
  var muteBtn = document.getElementById('btn-mute-screen-share-audio');
  var audio = document.getElementById('screen-share-audio');
  if (!muteBtn) return;
  if (!hasAudio || _ssIsPresenting) {
    muteBtn.style.display = 'none';
    return;
  }
  var isMuted = Boolean(audio && audio.muted);
  muteBtn.style.display = 'inline-flex';
  muteBtn.title = isMuted ? 'Unmute shared audio' : 'Mute shared audio';
  muteBtn.innerHTML = isMuted
    ? '<span class="material-symbols-outlined text-sm">volume_off</span><span>Unmute</span>'
    : '<span class="material-symbols-outlined text-sm">volume_up</span><span>Mute</span>';
}

function toggleScreenShareAudioMute() {
  var audio = document.getElementById('screen-share-audio');
  if (!audio) return;
  audio.muted = !audio.muted;
  _ssSyncViewerAudioButton(Boolean(audio.srcObject));
}

function closeScreenShareViewer() {
  if (_ssIsPresenting) return;
  var overlay = document.getElementById('screen-share-overlay');
  if (overlay) overlay.classList.add('hidden');
}

function _ssAttachVideoStream(video, stream, track) {
  if (!video || !stream) return;
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.style.display = 'block';

  var needsRebind = (video.srcObject !== stream) || (track && track.kind === 'video' && video.videoWidth === 0);
  if (needsRebind) {
    if (video.srcObject === stream) {
      // Force Chromium to re-evaluate newly added video tracks on an existing MediaStream
      video.srcObject = null;
    }
    video.srcObject = stream;
  }

  if (video.videoWidth > 0) {
    _ssSetViewerStatus('hidden');
  }

  if (!video._ssDiagBound) {
    video._ssDiagBound = true;
    video.addEventListener('loadedmetadata', function() {
      console.info('[ScreenShare] Remote video metadata loaded:', video.videoWidth + 'x' + video.videoHeight);
      if (video.videoWidth > 0) _ssSetViewerStatus('hidden');
    });
    video.addEventListener('playing', function() {
      console.info('[ScreenShare] Remote video playing:', video.videoWidth + 'x' + video.videoHeight);
      _ssSetViewerStatus('hidden');
    });
    video.addEventListener('stalled', function() {
      console.warn('[ScreenShare] Remote video stalled.');
    });
    video.addEventListener('error', function() {
      var err = video.error;
      console.error('[ScreenShare] Remote video element error:', err ? (err.code + ' ' + err.message) : 'unknown');
      if (!_ssIsPresenting) {
        _ssSetViewerStatus('error', 'Unable to play shared screen', 'The remote video stream encountered a playback error.');
      }
    });
  }

  var playRemote = function() {
    if (!video.srcObject) return;
    var p = video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(function(e) {
        if (e.name === 'AbortError') return;
        console.warn('[ScreenShare] Remote video play() blocked/failed:', e.name, e.message);
        if (e.name === 'NotAllowedError') {
          var resumeOnGesture = function() {
            video.play().catch(function() {});
          };
          document.addEventListener('click', resumeOnGesture, { once: true });
          document.addEventListener('keydown', resumeOnGesture, { once: true });
        }
      });
    }
  };

  video.addEventListener('loadedmetadata', playRemote, { once: true });
  stream.getVideoTracks().forEach(function(vTrack) {
    if (vTrack.readyState === 'live' && vTrack.muted) {
      vTrack.addEventListener('unmute', playRemote, { once: true });
    }
  });
  playRemote();
}

/* ── Track received (viewer side) ────────────────────────────── */
function _ssOnTrack(peerId, stream, track) {
  console.log('[ScreenRTC] remote screen track peer=' + peerId + ' kind=' + (track ? track.kind : 'unknown'));
  console.info('[ScreenShare] ✅ Screen stream received from', peerId.slice(0,6));
  var resolvedName = _ssResolvePresenterName(
    peerId,
    (_ssPresenterUid === peerId) ? _ssPresenterName : null
  );
  _ssRemoteStream = stream;
  _ssRemotePeerId = peerId;
  _ssPresenterUid = peerId;
  _ssPresenterName = resolvedName;

  if (track && track.kind === 'video' && !track._ssEndedHooked) {
    track._ssEndedHooked = true;
    track.addEventListener('ended', function() {
      console.info('[ScreenShare] Remote video track ended from', peerId.slice(0,6));
      _ssTeardownRemoteSession(peerId, 'track-ended');
    });
  }

  // The track is authoritative; show it even if RTDB presence was delayed or
  // unavailable for this viewer.
  if (!_ssIsPresenting) {
    var overlay = document.getElementById('screen-share-overlay');
    var wasHidden = !overlay || overlay.classList.contains('hidden');
    _ssShowOverlay(true, resolvedName, false);
    if (!wasHidden) {
      var video = document.getElementById('screen-share-video');
      if (video) _ssAttachVideoStream(video, stream, track);
    }
  }

  // Keep shared tab/system audio separate from the muted preview video so
  // presenters never hear their own screen audio echoed back.
  var audio = document.getElementById('screen-share-audio');
  if (audio) {
    var hasAudio = stream.getAudioTracks && stream.getAudioTracks().length > 0;
    audio.srcObject = hasAudio ? stream : null;
    _ssSyncViewerAudioButton(hasAudio);
    if (hasAudio) {
      audio.play().catch(function(e) {
        console.warn('[ScreenShare] Shared audio autoplay blocked; waiting for user interaction:', e.name);
        if (typeof showToast === 'function') {
          showToast('main-toast', '🔊 Click anywhere to hear the shared tab audio.', 'dark');
        }
        var unlockAudio = function() {
          audio.play().catch(function() {});
          document.removeEventListener('click', unlockAudio);
          document.removeEventListener('keydown', unlockAudio);
        };
        document.addEventListener('click', unlockAudio, { once: true });
        document.addEventListener('keydown', unlockAudio, { once: true });
      });
    }
  }
}

/* ── Indicator UI Helper ─────────────────────────────────────── */
function _ssUpdateIndicator(show, presenterName, isOwner) {
  var pill = document.getElementById('ws-screen-share-pill');
  var textEl = document.getElementById('ws-ss-indicator-text');
  var nameEl = document.getElementById('ss-presenter-name');

  var displayName = '';
  if (!isOwner) {
    displayName = _ssSanitizeDisplayName(presenterName, _ssPresenterUid || _ssRemotePeerId) ||
                  _ssSanitizeDisplayName(_ssPresenterName, _ssPresenterUid || _ssRemotePeerId);
  }

  var text = '';
  if (!show) {
    text = 'Screen Share';
  } else if (isOwner) {
    text = 'You are sharing your screen';
  } else if (displayName) {
    text = 'Screen shared by ' + displayName;
  } else {
    text = 'Screen shared by Suite Participant';
  }

  if (nameEl) {
    nameEl.textContent = text;
    nameEl.title = text;
  }

  if (pill) {
    if (show) {
      if (textEl) textEl.textContent = text;
      pill.title = text;
      pill.style.display = 'inline-flex';
      pill.classList.add('visible');
    } else {
      if (textEl) textEl.textContent = 'Sharing';
      pill.style.display = 'none';
      pill.classList.remove('visible');
    }
  }
}

/* ── Overlay UI ──────────────────────────────────────────────── */
function _ssShowOverlay(show, presenterName, isOwner) {
  var overlay = document.getElementById('screen-share-overlay');
  if (!overlay) return;
  var wasHidden = overlay.classList.contains('hidden');
  if (show && wasHidden && typeof window.setMediaOverlayMode === 'function') {
    window.setMediaOverlayMode(overlay.id, 'floating');
  }
  if (!isOwner || !show) {
    overlay.classList.remove('media-self-expanded');
  }
  overlay.classList.toggle('hidden', !show);

  if (show) {
    _ssUpdateIndicator(true, presenterName, isOwner);
    var stopBtn = document.getElementById('btn-stop-screen-share');
    if (stopBtn) stopBtn.style.display = isOwner ? 'inline-flex' : 'none';
    var closeViewerBtn = document.getElementById('btn-close-screen-share-viewer');
    if (closeViewerBtn) closeViewerBtn.style.display = isOwner ? 'none' : 'inline-flex';
    var video = document.getElementById('screen-share-video');
    if (video && isOwner && _ssStream) {
      _ssSetViewerStatus('hidden');
      _ssSyncViewerAudioButton(false);
      if (video.srcObject !== _ssStream) {
        video.muted = true;
        video.srcObject = _ssStream;
        video.play().catch(function() {});
      }
    } else if (video && !isOwner && _ssRemoteStream) {
      var vTrack = _ssRemoteStream.getVideoTracks ? _ssRemoteStream.getVideoTracks()[0] : null;
      _ssAttachVideoStream(video, _ssRemoteStream, vTrack || null);
      _ssSyncViewerAudioButton(Boolean(_ssRemoteStream.getAudioTracks && _ssRemoteStream.getAudioTracks().length));
    } else if (!isOwner) {
      _ssSetViewerStatus('waiting', 'Connecting to ' + (presenterName || 'presenter') + '…', 'Waiting for screen stream to arrive.');
      _ssSyncViewerAudioButton(false);
    }
  } else {
    _ssSetViewerStatus('hidden');
    _ssSyncViewerAudioButton(false);
    var closeViewerBtn = document.getElementById('btn-close-screen-share-viewer');
    if (closeViewerBtn) closeViewerBtn.style.display = 'none';
    var video = document.getElementById('screen-share-video');
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
      } catch (_) {}
    }
    var audio = document.getElementById('screen-share-audio');
    if (audio) {
      try { audio.pause(); audio.srcObject = null; } catch (_) {}
    }
  }
}

/* ── Fullscreen Support & Controls Auto-Hide ─────────────────── */
function toggleScreenShareFullscreen() {
  var overlay = document.getElementById('screen-share-overlay');
  if (!overlay) return;
  var isExpanded = overlay.classList.contains('media-expanded');
  setMediaOverlayMode(overlay.id, isExpanded ? 'floating' : 'expanded');
}

function _clampMediaOverlayToViewport(overlay) {
  if (!overlay || overlay.classList.contains('hidden')) return;
  if (!overlay.classList.contains('media-floating') && !overlay.classList.contains('media-minimized')) return;
  var rect = overlay.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  var isAbsolute = window.getComputedStyle(overlay).position === 'absolute' && overlay.offsetParent;
  var boundsW = isAbsolute ? overlay.offsetParent.clientWidth : window.innerWidth;
  var boundsH = isAbsolute ? overlay.offsetParent.clientHeight : window.innerHeight;
  var marginX = 8;
  var minTop = isAbsolute ? 8 : Math.min(58, Math.max(8, boundsH - rect.height - 8));
  var maxLeft = Math.max(marginX, boundsW - rect.width - marginX);
  var maxTop = Math.max(minTop, boundsH - rect.height - (isAbsolute ? 64 : 12));

  if (overlay.style.getPropertyValue('--media-left') && overlay.style.getPropertyValue('--media-left') !== 'auto') {
    var curLeft = parseFloat(overlay.style.getPropertyValue('--media-left'));
    if (isNaN(curLeft)) curLeft = rect.left;
    var clampedLeft = Math.max(marginX, Math.min(maxLeft, curLeft));
    overlay.style.setProperty('--media-left', clampedLeft + 'px');
  }
  if (overlay.style.getPropertyValue('--media-top')) {
    var curTop = parseFloat(overlay.style.getPropertyValue('--media-top'));
    if (isNaN(curTop)) curTop = rect.top;
    var clampedTop = Math.max(minTop, Math.min(maxTop, curTop));
    overlay.style.setProperty('--media-top', clampedTop + 'px');
  }
}

function setMediaOverlayMode(overlayId, mode) {
  var overlay = document.getElementById(overlayId);
  if (!overlay) return;

  var wasMinimized = overlay.classList.contains('media-minimized');
  var wasExpanded  = overlay.classList.contains('media-expanded');
  var wasFloating  = overlay.classList.contains('media-floating');

  if (mode === 'minimized' && !wasMinimized) {
    overlay.dataset.prevMode = wasExpanded ? 'expanded' : 'floating';
    if (wasFloating) {
      if (overlay.style.width) overlay.dataset.savedWidth = overlay.style.width;
      if (overlay.style.height) overlay.dataset.savedHeight = overlay.style.height;
    }
    overlay.style.width = '';
    overlay.style.height = '';
  } else if (mode === 'expanded') {
    if (wasFloating) {
      if (overlay.style.width) overlay.dataset.savedWidth = overlay.style.width;
      if (overlay.style.height) overlay.dataset.savedHeight = overlay.style.height;
    }
    overlay.style.width = '';
    overlay.style.height = '';
  } else if (mode === 'floating') {
    if (overlay.dataset.savedWidth) overlay.style.width = overlay.dataset.savedWidth;
    if (overlay.dataset.savedHeight) overlay.style.height = overlay.dataset.savedHeight;
  }

  overlay.classList.toggle('media-floating', mode === 'floating');
  overlay.classList.toggle('media-expanded', mode === 'expanded');
  overlay.classList.toggle('media-minimized', mode === 'minimized');
  overlay.classList.toggle('media-self-expanded', mode === 'expanded' && overlayId === 'screen-share-overlay' && _ssIsPresenting);

  if (overlayId === 'screen-share-overlay') {
    overlay.title = mode === 'minimized' ? 'Click to restore screen share' : '';
    var video = document.getElementById('screen-share-video');
    if (video && video.srcObject && video.paused) {
      video.play().catch(function() {});
    }
  }

  var screenButton = document.getElementById('btn-fullscreen-screen-share');
  if (overlayId === 'screen-share-overlay' && screenButton) {
    screenButton.innerHTML = mode === 'expanded'
      ? '<span class="material-symbols-outlined text-sm">fullscreen_exit</span><span>Restore</span>'
      : '<span class="material-symbols-outlined text-sm">fullscreen</span><span>Expand</span>';
    screenButton.title = mode === 'expanded' ? 'Restore floating preview' : 'Expand screen share';
  }
  var videoButton = overlayId === 'video-call-overlay'
    ? overlay.querySelector('[data-media-expand]') : null;
  if (videoButton) {
    videoButton.innerHTML = mode === 'expanded'
      ? '<span class="material-symbols-outlined text-sm">fullscreen_exit</span><span>Restore</span>'
      : '<span class="material-symbols-outlined text-sm">fullscreen</span><span>Expand</span>';
  }
  if (overlayId === 'video-call-overlay' && mode === 'minimized' && typeof window._updateMinimizedVideoPreview === 'function') {
    window._updateMinimizedVideoPreview();
  }
  var minimizeButton = overlayId === 'video-call-overlay' ? null : overlay.querySelector('[data-media-minimize]');
  if (minimizeButton) {
    var isMinimized = mode === 'minimized';
    minimizeButton.innerHTML = isMinimized
      ? '<span class="material-symbols-outlined text-sm">open_in_full</span><span>Restore</span>'
      : '<span class="material-symbols-outlined text-sm">close_fullscreen</span><span>Minimize</span>';
    minimizeButton.title = isMinimized ? 'Restore screen share window' : 'Minimize to compact preview';
  }

  if (mode === 'floating' || mode === 'minimized') {
    requestAnimationFrame(function() {
      if (overlayId === 'video-call-overlay' && mode === 'floating' && !overlay.dataset.vcPositioned && overlay.offsetParent) {
        var pw = overlay.offsetParent.clientWidth;
        var ph = overlay.offsetParent.clientHeight;
        var initLeft = Math.max(8, Math.round((pw - overlay.offsetWidth) / 2));
        var initTop = Math.max(8, Math.round((ph - 56 - overlay.offsetHeight) / 2));
        overlay.style.setProperty('--media-left', initLeft + 'px');
        overlay.style.setProperty('--media-top', initTop + 'px');
        overlay.dataset.vcPositioned = '1';
      }
      _clampMediaOverlayToViewport(overlay);
    });
  }
}

function minimizeMediaOverlay(overlayId) {
  var overlay = document.getElementById(overlayId);
  if (!overlay) return;
  if (overlay.classList.contains('media-minimized')) {
    var restoreMode = overlay.dataset.prevMode === 'expanded' ? 'expanded' : 'floating';
    setMediaOverlayMode(overlayId, restoreMode);
  } else {
    setMediaOverlayMode(overlayId, 'minimized');
  }
}

function _initDraggableMediaWindows() {
  document.querySelectorAll('[data-media-window]').forEach(function(overlay) {
    var handle = overlay.querySelector('[data-drag-handle]');
    if (!handle || handle.dataset.dragReady) return;
    handle.dataset.dragReady = 'true';

    // Allow clicking anywhere on the minimized screen-share pill to restore it
    if (!overlay.dataset.restoreClickReady) {
      overlay.dataset.restoreClickReady = 'true';
      overlay.addEventListener('click', function(event) {
        if (!overlay.classList.contains('media-minimized')) return;
        if (event.target.closest('button')) return;
        if (overlay.dataset.justDragged === '1') {
          overlay.dataset.justDragged = '0';
          return;
        }
        minimizeMediaOverlay(overlay.id);
      });
    }

    handle.addEventListener('pointerdown', function(event) {
      if (event.target.closest('button') ||
          (!overlay.classList.contains('media-floating') && !overlay.classList.contains('media-minimized'))) return;
      var rect = overlay.getBoundingClientRect();
      var isAbsolute = window.getComputedStyle(overlay).position === 'absolute' && overlay.offsetParent;
      var parentRect = isAbsolute ? overlay.offsetParent.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      var startX = event.clientX;
      var startY = event.clientY;
      var offsetX = event.clientX - rect.left;
      var offsetY = event.clientY - rect.top;
      var moved = false;
      overlay.classList.add('media-dragging');
      overlay.style.setProperty('--media-left', (rect.left - parentRect.left) + 'px');
      overlay.style.setProperty('--media-top', (rect.top - parentRect.top) + 'px');
      overlay.style.setProperty('--media-right', 'auto');
      try { handle.setPointerCapture(event.pointerId); } catch (_) {}
      function move(moveEvent) {
        if (Math.abs(moveEvent.clientX - startX) > 4 || Math.abs(moveEvent.clientY - startY) > 4) {
          moved = true;
        }
        var maxLeft = Math.max(8, parentRect.width - overlay.offsetWidth - 8);
        var minTop = isAbsolute ? 8 : Math.min(58, Math.max(8, parentRect.height - overlay.offsetHeight - 8));
        var maxTop = Math.max(minTop, parentRect.height - overlay.offsetHeight - (isAbsolute ? 64 : 12));
        overlay.style.setProperty('--media-left', Math.max(8, Math.min(maxLeft, moveEvent.clientX - parentRect.left - offsetX)) + 'px');
        overlay.style.setProperty('--media-top', Math.max(minTop, Math.min(maxTop, moveEvent.clientY - parentRect.top - offsetY)) + 'px');
      }
      function end() {
        overlay.classList.remove('media-dragging');
        if (moved) {
          overlay.dataset.justDragged = '1';
          setTimeout(function() { overlay.dataset.justDragged = '0'; }, 80);
        }
        _clampMediaOverlayToViewport(overlay);
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', end);
        handle.removeEventListener('pointercancel', end);
      }
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    });
  });

  if (!window._mediaOverlayResizeBound) {
    window._mediaOverlayResizeBound = true;
    window.addEventListener('resize', function() {
      document.querySelectorAll('[data-media-window]').forEach(_clampMediaOverlayToViewport);
    });
  }
}

function _ssShowFsControls() {
  var header = document.getElementById('screen-share-header');
  if (header) {
    header.style.opacity = '1';
    header.style.pointerEvents = 'auto';
  }
  if (_ssFsTimer) {
    clearTimeout(_ssFsTimer);
    _ssFsTimer = null;
  }
  if (document.fullscreenElement) {
    _ssFsTimer = setTimeout(function() {
      if (document.fullscreenElement && header) {
        header.style.opacity = '0';
        header.style.pointerEvents = 'none';
      }
    }, 3000);
  }
}

var _ssFsHandlersSetup = false;
function _initScreenShareFullscreenHandlers() {
  if (_ssFsHandlersSetup) return;
  _ssFsHandlersSetup = true;

  var overlay = document.getElementById('screen-share-overlay');
  if (!overlay) return;

  overlay.addEventListener('mousemove', function() {
    if (document.fullscreenElement) {
      _ssShowFsControls();
    }
  }, { passive: true });

  overlay.addEventListener('touchstart', function() {
    if (document.fullscreenElement) {
      _ssShowFsControls();
    }
  }, { passive: true });

  document.addEventListener('fullscreenchange', function() {
    var fsBtn = document.getElementById('btn-fullscreen-screen-share');
    var header = document.getElementById('screen-share-header');
    if (document.fullscreenElement && (document.fullscreenElement === overlay || overlay.contains(document.fullscreenElement))) {
      if (fsBtn) fsBtn.innerHTML = '⛶ Exit Fullscreen';
      _ssShowFsControls();
    } else {
      if (fsBtn) fsBtn.innerHTML = '⛶ Fullscreen';
      if (_ssFsTimer) {
        clearTimeout(_ssFsTimer);
        _ssFsTimer = null;
      }
      if (header) {
        header.style.opacity = '1';
        header.style.pointerEvents = 'auto';
      }
    }
  });
}

/* ── Toolbar button state ─────────────────────────────────────── */
function _ssUpdateBtn(active) {
  var tbBtn = document.getElementById('tb-btn-screen-share');
  if (tbBtn) {
    if (active) {
      tbBtn.title = 'Stop Screen Share';
      tbBtn.style.color = '#dc3545';
      tbBtn.classList.add('active-tool');
    } else {
      tbBtn.title = 'Screen Share';
      tbBtn.style.color = 'var(--fl-text-hi, #333)';
      tbBtn.classList.remove('active-tool');
    }
  }

  var btn = document.getElementById('btn-screen-share');
  if (btn) {
    if (active) {
      btn.classList.add('active-tool');
      btn.innerHTML = '<span class="taskbar-icon">📺</span>Sharing';
    } else {
      btn.classList.remove('active-tool');
      btn.innerHTML = '<span class="taskbar-icon">📺</span>Screen';
    }
  }
}

// Global window attachments
window.initScreenShare               = initScreenShare;
window.startScreenShare              = startScreenShare;
window.stopScreenShare               = stopScreenShare;
window.toggleScreenShare             = toggleScreenShare;
window.cleanupScreenShare            = cleanupScreenShare;
window.toggleScreenShareFullscreen   = toggleScreenShareFullscreen;
window.toggleScreenShareAudioMute    = toggleScreenShareAudioMute;
window.closeScreenShareViewer        = closeScreenShareViewer;
window.setMediaOverlayMode = setMediaOverlayMode;
window.toggleMediaOverlaySize = function(overlayId) {
  var overlay = document.getElementById(overlayId);
  if (overlay) setMediaOverlayMode(overlayId, overlay.classList.contains('media-expanded') ? 'floating' : 'expanded');
};
window.minimizeMediaOverlay = minimizeMediaOverlay;

// Auto-initialize fullscreen handlers when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function() {
    _initScreenShareFullscreenHandlers();
    _initDraggableMediaWindows();
  });
} else {
  _initScreenShareFullscreenHandlers();
  _initDraggableMediaWindows();
}

function _reclampVisibleMediaOverlays() {
  document.querySelectorAll('[data-media-window]').forEach(function(overlay) {
    if (!overlay.classList.contains('hidden')) {
      _clampMediaOverlayToViewport(overlay);
    }
  });
}
window.addEventListener('resize', _reclampVisibleMediaOverlays);
window.addEventListener('orientationchange', function() {
  setTimeout(_reclampVisibleMediaOverlays, 120);
});

