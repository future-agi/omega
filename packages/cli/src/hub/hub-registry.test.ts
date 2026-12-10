// `omega hub` against a registry: a real node:http registry on loopback (registry-test-server.ts).
// Only approved versions are listed, shown, added or run; add and run verify the bundle's SHA-256 and
// digest first and refuse a mismatch; run uses the verified cache and refuses a copy that changed;
// and every local form of the commands keeps working without a single registry request.
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { FakeRegistry } from "./registry/registry-test-server.js";
import { makeWritable } from "./registry/verify.js";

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
  return { registry, hub, entryDir, approved, env, cache: path.join(xdg, "cache", "omega", "hub") };
}

const spawnRecorder = () => {
  const calls: { args: readonly string[]; cwd: string }[] = [];
  return { calls, spawn: async (args: readonly string[], options: { cwd: string }) => (calls.push({ args, cwd: options.cwd }), 0) };
};

describe("omega hub on the registry", () => {
  it("lists, searches and shows approved versions with the registry's tier and the confirmed disclosure", async () => {
    const { registry, env } = await setup();
    const list = captureIo({ env });
    expect(await hubCommand(["list"], list.io)).toBe(0);
    expect(list.text()).toMatch(/hub:future-agi\/first-agent\s+agent\s+Your first agent in one file\s+1\.0\.0\s+Official/);
    const search = captureIo({ env });
    expect(await hubCommand(["search", "first"], search.io)).toBe(0);
    expect(search.text()).toContain("hub:future-agi/first-agent");
    expect(registry.requests.at(-1)?.path).toContain("q=first");
    const show = captureIo({ env });
    expect(await hubCommand(["show", "hub:future-agi/first-agent"], show.io)).toBe(0);
    expect(show.text()).toContain("Disclosure, confirmed in review:");
    expect(show.text()).toContain("Discuss on Discord: https://discord.com/invite/n2tCUKBkAw");
    expect(show.text()).toContain("omega hub add hub:future-agi/first-agent@1.0.0");
    const json = captureIo({ env });
    expect(await hubCommand(["list", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.text())).toMatchObject({ schema: "omega-hub-registry-list/v1", registry: registry.url });
  });

  it("adds a verified version: copies it, records registry, version, digest, bundle hash and tier, and keeps a read-only cache", async () => {
    const { approved, hub, env, cache } = await setup();
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], io)).toBe(0);
    expect(text()).toContain("Verified hub:future-agi/first-agent@1.0.0");
    expect(existsSync(path.join(hub.work, "first-agent", "main.mjs"))).toBe(true);
    const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8")).entries["first-agent"];
    expect(lock).toMatchObject({ source: "hub:future-agi/first-agent@1.0.0", registry: env.OMEGA_HUB_REGISTRY, version: "1.0.0", digest: approved.digest, bundleSha256: approved.bundleSha256, tier: "official", dir: "first-agent" });
    const cached = path.join(cache, approved.digest.slice("sha256:".length), "hub", "first-agent", "main.mjs");
    expect(statSync(cached).mode & 0o222).toBe(0);
    expect(text()).toContain("Next: omega hub run hub:future-agi/first-agent");
  });

  it("refuses a bundle whose bytes do not match the approved SHA-256, and copies nothing", async () => {
    const { registry, approved, hub, env } = await setup();
    approved.servedBytes = gzipSync(Buffer.from("not the approved bundle"));
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], io)).toBe(1);
    expect(text()).toMatch(/Refused hub:future-agi\/first-agent@1\.0\.0: the downloaded bundle's SHA-256 is [0-9a-f]{64}, but the registry approved/);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
    expect(existsSync(path.join(hub.work, ".omega"))).toBe(false);
    approved.servedBytes = undefined;
    approved.servedHeader = "0".repeat(64);
    const header = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], header.io)).toBe(1);
    expect(header.text()).toContain("but the response header says");
    expect(registry.requests.some((request) => request.path.endsWith("/bundle?source=cli"))).toBe(true);
  });

  it("refuses a bundle whose bytes match but whose files do not have the approved digest", async () => {
    const { approved, hub, env } = await setup();
    approved.digest = `sha256:${"e".repeat(64)}`;
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], io)).toBe(1);
    expect(text()).toMatch(/the unpacked files have digest sha256:[0-9a-f]{64}, but the registry approved sha256:e{64}/);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
  });

  it("cannot show, add or run a version that is not approved, or an entry that was removed", async () => {
    const { registry, hub, env } = await setup();
    for (const args of [["add", "hub:future-agi/first-agent@1.0.1"], ["show", "hub:future-agi/first-agent@1.0.1"], ["run", "hub:future-agi/first-agent@1.0.1", "--yes"], ["add", "hub:someone/unreviewed-thing"]]) {
      const { io, text } = captureIo({ cwd: hub.work, env });
      expect(await hubCommand(args, io)).toBe(3);
      expect(text()).toContain("Only versions a Future AGI maintainer approved can be shown, installed or run; a submission still in review is not one.");
    }
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
    registry.tombstones.set("future-agi/first-agent", { category: "security issue", at: "2026-10-14T00:00:00Z" });
    const removed = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", "hub:future-agi/first-agent"], removed.io)).toBe(1);
    expect(removed.text()).toContain("hub:future-agi/first-agent was removed from the Omega Hub (security issue, 2026-10-14)");
  });

  it("follows a moved reference once and says so", async () => {
    const { registry, hub, env, entryDir } = await setup();
    registry.moves.set("future-agi/old-agent", "future-agi/first-agent");
    expect(entryDir).toBeTruthy();
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", "hub:future-agi/old-agent@1.0.0"], io)).toBe(0);
    expect(text()).toContain("hub:future-agi/old-agent moved to hub:future-agi/first-agent; using the new reference.");
  });

  it("runs the verified cache: a miss verifies first, a hit makes no request, and an edited cache file is refused", async () => {
    const { registry, approved, hub, env, cache } = await setup();
    const first = spawnRecorder();
    const run1 = captureIo({ cwd: hub.work, env, spawn: first.spawn });
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], run1.io)).toBe(0);
    const entryDir = path.join(cache, approved.digest.slice("sha256:".length), "hub", "first-agent");
    expect(first.calls[0]?.cwd).toBe(entryDir);
    expect(first.calls[0]?.args.join(" ")).toMatch(/scripts\/hub\/preload\.mjs main\.mjs$/);
    expect(run1.text()).toContain("Running hub:future-agi/first-agent@1.0.0 (verified copy).");
    const before = registry.requests.length;
    const second = spawnRecorder();
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], captureIo({ cwd: hub.work, env, spawn: second.spawn }).io)).toBe(0);
    expect(await hubCommand(["run", "hub:future-agi/first-agent@1.0.0"], captureIo({ cwd: hub.work, env, spawn: second.spawn }).io)).toBe(0);
    expect(registry.requests.length).toBe(before);
    expect(second.calls).toHaveLength(2);
    chmodSync(path.join(entryDir, "main.mjs"), 0o644);
    appendFileSync(path.join(entryDir, "main.mjs"), "\nconsole.log('changed');\n");
    const edited = spawnRecorder();
    const run3 = captureIo({ cwd: hub.work, env, spawn: edited.spawn });
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], run3.io)).toBe(1);
    expect(run3.text()).toContain("The cached copy of hub:future-agi/first-agent@1.0.0 changed since it was verified, so it was not run.");
    expect(edited.calls).toHaveLength(0);
  });

  it("asks before running a community entry, by the registry's tier and not the manifest's author.kind", async () => {
    const { registry, entryDir, hub, env } = await setup();
    registry.approve(entryDir, { publisher: "c-test", tier: "community" });
    const recorder = spawnRecorder();
    const asked = captureIo({ cwd: hub.work, env, spawn: recorder.spawn });
    expect(await hubCommand(["run", "hub:c-test/first-agent"], asked.io)).toBe(2);
    expect(asked.text()).toContain("This runs hub:c-test/first-agent@1.0.0 by c-test (Community reviewed: approved by a Future AGI maintainer, which is not a code audit) on your machine.");
    expect(recorder.calls).toHaveLength(0);
    expect(await hubCommand(["run", "hub:c-test/first-agent", "--yes"], captureIo({ cwd: hub.work, env, spawn: recorder.spawn }).io)).toBe(0);
    expect(recorder.calls).toHaveLength(1);
  });

  it("refuses a registry on plain http outside loopback, and a bare id with --registry", async () => {
    const { hub, env } = await setup();
    const remote = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_REGISTRY: "http://registry.example.com/omega-hub/v1" } });
    expect(await hubCommand(["list"], remote.io)).toBe(2);
    expect(remote.text()).toContain("must use https");
    const bare = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", "first-agent", "--registry", env.OMEGA_HUB_REGISTRY], bare.io)).toBe(2);
    expect(bare.text()).toContain("name a registry entry as hub:<publisher>/<name>[@<version>]");
  });
});

