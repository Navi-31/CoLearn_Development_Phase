'use strict';

const express     = require('express');
const crypto      = require('crypto');
const rateLimit   = require('express-rate-limit');
const requireAuth = require('../middleware/requireAuth');
const { db }      = require('../config/firebase');

const router = express.Router();

const tpReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many Task Planner requests. Please wait a moment.' },
});

const tpWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many Task Planner updates. Please wait a moment.' },
});

const MEMBER_COLOR_PALETTE = [
  '#0247AE', // Primary Blue
  '#78350F', // Warm Bronze
  '#587D90', // Slate Blue-Grey
  '#BA1A1A', // Crimson
  '#16A34A', // Emerald
  '#7C3AED', // Violet
  '#0D9488', // Teal
  '#D97706', // Amber
];

const VALID_STATUSES     = ['todo', 'in_progress', 'in_review', 'completed'];
const VALID_PRIORITIES   = ['low', 'medium', 'high', 'urgent'];
const VALID_DIFFICULTIES = ['easy', 'medium', 'hard'];
const ONE_WEEK_MS        = 7 * 24 * 60 * 60 * 1000;

/* ── SSE Client Registry for real-time Task Planner sync ───────── */
const _tpSseClients = new Map(); // projectId -> Set<res>

function _broadcastProjectEvent(projectId, eventName, payload = {}) {
  const clients = _tpSseClients.get(projectId);
  if (!clients || clients.size === 0) return;
  const data = JSON.stringify({ projectId, event: eventName, ts: Date.now(), ...payload });
  for (const res of clients) {
    try {
      res.write(`event: ${eventName}\ndata: ${data}\n\n`);
    } catch (_) {}
  }
}

/* ── Helpers ─────────────────────────────────────────────────── */
function _genInviteCode() {
  return String(Math.floor(10000 + Math.random() * 90000));
}

function _assignMemberColor(existingColors = {}) {
  const used = new Set(Object.values(existingColors || {}));
  for (const c of MEMBER_COLOR_PALETTE) {
    if (!used.has(c)) return c;
  }
  return MEMBER_COLOR_PALETTE[Object.keys(existingColors || {}).length % MEMBER_COLOR_PALETTE.length];
}

function _dateKey(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function _isTaskOverdue(task, nowMs = Date.now()) {
  if (!task || task.status === 'completed' || !task.deadline) return false;
  const dl = new Date(task.deadline).getTime();
  return !isNaN(dl) && dl < nowMs;
}

async function _getUserProfile(uid) {
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (snap.exists) {
      const d = snap.data();
      return {
        uid,
        name: d.name || d.username || d.email || 'Member',
        username: d.username || '',
        email: d.email || '',
      };
    }
  } catch (_) {}
  return { uid, name: 'Member', username: '', email: '' };
}

const TP_NOTIF_ICONS = {
  project_created:        '🚀',
  project_updated:        '📝',
  project_deadline:       '📅',
  project_done:           '🏁',
  project_reopened:       '🔄',
  project_join_request:   '🙋',
  project_join_approved:  '✅',
  project_join_rejected:  '❌',
  member_joined:          '👋',
  member_removed:         '🚫',
  ownership_transfer:     '👑',
  ownership_accepted:     '👑',
  ownership_declined:     '👑',
  task_created:           '📌',
  task_edited:            '✏️',
  task_assigned:          '👤',
  task_unassigned:        '👥',
  task_status:            '➡️',
  task_in_progress:       '⚡',
  task_review:            '🔍',
  task_completed:         '✅',
  task_reopened:          '🔁',
  task_priority:          '🚩',
  task_deadline:          '⏰',
  task_deleted:           '🗑️',
  progress_note:          '💬',
  task_reminder:          '⏰',
  task_overdue:           '🚨',
};

async function _sendNotification(targetUid, title, message, type = 'task_planner', extra = {}) {
  if (!targetUid) return;
  try {
    const { projectId = null, taskId = null, actorUid = null, actorName = null, ...rest } = extra || {};
    await db.collection('notifications').doc(targetUid).collection('items').add({
      type,
      category: 'task_planner',
      title,
      body: message,
      message,
      icon: TP_NOTIF_ICONS[type] || '📋',
      data: { projectId, taskId, actorUid, actorName, ...rest },
      timestamp: new Date(),
      createdAt: new Date().toISOString(),
      read: false,
    });
  } catch (e) {
    console.warn('[TaskPlanner] Notification write failed:', e.message);
  }
}

async function _notifyMembers(memberUids, excludeUid, title, message, type, extra = {}) {
  const unique = [...new Set((memberUids || []).filter(id => id && id !== excludeUid))];
  await Promise.all(unique.map(uid => _sendNotification(uid, title, message, type, extra)));
}

async function _logActivity(projectId, entry) {
  const now = new Date().toISOString();
  const doc = {
    id: crypto.randomUUID(),
    type: entry.type || 'activity',
    taskId: entry.taskId || null,
    taskTitle: entry.taskTitle || '',
    actorUid: entry.actorUid || '',
    actorName: entry.actorName || 'Member',
    actorEmail: entry.actorEmail || '',
    targetUid: entry.targetUid || null,
    prevValue: entry.prevValue !== undefined ? entry.prevValue : null,
    newValue: entry.newValue !== undefined ? entry.newValue : null,
    message: entry.message || '',
    dateKey: _dateKey(entry.createdAt || now),
    createdAt: entry.createdAt || now,
  };
  await db.collection('projects').doc(projectId).collection('activity').doc(doc.id).set(doc);
  return doc;
}

