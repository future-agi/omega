// `omega hub publish`, `status`, `login` and `logout` against a real node:http registry on loopback:
// the token travels only in X-Omega-Hub-Token and never appears in output, the upload is the
// canonical bundle, nothing is uploaded before the local rules pass, and status prints the
// reviewer's notes as `file:line note`.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { packEntry } from "@omega/hub";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { FakeRegistry, TEST_TOKEN } from "./registry/registry-test-server.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DISCLOSURE = {
  summary: "A weather agent that runs on a scripted model with no key.",
  network: "Your chosen model vendor only, and only in a live run.",
  files: "Reads nothing outside its folder. Writes nothing.",
  shell: "None.",
  background: "None. It exits when it has answered.",
  credentials: "Reads the model key named under Keys needed. Stores nothing."
};

async function setup(fields: Record<string, unknown> = { version: "1.0.0", disclosure: DISCLOSURE }) {
  const registry = await new FakeRegistry().start();
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-xdg-"));
  cleanups.push(() => registry.close(), hub.cleanup, () => rmSync(xdg, { recursive: true, force: true }));
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifestPath = path.join(entryDir, "omega.hub.json");
  writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), ...fields }, null, 2)}\n`);
  const tokenFile = path.join(xdg, "token");
  writeFileSync(tokenFile, `${TEST_TOKEN}\n`, { mode: 0o600 });
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache") };
  const checks: string[] = [];
  const publishCheck = async (dir: string, id: string) => (checks.push(`${path.basename(dir)}:${id}`), 0);
  return { registry, hub, entryDir, xdg, tokenFile, env, checks, publishCheck };
}

describe("omega hub publish", () => {
  it("checks, packs the canonical bundle, uploads it with the Hub token header, and prints the status page", async () => {
    const { registry, hub, entryDir, tokenFile, env, checks, publishCheck } = await setup();
    const { io, text } = captureIo({ cwd: hub.work, env, publishCheck });
    expect(await hubCommand(["publish", entryDir, "--registry", registry.url, "--token-file", tokenFile, "--notes", "First upload."], io)).toBe(0);
    expect(checks).toEqual(["first-agent:first-agent"]);
    const [submission] = [...registry.submissions.values()];
    expect(submission?.fields).toMatchObject({ name: "first-agent", version: "1.0.0", channel: "cli", publisher: "future-agi", notes: "First upload." });
    expect(submission?.bundle.equals(packEntry(entryDir).bundle)).toBe(true);
    const upload = registry.requests.find((request) => request.method === "POST");
    expect(upload?.headers["x-omega-hub-token"]).toBe(TEST_TOKEN);
    expect(upload?.headers.authorization).toBeUndefined();
    expect(registry.requests.filter((request) => request.path.startsWith("/omega-hub/v1/entries"))).toHaveLength(0);
    expect(text()).toContain(`Submitted future-agi/first-agent@1.0.0 for review: submission ${submission?.id} (received).`);
    expect(text()).toContain(`Status page: http://127.0.0.1/app/dashboard/hub/submissions/${submission?.id}`);
    expect(text()).toContain("Nothing is public until a Future AGI maintainer approves it.");
    expect(text()).not.toContain(TEST_TOKEN);
  });

  it("--wait follows the submission until the automated checks finish", async () => {
    const { registry, hub, entryDir, tokenFile, env, publishCheck } = await setup();
    const sleeps: number[] = [];
    const { io, text } = captureIo({ cwd: hub.work, env, publishCheck, pollMs: 7, sleep: async (ms) => void sleeps.push(ms), fetch: async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      for (const sub of registry.submissions.values()) if (sub.script.length === 0 && sub.status === "received") sub.script = ["received", "checking", "in_review"];
      return response;
    } });
    expect(await hubCommand(["publish", entryDir, "--registry", registry.url, "--token-file", tokenFile, "--wait"], io)).toBe(0);
    expect(text()).toContain("  checking: the checking text");
    expect(text()).toContain("Status: in_review. the in_review text");
    expect(sleeps.every((ms) => ms === 7)).toBe(true);
  });

  it("uploads nothing when version or disclosure is missing, when the local rules fail, or without a token", async () => {
    const missing = await setup({});
    const one = captureIo({ cwd: missing.hub.work, env: missing.env, publishCheck: missing.publishCheck });
    expect(await hubCommand(["publish", missing.entryDir, "--registry", missing.registry.url, "--token-file", missing.tokenFile], one.io)).toBe(1);
    expect(one.text()).toContain("`version` is required to publish");
    expect(one.text()).toContain("`disclosure` is required to publish");
    expect(missing.registry.requests).toHaveLength(0);

    const failing = await setup();
    const two = captureIo({ cwd: failing.hub.work, env: failing.env, publishCheck: async () => 1 });
    expect(await hubCommand(["publish", failing.entryDir, "--registry", failing.registry.url, "--token-file", failing.tokenFile], two.io)).toBe(1);
    expect(two.text()).toContain("Not published: fix the findings above");
    expect(failing.registry.requests.map((request) => request.method)).toEqual(["GET"]);

    const tokenless = await setup();
    const three = captureIo({ cwd: tokenless.hub.work, env: tokenless.env, publishCheck: tokenless.publishCheck });
    expect(await hubCommand(["publish", tokenless.entryDir, "--registry", tokenless.registry.url], three.io)).toBe(2);
    expect(three.text()).toContain(`no Hub token for ${tokenless.registry.url}`);
    expect(tokenless.registry.requests).toHaveLength(0);
  });

  it("status lists submissions and prints findings, the decision and the reviewer's notes as file:line note", async () => {
    const { registry, hub, entryDir, tokenFile, env, publishCheck } = await setup();
    expect(await hubCommand(["publish", entryDir, "--registry", registry.url, "--token-file", tokenFile], captureIo({ cwd: hub.work, env, publishCheck }).io)).toBe(0);
    const [submission] = [...registry.submissions.values()];
    if (!submission) throw new Error("no submission");
    submission.status = "changes_requested";
    submission.extra = { decision: { decision: "request_changes", reason: "Say in the disclosure that main.mjs starts a process.", notes: [{ file: "main.mjs", line: 12, note: "this spawns a child" }, { file: "README.md", line: null, note: "name the vendor" }] } };
    const list = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: TEST_TOKEN, OMEGA_HUB_REGISTRY: registry.url } });
    expect(await hubCommand(["status"], list.io)).toBe(0);
    expect(list.text()).toMatch(new RegExp(`${submission.id.slice(0, 8)}\\s+future-agi/first-agent@1\\.0\\.0\\s+changes_requested`));
    const one = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_TOKEN: TEST_TOKEN, OMEGA_HUB_REGISTRY: registry.url } });
    expect(await hubCommand(["status", submission.id.slice(0, 8)], one.io)).toBe(0);
    expect(one.text()).toContain("Decision: request changes. Say in the disclosure that main.mjs starts a process.");
    expect(one.text()).toContain("  main.mjs:12 this spawns a child\n");
    expect(one.text()).toContain("  README.md name the vendor\n");
    expect(one.text()).not.toContain(TEST_TOKEN);
  });
});

