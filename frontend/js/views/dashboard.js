/* ── VIEW 4 – Dashboard ──────────────────────────────────────── */

/* ─ Profile ───────────────────────────────────────────────────── */
function updateProfileDisplay() {
  const u = AppState.currentUser;
  if (!u) return;
  const init = document.getElementById('profile-initial');
  const name = document.getElementById('profile-name-display');
  const mail = document.getElementById('profile-email-display');
  if (init) init.textContent = u.name[0].toUpperCase();
  if (name) name.textContent = u.name;
  if (mail) mail.textContent = u.email;
}

function showAbout()   { openModal('modal-about'); }
function showProfile() { updateProfileDisplay(); openModal('modal-profile'); }

async function handleLogout() {
  closeModal('modal-profile');

  // Invalidate all active invites if this user is a host
  if (typeof invalidateHostInvitesNow === 'function') {
    await invalidateHostInvitesNow();
  }
  // Disconnect any SSE connection
  if (typeof disconnectMemberSSE === 'function') {
    disconnectMemberSSE();
  }

  // Clear the cached member list to prevent cross-session bleed
  window._cachedWorkspaceMembers = [];
  window._suitePresenceMap = {};

  // Clear session from localStorage and memory
  AppState.clearSession();

  // Sign out from Firebase Client SDK (Firestore/RTDB auth)
  if (typeof window.fsAuth !== 'undefined' && window.fsAuth) {
    window.fsAuth.signOut().catch(() => {});
  }

  // Clear the suites list so it doesn't show the previous user's data
  renderSuites([]);
  navigate('view-login');
}

/* ─ Suite icons ───────────────────────────────────────────────── */
const SUITE_ICONS = ['📚','🔢','⚗️','💻','📖','🎨','🔬','🌍','📐','🎵'];

function suiteIcon(index) {
  return SUITE_ICONS[index % SUITE_ICONS.length];
}

/* ─ Render suites list ────────────────────────────────────────── */
/**
 * Renders the user's suites into #suites-list.
 * Shows "No suites yet" when the array is empty.
 * Each card has an "Open" button and a "Delete" button.
 */
function renderSuites(suites) {
  const container = document.getElementById('suites-list');
  if (!container) return;

  if (!suites || suites.length === 0) {
    container.innerHTML = `
      <div style="padding:2rem;text-align:center;color:var(--c-slate);font-size:0.9rem;border:1.5px dashed var(--c-divider);border-radius:12px;">
        <div style="font-size:2rem;margin-bottom:0.5rem;">📭</div>
        <div style="font-weight:600;color:var(--c-mutedgray);">No suites created yet.</div>
        <div style="margin-top:0.3rem;font-size:0.82rem;">Create a new suite to get started!</div>
      </div>`;
    return;
  }

  container.innerHTML = suites.map((suite, i) => {
    const u       = AppState.currentUser;
    const isOwner = u && (suite.ownerUid === u.uid);
    const deleteBtn = isOwner
      ? `<button
          title="Delete suite"
          data-suite-id="${escapeHtml(suite.id)}"
          data-suite-name="${escapeHtml(suite.name)}"
          onclick="confirmDeleteSuite(this.dataset.suiteId, this.dataset.suiteName)"
          style="flex-shrink:0;background:none;border:1px solid #dee2e6;border-radius:7px;
                 padding:0.3rem 0.55rem;cursor:pointer;font-size:0.8rem;color:#dc3545;
                 transition:background 0.15s;"
          onmouseover="this.style.background='#fff5f5'"
          onmouseout="this.style.background='none'"
          aria-label="Delete ${escapeHtml(suite.name)}">
          🗑️
        </button>`
      : '';

    return `
    <div class="suite-btn" id="suite-card-${suite.id}"
         style="display:flex;align-items:center;gap:0.6rem;justify-content:space-between;padding:0.75rem 0.9rem;">
      <div style="display:flex;align-items:center;gap:0.6rem;flex:1;min-width:0;cursor:pointer;"
           data-suite-id="${escapeHtml(suite.id)}"
           data-suite-name="${escapeHtml(suite.name)}"
           onclick="openExistingSuite(this.dataset.suiteId, this.dataset.suiteName)">
        <span class="suite-icon">${suiteIcon(i)}</span>
        <div style="min-width:0;">
          <div style="font-weight:600;font-size:0.9rem;color:var(--c-charcoal);
                      white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
            ${escapeHtml(suite.name)}
          </div>
          <div style="font-size:0.75rem;color:var(--c-slate);">
            ${suite.isPrivate ? '🔒 Private' : '🔓 Public'} ·
            ${new Date(suite.createdAt).toLocaleDateString()}
            ${isOwner ? ' · <span style="color:var(--c-blue);font-weight:600;">Host</span>' : ' · <span style="color:var(--c-slate);">Member</span>'}
          </div>
        </div>
      </div>
      ${deleteBtn}
    </div>`;
  }).join('');

}

