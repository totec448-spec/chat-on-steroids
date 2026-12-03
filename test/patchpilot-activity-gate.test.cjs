'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const source = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');

function extract(name) {
  const start = source.indexOf('  function ' + name + '(');
  const end = source.indexOf('\n  }', start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end + 4);
}

const logic = extract('appAllowsHistoryRetry') + '\n' + extract('recoverConversationLoad') +
  '\nrecoverConversationLoad(now);';
const route = 'conversation', now = 200000;
const affirmative = {conversationId: route, visit: 1, entry: 'entry', at: now - 100, until: 0};
const scenarios = [
  ['fresh idle', null, 0],
  ['stale idle', null, 0],
  ['no Bridge reply after timeout', null, 0],
  ['first Bridge pull failed before timeout', null, 0],
  ['fresh pending work', affirmative, 1],
  ['fresh pending work during provider hold', affirmative, 0,
    { pendingHistoryRateLimit: { conversationId: route, retryAt: now + 1 } }],
  ['expired affirmative permission', { ...affirmative, at: now - 120001 }, 0],
  ['stale activity generation with same URL and entry key', affirmative, 0, {activityEpoch: 3}],
  ['Stop after activity started', affirmative, 0, {stopRequestedAt: now - 50}]
];
for (const [name, appHistoryRetry, expected, overrides] of scenarios) {
  test(name, () => {
    let actual = 0;
    runInNewContext(logic, {
      now, appHistoryRetry, activityEpoch: 1, activityNavigation: {currentEntry: {key: 'entry'}},
      CLF_DOM: { conversationId: () => route, conversationLoadFailure: () => ({click() { actual++; }}) },
      APP_HISTORY_RETRY_FRESH_MS: 120000, stopRequestedAt: 0, pendingHistoryRateLimit: null,
      historyRetryHeldToldAt: now, loadFailureRoute: route, loadFailureSince: now - 5000,
      loadFailureToldAt: now, loadFailureLastPress: 0, loadFailureRetries: 0, loadFailureLimited: false,
      loadFailureStored: false, LOAD_FAILURE_SETTLE_MS: 5000, LOAD_FAILURE_BACKOFF_MS: [0, 15000],
      LOAD_FAILURE_LIMITED_MEMORY_MS: 4500000, ...overrides
    }, {timeout: 1000});
    assert.equal(actual, expected);
  });
}
