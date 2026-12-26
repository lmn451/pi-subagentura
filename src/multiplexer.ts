/**
 * Multiplexer registry for interactive sub-agents.
 *
 * The concrete backends depend on the contracts and helpers in
 * `multiplexer-contracts.ts`; this module is the only module that selects and
 * caches backend instances. Keeping selection here preserves the public
 * registry API without making backend imports depend on it at runtime.
 *
 * Resolution order (`getMux`):
 *   1. Explicit `preference` arg from the tool (forces one backend).
 *   2. Live process/pane ownership, independent of inherited marker order.
 *      A recognized but unverified context fails closed rather than falling
 *      through to an unrelated installed backend.
 *   3. When no host context is present, use tmux for a detached launch.
 *   4. Throw with a setup hint pointing at the supported backends.
 */
import { TmuxMultiplexer } from "./multiplexer-tmux";
import { ZellijMultiplexer } from "./multiplexer-zellij";
import { HerdrMultiplexer } from "./multiplexer-herdr";
import { RexMultiplexer, type RexContextProbe } from "./multiplexer-rex";
import { WezTermMultiplexer } from "./multiplexer-wezterm";
import {
  resolveCurrentMuxContext,
  resolveCurrentMuxContextAsync,
  type CurrentMuxContext,
} from "./multiplexer-current-context";
import {
  commandExistsAsync,
  validateMuxLaunchContext,
  type MuxName,
  type Multiplexer,
  type MuxLaunchContext,
} from "./multiplexer-contracts";
import { HerdrCoreMultiplexer } from "./multiplexer-herdr-core";
import { CmuxMultiplexer, cmuxLaunchContext } from "./multiplexer-cmux";
import { KittyMultiplexer, kittyLaunchContext } from "./multiplexer-kitty";
import { assertNever } from "./assert-never";

export * from "./multiplexer-contracts";

export interface ResolvedMux {
  readonly adapter: Multiplexer;
  readonly context: MuxLaunchContext;
}

/** Capture launch authority once, independently of persisted-job dispatch. */
export function resolveMux(opts: GetMuxOptions = {}): ResolvedMux {
  const env = { ...process.env };
  const preference = opts.preference ?? "auto";
  let adapter: Multiplexer;
  let context: MuxLaunchContext;
  if (preference === "auto") {
    return (
      attachedLaunch(resolveCurrentMuxContext(env)) ??
      resolvedMux(detachedTmuxFallback(), detachedContext("tmux", env))
    );
  } else {
    adapter = getMux({ preference });
    if (adapter.name === "cmux") {
      context = cmuxLaunchContext(env);
    } else if (adapter.name === "kitty") {
      context = kittyLaunchContext(env);
    } else if (adapter.name === "rex") {
      context = requireRexLaunchContext(
        (adapter as RexMultiplexer).probeContext(env),
      );
    } else if (adapter.name === "herdr-core") {
      context = {
        kind: "attached",
        mux: "herdr-core",
        paneId: env.HC_TERMINAL_ID!,
        server: env.HC_TERMINAL_SOCKET!,
      };
    } else if (adapter.name === "wezterm") {
      context = {
        kind: "attached",
        mux: "wezterm",
        paneId: env.WEZTERM_PANE!,
        server: env.WEZTERM_UNIX_SOCKET!,
      };
    } else if (adapter.name === "herdr") {
      context = {
        kind: "attached",
        mux: "herdr",
        paneId: env.HERDR_PANE_ID!,
        session: env.HERDR_SOCKET_PATH!,
      };
    } else if (adapter.name === "zellij" && env.ZELLIJ) {
      context = {
        kind: "attached",
        mux: "zellij",
        paneId: env.ZELLIJ_PANE_ID ?? "0",
        session: env.ZELLIJ_SESSION_NAME!,
      };
    } else if (adapter.name === "tmux" && env.TMUX) {
      context = {
        kind: "attached",
        mux: "tmux",
        paneId: env.TMUX_PANE!,
        server: /^(.*),\d+,\d+$/.exec(env.TMUX)?.[1]!,
        ...(env.PI_SUBAGENTURA_TMUX_SOCKET
          ? { socketName: env.PI_SUBAGENTURA_TMUX_SOCKET }
          : {}),
      };
    } else {
      context = detachedContext(adapter.name, env);
    }
  }
  return resolvedMux(adapter, context);
}

/** The launch path waits without blocking for automatic or explicit Rex discovery. */
export function resolveMuxForLaunch(
  opts: GetMuxOptions = {},
  signal?: AbortSignal,
): ResolvedMux | Promise<ResolvedMux> {
  if (opts.preference === "rex") {
    const adapter = getMux({ preference: "rex" }) as RexMultiplexer;
    return adapter
      .probeContextAsync({ ...process.env }, signal)
      .then((probe) => resolvedMux(adapter, requireRexLaunchContext(probe)));
  }
  return opts.preference && opts.preference !== "auto"
    ? resolveMux(opts)
    : resolveAutomaticMuxForLaunch({ ...process.env }, signal);
}

function requireRexLaunchContext(probe: RexContextProbe): MuxLaunchContext {
  if (probe.kind !== "ready")
    throw new MultiplexerContextUnavailableError(
      "No verified Rex context is available for this launch",
    );
  return {
    kind: "attached",
    mux: "rex",
    paneId: probe.context.blockId,
    session: probe.context.sessionId,
    server: probe.context.server,
  };
}

