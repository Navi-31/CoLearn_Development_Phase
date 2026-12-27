/* ── voice.js – CoLearn Voice Chat ────────────────────────────
 *
 * Provides real-time microphone voice chat using WebRTC and RTDB signaling.
 * Coordinates with video-call.js so that microphone muting applies
 * uniformly across all audio senders.
 *
 * Default State:
 *   - Microphone starts OFF by default.
 *   - Entering a suite does NOT auto-request or enable the microphone.
 *   - Starting a voice call starts with microphone OFF until the user
 *     explicitly turns it ON.
 */

'use strict';

/* ── Module state ─────────────────────────────────────────────── */
let _voiceSuiteId       = null;
let _voiceUserId        = null;
let _voiceUserName      = null;
let _localStream        = null;     // MediaStream from mic
let _silentCtx          = null;     // AudioContext for silent track
let _room               = null;     // { signal, pcm, leave() } from RoomManager
let _audioElements      = {};       // { peerId: HTMLAudioElement }
let _analyserNodes      = {};       // { peerId: { analyser, source, rafId } }
let _voiceInitialised   = false;
let _voiceActive        = false;    // Whether user is in a voice call session
let _voiceMuted         = true;     // Microphone starts OFF (muted) by default
let _voiceCallState     = 'idle';   // 'idle' | 'ringing-out' | 'ringing-in' | 'active'
let _voiceCallId        = null;
let _voiceIncomingInvite = null;
let _voiceRingTimer     = null;
let _voiceRoomPromise   = null;
let _pendingAutoplay    = [];       // audio elements blocked by autoplay policy
let _autoplayUnlocked   = false;

function _genVoiceCallId() {
  return 'vc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
}

function _resolveVoicePeerName(peerId, fallbackName) {
  if (fallbackName && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fallbackName)) return fallbackName;
  if (_room && _room.signal && typeof _room.signal.getPeerName === 'function') {
    const n = _room.signal.getPeerName(peerId);
    if (n) return n;
  }
  if (window.AppState && window.AppState.currentSuite && Array.isArray(window.AppState.currentSuite.members)) {
    const m = window.AppState.currentSuite.members.find(x => x && (x.uid === peerId || x.id === peerId));
    if (m && m.name) return m.name;
  }
  return 'Suite Member';
}

function _hideIncomingVoiceBanner() {
  if (_voiceRingTimer) {
    clearTimeout(_voiceRingTimer);
    _voiceRingTimer = null;
  }
  const el = document.getElementById('voice-incoming-banner');
  if (el) el.remove();
}

function _showIncomingVoiceBanner(invite) {
  _hideIncomingVoiceBanner();
  const callerName = _resolveVoicePeerName(invite.fromUid, invite.fromName);
  const banner = document.createElement('div');
  banner.id = 'voice-incoming-banner';
  banner.style.cssText = 'position:fixed;top:64px;right:20px;z-index:2100;background:#FFFFFF;border:1.5px solid #0247AE;border-radius:12px;padding:0.85rem 1rem;box-shadow:0 12px 32px rgba(2,71,174,0.18);display:flex;align-items:center;gap:0.75rem;max-width:340px;';
  banner.innerHTML =
    '<div style="width:36px;height:36px;border-radius:50%;background:#EBF8FF;color:#0247AE;display:flex;align-items:center;justify-content:center;flex-shrink:0;">' +
      '<span class="material-symbols-outlined">call</span>' +
    '</div>' +
    '<div style="min-width:0;flex:1;">' +
      '<div style="font-size:0.82rem;font-weight:700;color:#2C2C2C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>' +
      '<div style="font-size:0.72rem;color:#587D90;">Incoming voice call</div>' +
    '</div>' +
    '<div style="display:flex;gap:0.4rem;flex-shrink:0;">' +
      '<button type="button" id="btn-voice-accept" style="padding:0.35rem 0.65rem;border-radius:9999px;border:none;background:#16A34A;color:#fff;font-size:0.75rem;font-weight:700;cursor:pointer;">Accept</button>' +
      '<button type="button" id="btn-voice-decline" style="padding:0.35rem 0.65rem;border-radius:9999px;border:1px solid #E1DFE2;background:#F8F9FA;color:#BA1A1A;font-size:0.75rem;font-weight:600;cursor:pointer;">Decline</button>' +
    '</div>';
  banner.querySelector('div:nth-child(2) > div:first-child').textContent = callerName;
  document.body.appendChild(banner);

  banner.querySelector('#btn-voice-accept').onclick = () => acceptVoiceCall();
  banner.querySelector('#btn-voice-decline').onclick = () => declineVoiceCall();

  _voiceRingTimer = setTimeout(() => {
    if (_voiceCallState === 'ringing-in') {
      _voiceCallState = 'idle';
      _voiceIncomingInvite = null;
      _hideIncomingVoiceBanner();
      if (typeof showToast === 'function') {
        showToast('main-toast', `📞 Missed voice call from ${callerName}.`, 'dark');
      }
    }
  }, 30000);
}

