# First worker heap samples on Linux x64

Run `bun run build`, then `bun repro/worker-heap.mjs`. To compare another
build pass its dist/index.js as the only argument. The probe creates 256
workers one at a time, runs a trivial expression, samples the heap from the
run metrics and the explicit read, and disposes each worker. It exits
unsuccessfully on any zero heap reading. A trivial expression can consume
less than one CPU accounting tick, so this check makes no CPU assertion.

On 2026-12-31, patched Bun 1.5.0+absolute.1 produced these counts. Columns
can refer to the same worker and should not be added.

| isolated-jsc | Zero run samples | Zero direct reads |
| --- | ---: | ---: |
| 0.15.2 from the AI lockfile | 7 | 7 |
| Cached 0.16.1 package | 8 | 7 |
| Local build of 3162d1e | 0 | 0 |

The worker uses the inexpensive counter first and reads heapStats only
when the estimate is zero. It captures CPU usage before the fallback.
The long-running AI telemetry test at e3286d5 passed 24 fresh invocations
per package on each of patched Bun 1.4.4+absolute.2 and 1.5.0+absolute.1.
That workload alone missed the early heap readings above.

The separate five-million-iteration CPU test returned zero once during
a full suite run. Neither the original nor the longer version failed
in 32 isolated runs per runtime. The longer test matches the AI workload
of 25 million iterations and retains both CPU bounds. With that change,
the worker suite passed on stock 1.4.4 (200 passed, 20 skipped) and
both patched runtimes (201 passed, 19 skipped each). These were worker
runs, with FFI-specific tests skipped.