async function resolveAutomaticMuxForLaunch(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ResolvedMux> {
  const current = await resolveCurrentMuxContextAsync(env, signal, "launch");
  const attached = attachedLaunch(current);
  if (attached) return attached;
  const tmux = getMux({ preference: "tmux" });
  const available =
    tmux instanceof TmuxMultiplexer
      ? await commandExistsAsync("tmux", env)
      : tmux.isAvailable();
  if (!available) throw new NoMultiplexerAvailableError();
  return resolvedMux(tmux, detachedContext("tmux", env));
}

function attachedLaunch(current: CurrentMuxContext): ResolvedMux | undefined {
  if (current.kind === "unavailable")
    throw new MultiplexerContextUnavailableError(
      `${current.message} No pane was created. Run get_current_pane_activity for a fresh check. If it reports both a verified mux and pane, try auto once, even with unknown focus. If it reports no verified identity, report the blocker without retrying. Use an explicit backend only if the user explicitly selects it.`,
    );
  if (current.kind === "ready") {
    return resolvedMux(getMux({ preference: current.target.mux }), {
      ...current.target,
      kind: "attached",
    });
  }
  return undefined;
}

function resolvedMux(
  adapter: Multiplexer,
  context: MuxLaunchContext,
): ResolvedMux {
  validateMuxLaunchContext(adapter.name, context);
  if (adapter instanceof TmuxMultiplexer) adapter = adapter.forContext(context);
  return Object.freeze({ adapter, context: Object.freeze(context) });
}

function detachedContext(
  mux: MuxName,
  env: NodeJS.ProcessEnv,
): MuxLaunchContext {
  if (mux !== "tmux" && mux !== "zellij")
    throw new Error("Backend requires attached launch context");
  return {
    kind: "detached",
    mux,
    ...(mux === "tmux" && env.PI_SUBAGENTURA_TMUX_SOCKET
      ? { socketName: env.PI_SUBAGENTURA_TMUX_SOCKET }
      : {}),
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * Resolver
 * ──────────────────────────────────────────────────────────────────────────── */

export interface GetMuxOptions {
  /**
   * Explicit backend choice. `'auto'` (the default) verifies current pane
   * ownership, then falls back to tmux only when no host context is present.
   */
  preference?: MuxName | "auto";
}

export class NoMultiplexerAvailableError extends Error {
  constructor() {
    super(
      "No multiplexer available. Start Pi in tmux, Zellij, Herdr, Herdr Core, WezTerm, Rex, cmux, or kitty, " +
        "or install tmux for detached launches.",
    );
    this.name = "NoMultiplexerAvailableError";
  }
}

export class MultiplexerContextUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MultiplexerContextUnavailableError";
  }
}

function detachedTmuxFallback(): Multiplexer {
  const tmux = getMux({ preference: "tmux" });
  if (!tmux.isAvailable()) throw new NoMultiplexerAvailableError();
  return tmux;
}

/**
 * Resolve a multiplexer instance.
 *
 * Returns a cached backend instance. Auto resolution performs bounded host
 * checks before selection; an explicit preference skips host detection. Backend
 * instances keep no per-pane state, which remains persisted on child records.
 */
function resolveAutoMux(): Multiplexer {
  const context = resolveCurrentMuxContext();
  if (context.kind === "unavailable") {
    throw new MultiplexerContextUnavailableError(context.message);
  }
  if (context.kind === "ready") {
    return getMux({ preference: context.target.mux });
  }
  return detachedTmuxFallback();
}

export function getMux(opts: GetMuxOptions = {}): Multiplexer {
  const preference = opts.preference ?? "auto";
  if (preference === "auto") return resolveAutoMux();

  switch (preference) {
    case "tmux":
      return getOrCreate("tmux", () => new TmuxMultiplexer());
    case "zellij":
      return getOrCreate("zellij", () => new ZellijMultiplexer());
    case "herdr":
      return getOrCreate("herdr", () => new HerdrMultiplexer());
    case "rex":
      return getOrCreate("rex", () => new RexMultiplexer());
    case "herdr-core":
      return getOrCreate("herdr-core", () => new HerdrCoreMultiplexer());
    case "wezterm":
      return getOrCreate("wezterm", () => new WezTermMultiplexer());
    case "cmux":
      return getOrCreate("cmux", () => new CmuxMultiplexer());
    case "kitty":
      return getOrCreate("kitty", () => new KittyMultiplexer());
    default:
      return assertNever(preference);
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Internal: instance cache + test seams
 * ──────────────────────────────────────────────────────────────────────────── */

const instances = new Map<MuxName, Multiplexer>();

function getOrCreate(name: MuxName, factory: () => Multiplexer): Multiplexer {
  let inst = instances.get(name);
  if (!inst) {
    inst = factory();
    instances.set(name, inst);
  }
  return inst;
}

/** Test seam: replace the cached tmux backend. Pass `undefined` to restore. */
export function __setTmuxMultiplexer(impl: Multiplexer | undefined): void {
  if (impl) instances.set("tmux", impl);
  else instances.delete("tmux");
}

/** Test seam: replace the cached zellij backend. Pass `undefined` to restore. */
export function __setZellijMultiplexer(impl: Multiplexer | undefined): void {
  if (impl) instances.set("zellij", impl);
  else instances.delete("zellij");
}

/** Test seam: replace the cached Rex backend. Pass `undefined` to restore. */
export function __setRexMultiplexer(impl: Multiplexer | undefined): void {
  if (impl) instances.set("rex", impl);
  else instances.delete("rex");
}

/** Test seam: clear all cached backend instances (forces re-instantiation). */
export function __resetMuxInstances(): void {
  instances.clear();
}
