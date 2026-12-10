// R03d (lens #4648) on a real file-backed SQLite store: a per-boot grant is bound to this boot's incarnation, carries
// 64-bit-safe decimal dev/ino, is taken once (a different grant in flight or after success is refused), and a request
// binding never overrides the boot's configured launch binding. No live provider.
import { statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import type { RevisionActivationRequest, RevisionControlRuntime } from "./revision-control.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "r03d-revision-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
type Ready = (grant?: unknown) => Promise<{ readonly runtime?: RevisionControlRuntime; readonly prepared?: { readonly mode: string } }>;

async function store() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "revision-r03d-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  (await StudioDevStore.open({ location })).close(); // A clean close: SQLite checkpoints and removes the WAL.
  return location;
}
function revision(location: string, extra: Record<string, unknown> = {}) {
  const prepared = prepareAgentServerRevision({ projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-r03d-bearer",
    graceMs: 8_000, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "1" },
    managedRuntime: { expectedAdmissionGeneration: 0, preparation: { mode: "closed" }, ...extra } } as never);
  cleanups.push(() => prepared.close());
  // The boot's identity is known before preparation: GET /revision/state answers it, so the host can bind its grant.
  const runtime = (prepared as unknown as { runtime?: RevisionControlRuntime }).runtime;
  return { prepared, runtime, ready: prepared.ready as unknown as Ready };
}
function grant(location: string, incarnation: string | undefined) {
  const { dev, ino } = statSync(location, { bigint: true });
  return { kind: "writer-excluded", volume: { dev: dev.toString(), ino: ino.toString() }, ...(incarnation === undefined ? {} : { incarnation }) };
}

it("R03d: the prepared revision exposes this boot's identity before preparation (the grant's incarnation)", async () => {
  const { runtime } = revision(await store());
  expect(runtime).toMatchObject({ deploymentId: DEPLOYMENT, revision: 1 });
  expect(typeof runtime?.incarnation).toBe("string");
});

it("R03d: a grant from an earlier boot of the same container ID (unchanged dev/ino) is refused; this boot's prepares", async () => {
  const location = await store();
  const earlier = revision(location);
  const stale = grant(location, earlier.runtime?.incarnation ?? "earlier-boot");
  await earlier.prepared.close();
  const now = revision(location);
  expect(now.runtime?.incarnation).not.toBe(stale.incarnation);
  await expect(now.ready(stale)).rejects.toThrow();
  await expect(now.ready(grant(location, undefined))).rejects.toThrow();
  expect((await now.ready(grant(location, now.runtime?.incarnation))).prepared).toMatchObject({ mode: "closed" });
}, 60_000);

it("R03d: dev/ino travel as decimal strings compared exactly (64-bit inodes never round through a JS number)", async () => {
  const location = await store();
  const { ready, runtime } = revision(location);
  const exact = grant(location, runtime?.incarnation);
  // An inode that differs only past 2^53 must not match; numbers are no longer a grant.
  const far = { ...exact, volume: { ...exact.volume, ino: (BigInt(exact.volume.ino) + 2n ** 60n).toString() } };
  await expect(ready(far)).rejects.toThrow();
  const { dev, ino } = statSync(location);
  await expect(ready({ ...exact, volume: { dev, ino } })).rejects.toThrow();
  expect((await ready(exact)).prepared).toMatchObject({ mode: "closed" });
}, 60_000);

it("R03d: readiness is taken once: a different grant during an attempt or after success is refused, the same grant is the cached answer", async () => {
  const location = await store();
  const { ready, runtime } = revision(location);
  const exact = grant(location, runtime?.incarnation), other = { ...exact, volume: { ...exact.volume, ino: (BigInt(exact.volume.ino) + 1n).toString() } };
  const first = ready(exact);
  await expect(ready(other)).rejects.toThrow();   // in flight
  expect((await first).prepared).toMatchObject({ mode: "closed" });
  await expect(ready(other)).rejects.toThrow();   // stale after success: never the cached 200
  expect((await ready(exact)).prepared).toMatchObject({ mode: "closed" });
  expect((await ready()).prepared).toMatchObject({ mode: "closed" }); // GET after success: the prepared evidence
}, 60_000);

it("R03d: a request binding that differs from the boot's configured launch binding is refused, not overridden", async () => {
  const location = await store();
  const boot = revision(location, { binding: "launch-configured" });
  await boot.ready(grant(location, boot.runtime?.incarnation));
  const request = { operationId: "first", runtime: boot.runtime!, expectedAdmissionGeneration: 0, binding: "launch-other" } as RevisionActivationRequest;
  await expect(boot.prepared.activate(request)).rejects.toThrow();
  const again = revision(location, { binding: "launch-configured" });
  await again.ready(grant(location, again.runtime?.incarnation));
  await expect(again.prepared.activate({ ...request, operationId: "second", runtime: again.runtime!, binding: "launch-configured" })).resolves
    .toMatchObject({ phase: "active", committedAdmissionGeneration: 1 });
}, 60_000);

it("R03e: a per-boot closed boot that never received a grant rejects activate() and leaves the ledger empty", async () => {
  const location = await store();
  const boot = revision(location);
  const request = { operationId: "no-grant", runtime: boot.runtime!, expectedAdmissionGeneration: 0 } as RevisionActivationRequest;
  await expect(boot.prepared.activate(request)).rejects.toThrow();
  await boot.prepared.close();
  const probe = await StudioDevStore.open({ location });
  try { expect(probe.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission_ledger WHERE deployment_id = ?").get(DEPLOYMENT)?.n).toBe(0); }
  finally { probe.close(); }
}, 60_000);
