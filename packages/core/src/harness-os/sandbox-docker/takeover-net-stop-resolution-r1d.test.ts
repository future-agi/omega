/** CORE-TAKEOVER-NET-R1D: exact session IDs precede legacy names across live and pending records.
 * The multi-container CLI fixture starts no containers. Accept stdin is drained, never persisted or echoed.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createContainerSandboxProvider } from "./provider.js";
import { browserContainerName } from "./service-args.js";

const IMAGE = "fake-browser:test";
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const recordedId = (value: string): string => `#${digest(value)}`;
interface FakeContainer { id: string; name: string; labels: Record<string, string>; network: string; }
interface FakeNetwork { id: string; name: string; labels: Record<string, string>; }
interface FakeState {
  containers: FakeContainer[];
  networks: FakeNetwork[];
  sequence: number;
  failContainerRmOnceId: string | null;
  failNextNetworkRm: boolean;
  refuseAccept: boolean;
}
interface FakeRuntime { runtime: string; statePath: string; callsPath: string; }
interface RecordedCall { argv: string[]; }

function fakeTakeoverRuntime(directory: string): FakeRuntime {
  const runtime = path.join(directory, "fake-takeover-multi.mjs");
  const statePath = path.join(directory, "state.json");
  const callsPath = path.join(directory, "calls.jsonl");
  const initial: FakeState = {
    containers: [], networks: [], sequence: 0, failContainerRmOnceId: null,
    failNextNetworkRm: false, refuseAccept: false
  };
  writeFileSync(statePath, JSON.stringify(initial), "utf8");
  writeFileSync(callsPath, "", "utf8");
  writeFileSync(runtime, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const statePath = ${JSON.stringify(statePath)}, callsPath = ${JSON.stringify(callsPath)};
` + String.raw`
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(statePath, "utf8"));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const redact = (value) => value.replace(/[a-f0-9]{64}/g, (part) => "#" + hash(part));
appendFileSync(callsPath, JSON.stringify({ argv: args.map(redact) }) + "\n");
const save = () => writeFileSync(statePath, JSON.stringify(state));
const fail = (message) => { process.stderr.write(message + "\n"); process.exit(1); };
const option = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const labels = () => {
  const result = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "--label") continue;
    const [key, ...rest] = args[i + 1].split("="); result[key] = rest.join("=");
  }
  return result;
};
const findContainer = (target) => state.containers.find((c) => c.id === target || c.name === target);
const findNetwork = (target) => state.networks.find((n) => n.id === target || n.name === target);
const inspection = (c) => ({
  Id: c.id, Name: "/" + c.name, Image: "sha256:" + "e".repeat(64),
  Created: "2026-01-01T00:00:00.000Z",
  State: { Running: true, StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "0001-01-01T00:00:00Z" },
  HostConfig: { NetworkMode: c.network, Memory: 2147483648, MemorySwap: 2147483648,
    NanoCpus: 0, PidsLimit: 1024, ReadonlyRootfs: false, CapDrop: null,
    SecurityOpt: ["no-new-privileges"], Tmpfs: null },
  Config: { Labels: c.labels, User: "" }, Mounts: []
});
if (args[0] === "exec") {
  if (!findContainer(args[4])) fail("Error: No such container");
  // Deliberately retain no stdin chunks, digests, raw values or environment values.
  process.stdin.on("end", () => process.exit(state.refuseAccept ? 1 : 0));
  process.stdin.resume();
} else if (args[0] === "inspect") {
  const c = findContainer(args[args.length - 1]);
  if (!c) fail("Error: No such container");
  process.stdout.write(JSON.stringify([inspection(c)]));
} else if (args[0] === "network") {
  const target = args[args.length - 1];
  if (args[1] === "create") {
    if (findNetwork(target)) fail("Error: network already exists");
    const n = { id: hash("network:" + target), name: target, labels: labels() };
    state.networks.push(n); save(); process.stdout.write(n.id + "\n");
  } else if (args[1] === "inspect") {
    const n = findNetwork(target);
    if (!n) fail("Error: network not found");
    const endpoints = Object.fromEntries(state.containers.filter((c) => c.network === n.name).map((c) => [c.id, { Name: c.name }]));
    process.stdout.write(JSON.stringify({ Id: n.id, Name: n.name, Labels: n.labels,
      Driver: "bridge", Internal: false, Containers: endpoints }));
  } else if (args[1] === "rm") {
    if (state.failNextNetworkRm) {
      state.failNextNetworkRm = false; save(); fail("Error: network rm refused");
    }
    const n = findNetwork(target);
    if (!n) fail("Error: network not found");
    if (state.containers.some((c) => c.network === n.name)) fail("Error: network has active endpoints");
    state.networks = state.networks.filter((candidate) => candidate !== n); save();
    process.stdout.write(n.name + "\n");
  } else process.exit(42);
} else if (args[0] === "run") {
  const name = option("--name"), network = option("--network");
  if (findContainer(name)) fail("Error: container name already exists");
  if (!findNetwork(network)) fail("Error: network not found");
  const id = hash("container:" + name + ":" + (++state.sequence));
  state.containers.push({ id, name, network, labels: labels() }); save();
  const cidfile = option("--cidfile"); if (cidfile) writeFileSync(cidfile, id + "\n", { mode: 0o600 });
  process.stdout.write(id + "\n");
} else if (args[0] === "rm" && args[1] === "-f") {
  if (state.failContainerRmOnceId === args[2]) {
    state.failContainerRmOnceId = null; save(); fail("Error: container rm refused");
  }
  const c = findContainer(args[2]); if (!c) fail("Error: No such container");
  state.containers = state.containers.filter((candidate) => candidate !== c); save();
} else if (args[0] === "port") {
  if (!findContainer(args[1])) fail("Error: No such container");
  process.stdout.write("127.0.0.1:" + (Number(args[2]) + 10000) + "\n");
} else if (args[0] === "ps") {
  const filters = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) filters.push(args[i + 1].slice(6));
  }
  const matches = state.containers.filter((c) => filters.every((filter) => {
    const [key, ...rest] = filter.split("="); return c.labels[key] === rest.join("=");
  }));
  for (const c of matches) process.stdout.write(c.id + "\n");
} else process.exit(42);
`, "utf8");
  chmodSync(runtime, 0o755);
  return { runtime, statePath, callsPath };
}

function fakeState(fake: FakeRuntime): FakeState {
  return JSON.parse(readFileSync(fake.statePath, "utf8")) as FakeState;
}
function changeState(fake: FakeRuntime, update: (state: FakeState) => void): void {
  const state = fakeState(fake); update(state); writeFileSync(fake.statePath, JSON.stringify(state), "utf8");
}
function recordedCalls(fake: FakeRuntime): RecordedCall[] {
  return readFileSync(fake.callsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as RecordedCall);
}
function removalTargets(log: readonly RecordedCall[], network = false): string[] {
  return log.filter((call) => network ? call.argv[0] === "network" && call.argv[1] === "rm"
    : call.argv[0] === "rm" && call.argv[1] === "-f").map((call) => call.argv[2]!);
}
function networkFor(fake: FakeRuntime, containerId: string): FakeNetwork {
  const state = fakeState(fake);
  const container = state.containers.find((candidate) => candidate.id === containerId);
  expect(container).toBeDefined();
  const network = state.networks.find((candidate) => candidate.name === container!.network);
  expect(network).toBeDefined(); return network!;
}
function assertEmpty(fake: FakeRuntime): void {
  expect(fakeState(fake).containers).toEqual([]); expect(fakeState(fake).networks).toEqual([]);
}
const scratches: string[] = [];
afterEach(async () => { for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true }); });
function setup() {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-takeover-resolution-r1d-")));
  scratches.push(scratch);
  const fake = fakeTakeoverRuntime(scratch);
  const provider = createContainerSandboxProvider({ baseDir: path.join(scratch, "private-base"), binaryPath: fake.runtime });
  return { fake, provider };
}

/** A hashed Docker name also has a valid literal session-ID preimage; no hash collision or private-map injection. */
async function aliasCollision(firstHasHandle: boolean) {
  const { fake, provider } = setup();
  const firstSessionId = "ambiguous /";
  const sharedName = browserContainerName(firstSessionId);
  const secondSessionId = sharedName.slice("omega-bt-".length);
  expect(secondSessionId).not.toBe(firstSessionId);
  expect(browserContainerName(secondSessionId)).toBe(sharedName);
  if (firstHasHandle) {
    const first = await provider.startBrowserSession({ sessionId: firstSessionId, image: IMAGE });
    changeState(fake, (state) => { state.failNextNetworkRm = true; });
    await expect(provider.stopBrowserSession(first)).rejects.toMatchObject({ code: "unsafe_destroy" });
  } else {
    changeState(fake, (state) => { state.refuseAccept = true; state.failNextNetworkRm = true; });
    await expect(provider.startBrowserSession({ sessionId: firstSessionId, image: IMAGE }))
      .rejects.toMatchObject({ code: "unsafe_destroy" });
    changeState(fake, (state) => { state.refuseAccept = false; });
  }
  expect(fakeState(fake).containers).toEqual([]);
  expect(fakeState(fake).networks).toHaveLength(1);
  const firstNetwork = fakeState(fake).networks[0]!;
  const second = await provider.startBrowserSession({ sessionId: secondSessionId, image: IMAGE });
  expect(second.containerName).toBe(sharedName);
  expect(fakeState(fake).networks).toHaveLength(2);
  return { fake, provider, firstSessionId, firstNetwork, sharedName, second };
}