function _computeProjectAnalytics(project, members, tasks, activity) {
  const nowMs = Date.now();
  const weekStartMs = nowMs - ONE_WEEK_MS;

  let totalTasks = tasks.length;
  let completedTasks = 0;
  let inProgressTasks = 0;
  let inReviewTasks = 0;
  let todoTasks = 0;
  let overdueTasks = 0;

  const memberMap = {};
  for (const m of members) {
    memberMap[m.uid] = {
      uid: m.uid,
      name: m.name,
      email: m.email,
      color: m.color,
      isLeader: m.uid === project.leaderUid,
      assigned: 0,
      completed: 0,
      inProgress: 0,
      pending: 0,
      overdue: 0,
      completionPct: 0,
      weeklyCompleted: 0,
      weeklyApprovals: 0,
      weeklyOnTime: 0,
      weeklyTotalDone: 0,
    };
  }

  for (const t of tasks) {
    const overdue = _isTaskOverdue(t, nowMs);
    if (overdue) overdueTasks++;
    if (t.status === 'completed') completedTasks++;
    else if (t.status === 'in_progress') inProgressTasks++;
    else if (t.status === 'in_review') inReviewTasks++;
    else todoTasks++;

    const assignees = Array.isArray(t.assigneeUids) ? t.assigneeUids : [];
    for (const uid of assignees) {
      const m = memberMap[uid];
      if (!m) continue;
      m.assigned++;
      if (t.status === 'completed') {
        m.completed++;
        const compMs = t.completedAt ? new Date(t.completedAt).getTime() : 0;
        if (compMs >= weekStartMs) {
          m.weeklyCompleted++;
          m.weeklyTotalDone++;
          if (!t.deadline || compMs <= new Date(t.deadline).getTime()) {
            m.weeklyOnTime++;
          }
        }
      } else if (t.status === 'in_progress') {
        m.inProgress++;
      } else {
        // todo or in_review counts as pending until approved
        m.pending++;
      }
      if (overdue) m.overdue++;
    }
    if (t.status === 'completed' && t.approvedByUid && memberMap[t.approvedByUid]) {
      const appMs = t.approvedAt ? new Date(t.approvedAt).getTime() : 0;
      if (appMs >= weekStartMs) {
        memberMap[t.approvedByUid].weeklyApprovals++;
      }
    }
  }

  const memberStats = Object.values(memberMap).map(m => ({
    ...m,
    completionPct: m.assigned > 0 ? Math.round((m.completed / m.assigned) * 100) : 0,
    onTimeRate: m.weeklyTotalDone > 0 ? Math.round((m.weeklyOnTime / m.weeklyTotalDone) * 100) : (m.completed > 0 ? 100 : 0),
  }));

  const overallPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  // Weekly Achievement Leaderboard
  const weeklyLeaderboard = [...memberStats]
    .sort((a, b) => (b.weeklyCompleted - a.weeklyCompleted) || (b.completionPct - a.completionPct) || (b.completed - a.completed))
    .map((m, idx) => ({ ...m, rank: idx + 1 }));

  // Contribution Heatmap (last 26 weeks = 182 days, GitHub/LeetCode style)
  const dayCountsTotal = {};
  const memberDayCounts = {};
  for (const m of members) memberDayCounts[m.uid] = {};

  for (const act of activity) {
    const dk = act.dateKey || _dateKey(act.createdAt);
    dayCountsTotal[dk] = (dayCountsTotal[dk] || 0) + 1;
    if (act.actorUid && memberDayCounts[act.actorUid]) {
      memberDayCounts[act.actorUid][dk] = (memberDayCounts[act.actorUid][dk] || 0) + 1;
    }
  }

  const heatmapByMember = members.map(m => {
    const counts = memberDayCounts[m.uid] || {};
    const totalContributions = Object.values(counts).reduce((s, v) => s + v, 0);
    // Calculate current streak (consecutive days up to today or yesterday)
    let streak = 0;
    const cursor = new Date();
    for (let i = 0; i < 180; i++) {
      const k = cursor.toISOString().slice(0, 10);
      if (counts[k] > 0) {
        streak++;
      } else if (i > 0) {
        break;
      }
      cursor.setUTCDate(cursor.getUTCDate() - 1);
    }
    return {
      uid: m.uid,
      name: m.name,
      color: m.color,
      isLeader: m.uid === project.leaderUid,
      totalContributions,
      streak,
      days: counts,
    };
  });

  const totalContributions = Object.values(dayCountsTotal).reduce((s, v) => s + v, 0);
  const peakDailyOutput = Object.values(dayCountsTotal).reduce((max, v) => Math.max(max, v), 0);
  const teamStreak = heatmapByMember.reduce((max, m) => Math.max(max, m.streak), 0);

  return {
    dashboard: {
      totalTasks,
      completedTasks,
      inProgressTasks,
      inReviewTasks,
      todoTasks,
      pendingTasks: todoTasks + inReviewTasks,
      overdueTasks,
      overallPct,
    },
    memberStats,
    weeklyLeaderboard,
    contribution: {
      totalContributions,
      teamStreak,
      peakDailyOutput,
      members: heatmapByMember,
    },
  };
}

async function _loadFullProject(projectId, callerUid) {
  const projRef = db.collection('projects').doc(projectId);
  const projSnap = await projRef.get();
  if (!projSnap.exists) return { error: 'NOT_FOUND' };

  const project = { id: projSnap.id, ...projSnap.data() };
  const memberUids = Array.isArray(project.memberUids) ? project.memberUids : [];
  if (!memberUids.includes(callerUid)) return { error: 'FORBIDDEN' };

  const [tasksSnap, actSnap, joinSnap, ...userProfiles] = await Promise.all([
    projRef.collection('tasks').orderBy('createdAt', 'desc').get(),
    projRef.collection('activity').orderBy('createdAt', 'desc').limit(500).get(),
    project.leaderUid === callerUid
      ? projRef.collection('joinRequests').where('status', '==', 'pending').get()
      : Promise.resolve({ docs: [] }),
    ...memberUids.map(uid => _getUserProfile(uid)),
  ]);

  const colors = project.memberColors || {};
  const members = userProfiles.map((u, i) => ({
    ...u,
    color: colors[u.uid] || MEMBER_COLOR_PALETTE[i % MEMBER_COLOR_PALETTE.length],
    isLeader: u.uid === project.leaderUid,
  }));

  const nowMs = Date.now();
  const tasks = tasksSnap.docs.map(d => {
    const t = { id: d.id, ...d.data() };
    const isOverdue = _isTaskOverdue(t, nowMs);
    return {
      ...t,
      isOverdue,
      overdueLabel: isOverdue ? (t.status === 'in_progress' ? 'Overdue (In Progress)' : 'Overdue') : null,
    };
  });

  const activity = actSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const joinRequests = joinSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const analytics = _computeProjectAnalytics(project, members, tasks, activity);

  return {
    project,
    members,
    tasks,
    activity,
    joinRequests,
    ...analytics,
  };
}

/* ── Routes ──────────────────────────────────────────────────── */

// GET /api/projects — list all Task Planner projects for caller
router.get('/projects', tpReadLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const snap = await db.collection('projects').where('memberUids', 'array-contains', uid).get();
    const projects = [];
    for (const doc of snap.docs) {
      const p = { id: doc.id, ...doc.data() };
      const tasksSnap = await doc.ref.collection('tasks').get();
      const tasks = tasksSnap.docs.map(t => t.data());
      const total = tasks.length;
      const completed = tasks.filter(t => t.status === 'completed').length;
      const overdue = tasks.filter(t => _isTaskOverdue(t)).length;
      projects.push({
        id: p.id,
        name: p.name,
        description: p.description || '',
        status: p.status || 'in_progress',
        deadline: p.deadline || null,
        leaderUid: p.leaderUid,
        memberCount: (p.memberUids || []).length,
        totalTasks: total,
        completedTasks: completed,
        overdueTasks: overdue,
        completionPct: total > 0 ? Math.round((completed / total) * 100) : 0,
        createdAt: p.createdAt,
      });
    }
    projects.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    return res.json({ success: true, projects });
  } catch (e) {
    console.error('[TaskPlanner] GET /projects error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to load projects.' });
  }
});

