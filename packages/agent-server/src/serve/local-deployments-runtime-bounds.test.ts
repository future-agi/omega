// Item B on L4h: the mount's runtime stop reads are bounded. A read that throws or does not answer within the timeout reads "unknown"
// (never "live") and never fails the list, and at most four reads run at once. The mount is called directly with an injected
// `runtimeStop` (as local-deployments-runtime-stop.test.ts does) and a captured answer; the records are written by the record writer.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "../deploy/local-record.js";
import { createLocalDeploymentsMount, type LocalDeploymentsMountOptions } from "./local-deployments.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(names: readonly string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), "local-deployments-bounds-")); roots.push(root);
  for (const name of names) {
    const revision = { revision: 1, image: `omega-deploy-${name}:r1`, container: `omega-deploy-${name}-r1`, createdAt: "2026-11-29T09:00:00.000Z", status: "live",
      bundleSha256: "a".repeat(64), contentSha256: "c".repeat(64) } as LocalRevision;
    writeLocalRecord(root, { schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port: 18761, volume: `omega-deploy-${name}-data`, studio: true,
      current: 1, revisions: [revision] } as LocalDeploymentRecord);
  }
  return root;
}
async function list(options: LocalDeploymentsMountOptions): Promise<{ status: number; body: { name: string; status: string }[] }> {
  let sent: { status: number; body: unknown } | undefined;
  await createLocalDeploymentsMount(options).handle({ pathname: "/studio/v1/deployments", search: "", method: "GET", cors: {},
    sendJson: (status: number, body: unknown) => { sent = { status, body }; }, sendError: (status: number) => { sent = { status, body: null }; } } as never);
  return sent as { status: number; body: { name: string; status: string }[] };
}

it("BOUNDS-UNKNOWN: a read that throws, or does not answer in time, reads unknown and the list still answers", async () => {
  const root = project(["alpha", "beta", "gamma"]);
  const runtimeStop = async (name: string) => {
    if (name === "alpha") throw new Error("docker failed");
    if (name === "beta") return new Promise<never>(() => {});
    return { readable: true as const, stop: undefined };
  };
  const answer = await list({ projectRoot: root, project: () => "p", runtimeStop: runtimeStop as never, runtimeReadTimeoutMs: 50 });
  expect(answer.status).toBe(200);
  expect(answer.body.map((row) => [row.name, row.status])).toEqual([["alpha", "unknown"], ["beta", "unknown"], ["gamma", "live"]]);
});

it("BOUNDS-CONCURRENCY: at most four runtime reads run at once", async () => {
  const root = project(["a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
  let running = 0, most = 0;
  const runtimeStop = async () => {
    running += 1; most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running -= 1;
    return { readable: true as const, stop: undefined };
  };
  const answer = await list({ projectRoot: root, project: () => "p", runtimeStop: runtimeStop as never });
  expect(answer.body.every((row) => row.status === "live")).toBe(true);
  expect(most).toBeLessThanOrEqual(4);
  expect(most).toBeGreaterThan(1);
});
