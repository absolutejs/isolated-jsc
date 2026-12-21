import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CapabilityError,
  TimeoutError,
  createCapabilityBroker,
  createHibernatingIsolatePool,
  createIsolate,
  createIsolatePool,
  defineCapabilityTool,
  type HibernationStore,
  type Isolate,
} from "../src";
import {
  clearIsolatedJscHealthLog,
  createIsolatedJscHealthChecks,
  type IsolatedJscHealthCheckName,
  type IsolatedJscHealthOptions,
} from "../src/health";
import {
  isolatedJscCounts,
  isolatedJscLimits,
  recordIsolatedJscFallback,
  recordIsolatedJscLimit,
  recordIsolatedJscProblem,
  recordIsolatedJscSuccess,
  startIsolatedJscRun,
} from "../src/healthLog";

const isolates: Isolate[] = [];
beforeEach(() => clearIsolatedJscHealthLog());
afterEach(async () => {
  await Promise.all(isolates.splice(0).map((isolate) => isolate.dispose()));
  clearIsolatedJscHealthLog();
});

const run = async (
  name: IsolatedJscHealthCheckName,
  options: IsolatedJscHealthOptions = {},
) => {
  const check = createIsolatedJscHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("did not reject");
};

describe("isolated-jsc health", () => {
  test("quiet is never broken: with nothing run, every check passes", async () => {
    const checks = createIsolatedJscHealthChecks({ graceMs: 0 });
    expect(checks.map((check) => check.name)).toHaveLength(11);
    for (const check of checks) {
      const result = await check.check();
      expect([check.name, result.status]).toEqual([check.name, "pass"]);
      expect(check.describe?.source).toBe("@absolutejs/isolated-jsc");
      expect(check.describe?.audience).toBe("team");
    }
  });

  test("a sandbox that starts and runs is recorded as working", async () => {
    const isolate = await createIsolate();
    isolates.push(isolate);
    const context = await isolate.createContext();
    const script = await isolate.compileScript("1 + 1");
    expect(await script.run(context)).toBe(2);
    expect(
      isolatedJscCounts("startup", isolate.backend, 0).ok,
    ).toBeGreaterThanOrEqual(1);
    expect((await run("isolated_jsc_startup")).status).toBe("pass");
    expect((await run("isolated_jsc_crashes")).status).toBe("pass");
  });

  test("guest code throwing or not compiling is not the sandbox failing", async () => {
    const isolate = await createIsolate();
    isolates.push(isolate);
    const context = await isolate.createContext();
    // A backend may report bad syntax when compiling or when running.
    await rejection(
      isolate
        .compileScript("this is not javascript (")
        .then((script) => script.run(context)),
    );
    const thrower = await context.compileCallable(
      "() => { throw new Error('guest bug'); }",
    );
    for (let index = 0; index < 5; index += 1)
      await rejection(thrower.call([]));
    const crashes = await run("isolated_jsc_crashes");
    expect(crashes.status).toBe("pass");
    expect(crashes.observed?.failures).toBe(0);
  });

  test("a timeout is a limit, counted once, not a crash", async () => {
    const isolate = await createIsolate({ backend: "worker" });
    isolates.push(isolate);
    const context = await isolate.createContext();
    const loop = await isolate.compileScript("while (true) {}");
    expect(await rejection(loop.run(context, { timeout: 50 }))).toBeInstanceOf(
      TimeoutError,
    );
    // The dead isolate rejects later calls with the same error.
    await rejection(loop.run(context, { timeout: 50 }));
    expect(isolatedJscLimits(0).timeout).toBe(1);
    expect((await run("isolated_jsc_crashes")).observed?.failures).toBe(0);
    expect((await run("isolated_jsc_timeouts")).status).toBe("pass");
  });

  test("calls after the app disposed the isolate are the app's doing", async () => {
    const isolate = await createIsolate({ backend: "worker" });
    const context = await isolate.createContext();
    const script = await isolate.compileScript("1");
    await isolate.dispose();
    await rejection(script.run(context));
    expect((await run("isolated_jsc_crashes")).observed?.failures).toBe(0);
    expect(isolatedJscCounts("disposal", "worker", 0).ok).toBe(1);
  });

  test("sandboxes dying fail after three in a row, with the reason", async () => {
    for (let index = 0; index < 3; index += 1)
      recordIsolatedJscProblem("runs", "worker", "crashed");
    const result = await run("isolated_jsc_crashes");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "A sandbox died while running 3 times in a row: the sandbox's worker died",
    );
  });

  test("a missing native library fails startup at once", async () => {
    recordIsolatedJscProblem("startup", "ffi", "library");
    const result = await run("isolated_jsc_startup");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("JavaScriptCore library");
  });

  test("falling back to the Worker backend warns and says why", async () => {
    recordIsolatedJscFallback("library");
    const result = await run("isolated_jsc_backend");
    expect(result.status).toBe("warn");
    expect(result.message).toBe(
      "1 sandbox fell back to the Worker backend in the last 15 min: the JavaScriptCore library isn't found",
    );
  });

  test("a run past its own time limit fails the timeouts check", async () => {
    let clock = Date.now();
    const finished = startIsolatedJscRun(100);
    expect(
      (await run("isolated_jsc_timeouts", { now: () => clock })).status,
    ).toBe("pass");
    clock += 100 + 10_000;
    const result = await run("isolated_jsc_timeouts", { now: () => clock });
    expect(result.status).toBe("fail");
    expect(result.observed?.stuck).toBe(1);
    finished();
    expect(
      (await run("isolated_jsc_timeouts", { now: () => clock })).status,
    ).toBe("pass");
  });

  test("runs without a time limit are never stuck", async () => {
    const finished = startIsolatedJscRun(undefined);
    const later = Date.now() + 3_600_000;
    expect(
      (await run("isolated_jsc_timeouts", { now: () => later })).status,
    ).toBe("pass");
    finished();
  });

  test("many runs ending at their limits warn, a few do not", async () => {
    for (let index = 0; index < 20; index += 1)
      recordIsolatedJscSuccess("runs", "worker", Date.now() + index * 1_000);
    for (let index = 0; index < 4; index += 1) recordIsolatedJscLimit("memory");
    expect((await run("isolated_jsc_limits")).status).toBe("pass");
    for (let index = 0; index < 2; index += 1) recordIsolatedJscLimit("memory");
    const result = await run("isolated_jsc_limits");
    expect(result.status).toBe("warn");
    expect(result.message).toBe(
      "6 of 20 runs ended at a limit in the last 15 min, most at the memory limit",
    );
  });

  test("a failing tool is judged by itself; bad input and unknown tools are not counted", async () => {
    const broker = createCapabilityBroker(
      {
        broken: defineCapabilityTool<unknown, string, undefined>({
          handler: () => {
            throw new Error("connect ECONNREFUSED 10.0.0.1:443");
          },
        }),
        strict: defineCapabilityTool<number, number, undefined>({
          handler: (value) => value,
          validateInput: (input) => {
            if (typeof input !== "number") throw new TypeError("not a number");
            return input;
          },
        }),
      },
      { context: undefined },
    );
    for (let index = 0; index < 4; index += 1)
      await rejection(broker.call("strict", "nope"));
    await rejection(broker.call("missing"));
    expect((await run("isolated_jsc_capabilities")).status).toBe("pass");
    for (let index = 0; index < 3; index += 1)
      await rejection(broker.call("broken"));
    const result = await run("isolated_jsc_capabilities");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "A tool for sandboxed code failed 3 times in a row: it can't be reached",
    );
    expect(result.observed?.failing).toEqual(["broken"]);
  });

  test("a tool that times out is recorded, and its timer is cleared when it answers", async () => {
    const broker = createCapabilityBroker(
      {
        slow: defineCapabilityTool<unknown, string, undefined>({
          handler: () =>
            new Promise((resolve) => setTimeout(resolve, 200, "late")),
          timeoutMs: 20,
        }),
        quick: defineCapabilityTool<unknown, string, undefined>({
          handler: () => "fast",
          timeoutMs: 60_000,
        }),
      },
      { context: undefined },
    );
    const error = await rejection(broker.call("slow"));
    expect((error as CapabilityError).code).toBe("CAPABILITY_TIMEOUT");
    const started = performance.now();
    expect(await broker.call("quick")).toBe("fast");
    expect(performance.now() - started).toBeLessThan(1_000);
    const result = await run("isolated_jsc_capabilities");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("it doesn't answer in time");
  });

  test("a throwing audit hook no longer holds the tool's concurrency slot", async () => {
    let failing = true;
    const broker = createCapabilityBroker(
      {
        once: defineCapabilityTool<unknown, string, undefined>({
          concurrency: 1,
          handler: () => "ok",
        }),
      },
      {
        context: undefined,
        onAudit: (event) => {
          if (failing && event.status === "start")
            throw new Error("audit store down");
        },
      },
    );
    await rejection(broker.call("once"));
    failing = false;
    // Before the fix the slot stayed taken and this was refused.
    expect(await broker.call("once")).toBe("ok");
    const hooks = await run("isolated_jsc_hooks");
    expect(hooks.status).toBe("warn");
    expect(hooks.observed?.failing).toEqual(["onAudit"]);
  });

  test("a hibernation store that can't save warns; lost state on wake is recorded", async () => {
    const saved = new Map<string, unknown>();
    let refuse = true;
    const store: HibernationStore = {
      delete: (key) => {
        saved.delete(key);
      },
      get: () => undefined,
      put: (key, checkpoint) => {
        if (refuse) throw new Error("disk full ENOSPC");
        saved.set(key, checkpoint);
      },
    };
    const pool = createHibernatingIsolatePool({
      hibernateAfterMs: 0,
      hibernationStore: store,
    });
    try {
      await pool.run("tenant", (context) => context.setGlobal("kept", 1));
      await pool.hibernate("tenant");
      const full = await run("isolated_jsc_hibernation");
      expect(full.status).toBe("fail");
      expect(full.message).toContain("the disk is full");
      clearIsolatedJscHealthLog();
      refuse = false;
      await pool.run("tenant", (context) => context.setGlobal("kept", 2));
      await pool.hibernate("tenant");
      // The store's get answers nothing: the saved state is gone on wake.
      await pool.run("tenant", (context) => context.getGlobal("kept"));
      const lost = await run("isolated_jsc_hibernation");
      expect(lost.status).toBe("warn");
      expect(lost.message).toContain("the saved state was gone");
    } finally {
      await pool.dispose();
    }
  });

  test("a pool asked for more sandboxes than its size while all are busy warns", async () => {
    const pool = createIsolatePool({
      isolate: { backend: "worker" },
      maxSize: 1,
    });
    try {
      let release = () => {};
      const busy = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = pool.run("a", () => busy);
      await Bun.sleep(10);
      const second = pool.run("b", async () => "b");
      expect(await second).toBe("b");
      release();
      await first;
      const result = await run("isolated_jsc_pools");
      expect(result.status).toBe("warn");
      expect(result.message).toContain("grew past its size");
    } finally {
      await pool.dispose();
    }
  });

  test("checks can be left out and described differently", () => {
    const checks = createIsolatedJscHealthChecks({
      describe: {
        isolated_jsc_startup: { audience: "public", title: "Code runner" },
      },
      exclude: ["isolated_jsc_limits"],
      group: "Runtime",
    });
    expect(checks.map((check) => check.name)).not.toContain(
      "isolated_jsc_limits",
    );
    const startup = checks.find(
      (check) => check.name === "isolated_jsc_startup",
    );
    expect(startup?.describe).toMatchObject({
      audience: "public",
      group: "Runtime",
      impact: "major_outage",
      title: "Code runner",
    });
  });

  test("a failing check passes during the grace period and says what it would be", async () => {
    recordIsolatedJscProblem("startup", "ffi", "library");
    const [startup] = createIsolatedJscHealthChecks();
    const result = await startup?.check();
    expect(result?.status).toBe("pass");
    expect(result?.observed?.wouldBe).toBe("fail");
  });
});
