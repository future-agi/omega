// The mount's run count reads share the runtime stop reads' bound: one batching path with at most four runtime reads (stop and
// count together) at once, the same timeout, and a count read only for a deployment whose final status reads live (a held stop
// reads stopped and an unreadable one reads unknown, so neither gets a count read or a `runCount`). The mount is called directly
// with injected `runtimeStop` and `runtimeRuns`, as local-deployments-runtime-bounds.test.ts does; the records are written by the
// record writer.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "../deploy/local-record.js";
import { createLocalDeploymentsMount, type LocalDeploymentsMountOptions } from "./local-deployments.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(names: readonly string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), "local-deployments-run-count-bounds-")); roots.push(root);
  for (const name of names) {
    const revision = { revision: 1, image: `omega-deploy-${name}:r1`, container: `omega-deploy-${name}-r1`, createdAt: "2026-11-29T09:00:00.000Z", status: "live",
      bundleSha256: "a".repeat(64), contentSha256: "c".repeat(64) } as LocalRevision;
    writeLocalRecord(root, { schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port: 18761, volume: `omega-deploy-${name}-data`, studio: true,
      current: 1, revisions: [revision] } as LocalDeploymentRecord);
  }
  return root;
}
type Row = { name: string; status: string; runCount?: number };
async function get(options: LocalDeploymentsMountOptions, pathname = "/studio/v1/deployments"): Promise<{ status: number; body: unknown }> {
  let sent: { status: number; body: unknown } | undefined;
  await createLocalDeploymentsMount(options).handle({ pathname, search: "", method: "GET", cors: {},
    sendJson: (status: number, body: unknown) => { sent = { status, body }; }, sendError: (status: number) => { sent = { status, body: null }; } } as never);
  return sent as { status: number; body: unknown };
}

it("RUNCOUNT-FINAL-LIVE: a held stop reads stopped and an unreadable stop reads unknown, each with no count read and no runCount", async () => {
  const root = project(["dark", "held", "plain"]);
  const counted: string[] = [];
  const runtimeStop = async (name: string) => name === "held" ? { readable: true as const, stop: { by: "token" } }
    : name === "dark" ? { readable: false as const } : { readable: true as const, stop: undefined };
  const runtimeRuns = async (name: string) => { counted.push(name); return 3; };
  const options = { projectRoot: root, project: () => "p", runtimeStop: runtimeStop as never, runtimeRuns };
  const answer = await get(options);
  expect(answer.status).toBe(200);
  expect((answer.body as Row[]).map((row) => [row.name, row.status, row.runCount])).toEqual([["dark", "unknown", undefined], ["held", "stopped", undefined], ["plain", "live", 3]]);
  for (const name of ["dark", "held"]) {
    const detail = await get(options, `/studio/v1/deployments/${name}`);
    expect(detail.status).toBe(200);
    expect(Object.hasOwn(detail.body as object, "runCount"), name).toBe(false);
  }
  expect((await get(options, "/studio/v1/deployments/plain")).body).toMatchObject({ status: "live", runCount: 3 });
  expect(counted.sort()).toEqual(["plain", "plain"]);
});

it("RUNCOUNT-SHARED-BOUND: stop and count reads together run at most four at once", async () => {
  const root = project(["a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
  let running = 0, most = 0;
  const hold = async <T>(value: T): Promise<T> => {
    running += 1; most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running -= 1;
    return value;
  };
  const runtimeStop = async () => await hold({ readable: true as const, stop: undefined });
  const runtimeRuns = async () => await hold(2);
  const answer = await get({ projectRoot: root, project: () => "p", runtimeStop: runtimeStop as never, runtimeRuns });
  expect((answer.body as Row[]).every((row) => row.status === "live" && row.runCount === 2)).toBe(true);
  expect(most).toBeLessThanOrEqual(4);
  expect(most).toBeGreaterThan(1);
});

it("RUNCOUNT-SHARED-TIMEOUT: a count read that does not answer within runtimeReadTimeoutMs gives no runCount and the deployment reads live", { timeout: 3_000 }, async () => {
  const root = project(["quiet", "talks"]);
  const runtimeStop = async () => ({ readable: true as const, stop: undefined });
  const runtimeRuns = async (name: string) => name === "quiet" ? await new Promise<never>(() => {}) : 4;
  const options = { projectRoot: root, project: () => "p", runtimeStop: runtimeStop as never, runtimeRuns, runtimeReadTimeoutMs: 50 };
  const answer = await get(options);
  expect(answer.status).toBe(200);
  expect((answer.body as Row[]).map((row) => [row.name, row.status, row.runCount])).toEqual([["quiet", "live", undefined], ["talks", "live", 4]]);
  const detail = await get(options, "/studio/v1/deployments/quiet");
  expect(detail.body).toMatchObject({ name: "quiet", status: "live" });
  expect(Object.hasOwn(detail.body as object, "runCount")).toBe(false);
});
