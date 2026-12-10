// R03c on a real file-backed SQLite store: the activation request's ticket/anchor/owner/binding reach the election (a marked
// floor elects only with its installed ticket), and a same-ID restart after a clean close prepares only under a fresh
// per-boot writer-exclusion grant (stale, mismatched or missing: unknown, never live mode). No live provider.
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import { startAgentServer } from "./agent-server.js";
import type { RevisionActivationRequest, RevisionControlRuntime } from "./revision-control.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "r03c-revision-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const anchor = { deploymentId: DEPLOYMENT, root: "/data", allocation: "volume-a", incarnation: "alloc-1", epoch: 1, floor: 7 };
type Ready = (grant?: unknown) => Promise<{ readonly runtime?: RevisionControlRuntime; readonly prepared?: { readonly mode: string } }>;

async function store(seed: (store: StudioDevStore) => void = () => undefined) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "revision-r03c-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const opened = await StudioDevStore.open({ location });
  seed(opened);
  opened.close(); // A clean close: SQLite checkpoints and removes the WAL.
  return location;
}
function revision(location: string, preparation?: { mode: "closed" }) {
  const prepared = prepareAgentServerRevision({ projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-r03c-bearer",
    graceMs: 8_000, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "1" },
    managedRuntime: { expectedAdmissionGeneration: 7, ...(preparation === undefined ? {} : { preparation }) } } as never);
  cleanups.push(() => prepared.close());
  return { prepared, ready: prepared.ready as unknown as Ready };
}
/** The host's per-boot grant: the main file's exact 64-bit dev/ino as decimal strings, bound to this boot's incarnation. */
function grantOf(location: string, prepared: { readonly runtime?: RevisionControlRuntime }) {
  const { dev, ino } = statSync(location, { bigint: true });
  return { kind: "writer-excluded", volume: { dev: dev.toString(), ino: ino.toString() }, incarnation: prepared.runtime!.incarnation };
}
const ledger = (location: string) => {
  const db = new (require("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(location, { readOnly: true });
  try { return db.prepare("SELECT generation, ticket, binding, expected_identity FROM studio_admission_ledger WHERE deployment_id = ?").all(DEPLOYMENT); }
  finally { db.close(); }
};

it("R03c: a marked floor elects floor+1 only when the request carries its installed ticket and anchor; a mismatched ticket elects nothing", async () => {
  const location = await store((s) => s.revisionOwnership.installFloor(anchor, "ticket-7"));
  const wrong = revision(location, { mode: "closed" });
  const runtime = (await wrong.ready(grantOf(location, wrong.prepared))).runtime!;
  const base = { operationId: "first-7", runtime, expectedAdmissionGeneration: 7, expectedOwner: null, anchor, binding: "launch-7" };
  await expect(wrong.prepared.activate({ ...base, ticket: "ticket-other" } as RevisionActivationRequest)).rejects.toThrow();
  await wrong.prepared.close();
  expect(ledger(location)).toEqual([]);
  const right = revision(location, { mode: "closed" });
  const exact = (await right.ready(grantOf(location, right.prepared))).runtime!;
  const receipt = await right.prepared.activate({ ...base, runtime: exact, ticket: "ticket-7" } as RevisionActivationRequest);
  expect(receipt).toMatchObject({ phase: "active", committedAdmissionGeneration: 8 });
  expect(ledger(location)).toEqual([{ generation: 8, ticket: "ticket-7", binding: "launch-7", expected_identity: null }]);
}, 60_000);

it("R03c: a same-ID restart after a clean close prepares with a fresh per-boot grant", async () => {
  const location = await store();
  expect(existsSync(`${location}-wal`)).toBe(false);
  const { prepared, ready } = revision(location, { mode: "closed" });
  const { dev, ino } = statSync(location);
  const evidence = await ready(grantOf(location, prepared));
  expect(evidence.prepared).toMatchObject({ mode: "closed", volume: { dev, ino } });
}, 60_000);

it("R03c: a missing, stale or mismatched grant is unknown (never live mode), and a later fresh grant still prepares", async () => {
  const location = await store();
  const { prepared, ready } = revision(location, { mode: "closed" });
  const exact = grantOf(location, prepared), plus = (value: string) => (BigInt(value) + 1n).toString();
  await expect(ready()).rejects.toThrow();
  await expect(ready({ ...exact, volume: { ...exact.volume, ino: plus(exact.volume.ino) } })).rejects.toThrow();
  await expect(ready({ ...exact, volume: { ...exact.volume, dev: plus(exact.volume.dev) } })).rejects.toThrow();
  expect((await ready(exact)).prepared).toMatchObject({ mode: "closed" });
  // A boot that pins no per-boot closed preparation refuses a grant rather than ignoring it.
  const legacy = revision(await store());
  await expect(legacy.ready(exact)).rejects.toThrow();
}, 60_000);

it("R03c: no grant is accepted on any public route: the serving front has no ready route", async () => {
  const location = await store();
  const server = await startAgentServer({ projectPath: FIXTURE, storePath: location, port: 0, token: "fixture-only-r03c-public", env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { dev, ino } = statSync(location);
  for (const route of ["/revision/ready", "/studio/v1/revision/ready"]) {
    const response = await fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-only-r03c-public" },
      body: JSON.stringify({ kind: "writer-excluded", volume: { dev: String(dev), ino: String(ino) }, incarnation: "any" }) });
    expect([404, 405], route).toContain(response.status);
  }
}, 60_000);