// POST /api/projects — create a new Task Planner project (1 planner = 1 project)
router.post('/projects', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const deadline = req.body.deadline ? new Date(req.body.deadline).toISOString() : null;

    if (!name || name.length > 120) {
      return res.status(400).json({ success: false, error: 'Project name is required (max 120 chars).' });
    }

    const user = await _getUserProfile(uid);
    const projectId = 'proj_' + crypto.randomUUID().slice(0, 12);
    const inviteCode = _genInviteCode();
    const now = new Date().toISOString();

    const projectData = {
      id: projectId,
      name,
      description,
      deadline: (deadline && !isNaN(new Date(deadline).getTime())) ? deadline : null,
      status: 'in_progress',
      leaderUid: uid,
      memberUids: [uid],
      memberColors: { [uid]: MEMBER_COLOR_PALETTE[0] },
      inviteCode,
      lastOwnershipTransferAt: null,
      pendingTransfer: null,
      createdAt: now,
      updatedAt: now,
      doneAt: null,
    };

    await db.collection('projects').doc(projectId).set(projectData);
    await _logActivity(projectId, {
      type: 'project_created',
      actorUid: uid,
      actorName: user.name,
      message: `${user.name} created project "${name}"`,
      createdAt: now,
    });

    return res.status(201).json({ success: true, project: projectData });
  } catch (e) {
    console.error('[TaskPlanner] POST /projects error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to create project.' });
  }
});

// GET /api/projects/:id — full project workspace data
router.get('/projects/:id', tpReadLimiter, requireAuth, async (req, res) => {
  try {
    const data = await _loadFullProject(req.params.id, req.verifiedUid);
    if (data.error === 'NOT_FOUND') return res.status(404).json({ success: false, error: 'Project not found.' });
    if (data.error === 'FORBIDDEN') return res.status(403).json({ success: false, error: 'Access denied.' });
    return res.json({ success: true, ...data });
  } catch (e) {
    console.error('[TaskPlanner] GET /projects/:id error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to load project.' });
  }
});

// PATCH /api/projects/:id — leader updates project or marks Done / In Progress
router.patch('/projects/:id', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const projRef = db.collection('projects').doc(req.params.id);
    const snap = await projRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });

    const project = snap.data();
    if (project.leaderUid !== uid) {
      return res.status(403).json({ success: false, error: 'Only the Project Leader can modify project settings.' });
    }

    const { name, description, deadline, status, reopenConfirm } = req.body;
    if (project.status === 'done' && status !== 'in_progress' && !reopenConfirm) {
      return res.status(409).json({
        success: false,
        code: 'PROJECT_DONE_LOCKED',
        error: 'Project is marked Done. Move project back to In Progress to edit?',
      });
    }

    const user = await _getUserProfile(uid);
    const actLogs = [];
    const notifs = [];

    if (typeof name === 'string' && name.trim() && name.trim().slice(0, 120) !== project.name) {
      const nextName = name.trim().slice(0, 120);
      updates.name = nextName;
      actLogs.push({
        type: 'project_updated',
        prevValue: project.name,
        newValue: nextName,
        message: `${user.name} renamed project from "${project.name}" to "${nextName}"`,
      });
      notifs.push({
        type: 'project_updated',
        title: `Project Updated: ${nextName}`,
        body: `${user.name} renamed "${project.name}" to "${nextName}".`,
      });
    }
    if (typeof description === 'string' && description.trim() !== (project.description || '').trim()) {
      updates.description = description.trim();
      actLogs.push({
        type: 'project_updated',
        message: `${user.name} updated project description`,
      });
      notifs.push({
        type: 'project_updated',
        title: `Project Updated: ${updates.name || project.name}`,
        body: `${user.name} updated the project description.`,
      });
    }
    if (deadline !== undefined) {
      const nextDl = deadline ? new Date(deadline).toISOString() : null;
      if (nextDl !== (project.deadline || null)) {
        updates.deadline = nextDl;
        const prevStr = project.deadline ? new Date(project.deadline).toLocaleDateString() : 'None';
        const nextStr = nextDl ? new Date(nextDl).toLocaleDateString() : 'None';
        actLogs.push({
          type: 'project_deadline',
          prevValue: prevStr,
          newValue: nextStr,
          message: `${user.name} changed project deadline (${prevStr} → ${nextStr})`,
        });
        notifs.push({
          type: 'project_deadline',
          title: `Deadline Changed: ${updates.name || project.name}`,
          body: `${user.name} changed project deadline from ${prevStr} to ${nextStr}.`,
        });
      }
    }

    if (status === 'done' && project.status !== 'done') {
      updates.status = 'done';
      updates.doneAt = new Date().toISOString();
      actLogs.push({
        type: 'project_done',
        message: `${user.name} marked the project as Done (Read-Only)`,
      });
      notifs.push({
        type: 'project_done',
        title: `Project Completed: ${updates.name || project.name}`,
        body: `${user.name} marked "${updates.name || project.name}" as Done.`,
      });
    } else if ((status === 'in_progress' && project.status === 'done') || (project.status === 'done' && reopenConfirm)) {
      updates.status = 'in_progress';
      updates.doneAt = null;
      actLogs.push({
        type: 'project_reopened',
        message: `${user.name} reopened the project to In Progress`,
      });
      notifs.push({
        type: 'project_reopened',
        title: `Project Reopened: ${updates.name || project.name}`,
        body: `${user.name} reopened "${updates.name || project.name}" to In Progress.`,
      });
    }

    await projRef.update(updates);
    for (const log of actLogs) {
      await _logActivity(req.params.id, {
        ...log,
        actorUid: uid,
        actorName: user.name,
        actorEmail: user.email,
      });
    }
    for (const n of notifs) {
      await _notifyMembers(project.memberUids || [], uid, n.title, n.body, n.type, {
        projectId: req.params.id,
        actorUid: uid,
        actorName: user.name,
      });
    }

    _broadcastProjectEvent(req.params.id, 'project_updated', { status: updates.status || project.status });
    return res.json({ success: true, updates });
  } catch (e) {
    console.error('[TaskPlanner] PATCH /projects/:id error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to update project.' });
  }
});