/* ── Public: initVoice ───────────────────────────────────────── */
/**
 * Initializes voice module credentials for the suite.
 * Joins voiceSignaling passively so incoming voice calls can be received,
 * while keeping the microphone OFF by default.
 */
function initVoice(suiteId, userId, userName) {
  if (!suiteId || !userId) {
    console.warn('[Voice] Suite ID or credentials missing — voice deferred.');
    return;
  }

  if (_voiceInitialised && _voiceSuiteId && _voiceSuiteId !== suiteId) {
    cleanupVoice();
  }

  _voiceSuiteId     = suiteId;
  _voiceUserId      = userId;
  _voiceUserName    = userName;
  _voiceInitialised = true;
  _voiceActive      = false;
  _voiceMuted       = true; // Starts OFF by default
  _voiceCallState   = 'idle';
  _voiceCallId      = null;
  _voiceIncomingInvite = null;

  window._voiceInitialised = true;
  window._voiceActive      = false;
  window._voiceMuted       = true;

  if (typeof AppState !== 'undefined') {
    AppState.micOn = false;
  }

  _showVoiceStatus('muted');
  _ensureVoiceRoom(true).catch(() => {});
  console.info(`[Voice] Initialised config for suite ${suiteId} (Microphone is OFF by default).`);
}

/* ── Public: startVoiceCall ──────────────────────────────────── */
/**
 * Starts a voice call session and notifies suite participants.
 * Connects to voice signaling with microphone OFF by default (or unmutes on click).
 */
async function startVoiceCall(targetUid) {
  if (!_voiceInitialised) {
    if (window.AppState && window.AppState.currentSuite && window.AppState.currentUser) {
      initVoice(window.AppState.currentSuite.id, window.AppState.currentUser.uid, window.AppState.currentUser.name);
    } else {
      if (typeof showToast === 'function') showToast('main-toast', '⚠️ Voice chat not ready.', 'dark');
      return;
    }
  }

  if (_voiceActive) {
    if (typeof showToast === 'function') showToast('main-toast', '📞 Voice session already active.', 'dark');
    return;
  }

  _voiceActive = true;
  _voiceMuted  = true; // Start with mic OFF
  _voiceCallId = _genVoiceCallId();
  _voiceCallState = targetUid ? 'ringing-out' : 'active';
  window._voiceActive = true;
  window._voiceMuted  = true;

  if (typeof AppState !== 'undefined') {
    AppState.activeCallState = 'voice';
    AppState.micOn = false;
  }

  const room = await _ensureVoiceRoom(false);
  if (!room) {
    _voiceActive = false;
    _voiceCallState = 'idle';
    _voiceCallId = null;
    window._voiceActive = false;
    if (typeof showToast === 'function') {
      showToast('main-toast', '⚠️ Could not connect to voice signaling.', 'dark');
    }
    return;
  }

  if (room.signal && typeof room.signal.sendCallSignal === 'function') {
    room.signal.sendCallSignal('call-invite', {
      callId: _voiceCallId,
      callType: 'voice',
    }, targetUid || null);
  }

  _showVoiceStatus('muted');

  if (typeof showToast === 'function') {
    showToast('main-toast', '📞 Voice session active (Microphone is OFF). Click Mic to unmute.', 'dark');
  }
}

