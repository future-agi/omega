// A project discovery failure must not silently turn a declared langgraph.json checkpointer.ttl off: serve refuses to
// start instead of keeping threads past their expiry. Discovery is made to fail here; no Python child, no providers.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@omega/studio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/studio")>();
  return { ...actual, discoverStudioProject: () => { throw new Error("discovery refused"); } };
});

const { readThreadTtlConfig } = await import("./thread-ttl.js");

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function project(langgraph: string | undefined, manifest?: Record<string, unknown>) {
  const dir = await mkdtemp(path.join(tmpdir(), "thread-ttl-discovery-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "agent.py"), "# metadata only; not imported\n");
  if (langgraph !== undefined) await writeFile(path.join(dir, "langgraph.json"), langgraph);
  if (manifest !== undefined) await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify(manifest));
  return dir;
}

const withTtl = JSON.stringify({ graphs: { agent: "./agent.py:graph" }, checkpointer: { ttl: { default_ttl: 30, sweep_interval_minutes: 2 } } });

it("a discovery failure with checkpointer.ttl set refuses to start rather than run with no thread expiry", async () => {
  const imported = await project(withTtl, { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
  expect(() => readThreadTtlConfig(path.join(imported, "omega.studio.json"))).toThrow(/checkpointer\.ttl/);
  const lone = await project(withTtl);
  expect(() => readThreadTtlConfig(lone)).toThrow();
});

it("a discovery failure with a langgraph.json that cannot be parsed refuses to start", async () => {
  const dir = await project("{ not json", { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
  expect(() => readThreadTtlConfig(path.join(dir, "omega.studio.json"))).toThrow(/checkpointer\.ttl/);
});

it("controls: a discovery failure without checkpointer.ttl keeps today's result (no expiry configured)", async () => {
  const plain = JSON.stringify({ graphs: { agent: "./agent.py:graph" } });
  expect(readThreadTtlConfig(path.join(await project(plain, { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }), "omega.studio.json"))).toBeUndefined();
  expect(readThreadTtlConfig(await project(plain))).toBeUndefined();
  expect(readThreadTtlConfig(await project(undefined, { entries: [], threads: { ttlMinutes: 4 } }))).toEqual({ ttlMinutes: 4, sweepMinutes: 5 });
});