describe.skipIf(process.platform === "win32")("CORE-TAKEOVER-NET-R1D stop selector resolution", () => {
  it.each(["exact", "trimmed"] as const)("TND-01 %s: live exact ID wins over another session's pending legacy name", async (selector) => {
    const { fake, provider } = setup();
    const alpha = await provider.startBrowserSession({ sessionId: "alpha", image: IMAGE });
    changeState(fake, (state) => { state.failContainerRmOnceId = alpha.containerId; });
    await expect(provider.stopBrowserSession(alpha.sessionId)).rejects.toMatchObject({ code: "unsafe_destroy" });
    const alphaContainer = fakeState(fake).containers[0]!;
    const alphaNetwork = networkFor(fake, alpha.containerId);
    const live = await provider.startBrowserSession({ sessionId: alpha.containerName, image: IMAGE });
    expect(live.sessionId).toBe("omega-bt-alpha");
    expect(live.containerName).toBe("omega-bt-omega-bt-alpha");
    expect(live.containerId).not.toBe(alpha.containerId);
    expect(fakeState(fake).containers).toHaveLength(2);
    const liveNetwork = networkFor(fake, live.containerId);
    const before = recordedCalls(fake).length;
    await provider.stopBrowserSession(selector === "exact" ? live.sessionId : `  ${live.sessionId}  `);
    const stopCalls = recordedCalls(fake).slice(before);
    expect(removalTargets(stopCalls)).toEqual([recordedId(live.containerId)]);
    expect(removalTargets(stopCalls, true)).toEqual([recordedId(liveNetwork.id)]);
    expect(fakeState(fake).containers).toEqual([alphaContainer]);
    expect(fakeState(fake).networks).toEqual([alphaNetwork]);
    await expect(provider.startBrowserSession({ sessionId: alpha.sessionId, image: IMAGE }))
      .rejects.toMatchObject({ code: "duplicate_service" });
    await provider.stopBrowserSession(alpha.sessionId); assertEmpty(fake);
  }, 60_000);

  it("TND-02: exact pending ID wins over a different live legacy match", async () => {
    const { fake, provider } = setup();
    const alpha = await provider.startBrowserSession({ sessionId: "alpha", image: IMAGE });
    const alphaContainer = fakeState(fake).containers[0]!;
    const alphaNetwork = networkFor(fake, alpha.containerId);
    const pending = await provider.startBrowserSession({ sessionId: alpha.containerName, image: IMAGE });
    const pendingNetwork = networkFor(fake, pending.containerId);
    changeState(fake, (state) => { state.failContainerRmOnceId = pending.containerId; });
    await expect(provider.stopBrowserSession(pending)).rejects.toMatchObject({ code: "unsafe_destroy" });
    const before = recordedCalls(fake).length;
    await provider.stopBrowserSession(pending.sessionId);
    const stopCalls = recordedCalls(fake).slice(before);
    expect(removalTargets(stopCalls)).toEqual([recordedId(pending.containerId)]);
    expect(removalTargets(stopCalls, true)).toEqual([recordedId(pendingNetwork.id)]);
    expect(fakeState(fake).containers).toEqual([alphaContainer]);
    expect(fakeState(fake).networks).toEqual([alphaNetwork]);
    await provider.stopBrowserSession(alpha.sessionId); assertEmpty(fake);
  }, 60_000);

  it.each(["active", "container-pending", "network-pending", "start-pending"] as const)(
    "TND-03 %s: unique legacy name still resolves, including one launch in both maps", async (mode) => {
      const { fake, provider } = setup();
      const sessionId = `legacy-${mode}`;
      if (mode === "start-pending") {
        changeState(fake, (state) => { state.refuseAccept = true; state.failNextNetworkRm = true; });
        await expect(provider.startBrowserSession({ sessionId, image: IMAGE })).rejects.toMatchObject({ code: "unsafe_destroy" });
      } else {
        const handle = await provider.startBrowserSession({ sessionId, image: IMAGE });
        if (mode !== "active") {
          changeState(fake, (state) => {
            if (mode === "container-pending") state.failContainerRmOnceId = handle.containerId;
            else state.failNextNetworkRm = true;
          });
          await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" });
        }
      }
      expect(fakeState(fake).networks).toHaveLength(1);
      await provider.stopBrowserSession(browserContainerName(sessionId)); assertEmpty(fake);
      await expect(provider.stopBrowserSession(sessionId)).rejects.toMatchObject({ code: "service_not_found" });
    }, 60_000
  );

  it.each(["ready-handle", "refused-start", "both-pending"] as const)(
    "TND-04 %s: ambiguous legacy name is refused without consuming either session", async (mode) => {
      const { fake, provider, firstSessionId, sharedName, second } = await aliasCollision(mode !== "refused-start");
      if (mode === "both-pending") {
        changeState(fake, (state) => { state.failNextNetworkRm = true; });
        await expect(provider.stopBrowserSession(second)).rejects.toMatchObject({ code: "unsafe_destroy" });
      }
      const before = recordedCalls(fake).length;
      const state = fakeState(fake);
      await expect(provider.stopBrowserSession(sharedName)).rejects.toThrow();
      expect(recordedCalls(fake).slice(before)).toEqual([]);
      expect(fakeState(fake)).toEqual(state);
      await provider.stopBrowserSession(firstSessionId);
      await provider.stopBrowserSession(second.sessionId); assertEmpty(fake);
    }, 60_000
  );

  it("TND-05: explicit handle remains usable when its legacy name is ambiguous", async () => {
    const { fake, provider, firstSessionId, firstNetwork, second } = await aliasCollision(true);
    const secondNetwork = networkFor(fake, second.containerId);
    const before = recordedCalls(fake).length;
    await provider.stopBrowserSession(second);
    const stopCalls = recordedCalls(fake).slice(before);
    expect(removalTargets(stopCalls)).toEqual([recordedId(second.containerId)]);
    expect(removalTargets(stopCalls, true)).toEqual([recordedId(secondNetwork.id)]);
    expect(fakeState(fake).containers).toEqual([]);
    expect(fakeState(fake).networks).toEqual([firstNetwork]);
    await provider.stopBrowserSession(firstSessionId); assertEmpty(fake);
  }, 60_000);

  it("TND-06: exact live ID still precedes a different live legacy name", async () => {
    const { fake, provider } = setup();
    const alpha = await provider.startBrowserSession({ sessionId: "alpha", image: IMAGE });
    const alphaContainer = fakeState(fake).containers[0]!;
    const alphaNetwork = networkFor(fake, alpha.containerId);
    const live = await provider.startBrowserSession({ sessionId: alpha.containerName, image: IMAGE });
    const before = recordedCalls(fake).length;
    await provider.stopBrowserSession(live.sessionId);
    expect(removalTargets(recordedCalls(fake).slice(before))).toEqual([recordedId(live.containerId)]);
    expect(fakeState(fake).containers).toEqual([alphaContainer]);
    expect(fakeState(fake).networks).toEqual([alphaNetwork]);
    await provider.stopBrowserSession(alpha.sessionId); assertEmpty(fake);
  }, 60_000);
});