/* ─ Load suites from Firestore ────────────────────────────────── */
let _suitesLoadPromise = null;
let _suitesLoadUid     = null;

async function loadUserSuites() {
  const u = AppState.currentUser;
  if (!u || !u.uid) return;

  if (_suitesLoadPromise && _suitesLoadUid === u.uid) {
    return _suitesLoadPromise;
  }

  const reqUid = u.uid;
  const container = document.getElementById('suites-list');
  if (container && !container.querySelector('.suite-btn')) {
    container.innerHTML = `
      <div class="col-span-full grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 p-2 animate-pulse" id="suites-skeleton-loader">
        <div class="h-28 bg-slate-200 dark:bg-slate-700/50 rounded-2xl border border-slate-200/50 dark:border-slate-700/50"></div>
        <div class="h-28 bg-slate-200 dark:bg-slate-700/50 rounded-2xl border border-slate-200/50 dark:border-slate-700/50"></div>
        <div class="h-28 bg-slate-200 dark:bg-slate-700/50 rounded-2xl border border-slate-200/50 dark:border-slate-700/50"></div>
      </div>`;
  }

  _suitesLoadUid = reqUid;
  _suitesLoadPromise = (async () => {
    try {
      const data = await API.getSuites(reqUid);
      if (!AppState.currentUser || AppState.currentUser.uid !== reqUid) return;
      if (data.success) {
        renderSuites(data.suites || []);
      } else {
        renderSuites([]);
        console.warn('[Dashboard] getSuites error:', data.error);
        if (container && data.error) {
          container.innerHTML = `
            <div class="col-span-full p-6 text-center text-rose-500 bg-rose-50 dark:bg-rose-950/20 rounded-2xl border border-rose-200 dark:border-rose-900/30">
              <p class="font-semibold text-sm">⚠️ Unable to load suites</p>
              <p class="text-xs mt-1 text-slate-500 dark:text-slate-400">${escapeHtml(data.error)}</p>
            </div>`;
        }
      }
    } catch (err) {
      if (!AppState.currentUser || AppState.currentUser.uid !== reqUid) return;
      renderSuites([]);
      console.error('[Dashboard] Could not load suites:', err.message);
      if (container) {
        container.innerHTML = `
          <div class="col-span-full p-6 text-center text-rose-500 bg-rose-50 dark:bg-rose-950/20 rounded-2xl border border-rose-200 dark:border-rose-900/30">
            <p class="font-semibold text-sm">⚠️ Connection Error</p>
            <p class="text-xs mt-1 text-slate-500 dark:text-slate-400">${escapeHtml(err.message || 'Unable to connect to the backend server.')}</p>
          </div>`;
      }
      if (typeof showToast === 'function') {
        showToast('main-toast', '⚠️ Connection error loading suites', 'dark');
      }
    } finally {
      _suitesLoadPromise = null;
      _suitesLoadUid = null;
    }
  })();

  return _suitesLoadPromise;
}

/* ─ Open an existing suite ────────────────────────────────────── */
let isSuiteLoading = false;

