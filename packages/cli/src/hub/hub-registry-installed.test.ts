// `omega hub add hub:` from an installed CLI: no Omega checkout (no scripts/hub/preload.mjs, no tsx
// beside it), as when the CLI comes from the release bundle or npm. It still verifies and installs an
// approved version, still refuses an unapproved, removed or tampered one, and says plainly which
// commands need a checkout instead of failing every hub subcommand.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/** A registry with first-agent and mcp-notes-agent approved, and a CLI whose "repository root" is an empty folder. */
async function setup() {
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  const hub = tempHub(["first-agent", "mcp-notes-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-installed-"));
  const noCheckout = mkdtempSync(path.join(os.tmpdir(), "omega-hub-no-checkout-"));
  cleanups.push(() => {
    makeWritable(xdg);
    rmSync(xdg, { recursive: true, force: true });
    rmSync(noCheckout, { recursive: true, force: true });
    hub.cleanup();
  });
  const approved = Object.fromEntries(["first-agent", "mcp-notes-agent"].map((id) => {
    const entryDir = path.join(hub.hubDir, id);
    const manifestPath = path.join(entryDir, "omega.hub.json");
    writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), version: "1.0.0" }, null, 2)}\n`);
    return [id, registry.approve(entryDir)];
  }));
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache"), OMEGA_HUB_REGISTRY: registry.url };
  const io = () => captureIo({ cwd: hub.work, env, repoRoot: noCheckout });
  return { registry, hub, env, approved, io };
}

describe("omega hub add hub: from an installed CLI (no Omega checkout)", () => {
  it("verifies and installs an approved version, records it in the lock, and says how it starts with plain Node", async () => {
    const { hub, env, approved, io } = await setup();
    const add = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], add.io)).toBe(0);
    expect(add.text()).toContain("Verified hub:future-agi/first-agent@1.0.0");
    expect(add.text()).toContain("It imports @omega/core.\nNext, to start it with plain Node:\n  cd first-agent\n  npm install \"@omega/core@npm:@future-agi/omega-core@^1\"\n  node main.mjs\n");
    expect(existsSync(path.join(hub.work, "first-agent", "main.mjs"))).toBe(true);
    const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8")).entries["first-agent"];
    expect(lock).toMatchObject({ source: "hub:future-agi/first-agent@1.0.0", registry: env.OMEGA_HUB_REGISTRY, version: "1.0.0", digest: approved["first-agent"]?.digest, bundleSha256: approved["first-agent"]?.bundleSha256, tier: "official" });
    expect(add.text()).not.toMatch(/install (them|@omega)/);
    expect(add.text()).not.toContain("from your Omega checkout");
    const cached = path.join(env.XDG_CACHE_HOME, "omega", "hub", String(approved["first-agent"]?.digest).slice("sha256:".length), "hub", "first-agent", "main.mjs");
    expect(statSync(cached).mode & 0o222).toBe(0);
  });

  it("refuses an unapproved version, a removed entry and a tampered bundle, and copies nothing", async () => {
    const { registry, hub, approved, io } = await setup();
    const unapproved = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.1"], unapproved.io)).toBe(3);
    expect(unapproved.text()).toContain("is not an approved version on the Hub");
    const first = approved["first-agent"];
    if (!first) throw new Error("first-agent was not approved");
    first.servedBytes = gzipSync(Buffer.from("not the approved bundle"));
    const tampered = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], tampered.io)).toBe(1);
    expect(tampered.text()).toMatch(/Refused hub:future-agi\/first-agent@1\.0\.0: the downloaded bundle's SHA-256 is [0-9a-f]{64}, but the registry approved [0-9a-f]{64}/);
    first.servedBytes = undefined;
    first.digest = `sha256:${"e".repeat(64)}`;
    const digest = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], digest.io)).toBe(1);
    expect(digest.text()).toMatch(/the unpacked files have digest sha256:[0-9a-f]{64}, but the registry approved sha256:e{64}/);
    registry.remove("future-agi/first-agent", "security issue");
    const removed = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], removed.io)).toBe(1);
    expect(removed.text()).toContain("Removed from the Omega Hub: hub:future-agi/first-agent (security issue, 2026-10-14");
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
    expect(existsSync(path.join(hub.work, ".omega"))).toBe(false);
  });

  it("copies an MCP entry but refuses to register it without a checkout's runner", async () => {
    const { hub, io } = await setup();
    const calls: string[][] = [];
    const add = captureIo({ ...io().io, delegates: { mcp: async (args) => (calls.push(args), 0) } });
    expect(await hubCommand(["add", "hub:future-agi/mcp-notes-agent@1.0.0", "--install"], add.io)).toBe(2);
    expect(add.text()).toMatch(/--install: registering the MCP server \S+ needs an Omega checkout \(its command line starts the checkout's runner\), and this CLI runs without one\. The files are copied; nothing was registered\./);
    expect(existsSync(path.join(hub.work, "mcp-notes-agent", "omega.hub.json"))).toBe(true);
    expect(calls).toEqual([]);
  });

  it("run hub: and the local commands say they need a checkout, and point at add hub:", async () => {
    const { io } = await setup();
    const run = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent@1.0.0"], run.io)).toBe(2);
    expect(run.text()).toBe(
      "omega hub run hub:future-agi/first-agent@1.0.0: this command line cannot start it, because running a registry entry needs an Omega checkout. Copy the entry and start it with Node instead: omega hub add hub:future-agi/first-agent@1.0.0 prints the lines.\n"
    );
    const local = io();
    expect(await hubCommand(["list", "--local"], local.io)).toBe(2);
    expect(local.text()).toContain("omega hub list: this form requires an Omega checkout");
    expect(local.text()).toContain("omega hub add hub:<publisher>/<name>");
  });

  it("keeps run publisher/name@version on the reference-repair path without a request", async () => {
    const { registry, io } = await setup();
    for (const sub of ["run"]) {
      const bare = io();
      expect(await hubCommand([sub, "future-agi/first-agent@1.0.0"], bare.io)).toBe(2);
      expect(bare.text()).toContain(`omega hub ${sub} future-agi/first-agent@1.0.0: a Hub registry entry is written with hub: in front. Run omega hub ${sub} hub:future-agi/first-agent@1.0.0.`);
    }
    expect(registry.requests).toEqual([]);
  });
});
