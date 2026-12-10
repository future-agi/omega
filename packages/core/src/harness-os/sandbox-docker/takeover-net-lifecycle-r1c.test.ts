/** CORE-TAKEOVER-NET-R1C frozen lifecycle repair controls. The CLI fixture starts no container.
 * Accept stdin is reduced to framing and digest; only ownership metadata and redacted argv are persisted.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createContainerSandboxProvider } from "./provider.js";
const CONTAINER_ID = "c".repeat(64);
const IMAGE = "fake-browser:test";
const h = (value: string): string => createHash("sha256").update(value).digest("hex");
type FakeMode = "accept" | "refuse-echo" | "run-fails" | "create-nonclean" | "foreign-create" | "port-fails";
interface FakeRuntime { readonly runtime: string; readonly statePath: string; readonly callsPath: string; }
interface RecordedCall { readonly argv: readonly string[]; }
interface FakeNetwork { id: string; name: string; labels: Record<string, string>; }
interface FakeContainer { id: string; name: string; labels: Record<string, string>; network: string; }
interface FakeState {
  container: FakeContainer | null; networks: FakeNetwork[];
  failNetworkRm: number; failNetworkInspect: number; failPostRmInspect: number; failContainerRm: number;
  postRmTarget: string | null;
}

/** A container runtime CLI that records each call and answers as Docker would; it starts nothing. */
function fakeTakeoverRuntime(directory: string, mode: FakeMode): FakeRuntime {
  const runtime = path.join(directory, "fake-takeover-runtime.mjs");
  const statePath = path.join(directory, "fake-takeover-state.json");
  const callsPath = path.join(directory, "fake-takeover-calls.jsonl");
  writeFileSync(statePath, JSON.stringify({ container: null, networks: [], failNetworkRm: 0, failNetworkInspect: 0, failPostRmInspect: 0, failContainerRm: 0, postRmTarget: null }), "utf8");
  writeFileSync(callsPath, "", "utf8");
  writeFileSync(runtime, [
    "#!/usr/bin/env node",
    'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
    'import { createHash } from "node:crypto";',
    `const statePath = ${JSON.stringify(statePath)}, callsPath = ${JSON.stringify(callsPath)}, mode = ${JSON.stringify(mode)};`,
    "const args = process.argv.slice(2);",
    'const digest = (value) => createHash("sha256").update(value).digest("hex");',
    "const hexRuns = (value) => String(value).match(/[a-f0-9]{64}/g) ?? [];",
    "const redact = (value) => String(value).replace(/[a-f0-9]{64}/g, (run) => `#${digest(run)}`);",
    "const record = (extra) => appendFileSync(callsPath, `${JSON.stringify({ argv: args.map(redact), argvHex: args.flatMap(hexRuns).map(digest), envHex: Object.values(process.env).flatMap(hexRuns).map(digest), ...extra })}\\n`);",
    'const state = JSON.parse(readFileSync(statePath, "utf8"));',
    "const save = () => writeFileSync(statePath, JSON.stringify(state));",
    "const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };",
    'const labels = () => { const result = {}; for (let i = 0; i < args.length; i += 1) { if (args[i] !== "--label") continue; const [key, ...rest] = args[i + 1].split("="); result[key] = rest.join("="); } return result; };',
    "const inspect = (container) => ({",
    '  Id: container.id, Name: `/${container.name}`, Image: `sha256:${"e".repeat(64)}`,',
    '  Created: "2026-01-01T00:00:00.000Z",',
    '  State: { Running: true, StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "0001-01-01T00:00:00Z" },',
    '  HostConfig: { NetworkMode: container.network, Memory: 2147483648, MemorySwap: 2147483648, NanoCpus: 0, PidsLimit: 1024, ReadonlyRootfs: false, CapDrop: null, SecurityOpt: ["no-new-privileges"], Tmpfs: null },',
    '  Config: { Labels: container.labels, User: "" }, Mounts: []',
    "});",
    "const findNetwork = (target) => state.networks.find((network) => network.name === target || network.id === target);",
    'if (args[0] === "exec") {',
    '  if (mode === "no-exec") { record({}); process.stderr.write("unknown command: exec\\n"); process.exit(125); }',
    '  if (mode === "early-close") { record({ stdin: { closedEarly: true } }); process.stdin.destroy(); process.exit(1); }',
    "  const chunks = []; let eof = false; let done = false;",
    "  const finish = () => {",
    "    if (done) return; done = true;",
    '    const bytes = Buffer.concat(chunks); const text = bytes.toString("latin1");',
    "    const framed = /^[a-f0-9]{64}\\n$/.test(text);",
    "    record({ stdin: { bytes: bytes.length, eof, framed, digest: digest(framed ? text.slice(0, 64) : text), hex: hexRuns(text).map(digest) } });",
    '    if (mode !== "refuse-echo") process.exit(0);',
    '    if (mode === "refuse-echo") { process.stdout.write(`received ${text}`); process.stderr.write(`refused credential ${text}`); process.exit(1); }',
    "    setTimeout(() => process.exit(0), 120000);",
    "  };",
    '  process.stdin.on("data", (chunk) => chunks.push(chunk));',
    '  process.stdin.on("end", () => { eof = true; finish(); });',
    "  setTimeout(finish, 4000);",
    "} else {",
    "  record({});",
    '  if (args[0] === "inspect") {',
    "    const target = args[args.length - 1];",
    "    if (state.container && (state.container.id === target || state.container.name === target)) { process.stdout.write(JSON.stringify([inspect(state.container)])); process.exit(0); }",
    '    process.stderr.write("Error: No such container\\n"); process.exit(1);',
    "  }",
    '  if (args[0] === "network") {',
    '    if (args[1] === "create") {',
    "      const name = args[args.length - 1];",
    '      if (findNetwork(name)) { process.stderr.write("Error response from daemon: network with that name already exists\\n"); process.exit(1); }',
    "      const id = digest(`network:${name}`);",
    '      state.networks.push({ id, name, labels: labels(), driver: option("--driver") ?? "", internal: args.includes("--internal") });',
    "      if (mode === \"foreign-create\") state.networks[state.networks.length - 1].labels[\"omega.sandbox.provider\"] = \"foreign-provider\";",
    "      save(); if (mode === \"create-nonclean\" || mode === \"foreign-create\") { process.stderr.write(\"create failed after allocation\\n\"); process.exit(1); }",
    "      save(); process.stdout.write(`${id}\\n`); process.exit(0);",
    "    }",
    '    if (args[1] === "inspect") {',
    "      if (state.failNetworkInspect > 0) { state.failNetworkInspect -= 1; save(); process.stderr.write(\"network inspect unavailable\\n\"); process.exit(1); }",
    "      if (state.postRmTarget === args[args.length - 1]) { state.postRmTarget = null; save(); process.stderr.write(\"network inspect unavailable\\n\"); process.exit(1); }",
    "      const network = findNetwork(args[args.length - 1]);",
    '      if (!network) { process.stderr.write("Error response from daemon: network not found\\n"); process.exit(1); }',
    "      process.stdout.write(`${JSON.stringify({ Name: network.name, Id: network.id, Driver: network.driver, Internal: network.internal, Labels: network.labels, Containers: {} })}\\n`); process.exit(0);",
    "    }",
    '    if (args[1] === "rm") {',
    "      if (state.failNetworkRm > 0) { state.failNetworkRm -= 1; save(); process.stderr.write(\"network rm refused\\n\"); process.exit(1); }",
    "      const network = findNetwork(args[args.length - 1]);",
    '      if (!network) { process.stderr.write("Error response from daemon: network not found\\n"); process.exit(1); }',
    '      if (state.container && state.container.network === network.name) { process.stderr.write("Error response from daemon: error while removing network: network has active endpoints\\n"); process.exit(1); }',
    "      if (state.failPostRmInspect > 0) { state.failPostRmInspect -= 1; state.postRmTarget = network.id; }",
    "      state.networks = state.networks.filter((candidate) => candidate !== network); save(); process.stdout.write(`${network.name}\\n`); process.exit(0);",
    "    }",
    "    process.exit(42);",
    "  }",
    '  if (args[0] === "run") {',
    '    const name = option("--name"), network = option("--network") ?? "bridge";',
    '    if (mode === "run-fails") { process.stderr.write("Error response from daemon: run refused\\n"); process.exit(125); }',
    '    if (state.container && state.container.name === name) { process.stderr.write("Conflict: container name is already in use\\n"); process.exit(125); }',
    '    if (!["none", "bridge", "host"].includes(network) && !findNetwork(network)) { process.stderr.write("Error response from daemon: network not found\\n"); process.exit(125); }',
    "    const id = " + JSON.stringify(CONTAINER_ID) + "; state.container = { id, name, labels: labels(), network }; save();",
    '    const cidfile = option("--cidfile"); if (cidfile) writeFileSync(cidfile, `${id}\\n`, { mode: 0o600 });',
    "    process.stdout.write(`${id}\\n`); process.exit(0);",
    "  }",
    '  if (args[0] === "ps") {',
    '    const filters = []; for (let i = 0; i < args.length; i += 1) if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) filters.push(args[i + 1].slice(6));',
    '    const matches = state.container && filters.every((filter) => { const [key, ...rest] = filter.split("="); return state.container.labels[key] === rest.join("="); });',
    "    if (matches) process.stdout.write(`${state.container.id}\\n`); process.exit(0);",
    "  }",
    '  if (args[0] === "port") {',
    "    if (mode === \"port-fails\" || !state.container || args[1] !== state.container.id) process.exit(1);",
    "    process.stdout.write(`127.0.0.1:${Number(args[2]) + 10000}\\n`); process.exit(0);",
    "  }",
    '  if (args[0] === "rm" && args[1] === "-f") {',
    "    if (state.failContainerRm > 0) { state.failContainerRm -= 1; save(); process.stderr.write(\"container rm refused\\n\"); process.exit(1); }",
    "    if (state.container && (args[2] === state.container.id || args[2] === state.container.name)) { state.container = null; save(); process.exit(0); }",
    '    process.stderr.write("Error: No such container\\n"); process.exit(1);',
    "  }",
    "  process.exit(42);",
    "}"
  ].join("\n"), "utf8");
  chmodSync(runtime, 0o755);
  return { runtime, statePath, callsPath };
}

