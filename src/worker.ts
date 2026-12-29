/**
 * Worker-side entry point. Spawned by the host as a Bun `Worker`; from here on
 * we live in our own JSC VM with our own heap. We never `import` anything that
 * touches the host's filesystem / network beyond `bun:jsc` (debug primitives:
 * `heapSize` and `heapStats`).
 *
 * Hardening (T2.1): user-script `globalThis` is *not* the worker's `globalThis`.
 * We delete deletable host-capability globals (fetch, process, Worker, etc.)
 * from the worker's globalThis, save references to the things our own
 * infrastructure needs (postMessage, addEventListener, setInterval, etc.)
 * BEFORE deletion, and run user code in a `with(sandbox)` block whose sandbox
 * inherits from a frozen prototype carrying safe globals (Math, JSON, Promise,
 * URL, crypto, …) and `undefined` for everything dangerous. User code's
 * `globalThis` is the sandbox itself, so `globalThis.fetch`, `this.fetch`,
 * and bare `fetch` all resolve to `undefined`.
 *
 * Residuals on stock Bun: `(0, eval)('Bun')` and `new Function('return Bun')()`
 * reach the real global, where `Bun` is non-configurable, and `import()` loads
 * any module. When the runtime provides `lockdown()` in `bun:jsc` (AbsoluteJS
 * patched Bun 1.4.4+absolute.2+), handleInit calls it after hardening, which
 * removes `Bun` and makes `import()` reject. See SECURITY.md.
 */

import * as jsc from "bun:jsc";
import { workerHeapBytes } from "./workerHeap";
import type {
  WireMetrics,
  HostMessage,
  WireError,
  WireValue,
  WorkerEvent,
  WorkerInitMessage,
  WorkerMessage,
  WorkerReply,
} from "./protocol";
import type {
  ContextCheckpoint,
  ContextCheckpointOptions,
  ContextCheckpointSkippedKey,
} from "./types";

declare const self: Worker & {
  postMessage: (message: WorkerMessage) => void;
};

const encodedBytes = (value: unknown): number | undefined => {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return undefined;
  }
};

const createDataCheckpoint = (
  backend: ContextCheckpoint["backend"],
  entries: Iterable<[string, unknown]>,
  options?: ContextCheckpointOptions,
): ContextCheckpoint => {
  const data: Record<string, unknown> = {};
  const skipped: ContextCheckpointSkippedKey[] = [];
  let byteLength = encodedBytes(data) ?? 2;

  for (const [name, value] of entries) {
    if (name === "globalThis") continue;
    if (options?.include !== undefined && !options.include.includes(name)) {
      skipped.push({ key: name, reason: "excluded" });
      continue;
    }
    if ((options?.exclude ?? []).includes(name)) {
      skipped.push({ key: name, reason: "excluded" });
      continue;
    }

    try {
      structuredClone(value);
    } catch {
      skipped.push({ key: name, reason: "not-clonable" });
      continue;
    }

    const nextData = { ...data, [name]: value };
    const nextBytes = encodedBytes(nextData);
    if (nextBytes === undefined) {
      skipped.push({ key: name, reason: "not-clonable" });
      continue;
    }
    if (options?.maxBytes !== undefined && nextBytes > options.maxBytes) {
      skipped.push({ key: name, reason: "over-max-bytes", bytes: nextBytes });
      continue;
    }
    data[name] = value;
    byteLength = nextBytes;
  }

  return {
    backend,
    byteLength,
    data,
    included: Object.keys(data).length,
    schemaVersion: 1,
    skipped,
    skippedCount: skipped.length,
  };
};

// ─── Infrastructure capture ─────────────────────────────────────────────────
// Saved at module load, BEFORE anything else runs. Our infrastructure uses
// these instead of the live `self.X`, so we survive the hardening step
// (which deletes the same names from `globalThis`) and any user-code
// monkey-patching of replacements.

const postMessageToHost = self.postMessage.bind(self);
const addHostListener = self.addEventListener.bind(self);
const setIntervalSafe = setInterval;
const setTimeoutSafe = setTimeout;
const clearTimeoutSafe = clearTimeout;
const setImmediateSafe = setImmediate;
const processExit = process.exit.bind(process);
// Saved before sandboxed code can replace `performance.now` on the shared
// object or reach `process` (hardening deletes it).
const nowSafe = performance.now.bind(performance);
const threadCpuUsage =
  typeof process.threadCpuUsage === "function"
    ? process.threadCpuUsage.bind(process)
    : undefined;
