// Direct tests for the compensate fence in createRevisionRuntime: a candidate with a LOWER revision (a rollback cutover)
// is restored when every other fence matches; any other mismatch is refused.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { createRevisionRuntime } from "./revision-runtime.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "compensate-lower-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

type Controller = ReturnType<typeof createRevisionRuntime>;
type Identity = Controller["identity"];

/** The retained boot (revision `retained`) is active; a candidate boot of `candidate` revision then takes admission from it. */
async function cutover(retained: number, candidate: number) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "compensate-lower-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const first = createRevisionRuntime({ name: DEPLOYMENT, revision: retained }, { expectedAdmissionGeneration: 0, leaseMs: 300_000 });
  first.start(store, () => {});
  cleanups.push(() => first.stop());
  const next = createRevisionRuntime({ name: DEPLOYMENT, revision: candidate }, { expectedAdmissionGeneration: 1, leaseMs: 300_000 });
  next.start(store, () => {}, 1, "cutover-op", undefined, { expectedOwner: first.identity });
  cleanups.push(() => next.stop());
  const request = (over: Record<string, unknown> = {}) => ({
    operationId: "compensate-op", expectedAdmissionGeneration: 2, runtime: first.identity, candidate: next.identity, ...over
  });
  const admission = () => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT);
  return { store, first, next, request, admission };
}
const refused = "Revision ownership lost";

describe("revision runtime compensation fences", () => {
  it("restores the retained boot over a candidate with a LOWER revision (rollback cutover)", async () => {
    const { first, request, admission } = await cutover(2, 1);
    const receipt = first.compensate(request());
    expect(receipt).toMatchObject({ phase: "active", operationId: "compensate-op", committedAdmissionGeneration: 3 });
    expect(admission()).toMatchObject({ generation: 3, identity: JSON.stringify(first.identity) });
    expect(first.check()).toBe(3);
  });

  it("a lost response retried for a lower revision returns the same receipt without a second election", async () => {
    const { first, request, admission } = await cutover(2, 1);
    const one = first.compensate(request());
    const two = first.compensate(request());
    expect(two).toEqual(one);
    expect(admission()?.generation).toBe(3);
  });

  it("an unknown-activation compensation for a lower revision restores authority after the candidate's activation went unanswered", async () => {
    // The host never saw the candidate's receipt; it asks the retained boot to restore, using the admission it observes.
    const { first, next, request, admission } = await cutover(3, 1);
    expect(first.observe().currentIdentity).toBe(JSON.stringify(next.identity));
    first.compensate(request());
    expect(admission()).toMatchObject({ identity: JSON.stringify(first.identity) });
    expect(first.standing()).toBe("current");
  });

  const mismatches: Array<[string, (c: { first: Controller; next: Controller }) => Record<string, unknown>]> = [
    ["runtimeId", ({ first }) => ({ runtime: { ...first.identity, runtimeId: "someone-else" } })],
    ["incarnation (exact owner)", ({ first }) => ({ runtime: { ...first.identity, incarnation: "someone-else" } })],
    ["generation", () => ({ expectedAdmissionGeneration: 3 })],
    ["generation (stale)", () => ({ expectedAdmissionGeneration: 1 })],
    ["deployment", ({ next }) => ({ candidate: { ...next.identity, deploymentId: "another-deployment" } })],
    ["candidate runtimeId (exact owner)", ({ next }) => ({ candidate: { ...next.identity, runtimeId: "someone-else" } })],
    ["candidate incarnation (exact owner)", ({ next }) => ({ candidate: { ...next.identity, incarnation: "someone-else" } })]
  ];
  for (const [name, change] of mismatches) {
    it(`refuses a lower-revision candidate when the ${name} differs`, async () => {
      const state = await cutover(2, 1);
      expect(() => state.first.compensate(state.request(change(state)))).toThrow(refused);
      expect(state.admission()).toMatchObject({ generation: 2, identity: JSON.stringify(state.next.identity) });
    });
  }

  it("refuses an equal-revision candidate even when its identity matches the admission", async () => {
    const { first, request, admission, next } = await cutover(2, 2);
    expect(() => first.compensate(request())).toThrow(refused);
    expect(admission()).toMatchObject({ generation: 2, identity: JSON.stringify(next.identity) });
  });

  it("refuses an equal-revision candidate with a mismatched identity", async () => {
    const { first, request, admission, next } = await cutover(2, 2);
    expect(() => first.compensate(request({ candidate: { ...next.identity, runtimeId: "someone-else" } }))).toThrow(refused);
    expect(() => first.compensate(request({ runtime: { ...first.identity, runtimeId: "someone-else" } }))).toThrow(refused);
    expect(admission()).toMatchObject({ generation: 2, identity: JSON.stringify(next.identity) });
  });
});