async function openExistingSuite(suiteId, suiteName) {
  // 1. Validate Suite ID exists
  if (!suiteId) {
    showToast('main-toast', '⚠️ Suite ID is required.');
    return;
  }

  // 2. Prevent duplicate/simultaneous requests
  if (isSuiteLoading) return;
  isSuiteLoading = true;

  // 3. Set visual loading state on the clicked suite card and show loading toast
  const card = document.getElementById(`suite-card-${suiteId}`);
  if (card) {
    card.style.opacity = '0.5';
    card.style.pointerEvents = 'none';
  }
  showToast('main-toast', '⏳ Opening suite...', 'dark');

  try {
    // 4. Fetch the latest suite data from the backend
    const data = await API.getSuite(suiteId);
    if (data.success && data.suite) {
      const suite = {
        id:         data.suite.id,
        name:       data.suite.name,
        isPrivate:  data.suite.isPrivate,
        ownerUid:   data.suite.ownerUid,
        hostUid:    data.suite.hostUid || data.suite.ownerUid,
        adminUids:  Array.isArray(data.suite.adminUids) ? data.suite.adminUids : [],
        adminLimit: typeof data.suite.adminLimit === 'number' ? data.suite.adminLimit : 3,
        adminCount: typeof data.suite.adminCount === 'number' ? data.suite.adminCount : (Array.isArray(data.suite.adminUids) ? data.suite.adminUids.length : 0),
        memberUids: Array.isArray(data.suite.memberUids) ? data.suite.memberUids : [],
        type:       'existing',
      };
      AppState.saveSuite(suite);
      // 5. Open Workspace
      navigate('view-workspace');
    } else {
      showToast('main-toast', `⚠️ ${data.error || 'Suite does not exist.'}`);
    }
  } catch (err) {
    showToast('main-toast', '⚠️ Connection error. Could not retrieve suite.');
    console.error('[Dashboard] openExistingSuite error:', err);
  } finally {
    // 6. Reset loading flag and re-enable suite cards
    isSuiteLoading = false;
    if (card) {
      card.style.opacity = '';
      card.style.pointerEvents = '';
    }
  }
}

/* ─ Delete suite (with confirmation) ─────────────────────────── */
async function confirmDeleteSuite(suiteId, suiteName) {
  const confirmed = window.confirm(
    `Delete suite "${suiteName}"?\n\nThis action cannot be undone.`
  );
  if (!confirmed) return;

  const u = AppState.currentUser;
  if (!u) return;

  try {
    const data = await API.deleteSuite(suiteId, u.uid);
    if (data.success) {
      // Remove card from DOM without page refresh
      const card = document.getElementById(`suite-card-${suiteId}`);
      if (card) {
        card.style.transition = 'opacity 0.25s, transform 0.25s';
        card.style.opacity    = '0';
        card.style.transform  = 'translateX(-20px)';
        setTimeout(() => {
          card.remove();
          // If no cards remain, show empty state
          const container = document.getElementById('suites-list');
          if (container && container.children.length === 0) {
            renderSuites([]);
          }
        }, 280);
      }
      showToast('main-toast', `✓ Suite "${suiteName}" deleted.`);
    } else {
      showToast('main-toast', `⚠️ ${data.error || 'Could not delete suite.'}`);
    }
  } catch (err) {
    showToast('main-toast', '⚠️ Server error. Please try again.');
  }
}

/* ─ Join Suite ────────────────────────────────────────────────── */
function handleJoinSuite() {
  if (typeof window.handleJoinSuite === 'function' && window.handleJoinSuite !== handleJoinSuite) {
    return window.handleJoinSuite();
  }
  const input = document.getElementById('join-suite-code');
  const code  = input ? input.value.trim() : '';
  if (!code || !/^\d{5}$/.test(code)) {
    showToast('main-toast', '⚠️ Please enter a valid 5-digit suite code.');
    return;
  }
  if (typeof _processJoinInput === 'function') {
    _processJoinInput(code, AppState.currentUser);
  }
}

/* ─ Toggle switch ────────────────────────────────────────────── */
function toggleSwitch(trackId, labelId) {
  const track = document.getElementById(trackId);
  const label = document.getElementById(labelId);
  if (!track) return;
  track.classList.toggle('on');
  const isOn = track.classList.contains('on');

  if (trackId === 'cs-private-toggle') {
    if (label) label.textContent = isOn
      ? 'Yes – Private (Approval required)'
      : 'No – Public (Direct join)';
    const hint = document.getElementById('cs-private-hint');
    if (hint) hint.textContent = isOn
      ? '🔒 External users wait in queue until you approve them.'
      : '🔓 Anyone with the invite link can join directly.';
  }
}

