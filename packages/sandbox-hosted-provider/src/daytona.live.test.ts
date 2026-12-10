/**
 * LIVE: the sandbox conformance kit against the real Daytona service. Skips itself unless
 * DAYTONA_API_KEY is set. It creates ONE small sandbox, labels it with a run id, and deletes it in
 * `finally`; a final sweep lists by that label and deletes anything left, then asserts none remain.
 * Run (key loaded in a subshell, never printed):
 *   ( set -a; . <keys.env>; set +a; pnpm --filter @omega/sandbox-hosted-provider exec vitest run daytona.live )
 */
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { runSandboxConformance } from "@omega/core";
import { DAYTONA_API_KEY_VARIABLE, DAYTONA_OWNER_LABEL, createDaytonaSandboxProvider } from "./daytona.js";

const key = process.env[DAYTONA_API_KEY_VARIABLE];
const apiUrl = (process.env.DAYTONA_API_URL ?? "https://app.daytona.io/api").replace(/\/+$/, "");
const runId = randomBytes(6).toString("hex");

/** Sandboxes carrying this run's label: id and state only, never anything else. */
async function listRun(): Promise<{ id: string; state: string }[]> {
  const labels = encodeURIComponent(JSON.stringify({ "omega.run": runId }));
  const response = await fetch(`${apiUrl}/sandbox?labels=${labels}&includeErroredDeleted=true`, { headers: { Authorization: `Bearer ${key}` } });
  const body = (await response.json()) as unknown;
  const items = Array.isArray(body) ? body : ((body as { items?: unknown[] }).items ?? []);
  return (items as { id: string; state: string }[]).map((s) => ({ id: s.id, state: s.state }));
}

afterAll(async () => {
  if (key === undefined) return;
  for (const left of await listRun()) {
    if (left.state !== "destroyed") await fetch(`${apiUrl}/sandbox/${left.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${key}` } });
  }
}, 60_000);

describe.skipIf(key === undefined)("daytona provider on the real service", () => {
  it("passes the core conformance cases and deletes its sandbox", async () => {
    const provider = createDaytonaSandboxProvider({ labels: { "omega.run": runId }, ttlMinutes: 20 });
    const started = Date.now();
    let sandboxId = "";
    try {
      sandboxId = await provider.sandboxId();
      const bootMs = Date.now() - started;
      // Positive control for the cleanup check (Daytona's list lags creation by a few seconds).
      let seen = (await listRun()).map((x) => x.id);
      for (let i = 0; i < 15 && !seen.includes(sandboxId); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        seen = (await listRun()).map((x) => x.id);
      }
      expect(seen).toContain(sandboxId);
      const report = await runSandboxConformance(provider, { label: "daytona-live", timeoutKillMs: 3_000 });
      console.log(`daytona live: sandbox ${sandboxId} booted in ${bootMs}ms; conformance ${report.passed}/${report.cases.length} in ${Date.now() - started}ms`);
      for (const c of report.cases) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : ` - ${c.detail}`}`);
      expect(report.cases.filter((c) => !c.ok)).toEqual([]);
    } finally {
      await provider.close();
    }
    // Daytona deletes asynchronously (desiredState destroyed, then the row disappears): wait for it.
    let after = await listRun();
    for (let i = 0; i < 30 && after.some((s) => s.state !== "destroyed"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      after = await listRun();
    }
    console.log(`daytona live: after close, run-labelled sandboxes: ${JSON.stringify(after)}`);
    expect(after.filter((s) => s.state !== "destroyed")).toEqual([]);
  }, 300_000);
});