describe("local mode is unchanged", () => {
  const noNetwork = (() => {
    throw new Error("a local command reached the network");
  }) as unknown as typeof fetch;

  it("list, search, show, add and run in the checkout make no registry request, with or without a registry configured", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const spawn = spawnRecorder();
    for (const env of [{}, { OMEGA_HUB_REGISTRY: "http://127.0.0.1:9/omega-hub/v1" }]) {
      const local = env.OMEGA_HUB_REGISTRY ? ["--local"] : [];
      const io = () => captureIo({ cwd: hub.work, env, fetch: noNetwork, spawn: spawn.spawn });
      const list = io();
      expect(await hubCommand(["list", "--local"], list.io)).toBe(0);
      expect(list.text()).toContain("first-agent");
      expect(await hubCommand(["search", "weather", "--local"], io().io)).toBe(0);
      expect(await hubCommand(["show", "first-agent", ...local], io().io)).toBe(0);
      expect(await hubCommand(["run", "first-agent", ...local], io().io)).toBe(0);
    }
    const add = captureIo({ cwd: hub.work, env: {}, fetch: noNetwork });
    expect(await hubCommand(["add", "first-agent"], add.io)).toBe(0);
    const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8")).entries["first-agent"];
    expect(lock.source).toBe("checkout");
    expect(lock.registry).toBeUndefined();
    expect(spawn.calls).toHaveLength(2);
    expect(readdirSync(hub.work).sort()).toEqual([".omega", "first-agent"]);
  });
});
