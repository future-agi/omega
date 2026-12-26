// The protected project loader computes its boot constants in one bootEnvironment(env). A test-only seam recomputes them from a given
// environment so the boundary tests do not re-import the loader to vary what the worker booted with.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry, type BridgeStart, type startBridge } from "@omega/studio-adapter-bridge";
import * as loaderModule from "./protected-project-loader.js";
import { discoverStudioProject } from "../project/manifest.js";

const ports = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(), startBridge: ports.start
}));
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: (_t: unknown, _s: unknown, pending: Promise<unknown>) => pending, view: () => ({ generationId: 1 }), ticketRequest: () => "boot-environment-test" }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: async () => { throw new Error("no project code"); } })
}));

type StartOptions = Parameters<typeof startBridge>[0];
type Env = Record<string, string | undefined>;
type Seam = (capability: never, env: Env) => ReturnType<typeof loaderModule.createProtectedProjectLoader>;
const seam = (): Seam | undefined => (loaderModule as unknown as { createProtectedProjectLoaderForTest?: Seam }).createProtectedProjectLoaderForTest;
const NAME = "SYNTHETIC_BOOT_NAME";
const roots: string[] = [];
let printed: string[] = [];
beforeEach(() => {
  printed = [];
  for (const pipe of [process.stdout, process.stderr]) vi.spyOn(pipe, "write").mockImplementation(((text: string | Uint8Array) => { printed.push(String(text)); return true; }) as never);
  vi.stubEnv(NAME, "server-value");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(): ReturnType<typeof discoverStudioProject> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-boot-environment-")));
  roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: ["python3", "agent.py"], env: [NAME] } }));
  return discoverStudioProject(root);
}
function mockStart(emit?: string): void {
  ports.start.mockReset().mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
    const connection = { port: 1, token: "unit-bridge-control" };
    const entry: BridgeDescribedEntry = { id: "agent", label: "agent", framework: null, state: "replay", streams: [], interrupts: false, requiredEnv: [] };
    if (emit !== undefined) { options.output?.(emit, "stdout"); options.outputClosed?.(); }
    return {
      ok: true,
      process: { connection, stop: () => undefined, exited: Promise.resolve({ code: 0, signal: null }), exit: () => undefined, lastLine: () => "", hidden: () => [] },
      description: { protocol: "omega-bridge/1", agent: { language: "python", version: null }, entries: [entry] },
      values: [{ omegaBridgeEntry: true, entry, client: new BridgeClient(connection), threads: new BridgeThreadStore(options.dataRoot, entry.id), hidden: [], lastLine: () => "" }]
    };
  });
}
async function started(make: () => ReturnType<typeof loaderModule.createProtectedProjectLoader>, emit?: string): Promise<{ options: StartOptions; printed: string }> {
  mockStart(emit);
  printed = [];
  await make().load({} as never, project(), { beforeImport: async () => undefined });
  expect(ports.start).toHaveBeenCalledTimes(1);
  return { options: ports.start.mock.calls[0]![0] as StartOptions, printed: printed.join("") };
}
const base: Env = { ...process.env, OMEGA_BRIDGE_ENV_PASSTHROUGH: undefined, OMEGA_BRIDGE_CHILD_UID: undefined, OMEGA_BRIDGE_CHILD_GID: undefined, OMEGA_DEPLOY_NAME: undefined, HTTPS_PROXY: undefined };
const envA = (): Env => ({ ...base, [NAME]: "server-value", OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002", HTTPS_PROXY: "http://user:alpha-secret@proxy-a:3128", OMEGA_DEPLOY_NAME: "", OMEGA_BRIDGE_ENV_PASSTHROUGH: NAME });
const envB = (): Env => ({ ...base, [NAME]: "server-value", OMEGA_BRIDGE_CHILD_UID: "3001", OMEGA_BRIDGE_CHILD_GID: "3002", HTTPS_PROXY: "http://user:beta-secret@proxy-b:3128", OMEGA_DEPLOY_NAME: "bridge-b", OMEGA_BRIDGE_ENV_PASSTHROUGH: "OTHER_NAME" });
const viaSeam = (env: Env) => () => { expect(seam()).toBeTypeOf("function"); return seam()!({} as never, env); };

describe("RSI-BOOT-SEAM-RECOMPUTES-FROM-GIVEN-ENV", () => {
  it("each seam loader's bridge start gets its own host configuration, data root, relay environment, passthrough and proxy redaction", async () => {
    expect(seam()).toBeTypeOf("function");
    const a = await started(viaSeam(envA()), "echo alpha-secret\n");
    const b = await started(viaSeam(envB()), "echo beta-secret alpha-secret\n");
    expect(a.options.hostConfiguration).toMatchObject({ OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002", HTTPS_PROXY: "http://user:alpha-secret@proxy-a:3128" });
    expect(b.options.hostConfiguration).toMatchObject({ OMEGA_BRIDGE_CHILD_UID: "3001", OMEGA_BRIDGE_CHILD_GID: "3002", HTTPS_PROXY: "http://user:beta-secret@proxy-b:3128" });
    expect(a.options.dataRoot).not.toBe(b.options.dataRoot);
    expect(b.options.dataRoot).toBe("/data/bridge");
    expect(a.options.dataRoot).toMatch(/[\\/]\.omega[\\/]bridge$/);
    expect(a.options.relayEnvironment).toMatchObject({ OMEGA_BRIDGE_CHILD_UID: "2001", HTTPS_PROXY: "http://user:alpha-secret@proxy-a:3128" });
    expect(b.options.relayEnvironment).toMatchObject({ OMEGA_BRIDGE_CHILD_UID: "3001", HTTPS_PROXY: "http://user:beta-secret@proxy-b:3128" });
    expect(a.options.environment[NAME]).toBe("server-value");
    expect(Object.hasOwn(b.options.environment, NAME)).toBe(false);
    expect(a.printed).not.toContain("alpha-secret");
    expect(a.printed).toContain("echo");
    expect(b.printed).not.toContain("beta-secret");
  });
  it("a half-set child id pair throws from the seam as it does at module load", () => {
    expect(seam()).toBeTypeOf("function");
    expect(() => seam()!({} as never, { ...base, OMEGA_BRIDGE_CHILD_UID: "2001" })).toThrow();
  });
});

describe("RSI-BOOT-SEAM-LEAVES-DEFAULT-UNCHANGED", () => {
  it("after seam loaders over other envs, the production loader still passes the module-load values", async () => {
    expect(seam()).toBeTypeOf("function");
    const before = await started(() => loaderModule.createProtectedProjectLoader({} as never));
    await started(viaSeam(envA()));
    await started(viaSeam(envB()));
    const after = await started(() => loaderModule.createProtectedProjectLoader({} as never));
    expect(after.options.hostConfiguration).toEqual(before.options.hostConfiguration);
    expect(after.options.relayEnvironment).toBe(before.options.relayEnvironment);
    expect(path.relative(after.options.root, after.options.dataRoot)).toBe(path.relative(before.options.root, before.options.dataRoot));
    expect(after.options.dataRoot).toMatch(/[\\/]\.omega[\\/]bridge$/);
    expect(after.options.hostConfiguration).not.toHaveProperty("HTTPS_PROXY", "http://user:alpha-secret@proxy-a:3128");
  });
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SWITCHED = [
  "protected-project-loader-env-limit.test.ts", "protected-project-loader-gateway.test.ts", "protected-project-loader-langgraph-env.test.ts",
  "protected-project-loader-node-activation.test.ts", "protected-project-loader-python-activation.test.ts", "protected-project-loader-host-snapshot.test.ts",
  "serde-single-tenant-host-snapshot.test.ts"
];
describe("RSI-BOUNDARY-TESTS-NO-RESET-MODULES", () => {
  it.each(SWITCHED)("%s varies the boot environment through the seam, not by resetting modules", (file) => {
    const text = readFileSync(path.join(HERE, file), "utf8");
    expect(text).not.toContain("vi.resetModules(");
    expect(text).toContain("createProtectedProjectLoaderForTest");
  });
});