async function acceptVoiceCall() {
  const invite = _voiceIncomingInvite;
  _hideIncomingVoiceBanner();
  if (!invite) return;

  _voiceIncomingInvite = null;
  _voiceCallId = invite.callId || _genVoiceCallId();
  _voiceCallState = 'active';
  _voiceActive = true;
  window._voiceActive = true;

  if (!_localStream) {
    _localStream = await MediaManager.getMicrophone();
  }
  if (_localStream) {
    _voiceMuted = false;
    window._voiceMuted = false;
    _localStream.getAudioTracks().forEach(t => { t.enabled = true; });
    if (typeof AppState !== 'undefined') AppState.micOn = true;
  } else {
    _voiceMuted = true;
    window._voiceMuted = true;
    if (typeof showToast === 'function') {
      showToast('main-toast', '🔇 Joined voice call in listen-only mode (microphone unavailable).', 'dark');
    }
  }

  if (typeof AppState !== 'undefined') {
    AppState.activeCallState = 'voice';
  }

  const room = await _ensureVoiceRoom(false);
  if (room && room.pcm && _localStream && typeof room.pcm.upgradeToActive === 'function') {
    await room.pcm.upgradeToActive(_localStream);
  }
  if (room && room.signal && typeof room.signal.sendCallSignal === 'function') {
    room.signal.sendCallSignal('call-accept', {
      callId: _voiceCallId,
      callType: 'voice',
    }, invite.fromUid || null);
  }

  _showVoiceStatus(_voiceMuted ? 'muted' : 'active');
  console.info(`[Voice] ✅ Accepted voice call ${_voiceCallId}`);
}

function declineVoiceCall() {
  const invite = _voiceIncomingInvite;
  _hideIncomingVoiceBanner();
  _voiceIncomingInvite = null;
  _voiceCallState = 'idle';

  if (invite && _room && _room.signal && typeof _room.signal.sendCallSignal === 'function') {
    _room.signal.sendCallSignal('call-reject', {
      callId: invite.callId || null,
      callType: 'voice',
    }, invite.fromUid || null);
  }
}

/* ── Public: endVoiceCall ────────────────────────────────────── */
/**
 * Ends the active voice call session.
 * Notifies peers, stops microphone tracks, leaves signaling, and restores passive listener.
 */
async function endVoiceCall() {
  console.info('[Voice] Ending voice call session...');
  const endingCallId = _voiceCallId;
  if (_room && _room.signal && typeof _room.signal.sendCallSignal === 'function' && endingCallId) {
    _room.signal.sendCallSignal('call-end', {
      callId: endingCallId,
      callType: 'voice',
    });
  }

  _voiceActive = false;
  _voiceMuted  = true;
  _voiceCallState = 'idle';
  _voiceCallId = null;
  _voiceIncomingInvite = null;
  window._voiceActive = false;
  window._voiceMuted  = true;

  if (typeof AppState !== 'undefined') {
    if (AppState.activeCallState === 'voice') {
      AppState.activeCallState = null;
    }
    AppState.micOn = false;
  }

  cleanupVoice();
  if (_voiceInitialised && _voiceSuiteId && _voiceUserId) {
    _ensureVoiceRoom(true).catch(() => {});
  }

  if (typeof showToast === 'function') {
    showToast('main-toast', '📞 Voice call ended.', 'dark');
  }
}

