/**
 * The gateway core: admission, metering, control surfaces.
 *
 * This module deliberately knows nothing about cordis. `index.js` wires these
 * functions to `ctx.on('llm/stream')`, `ctx.get('commands')` and
 * `ctx.get('webServer')`; tests drive them with a fake host.
 *
 * Data plane
 *   Every DSH model call (main loop, subagent, title, compaction) crosses the
 *   `llm/stream` waterfall. That is the one choke point where a pre-flight
 *   budget check and post-flight usage meter can see *all* traffic.
 *
 * Control plane
 *   `/gateway` command (in-session) + `GET/POST {basePath}/v1/*` on the DSH
 *   web host, with a fixed-path client bootstrap. Reads are loopback-gated
 *   when no token is set; the only write is the idempotent `unblock`, guarded
 *   by JSON, same-origin and the token. */

import { timingSafeEqual } from 'node:crypto';

import { costOf, formatMoney, formatTokens, priceForModel } from './pricing.js';
import { SCOPES, budgetRatios, evaluateBudget, formatTokenCount, tokenRatios } from './policy.js';
import { blockedFailure, blockedStream, meteredStream } from './stream.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1']);

/**
 * Fixed path the client bundle reads before it knows `basePath`.
 * Kept outside `gateway.basePath` so changing the mount point cannot strand the
 * panel: the payload is only the mount point and whether a token is required.
 */
export const BOOTSTRAP_PATH = '/_dsh-token-gateway/config';

/** How long one Schedule catalog read is reused for task attribution. */
const TASK_MAP_TTL_MS = 30_000;

/** Worse action wins when one call is judged by both a task and a global cap. */
const ACTION_RANK = { allow: 0, warn: 1, degrade: 2, block: 3 };

function worseOf(global, scoped) {
  if (scoped === null || scoped === undefined) return global;
  const rank = (decision) => ACTION_RANK[decision.action] ?? 0;
  if (rank(scoped) !== rank(global)) return rank(scoped) > rank(global) ? scoped : global;
  return (scoped.ratio ?? 0) > (global.ratio ?? 0) ? scoped : global;
}

/**
 * `127.0.0.0/8` as a dotted quad. Anchored on purpose: a prefix test would also
 * accept `127.0.0.1.attacker.com`, which is exactly the name a DNS-rebinding
 * page would use to reach the loopback interface under its own Host.
 */
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** @param {string} text lowercased, no port, no brackets */
function isLoopbackV4(text) {
  const match = IPV4.exec(text);
  if (match === null) return false;
  const octets = match.slice(1).map(Number);
  return octets[0] === 127 && octets.every((octet) => octet <= 255);
}

/** `::ffff:127.0.0.1` -> `127.0.0.1`; anything else -> null. */
function mappedV4(text) {
  const lower = text.toLowerCase();
  return lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : null;
}

function isLoopback(address) {
  if (typeof address !== 'string' || address === '') return false;
  if (LOOPBACK.has(address)) return true;
  const text = address.replace(/^\[|\]$/g, '');
  return isLoopbackV4(mappedV4(text) ?? text);
}

/**
 * The Host header without its port, lowercased. Bracketed IPv6 keeps its
 * brackets until the port is gone, so `[::1]:60978` does not lose its address.
 * @param {string} host
 */
function hostName(host) {
  const value = host.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed !== null) return bracketed[1].toLowerCase();
  const withPort = /^([^:]+):\d+$/.exec(value);
  if (withPort !== null) return withPort[1].toLowerCase();
  return value.toLowerCase();
}

/**
 * Whether a Host header names the loopback interface. A request can reach
 * 127.0.0.1 from a DNS-rebinding page whose Host is the attacker's name, so
 * checking the peer address alone is not enough for the tokenless mode.
 * @param {string} host
 */
function isLoopbackHost(host) {
  if (typeof host !== 'string' || host === '') return false;
  const name = hostName(host);
  if (name === 'localhost' || name === '::1') return true;
  return isLoopbackV4(mappedV4(name) ?? name);
}

