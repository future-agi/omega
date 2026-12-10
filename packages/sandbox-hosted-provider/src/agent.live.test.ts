/**
 * LIVE: an Omega agent whose tools run in a real hosted sandbox. Per service (skips without its key):
 * one sandbox, one scripted-model run (no model key), and, when OPENAI_API_KEY is set, one run on
 * gpt-4o-mini capped at 10 model calls. The sandbox is deleted in `finally`, and the test then lists the
 * service's sandboxes by this run's own label and asserts none is left (the listing is checked to find the
 * sandbox while it is up, so an empty list after deletion means something).
 *   ( set -a; . <keys.env>; set +a; pnpm --filter @omega/sandbox-hosted-provider exec vitest run agent.live )
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ModelProvider, Sandbox } from "@omega/core";
import { createLiveModel, scriptedModel, withCallBudget } from "@omega/core/testing";
import { EXPECTED_OUTPUT, SCRIPTED_TURNS, runCodingTask } from "./coding-task.fixture.js";
import { createDaytonaSandbox, createE2BSandbox } from "./index.js";

const hasOpenAI = (process.env.OPENAI_API_KEY ?? "").trim().length > 0;
/** Tags this run's sandboxes, so the deletion check reads only them and never another run's. */
const runId = `agent-live-${randomBytes(6).toString("hex")}`;
const daytonaApi = (process.env.DAYTONA_API_URL ?? "https://app.daytona.io/api").replace(/\/+$/, "");
const e2bApi = `https://api.${process.env.E2B_DOMAIN ?? "e2b.app"}`;

/** Sandbox ids the service still holds (not destroyed) under this run's tag. */
const listRun: Record<string, () => Promise<string[]>> = {
  daytona: async () => {
    const labels = encodeURIComponent(JSON.stringify({ "omega.run": runId }));
    const response = await fetch(`${daytonaApi}/sandbox?labels=${labels}&includeErroredDeleted=true`, { headers: { Authorization: `Bearer ${process.env.DAYTONA_API_KEY ?? ""}` } });
    const body = (await response.json()) as unknown;
    const items = (Array.isArray(body) ? body : ((body as { items?: unknown[] }).items ?? [])) as { id: string; state: string }[];
    return items.filter((s) => s.state !== "destroyed").map((s) => s.id);
  },
  e2b: async () => {
    const metadata = encodeURIComponent(`omega.run=${runId}`);
    const response = await fetch(`${e2bApi}/v2/sandboxes?metadata=${metadata}&state=running,paused`, { headers: { "X-API-Key": process.env.E2B_API_KEY ?? "" } });
    const body = (await response.json()) as { sandboxID: string }[];
    return (Array.isArray(body) ? body : []).map((s) => s.sandboxID);
  }
};

async function exercise(service: string, open: () => Promise<Sandbox>): Promise<void> {
  const started = Date.now();
  const sandbox = await open();
  const list = listRun[service]!;
  // Positive control: the tag listing finds the sandbox while it is up.
  expect((await list()).length, `${service}: the run-tagged listing did not find the live sandbox`).toBeGreaterThan(0);
  try {
    const scripted = await runCodingTask(scriptedModel({ id: "scripted", turns: SCRIPTED_TURNS }), sandbox);
    console.log(`${service} agent (scripted model): tools ${scripted.toolLines.join(", ")}; program printed "${scripted.commandStdout}"; answer "${scripted.finalText}"`);
    expect(scripted.commandStdout).toBe(EXPECTED_OUTPUT);
    if (hasOpenAI) {
      const model: ModelProvider = withCallBudget(createLiveModel("openai:gpt-4o-mini"), { maxCalls: 10, label: `${service}-hosted-coder` });
      const real = await runCodingTask(model, sandbox);
      console.log(`${service} agent (openai:gpt-4o-mini, ${(model as unknown as { calls: number }).calls} model calls): tools ${real.toolLines.join(", ")}; program printed "${real.commandStdout}"; answer "${real.finalText}"`);
      expect(real.commandStdout).toBe(EXPECTED_OUTPUT);
      expect(real.finalText).toContain(EXPECTED_OUTPUT);
    } else {
      console.log(`${service} agent: OPENAI_API_KEY not set, real-model run skipped`);
    }
  } finally {
    await sandbox.dispose?.();
    console.log(`${service} agent: sandbox deleted after ${Date.now() - started}ms`);
  }
  let left = await list();
  for (let i = 0; i < 20 && left.length > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    left = await list();
  }
  console.log(`${service} agent: run-tagged sandboxes left after dispose: ${JSON.stringify(left)}`);
  expect(left, `${service}: a sandbox outlived the run`).toEqual([]);
}

describe.skipIf((process.env.DAYTONA_API_KEY ?? "") === "")("agent on a real Daytona sandbox", () => {
  it("writes, runs and reads a program", () => exercise("daytona", () => createDaytonaSandbox({ ttlMinutes: 20, labels: { "omega.run": runId } })), 300_000);
});

describe.skipIf((process.env.E2B_API_KEY ?? "") === "")("agent on a real E2B sandbox", () => {
  it("writes, runs and reads a program", () => exercise("e2b", () => createE2BSandbox({ timeoutSec: 600, metadata: { "omega.run": runId } })), 300_000);
});
