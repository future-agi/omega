// The Hub blocklist on the CLI side (SPEC §3.4, §12.2, §13), against a real node:http registry on
// loopback: add refuses a removed reference, digest or bundle hash; run refuses it for copies already
// on disk, the verified cache and a project copy alike, checking the cached list with no request;
// --allow-removed runs a licence-issue removal and never a security-issue one; a cached list that
// changed on disk is not trusted; outdated reports newer, yanked, removed and moved entries and
// --fix rewrites only moved references; versions are strict SemVer.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { blocklistPath } from "./registry/blocklist.js";
import { FakeRegistry, type FakeVersion } from "./registry/registry-test-server.js";
import { makeWritable } from "./registry/verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-xdg-"));
  cleanups.push(() => {
    makeWritable(xdg);
    rmSync(xdg, { recursive: true, force: true });
    makeWritable(hub.root);
    hub.cleanup();
  });
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifestPath = path.join(entryDir, "omega.hub.json");
  writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), version: "1.0.0" }, null, 2)}\n`);
  const approved = registry.approve(entryDir);
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache"), OMEGA_HUB_REGISTRY: registry.url };
  const spawned: string[] = [];
  const spawn = async (_args: readonly string[], options: { cwd: string }) => (spawned.push(options.cwd), 0);
  const io = (extra: { cwd?: string } = {}) => captureIo({ cwd: extra.cwd ?? hub.work, env, spawn });
  return { registry, hub, entryDir, approved, env, spawned, io, xdg };
}

const blocklistRequests = (registry: FakeRegistry) => registry.requests.filter((request) => request.path === "/omega-hub/v1/blocklist");

describe("the Hub blocklist", () => {
  it("add refreshes the blocklist, refuses a removed reference with its category and date, and copies nothing", async () => {
    const { registry, hub, io } = await setup();
    registry.blocklist.entries.push({ ref: "future-agi/first-agent", versions: ["1.0.0"], digests: [], bundleSha256: [], category: "security issue", at: "2026-10-14" });
    const add = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], add.io)).toBe(1);
    expect(add.text()).toContain("Removed from the Omega Hub: hub:future-agi/first-agent (security issue, 2026-10-14; it matches the blocklist by reference). Nothing was installed. A removal for a security issue has no override.");
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
    expect(existsSync(path.join(hub.work, ".omega"))).toBe(false);
    expect(registry.requests.map((request) => request.path)).toEqual(["/omega-hub/v1/blocklist"]);
    expect(registry.requests[0]?.headers["x-omega-hub-token"]).toBeUndefined();
    const again = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0", "--allow-removed"], again.io)).toBe(1);
    expect(again.text()).toContain("has no override");
    expect(blocklistRequests(registry)[1]?.headers["if-none-match"]).toMatch(/^"[0-9a-f]{32}"$/);
  });

  it("add refuses a version whose digest or bundle hash a maintainer blocked on its own", async () => {
    const { registry, approved, hub, io } = await setup();
    registry.blocklist.digests.push({ digest: approved.digest, bundleSha256: null, category: "breaks Hub rules", at: "2026-10-13" });
    const byDigest = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent"], byDigest.io)).toBe(1);
    expect(byDigest.text()).toContain("Removed from the Omega Hub: hub:future-agi/first-agent@1.0.0 (breaks Hub rules, 2026-10-13; it matches the blocklist by digest). Nothing was installed. Pass --allow-removed to use it anyway.");
    expect(registry.requests.some((request) => request.path.endsWith("/bundle?source=cli"))).toBe(false);
    registry.blocklist.digests.splice(0, 1, { digest: null, bundleSha256: approved.bundleSha256, category: "licence issue", at: "2026-10-13" });
    const byBundle = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent"], byBundle.io)).toBe(1);
    expect(byBundle.text()).toContain("it matches the blocklist by bundle hash");
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
  });

  it("run refuses a removal for copies already on disk: the verified cache with no request, the project copy, and a copy in another folder", async () => {
    const { registry, hub, io, spawned, xdg, env } = await setup();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], io().io)).toBe(0);
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], io().io)).toBe(0);
    expect(spawned).toHaveLength(1);

    registry.remove("future-agi/first-agent", "security issue");
    const outdated = io();
    expect(await hubCommand(["outdated"], outdated.io)).toBe(1);
    expect(outdated.text()).toContain("first-agent  hub:future-agi/first-agent@1.0.0  removed from the Omega Hub (security issue, 2026-10-14; blocklisted by reference)");

    const before = registry.requests.length;
    const cached = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], cached.io)).toBe(1);
    expect(cached.text()).toContain("Removed from the Omega Hub: hub:future-agi/first-agent@1.0.0 (security issue, 2026-10-14; it matches the blocklist by reference). It was not run. A removal for a security issue has no override.");
    const local = io();
    expect(await hubCommand(["run", "first-agent", "--yes"], local.io)).toBe(1);
    expect(local.text()).toContain("Removed from the Omega Hub: ./first-agent, a copy of hub:future-agi/first-agent (security issue, 2026-10-14; it matches the blocklist by digest). It was not run.");
    const elsewhere = path.join(xdg, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    cpSync(path.join(hub.work, "first-agent"), path.join(elsewhere, "first-agent"), { recursive: true });
    const copied = io({ cwd: elsewhere });
    expect(await hubCommand(["run", "first-agent", "--yes", "--allow-removed"], copied.io)).toBe(1);
    expect(copied.text()).toMatch(/Removed from the Omega Hub: \.\/first-agent \(digest sha256:[0-9a-f]{12}…\) \(security issue, 2026-10-14; it matches the blocklist by digest\)\. It was not run\. A removal for a security issue has no override\./);
    const edited = path.join(hub.work, "first-agent", "main.mjs");
    makeWritable(path.join(hub.work, "first-agent"));
    writeFileSync(edited, `${readFileSync(edited, "utf8")}\n// my own change\n`);
    const changedCopy = io();
    expect(await hubCommand(["run", "first-agent", "--yes"], changedCopy.io)).toBe(1);
    expect(changedCopy.text()).toContain("Removed from the Omega Hub: ./first-agent, a copy of hub:future-agi/first-agent (security issue, 2026-10-14; it matches the blocklist by reference).");
    const localAdd = captureIo({ cwd: elsewhere, env: { ...env, OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["add", "first-agent", "--dir", "from-checkout"], localAdd.io)).toBe(1);
    expect(localAdd.text()).toContain("(security issue, 2026-10-14; it matches the blocklist by digest). Nothing was copied.");
    expect(existsSync(path.join(elsewhere, "from-checkout"))).toBe(false);
    expect(registry.requests.length).toBe(before);
    expect(spawned).toHaveLength(1);
    expect(existsSync(edited)).toBe(true);
  });

  it("--allow-removed runs a licence-issue removal and says so; without it the run is refused", async () => {
    const { registry, io, spawned } = await setup();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], io().io)).toBe(0);
    registry.remove("future-agi/first-agent", "licence issue");
    expect(await hubCommand(["outdated"], io().io)).toBe(1);
    const refused = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent@1.0.0"], refused.io)).toBe(1);
    expect(refused.text()).toContain("(licence issue, 2026-10-14; it matches the blocklist by reference). It was not run. Pass --allow-removed to use it anyway.");
    expect(spawned).toHaveLength(0);
    const allowed = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent@1.0.0", "--allow-removed"], allowed.io)).toBe(0);
    expect(allowed.text()).toContain("--allow-removed: running it although it was removed (licence issue).");
    expect(spawned).toHaveLength(1);
    const local = io();
    expect(await hubCommand(["run", "first-agent", "--yes", "--allow-removed"], local.io)).toBe(0);
    expect(local.text()).toContain("--allow-removed: running it although it was removed (licence issue).");
    expect(spawned).toHaveLength(2);
  });

  it("does not trust a cached blocklist that changed on disk, and run hub: on a cache hit never fetches one: it refuses until outdated does", async () => {
    const { registry, io, spawned, env } = await setup();
    expect(await hubCommand(["add", "hub:future-agi/first-agent@1.0.0"], io().io)).toBe(0);
    registry.remove("future-agi/first-agent", "security issue");
    expect(await hubCommand(["outdated"], io().io)).toBe(1);
    const file = blocklistPath(env);
    const cache = JSON.parse(readFileSync(file, "utf8")) as { registries: Record<string, { document: string }> };
    const mine = cache.registries[registry.url] as { document: string };
    mine.document = mine.document.replace(/"entries":\[.*\],"digests"/, '"entries":[],"digests"');
    writeFileSync(file, JSON.stringify(cache));
    const before = registry.requests.length;
    const local = io();
    expect(await hubCommand(["run", "first-agent", "--yes"], local.io)).toBe(1);
    expect(local.text()).toContain(`The cached Hub blocklist cannot be trusted: the cached blocklist for ${registry.url} changed on disk since it was fetched (its SHA-256 no longer matches). It was not run.`);
    const damaged = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], damaged.io)).toBe(1);
    expect(damaged.text()).toContain("The cached Hub blocklist cannot be trusted:");
    expect(damaged.text()).toContain("Run omega hub outdated (or omega hub add) to fetch it again.");
    rmSync(file);
    const missing = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], missing.io)).toBe(1);
    expect(missing.text()).toContain(`There is no cached Hub blocklist for ${registry.url}, and run makes no request for a copy already verified. It was not run.`);
    expect(registry.requests.length).toBe(before);
    expect(spawned).toHaveLength(0);
    expect(await hubCommand(["outdated"], io().io)).toBe(1);
    expect(blocklistRequests(registry).at(-1)?.headers["if-none-match"]).toBeUndefined();
    const refreshed = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], refreshed.io)).toBe(1);
    expect(refreshed.text()).toContain("(security issue, 2026-10-14; it matches the blocklist by reference). It was not run.");
    expect(spawned).toHaveLength(0);
  });

  it("list, show and search refresh the cached list best effort, so a later run on a cache hit sees a removal", async () => {
    const { registry, io, spawned } = await setup();
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], io().io)).toBe(0);
    expect(spawned).toHaveLength(1);
    registry.blocklist.entries.push({ ref: "future-agi/first-agent", versions: ["1.0.0"], digests: [], bundleSha256: [], category: "licence issue", at: "2026-10-14" });
    for (const args of [["list"], ["search", "first"], ["show", "hub:future-agi/other-thing"]]) {
      const before = blocklistRequests(registry).length;
      await hubCommand(args, io().io);
      expect(blocklistRequests(registry)).toHaveLength(before + 1);
      expect(blocklistRequests(registry).at(-1)?.headers["x-omega-hub-token"]).toBeUndefined();
    }
    const run = io();
    expect(await hubCommand(["run", "hub:future-agi/first-agent"], run.io)).toBe(1);
    expect(run.text()).toContain("(licence issue, 2026-10-14; it matches the blocklist by reference). It was not run. Pass --allow-removed to use it anyway.");
    expect(spawned).toHaveLength(1);
  });

  it("add refuses when the blocklist cannot be fetched and none is cached", async () => {
    const { registry, hub, env } = await setup();
    const noBlocklist = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/blocklist")) return new Response(JSON.stringify({ error: { code: "OMEGA_HUB_UNAVAILABLE", message: "unavailable" } }), { status: 503 });
      return fetch(input, init);
    }) as typeof fetch;
    const add = captureIo({ cwd: hub.work, env, fetch: noBlocklist });
    expect(await hubCommand(["add", "hub:future-agi/first-agent"], add.io)).toBe(1);
    expect(add.text()).toContain(`could not fetch the Hub blocklist from ${registry.url} (unavailable), and there is no cached copy to check against. Nothing was installed.`);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
  });
});