const stderrWrite = process.stderr.write.bind(process.stderr);

// ─── State ──────────────────────────────────────────────────────────────────

type CompiledScript = (sandbox: Record<string, unknown>) => unknown;

const contexts = new Map<number, Record<string, unknown>>();
const scripts = new Map<number, CompiledScript>();
/** Callables: precompiled function expressions bound to a context.
 * Each entry holds the already-evaluated function value plus the
 * contextId it was compiled against. Per-call cost is
 * `fn.apply(undefined, args)`. When a context is disposed, all
 * callables bound to it are cleared too (so the host-side `.call()`
 * gets a clear "unknown callableId" error instead of silently
 * running against orphan state). */
const callables = new Map<
  number,
  { fn: (...args: unknown[]) => unknown; contextId: number }
>();

let nextCallId = 1;
const pendingRefCalls = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: unknown) => void }
>();

let initialized = false;
let memoryLimitMb = 64;
let sandboxPrototype: Record<string, unknown> | null = null;

// ─── Wire value rehydration ─────────────────────────────────────────────────

const rehydrate = (wire: WireValue): unknown => {
  if (wire.kind === "value") return wire.value;
  if (wire.kind === "externalCopy") return wire.value;
  const { refId } = wire;
  return (...args: unknown[]): Promise<unknown> => {
    const callId = nextCallId++;
    return new Promise((resolve, reject) => {
      pendingRefCalls.set(callId, { resolve, reject });
      postMessageToHost({
        type: "refCall",
        callId,
        refId,
        args,
      } satisfies WorkerEvent);
    });
  };
};

const STANDARD_ERROR_KEYS = new Set(["name", "message", "stack", "cause"]);

const wrapError = (error: unknown, depth = 0): WireError => {
  if (!(error instanceof Error)) {
    return { name: "Error", message: String(error) };
  }
  const wire: WireError = {
    name: error.name,
    message: error.message,
  };
  if (typeof error.stack === "string" && error.stack.length > 0) {
    wire.stack = error.stack;
  }
  // Walk the cause chain, but bound depth so a circular `cause: self` can't
  // loop forever.
  if (error.cause !== undefined && error.cause !== null && depth < 10) {
    wire.cause = wrapError(error.cause, depth + 1);
  }
  // Custom Error subclasses (FooError with `.code`, `.statusCode`, etc.)
  // carry instance data beyond name/message. Capture enumerable own props
  // that aren't standard Error keys, dropping anything not cloneable.
  const props: Record<string, unknown> = {};
  let hasProps = false;
  for (const key of Object.keys(error)) {
    if (STANDARD_ERROR_KEYS.has(key)) continue;
    const value = (error as unknown as Record<string, unknown>)[key];
    try {
      structuredClone(value);
      props[key] = value;
      hasProps = true;
    } catch {
      // skip non-clonable
    }
  }
  if (hasProps) wire.props = props;
  return wire;
};

