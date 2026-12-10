// broker2 L6: a local deployment's audit events. Deterministic record fixtures on the real record writer (CAS, lock, rename); no Docker.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { nextRecordEvents } from "./local-docker-events.js";
import { localDockerEvents } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, localNames, readLocalRecord, writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "./local-record.js";

const NAME = "fixture";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const root = () => { const dir = mkdtempSync(path.join(tmpdir(), "local-events-")); roots.push(dir); return dir; };
const revision = (n: number, status: LocalRevision["status"]): LocalRevision => ({
  revision: n, image: `img:${n}`, container: `c-${n}`, bundleSha256: "ab".repeat(32), contentSha256: "cd".repeat(32), createdAt: `2026-11-0${n}T00:00:00.000Z`, status
});
const base = (revisions: LocalRevision[], current: number | null): LocalDeploymentRecord => ({
  schema: "omega-local-deployment/1", name: NAME, prefix: DEFAULT_RESOURCE_PREFIX, port: 18700, volume: localNames(DEFAULT_RESOURCE_PREFIX, NAME).volume,
  studio: true, current, revisions
});
const write = (dir: string, record: LocalDeploymentRecord) => writeLocalRecord(dir, record);
const actions = (dir: string) => localDockerEvents({ projectRoot: dir, name: NAME })!.events.map(event => [event.action, event.revision]);

it("EVENTS-LOCAL-ORDER: deploy, replace, rollback, stop, start and teardown --keep-data are recorded oldest first with their own times", async () => {
  const dir = root();
  write(dir, base([revision(1, "live")], 1));
  write(dir, base([revision(1, "replaced"), revision(2, "live")], 2));
  write(dir, base([revision(1, "live"), revision(2, "replaced")], 1));
  write(dir, { ...readLocalRecord(dir, NAME)!, stopped: { at: "2026-11-09T00:00:00.000Z" } as never });
  const stopped = { ...readLocalRecord(dir, NAME)! } as Record<string, unknown>; delete stopped.stopped;
  write(dir, { ...stopped, stopped: undefined } as never);
  write(dir, base([revision(1, "replaced"), revision(2, "replaced")], null));
  expect(actions(dir)).toEqual([
    ["deployment.revision_live", 1], ["deployment.revision_live", 2], ["deployment.rolled_back", 1],
    ["deployment.stopped", 1], ["deployment.started", 1], ["deployment.torn_down", null]
  ]);
  const events = localDockerEvents({ projectRoot: dir, name: NAME })!.events;
  expect(events.map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(events.map(event => event.at)).toEqual([...events.map(event => event.at)].sort());
  expect(events[1]).toMatchObject({ previousRevision: 1, outcome: "succeeded" });
});

it("EVENTS-LOCAL-LIMIT: the reader returns every event; the newest-n cut is the CLI's, so the chain stays whole", async () => {
  const dir = root();
  write(dir, base([revision(1, "live")], 1));
  write(dir, base([revision(1, "replaced"), revision(2, "live")], 2));
  const events = localDockerEvents({ projectRoot: dir, name: NAME })!;
  expect(events.events).toHaveLength(2);
  expect(events.integrity).toMatchObject({ count: 2, verified: true, firstBreak: null, matchesTombstone: null });
  expect(events.integrity.headHash).toBe(events.events[1]!.hash);
  expect(events.events[1]!.previousHash).toBe(events.events[0]!.hash);
});

it("EVENTS-LOCAL-JSON-SHAPE: the page has the remote command's fields, and a failed revision is an event outside a pending reservation", async () => {
  const dir = root();
  write(dir, base([revision(1, "live")], 1));
  write(dir, base([revision(1, "live"), revision(2, "failed")], 1));
  const page = localDockerEvents({ projectRoot: dir, name: NAME })!;
  expect(Object.keys(page).sort()).toEqual(["deleted", "deploymentId", "events", "integrity", "name", "schemaVersion"]);
  expect(page).toMatchObject({ name: NAME, deleted: null });
  expect(Object.keys(page.events[0]!).sort()).toEqual(["action", "actor", "actorDisplayName", "at", "bundleSha256", "changes", "hash", "id", "message",
    "operation", "operationId", "outcome", "previousHash", "previousRevision", "recordedAt", "requestId", "revision", "seq"]);
  expect(page.events.at(-1)).toMatchObject({ action: "deployment.revision_failed", outcome: "failed", revision: 2 });
});

it("EVENTS-LOCAL-OLD-RECORD: a record with no events shows its revisions at their createdAt, and no record answers undefined", async () => {
  const dir = root();
  expect(localDockerEvents({ projectRoot: dir, name: NAME })).toBeUndefined();
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { recordDirectory } = await import("./local-record.js");
  mkdirSync(recordDirectory(dir, NAME), { recursive: true });
  writeFileSync(path.join(recordDirectory(dir, NAME), "deployment.json"), JSON.stringify({ ...base([revision(1, "replaced"), revision(2, "live"), revision(3, "failed")], 2), stopped: { at: "2026-11-09T00:00:00.000Z" } }));
  const page = localDockerEvents({ projectRoot: dir, name: NAME })!;
  expect(page.events.map(event => [event.action, event.revision, event.at])).toEqual([
    ["deployment.revision_live", 1, "2026-11-01T00:00:00.000Z"], ["deployment.revision_live", 2, "2026-11-02T00:00:00.000Z"],
    ["deployment.revision_failed", 3, "2026-11-03T00:00:00.000Z"], ["deployment.stopped", 2, "2026-11-09T00:00:00.000Z"]
  ]);
  expect(page.integrity.verified).toBe(true);
});

it("EVENTS-LOCAL-ORDER: a failed placeholder inside a pending reservation is not an event; the failure that settles it is", () => {
  const live = base([revision(1, "live")], 1);
  const reserved = { ...base([revision(1, "live"), revision(2, "failed")], 1), pendingBootstrap: { revision: 2, expectedAdmissionGeneration: 0, controlPort: 1 } };
  const at = "2026-11-10T00:00:00.000Z";
  const first = nextRecordEvents(live, reserved, at);
  expect(first.map(event => event.action)).toEqual(["deployment.revision_live"]);
  const { pendingBootstrap, ...settled } = reserved; void pendingBootstrap;
  const stored = { ...reserved, events: first };
  expect(nextRecordEvents(stored, settled as typeof reserved, at).map(event => [event.action, event.revision])).toEqual([["deployment.revision_live", 1], ["deployment.revision_failed", 2]]);
});
