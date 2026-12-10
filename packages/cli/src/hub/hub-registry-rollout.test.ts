// `omega hub` against a registry in its controlled rollout (READINESS 3.13), on a real node:http
// registry on loopback (registry-test-server.ts) that answers as `omega_rollout.hub_gate` does:
// an anonymous read is refused with 404 product_not_admitted until the Hub is open to everyone. The
// CLI shows the Hub token it has only after such a refusal, says how to sign in when it has none,
// and never reports a rollout refusal as "not found".
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { FakeRegistry, OTHER_TOKEN, TEST_TOKEN } from "./registry/registry-test-server.js";
import { makeWritable } from "./registry/verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-rollout-"));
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
  return { registry, hub, approved, env };
}

const tokenOf = (request: { headers: Record<string, string | string[] | undefined> }) => request.headers["x-omega-hub-token"];
const REF = "hub:future-agi/first-agent@1.0.0";

describe("omega hub during the Hub's rollout", () => {
  it("refuses an anonymous add with how to sign in, exits 2, copies nothing and never says not found", async () => {
    const { registry, hub, env } = await setup();
    registry.rollout = "admitted";
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", REF], io)).toBe(2);
    expect(text()).toContain(`The Omega Hub at ${registry.url} is not open to everyone yet: during its rollout it answers only members of the organisations it has admitted, signed in with a Hub token. Nothing was installed.`);
    expect(text()).toContain(`run omega hub login --registry ${registry.url} (or set OMEGA_HUB_TOKEN), then try again.`);
    expect(text()).not.toMatch(/not an approved version|there is no hub:|not found/i);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
    expect(existsSync(path.join(hub.work, ".omega"))).toBe(false);
    expect(registry.requests.map(tokenOf)).toEqual([undefined]);
  });

  it("asks a refused read again with the Hub token, carries it for the rest of the command, and installs", async () => {
    const { registry, hub, env, approved } = await setup();
    registry.rollout = "admitted";
    const { io, text } = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: TEST_TOKEN } });
    expect(await hubCommand(["add", REF], io)).toBe(0);
    expect(text()).toContain(`Verified ${REF}`);
    const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8")).entries["first-agent"];
    expect(lock).toMatchObject({ source: REF, digest: approved.digest, bundleSha256: approved.bundleSha256 });
    const paths = registry.requests.map((request) => request.path.split("?")[0]);
    expect(paths[0]).toBe("/omega-hub/v1/blocklist");
    expect(paths[1]).toBe("/omega-hub/v1/blocklist");
    expect(tokenOf(registry.requests[0] as never)).toBeUndefined();
    for (const request of registry.requests.slice(1)) expect(tokenOf(request)).toBe(TEST_TOKEN);
    expect(paths).toContain("/omega-hub/v1/entries/future-agi/first-agent/versions/1.0.0/bundle");
    expect(text()).not.toContain(TEST_TOKEN);
  });

  it("sends no token on any read when the registry answers anonymous reads, even with a token configured", async () => {
    const { registry, hub, env } = await setup();
    const { io } = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: TEST_TOKEN } });
    expect(await hubCommand(["add", REF], io)).toBe(0);
    expect(registry.requests.length).toBeGreaterThanOrEqual(3);
    for (const request of registry.requests) expect(tokenOf(request)).toBeUndefined();
  });

  it("tells a token whose organisation is not admitted exactly that, with exit 1", async () => {
    const { registry, hub, env } = await setup();
    registry.rollout = "admitted";
    const { io, text } = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: OTHER_TOKEN } });
    expect(await hubCommand(["add", REF], io)).toBe(1);
    expect(text()).toContain(`The Omega Hub at ${registry.url} has not admitted your organisation yet (it is in a staged rollout), so it shows you nothing. Nothing was installed. Ask your Future AGI contact for early access.`);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
  });

  it("says when installs are paused or access cannot be checked, with the registry's Retry-After", async () => {
    const { registry, hub, env } = await setup();
    registry.rollout = "installs-paused";
    const paused = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", REF], paused.io)).toBe(1);
    expect(paused.text()).toContain(`The Omega Hub at ${registry.url} is paused by its operators for now. Nothing was installed. Try again in 30 s.`);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
    registry.rollout = "unavailable";
    const unavailable = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["show", REF], unavailable.io)).toBe(1);
    expect(unavailable.text()).toContain(`The Omega Hub at ${registry.url} could not check who may use it just now.`);
    expect(unavailable.text()).toContain("Try again in 30 s.");
  });

  it("show, list and outdated give the same sign-in answer, and work with a token", async () => {
    const { registry, hub, env } = await setup();
    const added = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", REF], added.io)).toBe(0);
    registry.rollout = "admitted";
    for (const args of [["show", REF], ["list"], ["outdated"]]) {
      const anonymous = captureIo({ cwd: hub.work, env });
      expect(await hubCommand(args, anonymous.io)).toBeGreaterThan(0);
      expect(anonymous.text()).toContain("is not open to everyone yet");
      const signedIn = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: TEST_TOKEN } });
      expect(await hubCommand(args, signedIn.io)).toBe(0);
      expect(signedIn.text()).not.toContain("is not open to everyone yet");
    }
  });
});
