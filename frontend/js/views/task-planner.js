/* ── Task Planner View Controller ────────────────────────────────
 * Standalone collaborative Task Planner workspace (1 Planner = 1 Project).
 * Integrates with CoLearn's existing Voice, Video, Screen Share, Whiteboard,
 * Chat, and Notification systems.
 */
'use strict';

let _tpData = null;          // { project, members, tasks, activity, joinRequests, dashboard, memberStats, weeklyLeaderboard, contribution }
let _tpEventSource = null;
let _tpReminderTimer = null;
let _tpActiveTaskId = null;
let _tpCalMode = 'month';    // 'month' | 'week'
let _tpCalCursor = new Date();
let _tpPendingReopenAction = null;

function _tpEsc(str) {
  if (typeof escapeHtml === 'function') return escapeHtml(str);
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _tpIsLeader() {
  return !!(_tpData && _tpData.project && AppState.currentUser && _tpData.project.leaderUid === AppState.currentUser.uid);
}

function _tpIsDone() {
  return !!(_tpData && _tpData.project && _tpData.project.status === 'done');
}

function _tpMemberById(uid) {
  if (!_tpData || !Array.isArray(_tpData.members)) return null;
  return _tpData.members.find(m => m.uid === uid) || null;
}

/* ── Lifecycle: Enter / Leave ─────────────────────────────────── */
async function initTaskPlannerView() {
  const projId = AppState.currentProject && AppState.currentProject.id;
  if (!projId || !AppState.currentUser) {
    navigate('view-dashboard');
    return;
  }

  // Initialize CoLearn's existing notification system
  if (typeof initNotifications === 'function') {
    initNotifications(AppState.currentUser.uid);
  }

  await refreshTaskPlannerData();
  _connectTaskPlannerSSE(projId);

  // Initialize CoLearn's real-time communication modules scoped to this project
  const u = AppState.currentUser;
  const projectSuiteShim = {
    id: projId,
    name: (_tpData && _tpData.project) ? _tpData.project.name : 'Task Planner',
    ownerUid: (_tpData && _tpData.project) ? _tpData.project.leaderUid : u.uid,
    hostUid: (_tpData && _tpData.project) ? _tpData.project.leaderUid : u.uid,
    memberUids: (_tpData && _tpData.project) ? _tpData.project.memberUids : [u.uid],
    members: (_tpData && _tpData.members) ? _tpData.members : [],
    inviteCode: (_tpData && _tpData.project) ? _tpData.project.inviteCode : '',
    isTaskPlanner: true,
  };
  AppState.currentSuite = projectSuiteShim;

  // Mount shared Study Suite overlays (Video Call & Group Chat) into Task Planner workspace
  const vcOverlay = document.getElementById('video-call-overlay');
  const tpMainWrap = document.getElementById('tp-main-wrap');
  if (vcOverlay && tpMainWrap && vcOverlay.parentElement !== tpMainWrap) {
    tpMainWrap.appendChild(vcOverlay);
  }
  const chatPanel = document.getElementById('chat-panel');
  const tpBodyWrap = document.getElementById('tp-body-wrap');
  if (chatPanel && tpBodyWrap && chatPanel.parentElement !== tpBodyWrap) {
    tpBodyWrap.appendChild(chatPanel);
  }

  if (typeof initVoice === 'function')       initVoice(projId, u.uid, u.name);
  if (typeof initVideoCall === 'function')   initVideoCall(projId, u.uid, u.name);
  if (typeof initScreenShare === 'function') initScreenShare(projId, u.uid, u.name);
  if (typeof initChat === 'function')        initChat(projId, u.uid, u.name);

  // Check deadline & overdue reminders on entry and every 60s
  API.checkProjectReminders(projId).catch(() => {});
  if (_tpReminderTimer) clearInterval(_tpReminderTimer);
  _tpReminderTimer = setInterval(() => {
    if (AppState.currentProject && AppState.currentProject.id === projId) {
      API.checkProjectReminders(projId).catch(() => {});
    }
  }, 60000);

  if (window._tpPendingOpenTaskId) {
    const pendingTaskId = window._tpPendingOpenTaskId;
    window._tpPendingOpenTaskId = null;
    setTaskPlannerTab('tasks');
    openTaskDetailDrawer(pendingTaskId);
  } else {
    setTaskPlannerTab(AppState.tpCurrentTab || 'dashboard');
  }
}

function cleanupTaskPlannerView() {
  if (_tpEventSource) {
    try { _tpEventSource.close(); } catch (_) {}
    _tpEventSource = null;
  }
  if (_tpReminderTimer) {
    clearInterval(_tpReminderTimer);
    _tpReminderTimer = null;
  }
  // Restore shared overlays back to #view-workspace before cleanup
  const vcOverlay = document.getElementById('video-call-overlay');
  const wsMain = document.getElementById('ws-main');
  if (vcOverlay && wsMain && vcOverlay.parentElement !== wsMain) {
    wsMain.insertBefore(vcOverlay, wsMain.querySelector('#taskbar'));
  }
  const chatPanel = document.getElementById('chat-panel');
  const wsSidebar = document.getElementById('ws-sidebar');
  if (chatPanel && wsSidebar && wsSidebar.parentElement && chatPanel.parentElement !== wsSidebar.parentElement) {
    wsSidebar.parentElement.appendChild(chatPanel);
  }

  if (typeof cleanupVoice === 'function')       cleanupVoice();
  if (typeof cleanupVideoCall === 'function')   cleanupVideoCall();
  if (typeof cleanupScreenShare === 'function') cleanupScreenShare();
  if (typeof cleanupChat === 'function')        cleanupChat();
  if (typeof cleanupWhiteboard === 'function')  cleanupWhiteboard();
  closeTaskDetailDrawer();
}

function _connectTaskPlannerSSE(projectId) {
  if (_tpEventSource) {
    try { _tpEventSource.close(); } catch (_) {}
    _tpEventSource = null;
  }
  const base = (window.CONFIG && window.CONFIG.API_BASE) || '';
  const uid  = AppState.currentUser ? AppState.currentUser.uid : '';
  const tok  = AppState.token || '';
  const url  = `${base}/api/projects/${encodeURIComponent(projectId)}/stream?uid=${encodeURIComponent(uid)}&token=${encodeURIComponent(tok)}`;

  try {
    const es = new EventSource(url);
    ['project_updated', 'tasks_updated', 'members_updated', 'join_request', 'ownership_updated'].forEach(ev => {
      es.addEventListener(ev, () => refreshTaskPlannerData());
    });
    es.addEventListener('project_deleted', () => {
      showToast('main-toast', 'This project was deleted by the Project Leader.', 'dark');
      navigate('view-dashboard');
    });
    _tpEventSource = es;
  } catch (e) {
    console.warn('[TaskPlanner] SSE connect failed:', e.message);
  }
}

async function refreshTaskPlannerData() {
  const projId = AppState.currentProject && AppState.currentProject.id;
  if (!projId) return;
  try {
    const res = await API.getProject(projId);
    if (!res || !res.success) return;
    _tpData = res;
    _renderAllTaskPlannerUI();
  } catch (err) {
    console.warn('[TaskPlanner] Refresh failed:', err.message);
  }
}

/* ── Tab Switching ────────────────────────────────────────────── */
function setTaskPlannerTab(tab) {
  AppState.tpCurrentTab = tab;
  const tabs = ['dashboard', 'tasks', 'whiteboard', 'calendar', 'weekly', 'contribution'];
  tabs.forEach(t => {
    const panel = document.getElementById(`tp-tab-${t}`);
    const btn   = document.getElementById(`tp-nav-${t}`);
    if (panel) panel.classList.toggle('hidden', t !== tab);
    if (btn) {
      btn.classList.toggle('text-[#0247AE]', t === tab);
      btn.classList.toggle('border-t-2', t === tab);
      btn.classList.toggle('border-[#0247AE]', t === tab);
      btn.classList.toggle('text-[#587D90]', t !== tab);
    }
  });

  if (tab === 'whiteboard' && _tpData && _tpData.project && typeof initWhiteboard === 'function') {
    const u = AppState.currentUser;
    const host = document.getElementById('tp-whiteboard-mount');
    const wbState = document.getElementById('ws-state-whiteboard');
    if (host && wbState && wbState.parentElement !== host) {
      host.appendChild(wbState);
      wbState.style.display = 'flex';
    }
    initWhiteboard(_tpData.project.id, u.uid, u.name);
    if (typeof resizeWhiteboardCanvas === 'function') {
      requestAnimationFrame(resizeWhiteboardCanvas);
    }
  } else {
    // Restore ws-state-whiteboard back to ws-main if leaving whiteboard tab
    const wbState = document.getElementById('ws-state-whiteboard');
    const wsMain  = document.getElementById('ws-main');
    if (wbState && wsMain && wbState.parentElement && wbState.parentElement.id === 'tp-whiteboard-mount') {
      wsMain.insertBefore(wbState, wsMain.querySelector('#taskbar'));
      wbState.style.display = 'none';
    }
  }
}

function toggleTaskPlannerChat() {
  if (typeof toggleChat === 'function') {
    toggleChat();
  }
}

/* ── Master Render ────────────────────────────────────────────── */
function _renderAllTaskPlannerUI() {
  if (!_tpData || !_tpData.project) return;
  _renderTopBarAndBanners();
  _renderRightSidebar();
  _renderDashboardTab();
  _renderKanbanTab();
  _renderCalendarTab();
  _renderWeeklyTab();
  _renderContributionTab();
  if (_tpActiveTaskId) {
    const stillExists = _tpData.tasks.find(t => t.id === _tpActiveTaskId);
    if (stillExists) _renderTaskDetailDrawer(stillExists);
    else closeTaskDetailDrawer();
  }
  if (AppState.currentSuite && AppState.currentSuite.isTaskPlanner && _tpData.project) {
    AppState.currentSuite.inviteCode = _tpData.project.inviteCode || AppState.currentSuite.inviteCode;
    AppState.currentSuite.ownerUid = _tpData.project.leaderUid;
    AppState.currentSuite.hostUid = _tpData.project.leaderUid;
    AppState.currentSuite.memberUids = _tpData.project.memberUids || [];
    AppState.currentSuite.members = _tpData.members || [];
  }
}

function _renderTopBarAndBanners() {
  const p = _tpData.project;
  const isLeader = _tpIsLeader();
  const isDone = _tpIsDone();

  const titleEl = document.getElementById('tp-top-title');
  if (titleEl) titleEl.textContent = p.name;

  const statusEl = document.getElementById('tp-top-status');
  if (statusEl) {
    statusEl.className = isDone
      ? 'px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#EBF8EE] text-[#16A34A] border border-[#A7F3D0]'
      : 'px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#EBF8FF] text-[#0247AE] border border-[#BEE3F8]';
    statusEl.textContent = isDone ? '● Done' : '● In Progress';
  }

  const dlEl = document.getElementById('tp-top-deadline');
  if (dlEl) {
    if (p.deadline) {
      dlEl.classList.remove('hidden');
      dlEl.textContent = `Due ${new Date(p.deadline).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
    } else {
      dlEl.classList.add('hidden');
    }
  }

  const settingsBtn = document.getElementById('tp-settings-btn');
  if (settingsBtn) settingsBtn.classList.toggle('hidden', !isLeader);

  // Read-only Done banner for members
  const doneBanner = document.getElementById('tp-done-banner');
  if (doneBanner) {
    doneBanner.classList.toggle('hidden', !(isDone && !isLeader));
  }

  // Pending Ownership Transfer banner for recipient
  const transferBanner = document.getElementById('tp-transfer-banner');
  const pending = p.pendingTransfer;
  if (transferBanner) {
    if (pending && AppState.currentUser && pending.toUid === AppState.currentUser.uid) {
      transferBanner.classList.remove('hidden');
      const msgEl = document.getElementById('tp-transfer-banner-text');
      if (msgEl) {
        msgEl.innerHTML = `<strong>${_tpEsc(pending.fromName)}</strong> invited you to become the Project Leader for <strong>${_tpEsc(p.name)}</strong>. Accepting will swap your roles immediately.`;
      }
    } else {
      transferBanner.classList.add('hidden');
    }
  }
}

/* ── Right Sidebar (Call & Share + Join Requests + Teammates) ── */
function _renderRightSidebar() {
  const p = _tpData.project;
  const members = _tpData.members || [];
  const joinRequests = _tpData.joinRequests || [];
  const isLeader = _tpIsLeader();

  // Join Requests Panel (Host/Leader only)
  const jrWrap = document.getElementById('tp-join-requests-wrap');
  if (jrWrap) {
    if (isLeader && joinRequests.length > 0) {
      jrWrap.classList.remove('hidden');
      jrWrap.innerHTML = joinRequests.map(jr => `
        <div class="p-3 bg-[#EBF8FF]/60 border border-[#BEE3F8] rounded-xl space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-bold text-[#0247AE] flex items-center gap-1">
              <span class="material-symbols-outlined text-sm">person_add</span>
              Join Request
            </span>
            <span class="text-[10px] text-[#587D90]">${new Date(jr.requestedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
          <p class="text-xs text-[#2C2C2C]"><strong>${_tpEsc(jr.name)}</strong> (${_tpEsc(jr.email)}) requested to join.</p>
          <div class="flex gap-2">
            <button type="button" onclick="respondTpJoinRequest('${_tpEsc(jr.id)}', 'approve')" class="flex-1 py-1.5 rounded-lg bg-[#0247AE] text-white text-xs font-semibold hover:opacity-90 cursor-pointer">Approve</button>
            <button type="button" onclick="respondTpJoinRequest('${_tpEsc(jr.id)}', 'reject')" class="flex-1 py-1.5 rounded-lg bg-[#FEE2E2] text-[#BA1A1A] text-xs font-semibold hover:opacity-90 cursor-pointer">Reject</button>
          </div>
        </div>
      `).join('');
    } else {
      jrWrap.classList.add('hidden');
      jrWrap.innerHTML = '';
    }
  }

  // Teammates List with Color Dots
  const listEl = document.getElementById('tp-members-list');
  if (listEl) {
    listEl.innerHTML = members.map(m => {
      const initial = (m.name || '?')[0].toUpperCase();
      const removeBtn = (isLeader && !m.isLeader)
        ? `<button type="button" onclick="removeTpMember('${_tpEsc(m.uid)}', '${_tpEsc(m.name)}')" title="Remove member" class="text-[#587D90] hover:text-[#BA1A1A] p-1 rounded cursor-pointer"><span class="material-symbols-outlined text-sm">person_remove</span></button>`
        : '';
      return `
        <div class="flex items-center justify-between gap-2 p-2 rounded-lg hover:bg-[#F8F9FA] transition-colors">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${_tpEsc(m.color)}" title="Calendar color"></span>
            <div class="w-8 h-8 rounded-full bg-[#F8F9FA] border border-[#E1DFE2] flex items-center justify-center text-xs font-bold text-[#2C2C2C] shrink-0">${initial}</div>
            <div class="min-w-0">
              <div class="text-xs font-semibold text-[#2C2C2C] truncate">${_tpEsc(m.name)}</div>
              <div class="text-[11px] font-medium ${m.isLeader ? 'text-[#0247AE]' : 'text-[#587D90]'}">${m.isLeader ? 'Leader' : 'Member'}</div>
            </div>
          </div>
          ${removeBtn}
        </div>`;
    }).join('');
  }
}

/* ── Tab 1: Dashboard ─────────────────────────────────────────── */
function _renderDashboardTab() {
  const p = _tpData.project;
  const d = _tpData.dashboard;
  const memberStats = _tpData.memberStats || [];
  const leader = _tpMemberById(p.leaderUid);

  const el = document.getElementById('tp-tab-dashboard');
  if (!el) return;

  el.innerHTML = `
    <div class="max-w-6xl mx-auto space-y-6">
      <!-- Project Header Card -->
      <div class="bg-white border border-[#E1DFE2] rounded-xl p-6 shadow-[0_1px_3px_rgba(45,67,88,0.04)]">
        <div class="flex flex-wrap items-start justify-between gap-4">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-3 flex-wrap">
              <h1 class="text-2xl font-extrabold text-[#2C2C2C]">${_tpEsc(p.name)}</h1>
              <span class="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#FEF3C7] text-[#B45309] border border-[#FDE68A]">
                Project Leader: ${_tpEsc(leader ? leader.name : 'Leader')}
              </span>
            </div>
            <p class="text-sm text-[#587D90] mt-2">${_tpEsc(p.description || 'Collaborative Task Planner workspace.')}</p>
          </div>
          <div class="text-right shrink-0">
            <div class="text-xs text-[#587D90] font-medium">Overall Completion</div>
            <div class="text-3xl font-extrabold text-[#0247AE]">${d.overallPct}%</div>
          </div>
        </div>
        <div class="mt-5">
          <div class="flex items-center justify-between text-xs text-[#587D90] mb-1.5">
            <span>Milestone Progress (${d.completedTasks} of ${d.totalTasks} tasks completed)</span>
            <span class="font-semibold text-[#0247AE]">${d.overallPct}%</span>
          </div>
          <div class="w-full h-2.5 bg-[#F8F9FA] border border-[#E1DFE2] rounded-full overflow-hidden">
            <div class="h-full bg-[#0247AE] rounded-full transition-all duration-300" style="width:${d.overallPct}%"></div>
          </div>
        </div>
      </div>

      <!-- 5 Summary Stat Cards -->
      <div class="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="text-xs font-medium text-[#587D90]">Total Tasks</div>
          <div class="text-2xl font-extrabold text-[#2C2C2C] mt-2">${d.totalTasks}</div>
        </div>
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium text-[#587D90]">Completed</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#EBF8FF] text-[#0247AE]">${d.overallPct}%</span>
          </div>
          <div class="text-2xl font-extrabold text-[#0247AE] mt-2">${d.completedTasks}</div>
        </div>
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium text-[#587D90]">In Progress</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#EBF8FF] text-[#0247AE]">Active</span>
          </div>
          <div class="text-2xl font-extrabold text-[#0247AE] mt-2">${d.inProgressTasks}</div>
        </div>
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium text-[#587D90]">Submitted for Review</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#F8F9FA] text-[#587D90] border border-[#E1DFE2]">Peer</span>
          </div>
          <div class="text-2xl font-extrabold text-[#0247AE] mt-2">${d.inReviewTasks}</div>
        </div>
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium text-[#587D90]">Overdue</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#FEE2E2] text-[#BA1A1A]">Action</span>
          </div>
          <div class="text-2xl font-extrabold text-[#BA1A1A] mt-2">${d.overdueTasks}</div>
        </div>
      </div>

      <!-- Teammates Contribution & Progress -->
      <div class="bg-white border border-[#E1DFE2] rounded-xl p-6">
        <div class="flex items-center justify-between mb-4">
          <div>
            <h2 class="text-base font-bold text-[#2C2C2C]">Teammates Contribution & Progress</h2>
            <p class="text-xs text-[#587D90]">Individual task allocation, completion rates, and overdue status across the team.</p>
          </div>
          <span class="text-xs font-semibold text-[#587D90]">${memberStats.length} Active Member(s)</span>
        </div>
        <div class="divide-y divide-[#E1DFE2]">
          ${memberStats.map(m => `
            <div class="py-3.5 flex flex-wrap items-center justify-between gap-4">
              <div class="flex items-center gap-3 min-w-[200px]">
                <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${_tpEsc(m.color)}"></span>
                <div class="w-9 h-9 rounded-full bg-[#F8F9FA] border border-[#E1DFE2] flex items-center justify-center text-xs font-bold text-[#2C2C2C]">${(m.name || '?')[0].toUpperCase()}</div>
                <div>
                  <div class="text-sm font-semibold text-[#2C2C2C]">${_tpEsc(m.name)}</div>
                  <div class="text-xs text-[#587D90]">${m.isLeader ? 'Project Leader' : 'Member'}</div>
                </div>
              </div>
              <div class="flex items-center gap-6 text-center text-xs">
                <div><div class="text-[#587D90]">Assigned</div><div class="font-bold text-sm text-[#2C2C2C]">${m.assigned}</div></div>
                <div><div class="text-[#587D90]">Completed</div><div class="font-bold text-sm text-[#0247AE]">${m.completed}</div></div>
                <div><div class="text-[#587D90]">In Prog.</div><div class="font-bold text-sm text-[#0247AE]">${m.inProgress}</div></div>
                <div><div class="text-[#587D90]">Pending</div><div class="font-bold text-sm text-[#2C2C2C]">${m.pending}</div></div>
                <div><div class="text-[#587D90]">Overdue</div><div class="font-bold text-sm ${m.overdue > 0 ? 'text-[#BA1A1A]' : 'text-[#2C2C2C]'}">${m.overdue}</div></div>
              </div>
              <div class="flex items-center gap-3 w-44">
                <div class="flex-1 h-2 bg-[#F8F9FA] border border-[#E1DFE2] rounded-full overflow-hidden">
                  <div class="h-full bg-[#0247AE] rounded-full" style="width:${m.completionPct}%"></div>
                </div>
                <span class="text-xs font-bold text-[#2C2C2C] w-9 text-right">${m.completionPct}%</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>

      <!-- Recent Project Activity History -->
      <div class="bg-white border border-[#E1DFE2] rounded-xl p-6">
        <div class="flex items-center justify-between mb-3">
          <div>
            <h2 class="text-base font-bold text-[#2C2C2C]">Project Activity History</h2>
            <p class="text-xs text-[#587D90]">Persistent log of project updates, task assignments, status changes, and completions.</p>
          </div>
          <span class="text-xs font-semibold text-[#587D90]">${(_tpData.activity || []).length} event(s)</span>
        </div>
        <div class="divide-y divide-[#E1DFE2] max-h-72 overflow-y-auto">
          ${(_tpData.activity || []).slice(0, 20).map(a => `
            <div class="py-2.5 flex items-center justify-between gap-4 text-xs">
              <span class="text-[#2C2C2C]">${_tpEsc(a.message)}</span>
              <span class="text-[11px] text-[#587D90] shrink-0">${new Date(a.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
            </div>
          `).join('') || '<div class="py-4 text-xs text-[#587D90] text-center">No activity recorded yet.</div>'}
        </div>
      </div>
    </div>`;
}

/* ── Tab 2: Kanban Board ──────────────────────────────────────── */
function _renderKanbanTab() {
  const el = document.getElementById('tp-tab-tasks');
  if (!el) return;

  const members = _tpData.members || [];
  const tasks = _tpData.tasks || [];
  const filterAssignee = document.getElementById('tp-filter-assignee')?.value || 'all';
  const filterPriority = document.getElementById('tp-filter-priority')?.value || 'all';
  const filterDiff     = document.getElementById('tp-filter-diff')?.value || 'all';
  const filterOverdue  = document.getElementById('tp-filter-overdue')?.checked || false;
  const searchVal      = (document.getElementById('tp-filter-search')?.value || '').trim().toLowerCase();

  const filtered = tasks.filter(t => {
    if (filterAssignee !== 'all' && !(t.assigneeUids || []).includes(filterAssignee)) return false;
    if (filterPriority !== 'all' && t.priority !== filterPriority) return false;
    if (filterDiff !== 'all' && t.difficulty !== filterDiff) return false;
    if (filterOverdue && !t.isOverdue) return false;
    if (searchVal && !t.title.toLowerCase().includes(searchVal)) return false;
    return true;
  });

  const cols = [
    { key: 'todo',        label: 'To Do',                dot: '#587D90' },
    { key: 'in_progress', label: 'In Progress',          dot: '#0247AE' },
    { key: 'in_review',   label: 'Submitted for Review', dot: '#D97706' },
    { key: 'completed',   label: 'Completed',            dot: '#16A34A' },
  ];

  const priorityBadge = (pr) => {
    const map = {
      urgent: 'bg-[#FEE2E2] text-[#BA1A1A]',
      high:   'bg-[#FEF3C7] text-[#B45309]',
      medium: 'bg-[#EBF8FF] text-[#0247AE]',
      low:    'bg-[#F8F9FA] text-[#587D90] border border-[#E1DFE2]',
    };
    return `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold capitalize ${map[pr] || map.medium}">${_tpEsc(pr)}</span>`;
  };

  const diffBadge = (df) =>
    `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold capitalize bg-[#F8F9FA] text-[#587D90] border border-[#E1DFE2]">${_tpEsc(df)}</span>`;

  // Preserve filter controls if already rendered, else build shell
  if (!document.getElementById('tp-kanban-columns')) {
    el.innerHTML = `
      <div class="max-w-7xl mx-auto space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 class="text-xl font-extrabold text-[#2C2C2C]">Task Planner</h1>
            <p class="text-xs text-[#587D90]">Coordinate milestones, peer reviews, and project deliverables.</p>
          </div>
          <button type="button" onclick="openCreateTaskModal()" class="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0247AE] text-white text-xs font-semibold hover:opacity-90 cursor-pointer shadow-sm">
            <span class="material-symbols-outlined text-sm">add</span>
            <span>Add New Task</span>
          </button>
        </div>

        <div class="bg-white border border-[#E1DFE2] rounded-xl p-3 flex flex-wrap items-center gap-2.5">
          <select id="tp-filter-assignee" onchange="_renderKanbanTab()" class="text-xs border border-[#E1DFE2] rounded-lg px-2.5 py-1.5 bg-[#F8F9FA] text-[#2C2C2C]"></select>
          <select id="tp-filter-priority" onchange="_renderKanbanTab()" class="text-xs border border-[#E1DFE2] rounded-lg px-2.5 py-1.5 bg-[#F8F9FA] text-[#2C2C2C]">
            <option value="all">Priority: All</option>
            <option value="urgent">Urgent</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
          <select id="tp-filter-diff" onchange="_renderKanbanTab()" class="text-xs border border-[#E1DFE2] rounded-lg px-2.5 py-1.5 bg-[#F8F9FA] text-[#2C2C2C]">
            <option value="all">Difficulty: All</option>
            <option value="easy">Easy</option>
            <option value="medium">Medium</option>
            <option value="hard">Hard</option>
          </select>
          <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#E1DFE2] bg-[#F8F9FA] text-xs text-[#2C2C2C] cursor-pointer">
            <input type="checkbox" id="tp-filter-overdue" onchange="_renderKanbanTab()" class="rounded border-[#E1DFE2] text-[#0247AE]"/>
            <span>Overdue only</span>
          </label>
          <input id="tp-filter-search" oninput="_renderKanbanTab()" type="text" placeholder="Search tasks by title..." class="flex-1 min-w-[180px] text-xs border border-[#E1DFE2] rounded-lg px-3 py-1.5 bg-white text-[#2C2C2C]"/>
        </div>

        <div id="tp-kanban-columns" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4 items-start"></div>
      </div>`;
  }

  const selAssignee = document.getElementById('tp-filter-assignee');
  if (selAssignee) {
    const prev = selAssignee.value || 'all';
    selAssignee.innerHTML = `<option value="all">Assignee: All Members</option>` +
      members.map(m => `<option value="${_tpEsc(m.uid)}">${_tpEsc(m.name)}</option>`).join('');
    selAssignee.value = prev;
  }

  const colsWrap = document.getElementById('tp-kanban-columns');
  if (colsWrap) {
    colsWrap.innerHTML = cols.map(c => {
      const colTasks = filtered.filter(t => t.status === c.key);
      const cardsHtml = colTasks.length === 0
        ? `<div class="p-4 text-center text-xs text-[#587D90] border border-dashed border-[#E1DFE2] rounded-lg bg-white/60">No tasks</div>`
        : colTasks.map(t => {
            const assignees = (t.assigneeUids || []).map(uid => _tpMemberById(uid)).filter(Boolean);
            const isLeader = _tpIsLeader();
            const chips = assignees.length > 0
              ? assignees.map(m => `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-[#F8F9FA] border border-[#E1DFE2] text-[#2C2C2C]"><span class="w-2 h-2 rounded-full" style="background:${_tpEsc(m.color)}"></span>${_tpEsc(m.name)}</span>`).join('')
              : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-[#FEF3C7] border border-[#FDE68A] text-[#B45309] font-semibold">Unassigned</span>`;
            const assignBtn = (isLeader && !_tpIsDone())
              ? `<button type="button" onclick="event.stopPropagation(); openTpAssignModal('${_tpEsc(t.id)}')" class="ml-auto px-2 py-0.5 rounded-md border border-[#E1DFE2] bg-[#F8F9FA] hover:border-[#0247AE] text-[10px] font-semibold text-[#0247AE] cursor-pointer shrink-0">${assignees.length === 0 ? '+ Assign Member' : 'Reassign'}</button>`
              : '';
            const overduePill = t.overdueLabel
              ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEE2E2] text-[#BA1A1A]">${_tpEsc(t.overdueLabel)}</span>`
              : '';
            const dlPill = (t.startDate || t.deadline)
              ? `<div class="text-[11px] text-[#587D90] flex items-center justify-between gap-2 pt-2 border-t border-[#E1DFE2]/70">
                  <span class="inline-flex items-center gap-1"><span class="material-symbols-outlined text-xs">calendar_today</span><span>${t.deadline ? new Date(t.deadline).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'No deadline'}</span></span>
                  ${t.startDate ? `<span>Start ${new Date(t.startDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>` : ''}
                </div>`
              : '';
            return `
              <div onclick="openTaskDetailDrawer('${_tpEsc(t.id)}')" class="bg-white border border-[#E1DFE2] rounded-xl p-3.5 space-y-2.5 hover:border-[#0247AE] transition-all cursor-pointer shadow-xs">
                <div class="text-xs font-bold text-[#2C2C2C] leading-snug">${_tpEsc(t.title)}</div>
                <div class="flex flex-wrap gap-1.5">${priorityBadge(t.priority)}${diffBadge(t.difficulty)}${overduePill}</div>
                <div class="flex flex-wrap items-center gap-1.5">${chips}${assignBtn}</div>
                ${dlPill}
              </div>`;
          }).join('');

      return `
        <div class="bg-[#F8F9FA] border border-[#E1DFE2] rounded-xl p-3 space-y-3 min-h-[260px]">
          <div class="flex items-center justify-between px-1">
            <div class="flex items-center gap-2">
              <span class="w-2 h-2 rounded-full" style="background:${c.dot}"></span>
              <span class="text-xs font-bold text-[#2C2C2C]">${c.label}</span>
            </div>
            <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-white border border-[#E1DFE2] text-[#587D90]">${colTasks.length}</span>
          </div>
          <div class="space-y-2.5">${cardsHtml}</div>
        </div>`;
    }).join('');
  }
}

/* ── Tab 4: Color-Coded Calendar ──────────────────────────────── */
function _renderCalendarTab() {
  const el = document.getElementById('tp-tab-calendar');
  if (!el) return;

  const members = _tpData.members || [];
  const tasks = _tpData.tasks || [];
  const activity = _tpData.activity || [];

  // Build dateKey -> events[]
  const eventsByDate = {};
  const addEvent = (dateKey, label, color) => {
    if (!dateKey) return;
    if (!eventsByDate[dateKey]) eventsByDate[dateKey] = [];
    eventsByDate[dateKey].push({ label, color });
  };

  for (const t of tasks) {
    const firstAssignee = (t.assigneeUids || []).map(uid => _tpMemberById(uid)).find(Boolean);
    const color = firstAssignee ? firstAssignee.color : '#0247AE';
    if (t.deadline) {
      addEvent(t.deadline.slice(0, 10), `Due: ${t.title}`, '#BA1A1A');
    }
    if (t.createdAt) {
      addEvent(t.createdAt.slice(0, 10), `Created: ${t.title}`, color);
    }
  }
  for (const act of activity) {
    if (act.type === 'status_changed' || act.type === 'submitted_review' || act.type === 'task_approved') {
      const m = _tpMemberById(act.actorUid);
      addEvent(act.dateKey || (act.createdAt || '').slice(0, 10), act.taskTitle ? `${act.type === 'task_approved' ? 'Done' : 'Moved'}: ${act.taskTitle}` : act.message, m ? m.color : '#0247AE');
    }
  }

  const year = _tpCalCursor.getFullYear();
  const month = _tpCalCursor.getMonth();
  const monthLabel = _tpCalCursor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const firstDay = new Date(year, month, 1);
  const startOffset = firstDay.getDay();
  const gridStart = new Date(year, month, 1 - startOffset);
  const todayKey = new Date().toISOString().slice(0, 10);

  const cells = [];
  const totalCells = _tpCalMode === 'week' ? 7 : 35;
  const start = _tpCalMode === 'week'
    ? new Date(_tpCalCursor.getFullYear(), _tpCalCursor.getMonth(), _tpCalCursor.getDate() - _tpCalCursor.getDay())
    : gridStart;

  for (let i = 0; i < totalCells; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const evs = (eventsByDate[key] || []).slice(0, 3);
    const isToday = key === todayKey;
    cells.push(`
      <div class="min-h-[96px] bg-white border border-[#E1DFE2] p-2 flex flex-col gap-1">
        <div class="flex items-center justify-between">
          <span class="text-xs font-semibold ${isToday ? 'w-6 h-6 rounded-full bg-[#0247AE] text-white flex items-center justify-center' : 'text-[#2C2C2C]'}">${d.getDate()}</span>
          ${isToday ? '<span class="text-[10px] font-bold text-[#0247AE]">Today</span>' : ''}
        </div>
        <div class="space-y-1 overflow-hidden">
          ${evs.map(ev => `
            <div class="px-1.5 py-0.5 rounded text-[10px] font-medium truncate flex items-center gap-1" style="background:${ev.color}15;color:${ev.color}">
              <span class="w-1.5 h-1.5 rounded-full shrink-0" style="background:${ev.color}"></span>
              <span class="truncate">${_tpEsc(ev.label)}</span>
            </div>
          `).join('')}
        </div>
      </div>`);
  }

  el.innerHTML = `
    <div class="max-w-6xl mx-auto space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wider text-[#587D90]">Task Planner</div>
          <h1 class="text-2xl font-extrabold text-[#2C2C2C]">Color-Coded Calendar</h1>
        </div>
        <div class="flex items-center gap-2">
          <div class="inline-flex items-center border border-[#E1DFE2] rounded-lg bg-white px-2 py-1 gap-2">
            <button type="button" onclick="shiftTpCalendar(-1)" class="p-1 text-[#587D90] hover:text-[#2C2C2C] cursor-pointer"><span class="material-symbols-outlined text-sm">chevron_left</span></button>
            <span class="text-xs font-semibold text-[#2C2C2C] min-w-[110px] text-center">${_tpEsc(monthLabel)}</span>
            <button type="button" onclick="shiftTpCalendar(1)" class="p-1 text-[#587D90] hover:text-[#2C2C2C] cursor-pointer"><span class="material-symbols-outlined text-sm">chevron_right</span></button>
          </div>
          <div class="inline-flex border border-[#E1DFE2] rounded-lg overflow-hidden bg-white">
            <button type="button" onclick="setTpCalMode('month')" class="px-3 py-1.5 text-xs font-semibold cursor-pointer ${_tpCalMode === 'month' ? 'bg-[#0247AE] text-white' : 'text-[#587D90]'}">Month</button>
            <button type="button" onclick="setTpCalMode('week')" class="px-3 py-1.5 text-xs font-semibold cursor-pointer ${_tpCalMode === 'week' ? 'bg-[#0247AE] text-white' : 'text-[#587D90]'}">Week</button>
          </div>
        </div>
      </div>

      <div class="bg-white border border-[#E1DFE2] rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <span class="text-xs font-semibold text-[#587D90]">Member Color Legend</span>
        <div class="flex flex-wrap items-center gap-4">
          ${members.map(m => `<span class="inline-flex items-center gap-1.5 text-xs font-medium text-[#2C2C2C]"><span class="w-2.5 h-2.5 rounded-full" style="background:${_tpEsc(m.color)}"></span>${_tpEsc(m.name)}</span>`).join('')}
        </div>
      </div>

      <div class="border border-[#E1DFE2] rounded-xl overflow-hidden bg-[#F8F9FA]">
        <div class="grid grid-cols-7 bg-[#F8F9FA] border-b border-[#E1DFE2] text-[11px] font-bold text-[#587D90] uppercase text-center py-2">
          <div>Sun</div><div>Mon</div><div>Tue</div><div>Wed</div><div>Thu</div><div>Fri</div><div>Sat</div>
        </div>
        <div class="grid grid-cols-7">${cells.join('')}</div>
      </div>
    </div>`;
}

function shiftTpCalendar(delta) {
  if (_tpCalMode === 'week') {
    _tpCalCursor = new Date(_tpCalCursor.getFullYear(), _tpCalCursor.getMonth(), _tpCalCursor.getDate() + delta * 7);
  } else {
    _tpCalCursor = new Date(_tpCalCursor.getFullYear(), _tpCalCursor.getMonth() + delta, 1);
  }
  _renderCalendarTab();
}

function setTpCalMode(mode) {
  _tpCalMode = mode === 'week' ? 'week' : 'month';
  _renderCalendarTab();
}

/* ── Tab 5: Weekly Achievement ────────────────────────────────── */
function _renderWeeklyTab() {
  const el = document.getElementById('tp-tab-weekly');
  if (!el) return;
  const board = _tpData.weeklyLeaderboard || [];
  const top3 = board.slice(0, 3);

  el.innerHTML = `
    <div class="max-w-6xl mx-auto space-y-6">
      <div>
        <div class="text-[11px] font-bold uppercase tracking-wider text-[#587D90]">Task Planner Workspace</div>
        <h1 class="text-2xl font-extrabold text-[#2C2C2C]">Weekly Achievement</h1>
        <p class="text-xs text-[#587D90] mt-1">Peer contribution metrics, task completion velocity, and review approvals for the active week.</p>
      </div>

      <div>
        <div class="flex items-center justify-between mb-3">
          <h2 class="text-sm font-bold text-[#2C2C2C]">Top Contributors This Week</h2>
          <span class="px-2.5 py-0.5 rounded-full text-xs bg-white border border-[#E1DFE2] text-[#587D90]">${board.length} Active Members</span>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          ${top3.map((m, idx) => `
            <div class="bg-white border border-[#E1DFE2] rounded-xl p-4 space-y-3">
              <div class="flex items-start justify-between gap-2">
                <div class="flex items-center gap-2.5">
                  <div class="w-10 h-10 rounded-full bg-[#F8F9FA] border border-[#E1DFE2] flex items-center justify-center font-bold text-sm text-[#2C2C2C]">${(m.name || '?')[0].toUpperCase()}</div>
                  <div>
                    <div class="text-sm font-bold text-[#2C2C2C] flex items-center gap-1.5">
                      <span class="w-2 h-2 rounded-full" style="background:${_tpEsc(m.color)}"></span>
                      <span>${_tpEsc(m.name)}</span>
                    </div>
                    <span class="text-[11px] px-2 py-0.5 rounded-full ${m.isLeader ? 'bg-[#FEF3C7] text-[#B45309]' : 'bg-[#F8F9FA] text-[#587D90] border border-[#E1DFE2]'}">${m.isLeader ? 'Project Leader' : 'Member'}</span>
                  </div>
                </div>
                <span class="px-2 py-0.5 rounded-full text-xs font-bold ${idx === 0 ? 'bg-[#EBF8FF] text-[#0247AE]' : 'bg-[#F8F9FA] text-[#587D90] border border-[#E1DFE2]'}">#${idx + 1}</span>
              </div>
              <div class="grid grid-cols-3 gap-2 pt-2 border-t border-[#E1DFE2] text-center">
                <div><div class="text-[11px] text-[#587D90]">Tasks</div><div class="text-lg font-extrabold text-[#2C2C2C]">${m.weeklyCompleted}</div></div>
                <div><div class="text-[11px] text-[#587D90]">On-Time</div><div class="text-lg font-extrabold text-[#2C2C2C]">${m.onTimeRate}%</div></div>
                <div><div class="text-[11px] text-[#587D90]">Approvals</div><div class="text-lg font-extrabold text-[#2C2C2C]">${m.weeklyApprovals}</div></div>
              </div>
              <div>
                <div class="flex items-center justify-between text-xs mb-1">
                  <span class="text-[#587D90]">Completion %</span>
                  <span class="font-bold text-[#0247AE]">${m.completionPct}%</span>
                </div>
                <div class="w-full h-2 bg-[#F8F9FA] border border-[#E1DFE2] rounded-full overflow-hidden">
                  <div class="h-full bg-[#0247AE] rounded-full" style="width:${m.completionPct}%"></div>
                </div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="bg-white border border-[#E1DFE2] rounded-xl overflow-hidden">
        <div class="px-5 py-4 border-b border-[#E1DFE2]">
          <h2 class="text-sm font-bold text-[#2C2C2C]">Workspace Leaderboard</h2>
          <p class="text-xs text-[#587D90]">Ranked by verified task completion and peer review approvals.</p>
        </div>
        <div class="divide-y divide-[#E1DFE2]">
          ${board.map(m => `
            <div class="px-5 py-3 flex flex-wrap items-center justify-between gap-4 text-xs">
              <div class="flex items-center gap-3 min-w-[200px]">
                <span class="font-bold text-[#0247AE] w-6">${String(m.rank).padStart(2, '0')}</span>
                <span class="w-2.5 h-2.5 rounded-full" style="background:${_tpEsc(m.color)}"></span>
                <div>
                  <div class="font-bold text-[#2C2C2C]">${_tpEsc(m.name)}</div>
                  <div class="text-[11px] text-[#587D90]">${m.isLeader ? 'Project Leader' : 'Member'}</div>
                </div>
              </div>
              <div class="text-[#2C2C2C] font-semibold">${m.completed} completed</div>
              <div class="text-[#2C2C2C] font-semibold">${m.onTimeRate}% on-time</div>
              <div class="text-[#2C2C2C] font-semibold">${m.weeklyApprovals} approvals</div>
              <div class="flex items-center gap-2 w-36">
                <div class="flex-1 h-2 bg-[#F8F9FA] border border-[#E1DFE2] rounded-full overflow-hidden">
                  <div class="h-full bg-[#0247AE] rounded-full" style="width:${m.completionPct}%"></div>
                </div>
                <span class="font-bold text-[#2C2C2C] w-8 text-right">${m.completionPct}%</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>`;
}

/* ── Tab 6: GitHub / LeetCode Contribution Heatmap ────────────── */
function _renderContributionTab() {
  const el = document.getElementById('tp-tab-contribution');
  if (!el) return;
  const c = _tpData.contribution || { totalContributions: 0, teamStreak: 0, peakDailyOutput: 0, members: [] };

  // Build 26 weeks (182 days) ending today
  const weeks = 26;
  const today = new Date();
  const endDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startDay = new Date(endDay);
  startDay.setDate(startDay.getDate() - (weeks * 7 - 1));

  const cellColor = (cnt) => {
    if (!cnt) return '#F8F9FA';
    if (cnt === 1) return '#BFDBFE';
    if (cnt === 2) return '#60A5FA';
    if (cnt === 3) return '#2563EB';
    return '#0247AE';
  };

  const renderMemberHeatmap = (m) => {
    const cols = [];
    for (let w = 0; w < weeks; w++) {
      const cells = [];
      for (let d = 0; d < 7; d++) {
        const dt = new Date(startDay);
        dt.setDate(startDay.getDate() + w * 7 + d);
        const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
        const cnt = (m.days && m.days[key]) || 0;
        cells.push(`<div title="${key}: ${cnt} contribution(s)" style="width:12px;height:12px;border-radius:3px;border:1px solid #E1DFE2;background:${cellColor(cnt)};"></div>`);
      }
      cols.push(`<div style="display:flex;flex-direction:column;gap:3px;">${cells.join('')}</div>`);
    }
    return `
      <div class="bg-white border border-[#E1DFE2] rounded-xl p-5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2.5">
            <span class="w-2.5 h-2.5 rounded-full" style="background:${_tpEsc(m.color)}"></span>
            <span class="text-sm font-bold text-[#2C2C2C]">${_tpEsc(m.name)}</span>
            <span class="text-xs text-[#587D90]">(${m.isLeader ? 'Project Leader' : 'Member'})</span>
          </div>
          <div class="flex items-center gap-2">
            <span class="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#F8F9FA] border border-[#E1DFE2] text-[#2C2C2C]">${m.totalContributions} contributions</span>
            <span class="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#FEF3C7] text-[#B45309]">${m.streak}-day active streak</span>
          </div>
        </div>
        <div class="overflow-x-auto pb-1">
          <div style="display:flex;gap:3px;">${cols.join('')}</div>
        </div>
        <div class="flex items-center justify-between text-[11px] text-[#587D90]">
          <span>Daily task completions, progress updates & peer reviews</span>
          <div class="flex items-center gap-1">
            <span>Less</span>
            <span style="width:10px;height:10px;border-radius:2px;border:1px solid #E1DFE2;background:#F8F9FA;display:inline-block;"></span>
            <span style="width:10px;height:10px;border-radius:2px;border:1px solid #E1DFE2;background:#BFDBFE;display:inline-block;"></span>
            <span style="width:10px;height:10px;border-radius:2px;border:1px solid #E1DFE2;background:#60A5FA;display:inline-block;"></span>
            <span style="width:10px;height:10px;border-radius:2px;border:1px solid #E1DFE2;background:#0247AE;display:inline-block;"></span>
            <span>More</span>
          </div>
        </div>
      </div>`;
  };

  el.innerHTML = `
    <div class="max-w-6xl mx-auto space-y-5">
      <div>
        <span class="px-2 py-0.5 rounded text-[11px] font-semibold bg-[#EBF8FF] text-[#0247AE]">Task Planner</span>
        <h1 class="text-2xl font-extrabold text-[#2C2C2C] mt-1">Contribution</h1>
        <p class="text-xs text-[#587D90]">Activity ledger tracking daily task completions, progress updates, and peer review milestones per member.</p>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="text-xs text-[#587D90]">Total Workspace Contributions</div>
          <div class="text-2xl font-extrabold text-[#2C2C2C] mt-1">${c.totalContributions}</div>
        </div>
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="text-xs text-[#587D90]">Active Team Streak</div>
          <div class="text-2xl font-extrabold text-[#2C2C2C] mt-1">${c.teamStreak} Days</div>
        </div>
        <div class="bg-white border border-[#E1DFE2] rounded-xl p-4">
          <div class="text-xs text-[#587D90]">Peak Daily Output</div>
          <div class="text-2xl font-extrabold text-[#2C2C2C] mt-1">${c.peakDailyOutput}</div>
        </div>
      </div>
      <div class="space-y-4">${c.members.map(renderMemberHeatmap).join('')}</div>
    </div>`;
}

/* ── Task Creation Modal & Detailed Task Drawer ───────────────── */
function openCreateTaskModal() {
  if (!_tpData) return;
  if (_tpIsDone()) {
    if (_tpIsLeader()) {
      openTpReopenModal(() => openCreateTaskModal());
    } else {
      showToast('main-toast', 'Project is marked Done (Read-Only).', 'dark');
    }
    return;
  }

  const members = _tpData.members || [];
  const box = document.getElementById('tp-task-assignees-list');
  if (box) {
    box.innerHTML = members.map(m => `
      <label class="flex items-center justify-between p-2.5 border border-[#E1DFE2] rounded-lg hover:bg-[#F8F9FA] cursor-pointer">
        <div class="flex items-center gap-2.5">
          <input type="checkbox" class="tp-assignee-cb rounded border-[#E1DFE2] text-[#0247AE]" value="${_tpEsc(m.uid)}"/>
          <span class="w-2.5 h-2.5 rounded-full" style="background:${_tpEsc(m.color)}"></span>
          <span class="text-xs font-semibold text-[#2C2C2C]">${_tpEsc(m.name)}</span>
        </div>
        <span class="text-[10px] font-semibold px-2 py-0.5 rounded bg-[#F8F9FA] border border-[#E1DFE2] text-[#587D90]">${m.isLeader ? 'Lead' : 'Member'}</span>
      </label>
    `).join('');
  }
  const projNameEl = document.getElementById('tp-task-project-name');
  if (projNameEl) projNameEl.textContent = _tpData.project ? _tpData.project.name : 'Task Planner';
  const titleEl = document.getElementById('tp-task-title');
  const descEl  = document.getElementById('tp-task-desc');
  const startEl = document.getElementById('tp-task-start-date');
  const dlEl    = document.getElementById('tp-task-deadline');
  const statEl  = document.getElementById('tp-task-status');
  if (titleEl) titleEl.value = '';
  if (descEl)  descEl.value = '';
  if (startEl) startEl.value = '';
  if (dlEl)    dlEl.value = '';
  if (statEl)  statEl.value = 'todo';
  openModal('modal-tp-task');
}

async function submitCreateTask() {
  if (!_tpData || !_tpData.project) return;
  const title = document.getElementById('tp-task-title')?.value.trim() || '';
  const description = document.getElementById('tp-task-desc')?.value.trim() || '';
  const priority = document.getElementById('tp-task-priority')?.value || 'medium';
  const difficulty = document.getElementById('tp-task-difficulty')?.value || 'medium';
  const status = document.getElementById('tp-task-status')?.value || 'todo';
  const startDate = document.getElementById('tp-task-start-date')?.value || null;
  const deadline = document.getElementById('tp-task-deadline')?.value || null;
  const assigneeUids = Array.from(document.querySelectorAll('.tp-assignee-cb:checked')).map(cb => cb.value);

  if (!title) {
    showToast('main-toast', '⚠️ Please enter a task title.', 'dark');
    return;
  }

  try {
    const res = await API.createTask(_tpData.project.id, { title, description, priority, difficulty, status, startDate, deadline, assigneeUids });
    if (res && res.success) {
      closeModal('modal-tp-task');
      showToast('main-toast', 'Task created.', 'dark');
      await refreshTaskPlannerData();
    } else {
      showToast('main-toast', `⚠️ ${(res && res.error) || 'Could not create task.'}`, 'dark');
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message || 'Failed to create task.'}`, 'dark');
  }
}

let _tpAssignTargetTaskId = null;

function openTpAssignModal(taskId) {
  if (!_tpData || !_tpIsLeader()) return;
  const task = (_tpData.tasks || []).find(t => t.id === taskId);
  if (!task) return;
  _tpAssignTargetTaskId = taskId;

  const titleEl = document.getElementById('tp-assign-task-title');
  if (titleEl) titleEl.textContent = `${task.code || 'TASK'}: ${task.title}`;

  const currentSet = new Set(task.assigneeUids || []);
  const listEl = document.getElementById('tp-assign-members-list');
  if (listEl) {
    listEl.innerHTML = (_tpData.members || []).map(m => `
      <label class="flex items-center justify-between p-2.5 border border-[#E1DFE2] rounded-lg hover:bg-[#F8F9FA] cursor-pointer">
        <div class="flex items-center gap-2.5 min-w-0">
          <input type="checkbox" class="tp-later-assign-cb rounded border-[#E1DFE2] text-[#0247AE]" value="${_tpEsc(m.uid)}" ${currentSet.has(m.uid) ? 'checked' : ''}/>
          <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${_tpEsc(m.color)}"></span>
          <div class="min-w-0">
            <div class="text-xs font-semibold text-[#2C2C2C] truncate">${_tpEsc(m.name)}</div>
            <div class="text-[10px] text-[#587D90] truncate">${_tpEsc(m.email || '')}</div>
          </div>
        </div>
        <span class="text-[10px] font-semibold px-2 py-0.5 rounded bg-[#F8F9FA] border border-[#E1DFE2] text-[#587D90] shrink-0">${m.isLeader ? 'Leader' : 'Member'}</span>
      </label>
    `).join('');
  }
  openModal('modal-tp-assign');
}

async function submitTpAssignMembers() {
  if (!_tpData || !_tpAssignTargetTaskId) return;
  const assigneeUids = Array.from(document.querySelectorAll('.tp-later-assign-cb:checked')).map(cb => cb.value);
  try {
    const res = await API.updateTask(_tpData.project.id, _tpAssignTargetTaskId, { assigneeUids });
    if (res && res.success) {
      closeModal('modal-tp-assign');
      showToast('main-toast', assigneeUids.length ? 'Member assignment updated.' : 'Task set to Unassigned.', 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message || 'Assignment failed.'}`, 'dark');
  }
}

function openTaskDetailDrawer(taskId) {
  const task = (_tpData && _tpData.tasks || []).find(t => t.id === taskId);
  if (!task) return;
  _tpActiveTaskId = taskId;
  _renderTaskDetailDrawer(task);
  const drawer = document.getElementById('drawer-tp-task');
  if (drawer) drawer.classList.remove('hidden');
}

function closeTaskDetailDrawer() {
  _tpActiveTaskId = null;
  const drawer = document.getElementById('drawer-tp-task');
  if (drawer) drawer.classList.add('hidden');
}

function _renderTaskDetailDrawer(task) {
  const body = document.getElementById('drawer-tp-task-body');
  if (!body) return;

  const uid = AppState.currentUser ? AppState.currentUser.uid : '';
  const isLeader = _tpIsLeader();
  const isDoneProject = _tpIsDone();
  const isAssignee = Array.isArray(task.assigneeUids) && task.assigneeUids.includes(uid);
  const canEditProgress = !isDoneProject && (isLeader || isAssignee);
  const canSubmitReview = !isDoneProject && isAssignee && task.status !== 'completed' && task.status !== 'in_review';
  const assignees = (task.assigneeUids || []).map(id => _tpMemberById(id)).filter(Boolean);
  const taskActivity = (_tpData.activity || []).filter(a => a.taskId === task.id);

  body.innerHTML = `
    <div class="flex items-center justify-between px-5 py-4 border-b border-[#E1DFE2]">
      <div class="flex items-center gap-2.5 min-w-0">
        <span class="px-2 py-0.5 rounded text-[11px] font-bold bg-[#F8F9FA] border border-[#E1DFE2] text-[#587D90]">${_tpEsc(task.code || 'TASK')}</span>
        <h3 class="text-base font-bold text-[#2C2C2C] truncate">${_tpEsc(task.title)}</h3>
      </div>
      <button type="button" onclick="closeTaskDetailDrawer()" class="p-1 text-[#587D90] hover:text-[#2C2C2C] cursor-pointer"><span class="material-symbols-outlined">close</span></button>
    </div>

    <div class="flex-1 overflow-y-auto grid grid-cols-1 lg:grid-cols-5">
      <!-- Left: Details, Completion & Leader Controls -->
      <div class="lg:col-span-3 p-5 space-y-4 border-b lg:border-b-0 lg:border-r border-[#E1DFE2]">
        <div>
          <label class="block text-xs font-bold text-[#2C2C2C] mb-1">Description & Progress Notes</label>
          <textarea id="tp-detail-desc" rows="4" ${canEditProgress ? '' : 'disabled'} class="w-full text-xs border border-[#E1DFE2] rounded-lg p-2.5 bg-white text-[#2C2C2C] disabled:bg-[#F8F9FA]">${_tpEsc(task.description || '')}</textarea>
          ${canEditProgress ? `<button type="button" onclick="saveTpTaskDescription('${_tpEsc(task.id)}')" class="mt-1.5 px-3 py-1 rounded-lg bg-[#F8F9FA] border border-[#E1DFE2] text-xs font-semibold text-[#0247AE] hover:bg-[#EBF8FF] cursor-pointer">Save Progress Description</button>` : ''}
        </div>

        <div class="grid grid-cols-2 gap-3 text-xs">
          <div>
            <label class="block font-semibold text-[#587D90] mb-1">Status</label>
            <select id="tp-detail-status" onchange="changeTpTaskStatus('${_tpEsc(task.id)}', this.value)" ${canEditProgress ? '' : 'disabled'} class="w-full border border-[#E1DFE2] rounded-lg px-2.5 py-1.5 bg-white text-[#2C2C2C]">
              <option value="todo" ${task.status === 'todo' ? 'selected' : ''}>To Do</option>
              <option value="in_progress" ${task.status === 'in_progress' ? 'selected' : ''}>In Progress</option>
              <option value="in_review" ${task.status === 'in_review' ? 'selected' : ''} disabled>Submitted for Review</option>
              <option value="completed" ${task.status === 'completed' ? 'selected' : ''} disabled>Completed</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-[#587D90] mb-1">Deadline</label>
            <div class="px-2.5 py-1.5 border border-[#E1DFE2] rounded-lg bg-[#F8F9FA] text-[#2C2C2C]">${task.deadline ? new Date(task.deadline).toLocaleDateString() : 'No deadline'}</div>
          </div>
        </div>

        <div class="flex flex-wrap gap-2 text-xs">
          <span class="px-2.5 py-1 rounded-full bg-[#EBF8FF] text-[#0247AE] font-semibold capitalize">Priority: ${_tpEsc(task.priority)}</span>
          <span class="px-2.5 py-1 rounded-full bg-[#F8F9FA] border border-[#E1DFE2] text-[#587D90] font-semibold capitalize">Difficulty: ${_tpEsc(task.difficulty)}</span>
          ${task.overdueLabel ? `<span class="px-2.5 py-1 rounded-full bg-[#FEE2E2] text-[#BA1A1A] font-semibold">${_tpEsc(task.overdueLabel)}</span>` : ''}
        </div>

        <div>
          <div class="flex items-center justify-between mb-1.5">
            <div class="text-xs font-semibold text-[#587D90]">Assigned Members</div>
            ${(isLeader && !isDoneProject) ? `<button type="button" onclick="openTpAssignModal('${_tpEsc(task.id)}')" class="text-xs font-semibold text-[#0247AE] hover:underline cursor-pointer">${assignees.length ? 'Manage Assignees' : '+ Assign Member'}</button>` : ''}
          </div>
          <div class="flex flex-wrap gap-1.5">
            ${assignees.length ? assignees.map(m => `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs bg-[#F8F9FA] border border-[#E1DFE2]"><span class="w-2 h-2 rounded-full" style="background:${_tpEsc(m.color)}"></span>${_tpEsc(m.name)}</span>`).join('') : '<span class="px-2.5 py-1 rounded-full text-xs bg-[#FEF3C7] border border-[#FDE68A] text-[#B45309] font-semibold">Unassigned</span>'}
          </div>
        </div>

        <!-- Completion Box (Only assigned member can submit for review) -->
        <div class="p-3.5 rounded-xl bg-[#F8F9FA] border border-[#E1DFE2] space-y-2.5">
          ${task.completedByName ? `<div class="text-xs text-[#16A34A] font-semibold">Submitted by ${_tpEsc(task.completedByName)} on ${new Date(task.completedAt).toLocaleString()}</div>` : ''}
          <button type="button" onclick="submitTpTaskForReview('${_tpEsc(task.id)}')" ${canSubmitReview ? '' : 'disabled'} title="${isAssignee ? 'Mark complete & submit for Leader review' : 'Only the assigned member can complete this task'}" class="w-full py-2 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 ${canSubmitReview ? 'bg-[#0247AE] text-white hover:opacity-90 cursor-pointer' : 'bg-white text-[#587D90] border border-[#E1DFE2] opacity-60 cursor-not-allowed'}">
            <span class="material-symbols-outlined text-sm">${canSubmitReview ? 'send' : 'lock'}</span>
            <span>${task.status === 'in_review' ? 'Submitted for Review' : (task.status === 'completed' ? 'Completed' : 'Submit for Review')}</span>
          </button>
          ${!isAssignee && task.status !== 'completed' ? '<div class="text-[11px] text-[#587D90]">Only assigned member(s) can tick completion and submit for review.</div>' : ''}
        </div>

        <!-- Leader Verification & Delete Controls -->
        ${isLeader ? `
          <div class="pt-3 border-t border-[#E1DFE2] space-y-2">
            <div class="text-xs font-bold text-[#2C2C2C]">Leader Verification Controls</div>
            <div class="flex flex-wrap gap-2">
              ${task.status !== 'completed' ? `<button type="button" onclick="leaderVerifyTask('${_tpEsc(task.id)}', 'completed')" class="px-3 py-1.5 rounded-lg bg-[#EBF8EE] text-[#16A34A] border border-[#A7F3D0] text-xs font-semibold cursor-pointer">✓ Approve</button>` : ''}
              ${task.status !== 'in_progress' ? `<button type="button" onclick="leaderVerifyTask('${_tpEsc(task.id)}', 'in_progress')" class="px-3 py-1.5 rounded-lg bg-white text-[#2C2C2C] border border-[#E1DFE2] text-xs font-semibold cursor-pointer">↺ Reopen</button>` : ''}
              <button type="button" onclick="deleteTpTask('${_tpEsc(task.id)}')" class="ml-auto px-3 py-1.5 rounded-lg bg-[#BA1A1A] text-white text-xs font-semibold cursor-pointer">Delete Task</button>
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Right: Activity & Progress History -->
      <div class="lg:col-span-2 p-5 flex flex-col gap-3 bg-[#F8F9FA]/50">
        <div class="text-xs font-bold text-[#2C2C2C]">Activity & Progress (${taskActivity.length})</div>
        ${canEditProgress ? `
          <div class="flex gap-2">
            <input id="tp-progress-note-input" type="text" placeholder="Add progress update..." class="flex-1 text-xs border border-[#E1DFE2] rounded-lg px-2.5 py-1.5 bg-white"/>
            <button type="button" onclick="postTpProgressNote('${_tpEsc(task.id)}')" class="px-3 py-1.5 rounded-lg bg-[#0247AE] text-white text-xs font-semibold cursor-pointer">Post</button>
          </div>
        ` : ''}
        <div class="space-y-2.5 overflow-y-auto flex-1">
          ${taskActivity.map(a => `
            <div class="p-2.5 bg-white border border-[#E1DFE2] rounded-lg text-xs">
              <div class="text-[#2C2C2C]">${_tpEsc(a.message)}</div>
              <div class="text-[10px] text-[#587D90] mt-1">${new Date(a.createdAt).toLocaleString()}</div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>`;
}

/* ── Task Actions ─────────────────────────────────────────────── */
async function saveTpTaskDescription(taskId) {
  const desc = document.getElementById('tp-detail-desc')?.value || '';
  const res = await API.updateTask(_tpData.project.id, taskId, { description: desc });
  if (res && res.success) {
    showToast('main-toast', 'Progress description saved.', 'dark');
    await refreshTaskPlannerData();
  }
}

async function changeTpTaskStatus(taskId, status) {
  try {
    const res = await API.updateTask(_tpData.project.id, taskId, { status });
    if (res && res.success) await refreshTaskPlannerData();
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
    await refreshTaskPlannerData();
  }
}

async function submitTpTaskForReview(taskId) {
  try {
    const res = await API.updateTask(_tpData.project.id, taskId, { status: 'in_review' });
    if (res && res.success) {
      showToast('main-toast', 'Submitted for Leader review!', 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

async function leaderVerifyTask(taskId, status) {
  const run = async (reopenConfirm = false) => {
    const res = await API.updateTask(_tpData.project.id, taskId, { status, reopenConfirm });
    if (res && res.success) {
      showToast('main-toast', status === 'completed' ? 'Task approved & marked Completed!' : 'Task reopened to In Progress.', 'dark');
      await refreshTaskPlannerData();
    }
  };
  try {
    await run(false);
  } catch (err) {
    if (err.status === 409) openTpReopenModal(() => run(true));
    else showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

async function postTpProgressNote(taskId) {
  const input = document.getElementById('tp-progress-note-input');
  const note = input ? input.value.trim() : '';
  if (!note) return;
  try {
    const res = await API.addTaskNote(_tpData.project.id, taskId, note);
    if (res && res.success) {
      if (input) input.value = '';
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

async function deleteTpTask(taskId) {
  if (!confirm('Delete this task? Only the Project Leader can delete tasks.')) return;
  try {
    const res = await API.deleteTask(_tpData.project.id, taskId);
    if (res && res.success) {
      closeTaskDetailDrawer();
      showToast('main-toast', 'Task deleted.', 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

/* ── Sidebar & Governance Actions ─────────────────────────────── */
function copyTpInviteCode() {
  const code = _tpData && _tpData.project && _tpData.project.inviteCode;
  if (!code) return;
  if (navigator.clipboard) navigator.clipboard.writeText(code).catch(() => {});
  showToast('main-toast', `Project Invite Code: ${code} (copied — requires your approval when peers join).`, 'dark');
}

async function respondTpJoinRequest(reqId, action) {
  try {
    const res = await API.respondProjectJoinRequest(_tpData.project.id, reqId, action);
    if (res && res.success) {
      showToast('main-toast', action === 'approve' ? 'Member approved!' : 'Join request rejected.', 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

async function removeTpMember(memberId, name) {
  if (!confirm(`Remove ${name} from this project? Their assigned tasks will become unassigned while keeping history.`)) return;
  try {
    const res = await API.removeProjectMember(_tpData.project.id, memberId);
    if (res && res.success) {
      showToast('main-toast', `${name} removed.`, 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

function openTpSettingsModal() {
  if (!_tpData || !_tpIsLeader()) return;
  const isDone = _tpIsDone();
  const statusBtn = document.getElementById('tp-toggle-done-btn');
  if (statusBtn) {
    statusBtn.textContent = isDone ? 'Reopen Project (In Progress)' : 'Mark Project as Done';
  }
  openModal('modal-tp-settings');
}

async function toggleTpProjectDone() {
  if (!_tpData || !_tpIsLeader()) return;
  const nextStatus = _tpIsDone() ? 'in_progress' : 'done';
  try {
    const res = await API.updateProject(_tpData.project.id, { status: nextStatus });
    if (res && res.success) {
      closeModal('modal-tp-settings');
      showToast('main-toast', nextStatus === 'done' ? 'Project marked Done (Read-Only for members).' : 'Project reopened to In Progress.', 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

function openTpTransferModal() {
  closeModal('modal-tp-settings');
  const sel = document.getElementById('tp-transfer-select');
  if (sel && _tpData) {
    const candidates = (_tpData.members || []).filter(m => !m.isLeader);
    sel.innerHTML = candidates.length
      ? candidates.map(m => `<option value="${_tpEsc(m.uid)}">${_tpEsc(m.name)}</option>`).join('')
      : '<option value="">No other members in project</option>';
  }
  openModal('modal-tp-transfer');
}

async function submitTpTransferOwnership() {
  const toUid = document.getElementById('tp-transfer-select')?.value;
  if (!toUid) {
    showToast('main-toast', '⚠️ Select a member first.', 'dark');
    return;
  }
  try {
    const res = await API.requestOwnershipTransfer(_tpData.project.id, toUid);
    if (res && res.success) {
      closeModal('modal-tp-transfer');
      showToast('main-toast', 'Ownership transfer request sent!', 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

async function respondTpTransfer(accept) {
  try {
    const res = await API.respondOwnershipTransfer(_tpData.project.id, accept);
    if (res && res.success) {
      showToast('main-toast', accept ? 'You are now the Project Leader!' : 'Ownership transfer declined.', 'dark');
      await refreshTaskPlannerData();
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

function openTpReopenModal(onConfirm) {
  _tpPendingReopenAction = onConfirm;
  openModal('modal-tp-reopen');
}

async function confirmTpReopenAndContinue() {
  closeModal('modal-tp-reopen');
  if (typeof _tpPendingReopenAction === 'function') {
    const fn = _tpPendingReopenAction;
    _tpPendingReopenAction = null;
    await fn();
  } else if (_tpData && _tpData.project) {
    await API.updateProject(_tpData.project.id, { status: 'in_progress', reopenConfirm: true });
    await refreshTaskPlannerData();
  }
}

async function deleteTpCurrentProject() {
  if (!_tpData || !_tpIsLeader()) return;
  if (!confirm(`Delete project "${_tpData.project.name}" permanently?`)) return;
  try {
    const res = await API.deleteProject(_tpData.project.id);
    if (res && res.success) {
      closeModal('modal-tp-settings');
      navigate('view-dashboard');
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message}`, 'dark');
  }
}

function leaveTaskPlannerToDashboard() {
  navigate('view-dashboard');
}

// Global exports
window.initTaskPlannerView       = initTaskPlannerView;
window.cleanupTaskPlannerView    = cleanupTaskPlannerView;
window.setTaskPlannerTab         = setTaskPlannerTab;
window.toggleTaskPlannerChat     = toggleTaskPlannerChat;
window.shiftTpCalendar           = shiftTpCalendar;
window.setTpCalMode              = setTpCalMode;
window.openCreateTaskModal       = openCreateTaskModal;
window.submitCreateTask          = submitCreateTask;
window.openTpAssignModal         = openTpAssignModal;
window.submitTpAssignMembers     = submitTpAssignMembers;
window.openTaskDetailDrawer      = openTaskDetailDrawer;
window.closeTaskDetailDrawer     = closeTaskDetailDrawer;
window.saveTpTaskDescription     = saveTpTaskDescription;
window.changeTpTaskStatus        = changeTpTaskStatus;
window.submitTpTaskForReview     = submitTpTaskForReview;
window.leaderVerifyTask          = leaderVerifyTask;
window.postTpProgressNote        = postTpProgressNote;
window.deleteTpTask              = deleteTpTask;
window.copyTpInviteCode          = copyTpInviteCode;
window.respondTpJoinRequest      = respondTpJoinRequest;
window.removeTpMember            = removeTpMember;
window.openTpSettingsModal       = openTpSettingsModal;
window.toggleTpProjectDone       = toggleTpProjectDone;
window.openTpTransferModal       = openTpTransferModal;
window.submitTpTransferOwnership = submitTpTransferOwnership;
window.respondTpTransfer         = respondTpTransfer;
window.openTpReopenModal         = openTpReopenModal;
window.confirmTpReopenAndContinue = confirmTpReopenAndContinue;
window.deleteTpCurrentProject    = deleteTpCurrentProject;
window.leaveTaskPlannerToDashboard = leaveTaskPlannerToDashboard;
