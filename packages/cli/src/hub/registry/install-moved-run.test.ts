// `omega hub run` through a moved reference, against a real node:http registry on loopback
// (registry-test-server.ts): the move is followed once, the new reference is verified into the cache,
// and the verified copy is run, with or without an explicit version, starting from an empty cache.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "../hub-command.js";
import { captureIo, tempHub } from "../hub-test-support.js";
import { FakeRegistry } from "./registry-test-server.js";
import { makeWritable } from "./verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A registry with `future-agi/first-agent@1.0.0` approved, a project folder, and private XDG folders. */
async function setup() {
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-xdg-"));
  cleanups.push(() => {
    makeWritable(xdg);
    rmSync(xdg, { recursive: true, force: true });
    hub.cleanup();
  });
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifestPath = path.join(entryDir, "omega.hub.json");
  writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), version: "1.0.0" }, null, 2)}\n`);
  const approved = registry.approve(entryDir);
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache"), OMEGA_HUB_REGISTRY: registry.url };
  return { registry, hub, approved, env, cache: path.join(xdg, "cache", "omega", "hub") };
}

const spawnRecorder = () => {
  const calls: { args: readonly string[]; cwd: string }[] = [];
  return { calls, spawn: async (args: readonly string[], options: { cwd: string }) => (calls.push({ args, cwd: options.cwd }), 0) };
};

describe("omega hub run through a moved reference", () => {
  for (const ref of ["hub:future-agi/old-agent@1.0.0", "hub:future-agi/old-agent"]) {
    it(`runs the verified copy of the new reference for ${ref}`, async () => {
      const { registry, approved, hub, env, cache } = await setup();
      registry.moves.set("future-agi/old-agent", "future-agi/first-agent");
      const recorder = spawnRecorder();
      const run = captureIo({ cwd: hub.work, env, spawn: recorder.spawn });
      const code = await hubCommand(["run", ref, "--yes"], run.io);
      expect(run.text()).toContain("hub:future-agi/old-agent moved to hub:future-agi/first-agent; using the new reference.");
      expect(run.text()).not.toContain("is missing from the cache");
      expect(code).toBe(0);
      expect(run.text()).toContain("Running hub:future-agi/first-agent@1.0.0 (verified copy).");
      expect(recorder.calls).toHaveLength(1);
      expect(recorder.calls[0]?.cwd).toBe(path.join(cache, approved.digest.slice("sha256:".length), "hub", "first-agent"));
    });
  }
});