// DELETE /api/projects/:id — leader only
router.delete('/projects/:id', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const projRef = db.collection('projects').doc(req.params.id);
    const snap = await projRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });
    if (snap.data().leaderUid !== uid) {
      return res.status(403).json({ success: false, error: 'Only the Project Leader can delete this project.' });
    }

    for (const sub of ['tasks', 'activity', 'joinRequests']) {
      const subSnap = await projRef.collection(sub).get();
      const batch = db.batch();
      subSnap.docs.forEach(d => batch.delete(d.ref));
      if (!subSnap.empty) await batch.commit();
    }
    await projRef.delete();
    _broadcastProjectEvent(req.params.id, 'project_deleted');
    return res.json({ success: true });
  } catch (e) {
    console.error('[TaskPlanner] DELETE /projects/:id error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to delete project.' });
  }
});

// POST /api/projects/join-by-code — request to join a project via 5-digit invite code
router.post('/projects/join-by-code', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const code = String(req.body.code || '').trim();
    if (!/^\d{5}$/.test(code)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 5-digit code.' });
    }

    const snap = await db.collection('projects').where('inviteCode', '==', code).limit(1).get();
    if (snap.empty) {
      return res.status(404).json({ success: false, error: 'No Task Planner project found with that code.' });
    }

    const projDoc = snap.docs[0];
    const project = projDoc.data();
    const memberUids = project.memberUids || [];

    if (memberUids.includes(uid)) {
      return res.json({ success: true, alreadyMember: true, projectId: projDoc.id, projectName: project.name });
    }

    const existingReq = await projDoc.ref.collection('joinRequests')
      .where('uid', '==', uid)
      .where('status', '==', 'pending')
      .limit(1)
      .get();

    if (!existingReq.empty) {
      return res.json({
        success: true,
        pendingApproval: true,
        projectId: projDoc.id,
        projectName: project.name,
        message: 'Join request already pending Project Leader approval.',
      });
    }

    const user = await _getUserProfile(uid);
    const reqId = crypto.randomUUID();
    await projDoc.ref.collection('joinRequests').doc(reqId).set({
      id: reqId,
      uid,
      name: user.name,
      email: user.email,
      status: 'pending',
      requestedAt: new Date().toISOString(),
    });

    await _sendNotification(
      project.leaderUid,
      `Join Request: ${project.name}`,
      `${user.name} requested to join your Task Planner project "${project.name}".`,
      'project_join_request',
      { projectId: projDoc.id, requestId: reqId }
    );

    _broadcastProjectEvent(projDoc.id, 'join_request', { uid, name: user.name });
    return res.json({
      success: true,
      pendingApproval: true,
      projectId: projDoc.id,
      projectName: project.name,
      message: 'Join request sent! Waiting for Project Leader approval.',
    });
  } catch (e) {
    console.error('[TaskPlanner] POST /projects/join-by-code error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to process join request.' });
  }
});

// POST /api/projects/:id/join-requests/:reqId/respond — leader approves or rejects
router.post('/projects/:id/join-requests/:reqId/respond', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const action = req.body.action; // 'approve' | 'reject'
    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({ success: false, error: 'Invalid action.' });
    }

    const projRef = db.collection('projects').doc(req.params.id);
    const projSnap = await projRef.get();
    if (!projSnap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });

    const project = projSnap.data();
    if (project.leaderUid !== uid) {
      return res.status(403).json({ success: false, error: 'Only the Project Leader can approve join requests.' });
    }

    const reqRef = projRef.collection('joinRequests').doc(req.params.reqId);
    const reqSnap = await reqRef.get();
    if (!reqSnap.exists) return res.status(404).json({ success: false, error: 'Join request not found.' });

    const joinReq = reqSnap.data();
    if (joinReq.status !== 'pending') {
      return res.status(400).json({ success: false, error: 'Join request already processed.' });
    }

    await reqRef.update({ status: action === 'approve' ? 'approved' : 'rejected', processedAt: new Date().toISOString() });

    if (action === 'approve') {
      const memberUids = Array.isArray(project.memberUids) ? [...project.memberUids] : [];
      const memberColors = { ...(project.memberColors || {}) };
      if (!memberUids.includes(joinReq.uid)) {
        memberUids.push(joinReq.uid);
        memberColors[joinReq.uid] = _assignMemberColor(memberColors);
      }
      await projRef.update({ memberUids, memberColors, updatedAt: new Date().toISOString() });

      await _logActivity(req.params.id, {
        type: 'member_joined',
        actorUid: joinReq.uid,
        actorName: joinReq.name,
        message: `${joinReq.name} joined the project`,
      });

      await _sendNotification(
        joinReq.uid,
        `Approved: ${project.name}`,
        `Your request to join "${project.name}" was approved by the Project Leader.`,
        'project_join_approved',
        { projectId: req.params.id }
      );
    } else {
      await _sendNotification(
        joinReq.uid,
        `Request Declined: ${project.name}`,
        `Your request to join "${project.name}" was declined.`,
        'project_join_rejected',
        { projectId: req.params.id }
      );
    }

    _broadcastProjectEvent(req.params.id, 'members_updated');
    return res.json({ success: true });
  } catch (e) {
    console.error('[TaskPlanner] respond join request error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to respond to join request.' });
  }
});

// DELETE /api/projects/:id/members/:memberId — leader removes member, unassigns their tasks, keeps history
router.delete('/projects/:id/members/:memberId', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const memberId = req.params.memberId;
    const projRef = db.collection('projects').doc(req.params.id);
    const projSnap = await projRef.get();
    if (!projSnap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });

    const project = projSnap.data();
    if (project.leaderUid !== uid) {
      return res.status(403).json({ success: false, error: 'Only the Project Leader can remove members.' });
    }
    if (memberId === project.leaderUid) {
      return res.status(400).json({ success: false, error: 'Project Leader cannot be removed.' });
    }

    const memberUids = (project.memberUids || []).filter(id => id !== memberId);
    await projRef.update({ memberUids, updatedAt: new Date().toISOString() });

    // Unassign removed member from tasks while keeping activity history intact
    const tasksSnap = await projRef.collection('tasks').where('assigneeUids', 'array-contains', memberId).get();
    if (!tasksSnap.empty) {
      const batch = db.batch();
      tasksSnap.docs.forEach(doc => {
        const nextAssignees = (doc.data().assigneeUids || []).filter(id => id !== memberId);
        batch.update(doc.ref, { assigneeUids: nextAssignees, updatedAt: new Date().toISOString() });
      });
      await batch.commit();
    }

    const removedUser = await _getUserProfile(memberId);
    const leader = await _getUserProfile(uid);
    await _logActivity(req.params.id, {
      type: 'member_removed',
      actorUid: uid,
      actorName: leader.name,
      actorEmail: leader.email,
      targetUid: memberId,
      message: `${leader.name} removed ${removedUser.name}; their tasks were unassigned`,
    });
    await _sendNotification(
      memberId,
      `Removed from Project: ${project.name}`,
      `${leader.name} removed you from "${project.name}".`,
      'member_removed',
      { projectId: req.params.id, actorUid: uid, actorName: leader.name }
    );
    await _notifyMembers(
      memberUids,
      uid,
      `Member Removed: ${project.name}`,
      `${leader.name} removed ${removedUser.name} from "${project.name}".`,
      'member_removed',
      { projectId: req.params.id, actorUid: uid, actorName: leader.name }
    );

    _broadcastProjectEvent(req.params.id, 'members_updated');
    return res.json({ success: true });
  } catch (e) {
    console.error('[TaskPlanner] remove member error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to remove member.' });
  }
});

