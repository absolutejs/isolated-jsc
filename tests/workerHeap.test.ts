import { expect, test } from "bun:test";
import { workerHeapBytes } from "../src/workerHeap";

test("worker heap samples use the cheap counter unless it reports zero", () => {
  let detailedReads = 0;
  let bytes = 2048;
  const jsc = {
    heapSize: () => bytes,
    heapStats: () => {
      detailedReads++;
      return { heapSize: 4096 };
    },
  };
  expect(workerHeapBytes(jsc)).toBe(2048);
  expect(detailedReads).toBe(0);
  bytes = 0;
  expect(workerHeapBytes(jsc)).toBe(4096);
  expect(detailedReads).toBe(1);
  bytes = 1024;
  expect(workerHeapBytes(jsc)).toBe(1024);
  expect(detailedReads).toBe(1);
});
