/**
 * dsh-token-gateway — Token Gateway + budget governance for DeepSeek Harness.
 *
 * Wires the pure gateway core to the host:
 *   - `llm/stream` waterfall  -> admission + metering for every model call
 *   - `session/event`         -> fallback session attribution
 *   - `commands`              -> `/gateway` status / usage / unblock
 *   - `webServer`             -> read-only control API under `gateway.basePath`
 *
 * The plugin has no runtime dependencies; every tunable is validated in
 * config.js and fails loudly at load time.
 */

import { resolveConfig } from './config.js';
import { BOOTSTRAP_PATH, createGateway } from './gateway.js';
import { Ledger } from './ledger.js';
import { createStore } from './store.js';

export const name = 'token-gateway';

/** The gateway is meaningless without the LLM seam. */
export const inject = ['llm'];

/**
 * Session -> Schedule task id, read from the optional Schedule service.
 *
 * Only a destination the task pins to one Session is mapped (`session` and
 * `new_once`). `involvedSessionIds` is deliberately ignored: it also lists the
 * Session that created the task, which would charge ordinary conversations to
 * an automation. A `new` target creates a fresh Session per delivery and only
 * exposes it once the delivery is recorded, so its first run cannot be capped.
 *
 * @param {object} ctx plugin context
 * @returns {(() => Promise<Map<string, string>>) | undefined}
 */
function createTaskResolver(ctx) {
  return async () => {
    // Resolved on every read: the Schedule row may mount after this one.
    const schedule = ctx.get('schedule');
    const tasks = new Map();
    if (schedule === undefined || typeof schedule.catalog !== 'function') return tasks;
    for (const task of await schedule.catalog()) {
      const id = String(task.id);
      if (task.target?.kind === 'new') {
        const session = task.pendingDelivery?.targetSessionId ?? task.lastDelivery?.targetSessionId;
        if (session !== undefined) tasks.set(String(session), id);
      } else if (task.target?.sessionId !== undefined) {
        tasks.set(String(task.target.sessionId), id);
      }
    }
    return tasks;
  };
}

function registerCommand(scope, runtime, gateway) {
  scope.effect(
    () =>
      runtime.register({
        name: 'gateway',
        description: 'Token Gateway: spend, budgets, and block/unblock controls',
        input: { hint: 'status | usage | unblock <session|daily|monthly>' },
        handler: (invocation) => gateway.handleCommand(invocation),
      }),
    'token-gateway: /gateway command',
  );
}

function registerRoute(scope, server, gateway, config) {
  scope.effect(
    () =>
      server.register({
        kind: 'prefix',
        path: config.gateway.basePath,
        handler: (req, res) => gateway.handleHttp(req, res),
      }),
    'token-gateway: control API',
  );
}

function registerBootstrap(scope, server, gateway) {
  scope.effect(
    () =>
      server.register({
        kind: 'exact',
        path: BOOTSTRAP_PATH,
        handler: (req, res) => gateway.handleBootstrap(req, res),
      }),
    'token-gateway: client bootstrap',
  );
}

/** The control API and its fixed-path bootstrap mount together. */
function registerHttp(scope, server, gateway, config) {
  registerRoute(scope, server, gateway, config);
  registerBootstrap(scope, server, gateway);
}

export async function apply(ctx, input) {
  const config = resolveConfig(input);
  const logger = ctx.logger('token-gateway');
  const ledger = new Ledger({ timeZone: config.pricing.peak.timeZone });

  const store = config.persistence.enabled
    ? createStore({ file: config.persistence.file, flushMs: config.persistence.flushMs, ledger, logger })
    : null;
  store?.load();

  const gateway = createGateway({
    config,
    ledger,
    llm: ctx.llm,
    logger,
    persist: store ?? undefined,
    resolveTasks: createTaskResolver(ctx),
  });

  // Fallback attribution for auxiliary calls (title, compaction) that omit sessionId.
  ctx.on('session/event', (session) => gateway.onSessionEvent(session));

  // Prepend: the gate must see the request before retry/compaction wrappers,
  // and the meter must see the usage chunk on the way back.
  ctx.on('llm/stream', (options, next) => gateway.onLlmStream(options, next), { prepend: true });

  // Commands and the web host mount as bundle services; do not depend on the
  // order this overlay row happens to load in. `ctx.inject` retries once the
  // service exists, while a present service registers immediately.
  const commands = ctx.get('commands');
  if (commands !== undefined) {
    registerCommand(ctx, commands, gateway);
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (scope) => {
      const runtime = scope.get('commands');
      if (runtime !== undefined) registerCommand(scope, runtime, gateway);
    });
  }

  if (config.gateway.http) {
    const webServer = ctx.get('webServer');
    if (webServer !== undefined) {
      registerHttp(ctx, webServer, gateway, config);
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (scope) => {
        const server = scope.get('webServer');
        if (server !== undefined) registerHttp(scope, server, gateway, config);
      });
    }
  }

  if (store !== null) {
    ctx.effect(() => () => store.dispose(), 'token-gateway: persistence');
  }

  logger.info(
    `gateway ready: session=${config.budgets.session} daily=${config.budgets.daily} monthly=${config.budgets.monthly} USD, overLimit=${config.overLimit}`,
  );
}
