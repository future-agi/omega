// The revision overlap controller over a real Studio store (the shared SQLite file every revision opens): tickets and the barrier
// from Core's revision-tickets.ts, eligibility from the sidecar declarations, the admission read and the drain predicate.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioDevStore } from "@omega/studio";
import { createRevisionOverlapControl } from "./revision-overlap-control.js";

const cleanups: Array<() => Promise<unknown> | void> = [];
// These pin the overlap-on behaviour (the default) in every arm, including a suite run with OMEGA_DEPLOY_REVISION_OVERLAP=0.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1"); });
afterEach(async () => { vi.unstubAllEnvs(); for (const close of cleanups.splice(0).reverse()) await close(); });
const old = { deploymentId: "dep-1", revision: 1, runtimeId: "rt-old", incarnation: "boot-1" };

async function store() {
  const dir = await mkdtemp(path.join(tmpdir(), "overlap-control-"));
  const opened = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => rm(dir, { recursive: true, force: true }), () => opened.close());
  return opened;
}
const HEX16 = /^[0-9a-f]{16}$/;

it("overlap control: capability is Studio's Core port (present, a value-free sqlite store id); tickets and the barrier are Core's own calls", async () => {
  const s = await store();
  const control = createRevisionOverlapControl(() => s);
  const capability = await control.capability();
  expect(capability).toMatchObject({ present: true, store: { kind: "sqlite" } });
  expect((capability as { store: { id: string } }).store.id).toMatch(HEX16);
  // Core refuses a ticket from a runtime that holds no current admission (revision-tickets.ts -> withCurrentAdmission).
  await expect(control.issueTicket({ deploymentId: "dep-1", requestId: "req-1", runtime: old, bodyTimeoutMs: 30_000 })).rejects.toThrow(/ownership/i);
  expect(await control.cancelTicket({ deploymentId: "dep-1", requestId: "req-1" })).toBe(false);
  expect(await control.releaseBarrier({ deploymentId: "dep-1", switchId: "sw-1" })).toBe(false);
});

it("overlap control: before any admission, admission reads generation 0 with no identity, eligibility is the port's 'generation' refusal, and a fresh runtime is drained", async () => {
  const s = await store();
  const control = createRevisionOverlapControl(() => s);
  expect(await control.admission("dep-1")).toEqual({ generation: 0, identity: null });
  expect(await control.eligibility("dep-1")).toEqual({ eligible: false, reason: "generation" });
  expect(await control.drained("dep-1", old)).toBe(true);
});

it("overlap control: without a writable store every call is refused (a prepared candidate has none until activation)", async () => {
  const control = createRevisionOverlapControl(() => undefined);
  await expect(control.issueTicket({ deploymentId: "dep-1", requestId: "req-1", runtime: old, bodyTimeoutMs: 30_000 })).rejects.toThrow();
  await expect(control.admission("dep-1")).rejects.toThrow();
});