/* ─ Quick suite radio style ──────────────────────────────────── */
function updateQSOption() {
  const val = document.querySelector('input[name="qs-access"]:checked');
  if (!val) return;
  ['qs-opt-public','qs-opt-private'].forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.style.borderColor = '#dee2e6'; el.style.background = '#f8f9fa'; }
  });
  const selId = val.value === 'public' ? 'qs-opt-public' : 'qs-opt-private';
  const sel = document.getElementById(selId);
  if (sel) { sel.style.borderColor = '#007bff'; sel.style.background = '#e9f7fe'; }
}

/* ─ Admin limit counter controls ─────────────────────────────── */
function stepAdminLimit(delta) {
  const input = document.getElementById('cs-admin-limit');
  const display = document.getElementById('cs-admin-limit-val');
  const btnDec = document.getElementById('cs-admin-limit-dec');
  const btnInc = document.getElementById('cs-admin-limit-inc');
  if (!input || !display) return;

  let current = parseInt(input.value, 10) || 3;
  let next = current + delta;
  if (next < 1) next = 1;
  if (next > 20) next = 20;

  input.value = next;
  display.textContent = next;

  if (btnDec) {
    btnDec.disabled = (next <= 1);
    btnDec.style.opacity = (next <= 1) ? '0.5' : '1';
    btnDec.style.cursor = (next <= 1) ? 'not-allowed' : 'pointer';
  }
  if (btnInc) {
    btnInc.disabled = (next >= 20);
    btnInc.style.opacity = (next >= 20) ? '0.5' : '1';
    btnInc.style.cursor = (next >= 20) ? 'not-allowed' : 'pointer';
  }
}
window.stepAdminLimit = stepAdminLimit;

/* ─ Suite creation – saves to Firestore then refreshes list ──── */
async function createSuite(type) {
  const u = AppState.currentUser;
  if (!u) return;

  let name, isPrivate, adminLimit;
  if (type === 'permanent') {
    const nameEl = document.getElementById('cs-suite-name');
    name      = (nameEl ? nameEl.value.trim() : '') || 'My New Suite';
    isPrivate = document.getElementById('cs-private-toggle')?.classList.contains('on') || false;
    const limitInput = document.getElementById('cs-admin-limit');
    adminLimit = limitInput ? parseInt(limitInput.value, 10) : 3;
    if (isNaN(adminLimit) || adminLimit < 1) adminLimit = 1;
    if (adminLimit > 20) adminLimit = 20;

    closeModal('modal-create-suite');
    if (nameEl) nameEl.value = '';
  } else {
    const nameEl = document.getElementById('qs-suite-name');
    name      = (nameEl ? nameEl.value.trim() : '') || 'Quick Session';
    const acc = document.querySelector('input[name="qs-access"]:checked');
    isPrivate = acc ? acc.value === 'private' : false;
    closeModal('modal-quick-suite');
    if (nameEl) nameEl.value = '';
  }

  // For quick suites we still just navigate immediately (no DB storage)
  if (type === 'quick') {
    AppState.currentSuite = { name, isPrivate, type };
    navigate('view-workspace');
    return;
  }

  // Permanent suite → save to Firestore
  try {
    const data = await API.createSuite({ uid: u.uid, name, isPrivate, adminLimit });
    if (data.success) {
      const suite = {
        id:         data.suite.id,
        name:       data.suite.name,
        isPrivate:  data.suite.isPrivate,
        adminLimit: data.suite.adminLimit || adminLimit || 3,
        adminCount: 0,
        adminUids:  [],
        ownerUid:   u.uid,
        hostUid:    u.uid,
        memberUids: [u.uid],
        type:       'permanent',
      };
      AppState.saveSuite(suite);
      // Refresh suite list (non-blocking) then navigate
      loadUserSuites().catch(() => {});
      navigate('view-workspace');
    } else {
      showToast('main-toast', `⚠️ ${data.error || 'Could not create suite.'}`);
    }
  } catch (err) {
    showToast('main-toast', '⚠️ Server error. Please try again.');
  }
}

/* ── Task Planner Projects on Dashboard ──────────────────────── */
let _selectedWorkspaceType = 'project';

function openCreateWorkspaceChoiceModal(defaultType = 'project') {
  selectWorkspaceChoice(defaultType);
  openModal('modal-create-workspace-choice');
}

