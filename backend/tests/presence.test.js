'use strict';
/**
 * presence.test.js – Unit tests for multi-session suite presence store
 * ───────────────────────────────────────────────────────────────────────────
 * Uses Node built-in test runner (zero extra dependencies).
 * Run with: node --test backend/tests/presence.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const presenceStore = require('../models/presenceStore');

describe('Multi-session Suite Presence Store', () => {
  test('marks user online when a session connects and preserves suite isolation', () => {
    const suiteA = 'suite_test_a_' + Date.now();
    const suiteB = 'suite_test_b_' + Date.now();

    const res = presenceStore.updatePresenceSession({
      suiteId: suiteA,
      uid: 'user_1',
      sessionId: 'tab_1',
      status: 'online',
      name: 'Alice',
      isHost: true,
    });

    assert.equal(res.changed, true);
    assert.equal(res.presence.user_1.online, true);
    assert.equal(res.presence.user_1.sessionCount, 1);
    assert.deepEqual(presenceStore.getSuitePresence(suiteB), {});

    presenceStore.updatePresenceSession({
      suiteId: suiteA,
      uid: 'user_1',
      sessionId: 'tab_1',
      status: 'offline',
    });
  });

  test('keeps user online when one tab closes while another session remains active', () => {
    const suiteId = 'suite_test_multi_' + Date.now();

    presenceStore.updatePresenceSession({
      suiteId,
      uid: 'user_2',
      sessionId: 'tab_1',
      status: 'online',
      name: 'Bob',
      isHost: false,
    });
    const second = presenceStore.updatePresenceSession({
      suiteId,
      uid: 'user_2',
      sessionId: 'tab_2',
      status: 'online',
      name: 'Bob',
      isHost: false,
    });
    assert.equal(second.presence.user_2.sessionCount, 2);

    // Close only tab_1 -> user_2 should remain online with sessionCount 1
    const afterFirstClose = presenceStore.updatePresenceSession({
      suiteId,
      uid: 'user_2',
      sessionId: 'tab_1',
      status: 'offline',
    });
    assert.equal(afterFirstClose.changed, false);
    assert.equal(afterFirstClose.presence.user_2.online, true);
    assert.equal(afterFirstClose.presence.user_2.sessionCount, 1);

    // Close tab_2 -> user_2 should now transition offline
    const afterSecondClose = presenceStore.updatePresenceSession({
      suiteId,
      uid: 'user_2',
      sessionId: 'tab_2',
      status: 'offline',
    });
    assert.equal(afterSecondClose.changed, true);
    assert.equal(afterSecondClose.presence.user_2, undefined);
  });
});