/* ── Internal: Ensure voice signaling room is joined ─────────── */
async function _ensureVoiceRoom(passiveOnly) {
  if (!_voiceSuiteId || !_voiceUserId || typeof RoomManager === 'undefined') return null;
  if (_room) {
    if (_room.signal && typeof _room.signal.isAlive === 'function' && !_room.signal.isAlive()) {
      if (typeof _room.signal.ensureConnected === 'function') {
        try { await _room.signal.ensureConnected(); } catch (_) {}
      }
    }
    if (!passiveOnly && _room.pcm && typeof _room.pcm.upgradeToActive === 'function') {
      if (_localStream) {
        await _room.pcm.upgradeToActive(_localStream);
      } else {
        await _room.pcm.upgradeToActive(null);
      }
    }
    return _room;
  }
  if (_voiceRoomPromise) return _voiceRoomPromise;

  console.info(`[Voice] Joining voiceSignaling room for suite ${_voiceSuiteId} (passive=${!!passiveOnly})...`);
  _voiceRoomPromise = (async () => {
    try {
      _room = await RoomManager.join({
        roomPath:    `suites/${_voiceSuiteId}/voiceSignaling`,
        myUid:       _voiceUserId,
        myName:      _voiceUserName,
        localStream: passiveOnly ? null : _localStream,
        receiveOnly: !!passiveOnly,
        onTrack:     _handleRemoteTrack,
        onPeerLeft:  _handlePeerLeft,
        onCallSignal: _handleVoiceCallSignal,
      });

      _setupAutoplayUnlock();
      window.removeEventListener('beforeunload', cleanupVoice);
      window.addEventListener('beforeunload', cleanupVoice);
      console.info('[Voice] ✅ Joined voiceSignaling room.');
      return _room;
    } catch (e) {
      console.warn('[Voice] Failed to join voice room:', e.message);
      return null;
    } finally {
      _voiceRoomPromise = null;
    }
  })();
  return _voiceRoomPromise;
}

function _handleVoiceCallSignal(type, msg) {
  if (!msg || !msg.fromUid || msg.fromUid === _voiceUserId) return;
  if (msg.callType && msg.callType !== 'voice') return;
  const peerName = _resolveVoicePeerName(msg.fromUid, msg.fromName);

  if (type === 'call-invite') {
    if (_voiceActive || _voiceCallState === 'active' || _voiceCallState === 'ringing-out') {
      if (msg.targetUid && _room && _room.signal) {
        _room.signal.sendCallSignal('call-busy', { callId: msg.callId, callType: 'voice' }, msg.fromUid);
      }
      return;
    }
    if (_voiceCallState === 'ringing-in') return;
    _voiceCallState = 'ringing-in';
    _voiceIncomingInvite = msg;
    _showIncomingVoiceBanner(msg);
  } else if (type === 'call-accept') {
    if (_voiceCallState === 'ringing-out') _voiceCallState = 'active';
    if (typeof showToast === 'function') {
      showToast('main-toast', `📞 ${peerName} joined the voice call.`, 'green');
    }
  } else if (type === 'call-reject') {
    if (_voiceCallState === 'ringing-out' && (!msg.callId || msg.callId === _voiceCallId)) {
      if (typeof showToast === 'function') {
        showToast('main-toast', `📞 ${peerName} declined the voice call.`, 'dark');
      }
      endVoiceCall();
    }
  } else if (type === 'call-busy') {
    if (_voiceCallState === 'ringing-out') {
      if (typeof showToast === 'function') {
        showToast('main-toast', `📞 ${peerName} is on another call.`, 'dark');
      }
      endVoiceCall();
    }
  } else if (type === 'call-unavailable') {
    if (_voiceCallState === 'ringing-out') {
      if (typeof showToast === 'function') {
        showToast('main-toast', `📞 ${peerName} is currently unavailable.`, 'dark');
      }
      endVoiceCall();
    }
  } else if (type === 'call-end') {
    if (_voiceCallState === 'ringing-in' && _voiceIncomingInvite && _voiceIncomingInvite.fromUid === msg.fromUid) {
      _voiceCallState = 'idle';
      _voiceIncomingInvite = null;
      _hideIncomingVoiceBanner();
      if (typeof showToast === 'function') {
        showToast('main-toast', `📞 Missed voice call from ${peerName}.`, 'dark');
      }
      return;
    }
    _handlePeerLeft(msg.fromUid);
  }
}

/* ── Public: setVoiceMute ────────────────────────────────────── */
/**
 * Sets the microphone mute state.
 * When muted: track.enabled = false.
 * When unmuted: track.enabled = true.
 */
