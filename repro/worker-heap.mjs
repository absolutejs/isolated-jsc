// Run with Bun after building. Pass another built entry point to compare versions.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const entry = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]))
  : new URL("../dist/index.js", import.meta.url);
const { createIsolate } = await import(entry.href);
const workers = 256;
let zeroMetrics = 0;
let zeroReads = 0;
for (let i = 0; i < workers; i++) {
  const isolate = await createIsolate({ backend: "worker" });
  try {
    const context = await isolate.createContext();
    const script = await isolate.compileScript("1 + 2");
    const { result, metrics } = await script.runWithMetrics(context);
    assert.equal(result, 3);
    assert.equal(metrics.backend, "worker");
    const bytes = await isolate.heapSizeBytes();
    for (const n of [bytes, metrics.heapBytes]) {
      assert(Number.isSafeInteger(n) && n >= 0);
    }
    if (metrics.heapBytes === 0) zeroMetrics++;
    if (bytes === 0) zeroReads++;
  } finally {
    await isolate.dispose();
  }
}
console.log(JSON.stringify({ workers, zeroMetrics, zeroReads }));
if (zeroMetrics || zeroReads) process.exitCode = 1;
