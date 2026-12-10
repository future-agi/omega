// `omega hub outdated` never shows your Hub token to a registry that only a project's
// .omega/hub.lock.json names. A lock is a file anyone can commit to a repository you clone (and
// outdated finds one in any folder above you), so a lock naming a registry must not decide where a
// token goes. Two real node:http registries on loopback (registry-test-server.ts): the one the
// command uses, and one named only in the lock that answers every anonymous read with the rollout's
// 404 product_not_admitted, the answer that makes the CLI retry with a token.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { writeLogin } from "./registry/config.js";
import { FakeRegistry, TEST_TOKEN, type RecordedRequest } from "./registry/registry-test-server.js";
import { makeWritable } from "./registry/verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const REF = "hub:future-agi/first-agent@1.0.0";
const tokenOf = (request: RecordedRequest) => request.headers["x-omega-hub-token"];

/**
 * `chosen` serves first-agent@1.0.0 and the project added it from there; then the lock gains an entry
 * naming `foreign`, as a lock committed by someone else would. Both registries are in the rollout.
 */
async function setup() {
  const chosen = await new FakeRegistry().start();
  const foreign = await new FakeRegistry().start();
  cleanups.push(() => chosen.close(), () => foreign.close());
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-outdated-token-"));
  cleanups.push(() => {
    makeWritable(xdg);
    rmSync(xdg, { recursive: true, force: true });
    hub.cleanup();
  });
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifestPath = path.join(entryDir, "omega.hub.json");
  writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), version: "1.0.0" }, null, 2)}\n`);
  chosen.approve(entryDir);
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache"), OMEGA_HUB_REGISTRY: chosen.url };
  expect(await hubCommand(["add", REF], captureIo({ cwd: hub.work, env }).io)).toBe(0);
  const lockPath = path.join(hub.work, ".omega", "hub.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  lock.entries["planted-agent"] = { ...lock.entries["first-agent"], registry: foreign.url };
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  chosen.requests.splice(0);
  chosen.rollout = "admitted";
  foreign.rollout = "admitted";
  const tokenFile = path.join(xdg, "hub-token");
  writeFileSync(tokenFile, `${TEST_TOKEN}\n`);
  return { chosen, foreign, hub, env, xdg, tokenFile };
}

/** The refusal for the lock-named registry: it says what happened and never invites a token there. */
function expectForeignRefusal(text: string, foreign: FakeRegistry, chosen: FakeRegistry): void {
  expect(text).toContain(`${foreign.url} is named in .omega/hub.lock.json (for planted-agent), not chosen by you, so it was asked without your Hub token`);
  expect(text).toContain(`Your Hub token goes only to the registry you choose (--registry, OMEGA_HUB_REGISTRY or your login, now ${chosen.url}).`);
  expect(text).not.toContain(`login --registry ${foreign.url}`);
  expect(text).not.toContain("set OMEGA_HUB_TOKEN");
  expect(text).not.toContain(TEST_TOKEN);
}

describe("omega hub outdated and a registry only the lock names", () => {
  for (const [label, extra] of [
    ["OMEGA_HUB_TOKEN", (_: string) => ({ OMEGA_HUB_TOKEN: TEST_TOKEN })],
    ["OMEGA_HUB_TOKEN_FILE", (file: string) => ({ OMEGA_HUB_TOKEN_FILE: file })]
  ] as const) {
    it(`asks it once and anonymously with ${label} set, while the registry you chose still gets the token`, async () => {
      const { chosen, foreign, hub, env, tokenFile } = await setup();
      const { io, text } = captureIo({ cwd: hub.work, env: { ...env, ...extra(tokenFile) } });
      expect(await hubCommand(["outdated"], io)).toBe(1);
      expect(foreign.requests).toHaveLength(1);
      expect(tokenOf(foreign.requests[0] as RecordedRequest)).toBeUndefined();
      expectForeignRefusal(text(), foreign, chosen);
      expect(chosen.requests.some((request) => tokenOf(request) === TEST_TOKEN)).toBe(true);
      expect(text()).toContain("first-agent  hub:future-agi/first-agent@1.0.0  up to date");
    });
  }

  it("does not take --token-file at all: exit 2 and no request to either registry", async () => {
    const { chosen, foreign, hub, env, tokenFile } = await setup();
    const { io } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["outdated", "--token-file", tokenFile], io)).toBe(2);
    expect(foreign.requests).toHaveLength(0);
    expect(chosen.requests).toHaveLength(0);
  });

  it("keeps a stored login for another registry away from it", async () => {
    const { chosen, foreign, hub, env } = await setup();
    writeLogin(env, { registry: chosen.url, token: TEST_TOKEN });
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["outdated"], io)).toBe(1);
    expect(foreign.requests).toHaveLength(1);
    expect(tokenOf(foreign.requests[0] as RecordedRequest)).toBeUndefined();
    expectForeignRefusal(text(), foreign, chosen);
  });

  it("shows it the token of a login stored for that very registry, and nothing from the environment", async () => {
    const { chosen, foreign, hub, env } = await setup();
    chosen.rollout = "open";
    writeLogin(env, { registry: foreign.url, token: TEST_TOKEN });
    const { io, text } = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: `ohp_${"Z".repeat(40)}` } });
    await hubCommand(["outdated"], io);
    expect(tokenOf(foreign.requests[0] as RecordedRequest)).toBeUndefined();
    expect(foreign.requests.slice(1).length).toBeGreaterThan(0);
    for (const request of foreign.requests.slice(1)) expect(tokenOf(request)).toBe(TEST_TOKEN);
    expect(text()).not.toContain("not chosen by you");
  });

  it("shows it your token once you choose it with --registry, and then keeps it from the one you did not choose", async () => {
    const { chosen, foreign, hub, env } = await setup();
    const { io, text } = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: TEST_TOKEN } });
    await hubCommand(["outdated", "--registry", foreign.url], io);
    expect(tokenOf(foreign.requests[0] as RecordedRequest)).toBeUndefined();
    expect(foreign.requests.slice(1).some((request) => tokenOf(request) === TEST_TOKEN)).toBe(true);
    expect(text()).not.toContain(`${foreign.url} is named in`);
    expect(text()).toContain(`${chosen.url} is named in .omega/hub.lock.json (for first-agent), not chosen by you`);
    // Its cached blocklist from the add is used quietly, so the refused read is the entry's; none carries a token.
    expect(chosen.requests.length).toBeGreaterThan(0);
    for (const request of chosen.requests) expect(tokenOf(request)).toBeUndefined();
  });
});