function recordedCalls(fake: FakeRuntime): readonly RecordedCall[] {
  return readFileSync(fake.callsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as RecordedCall);
}
function fakeState(fake: FakeRuntime): FakeState { return JSON.parse(readFileSync(fake.statePath, "utf8")) as FakeState; }
function changeState(fake: FakeRuntime, change: (state: FakeState) => void): void {
  const state = fakeState(fake); change(state); writeFileSync(fake.statePath, JSON.stringify(state), "utf8");
}
function calls(fake: FakeRuntime, verb: string, sub?: string): readonly RecordedCall[] {
  return recordedCalls(fake).filter((call) => call.argv[0] === verb && (sub === undefined || call.argv[1] === sub));
}
function assertEmpty(fake: FakeRuntime): void {
  expect(fakeState(fake).container).toBeNull(); expect(fakeState(fake).networks).toEqual([]);
}
function valueFree(error: unknown): void {
  const parts: string[] = []; const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (value === null || value === undefined || seen.has(value)) return;
    if (typeof value !== "object") { parts.push(String(value)); return; }
    seen.add(value);
    if (value instanceof Error) parts.push(value.message, value.stack ?? "");
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (field !== undefined && "value" in field) visit(field.value);
    }
  };
  visit(error); const text = parts.join("\n");
  expect(/[a-f0-9]{64}/u.test(text), "no credential in the error graph").toBe(false);
  expect(text.includes("refused credential") || text.includes("received "), "no accept output in errors").toBe(false);
}
const scratches: string[] = [];
afterEach(async () => { for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true }); });
function setup(mode: FakeMode = "accept") {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-takeover-retry-r1c-"))); scratches.push(scratch);
  const fake = fakeTakeoverRuntime(scratch, mode);
  const provider = createContainerSandboxProvider({ baseDir: path.join(scratch, "private-base"), binaryPath: fake.runtime });
  return { fake, provider };
}

