import type { Change } from "@absolutejs/changelog";

export const change: Change = {
  kind: "fixed",
  summary: "Recover zero heap samples in Bun workers",
  detail:
    "When a live worker reports zero bytes, the memory watchdog, run metrics and explicit heap queries now use a detailed heap reading. CPU measurements finish before the extra work.",
};
