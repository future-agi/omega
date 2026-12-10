import { readFileSync } from "node:fs";
import { InMemoryMemoryStore, MemorySnapshotBundleStore } from "@omega/memory/stores";
import { expect, it } from "vitest";

it("distinguishes the stores declaring tenancy from the shipped read-only snapshot connector", async () => {
  const live = new InMemoryMemoryStore();
  const snapshot = new MemorySnapshotBundleStore(await live.exportSnapshot());
  expect(Object.hasOwn(live, "tenancy")).toBe(true);
  expect(Object.hasOwn(snapshot, "tenancy")).toBe(false);

  const guide = readFileSync(new URL("../../../docs/public-docs/memory/in-agents.md", import.meta.url), "utf8");
  const eligibility = guide.split("\n").find((line) => line.startsWith("- A store whose `tenancy`"));
  expect(eligibility).toContain("`InMemoryMemoryStore`, `FileMemoryStore`, and `SqliteMemoryStore` declare `tenancy` on the instance.");
});
