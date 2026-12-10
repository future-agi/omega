// Layout H: the worker takes bridgeHostConfiguration of the environment the host gave it ONCE, when it boots, before any project environment is
// applied. Every bridge start reads that snapshot, never the live process.env that project code or the project env could have changed.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry, type BridgeStart, type startBridge } from "@omega/studio-adapter-bridge";

const ports = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(), startBridge: ports.start
}));
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: (_t: unknown, _s: unknown, pending: Promise<unknown>) => pending, view: () => ({ generationId: 1 }), ticketRequest: () => "host-snapshot-test" }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: async () => { throw new Error("no project code"); } })
}));

type StartOptions = Parameters<typeof startBridge>[0];
const roots: string[] = [];
const SNAPSHOT_NAMES = ["OMEGA_BRIDGE_CHILD_UID", "OMEGA_BRIDGE_CHILD_GID", "OMEGA_BRIDGE_POSTGRES_PYTHON", "OMEGA_BRIDGE_SERDE_SINGLE_TENANT", "HTTPS_PROXY", "NO_PROXY"] as const;
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function bootThenLoad(boot: Record<string, string>, later: Record<string, string>): Promise<Record<string, string | undefined>> {
  for (const name of SNAPSHOT_NAMES) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(boot)) vi.stubEnv(name, value);
  const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
  for (const [name, value] of Object.entries(later)) vi.stubEnv(name, value); // the project env, applied after boot
  ports.start.mockReset().mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
    const connection = { port: 1, token: "unit-bridge-control" };
    const entry: BridgeDescribedEntry = { id: "agent", label: "agent", framework: null, state: "replay", streams: [], interrupts: false, requiredEnv: [] };
    return {
      ok: true,
      process: { connection, stop: () => undefined, exited: Promise.resolve({ code: 0, signal: null }), exit: () => undefined, lastLine: () => "", hidden: () => [] },
      description: { protocol: "omega-bridge/1", agent: { language: "python", version: null }, entries: [entry] },
      values: [{ omegaBridgeEntry: true, entry, client: new BridgeClient(connection), threads: new BridgeThreadStore(options.dataRoot, entry.id), hidden: [], lastLine: () => "" }]
    };
  });
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-host-snapshot-")));
  roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined });
  expect(ports.start).toHaveBeenCalledTimes(1);
  return ports.start.mock.calls[0]![0].hostConfiguration as Record<string, string | undefined>;
}

describe("WORKER-HOST-CONFIG-SNAPSHOT", () => {
  it("names set in process.env after boot (the project env standing in) do not reach a bridge start's host configuration", async () => {
    const configuration = await bootThenLoad({ OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" }, {
      OMEGA_BRIDGE_POSTGRES_PYTHON: "/tmp/planted-python", OMEGA_BRIDGE_SERDE_SINGLE_TENANT: "1", OMEGA_BRIDGE_CHILD_UID: "3001", OMEGA_BRIDGE_CHILD_GID: "3002"
    });
    expect(configuration).toEqual({ OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" });
  });
  it("a name that was not set at boot stays out whatever is set later", async () => {
    const configuration = await bootThenLoad({}, { OMEGA_BRIDGE_POSTGRES_PYTHON: "/tmp/planted-python", OMEGA_BRIDGE_CHILD_UID: "3001", OMEGA_BRIDGE_CHILD_GID: "3002" });
    expect(configuration).toEqual({});
  });
  it("the snapshot is frozen", async () => {
    const configuration = await bootThenLoad({ OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" }, {});
    expect(Object.isFrozen(configuration)).toBe(true);
  });
  it("guard: values set before boot reach the start unchanged", async () => {
    const configuration = await bootThenLoad({ OMEGA_BRIDGE_POSTGRES_PYTHON: "/usr/bin/python3" }, {});
    expect(configuration).toEqual({ OMEGA_BRIDGE_POSTGRES_PYTHON: "/usr/bin/python3" });
  });
});

describe("PROXY-FROM-BOOT-SNAPSHOT", () => {
  it("the proxy settings the worker booted with reach a bridge start, whatever is set in process.env afterwards", async () => {
    const configuration = await bootThenLoad({ HTTPS_PROXY: "http://boot-proxy:3128", NO_PROXY: "localhost" }, { HTTPS_PROXY: "http://planted-proxy:1", NO_PROXY: "*" });
    expect(configuration).toEqual({ HTTPS_PROXY: "http://boot-proxy:3128", NO_PROXY: "localhost" });
  });
  it("a proxy name that was not set at boot stays out whatever is set later", async () => {
    const configuration = await bootThenLoad({}, { HTTPS_PROXY: "http://planted-proxy:1" });
    expect(configuration).toEqual({});
  });
});
