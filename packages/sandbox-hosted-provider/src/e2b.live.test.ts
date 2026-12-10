/**
 * LIVE: the sandbox conformance kit against the real E2B service. Skips itself unless E2B_API_KEY is
 * set. It creates ONE sandbox, tags it with a run id in metadata, and kills it in `finally`; a final
 * sweep lists by that tag and kills anything left, then asserts none remain.
 * Run (key loaded in a subshell, never printed):
 *   ( set -a; . <keys.env>; set +a; pnpm --filter @omega/sandbox-hosted-provider exec vitest run e2b.live )
 */
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { runSandboxConformance } from "@omega/core";
import { E2B_API_KEY_VARIABLE, createE2BSandboxProvider } from "./e2b.js";

const key = process.env[E2B_API_KEY_VARIABLE];
const api = `https://api.${process.env.E2B_DOMAIN ?? "e2b.app"}`;
const runId = randomBytes(6).toString("hex");

/** Live sandboxes carrying this run's tag: id and state only. */
async function listRun(): Promise<{ id: string; state: string }[]> {
  const metadata = encodeURIComponent(`omega.run=${runId}`);
  const response = await fetch(`${api}/v2/sandboxes?metadata=${metadata}&state=running,paused`, { headers: { "X-API-Key": key ?? "" } });
  const body = (await response.json()) as { sandboxID: string; state: string }[];
  return (Array.isArray(body) ? body : []).map((s) => ({ id: s.sandboxID, state: s.state }));
}

afterAll(async () => {
  if (key === undefined) return;
  for (const left of await listRun()) await fetch(`${api}/sandboxes/${left.id}`, { method: "DELETE", headers: { "X-API-Key": key } });
}, 60_000);

describe.skipIf(key === undefined)("e2b provider on the real service", () => {
  it("passes the core conformance cases and kills its sandbox", async () => {
    const provider = createE2BSandboxProvider({ metadata: { "omega.run": runId }, timeoutSec: 600 });
    const started = Date.now();
    try {
      const sandboxId = await provider.sandboxId();
      const bootMs = Date.now() - started;
      // Positive control: the tag filter really finds a live sandbox, so the empty list after close means something.
      expect((await listRun()).map((x) => x.id)).toContain(sandboxId);
      const report = await runSandboxConformance(provider, { label: "e2b-live", timeoutKillMs: 3_000 });
      console.log(`e2b live: sandbox ${sandboxId} booted in ${bootMs}ms; conformance ${report.passed}/${report.cases.length} in ${Date.now() - started}ms`);
      for (const c of report.cases) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : ` - ${c.detail}`}`);
      expect(report.cases.filter((c) => !c.ok)).toEqual([]);
    } finally {
      await provider.close();
    }
    let after = await listRun();
    for (let i = 0; i < 20 && after.length > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      after = await listRun();
    }
    console.log(`e2b live: after close, run-tagged live sandboxes: ${JSON.stringify(after)}`);
    expect(after).toEqual([]);
  }, 300_000);
});
