// Discovery defaults to the registry without a login or an Omega checkout. The existing fetch
// injection routes the production default to FakeRegistry; no request leaves 127.0.0.1.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, loopbackOnly, REPO_ROOT, tempHub } from "./hub-test-support.js";
import { DEFAULT_REGISTRY, writeLogin } from "./registry/config.js";
import { FakeRegistry, TEST_TOKEN } from "./registry/registry-test-server.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const hub = tempHub(["first-agent"]);
  cleanups.push(hub.cleanup);
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  registry.approve(path.join(hub.hubDir, "first-agent"), { version: "1.0.0" });
  const home = path.join(hub.root, "home");
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache")
  };
  const requests: URL[] = [];
  const ioFor = (expectedRegistry: string, repoRoot = hub.work) => captureIo({
    cwd: hub.work, repoRoot, env,
    fetch: (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const expected = new URL(expectedRegistry);
      // Fail closed before fetch if resolution selected any other origin or registry base.
      if (url.origin !== expected.origin || !url.pathname.startsWith(`${expected.pathname}/`)) {
        throw new Error(`unexpected registry request: ${url.origin}${url.pathname}`);
      }
      requests.push(url);
      return loopbackOnly(`${registry.url}${url.pathname.slice(expected.pathname.length)}${url.search}`, init);
    }) as typeof fetch
  });
  return { hub, registry, env, requests, ioFor };
}

const commands = [
  { sub: "list", args: ["list"] },
  { sub: "search", args: ["search", "first", "agent"] }
];

describe.each(commands)("omega hub $sub registry default", ({ sub, args }) => {
  it.each([false, true])("queries DEFAULT_REGISTRY with no registry configured (checkout=%s)", async (checkout) => {
    const { registry, requests, ioFor } = await setup();
    const { io, text } = ioFor(DEFAULT_REGISTRY, checkout ? REPO_ROOT : undefined);
    expect(await hubCommand(args, io)).toBe(0);
    expect(text()).toContain("hub:future-agi/first-agent");
    expect(text().split("\n")).toContain(`Registry: --registry ${DEFAULT_REGISTRY}`);
    const listing = requests.find((url) => url.pathname.endsWith("/entries"));
    expect(listing?.href).toContain(`${DEFAULT_REGISTRY}/entries?`);
    expect(listing?.searchParams.get("q")).toBe(sub === "search" ? "first agent" : null);
    expect(registry.requests.some((request) => request.path.startsWith("/omega-hub/v1/entries?"))).toBe(true);
    expect(registry.requests.every((request) => request.headers["x-omega-hub-token"] === undefined)).toBe(true);
  });

  it.each([false, true])("lets explicit --registry win over environment, login and default (inline=%s)", async (inline) => {
    const { registry, env, requests, ioFor } = await setup();
    const unused = "http://127.0.0.1:9/omega-hub/v1";
    env.OMEGA_HUB_REGISTRY = unused;
    writeLogin(env, { registry: unused, token: TEST_TOKEN });
    const { io, text } = ioFor(registry.url);
    const flag = inline ? [`--registry=${registry.url}/`] : ["--registry", `${registry.url}/`];
    expect(await hubCommand([...args, ...flag], io)).toBe(0);
    expect(requests.some((url) => url.href.startsWith(`${registry.url}/entries?`))).toBe(true);
    expect(text().split("\n")).toContain(`Registry: --registry ${registry.url}`);
    expect(registry.requests.every((request) => request.headers["x-omega-hub-token"] === undefined)).toBe(true);
  });

  it.each(["env", "login"])("uses the configured %s registry before the default", async (source) => {
    const { registry, env, requests, ioFor } = await setup();
    writeLogin(env, { registry: source === "login" ? registry.url : "http://127.0.0.1:9/omega-hub/v1", token: TEST_TOKEN });
    if (source === "env") env.OMEGA_HUB_REGISTRY = registry.url;
    const { io, text } = ioFor(registry.url);
    expect(await hubCommand(args, io)).toBe(0);
    expect(requests.some((url) => url.href.startsWith(`${registry.url}/entries?`))).toBe(true);
    expect(text().split("\n")).toContain(`Registry: --registry ${registry.url}`);
  });

  it("names the registry even when there are no matching entries", async () => {
    const { registry, ioFor } = await setup();
    registry.versions.clear();
    const { io, text } = ioFor(DEFAULT_REGISTRY);
    expect(await hubCommand(args, io)).toBe(0);
    expect(text().split("\n")).toContain(`Registry: --registry ${DEFAULT_REGISTRY}`);
    expect(text()).toContain("No approved entries match.");
  });

  it("keeps --json machine-readable with the selected registry", async () => {
    const { ioFor } = await setup();
    const { io, text } = ioFor(DEFAULT_REGISTRY);
    expect(await hubCommand([...args, "--json"], io)).toBe(0);
    const result = JSON.parse(text());
    expect(result).toMatchObject({ schema: "omega-hub-registry-list/v1", registry: DEFAULT_REGISTRY });
    expect(result.entries).toHaveLength(1);
    if (sub === "search") expect(result.query).toBe("first agent");
  });

  it.each([["--local"], ["--from", "checkout"]])("keeps explicit local discovery offline (%s)", async (...flags) => {
    const { hub, env, registry } = await setup();
    const { io, text } = captureIo({
      env: { ...env, OMEGA_HUB_DIR: hub.hubDir },
      fetch: (async () => { throw new Error("local discovery must not fetch"); }) as typeof fetch
    });
    expect(await hubCommand([...args, ...flags], io)).toBe(0);
    expect(text()).toContain("first-agent");
    expect(text()).not.toContain("Registry: --registry");
    expect(registry.requests).toEqual([]);
  });
});
