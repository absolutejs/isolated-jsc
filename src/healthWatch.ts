// Records what isolates do for `@absolutejs/isolated-jsc/health`, on both
// backends. Methods are replaced on the objects themselves, so an isolate, a
// context or a script stays the same object everywhere it is used.
import {
  recordIsolatedJscFailure,
  recordIsolatedJscLimit,
  recordIsolatedJscProblem,
  recordIsolatedJscSuccess,
  seenIsolatedJscError,
  startIsolatedJscRun,
} from "./healthLog";
import {
  IsolateDisposedError,
  MemoryLimitError,
  ResultSizeError,
  TimeoutError,
  type Callable,
  type Context,
  type Isolate,
  type RunOptions,
  type Script,
} from "./types";

/* Isolates the app disposed: calls on them after that are the app's doing. */
const disposedByApp = new WeakSet<Isolate>();
const watched = new WeakSet<object>();

/** How a call into an isolate ended, for the isolate's health. Guest code
 *  throwing or not compiling is the guest's business: the isolate worked. */
const settle = (isolate: Isolate, error: unknown) => {
  if (seenIsolatedJscError(error)) return;
  if (error instanceof TimeoutError) recordIsolatedJscLimit("timeout");
  else if (error instanceof MemoryLimitError) recordIsolatedJscLimit("memory");
  else if (error instanceof ResultSizeError) recordIsolatedJscLimit("result");
  else if (error instanceof IsolateDisposedError) {
    if (!disposedByApp.has(isolate))
      recordIsolatedJscProblem("runs", isolate.backend, "crashed");
    return;
  } else if (
    error instanceof Error &&
    error.message.startsWith("isolate worker errored")
  ) {
    recordIsolatedJscProblem("runs", isolate.backend, "crashed");
    return;
  }
  recordIsolatedJscSuccess("runs", isolate.backend);
};

const call = async <Result>(
  isolate: Isolate,
  timeoutMs: number | undefined,
  run: () => Promise<Result>,
): Promise<Result> => {
  const finished = startIsolatedJscRun(timeoutMs);
  try {
    const result = await run();
    recordIsolatedJscSuccess("runs", isolate.backend);
    return result;
  } catch (error) {
    settle(isolate, error);
    throw error;
  } finally {
    finished();
  }
};

/* Setting up (compiling, globals) has no timeout of its own. */
const setUp = <Result>(isolate: Isolate, run: () => Promise<Result>) =>
  call(isolate, undefined, run);

const timeoutOf = (isolate: Isolate, options: RunOptions | undefined) =>
  options?.timeout ?? isolate.defaultRunOptions.timeout;

const watchScript = (isolate: Isolate, script: Script) => {
  if (watched.has(script)) return script;
  watched.add(script);
  const { run, runWithMetrics } = script;
  script.run = (context, options) =>
    call(isolate, timeoutOf(isolate, options), () => run(context, options));
  script.runWithMetrics = (context, options) =>
    call(isolate, timeoutOf(isolate, options), () =>
      runWithMetrics(context, options),
    );
  return script;
};

const watchCallable = (isolate: Isolate, callable: Callable) => {
  if (watched.has(callable)) return callable;
  watched.add(callable);
  const { call: invoke, callWithMetrics } = callable;
  callable.call = (args, options) =>
    call(isolate, timeoutOf(isolate, options), () => invoke(args, options));
  callable.callWithMetrics = (args, options) =>
    call(isolate, timeoutOf(isolate, options), () =>
      callWithMetrics(args, options),
    );
  return callable;
};

const watchContext = (isolate: Isolate, context: Context) => {
  if (watched.has(context)) return context;
  watched.add(context);
  const { checkpoint, compileCallable, getGlobal, setGlobal } = context;
  context.compileCallable = async (source) =>
    watchCallable(isolate, await setUp(isolate, () => compileCallable(source)));
  context.setGlobal = (name, value) =>
    setUp(isolate, () => setGlobal(name, value));
  context.getGlobal = (name) => setUp(isolate, () => getGlobal(name));
  context.checkpoint = async (options) => {
    try {
      const saved = await checkpoint(options);
      recordIsolatedJscSuccess("checkpoints", "create");
      return saved;
    } catch (error) {
      if (!seenIsolatedJscError(error))
        recordIsolatedJscFailure("checkpoints", "create", error);
      throw error;
    }
  };
  return context;
};

/** Watch an isolate and everything made from it. */
export const watchIsolate = (isolate: Isolate) => {
  if (watched.has(isolate)) return isolate;
  watched.add(isolate);
  const { compileScript, createContext, dispose } = isolate;
  isolate.compileScript = async (source) =>
    watchScript(isolate, await setUp(isolate, () => compileScript(source)));
  isolate.createContext = async (options) => {
    if (options?.checkpoint === undefined)
      return watchContext(
        isolate,
        await setUp(isolate, () => createContext(options)),
      );
    try {
      const context = await createContext(options);
      recordIsolatedJscSuccess("checkpoints", "restore");
      return watchContext(isolate, context);
    } catch (error) {
      if (!seenIsolatedJscError(error))
        recordIsolatedJscFailure("checkpoints", "restore", error);
      throw error;
    }
  };
  isolate.dispose = async () => {
    disposedByApp.add(isolate);
    try {
      await dispose();
      recordIsolatedJscSuccess("disposal", isolate.backend);
    } catch (error) {
      recordIsolatedJscFailure("disposal", isolate.backend, error);
      throw error;
    }
  };
  return isolate;
};
