// omega dev with a resolution-neutral NODE_OPTIONS (a heap size, as many users set): G1 admits that worker startup, and the
// project's entries load exactly as they do without it. Built CLI, real worker, the Studio fixture project; nothing is faked.
// startDev already takes the production B2 CLI/host path. A broken plain baseline is not
// heap parity: retain successful-entry non-vacuity, and check both workers are ready.
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { fixtureCopy, killDevs, removeTempDirs, startDev, type Dev } from "./dev-cli.js";

afterEach(() => killDevs());
afterAll(removeTempDirs);

async function loadState(dev: Dev): Promise<Record<string, string | null>> {
  const list = await dev.client.entries();
  expect(list.entries.length).toBeGreaterThan(0);
  return Object.fromEntries(list.entries.map((entry) => [entry.id, entry.loadError?.message ?? null]));
}

describe("omega dev with NODE_OPTIONS=--max-old-space-size (built CLI, function model (deterministic))", () => {
  it("starts with a ready worker, and every entry loads (or not) exactly as it does without NODE_OPTIONS", async () => {
    const plain = await startDev(await fixtureCopy("heap-plain"));
    expect((await plain.client.info()).worker).toMatchObject({ state: "ready" });
    const expected = await loadState(plain);
    expect(Object.values(expected).some((error) => error === null), "the plain B2 baseline must load an entry before comparing heap startup").toBe(true);
    plain.child.kill("SIGTERM");
    await plain.exited;
    const heap = await startDev(await fixtureCopy("heap"), [], { NODE_OPTIONS: "--max-old-space-size=4096" });
    expect((await heap.client.info()).worker).toMatchObject({ state: "ready" });
    expect(await loadState(heap)).toEqual(expected);
    expect(heap.stdout()).not.toContain("Studio refused");
  }, 90_000);
});
