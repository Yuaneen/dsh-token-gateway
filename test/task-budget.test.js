import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveConfig } from '../src/config.js';
import { createGateway, formatTasks } from '../src/gateway.js';
import { Ledger } from '../src/ledger.js';

const ZONE = 'Asia/Shanghai';
const T = Date.parse('2026-11-16T10:00:00+08:00'); // Monday peak
const CAP = 0.0694444444; // 0.5 CNY at the default 7.2 display rate

const usageChunk = {
  type: 'usage',
  usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
};

function upstream() {
  return (async function* () {
    yield usageChunk;
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

function collect(iterable) {
  return (async () => {
    const chunks = [];
    for await (const chunk of iterable) chunks.push(chunk);
    return chunks;
  })();
}

function config(overrides = {}) {
  return resolveConfig({
    budgets: { session: 10, daily: 50, monthly: 500 },
    taskBudgets: { daily: CAP, monthly: null },
    ...overrides,
  });
}

/** A host that maps exactly one Session to one Schedule task. */
function taskHost(taskId = 'task-a', sessionId = 'ts') {
  return async () => new Map([[sessionId, taskId]]);
}

test('taskBudgets defaults to no cap and rejects a zero cap', () => {
  const defaults = resolveConfig({});
  assert.deepEqual(defaults.taskBudgets, { daily: null, monthly: null });
  assert.throws(() => resolveConfig({ taskBudgets: { daily: 0 } }), /taskBudgets\.daily/);
  assert.throws(() => resolveConfig({ taskBudgets: '0.5' }), /taskBudgets must be an object/);
});

test('the ledger keeps each task bucket apart from sessions and days', () => {
  const ledger = new Ledger({ timeZone: ZONE });
  ledger.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: 1, at: T, taskId: 'task-a' });
  ledger.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: 2, at: T, taskId: 'task-b' });
  ledger.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: 4, at: T });

  assert.deepEqual(ledger.taskTotals('task-a', T), { daily: 1, monthly: 1 });
  assert.deepEqual(ledger.taskTotals('task-b', T), { daily: 2, monthly: 2 });
  // An unknown task cannot invent spend for a Session it does not own yet.
  assert.deepEqual(ledger.taskTotals('task-c', T), { daily: 0, monthly: 0 });
  // The global buckets still hold every call, task traffic included.
  assert.equal(ledger.totals('ts', T).session, 7);
  assert.deepEqual(
    ledger.taskBreakdown(T).map((entry) => [entry.taskId, entry.daily]),
    [['task-b', 2], ['task-a', 1]],
  );
});

test('a task bucket survives a persistence round trip', () => {
  const before = new Ledger({ timeZone: ZONE });
  before.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: 0.5, at: T, taskId: 'task-a' });
  const snapshot = JSON.parse(JSON.stringify(before.serialize()));
  assert.equal(snapshot.version, 4);

  const after = new Ledger({ timeZone: ZONE });
  assert.equal(after.restore(snapshot), true);
  assert.deepEqual(after.taskTotals('task-a', T), { daily: 0.5, monthly: 0.5 });
});

test('a task over its own cap is blocked even with the global budget wide open', async () => {
  const ledger = new Ledger({ timeZone: ZONE });
  ledger.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: CAP + 0.01, at: T, taskId: 'task-a' });
  let called = false;
  const gateway = createGateway({
    config: config(),
    ledger,
    now: () => T,
    resolveTasks: taskHost(),
  });

  const chunks = await collect(
    gateway.onLlmStream({ sessionId: 'ts', provider: 'deepseek-official', model: 'deepseek-v4-flash' }, () => {
      called = true;
      return upstream();
    }),
  );

  assert.equal(called, false);
  assert.match(chunks.find((chunk) => chunk.type === 'text-delta').text, /task task-a/);
  assert.equal(chunks.at(-1).reason.failure.code, 'BUDGET_BLOCKED');
  // A task cap is period-scoped, so it must not advertise an unblock.
  assert.doesNotMatch(chunks.find((chunk) => chunk.type === 'text-delta').text, /unblock daily/);
});

test('the same spend does not block a conversation outside the task', async () => {
  const ledger = new Ledger({ timeZone: ZONE });
  ledger.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: CAP + 0.01, at: T, taskId: 'task-a' });
  const gateway = createGateway({
    config: config(),
    ledger,
    now: () => T,
    resolveTasks: taskHost(),
  });

  const chunks = await collect(
    gateway.onLlmStream({ sessionId: 'chat', provider: 'deepseek-official', model: 'deepseek-v4-flash' }, upstream),
  );

  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('a task call meters into both the session and the task bucket', async () => {
  const ledger = new Ledger({ timeZone: ZONE });
  const gateway = createGateway({
    config: config(),
    ledger,
    now: () => T,
    resolveTasks: taskHost(),
  });

  await collect(gateway.onLlmStream({ sessionId: 'ts', provider: 'deepseek-official', model: 'deepseek-v4-flash' }, upstream));

  const task = ledger.taskTotals('task-a', T).daily;
  assert.ok(task > 0);
  assert.equal(ledger.totals('ts', T).session, task);
});

test('no Schedule service leaves every call on the global scopes', async () => {
  const ledger = new Ledger({ timeZone: ZONE });
  ledger.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: CAP + 0.01, at: T, taskId: 'task-a' });
  const gateway = createGateway({ config: config(), ledger, now: () => T });

  const chunks = await collect(
    gateway.onLlmStream({ sessionId: 'ts', provider: 'deepseek-official', model: 'deepseek-v4-flash' }, upstream),
  );
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('/gateway tasks lists task spend against the task cap', async () => {
  const ledger = new Ledger({ timeZone: ZONE });
  ledger.record({ sessionId: 'ts', provider: 'p', model: 'm', usage: {}, costUsd: 0.02, at: T, taskId: 'task-a' });
  const gateway = createGateway({
    config: config(),
    ledger,
    now: () => T,
    resolveTasks: taskHost(),
  });

  const result = await gateway.handleCommand({ agent: { session: { id: 'ts' } }, rawInput: 'tasks' });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /task-a/);
  assert.match(result.text, /daily cap/);

  const snapshot = gateway.snapshot('ts', T, 'task-a');
  assert.equal(snapshot.task.id, 'task-a');
  assert.match(formatTasks(snapshot), /task-a/);
});
