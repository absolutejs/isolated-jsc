/**
 * `@absolutejs/isolated-jsc/health` — the health checks of isolated-jsc, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team.
 *
 *   const checker = createHealthChecker({ checks: createIsolatedJscHealthChecks() });
 *
 * Nothing to wire, and quiet is never broken: an app that runs no sandbox
 * passes. Guest code throwing, not compiling or hitting its own limits is the
 * guest's business, not a failure of the sandbox. No message holds guest
 * code, its output, a pool key or a tenant.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  isolatedJscCounts,
  isolatedJscFallbacks,
  isolatedJscHealthEvents,
  isolatedJscKeys,
  isolatedJscLimits,
  isolatedJscRunsPastTimeout,
  type IsolatedJscFailureKind,
  type IsolatedJscHealthEvent,
  type IsolatedJscHealthSeries,
} from "./healthLog";

export {
  clearIsolatedJscHealthLog,
  type IsolatedJscHealthEvent,
} from "./healthLog";

export type IsolatedJscHealthCheckName =
  | "isolated_jsc_startup"
  | "isolated_jsc_backend"
  | "isolated_jsc_crashes"
  | "isolated_jsc_timeouts"
  | "isolated_jsc_limits"
  | "isolated_jsc_disposal"
  | "isolated_jsc_checkpoints"
  | "isolated_jsc_hibernation"
  | "isolated_jsc_capabilities"
  | "isolated_jsc_pools"
  | "isolated_jsc_hooks";

export type IsolatedJscHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A missing native library and a runtime that can't be locked down fail
   *  at once. */
  failAfter?: number;
  /** Share of calls to the app's hooks failing that warns. Default 0.01.
   *  Everything else warns at one failure. */
  warnShare?: number;
  /** Share of runs ending at a time, memory or result limit that warns.
   *  Default 0.25. Guest code does this, but many at once can mean the host
   *  is overloaded or the limits are too tight. */
  limitShare?: number;
  /** A run still going this long after its own timeout fails
   *  `isolated_jsc_timeouts`: the timeout didn't stop it. Default 10 s. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly IsolatedJscHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<IsolatedJscHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/isolated-jsc";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = 10_000;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
const DEFAULT_LIMIT_SHARE = 0.25;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* A share of limits means little over a handful of runs. */
const RUNS_TO_JUDGE_LIMITS = 20;