function setVoiceMute(muted) {
  _voiceMuted = muted;
  window._voiceMuted = muted;

  if (_localStream) {
    _localStream.getAudioTracks().forEach(t => {
      t.enabled = !muted;
    });
  }

  if (typeof _vcLocalStream !== 'undefined' && _vcLocalStream) {
    _vcLocalStream.getAudioTracks().forEach(t => {
      t.enabled = !muted;
    });
  }

  if (typeof AppState !== 'undefined') {
    AppState.micOn = !muted;
  }

  _showVoiceStatus(muted ? 'muted' : 'active');
  console.info(`[Voice] Microphone ${muted ? 'MUTED (OFF)' : 'UNMUTED (ON)'} (track.enabled=${!muted})`);
}

/* ── Public: toggleMic ────────────────────────────────────────── */
/**
 * Toggles the microphone ON or OFF upon explicit user interaction.
 */
async function toggleMic() {
  // If in video call, delegate to video call's mic control
  if (typeof _vcInCall !== 'undefined' && _vcInCall) {
    if (typeof toggleVideoMic === 'function') {
      return toggleVideoMic();
    }
  }

  // If currently muted (OFF), user wants to turn it ON
  if (_voiceMuted) {
    // Acquire microphone stream if not yet acquired
    let attachToExistingRoom = false;
    if (!_localStream) {
      console.info('[Voice] Requesting microphone access on user click...');
      _localStream = await MediaManager.getMicrophone();

      if (!_localStream) {
        _voiceMuted = true;
        window._voiceMuted = true;
        if (typeof AppState !== 'undefined') AppState.micOn = false;
        _showVoiceStatus('denied');
        return;
      }
      attachToExistingRoom = true;
    }

    _voiceMuted  = false;
    _voiceActive = true;
    window._voiceMuted  = false;
    window._voiceActive = true;

    _localStream.getAudioTracks().forEach(t => { t.enabled = true; });

    if (typeof _vcLocalStream !== 'undefined' && _vcLocalStream) {
      _vcLocalStream.getAudioTracks().forEach(t => { t.enabled = true; });
    }

    if (typeof AppState !== 'undefined') {
      AppState.micOn = true;
      if (!AppState.activeCallState) AppState.activeCallState = 'voice';
    }

    if (_room) {
      // A passive or muted voice session may have joined with no sender tracks.
      // Upgrade to active sender mode and attach the microphone track now.
      if (attachToExistingRoom && _room.pcm && typeof _room.pcm.upgradeToActive === 'function') {
        await _room.pcm.upgradeToActive(_localStream);
      } else if (attachToExistingRoom && _room.pcm && typeof _room.pcm.addLocalStream === 'function') {
        await _room.pcm.addLocalStream(_localStream);
      }
    } else {
      await _ensureVoiceRoom(false);
    }
    if (_room && _room.signal && typeof _room.signal.sendCallSignal === 'function') {
      _room.signal.sendCallSignal('call-media-state', { callType: 'voice', micMuted: false });
    }

    _showVoiceStatus('active');
    console.info('[Voice] ✅ Microphone turned ON.');
  } else {
    // Currently ON -> Turn it OFF
    setVoiceMute(true);
    if (_room && _room.signal && typeof _room.signal.sendCallSignal === 'function') {
      _room.signal.sendCallSignal('call-media-state', { callType: 'voice', micMuted: true });
    }
    console.info('[Voice] ✅ Microphone turned OFF.');
  }
}

/* ── Public: cleanupVoice ────────────────────────────────────── */
/**
 * Stops all microphone tracks, leaves signaling, and resets voice module.
 */