// POST /api/projects/:id/transfer-ownership — leader sends ownership transfer request (once per 7 days)
router.post('/projects/:id/transfer-ownership', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const toUid = String(req.body.toUid || '').trim();
    const projRef = db.collection('projects').doc(req.params.id);
    const projSnap = await projRef.get();
    if (!projSnap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });

    const project = projSnap.data();
    if (project.leaderUid !== uid) {
      return res.status(403).json({ success: false, error: 'Only the Project Leader can transfer ownership.' });
    }
    if (!toUid || toUid === uid || !(project.memberUids || []).includes(toUid)) {
      return res.status(400).json({ success: false, error: 'Select a valid project member.' });
    }
    if (project.lastOwnershipTransferAt) {
      const elapsed = Date.now() - new Date(project.lastOwnershipTransferAt).getTime();
      if (elapsed < ONE_WEEK_MS) {
        const daysLeft = Math.ceil((ONE_WEEK_MS - elapsed) / (24 * 60 * 60 * 1000));
        return res.status(429).json({
          success: false,
          error: `Ownership transfer is limited to once every 7 days. Try again in ${daysLeft} day(s).`,
        });
      }
    }

    const fromUser = await _getUserProfile(uid);
    const toUser = await _getUserProfile(toUid);
    const pendingTransfer = {
      fromUid: uid,
      fromName: fromUser.name,
      toUid,
      toName: toUser.name,
      requestedAt: new Date().toISOString(),
    };

    await projRef.update({ pendingTransfer, updatedAt: new Date().toISOString() });
    await _logActivity(req.params.id, {
      type: 'ownership_requested',
      actorUid: uid,
      actorName: fromUser.name,
      message: `${fromUser.name} requested ownership transfer to ${toUser.name}`,
    });

    await _sendNotification(
      toUid,
      `Leadership Transfer: ${project.name}`,
      `${fromUser.name} invited you to become Project Leader for "${project.name}". Open the project to accept or decline.`,
      'ownership_transfer',
      { projectId: req.params.id }
    );

    _broadcastProjectEvent(req.params.id, 'ownership_updated');
    return res.json({ success: true, pendingTransfer });
  } catch (e) {
    console.error('[TaskPlanner] transfer ownership error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to request ownership transfer.' });
  }
});

// POST /api/projects/:id/transfer-ownership/respond — recipient accepts or declines
router.post('/projects/:id/transfer-ownership/respond', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const accept = Boolean(req.body.accept);
    const projRef = db.collection('projects').doc(req.params.id);
    const projSnap = await projRef.get();
    if (!projSnap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });

    const project = projSnap.data();
    const pending = project.pendingTransfer;
    if (!pending || pending.toUid !== uid) {
      return res.status(403).json({ success: false, error: 'No pending ownership transfer for you.' });
    }

    const now = new Date().toISOString();
    if (accept) {
      await projRef.update({
        leaderUid: uid,
        pendingTransfer: null,
        lastOwnershipTransferAt: now,
        updatedAt: now,
      });
      await _logActivity(req.params.id, {
        type: 'ownership_transferred',
        actorUid: uid,
        actorName: pending.toName,
        message: `${pending.toName} accepted leadership from ${pending.fromName} (roles swapped)`,
      });
      await _sendNotification(
        pending.fromUid,
        `Ownership Accepted: ${project.name}`,
        `${pending.toName} accepted Project Leader role for "${project.name}".`,
        'ownership_accepted',
        { projectId: req.params.id }
      );
    } else {
      await projRef.update({ pendingTransfer: null, updatedAt: now });
      await _sendNotification(
        pending.fromUid,
        `Ownership Declined: ${project.name}`,
        `${pending.toName} declined the Project Leader transfer for "${project.name}".`,
        'ownership_declined',
        { projectId: req.params.id }
      );
    }

    _broadcastProjectEvent(req.params.id, 'ownership_updated');
    return res.json({ success: true, accepted: accept });
  } catch (e) {
    console.error('[TaskPlanner] respond ownership error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to respond to ownership transfer.' });
  }
});