describe.skipIf(process.platform === "win32")("CORE-TAKEOVER-NET-R1C retryable owned-network cleanup", () => {
  it.each(["session", "handle", "legacy"] as const)("TNF-01 FAULT-F1: failed network rm is retryable via %s", async (selector) => {
    const { fake, provider } = setup();
    const handle = await provider.startBrowserSession({ sessionId: `retry-${selector}`, image: IMAGE });
    const network = fakeState(fake).networks[0]!;
    changeState(fake, (state) => { state.failNetworkRm = 1; });
    const target = selector === "handle" ? handle : selector === "legacy" ? handle.containerName : handle.sessionId;
    await expect(provider.stopBrowserSession(target)).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(fakeState(fake).container).toBeNull(); expect(fakeState(fake).networks.length).toBe(1);
    await expect(provider.startBrowserSession({ sessionId: handle.sessionId, image: IMAGE })).rejects.toMatchObject({ code: "duplicate_service" });
    await provider.stopBrowserSession(target);
    expect(calls(fake, "rm", "-f").map((call) => call.argv[2])).toEqual([`#${h(handle.containerId)}`]);
    expect(calls(fake, "network", "rm").map((call) => call.argv[2])).toEqual([`#${h(network.id)}`, `#${h(network.id)}`]);
    assertEmpty(fake);
    await expect(provider.stopBrowserSession(handle.sessionId)).rejects.toMatchObject({ code: "service_not_found" });
  }, 60_000);

  it("TNF-02 FAULT-F1: refused accept plus failed network rm retains a session-keyed cleanup tombstone", async () => {
    const { fake, provider } = setup("refuse-echo"); changeState(fake, (state) => { state.failNetworkRm = 1; });
    const error = await provider.startBrowserSession({ sessionId: "refused-retry", image: IMAGE }).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: "unsafe_destroy" }); valueFree(error);
    expect(fakeState(fake).container).toBeNull(); expect(fakeState(fake).networks.length).toBe(1);
    expect(calls(fake, "port").length).toBe(0);
    await expect(provider.startBrowserSession({ sessionId: "refused-retry", image: IMAGE })).rejects.toMatchObject({ code: "duplicate_service" });
    await provider.stopBrowserSession("refused-retry"); assertEmpty(fake);
    expect(calls(fake, "network", "rm").length).toBe(2);
    await expect(provider.stopBrowserSession("refused-retry")).rejects.toMatchObject({ code: "service_not_found" });
  }, 60_000);

  it("TNF-03 FAULT-F1: nonclean create plus failed cleanup keeps the network without a container", async () => {
    const { fake, provider } = setup("create-nonclean"); changeState(fake, (state) => { state.failNetworkRm = 1; });
    await expect(provider.startBrowserSession({ sessionId: "create-retry", image: IMAGE })).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(calls(fake, "run").length).toBe(0); expect(fakeState(fake).networks.length).toBe(1);
    await provider.stopBrowserSession("create-retry"); assertEmpty(fake);
    expect(calls(fake, "network", "rm").length).toBe(2);
  }, 60_000);

  it("TNF-04 FAULT-F1: unproven container removal retains both identities and retries container before network", async () => {
    const { fake, provider } = setup("refuse-echo"); changeState(fake, (state) => { state.failContainerRm = 1; });
    const error = await provider.startBrowserSession({ sessionId: "container-retry", image: IMAGE }).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: "unsafe_destroy" }); valueFree(error);
    expect(fakeState(fake).container).not.toBeNull(); expect(calls(fake, "network", "rm").length).toBe(0);
    await provider.stopBrowserSession("container-retry"); assertEmpty(fake);
    expect(calls(fake, "rm", "-f").map((call) => call.argv[2])).toEqual([`#${h(CONTAINER_ID)}`, `#${h(CONTAINER_ID)}`]);
    const log = recordedCalls(fake);
    expect(log.findIndex((call) => call.argv[0] === "network" && call.argv[1] === "rm")).toBeGreaterThan(log.map((call) => call.argv[0]).lastIndexOf("rm"));
  }, 60_000);

  it("TNF-05 FAULT-F3: a same-name network with foreign labels is never removed, including retry", async () => {
    const { fake, provider } = setup("foreign-create");
    await expect(provider.startBrowserSession({ sessionId: "foreign-create", image: IMAGE })).rejects.toMatchObject({ code: "unsafe_destroy" });
    const before = fakeState(fake).networks;
    expect(before.length).toBe(1); expect(before[0]!.labels["omega.sandbox.provider"]).toBe("foreign-provider");
    expect(calls(fake, "network", "rm").length).toBe(0); expect(calls(fake, "run").length).toBe(0);
    await expect(provider.stopBrowserSession("foreign-create")).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(calls(fake, "network", "rm").length).toBe(0); expect(fakeState(fake).networks).toEqual(before);
  }, 60_000);

  it("TNF-06 FAULT-F3 CONTROL: nonclean create that allocated an owned network removes it and refuses", async () => {
    const { fake, provider } = setup("create-nonclean");
    await expect(provider.startBrowserSession({ sessionId: "create-nonclean", image: IMAGE })).rejects.toMatchObject({ code: "service_start_failed" });
    expect(calls(fake, "network", "create").length).toBe(1); expect(calls(fake, "network", "rm").length).toBe(1);
    expect(calls(fake, "run").length).toBe(0); assertEmpty(fake);
    await expect(provider.stopBrowserSession("create-nonclean")).rejects.toMatchObject({ code: "service_not_found" });
  }, 60_000);

  it("TNF-07 FAULT-F3 CONTROL: concurrent same-session starts give one success and one duplicate_service", async () => {
    const { fake, provider } = setup();
    const results = await Promise.allSettled([provider.startBrowserSession({ sessionId: "concurrent-start", image: IMAGE }), provider.startBrowserSession({ sessionId: "concurrent-start", image: IMAGE })]);
    expect(results.filter((result) => result.status === "fulfilled").length).toBe(1);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(failures.length).toBe(1); expect(failures[0]!.reason).toMatchObject({ code: "duplicate_service" });
    expect(calls(fake, "network", "create").length).toBe(1); expect(calls(fake, "run").length).toBe(1); expect(calls(fake, "exec").length).toBe(1);
    await provider.stopBrowserSession("concurrent-start"); assertEmpty(fake);
  }, 60_000);

  it("TNF-08 FAULT-F3 CONTROL: accepted credential followed by port failure removes container and network", async () => {
    const { fake, provider } = setup("port-fails");
    const error = await provider.startBrowserSession({ sessionId: "ports-failed", image: IMAGE }).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: "service_unreachable" }); valueFree(error);
    expect(calls(fake, "exec").length).toBe(1); expect(calls(fake, "port").length).toBeGreaterThan(0);
    expect(calls(fake, "rm", "-f").map((call) => call.argv[2])).toEqual([`#${h(CONTAINER_ID)}`]);
    expect(calls(fake, "network", "rm").length).toBe(1); assertEmpty(fake);
    await expect(provider.stopBrowserSession("ports-failed")).rejects.toMatchObject({ code: "service_not_found" });
  }, 60_000);

  it.each(["omega.sandbox", "omega.sandbox.takeover.network", "omega.sandbox.provider", "omega.sandbox.launch"])("TNF-09 FAULT-F3: stop and retry preserve a network whose %s label is foreign", async (key) => {
    const { fake, provider } = setup(); const handle = await provider.startBrowserSession({ sessionId: "foreign-stop", image: IMAGE });
    const original = fakeState(fake).networks[0]!.labels[key]!;
    changeState(fake, (state) => { state.networks[0]!.labels[key] = "foreign"; });
    await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" }); expect(fakeState(fake).container).toBeNull();
    await expect(provider.stopBrowserSession(handle.sessionId)).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(calls(fake, "network", "rm").length).toBe(0); expect(fakeState(fake).networks[0]!.labels[key]).toBe("foreign");
    changeState(fake, (state) => { state.networks[0]!.labels[key] = original; });
    await provider.stopBrowserSession(handle.sessionId); assertEmpty(fake);
  }, 60_000);

  it.each(["failNetworkInspect", "failPostRmInspect"] as const)("TNF-10 FAULT-F1: %s leaves cleanup retryable after the container is absent", async (fault) => {
    const { fake, provider } = setup(); const handle = await provider.startBrowserSession({ sessionId: `retry-${fault}`, image: IMAGE });
    changeState(fake, (state) => { state[fault] = 1; });
    await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" }); expect(fakeState(fake).container).toBeNull();
    await provider.stopBrowserSession(handle.sessionId); assertEmpty(fake); expect(calls(fake, "network", "rm").length).toBe(1);
  }, 60_000);

  it("TNF-11 CONTROL: unexpectedly absent container on first stop still refuses", async () => {
    const { fake, provider } = setup(); const handle = await provider.startBrowserSession({ sessionId: "unexpected-absence", image: IMAGE });
    changeState(fake, (state) => { state.container = null; });
    await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(calls(fake, "network", "rm").length).toBe(0); expect(fakeState(fake).networks.length).toBe(1);
  }, 60_000);

  it("TNF-12: pending cleanup rechecks a present container's ownership", async () => {
    const { fake, provider } = setup(); const handle = await provider.startBrowserSession({ sessionId: "foreign-reappearance", image: IMAGE });
    const container = fakeState(fake).container!; changeState(fake, (state) => { state.failNetworkRm = 1; });
    await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" });
    changeState(fake, (state) => { state.container = { ...container, labels: { ...container.labels, "omega.sandbox.launch": "foreign" } }; });
    const before = recordedCalls(fake).length;
    await expect(provider.stopBrowserSession(handle.sessionId)).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(recordedCalls(fake).slice(before).some((call) => call.argv[0] === "rm" || (call.argv[0] === "network" && call.argv[1] === "rm"))).toBe(false);
    expect(fakeState(fake).container?.labels["omega.sandbox.launch"]).toBe("foreign"); expect(fakeState(fake).networks.length).toBe(1);
  }, 60_000);

  it("TNF-13: a mismatched launch handle cannot consume pending cleanup", async () => {
    const { fake, provider } = setup(); const handle = await provider.startBrowserSession({ sessionId: "stale-handle", image: IMAGE });
    changeState(fake, (state) => { state.failNetworkRm = 1; });
    await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" });
    await expect(provider.stopBrowserSession({ ...handle, launchNonce: "f".repeat(64) })).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(fakeState(fake).networks.length).toBe(1); await provider.stopBrowserSession(handle); assertEmpty(fake);
  }, 60_000);
});
