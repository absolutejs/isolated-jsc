import { expect, test } from "bun:test";
import provider from "../src/diagnostics";
test("quick checks skip native probing and focused checks omit local paths", () => {
  expect(provider.check({ scope: "quick" })[0].status).toBe("skip");
  const [finding] = provider.check({ scope: "focused" });
  expect(["ok", "warn"]).toContain(finding.status);
  expect(JSON.stringify(finding)).not.toContain("/usr/");
});
