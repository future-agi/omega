// The store's merging update: the next configuration is computed from the stored active version inside the write, so an update that
// landed after the caller read the preset is merged into and kept, and an update that changes nothing writes nothing.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function open() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-preset-merge-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  store.presets.create({ id: "p1", entryId: "greet", name: "Greeter", description: null, config: { metadata: { a: 1 } }, note: null, makeDefault: false, at: "2026-01-01T00:00:00.000Z" });
  return store.presets;
}
const metadataOf = (preset: { versions: readonly { version: number; config: { metadata?: unknown } }[]; activeVersion: number }) =>
  preset.versions.find((version) => version.version === preset.activeVersion)?.config.metadata;

it("merges into what is stored when the write happens, not into what the caller read earlier", async () => {
  const presets = await open();
  const stale = presets.get("p1")!;
  expect(metadataOf(stale)).toEqual({ a: 1 });
  presets.update("p1", { mergeConfig: (active) => ({ ...active, metadata: { ...active.metadata, b: 2 } }), note: null }, "2026-01-02T00:00:00.000Z");
  const after = presets.update("p1", { mergeConfig: (active) => ({ ...active, metadata: { ...active.metadata, c: 3 } }), note: null }, "2026-01-03T00:00:00.000Z")!;
  expect(metadataOf(after)).toEqual({ a: 1, b: 2, c: 3 });
  expect(after.versions.map((version) => version.version)).toEqual([1, 2, 3]);
});

it("writes nothing when the merged configuration equals the active one", async () => {
  const presets = await open();
  const before = presets.get("p1")!;
  const same = presets.update("p1", { mergeConfig: (active) => ({ ...active, metadata: { ...active.metadata, a: 1 } }), note: null }, "2026-01-05T00:00:00.000Z")!;
  expect(same.versions).toHaveLength(before.versions.length);
  expect(same.updatedAt).toBe(before.updatedAt);
  const kept = presets.update("p1", { mergeConfig: () => undefined, note: null }, "2026-01-06T00:00:00.000Z")!;
  expect(kept.versions).toHaveLength(1);
  expect(kept.updatedAt).toBe(before.updatedAt);
});

it("leaves the stored preset as it was when the merge refuses", async () => {
  const presets = await open();
  expect(() => presets.update("p1", { mergeConfig: () => { throw new Error("refused"); }, note: null }, "2026-01-07T00:00:00.000Z")).toThrow("refused");
  expect(presets.get("p1")!.versions).toHaveLength(1);
});

it("answers undefined for a preset that is not stored", async () => {
  const presets = await open();
  expect(presets.update("missing", { mergeConfig: (active) => active, note: null }, "2026-01-08T00:00:00.000Z")).toBeUndefined();
});