// POST /api/projects/:id/tasks — create a task
router.post('/projects/:id/tasks', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const projRef = db.collection('projects').doc(req.params.id);
    const projSnap = await projRef.get();
    if (!projSnap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });

    const project = projSnap.data();
    const memberUids = project.memberUids || [];
    if (!memberUids.includes(uid)) return res.status(403).json({ success: false, error: 'Access denied.' });

    if (project.status === 'done') {
      if (project.leaderUid === uid && req.body.reopenConfirm) {
        await projRef.update({ status: 'in_progress', doneAt: null, updatedAt: new Date().toISOString() });
      } else {
        return res.status(409).json({
          success: false,
          code: project.leaderUid === uid ? 'PROJECT_DONE_LOCKED' : 'PROJECT_READ_ONLY',
          error: project.leaderUid === uid
            ? 'Project is marked Done. Move project back to In Progress to add tasks?'
            : 'Project is marked Done (Read-Only).',
        });
      }
    }

    const title = String(req.body.title || '').trim();
    if (!title || title.length > 200) {
      return res.status(400).json({ success: false, error: 'Task title is required (max 200 chars).' });
    }

    const description = String(req.body.description || '').trim();
    const priority = VALID_PRIORITIES.includes(req.body.priority) ? req.body.priority : 'medium';
    const difficulty = VALID_DIFFICULTIES.includes(req.body.difficulty) ? req.body.difficulty : 'medium';
    const initialStatus = (req.body.status === 'in_progress' || req.body.status === 'todo') ? req.body.status : 'todo';
    const startDate = req.body.startDate ? new Date(req.body.startDate).toISOString() : null;
    const deadline = req.body.deadline ? new Date(req.body.deadline).toISOString() : null;
    const rawAssignees = Array.isArray(req.body.assigneeUids) ? req.body.assigneeUids : [];
    const assigneeUids = [...new Set(rawAssignees.filter(id => memberUids.includes(id)))];

    const existingTasks = await projRef.collection('tasks').get();
    const taskCode = `TASK-${101 + existingTasks.size}`;
    const taskId = 'task_' + crypto.randomUUID().slice(0, 12);
    const now = new Date().toISOString();
    const user = await _getUserProfile(uid);

    const taskData = {
      id: taskId,
      code: taskCode,
      title,
      description,
      assigneeUids,
      status: initialStatus,
      priority,
      difficulty,
      startDate: (startDate && !isNaN(new Date(startDate).getTime())) ? startDate : null,
      deadline: (deadline && !isNaN(new Date(deadline).getTime())) ? deadline : null,
      createdByUid: uid,
      createdAt: now,
      updatedAt: now,
      completedByUid: null,
      completedByName: null,
      completedAt: null,
      approvedByUid: null,
      approvedAt: null,
    };

    await projRef.collection('tasks').doc(taskId).set(taskData);
    await _logActivity(req.params.id, {
      type: 'task_created',
      taskId,
      taskTitle: title,
      actorUid: uid,
      actorName: user.name,
      actorEmail: user.email,
      message: `${user.name} created task ${taskCode}: "${title}"${assigneeUids.length === 0 ? ' (Unassigned)' : ''}`,
      createdAt: now,
    });

    for (const aUid of assigneeUids) {
      if (aUid !== uid) {
        await _sendNotification(
          aUid,
          `New Task Assigned: ${project.name}`,
          `${user.name} assigned "${title}" to you.`,
          'task_assigned',
          { projectId: req.params.id, taskId, actorUid: uid, actorName: user.name }
        );
      }
    }
    const nonAssigneeMembers = memberUids.filter(id => id !== uid && !assigneeUids.includes(id));
    await _notifyMembers(
      nonAssigneeMembers,
      uid,
      `New Task Created: ${project.name}`,
      `${user.name} created task "${title}".`,
      'task_created',
      { projectId: req.params.id, taskId, actorUid: uid, actorName: user.name }
    );

    _broadcastProjectEvent(req.params.id, 'tasks_updated', { taskId });
    return res.status(201).json({ success: true, task: taskData });
  } catch (e) {
    console.error('[TaskPlanner] POST /tasks error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to create task.' });
  }
});