describe("omega hub login and logout", () => {
  it("stores the token with mode 0600 without printing it, then list reads the registry; logout forgets it", async () => {
    const { registry, hub, env } = await setup();
    const login = captureIo({ cwd: hub.work, env, readStdin: async () => `${TEST_TOKEN}\n` });
    expect(await hubCommand(["login", "--registry", registry.url, "--token-stdin"], login.io)).toBe(0);
    expect(login.text()).toContain(`Signed in to ${registry.url} as a@example.test, publishing as future-agi`);
    expect(login.text()).not.toContain(TEST_TOKEN);
    const file = path.join(env.XDG_CONFIG_HOME, "omega", "hub.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ registry: registry.url, token: TEST_TOKEN, publisher: "future-agi" });
    const before = registry.requests.length;
    expect(await hubCommand(["list"], captureIo({ cwd: hub.work, env }).io)).toBe(0);
    expect(registry.requests.slice(before).map((request) => request.path.split("?")[0])).toEqual(["/omega-hub/v1/blocklist", "/omega-hub/v1/entries"]);
    for (const request of registry.requests.slice(before)) expect(request.headers["x-omega-hub-token"]).toBeUndefined();
    const other = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_REGISTRY: "http://127.0.0.1:9/omega-hub/v1" } });
    expect(await hubCommand(["status"], other.io)).toBe(2);
    expect(other.text()).toContain(`the login in ${file} is for ${registry.url}`);
    const logout = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["logout"], logout.io)).toBe(0);
    expect(logout.text()).toContain(`Removed ${file}.`);
  });

  it("refuses something that is not a Hub token, and a token the registry does not know", async () => {
    const { registry, hub, env } = await setup();
    const bad = captureIo({ cwd: hub.work, env, readStdin: async () => "sk-not-a-hub-token" });
    expect(await hubCommand(["login", "--registry", registry.url, "--token-stdin"], bad.io)).toBe(2);
    expect(bad.text()).not.toContain("sk-not-a-hub-token");
    const unknown = `ohp_${"x".repeat(40)}`;
    const refused = captureIo({ cwd: hub.work, env, readStdin: async () => unknown });
    expect(await hubCommand(["login", "--registry", registry.url, "--token-stdin"], refused.io)).toBe(1);
    expect(refused.text()).toContain("did not accept the token");
    expect(refused.text()).not.toContain(unknown);
  });
});