function cleanupVoice() {
  _voiceActive = false;
  _voiceMuted  = true;
  _voiceCallState = 'idle';
  _voiceCallId = null;
  _voiceIncomingInvite = null;
  _hideIncomingVoiceBanner();
  window._voiceActive = false;
  window._voiceMuted  = true;

  console.info('[Voice] Cleaning up voice session...');

  if (_room) {
    const roomToClose = _room;
    _room = null;
    try {
      if (roomToClose.pcm && typeof roomToClose.pcm.clearLocalTracks === 'function') {
        roomToClose.pcm.clearLocalTracks().catch(() => {});
      }
      roomToClose.leave().catch(() => {});
    } catch (_) {}
  }

  Object.values(_analyserNodes).forEach(({ source, analyser, rafId }) => {
    try { cancelAnimationFrame(rafId); } catch (_) {}
    try { source.disconnect(); } catch (_) {}
    try { analyser.disconnect(); } catch (_) {}
  });
  _analyserNodes = {};

  Object.entries(_audioElements).forEach(([, el]) => {
    try { el.pause(); el.srcObject = null; el.remove(); } catch (_) {}
  });
  _audioElements = {};

  if (_localStream) {
    MediaManager.stopStream(_localStream);
    _localStream = null;
  }

  if (_silentCtx) {
    try { _silentCtx.close(); } catch (_) {}
    _silentCtx = null;
  }

  _pendingAutoplay = [];
  _autoplayUnlocked = false;

  if (typeof AppState !== 'undefined') {
    AppState.micOn = false;
  }

  _showVoiceStatus('muted');
  window.removeEventListener('beforeunload', cleanupVoice);
  console.info('[Voice] ✅ Voice cleanup complete.');
}

/* ── Remote track handler ────────────────────────────────────── */
function _handleRemoteTrack(peerId, stream) {
  console.info(`[Voice] Remote audio track received from ${peerId.slice(0,6)}`);

  let audio = _audioElements[peerId];
  if (!audio) {
    audio = document.createElement('audio');
    audio.id        = `voice-audio-${_vcSafeId(peerId)}`;
    audio.autoplay  = true;
    audio.controls  = false;
    audio.style.display = 'none';
    document.body.appendChild(audio);
    _audioElements[peerId] = audio;
  }

  if (audio.srcObject !== stream) {
    audio.srcObject = stream;
  }

  const playPromise = audio.play();
  if (playPromise !== undefined) {
    playPromise.catch(err => {
      if (err.name === 'NotAllowedError') {
        console.warn(`[Voice] Autoplay blocked for ${peerId.slice(0,6)} — queued for unlock`);
        _pendingAutoplay.push(audio);
        _showAutoplayPrompt();
      }
    });
  }

  _setupSpeakingDetection(peerId, stream);
}

/* ── Peer left handler ───────────────────────────────────────── */
function _handlePeerLeft(peerId) {
  const audio = _audioElements[peerId];
  if (audio) {
    try { audio.pause(); audio.srcObject = null; audio.remove(); } catch (_) {}
    delete _audioElements[peerId];
  }

  const analyserData = _analyserNodes[peerId];
  if (analyserData) {
    cancelAnimationFrame(analyserData.rafId);
    try { analyserData.source.disconnect(); } catch (_) {}
    try { analyserData.analyser.disconnect(); } catch (_) {}
    delete _analyserNodes[peerId];
  }

  _setSpeakingIndicator(peerId, false);
}

/* ── Speaking detection ──────────────────────────────────────── */
function _setupSpeakingDetection(peerId, stream) {
  if (_analyserNodes[peerId]) {
    cancelAnimationFrame(_analyserNodes[peerId].rafId);
    try { _analyserNodes[peerId].source.disconnect(); } catch (_) {}
  }

  try {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;

    const source = audioCtx.createMediaStreamSource(stream);
    source.connect(analyser);

    const data = new Uint8Array(analyser.frequencyBinCount);
    let isSpeaking = false;

    function check() {
      analyser.getByteFrequencyData(data);
      const avg = data.reduce((s, v) => s + v, 0) / data.length;
      const nowSpeaking = avg > 14;

      if (nowSpeaking !== isSpeaking) {
        isSpeaking = nowSpeaking;
        _setSpeakingIndicator(peerId, isSpeaking);
      }

      _analyserNodes[peerId] = { ...(_analyserNodes[peerId] || {}), rafId: requestAnimationFrame(check) };
    }

    const rafId = requestAnimationFrame(check);
    _analyserNodes[peerId] = { source, analyser, rafId };
  } catch (e) {
    console.warn(`[Voice] Speaking detection failed for ${peerId.slice(0,6)}:`, e.message);
  }
}