// PATCH /api/projects/:id/tasks/:taskId — update task / status / submit for review / leader approve or reopen
router.patch('/projects/:id/tasks/:taskId', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const projRef = db.collection('projects').doc(req.params.id);
    const [projSnap, taskSnap] = await Promise.all([
      projRef.get(),
      projRef.collection('tasks').doc(req.params.taskId).get(),
    ]);

    if (!projSnap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });
    if (!taskSnap.exists) return res.status(404).json({ success: false, error: 'Task not found.' });

    const project = projSnap.data();
    const task = taskSnap.data();
    const isLeader = project.leaderUid === uid;
    const isAssignee = Array.isArray(task.assigneeUids) && task.assigneeUids.includes(uid);

    if (!(project.memberUids || []).includes(uid)) {
      return res.status(403).json({ success: false, error: 'Access denied.' });
    }

    if (project.status === 'done') {
      if (isLeader && req.body.reopenConfirm) {
        await projRef.update({ status: 'in_progress', doneAt: null, updatedAt: new Date().toISOString() });
      } else {
        return res.status(409).json({
          success: false,
          code: isLeader ? 'PROJECT_DONE_LOCKED' : 'PROJECT_READ_ONLY',
          error: isLeader
            ? 'Project is marked Done. Move project back to In Progress to edit?'
            : 'Project is marked Done (Read-Only).',
        });
      }
    }

    const user = await _getUserProfile(uid);
    const now = new Date().toISOString();
    const updates = { updatedAt: now };
    const activities = [];
    const notifs = [];
    const taskTitleFinal = (isLeader && typeof req.body.title === 'string' && req.body.title.trim())
      ? req.body.title.trim().slice(0, 200)
      : task.title;

    // Leader-only fields
    if (isLeader) {
      if (typeof req.body.title === 'string' && req.body.title.trim() && req.body.title.trim().slice(0, 200) !== task.title) {
        updates.title = taskTitleFinal;
        activities.push({
          type: 'task_edited',
          prevValue: task.title,
          newValue: taskTitleFinal,
          message: `${user.name} renamed task "${task.title}" to "${taskTitleFinal}"`,
        });
        notifs.push({
          type: 'task_edited',
          title: `Task Edited: ${project.name}`,
          body: `${user.name} renamed "${task.title}" to "${taskTitleFinal}".`,
        });
      }
      if (VALID_PRIORITIES.includes(req.body.priority) && req.body.priority !== task.priority) {
        updates.priority = req.body.priority;
        activities.push({
          type: 'task_priority',
          prevValue: task.priority,
          newValue: req.body.priority,
          message: `${user.name} changed priority on "${taskTitleFinal}" (${task.priority} → ${req.body.priority})`,
        });
        notifs.push({
          type: 'task_priority',
          title: `Priority Changed: ${taskTitleFinal}`,
          body: `${user.name} changed priority from ${task.priority} to ${req.body.priority} in ${project.name}.`,
        });
      }
      if (VALID_DIFFICULTIES.includes(req.body.difficulty) && req.body.difficulty !== task.difficulty) {
        updates.difficulty = req.body.difficulty;
        activities.push({
          type: 'task_edited',
          prevValue: task.difficulty,
          newValue: req.body.difficulty,
          message: `${user.name} changed difficulty on "${taskTitleFinal}" (${task.difficulty} → ${req.body.difficulty})`,
        });
      }
      if (req.body.startDate !== undefined) {
        const nextStart = req.body.startDate ? new Date(req.body.startDate).toISOString() : null;
        if (nextStart !== (task.startDate || null)) {
          updates.startDate = nextStart;
          activities.push({
            type: 'task_edited',
            message: `${user.name} updated start date on "${taskTitleFinal}"`,
          });
        }
      }
      if (req.body.deadline !== undefined) {
        const nextDl = req.body.deadline ? new Date(req.body.deadline).toISOString() : null;
        if (nextDl !== (task.deadline || null)) {
          updates.deadline = nextDl;
          const prevStr = task.deadline ? new Date(task.deadline).toLocaleDateString() : 'None';
          const nextStr = nextDl ? new Date(nextDl).toLocaleDateString() : 'None';
          activities.push({
            type: 'task_deadline',
            prevValue: prevStr,
            newValue: nextStr,
            message: `${user.name} changed deadline on "${taskTitleFinal}" (${prevStr} → ${nextStr})`,
          });
          notifs.push({
            type: 'task_deadline',
            title: `Deadline Updated: ${taskTitleFinal}`,
            body: `${user.name} changed deadline from ${prevStr} to ${nextStr} in ${project.name}.`,
          });
        }
      }
      if (Array.isArray(req.body.assigneeUids)) {
        const memberSet = new Set(project.memberUids || []);
        const prevAssignees = Array.isArray(task.assigneeUids) ? task.assigneeUids : [];
        const nextAssignees = [...new Set(req.body.assigneeUids.filter(id => memberSet.has(id)))];
        const added = nextAssignees.filter(id => !prevAssignees.includes(id));
        const removed = prevAssignees.filter(id => !nextAssignees.includes(id));

        if (added.length > 0 || removed.length > 0) {
          updates.assigneeUids = nextAssignees;
          const addedProfiles = await Promise.all(added.map(id => _getUserProfile(id)));
          const removedProfiles = await Promise.all(removed.map(id => _getUserProfile(id)));
          if (added.length > 0) {
            const names = addedProfiles.map(p => p.name).join(', ');
            const actType = prevAssignees.length === 0 ? 'task_assigned' : 'task_assigned';
            activities.push({
              type: actType,
              message: `${user.name} assigned ${names} to "${taskTitleFinal}"`,
            });
            for (const p of addedProfiles) {
              if (p.uid !== uid) {
                await _sendNotification(
                  p.uid,
                  `Task Assigned: ${project.name}`,
                  `${user.name} assigned "${taskTitleFinal}" to you.`,
                  'task_assigned',
                  { projectId: req.params.id, taskId: task.id, actorUid: uid, actorName: user.name }
                );
              }
            }
          }
          if (removed.length > 0) {
            const names = removedProfiles.map(p => p.name).join(', ');
            activities.push({
              type: 'task_unassigned',
              message: `${user.name} removed ${names} from "${taskTitleFinal}"`,
            });
            for (const p of removedProfiles) {
              if (p.uid !== uid) {
                await _sendNotification(
                  p.uid,
                  `Unassigned from Task: ${project.name}`,
                  `${user.name} removed you from "${taskTitleFinal}".`,
                  'task_unassigned',
                  { projectId: req.params.id, taskId: task.id, actorUid: uid, actorName: user.name }
                );
              }
            }
          }
        }
      }
    }

    // Description update (assigned member or leader)
    if (typeof req.body.description === 'string') {
      if (!isLeader && !isAssignee) {
        return res.status(403).json({ success: false, error: 'Only assigned members can update this task.' });
      }
      if (req.body.description.trim() !== (task.description || '').trim()) {
        updates.description = req.body.description.trim();
        activities.push({
          type: 'progress_note',
          message: `${user.name} updated progress description on "${taskTitleFinal}"`,
        });
        notifs.push({
          type: 'progress_note',
          title: `Task Progress Updated: ${taskTitleFinal}`,
          body: `${user.name} updated the task description in ${project.name}.`,
        });
      }
    }

    // Status transitions
    if (req.body.status && VALID_STATUSES.includes(req.body.status) && req.body.status !== task.status) {
      const nextStatus = req.body.status;

      if (nextStatus === 'in_review') {
        if (!isAssignee) {
          return res.status(403).json({ success: false, error: 'Only the assigned member can submit this task for review.' });
        }
        updates.status = 'in_review';
        updates.completedByUid = uid;
        updates.completedByName = user.name;
        updates.completedAt = now;
        activities.push({
          type: 'submitted_review',
          prevValue: task.status,
          newValue: 'in_review',
          message: `${user.name} submitted "${taskTitleFinal}" for review`,
        });
        notifs.push({
          type: 'task_review',
          title: `Ready for Review: ${project.name}`,
          body: `${user.name} submitted "${taskTitleFinal}" for review.`,
        });
      } else if (nextStatus === 'completed') {
        if (!isLeader) {
          return res.status(403).json({ success: false, error: 'Only the Project Leader can approve and mark a task Completed.' });
        }
        updates.status = 'completed';
        updates.approvedByUid = uid;
        updates.approvedAt = now;
        if (!task.completedByUid) {
          updates.completedByUid = uid;
          updates.completedByName = user.name;
          updates.completedAt = now;
        }
        activities.push({
          type: 'task_approved',
          prevValue: task.status,
          newValue: 'completed',
          message: `${user.name} approved "${taskTitleFinal}" as Completed`,
        });
        notifs.push({
          type: 'task_completed',
          title: `Task Completed: ${project.name}`,
          body: `${user.name} marked "${taskTitleFinal}" as Completed.`,
        });
      } else if (nextStatus === 'todo' || nextStatus === 'in_progress') {
        if (!isLeader && !isAssignee) {
          return res.status(403).json({ success: false, error: 'Only assigned members or the Project Leader can change task status.' });
        }
        updates.status = nextStatus;
        if (task.status === 'completed' || task.status === 'in_review') {
          updates.approvedByUid = null;
          updates.approvedAt = null;
          activities.push({
            type: 'task_reopened',
            prevValue: task.status,
            newValue: nextStatus,
            message: `${user.name} reopened "${taskTitleFinal}" to ${nextStatus === 'in_progress' ? 'In Progress' : 'To Do'}`,
          });
          notifs.push({
            type: 'task_reopened',
            title: `Task Reopened: ${project.name}`,
            body: `${user.name} reopened "${taskTitleFinal}".`,
          });
        } else {
          const isToInProg = nextStatus === 'in_progress';
          activities.push({
            type: 'status_changed',
            prevValue: task.status,
            newValue: nextStatus,
            message: `${user.name} moved "${taskTitleFinal}" to ${isToInProg ? 'In Progress' : 'To Do'}`,
          });
          notifs.push({
            type: isToInProg ? 'task_in_progress' : 'task_status',
            title: `Task Status Updated: ${project.name}`,
            body: `${user.name} moved "${taskTitleFinal}" to ${isToInProg ? 'In Progress' : 'To Do'}.`,
          });
        }
      }
    }

    await taskSnap.ref.update(updates);
    for (const act of activities) {
      await _logActivity(req.params.id, {
        type: act.type,
        taskId: task.id,
        taskTitle: taskTitleFinal,
        actorUid: uid,
        actorName: user.name,
        actorEmail: user.email,
        prevValue: act.prevValue !== undefined ? act.prevValue : null,
        newValue: act.newValue !== undefined ? act.newValue : null,
        message: act.message,
        createdAt: now,
      });
    }
    for (const n of notifs) {
      await _notifyMembers(project.memberUids || [], uid, n.title, n.body, n.type, {
        projectId: req.params.id,
        taskId: task.id,
        actorUid: uid,
        actorName: user.name,
      });
    }

    _broadcastProjectEvent(req.params.id, 'tasks_updated', { taskId: task.id });
    return res.json({ success: true, updates });
  } catch (e) {
    console.error('[TaskPlanner] PATCH /tasks/:taskId error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to update task.' });
  }
});

