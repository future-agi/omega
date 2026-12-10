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
  failNetworkRm: number; failNetworkInspect: number; failPostRmInspect: number; failContainerRm: number; failContainerRmAfterDelete: number;
  postRmTarget: string | null;
}

/** A container runtime CLI that records each call and answers as Docker would; it starts nothing. */
function fakeTakeoverRuntime(directory: string, mode: FakeMode): FakeRuntime {
  const runtime = path.join(directory, "fake-takeover-runtime.mjs");
  const statePath = path.join(directory, "fake-takeover-state.json");
  const callsPath = path.join(directory, "fake-takeover-calls.jsonl");
  writeFileSync(statePath, JSON.stringify({ container: null, networks: [], failNetworkRm: 0, failNetworkInspect: 0, failPostRmInspect: 0, failContainerRm: 0, failContainerRmAfterDelete: 0, postRmTarget: null }), "utf8");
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
    "    if (state.container && (args[2] === state.container.id || args[2] === state.container.name)) { const nonclean = state.failContainerRmAfterDelete > 0; if (nonclean) state.failContainerRmAfterDelete -= 1; state.container = null; save(); process.exit(nonclean ? 1 : 0); }",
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
const scratches: string[] = [];
afterEach(async () => { for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true }); });
function setup(mode: FakeMode = "accept") {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-takeover-retry-r1c-"))); scratches.push(scratch);
  const fake = fakeTakeoverRuntime(scratch, mode);
  const provider = createContainerSandboxProvider({ baseDir: path.join(scratch, "private-base"), binaryPath: fake.runtime });
  return { fake, provider };
}

describe.skipIf(process.platform === "win32")("CORE-TAKEOVER-NET-R1C verified-container removal retry", () => {
  it.each(["failContainerRm", "failContainerRmAfterDelete"] as const)(
    "TNF-14 FAULT-F1: %s during first stop retains cleanup authority only after ownership proof", async (fault) => {
      const { fake, provider } = setup();
      const handle = await provider.startBrowserSession({ sessionId: `stop-${fault}`, image: IMAGE });
      changeState(fake, (state) => { state[fault] = 1; });
      await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" });
      expect(fakeState(fake).container === null).toBe(fault === "failContainerRmAfterDelete");
      expect(fakeState(fake).networks.length).toBe(1);
      expect(calls(fake, "network", "rm").length).toBe(0);
      await provider.stopBrowserSession(handle.sessionId);
      assertEmpty(fake);
      expect(calls(fake, "rm", "-f").map((call) => call.argv[2])).toEqual(
        Array.from({ length: fault === "failContainerRm" ? 2 : 1 }, () => `#${h(handle.containerId)}`)
      );
      expect(calls(fake, "network", "rm").length).toBe(1);
      await expect(provider.stopBrowserSession(handle.sessionId)).rejects.toMatchObject({ code: "service_not_found" });
    }, 60_000
  );
});