function _setSpeakingIndicator(peerId, isSpeaking) {
  try {
    const card = document.querySelector(`.member-card[data-uid="${CSS.escape(peerId)}"]`);
    if (card) {
      if (isSpeaking) {
        card.style.borderColor = '#28a745';
        card.style.boxShadow   = '0 0 0 2px rgba(40,167,69,0.35)';
      } else {
        card.style.borderColor = '';
        card.style.boxShadow   = '';
      }
    }
  } catch (_) {}
}

/* ── Voice status in toolbar button ──────────────────────────── */
function _showVoiceStatus(state) {
  const tbMic = document.getElementById('tb-btn-mic');
  const callMic = document.getElementById('vc-btn-mic');
  const btn = document.getElementById('btn-mic');

  if (tbMic) {
    if (state === 'active') {
      tbMic.classList.remove('muted');
      tbMic.classList.add('active-tool');
      tbMic.style.color = '#2563eb';
      tbMic.title = 'Turn Microphone OFF (Mute)';
    } else if (state === 'denied' || state === 'unavailable') {
      tbMic.classList.add('muted');
      tbMic.classList.remove('active-tool');
      tbMic.style.color = '#dc3545';
      tbMic.title = 'Microphone Permission Denied';
    } else { // muted or idle (OFF)
      tbMic.classList.add('muted');
      tbMic.classList.remove('active-tool');
      tbMic.style.color = '#dc3545';
      tbMic.title = 'Turn Microphone ON (Unmute)';
    }
  }

  if (callMic) {
    const isOn = state === 'active';
    callMic.classList.toggle('muted', !isOn);
    callMic.title = isOn ? 'Mute microphone' : 'Unmute microphone';
    callMic.innerHTML = isOn
      ? '<span class="material-symbols-outlined text-base text-[#0247AE]">mic</span><span>Mic On</span>'
      : '<span class="material-symbols-outlined text-base text-[#BA1A1A]">mic_off</span><span>Mic Off</span>';
  }

  const voiceBarMuteBtn = document.getElementById('voice-bar-mute-btn');
  if (voiceBarMuteBtn) {
    const isOn = state === 'active';
    voiceBarMuteBtn.innerHTML = isOn
      ? '<span class="material-symbols-outlined text-sm mr-1.5">mic</span><span id="voice-bar-mute-label">Mute</span>'
      : '<span class="material-symbols-outlined text-sm mr-1.5">mic_off</span><span id="voice-bar-mute-label">Unmute</span>';
    voiceBarMuteBtn.classList.toggle('bg-[#FFFFFF]/35', !isOn);
  }

  if (btn) {
    if (state === 'active') {
      btn.classList.remove('muted');
      btn.innerHTML = '<span class="taskbar-icon">🎤</span>Mic ON';
    } else {
      btn.classList.add('muted');
      btn.innerHTML = '<span class="taskbar-icon">🔇</span>Mic OFF';
    }
  }
}

/* ── Autoplay unlock ─────────────────────────────────────────── */
function _setupAutoplayUnlock() {
  const unlock = () => {
    if (_autoplayUnlocked) return;
    _autoplayUnlocked = true;
    _pendingAutoplay.forEach(audio => {
      audio.play().catch(() => {});
    });
    _pendingAutoplay = [];
    document.removeEventListener('click', unlock);
    document.removeEventListener('keydown', unlock);
    document.removeEventListener('touchstart', unlock);
  };

  document.addEventListener('click',      unlock, { once: true });
  document.addEventListener('keydown',    unlock, { once: true });
  document.addEventListener('touchstart', unlock, { once: true });
}

function _showAutoplayPrompt() {
  if (typeof showToast === 'function') {
    showToast('main-toast', '🔊 Click anywhere to enable audio', 'dark');
  }
}

function _vcSafeId(id) {
  return (id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Global window attachments
window.initVoice         = initVoice;
window.startVoiceCall    = startVoiceCall;
window.acceptVoiceCall   = acceptVoiceCall;
window.declineVoiceCall  = declineVoiceCall;
window.endVoiceCall      = endVoiceCall;
window.setVoiceMute      = setVoiceMute;
window.toggleMic         = toggleMic;
window.voiceToggleMic    = toggleMic;
window.cleanupVoice      = cleanupVoice;
window.leaveVoiceSession = endVoiceCall;
window.stopVoice         = endVoiceCall;