const rebuildError = (wire: WireError): Error => {
  const error = new Error(wire.message);
  error.name = wire.name;
  if (wire.stack !== undefined) error.stack = wire.stack;
  if (wire.cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = rebuildError(wire.cause);
  }
  if (wire.props !== undefined) {
    for (const [key, value] of Object.entries(wire.props)) {
      (error as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return error;
};

const jsonByteSize = (value: unknown): number | undefined => {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return undefined;
  }
};

const enforceResultSize = (
  value: unknown,
  maxResultBytes: number | undefined,
): void => {
  if (maxResultBytes === undefined) return;
  const observedBytes = jsonByteSize(value);
  if (observedBytes === undefined || observedBytes <= maxResultBytes) return;
  const error = new Error(
    `Result size (${observedBytes} bytes) exceeded the ${maxResultBytes} byte limit`,
  ) as Error & {
    code: string;
    maxResultBytes: number;
    observedBytes: number;
  };
  error.name = "ResultSizeError";
  error.code = "RESULT_SIZE_LIMIT";
  error.maxResultBytes = maxResultBytes;
  error.observedBytes = observedBytes;
  throw error;
};

// ─── Hardening (T2.1) ───────────────────────────────────────────────────────

/**
 * Host-capability globals we want gone from the sandbox. Some are deletable
 * from `globalThis` (clean removal); some (notably `Bun`) are non-configurable
 * and must be shadowed via the sandbox object. We do both: delete what's
 * deletable AND shadow every name on the sandbox prototype, belt-and-suspenders.
 */
const HARDEN_TARGETS = [
  // Network
  "fetch",
  "WebSocket",
  "EventSource",
  "XMLHttpRequest",
  // Subprocess / FS / process control
  "Bun",
  "process",
  "Deno",
  "require",
  // Threading / host comms
  "Worker",
  "MessageChannel",
  "BroadcastChannel",
  "postMessage",
  "addEventListener",
  "removeEventListener",
  "close",
  // Browser-side capabilities
  "navigator",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "caches",
  "serviceWorker",
] as const;

const hardenGlobals = (unsafelyExposeGlobals: string[]): void => {
  const g = globalThis as Record<string, unknown>;
  const exposed = new Set(unsafelyExposeGlobals);
  for (const name of HARDEN_TARGETS) {
    if (exposed.has(name)) continue;
    try {
      delete g[name];
    } catch {
      // Non-configurable (e.g. `Bun`). The sandbox-prototype shadow below
      // still hides it from bare identifier lookup, `this.X`, and
      // `globalThis.X`. Indirect-eval escape remains documented.
    }
  }
};

/**
 * Build the sandbox prototype. We DON'T inherit from globalThis — a
 * `with(sandbox)` block's scope chain falls through to the enclosing
 * function / module / global scope automatically, so safe built-ins like
 * `Math` / `JSON` / `Promise` resolve via that fallthrough at no heap cost.
 * Inheriting from globalThis instead duplicated JSC's globalThis structure
 * chain and pushed cold-start heap from ~12 MB to ~46 MB, breaking small
 * memoryLimit caps.
 *
 * The only OWN properties on the prototype are the non-deletable
 * `HARDEN_TARGETS` shadowed as `undefined`. Configurable targets (fetch,
 * process, …) were already removed by hardenGlobals from the worker's real
 * globalThis, so with-fallthrough finds them gone.
 */
const buildSandboxPrototype = (
  harden: boolean,
  unsafelyExposeGlobals: string[],
): Record<string, unknown> => {
  const proto = Object.create(null) as Record<string, unknown>;
  if (!harden) return proto;
  const exposed = new Set(unsafelyExposeGlobals);
  for (const name of HARDEN_TARGETS) {
    if (exposed.has(name)) continue;
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    // Configurable targets: hardenGlobals deleted them from globalThis,
    // so with-fallthrough already returns undefined. The shadow here is
    // belt-and-suspenders for the `globalThis.fetch` / `this.fetch` paths
    // (where with-fallthrough doesn't apply — those are explicit lookups
    // on the sandbox itself or its inherited globalThis pointer).
    //
    // Non-configurable targets (Bun): hardenGlobals couldn't delete, so
    // the shadow is the ONLY line of defense. Both paths use the same
    // defineProperty call.
    if (desc === undefined) continue; // not present in this Bun build
    proto[name] = undefined;
  }
  return proto;
};

/** Shared across all contexts of this isolate. Closes `globalThis.X` and
 * `this.X` escapes for non-deletable globals (Bun) while letting
 * `globalThis.JSON` / `this.Math.PI` keep working. We use Object.create on
 * globalThis (not a Proxy) because Proxy's `get` trap can't lie about
 * non-configurable + non-writable properties of the target — and `Bun`,
 * `globalThis` itself, and a few others on the worker's globalThis fall in
 * that bucket. The own-property shadow on an Object.create wrapper sidesteps
 * the invariant since the shadow is on a DIFFERENT object from the target. */
let globalThisShadow: object | null = null;
const buildGlobalThisShadow = (
  harden: boolean,
  unsafelyExposeGlobals: string[],
): object => {
  if (!harden) return globalThis;
  const exposed = new Set(unsafelyExposeGlobals);
  const shadow = Object.create(globalThis);
  for (const name of HARDEN_TARGETS) {
    if (exposed.has(name)) continue;
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    if (desc === undefined) continue;
    Object.defineProperty(shadow, name, {
      value: undefined,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  return shadow;
};

const newSandbox = (): Record<string, unknown> => {
  const sandbox = Object.create(sandboxPrototype) as Record<string, unknown>;
  // `sandbox.globalThis` = the Proxy so `globalThis.X` and `this.X` resolve
  // through it. Bare identifiers fall through to outer scope without hitting
  // the Proxy. defineProperty because the inherited `globalThis` slot from
  // the worker's globalThis is non-writable.
  Object.defineProperty(sandbox, "globalThis", {
    value: globalThisShadow,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  return sandbox;
};

// ─── Compile ────────────────────────────────────────────────────────────────

/**
 * Compile user source. We wrap in an async-aware `(function () { with (this)
 * { return eval(...); } }).call(sandbox)` so:
 *
 * - statements like `while`, `for`, `function foo() {}` work (eval's grammar
 *   accepts scripts, not just expressions);
 * - the with-block makes the sandbox the lookup root for bare identifiers;
 * - `this` inside the wrapper is the sandbox, so `this.X` resolves there;
 * - the script's completion value (vm.Script-style) is what comes back.
 *
 * Non-strict on purpose: `with` is forbidden under strict mode. User source
 * can opt into strict per-script by starting with `"use strict"` (which only
 * binds the user's own block).
 */
const compile = (source: string): CompiledScript => {
  const wrapped = `return (function () { with (this) { return eval(${JSON.stringify(source)}); } }).call(sandbox);`;
  return new Function("sandbox", wrapped) as CompiledScript;
};

// ─── Init ───────────────────────────────────────────────────────────────────

/**
 * A hardened isolate's console. Bun's console also carries a raw `write`, a
 * `Console` constructor and its `_stdout`/`_stderr` streams, any of which
 * would let sandboxed code print to the host process's stdout. So the global
 * is replaced, not patched: a frozen object with every console method, where
 * `log`/`info`/`debug`, `warn` and `error` go to the host's `onConsole` when
 * it captures and nowhere otherwise, and everything else does nothing.
 */
const installSandboxConsole = (capture: boolean): void => {
  const send =
    (level: "log" | "warn" | "error") =>
    (...args: unknown[]): void => {
      if (!capture) return;
      try {
        postMessageToHost({
          args,
          level,
          type: "console",
        } satisfies WorkerEvent);
      } catch {
        postMessageToHost({
          args: args.map((a) => {
            try {
              return JSON.parse(JSON.stringify(a));
            } catch {
              return String(a);
            }
          }),
          level,
          type: "console",
        } satisfies WorkerEvent);
      }
    };
  const replacement: Record<string, unknown> = Object.create(null);
  const nothing = (): void => undefined;
  for (const name of Object.getOwnPropertyNames(console))
    replacement[name] =
      typeof (console as unknown as Record<string, unknown>)[name] ===
      "function"
        ? nothing
        : undefined;
  replacement.log = send("log");
  replacement.info = send("log");
  replacement.debug = send("log");
  replacement.warn = send("warn");
  replacement.error = send("error");
  Object.freeze(replacement);
  Object.defineProperty(globalThis, "console", {
    configurable: false,
    enumerable: false,
    value: replacement,
    writable: false,
  });
};

const installConsoleCapture = (): void => {
  const consoleAny = console as unknown as Record<
    string,
    ((...a: unknown[]) => void) | undefined
  >;
  for (const level of ["log", "warn", "error"] as const) {
    const original = consoleAny[level];
    consoleAny[level] = (...args: unknown[]): void => {
      try {
        postMessageToHost({
          type: "console",
          level,
          args,
        } satisfies WorkerEvent);
      } catch {
        postMessageToHost({
          type: "console",
          level,
          args: args.map((a) => {
            try {
              return JSON.parse(JSON.stringify(a));
            } catch {
              return String(a);
            }
          }),
        } satisfies WorkerEvent);
      }
      if (original !== undefined) original(...args);
    };
  }
};

// The heap check runs every 50 ms while the isolate is busy and every second
// once it has been idle for a second, so a cell of hundreds of idle isolates
// does not spend most of a core polling. Sandboxed code runs only from a host
// message or from a timer it scheduled, and both mark activity, which also
// pulls an idle check forward. A synchronous loop blocks this thread, and
// with it any check, regardless of the interval.
const MEMORY_CHECK_BUSY_MS = 50;
const MEMORY_CHECK_IDLE_MS = 1000;
const IDLE_AFTER_MS = 1000;
let lastActivity = Date.now();
let idleCheck: ReturnType<typeof setTimeout> | undefined;
let memoryCheck: (() => void) | undefined;

const markActivity = (): void => {
  lastActivity = Date.now();
  if (idleCheck === undefined || memoryCheck === undefined) return;
  clearTimeoutSafe(idleCheck);
  idleCheck = undefined;
  setTimeoutSafe(memoryCheck, MEMORY_CHECK_BUSY_MS);
};

/** Sandboxed timers resolve to these wrappers through the `with` fallthrough,
 * so a tenant callback marks the isolate busy before it runs. */
const trackSandboxTimers = (): void => {
  const g = globalThis as Record<string, unknown>;
  const timers: [string, (...args: unknown[]) => unknown][] = [
    ["setTimeout", setTimeoutSafe as (...args: unknown[]) => unknown],
    ["setInterval", setIntervalSafe as (...args: unknown[]) => unknown],
    ["setImmediate", setImmediateSafe as (...args: unknown[]) => unknown],
  ];
  for (const [name, schedule] of timers) {
    g[name] = (callback: unknown, ...rest: unknown[]): unknown =>
      schedule(
        typeof callback === "function"
          ? (...args: unknown[]): unknown => {
              markActivity();
              return (callback as (...a: unknown[]) => unknown)(...args);
            }
          : callback,
        ...rest,
      );
  }
};

const startMemoryWatchdog = (): void => {
  const memoryLimitBytes = memoryLimitMb * 1024 * 1024;
  const check = (): void => {
    const observedBytes = workerHeapBytes(jsc);
    if (observedBytes > memoryLimitBytes) {
      postMessageToHost({
        type: "fatal",
        kind: "memory",
        observedBytes,
        memoryLimitMb,
      } satisfies WorkerEvent);
      setTimeoutSafe(() => processExit(1), 5);
      return;
    }
    if (Date.now() - lastActivity < IDLE_AFTER_MS) {
      setTimeoutSafe(check, MEMORY_CHECK_BUSY_MS);
    } else {
      idleCheck = setTimeoutSafe(() => {
        idleCheck = undefined;
        check();
      }, MEMORY_CHECK_IDLE_MS);
    }
  };
  memoryCheck = check;
  trackSandboxTimers();
  setTimeoutSafe(check, MEMORY_CHECK_BUSY_MS);
};

const handleInit = (message: WorkerInitMessage): void => {
  memoryLimitMb = message.memoryLimitMb;
  // Hardened: sandboxed code never reaches the process's stdout, captured or
  // not. Unhardened (trusted) isolates keep the old behavior, printing as
  // well as capturing.
  if (message.harden !== false) installSandboxConsole(message.captureConsole);
  else if (message.captureConsole) installConsoleCapture();
  if (typeof message.bootstrap === "string" && message.bootstrap.length > 0) {
    try {
      new Function(message.bootstrap)();
    } catch (error) {
      (console.error as (...a: unknown[]) => void)(
        "isolated-jsc bootstrap failed:",
        error,
      );
    }
  }
  // Harden order: build the prototype, then delete from the real globalThis.
  // The prototype uses Object.create(globalThis) so it inherits live; we
  // only place shadow `undefined` properties for the names we want hidden.
  // Doing the proto-build before delete also documents that the proto sees
  // the un-hardened set when needed (harden: false).
  const harden = message.harden !== false;
  const unsafelyExposeGlobals = message.unsafelyExposeGlobals ?? [];
  sandboxPrototype = buildSandboxPrototype(harden, unsafelyExposeGlobals);
  globalThisShadow = buildGlobalThisShadow(harden, unsafelyExposeGlobals);
  let lockedDown = false;
  if (harden) {
    hardenGlobals(unsafelyExposeGlobals);
    // Patched Bun's lockdown() removes the non-configurable `Bun` global and
    // makes import() reject, the two residuals hardening cannot close. It runs
    // after everything this worker needs is loaded and captured, and before
    // any sandboxed code. Stock Bun has no lockdown(); the host decides
    // whether that is acceptable (requireLockdown).
    const { lockdown } = jsc as { lockdown?: () => void };
    if (
      typeof lockdown === "function" &&
      !unsafelyExposeGlobals.includes("Bun")
    ) {
      lockdown();
      lockedDown = true;
    }
  }
  startMemoryWatchdog();
  initialized = true;
  postMessageToHost({ type: "ready", lockedDown } satisfies WorkerEvent);
};

// ─── Metrics ────────────────────────────────────────────────────────────────

type MetricsStart = { wall: number; cpu?: NodeJS.CpuUsage };

const startMetrics = (): MetricsStart => ({
  cpu: threadCpuUsage?.(),
  wall: nowSafe(),
});

const roundMs = (ms: number): number => Math.round(ms * 1000) / 1000;

/** CPU time is this isolate's thread time (user + system), so time spent
 * awaiting a host Reference is not counted. A run that overlaps another run
 * on the same isolate is charged for both while they overlap. Without
 * `process.threadCpuUsage` it falls back to wall time and says so. */
const finishMetrics = (start: MetricsStart): WireMetrics => {
  const wallMs = roundMs(nowSafe() - start.wall);
  if (start.cpu !== undefined && threadCpuUsage !== undefined) {
    const used = threadCpuUsage(start.cpu);
    return {
      cpuMs: roundMs((used.user + used.system) / 1000),
      cpuSource: "thread",
      heapBytes: workerHeapBytes(jsc),
      wallMs,
    };
  }
  return {
    cpuMs: wallMs,
    cpuSource: "wall",
    heapBytes: workerHeapBytes(jsc),
    wallMs,
  };
};

// ─── Dispatch ───────────────────────────────────────────────────────────────

const handleMessage = async (event: MessageEvent): Promise<void> => {
  const message = event.data as HostMessage;

  if (!initialized) {
    if ("op" in message && message.op === "init") {
      handleInit(message);
      return;
    }
    return;
  }

  if (message.op === "init") return;
  const request = message;

  if (request.op === "refReply") {
    const pending = pendingRefCalls.get(request.callId);
    if (pending === undefined) return;
    pendingRefCalls.delete(request.callId);
    if (request.error !== undefined) {
      pending.reject(rebuildError(request.error));
      return;
    }
    pending.resolve(
      request.result === undefined ? undefined : rehydrate(request.result),
    );
    return;
  }

  try {
    const reply: WorkerReply = await (async (): Promise<WorkerReply> => {
      switch (request.op) {
        case "compile": {
          const fn = compile(request.source);
          scripts.set(request.id, fn);
          return { id: request.id, ok: true, result: request.id };
        }
        case "compileCallable": {
          const sandbox = contexts.get(request.contextId);
          if (sandbox === undefined)
            throw new Error(`unknown contextId ${request.contextId}`);
          // Evaluate the source as a function expression inside the
          // sandbox's with-scope so the function's [[Scope]] captures
          // the context's globals (console, Promise, user-set globals).
          // Per-call invocation then runs against that scope.
          const compiledExpr = new Function(
            "sandbox",
            `return (function () { with (this) { return eval(${JSON.stringify(`(${request.source})`)}); } }).call(sandbox);`,
          );
          const value = compiledExpr(sandbox);
          if (typeof value !== "function") {
            throw new TypeError(
              `compileCallable source must evaluate to a function; got ${typeof value}`,
            );
          }
          callables.set(request.id, {
            contextId: request.contextId,
            fn: value as (...args: unknown[]) => unknown,
          });
          return { id: request.id, ok: true, result: request.id };
        }
        case "createContext": {
          const sandbox = newSandbox();
          // Restore checkpoint/snapshot first so seed code can read accumulated state.
          const restoredData = request.checkpoint?.data ?? request.snapshot;
          if (restoredData !== undefined) {
            for (const [name, value] of Object.entries(restoredData)) {
              sandbox[name] = value;
            }
          }
          // Then run seed code so it can define functions on top of the
          // restored data. Seed runs through compile() so it sees the
          // sandbox the same way a normal script does.
          if (request.seed !== undefined) {
            const seedFn = compile(request.seed);
            await seedFn(sandbox);
          }
          contexts.set(request.id, sandbox);
          return { id: request.id, ok: true, result: request.id };
        }
        case "snapshotContext": {
          const sandbox = contexts.get(request.contextId);
          if (sandbox === undefined)
            throw new Error(`unknown contextId ${request.contextId}`);
          const checkpoint = createDataCheckpoint(
            "worker",
            Object.getOwnPropertyNames(sandbox).map((name) => [
              name,
              (sandbox as Record<string, unknown>)[name],
            ]),
          );
          return {
            id: request.id,
            ok: true,
            result: { kind: "value", value: checkpoint.data },
          };
        }
        case "checkpointContext": {
          const sandbox = contexts.get(request.contextId);
          if (sandbox === undefined)
            throw new Error(`unknown contextId ${request.contextId}`);
          const checkpoint = createDataCheckpoint(
            "worker",
            Object.getOwnPropertyNames(sandbox).map((name) => [
              name,
              (sandbox as Record<string, unknown>)[name],
            ]),
            request.options,
          );
          return {
            id: request.id,
            ok: true,
            result: { kind: "value", value: checkpoint },
          };
        }
        case "setGlobal": {
          const sandbox = contexts.get(request.contextId);
          if (sandbox === undefined)
            throw new Error(`unknown contextId ${request.contextId}`);
          sandbox[request.name] = rehydrate(request.value);
          return { id: request.id, ok: true, result: null };
        }
        case "getGlobal": {
          const sandbox = contexts.get(request.contextId);
          if (sandbox === undefined)
            throw new Error(`unknown contextId ${request.contextId}`);
          return {
            id: request.id,
            ok: true,
            result: {
              kind: "value",
              value: sandbox[request.name],
            },
          };
        }
        case "run": {
          const script = scripts.get(request.scriptId);
          if (script === undefined)
            throw new Error(`unknown scriptId ${request.scriptId}`);
          const sandbox = contexts.get(request.contextId);
          if (sandbox === undefined)
            throw new Error(`unknown contextId ${request.contextId}`);
          const wantMetrics = request.withMetrics === true;
          const started = wantMetrics ? startMetrics() : undefined;
          const result = await script(sandbox);
          enforceResultSize(result, request.maxResultBytes);
          const reply: WorkerReply = {
            id: request.id,
            ok: true,
            result: { kind: "value", value: result },
          };
          if (started !== undefined) reply.metrics = finishMetrics(started);
          return reply;
        }
        case "call": {
          const callable = callables.get(request.callableId);
          if (callable === undefined)
            throw new Error(`unknown callableId ${request.callableId}`);
          const wantMetrics = request.withMetrics === true;
          const started = wantMetrics ? startMetrics() : undefined;
          const argValues = request.args.map((a) => rehydrate(a));
          const result = await callable.fn(...argValues);
          enforceResultSize(result, request.maxResultBytes);
          const reply: WorkerReply = {
            id: request.id,
            ok: true,
            result: { kind: "value", value: result },
          };
          if (started !== undefined) reply.metrics = finishMetrics(started);
          return reply;
        }
        case "disposeContext": {
          contexts.delete(request.contextId);
          // Cascade: drop any callables bound to this context so a
          // later `.call()` reports a clean "unknown callableId"
          // instead of silently invoking against an orphan sandbox.
          for (const [callableId, callable] of callables) {
            if (callable.contextId === request.contextId) {
              callables.delete(callableId);
            }
          }
          return { id: request.id, ok: true, result: null };
        }
        case "disposeScript": {
          scripts.delete(request.scriptId);
          return { id: request.id, ok: true, result: null };
        }
        case "disposeCallable": {
          callables.delete(request.callableId);
          return { id: request.id, ok: true, result: null };
        }
        case "heap": {
          return {
            id: request.id,
            ok: true,
            result: workerHeapBytes(jsc),
          };
        }
        default: {
          const exhaustive: never = request;
          throw new Error(`unknown op: ${JSON.stringify(exhaustive)}`);
        }
      }
    })();
    postMessageToHost(reply);
  } catch (error) {
    postMessageToHost({
      id: request.id,
      ok: false,
      error: wrapError(error),
    } satisfies WorkerReply);
  }
};

addHostListener("message", (event: MessageEvent): void => {
  markActivity();
  handleMessage(event).catch((err) => {
    stderrWrite(
      `[worker] handleMessage rejected: ${(err as Error).message}\n${(err as Error).stack ?? ""}\n`,
    );
  });
});