// POST /api/projects/:id/tasks/:taskId/notes — add progress note
router.post('/projects/:id/tasks/:taskId/notes', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const note = String(req.body.note || '').trim();
    if (!note) return res.status(400).json({ success: false, error: 'Progress note cannot be empty.' });

    const projRef = db.collection('projects').doc(req.params.id);
    const [projSnap, taskSnap] = await Promise.all([
      projRef.get(),
      projRef.collection('tasks').doc(req.params.taskId).get(),
    ]);
    if (!projSnap.exists || !taskSnap.exists) {
      return res.status(404).json({ success: false, error: 'Project or task not found.' });
    }

    const project = projSnap.data();
    const task = taskSnap.data();
    const isLeader = project.leaderUid === uid;
    const isAssignee = Array.isArray(task.assigneeUids) && task.assigneeUids.includes(uid);
    if (!isLeader && !isAssignee) {
      return res.status(403).json({ success: false, error: 'Only assigned members or the Project Leader can post progress notes.' });
    }
    if (project.status === 'done') {
      return res.status(409).json({ success: false, error: 'Project is marked Done (Read-Only).' });
    }

    const user = await _getUserProfile(uid);
    const act = await _logActivity(req.params.id, {
      type: 'progress_note',
      taskId: task.id,
      taskTitle: task.title,
      actorUid: uid,
      actorName: user.name,
      message: `${user.name} posted progress update: "${note}"`,
    });

    _broadcastProjectEvent(req.params.id, 'tasks_updated', { taskId: task.id });
    return res.json({ success: true, activity: act });
  } catch (e) {
    console.error('[TaskPlanner] POST /notes error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to post progress note.' });
  }
});

// DELETE /api/projects/:id/tasks/:taskId — leader only
router.delete('/projects/:id/tasks/:taskId', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const projRef = db.collection('projects').doc(req.params.id);
    const [projSnap, taskSnap] = await Promise.all([
      projRef.get(),
      projRef.collection('tasks').doc(req.params.taskId).get(),
    ]);
    if (!projSnap.exists || !taskSnap.exists) {
      return res.status(404).json({ success: false, error: 'Project or task not found.' });
    }
    if (projSnap.data().leaderUid !== uid) {
      return res.status(403).json({ success: false, error: 'Only the Project Leader can delete tasks.' });
    }

    const project = projSnap.data();
    const task = taskSnap.data();
    const user = await _getUserProfile(uid);
    await taskSnap.ref.delete();
    await _logActivity(req.params.id, {
      type: 'task_deleted',
      taskId: task.id,
      taskTitle: task.title,
      actorUid: uid,
      actorName: user.name,
      actorEmail: user.email,
      message: `${user.name} deleted task "${task.title}"`,
    });
    await _notifyMembers(
      project.memberUids || [],
      uid,
      `Task Deleted: ${project.name}`,
      `${user.name} deleted "${task.title}".`,
      'task_deleted',
      { projectId: req.params.id, taskId: task.id, actorUid: uid, actorName: user.name }
    );

    _broadcastProjectEvent(req.params.id, 'tasks_updated', { taskId: task.id });
    return res.json({ success: true });
  } catch (e) {
    console.error('[TaskPlanner] DELETE /tasks/:taskId error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to delete task.' });
  }
});

// POST /api/projects/:id/reminders/check — check approaching/overdue deadlines & emit CoLearn notifications
router.post('/projects/:id/reminders/check', tpWriteLimiter, requireAuth, async (req, res) => {
  try {
    const uid = req.verifiedUid;
    const projRef = db.collection('projects').doc(req.params.id);
    const projSnap = await projRef.get();
    if (!projSnap.exists) return res.status(404).json({ success: false, error: 'Project not found.' });

    const project = projSnap.data();
    if (!(project.memberUids || []).includes(uid)) {
      return res.status(403).json({ success: false, error: 'Access denied.' });
    }

    const tasksSnap = await projRef.collection('tasks').get();
    const nowMs = Date.now();
    const todayKey = _dateKey();
    let sent = 0;

    for (const doc of tasksSnap.docs) {
      const t = doc.data();
      if (t.status === 'completed' || !t.deadline) continue;
      const dlMs = new Date(t.deadline).getTime();
      if (isNaN(dlMs)) continue;

      const hoursLeft = (dlMs - nowMs) / (1000 * 60 * 60);
      const isOverdue = dlMs < nowMs;
      const isApproaching = !isOverdue && hoursLeft <= 24;

      if (!isOverdue && !isApproaching) continue;
      if (t.lastReminderKey === `${todayKey}:${isOverdue ? 'overdue' : 'due24'}`) continue;

      const targets = new Set([...(t.assigneeUids || []), project.leaderUid]);
      const title = isOverdue ? `Overdue Task: ${t.title}` : `Deadline Approaching: ${t.title}`;
      const msg = isOverdue
        ? `"${t.title}" in ${project.name} is past its deadline.`
        : `"${t.title}" in ${project.name} is due within 24 hours.`;

      for (const targetUid of targets) {
        await _sendNotification(targetUid, title, msg, isOverdue ? 'task_overdue' : 'task_reminder', {
          projectId: req.params.id,
          taskId: t.id,
        });
      }
      await doc.ref.update({ lastReminderKey: `${todayKey}:${isOverdue ? 'overdue' : 'due24'}` });
      sent++;
    }

    return res.json({ success: true, remindersSent: sent });
  } catch (e) {
    console.error('[TaskPlanner] reminders check error:', e.message);
    return res.status(500).json({ success: false, error: 'Failed to check reminders.' });
  }
});

// GET /api/projects/:id/stream — real-time SSE stream for Task Planner updates
router.get('/projects/:id/stream', requireAuth, async (req, res) => {
  const projectId = req.params.id;
  const uid = req.verifiedUid;

  try {
    const snap = await db.collection('projects').doc(projectId).get();
    if (!snap.exists || !(snap.data().memberUids || []).includes(uid)) {
      return res.status(403).end();
    }
  } catch (_) {
    return res.status(500).end();
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`event: connected\ndata: ${JSON.stringify({ projectId })}\n\n`);

  if (!_tpSseClients.has(projectId)) _tpSseClients.set(projectId, new Set());
  _tpSseClients.get(projectId).add(res);

  const keepAlive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch (_) {}
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    const set = _tpSseClients.get(projectId);
    if (set) {
      set.delete(res);
      if (set.size === 0) _tpSseClients.delete(projectId);
    }
  });
});

module.exports = router;