describe("omega hub outdated", () => {
  it("reports newer, yanked and moved entries; exits 1 on a yank; --fix rewrites only the moved reference", async () => {
    const { registry, entryDir, hub, io } = await setup();
    registry.approve(entryDir, { publisher: "c-test", tier: "community" });
    expect(await hubCommand(["add", "hub:c-test/first-agent@1.0.0"], io().io)).toBe(0);
    const fresh = io();
    expect(await hubCommand(["outdated"], fresh.io)).toBe(0);
    expect(fresh.text()).toContain("first-agent  hub:c-test/first-agent@1.0.0  up to date");

    registry.approve(entryDir, { publisher: "c-test", tier: "community", version: "1.2.0" });
    (registry.versions.get("c-test/first-agent@1.0.0") as FakeVersion).status = "yanked";
    registry.move("c-test/first-agent", "c-test/new-name");
    const report = io();
    expect(await hubCommand(["outdated"], report.io)).toBe(1);
    expect(report.text()).toContain("first-agent  hub:c-test/first-agent@1.0.0  moved to hub:c-test/new-name; newer version 1.2.0 (not installed; omega hub add hub:c-test/new-name@1.2.0); yanked: a test yank");
    expect(report.text()).toContain("Run omega hub outdated --fix");
    const lockPath = path.join(hub.work, ".omega", "hub.lock.json");
    const was = JSON.parse(readFileSync(lockPath, "utf8")).entries["first-agent"];
    const fix = io();
    expect(await hubCommand(["outdated", "--fix"], fix.io)).toBe(1);
    expect(fix.text()).toContain("--fix: first-agent now points at hub:c-test/new-name@1.0.0 (it was hub:c-test/first-agent@1.0.0). Nothing was upgraded.");
    expect(JSON.parse(readFileSync(lockPath, "utf8")).entries["first-agent"]).toEqual({ ...was, source: "hub:c-test/new-name@1.0.0" });
    for (const request of registry.requests) expect(request.headers["x-omega-hub-token"]).toBeUndefined();
  });
});

describe("strict SemVer versions", () => {
  it("refuses a version with a leading zero in a reference, and a registry that answers one", async () => {
    const { registry, entryDir, hub, io } = await setup();
    for (const ref of ["hub:future-agi/first-agent@1.0.03", "hub:future-agi/first-agent@01.0.0"]) {
      const add = io();
      expect(await hubCommand(["add", ref], add.io)).toBe(2);
      expect(add.text()).toContain("is not a version: use plain MAJOR.MINOR.PATCH with no leading zeros (1.0.3, not 1.0.03).");
    }
    expect(registry.requests).toHaveLength(0);
    registry.versions.clear();
    registry.approve(entryDir, { version: "1.0.03" });
    const latest = io();
    expect(await hubCommand(["add", "hub:future-agi/first-agent"], latest.io)).toBe(1);
    expect(latest.text()).toContain('the registry answered version "1.0.03" for hub:future-agi/first-agent, which is not plain MAJOR.MINOR.PATCH with no leading zeros, so it was not used.');
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
  });
});