function selectWorkspaceChoice(type) {
  _selectedWorkspaceType = type === 'suite' ? 'suite' : 'project';
  const suiteCard = document.getElementById('cw-card-suite');
  const projCard  = document.getElementById('cw-card-project');
  const projForm  = document.getElementById('cw-project-fields');
  const suiteNote = document.getElementById('cw-suite-note');
  const submitBtn = document.getElementById('cw-submit-btn');

  if (suiteCard) {
    suiteCard.classList.toggle('border-[#0247AE]', _selectedWorkspaceType === 'suite');
    suiteCard.classList.toggle('bg-[#EBF8FF]/40', _selectedWorkspaceType === 'suite');
    suiteCard.classList.toggle('border-[#E1DFE2]', _selectedWorkspaceType !== 'suite');
  }
  if (projCard) {
    projCard.classList.toggle('border-[#0247AE]', _selectedWorkspaceType === 'project');
    projCard.classList.toggle('bg-[#EBF8FF]/40', _selectedWorkspaceType === 'project');
    projCard.classList.toggle('border-[#E1DFE2]', _selectedWorkspaceType !== 'project');
  }
  if (projForm) projForm.classList.toggle('hidden', _selectedWorkspaceType !== 'project');
  if (suiteNote) suiteNote.classList.toggle('hidden', _selectedWorkspaceType !== 'suite');
  if (submitBtn) submitBtn.textContent = _selectedWorkspaceType === 'suite' ? 'Continue to Suite Setup' : 'Create Project';
}