/* These stay until something changes, so one is enough. */
const LASTING: readonly IsolatedJscHealthEvent["kind"][] = [
  "credentials",
  "full",
  "library",
  "lockdown",
  "readonly",
];
const REASONS: Partial<Record<IsolatedJscFailureKind, string>> = {
  busy: ": too many are asking at once",
  crashed: ": the sandbox's worker died",
  credentials: ": the key or password is refused",
  down: ": it can't be reached",
  full: ": the disk is full",
  invalid: ": the saved state can't be read back",
  library:
    ": the JavaScriptCore library isn't installed or can't be found on this machine",
  lockdown: ": this runtime can't lock the sandbox down, and it is required",
  lost: ": the saved state was gone when it was needed",
  output: ": it answers with something too large or of the wrong shape",
  readonly: ": it can't be written by this user",
  rejected: ": it refuses what is sent",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly IsolatedJscHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly IsolatedJscHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

/* For what people can do without: it never takes the status page down. */
const atMostWarn = (result: CheckResult): CheckResult =>
  result.status === "fail" ? { ...result, status: "warn" } : result;

export const createIsolatedJscHealthChecks = (
  options: IsolatedJscHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
  const limitShare = options.limitShare ?? DEFAULT_LIMIT_SHARE;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: IsolatedJscHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: IsolatedJscHealthSeries,
    words: { failed: string; working: string },
    settings: { share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = isolatedJscHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = isolatedJscCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = parts.find(
      ({ failures, share }) => failures.length > 0 && share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "isolated_jsc_startup",
    {
      impact: "major_outage",
      summary:
        "New sandboxes can't start, so nothing that runs code in one works. Sandboxes already running keep working.",
      title: "Starting sandboxes",
    },
    () =>
      judge("startup", {
        failed: "Starting a sandbox failed",
        working: "Sandboxes start",
      }),
  );

  add(
    "isolated_jsc_backend",
    {
      summary:
        "Sandboxes asked for the native JavaScriptCore backend but run on the Worker backend, which starts slower and uses more memory. Install the library or run `isolated-jsc-doctor` for this machine's paths.",
      title: "Native sandbox backend",
    },
    () => {
      const fallbacks = isolatedJscFallbacks(now() - windowMs);
      const total = fallbacks.ffi + fallbacks.library;
      const observed = { ...fallbacks, windowMs };
      if (total === 0)
        return verdict(
          "pass",
          "Sandboxes run on the backend they ask for",
          observed,
        );
      const why =
        fallbacks.library > 0
          ? "the JavaScriptCore library isn't found"
          : "the native backend failed to start";
      return verdict(
        "warn",
        `${plural(total, "sandbox", "sandboxes")} fell back to the Worker backend ${inWindow}: ${why}`,
        observed,
      );
    },
  );

  add(
    "isolated_jsc_crashes",
    {
      impact: "partial_outage",
      summary:
        "Sandboxes die while running code, so what they were doing fails and starts over in a new one.",
      title: "Sandboxes staying up",
    },
    () =>
      judge("runs", {
        failed: "A sandbox died while running",
        working: "Sandboxes stay up while they run",
      }),
  );

  add(
    "isolated_jsc_timeouts",
    {
      impact: "partial_outage",
      summary:
        "Code in a sandbox runs on past its time limit, so the limit isn't stopping it and it holds a thread and memory. Restart the process if it doesn't clear.",
      title: "Stopping code at its time limit",
    },
    () => {
      const stuck = isolatedJscRunsPastTimeout(stuckAfterMs, now());
      const observed = { stuck, stuckAfterMs };
      return stuck > 0
        ? verdict(
            "fail",
            `${plural(stuck, "run is", "runs are")} still going over ${Math.round(stuckAfterMs / 1_000)} seconds past its time limit`,
            observed,
          )
        : verdict("pass", "Code stops at its time limit", observed);
    },
  );

  add(
    "isolated_jsc_limits",
    {
      summary:
        "Many runs end at their time, memory or result limit. Guest code does this, but this many at once can mean the host is overloaded or the limits are too tight for the work.",
      title: "Runs ending at their limits",
    },
    () => {
      const since = now() - windowMs;
      const limits = isolatedJscLimits(since);
      const runs = isolatedJscKeys("runs").reduce((sum, key) => {
        const counts = isolatedJscCounts("runs", key, since);
        return sum + counts.ok + counts.failed;
      }, 0);
      const limited = limits.memory + limits.result + limits.timeout;
      const observed = { ...limits, runs, windowMs };
      if (runs < RUNS_TO_JUDGE_LIMITS || limited / runs < limitShare)
        return verdict("pass", "Few runs end at their limits", observed);
      const [most] = (["timeout", "memory", "result"] as const).toSorted(
        (a, b) => limits[b] - limits[a],
      );
      const which = {
        memory: "memory limit",
        result: "result size limit",
        timeout: "time limit",
      }[most ?? "timeout"];
      return verdict(
        "warn",
        `${limited} of ${runs} runs ended at a limit ${inWindow}, most at the ${which}`,
        observed,
      );
    },
  );

  add(
    "isolated_jsc_disposal",
    {
      summary:
        "Sandboxes that are done can't be shut down, so their threads and memory stay taken until the process restarts.",
      title: "Shutting sandboxes down",
    },
    () =>
      judge("disposal", {
        failed: "Shutting a sandbox down failed",
        working: "Sandboxes shut down when done",
      }),
  );

  add(
    "isolated_jsc_checkpoints",
    {
      summary:
        "A sandbox's state can't be saved or restored, so hibernated sandboxes start over empty.",
      title: "Saving sandbox state",
    },
    () =>
      judge("checkpoints", {
        failed: "Saving or restoring a sandbox's state failed",
        working: "Sandbox state is saved and restored",
      }),
  );

  add(
    "isolated_jsc_hibernation",
    {
      impact: "partial_outage",
      summary:
        "The store that keeps sleeping sandboxes fails, so a sandbox that wakes starts over empty and loses what it held.",
      title: "Sleeping sandboxes",
    },
    () =>
      judge("hibernation", {
        failed: "Putting a sandbox to sleep or waking it failed",
        working: "Sleeping sandboxes are kept and woken",
      }),
  );

  add(
    "isolated_jsc_capabilities",
    {
      impact: "partial_outage",
      summary:
        "A tool the app gives sandboxed code fails, so code that uses it fails. `observed.failing` names the tools. Code asking for a tool it may not use, or sending bad input, is not counted.",
      title: "Tools for sandboxed code",
    },
    () =>
      judge("capabilities", {
        failed: "A tool for sandboxed code failed",
        working: "Tools for sandboxed code work",
      }),
  );

  add(
    "isolated_jsc_pools",
    {
      summary:
        "A pool was asked for a new sandbox while every sandbox in it was busy, so it grew past its `maxSize`. Raise it, or expect more memory in use.",
      title: "Sandbox pool size",
    },
    () =>
      atMostWarn(
        judge("pools", {
          failed: "A sandbox pool grew past its size",
          working: "Sandbox pools stay within their size",
        }),
      ),
  );

  add(
    "isolated_jsc_hooks",
    {
      summary:
        "One of the app's own hooks (`onAudit`, `onTransition`) throws. A throwing `onAudit` fails the tool call it was recording.",
      title: "The app's sandbox hooks",
    },
    () =>
      atMostWarn(
        judge(
          "hooks",
          {
            failed: "One of the app's sandbox hooks failed",
            working: "The app's sandbox hooks work",
          },
          { share: warnShare },
        ),
      ),
  );

  return checks;
};
