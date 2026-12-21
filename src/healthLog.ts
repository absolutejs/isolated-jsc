// What isolated-jsc saw while it ran, for the checks in
// `@absolutejs/isolated-jsc/health`: isolates starting, runs ending, isolates
// being disposed, checkpoints, hibernation, capability tools, pools and the
// app's own hooks.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Guest code, its results, its
// console and capability inputs are never kept. Tool names and hook names are
// kept to tell parts apart; pool keys (often tenants) never are.

export type IsolatedJscHealthSeries =
  | "capabilities"
  | "checkpoints"
  | "disposal"
  | "hibernation"
  | "hooks"
  | "pools"
  | "runs"
  | "startup";

/** A failure's meaning. A missing native library, a runtime that can't be
 *  locked down and a store that refuses its credentials last until something
 *  changes. */
export type IsolatedJscFailureKind =
  | "busy"
  | "crashed"
  | "credentials"
  | "down"
  | "error"
  | "full"
  | "invalid"
  | "library"
  | "lockdown"
  | "lost"
  | "output"
  | "readonly"
  | "rejected"
  | "timeout";

/** How guest code ended when it hit one of its own limits. */
export type IsolatedJscLimit = "memory" | "result" | "timeout";

export type IsolatedJscHealthEvent = {
  at: number;
  /** The part, so each is judged by itself. Never guest code or a pool key. */
  key: string;
  kind: IsolatedJscFailureKind | "success";
  ok: boolean;
};

export type IsolatedJscHealthCounts = { failed: number; ok: number };

type IsolatedJscHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, IsolatedJscHealthCounts>>;
  /** Auto backend falls back to the Worker, by minute and reason. */
  fallbacks: Map<number, { ffi: number; library: number }>;
  idCount: number;
  ids: WeakMap<object, number>;
  lastSuccess: Map<string, number>;
  /** Runs that hit a limit, by minute and limit. */
  limits: Map<number, Record<IsolatedJscLimit, number>>;
  /** Errors already recorded: a dead isolate rejects later calls with the
   *  error that killed it, which is one event, not many. */
  recorded: WeakSet<object>;
  series: Map<IsolatedJscHealthSeries, IsolatedJscHealthEvent[]>;
  /** Runs in flight and when their own timeout passes. */
  waiting: Map<symbol, { deadline: number; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/isolated-jsc/health-log");

const isLog = (value: unknown): value is IsolatedJscHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "counts") instanceof Map &&
  Reflect.get(value, "limits") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: IsolatedJscHealthLog = {
    counts: new Map(),
    fallbacks: new Map(),
    idCount: 0,
    ids: new WeakMap(),
    lastSuccess: new Map(),
    limits: new Map(),
    recorded: new WeakSet(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

/* Tool names come from the app, but keep the maps bounded anyway. */
const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const minuteOf = (when: number) => Math.floor(when / MINUTE) * MINUTE;

/* Per-minute buckets older than the retention go when a new one opens. */
const bucket = <Value>(
  minutes: Map<number, Value>,
  when: number,
  fresh: () => Value,
) => {
  const minute = minuteOf(when);
  let value = minutes.get(minute);
  if (value === undefined) {
    value = fresh();
    minutes.set(minute, value);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  return value;
};

const count = (
  name: string,
  added: Partial<IsolatedJscHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const counts = bucket(minutes, when, () => ({ failed: 0, ok: 0 }));
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (
  series: IsolatedJscHealthSeries,
  event: IsolatedJscHealthEvent,
) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordIsolatedJscSuccess = (
  series: IsolatedJscHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordIsolatedJscProblem = (
  series: IsolatedJscHealthSeries,
  key: string,
  kind: IsolatedJscFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
/* Stores often wrap the reason they failed. */
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);
  return chain;
};

const textOf = (error: unknown) =>
  ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");

const kindOf = (error: unknown): IsolatedJscFailureKind => {
  const text = textOf(error);
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  if (/JscLibraryNotFoundError/u.test(text)) return "library";
  if (/LockdownUnavailableError/u.test(text)) return "lockdown";
  if (/isolate worker errored/u.test(text)) return "crashed";
  if (/ENOSPC|EDQUOT|disk full/iu.test(text)) return "full";
  if (/EROFS|EACCES|EPERM/u.test(text)) return "readonly";
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|access.?denied|forbidden|permission denied|password authentication/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 429 ||
    /EMFILE|ENFILE/u.test(text) ||
    /rate.?limit|throttl|slow.?down|too many (?:requests|clients|connections)/iu.test(
      text,
    )
  )
    return "busy";
  if (
    status === 408 ||
    status === 504 ||
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|fetch failed|unable to connect|connection (?:closed|ended|terminated)/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const isolatedJscFailureKind = (
  error: unknown,
): IsolatedJscFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordIsolatedJscFailure = (
  series: IsolatedJscHealthSeries,
  key: string,
  error: unknown,
) => recordIsolatedJscProblem(series, key, isolatedJscFailureKind(error));

/** Whether this error was recorded before; marks it recorded. */
export const seenIsolatedJscError = (error: unknown) => {
  if (!(error instanceof Object)) return false;
  if (log.recorded.has(error)) return true;
  log.recorded.add(error);
  return false;
};

/** A run starts. Returns the function that marks it finished. */
export const startIsolatedJscRun = (timeoutMs: number | undefined) => {
  const wait = Symbol("run");
  const startedAt = Date.now();
  const deadline =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? startedAt + timeoutMs
      : Infinity;
  log.waiting.set(wait, { deadline, startedAt });
  return () => {
    log.waiting.delete(wait);
  };
};

/** Runs still going this long after their own timeout passed. */
export const isolatedJscRunsPastTimeout = (graceMs: number, now: number) =>
  [...log.waiting.values()].filter(({ deadline }) => now >= deadline + graceMs)
    .length;

export const recordIsolatedJscLimit = (
  limit: IsolatedJscLimit,
  when = Date.now(),
) => {
  const counts = bucket(log.limits, when, () => ({
    memory: 0,
    result: 0,
    timeout: 0,
  }));
  counts[limit] += 1;
};

export const isolatedJscLimits = (since: number) => {
  const total: Record<IsolatedJscLimit, number> = {
    memory: 0,
    result: 0,
    timeout: 0,
  };
  for (const [minute, counts] of log.limits) {
    if (minute + MINUTE <= since) continue;
    total.memory += counts.memory;
    total.result += counts.result;
    total.timeout += counts.timeout;
  }
  return total;
};

/** The auto backend fell back to the Worker. */
export const recordIsolatedJscFallback = (
  reason: "ffi" | "library",
  when = Date.now(),
) => {
  bucket(log.fallbacks, when, () => ({ ffi: 0, library: 0 }))[reason] += 1;
};

export const isolatedJscFallbacks = (since: number) => {
  const total = { ffi: 0, library: 0 };
  for (const [minute, counts] of log.fallbacks) {
    if (minute + MINUTE <= since) continue;
    total.ffi += counts.ffi;
    total.library += counts.library;
  }
  return total;
};

/** A number for a pool, so no key has to be kept. */
export const isolatedJscPartId = (part: object) => {
  let id = log.ids.get(part);
  if (id === undefined) {
    id = ++log.idCount;
    log.ids.set(part, id);
  }
  return id;
};

/** Call one of the app's own hooks. It can't break its caller. */
export const watchIsolatedJscHook = (hook: string, run: () => unknown) => {
  try {
    const result = run();
    if (result instanceof Promise)
      void result.then(
        () => recordIsolatedJscSuccess("hooks", hook),
        (error: unknown) => recordIsolatedJscFailure("hooks", hook, error),
      );
    else recordIsolatedJscSuccess("hooks", hook);
  } catch (error) {
    recordIsolatedJscFailure("hooks", hook, error);
  }
};

export const isolatedJscCounts = (
  series: IsolatedJscHealthSeries,
  key: string,
  since: number,
) => {
  const total: IsolatedJscHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

/** Every part of a series that has counts, events or not. */
export const isolatedJscKeys = (series: IsolatedJscHealthSeries) =>
  [...log.counts.keys()]
    .filter((name) => name.startsWith(`${series}:`))
    .map((name) => name.slice(series.length + 1));

export const isolatedJscHealthEvents = (series: IsolatedJscHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearIsolatedJscHealthLog = () => {
  log.counts.clear();
  log.fallbacks.clear();
  log.lastSuccess.clear();
  log.limits.clear();
  log.recorded = new WeakSet();
  log.series.clear();
  log.waiting.clear();
};