async function submitWorkspaceChoice() {
  if (_selectedWorkspaceType === 'suite') {
    closeModal('modal-create-workspace-choice');
    openModal('modal-create-suite');
    return;
  }

  const nameEl = document.getElementById('cw-project-name');
  const descEl = document.getElementById('cw-project-desc');
  const dlEl   = document.getElementById('cw-project-deadline');
  const name   = nameEl ? nameEl.value.trim() : '';
  const description = descEl ? descEl.value.trim() : '';
  const deadline    = dlEl && dlEl.value ? dlEl.value : null;

  if (!name) {
    showToast('main-toast', '⚠️ Please enter a project name.', 'dark');
    if (nameEl) nameEl.focus();
    return;
  }

  try {
    const res = await API.createProject({ name, description, deadline });
    if (res && res.success && res.project) {
      closeModal('modal-create-workspace-choice');
      if (nameEl) nameEl.value = '';
      if (descEl) descEl.value = '';
      if (dlEl) dlEl.value = '';
      loadUserProjects().catch(() => {});
      openTaskPlannerProject(res.project.id);
    } else {
      showToast('main-toast', `⚠️ ${(res && res.error) || 'Could not create project.'}`, 'dark');
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message || 'Server error creating project.'}`, 'dark');
  }
}

async function loadUserProjects() {
  const u = AppState.currentUser;
  if (!u || !u.uid) return;
  const container = document.getElementById('projects-list');
  if (!container) return;

  try {
    const data = await API.getProjects();
    if (!AppState.currentUser || AppState.currentUser.uid !== u.uid) return;
    renderProjects((data && data.success) ? (data.projects || []) : []);
  } catch (_) {
    renderProjects([]);
  }
}

function renderProjects(projects) {
  const container = document.getElementById('projects-list');
  if (!container) return;
  const u = AppState.currentUser;

  if (!projects || projects.length === 0) {
    container.innerHTML = `
      <div class="p-6 text-center text-[#587D90] border border-dashed border-[#E1DFE2] rounded-xl bg-white col-span-full">
        <span class="material-symbols-outlined text-3xl mb-1 text-[#A2B5B9]">view_kanban</span>
        <div class="font-semibold text-sm text-[#2C2C2C]">No Task Planner projects yet.</div>
        <div class="text-xs mt-1">Click <strong>Create Workspace</strong> to start a collaborative group project.</div>
      </div>`;
    return;
  }

  container.innerHTML = projects.map(p => {
    const isLeader = u && p.leaderUid === u.uid;
    const isDone = p.status === 'done';
    const pendingCount = Math.max(0, (p.totalTasks || 0) - (p.completedTasks || 0));
    const statusBadge = isDone
      ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#EBF8EE] text-[#16A34A] border border-[#A7F3D0]">Done</span>`
      : `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#EBF8FF] text-[#0247AE] border border-[#BEE3F8]">In Progress</span>`;
    const roleBadge = isLeader
      ? `<span class="text-[#0247AE] font-semibold">Creator / Leader</span>`
      : `<span class="text-[#587D90]">Member</span>`;
    const deleteBtn = isLeader
      ? `<button type="button" title="Delete project" onclick="event.stopPropagation(); confirmDeleteProject('${escapeHtml(p.id)}', '${escapeHtml(p.name)}')" class="p-1.5 rounded-lg border border-[#E1DFE2] text-[#BA1A1A] hover:bg-[#FEE2E2] transition-colors cursor-pointer shrink-0"><span class="material-symbols-outlined text-sm">delete</span></button>`
      : '';
    const dlText = p.deadline ? `Due ${new Date(p.deadline).toLocaleDateString()}` : 'No deadline';

    return `
      <div onclick="openTaskPlannerProject('${escapeHtml(p.id)}')" class="bg-[#F8F9FA]/60 border border-[#E1DFE2] rounded-xl p-3.5 hover:border-[#0247AE] hover:bg-white transition-all cursor-pointer flex flex-col justify-between gap-2.5">
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-start gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg bg-[#EBF8FF] text-[#0247AE] flex items-center justify-center shrink-0 mt-0.5">
              <span class="material-symbols-outlined text-base">assignment</span>
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-bold text-sm text-[#2C2C2C] truncate">${escapeHtml(p.name)}</span>
                ${statusBadge}
              </div>
              <p class="text-[11px] text-[#587D90] mt-0.5 line-clamp-1">${escapeHtml(p.description || 'Collaborative Task Planner project')}</p>
            </div>
          </div>
          ${deleteBtn}
        </div>
        <div class="space-y-1.5">
          <div class="flex items-center justify-between text-[11px] text-[#587D90]">
            <span>${p.memberCount || 1} member(s) · ${roleBadge}</span>
            <span class="font-semibold text-[#2C2C2C]">${p.completionPct}%</span>
          </div>
          <div class="w-full h-1.5 bg-white border border-[#E1DFE2] rounded-full overflow-hidden">
            <div class="h-full bg-[#0247AE] rounded-full" style="width:${p.completionPct}%"></div>
          </div>
          <div class="flex items-center justify-between text-[11px] text-[#587D90]">
            <span>${p.completedTasks}/${p.totalTasks} done · ${pendingCount} pending</span>
            <span class="${p.overdueTasks > 0 ? 'text-[#BA1A1A] font-semibold' : ''}">${p.overdueTasks > 0 ? `${p.overdueTasks} overdue` : dlText}</span>
          </div>
        </div>
        <div class="flex items-center justify-between pt-1.5 border-t border-[#E1DFE2]/70 text-[11px]">
          <span class="text-[#587D90]">${dlText}</span>
          <span class="font-semibold text-[#0247AE] inline-flex items-center gap-0.5">Open Dashboard <span class="material-symbols-outlined text-xs">arrow_forward</span></span>
        </div>
      </div>`;
  }).join('');
}

function openTaskPlannerProject(projectId) {
  if (!projectId) return;
  AppState.currentProject = { id: projectId };
  AppState.tpCurrentTab = 'dashboard';
  AppState.saveSession();
  navigate('view-task-planner');
}

async function confirmDeleteProject(projectId, projectName) {
  if (!confirm(`Delete project "${projectName}"? This permanently removes the project and its tasks.`)) return;
  try {
    const res = await API.deleteProject(projectId);
    if (res && res.success) {
      showToast('main-toast', `Deleted "${projectName}".`, 'dark');
      loadUserProjects().catch(() => {});
    } else {
      showToast('main-toast', `⚠️ ${(res && res.error) || 'Could not delete project.'}`, 'dark');
    }
  } catch (err) {
    showToast('main-toast', `⚠️ ${err.message || 'Delete failed.'}`, 'dark');
  }
}

window.openCreateWorkspaceChoiceModal = openCreateWorkspaceChoiceModal;
window.selectWorkspaceChoice          = selectWorkspaceChoice;
window.submitWorkspaceChoice          = submitWorkspaceChoice;
window.loadUserProjects               = loadUserProjects;
window.renderProjects                 = renderProjects;
window.openTaskPlannerProject         = openTaskPlannerProject;
window.confirmDeleteProject           = confirmDeleteProject;