/** The unblock write accepts a JSON body only; this also defeats simple-form CSRF. */
function isJsonContentType(req) {
  const value = req.headers['content-type'];
  return typeof value === 'string' && value.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

/**
 * Reject a browser write that did not originate from this exact origin.
 * `Origin` is absent for non-browser clients (curl, SDK), whose access is still
 * gated by the bearer token or the loopback check.
 */
function isSameOriginWrite(req) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const host = req.headers.host;
  if (typeof host !== 'string' || host === '') return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJson(req, limit = 64 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * @param {object} options
 * @param {object} options.config resolved config
 * @param {import('./ledger.js').Ledger} options.ledger
 * @param {{stream: Function, providerRetryPolicy?: (provider: string) => ({mode?: string, retryableCodes?: string[]} | undefined)}} [options.llm]
 *   DSH LLM service. `stream` is needed for degrade; `providerRetryPolicy` decides
 *   whether a block should end the step instead of returning a retryable finish.
 * @param {{info: Function, warn: Function}} [options.logger]
 * @param {() => number} [options.now]
 * @param {{markDirty: Function}} [options.persist]
 * @param {() => Promise<Map<string, string>>} [options.resolveTasks]
 *   Session id -> Schedule task id, read from the host's Schedule service.
 *   Absent (or rejecting) means no call carries a task, and every call is
 *   judged by the global scopes only.
 */
export function createGateway({ config, ledger, llm, logger, now = () => Date.now(), persist, resolveTasks }) {
  const state = {
    /** Fallback attribution for calls that do not carry a sessionId. */
    lastSessionId: null,
    /** scope -> last warning timestamp */
    warnedAt: new Map(),
    /** Last resolved task map and when it was read. */
    taskMap: { at: Number.NEGATIVE_INFINITY, map: new Map() },
  };
  /** Requests we already re-dispatched for degradation: skip admission, still meter. */
  const rewritten = new WeakSet();
  /** Models we already warned about as unpriced (avoid log spam). */
  const unpriced = new Set();
  /** One in-flight catalog read shared by every call in the same window. */
  let taskRefresh;

  const log = {
    info: logger?.info?.bind(logger) ?? (() => {}),
    warn: logger?.warn?.bind(logger) ?? (() => {}),
  };

  function sessionIdOf(options) {
    if (options?.sessionId !== undefined && options.sessionId !== null) return String(options.sessionId);
    return state.lastSessionId ?? '__global__';
  }

  /**
   * Resolve one Session to the Schedule task that owns it, if any.
   * The catalog read is shared by every call in the window; a failed read keeps
   * the previous map instead of un-capping tasks that were capped a moment ago.
   * @param {string} sessionId
   * @returns {Promise<string|null>}
   */
  async function taskIdOf(sessionId) {
    if (resolveTasks === undefined) return null;
    const at = now();
    if (at - state.taskMap.at > TASK_MAP_TTL_MS) {
      taskRefresh ??= refreshTasks(at).finally(() => {
        taskRefresh = undefined;
      });
      await taskRefresh;
    }
    return state.taskMap.map.get(String(sessionId)) ?? null;
  }

  /**
   * Read the Session -> task map once. A failure stamps the attempt so a broken
   * Schedule service cannot be retried on every single model call.
   * @param {number} at
   */
  async function refreshTasks(at) {
    try {
      const resolved = await resolveTasks();
      state.taskMap = { at, map: resolved instanceof Map ? resolved : new Map(Object.entries(resolved ?? {})) };
    } catch (error) {
      state.taskMap = { at, map: state.taskMap.map };
      log.warn(`schedule task lookup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The task cached by the last admission pass, without touching the Schedule
   * service. The command and the snapshot are synchronous surfaces; by the time
   * anyone types `/gateway` this Session has already passed admission.
   * @param {string} sessionId
   * @returns {string|null}
   */
  function peekTaskId(sessionId) {
    return state.taskMap.map.get(String(sessionId)) ?? null;
  }

  /**
   * The admission decision for one call: the worse of the global scopes and,
   * when the Session belongs to a Schedule task, that task's own bucket.
   */
  function decide(options, sessionId, at, taskId) {
    const global = evaluateBudget({
      totals: ledger.totals(sessionId, at),
      tokenTotals: ledger.tokenTotals(sessionId, at),
      budgets: config.budgets,
      tokenBudgets: config.tokenBudgets,
      warnRatio: config.warnRatio,
      overLimit: config.overLimit,
      degradeAt: config.degradeAt,
      degradation: config.degradation,
      model: typeof options?.model === 'string' ? options.model : '',
      overrides: ledger.getOverrides(sessionId, at),
      tokenOverrides: ledger.getTokenOverrides(sessionId, at),
    });
    if (taskId === null || taskId === undefined) return global;

    // Reuse the same pure policy for the task bucket: a task is just another
    // pair of scopes whose spend the ledger keeps separately.
    const task = evaluateBudget({
      totals: { session: 0, ...ledger.taskTotals(taskId, at) },
      tokenTotals: { session: {}, daily: {}, monthly: {} },
      budgets: { session: null, daily: config.taskBudgets.daily, monthly: config.taskBudgets.monthly },
      tokenBudgets: {},
      warnRatio: config.warnRatio,
      overLimit: config.overLimit,
      degradeAt: config.degradeAt,
      degradation: config.degradation,
      model: typeof options?.model === 'string' ? options.model : '',
      overrides: {},
      tokenOverrides: {},
    });
    return worseOf(global, { ...task, taskId, reason: `task ${taskId}: ${task.reason}` });
  }

  /** Cache-hit rate of the prompt side: cached input over all input. */
  function cacheStats(summary) {
    const cached = summary?.cacheReadTokens ?? 0;
    const fresh = summary?.inputTokens ?? 0;
    const promptTokens = cached + fresh;
    return { promptTokens, cacheHitRate: promptTokens === 0 ? null : cached / promptTokens };
  }

  function recordUsage(options, usage, sessionId, at, taskId) {
    const provider = typeof options?.provider === 'string' ? options.provider : 'unknown';
    const model = typeof options?.model === 'string' ? options.model : 'unknown';
    const price = priceForModel({ provider, model }, config.pricing, at);
    const costUsd = costOf(usage, price);
    if (!price.priced && !unpriced.has(model)) {
      unpriced.add(model);
      log.warn(`unpriced model "${provider}/${model}": usage is metered at 0 USD; add pricing.prices["${model}"]`);
    }
    ledger.record({ sessionId, provider, model, usage, costUsd, at, taskId });
    persist?.markDirty();
    log.info(
      `metered ${provider}/${model} (${price.tier}): ${formatTokens(
        (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
      )} tokens, ${formatMoney(costUsd, config.currency)}`,
    );
  }

  function warnOnce(decision, at) {
    const key = decision.scope ?? 'global';
    const last = state.warnedAt.get(key) ?? 0;
    if (at - last < config.alertCooldownMs) return;
    state.warnedAt.set(key, at);
    log.warn(`budget warning: ${decision.reason}`);
  }

  /**
   * Whether this provider's retry executor would retry the block's own error
   * finish. `always` retries every failure; a normal policy can also opt into
   * `BUDGET_BLOCKED` explicitly. Those routes get a thrown terminal failure
   * instead of a finish, because the retry executor would re-enqueue a finish
   * forever and keep the same blocked step alive.
   * @param {string} provider
   * @returns {boolean}
   */
  function retriesBlocked(provider) {
    try {
      const policy = llm?.providerRetryPolicy?.(provider);
      if (policy?.mode === 'always') return true;
      return policy?.mode === 'normal'
        && Array.isArray(policy.retryableCodes)
        && policy.retryableCodes.includes('BUDGET_BLOCKED');
    } catch {
      // An unregistered provider or an older host without the query keeps the
      // ordinary stream shape; admission still blocks the call.
      return false;
    }
  }

  /**
   * `llm/stream` waterfall listener.
   * @param {object} options GenerateOptions
   * @param {() => AsyncIterable<object>} next
   * @returns {AsyncIterable<object>}
   */
  async function* onLlmStream(options, next) {
    const at = now();
    const sessionId = sessionIdOf(options);
    const taskId = await taskIdOf(sessionId);

    // A degraded request re-enters the waterfall. It was admitted once
    // already; only meter it (and never block it again, or we would loop).
    if (rewritten.has(options)) {
      yield* meteredStream(next(), (usage) => recordUsage(options, usage, sessionId, at, taskId));
      return;
    }

    const decision = decide(options, sessionId, at, taskId);

    if (decision.action === 'block') {
      log.warn(`blocked ${options.provider}/${options.model}: ${decision.reason}`);
      // A task cap is scoped to the task's billing period, not to a Session or a
      // day the person can lift, so `/gateway unblock` is not offered for it.
      const message = decision.taskId === undefined
        ? `Token Gateway blocked this request: ${decision.reason}. Lift it with "/gateway unblock ${decision.scope}".`
        : `Token Gateway blocked this request: ${decision.reason}. A per-task budget resets with its billing period and cannot be lifted with "/gateway unblock".`;
      yield* retriesBlocked(options.provider) ? blockedFailure(message) : blockedStream(message);
      return;
    }

    if (decision.action === 'degrade' && decision.targetModel) {
      if (llm === undefined || typeof llm.stream !== 'function') {
        // Without the LLM service this cannot be retried at all; make the
        // failure terminal rather than a finish that always-mode would retry.
        yield* blockedFailure(`Token Gateway: degrade requested but no LLM service is available (${decision.reason}).`);
        return;
      }
      const copy = { ...options, model: decision.targetModel };
      rewritten.add(copy);
      log.warn(`degrading ${options.provider}/${options.model} -> ${decision.targetModel}: ${decision.reason}`);
      yield* llm.stream(copy);
      return;
    }

    if (decision.action === 'warn') warnOnce(decision, at);

    yield* meteredStream(next(), (usage) => recordUsage(options, usage, sessionId, at, taskId));
  }

  /**
   * Track a fallback session id for auxiliary calls without `options.sessionId`.
   *
   * Only the main session may claim it: a subagent session (delegation depth > 0)
   * runs its own calls and would otherwise steal the attribution for titles and
   * compaction, making the panel show a subagent's tiny totals as "this session".
   */
  function onSessionEvent(session) {
    if (session?.id === undefined) return;
    const id = String(session.id);
    const header = session.header ?? {};
    const depth = header.delegationDepth;
    const delegated = header.origin === 'subagent' || (typeof depth === 'number' && depth > 0);
    if (delegated) {
      if (header.parentSession !== undefined) ledger.setSessionRoot(id, header.parentSession);
      return;
    }
    state.lastSessionId = id;
  }

  /**
   * Status snapshot for the command, HTTP API and tests.
   * @param {string} [sessionId]
   * @param {number} [at]
   * @param {string|null} [taskId] Schedule task owning that Session, if any
   */
  function snapshot(sessionId = state.lastSessionId ?? '__global__', at = now(), taskId = null) {
    const totals = ledger.totals(sessionId, at);
    const tokenTotals = ledger.tokenTotals(sessionId, at);
    const overrides = ledger.getOverrides(sessionId, at);
    const tokenOverrides = ledger.getTokenOverrides(sessionId, at);
    // Same decision path as admission, so a task cap also explains the action
    // shown by `/gateway status`.
    const decision = decide({ model: '' }, sessionId, at, taskId);
    return {
      generatedAt: new Date(at).toISOString(),
      sessionId: ledger.rootOf(sessionId),
      currency: config.currency,
      budgets: config.budgets,
      tokenBudgets: config.tokenBudgets,
      taskBudgets: config.taskBudgets,
      warnRatio: config.warnRatio,
      overLimit: config.overLimit,
      totals,
      tokenTotals,
      allTime: ledger.allTime(),
      cache: cacheStats(tokenTotals.daily),
      ratios: budgetRatios(totals, config.budgets),
      tokenRatios: tokenRatios(tokenTotals, config.tokenBudgets),
      overrides,
      tokenOverrides,
      // Scope-level policy, not model-specific: with overLimit=degrade the
      // actual outcome depends on whether the current model has a mapping.
      action: decision.over && config.overLimit === 'degrade' ? 'degrade' : decision.action,
      over: decision.over,
      scope: decision.scope,
      metric: decision.metric,
      reason: decision.reason,
      // Present only when the queried Session belongs to a Schedule task; the
      // task list is always included so `/gateway` can show every capped task.
      task: taskId === null
        ? null
        : { id: taskId, totals: ledger.taskTotals(taskId, at), budgets: config.taskBudgets },
      tasks: ledger.taskBreakdown(at),
      models: ledger.modelBreakdown(),
    };
  }

  function authorized(req) {
    if (config.gateway.token.length > 0) {
      const value = req.headers.authorization;
      if (typeof value !== 'string') return false;
      const actual = Buffer.from(value);
      const expected = Buffer.from(`Bearer ${config.gateway.token}`);
      // Length is not secret, and timingSafeEqual refuses different lengths.
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    }
    // No token configured: the peer and the requested Host must both be
    // loopback. The Host check blocks DNS-rebinding pages that reach 127.0.0.1
    // under their own name.
    return isLoopback(req.socket?.remoteAddress) && isLoopbackHost(req.headers.host);
  }

  /**
   * Public client bootstrap: the panel must learn `basePath` before it can call
   * the control plane, and whether it needs an access token. This exposes no
   * spend, budget, session or credential data.
   */
  function handleBootstrap(req, res) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      data: {
        basePath: config.gateway.basePath,
        auth: config.gateway.token.length > 0 ? 'bearer' : 'none',
      },
    });
  }

  /** Raw HTTP handler registered at `basePath`. */
  async function handleHttp(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname.slice(config.gateway.basePath.length) || '/';

      if (!authorized(req)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }

      if (req.method === 'GET' && (route === '/' || route === '/v1/status')) {
        const sessionId = url.searchParams.get('session') ?? state.lastSessionId ?? '__global__';
        sendJson(res, 200, { ok: true, data: snapshot(sessionId, now(), await taskIdOf(sessionId)) });
        return;
      }

      if (req.method === 'GET' && route === '/v1/usage') {
        const sessionId = url.searchParams.get('session') ?? undefined;
        const at = now();
        const id = sessionId ?? state.lastSessionId ?? '__global__';
        sendJson(res, 200, {
          ok: true,
          data: {
            sessionId: ledger.rootOf(id),
            generatedAt: new Date(at).toISOString(),
            totals: ledger.totals(id, at),
            tokenTotals: ledger.tokenTotals(id, at),
            models: ledger.modelBreakdown(),
          },
        });
        return;
      }

      // Token-first view for the panel: status + hourly series in one reply, so
      // a single poll paints the whole card.
      if (req.method === 'GET' && route === '/v1/stats') {
        const sessionId = url.searchParams.get('session') ?? state.lastSessionId ?? '__global__';
        const at = now();
        const hours = Number.parseInt(url.searchParams.get('hours') ?? '24', 10);
        sendJson(res, 200, {
          ok: true,
          data: {
            ...snapshot(sessionId, at, await taskIdOf(sessionId)),
            series: ledger.series({ at, hours: Number.isFinite(hours) ? hours : 24 }),
          },
        });
        return;
      }

      if (req.method === 'GET' && route === '/v1/series') {
        const hours = Number.parseInt(url.searchParams.get('hours') ?? '24', 10);
        const at = now();
        sendJson(res, 200, {
          ok: true,
          data: { generatedAt: new Date(at).toISOString(), hours, points: ledger.series({ at, hours: Number.isFinite(hours) ? hours : 24 }) },
        });
        return;
      }

      if (req.method === 'POST' && route === '/v1/unblock') {
        if (!isJsonContentType(req)) {
          sendJson(res, 415, { error: 'content-type must be application/json' });
          return;
        }
        if (!isSameOriginWrite(req)) {
          sendJson(res, 403, { error: 'cross-origin writes are not allowed' });
          return;
        }
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { error: `invalid request body: ${error instanceof Error ? error.message : String(error)}` });
          return;
        }
        const scope = body.scope;
        if (!SCOPES.includes(scope)) {
          sendJson(res, 400, { error: `scope must be one of ${SCOPES.join(', ')}` });
          return;
        }
        const at = now();
        const id = typeof body.sessionId === 'string' ? body.sessionId : state.lastSessionId ?? '__global__';
        const spent = ledger.spentFor(scope, id, at);
        const tokens = ledger.tokenTotals(id, at)[scope]?.totalTokens ?? 0;
        ledger.setOverride(scope, spent, id, at);
        ledger.setTokenOverride(scope, tokens, id, at);
        persist?.markDirty();
        sendJson(res, 200, {
          ok: true,
          scope,
          sessionId: id,
          spent,
          tokens,
          note: 'block lifted until spending grows past this watermark',
        });
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** `/gateway` command handler (CommandResult shape). */
  function handleCommand(invocation) {
    const sessionId = invocation?.agent?.session?.id !== undefined ? String(invocation.agent.session.id) : '__global__';
    const words = String(invocation?.rawInput ?? '').trim().split(/\s+/).filter(Boolean);
    const sub = words[0] ?? 'status';
    const at = now();
    const taskId = peekTaskId(sessionId);

    if (sub === 'status' || sub === '') {
      return { kind: 'success', text: formatStatus(snapshot(sessionId, at, taskId)) };
    }

    if (sub === 'usage') {
      return { kind: 'success', text: formatUsage(snapshot(sessionId, at, taskId)) };
    }

    if (sub === 'tasks') {
      return { kind: 'success', text: formatTasks(snapshot(sessionId, at, taskId)) };
    }

    if (sub === 'unblock') {
      const scope = words[1];
      if (!SCOPES.includes(scope)) {
        return { kind: 'error', text: `usage: /gateway unblock <${SCOPES.join('|')}>` };
      }
      const spent = ledger.spentFor(scope, sessionId, at);
      const tokens = ledger.tokenTotals(sessionId, at)[scope]?.totalTokens ?? 0;
      ledger.setOverride(scope, spent, sessionId, at);
      ledger.setTokenOverride(scope, tokens, sessionId, at);
      persist?.markDirty();
      return {
        kind: 'success',
        text: `Token Gateway: lifted the ${scope} block at ${formatMoney(spent, config.currency)} / ${formatTokenCount(tokens)} tokens. It re-blocks after further spending.`,
      };
    }

    if (sub === 'help') {
      return { kind: 'success', text: 'Token Gateway commands: /gateway [status] | usage | tasks | unblock <session|daily|monthly> | help' };
    }

    return { kind: 'error', text: `unknown subcommand "${sub}". Try /gateway help.` };
  }

  return { onLlmStream, onSessionEvent, snapshot, handleHttp, handleBootstrap, handleCommand };
}

function line(label, scope, snapshot) {
  const entry = snapshot.ratios[scope];
  const spent = formatMoney(entry.spent, snapshot.currency);
  if (entry.cap === null) return `${label.padEnd(11)} ${spent}  (no cap)`;
  const ratio = entry.ratio === null ? 0 : entry.ratio;
  return `${label.padEnd(11)} ${spent} / ${formatMoney(entry.cap, snapshot.currency)}  (${Math.round(ratio * 100)}%)`;
}

/** One token line per scope, only where a token cap is configured. */
function tokenLine(label, scope, snapshot) {
  const cap = snapshot.tokenBudgets?.[scope];
  if (cap === null || cap === undefined) return null;
  const summary = snapshot.tokenRatios?.[scope] ?? { totalTokens: 0, ratio: 0 };
  return `${`${label} tok`.padEnd(11)} ${formatTokenCount(summary.totalTokens)} / ${formatTokenCount(cap)} tokens  (${Math.round((summary.ratio ?? 0) * 100)}%)`;
}

/** Human-readable `/gateway` status. */
export function formatStatus(snapshot) {
  const lines = [`Token Gateway · policy ${snapshot.overLimit} · action ${snapshot.action}`];
  for (const [label, scope] of [['session', 'session'], ['today', 'daily'], ['month', 'monthly']]) {
    lines.push(line(label, scope, snapshot));
    const tokens = tokenLine(label, scope, snapshot);
    if (tokens !== null) lines.push(tokens);
  }
  const task = taskLine(snapshot);
  if (task !== null) lines.push(task);
  const cache = snapshot.cache;
  if (cache?.cacheHitRate !== null && cache?.cacheHitRate !== undefined) {
    lines.push(`cache hit ${Math.round(cache.cacheHitRate * 100)}% of ${formatTokenCount(cache.promptTokens)} prompt tokens today`);
  }
  lines.push(`warn at ${Math.round(snapshot.warnRatio * 100)}% · ${snapshot.reason}`);
  return lines.join('\n');
}

/**
 * One line for the Schedule task that owns this Session, or null.
 * Task caps have no `/gateway unblock` escape, so the line states the reset
 * instead of offering a lift.
 */
function taskLine(snapshot) {
  const task = snapshot.task;
  if (task === null || task === undefined) return null;
  const cap = task.budgets?.daily;
  const spent = formatMoney(task.totals.daily, snapshot.currency);
  if (typeof cap !== 'number') return `${'task'.padEnd(11)} ${spent}  (no task cap) · ${task.id}`;
  const ratio = cap > 0 ? task.totals.daily / cap : 0;
  return `${'task'.padEnd(11)} ${spent} / ${formatMoney(cap, snapshot.currency)}  (${Math.round(ratio * 100)}%) · ${task.id}`;
}

/** Human-readable `/gateway tasks`: every task that metered a call this day. */
export function formatTasks(snapshot) {
  const cap = snapshot.taskBudgets?.daily;
  const capText = typeof cap === 'number' ? formatMoney(cap, snapshot.currency) : 'none';
  const header = `Token Gateway tasks · daily cap ${capText} per task`;
  const rows = (snapshot.tasks ?? []).map((task) => {
    const spent = formatMoney(task.daily, snapshot.currency);
    return `  ${task.taskId.padEnd(40)} ${spent.padStart(10)}${typeof cap === 'number' ? ` / ${capText}` : ''}  ${String(task.calls).padStart(4)} calls`;
  });
  return [header, rows.length === 0 ? '  (no metered task calls yet)' : 'by task:', ...rows].join('\n');
}

/** Human-readable `/gateway usage`. */
export function formatUsage(snapshot) {
  const rows = snapshot.models.slice(0, 10).map((entry) => {
    return `  ${`${entry.provider}/${entry.model}`.padEnd(38)} ${formatMoney(entry.spentUsd, snapshot.currency).padStart(12)}  ${formatTokens(
      entry.tokens,
    ).padStart(7)} tok  ${String(entry.calls).padStart(4)} calls`;
  });
  const header = `Token Gateway usage · session ${formatMoney(snapshot.totals.session, snapshot.currency)} · today ${formatMoney(
    snapshot.totals.daily,
    snapshot.currency,
  )} · month ${formatMoney(snapshot.totals.monthly, snapshot.currency)}`;
  const daily = snapshot.tokenTotals?.daily;
  const split = daily === undefined
    ? null
    : `tokens today: ${formatTokens(daily.totalTokens)} · cache hit ${formatTokens(daily.cacheReadTokens)} · fresh in ${formatTokens(
      daily.inputTokens,
    )} · out ${formatTokens(daily.outputTokens)}`;
  return [header, split, rows.length === 0 ? '  (no metered calls yet)' : 'by model:', ...rows].filter(Boolean).join('\n');
}
