// A live worker can report zero before JSC has a heap size estimate.
// Bun's heapStats collects synchronously in that case. Keep ordinary
// samples on the cheap path, especially in the periodic watchdog.
export const workerHeapBytes = (jsc: {
  heapSize(): number;
  heapStats(): { heapSize: number };
}): number => {
  const bytes = jsc.heapSize();
  return bytes === 0 ? jsc.heapStats().heapSize : bytes;
};
