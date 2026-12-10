// Pinned preset references: the legacy rule for experiment refs that carry no incarnation, and the helper that pins a ref
// at create (deterministic: a real preset store, no model, no server).

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { StudioDevStore } from "../store/dev-store.js";
import { assertExperimentPresetCurrent, pinPresetRef } from "./incarnation.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function open() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-incarnation-refs-"));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close(), () => rm(dir, { recursive: true, force: true }));
  return { store, state: { devStore: store } as unknown as StudioServerState };
}

const create = (store: StudioDevStore, id: string, instructions: string) =>
  store.presets.create({ id, entryId: "plain", name: id, description: null, config: { instructions }, note: null, makeDefault: false, at: new Date().toISOString() });

function refusal(run: () => void): StudioProtocolError {
  try { run(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a refusal");
}

it("an experiment ref with no incarnation is refused once its preset was created after the experiment, and resolves before", async () => {
  const { store, state } = await open();
  create(store, "old", "Old.");
  await sleep(5);
  const experimentCreatedAt = new Date().toISOString();
  await sleep(5);
  expect(() => assertExperimentPresetCurrent(state, { id: "old", version: 1 }, experimentCreatedAt)).not.toThrow();
  store.presets.delete("old");
  create(store, "old", "Two, from someone else.");
  const refused = refusal(() => assertExperimentPresetCurrent(state, { id: "old", version: 1 }, experimentCreatedAt));
  expect([refused.status, refused.code]).toEqual([409, "preset_replaced"]);
  expect(refused.message).toContain("created after");
  expect(refused.message).not.toContain("someone else");
});

it("an experiment ref that carries an incarnation is left to the incarnation check", async () => {
  const { store, state } = await open();
  const first = create(store, "mine", "One.");
  expect(() => assertExperimentPresetCurrent(state, { id: "mine", version: 1, incarnation: first!.incarnation }, "1970-01-01T00:00:00.000Z")).not.toThrow();
});

it("pinPresetRef resolves the preset and returns its id, version and incarnation", async () => {
  const { store, state } = await open();
  const made = create(store, "mine", "One.")!;
  expect(pinPresetRef(state, { id: "mine" })).toEqual({ id: "mine", version: 1, incarnation: made.incarnation });
  store.presets.addVersion("mine", { instructions: "Two." }, null, new Date().toISOString());
  expect(pinPresetRef(state, { id: "mine" })).toEqual({ id: "mine", version: 2, incarnation: made.incarnation });
  expect(pinPresetRef(state, { id: "mine", version: 1 })).toEqual({ id: "mine", version: 1, incarnation: made.incarnation });
  expect(refusal(() => pinPresetRef(state, { id: "nope" })).code).toBe("preset_not_found");
  expect(refusal(() => pinPresetRef(state, { id: "mine", version: 9 })).code).toBe("preset_not_found");
});
