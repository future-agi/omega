// Guards around the boot environment: production captures its launch environment once, and the test-only seam is not reachable from production code.
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry, type BridgeStart, type startBridge } from "@omega/studio-adapter-bridge";

const capture = vi.hoisted(() => ({ calls: vi.fn(), start: vi.fn() }));
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(), startBridge: capture.start
}));
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: (_t: unknown, _s: unknown, pending: Promise<unknown>) => pending, view: () => ({ generationId: 1 }), ticketRequest: () => "boot-guard-test" }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: async () => { throw new Error("no project code"); } })
}));
vi.mock("./host-launch-environment.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./host-launch-environment.js")>();
  return { ...original, captureHostLaunchEnvironment: vi.fn((...args: Parameters<typeof original.captureHostLaunchEnvironment>) => { capture.calls(); return original.captureHostLaunchEnvironment(...args); }) };
});

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = path.resolve(SRC, "..", "..");
const SEAM = "createProtectedProjectLoaderForTest";
/** A folder (not a link) whose real path is inside the repo's packages/: no walk leaves it. */
function insidePackages(dir: string): boolean {
  const real = realpathSync(dir);
  const relative = path.relative(realpathSync(PACKAGES), real);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative) && statSync(real).isDirectory();
}
function walk(dir: string): string[] {
  if (!insidePackages(dir)) throw new Error(`refusing to walk outside packages/: ${dir}`);
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink() || entry.name === "node_modules") return [];
    return entry.isDirectory() ? walk(full) : [full];
  });
}
/** A quoted module specifier (an import, require or dynamic import) that names the loader; a prose comment that mentions the file is not one. */
const LOADER_SPECIFIER = /["'`][^"'`\n]*protected-project-loader[^"'`\n]*["'`]/;
const isProductionSource = (file: string): boolean => /\.(ts|tsx|mts)$/.test(file) && !/\.test\.tsx?$/.test(file);
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); capture.calls.mockReset(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
type StartOptions = Parameters<typeof startBridge>[0];

async function startWith(create: () => { load: (ticket: never, source: never, options: never) => Promise<unknown> }, discover: (root: string) => unknown): Promise<StartOptions> {
  capture.start.mockReset().mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
    const connection = { port: 1, token: "unit-bridge-control" };
    const entry: BridgeDescribedEntry = { id: "agent", label: "agent", framework: null, state: "replay", streams: [], interrupts: false, requiredEnv: [] };
    return {
      ok: true,
      process: { connection, stop: () => undefined, exited: Promise.resolve({ code: 0, signal: null }), exit: () => undefined, lastLine: () => "", hidden: () => [] },
      description: { protocol: "omega-bridge/1", agent: { language: "python", version: null }, entries: [entry] },
      values: [{ omegaBridgeEntry: true, entry, client: new BridgeClient(connection), threads: new BridgeThreadStore(options.dataRoot, entry.id), hidden: [], lastLine: () => "" }]
    };
  });
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-boot-guard-")));
  roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  await create().load({} as never, discover(root) as never, { beforeImport: async () => undefined } as never);
  expect(capture.start).toHaveBeenCalledTimes(1);
  return capture.start.mock.calls[0]![0] as StartOptions;
}

describe("RSI-BOOT-DEFAULT-CAPTURED-ONCE", () => {
  it("the launch environment is captured once at load, and every production loader's start sees the boot values", async () => {
    vi.resetModules();
    vi.stubEnv("OMEGA_DEPLOY_NAME", "boot-deploy");
    vi.stubEnv("OMEGA_BRIDGE_CHILD_UID", "2001");
    vi.stubEnv("OMEGA_BRIDGE_CHILD_GID", "2002");
    const module = await import("./protected-project-loader.js");
    const { discoverStudioProject } = await import("../project/manifest.js");
    expect(capture.calls).toHaveBeenCalledTimes(1);
    vi.stubEnv("OMEGA_DEPLOY_NAME", "changed-after-boot");
    vi.stubEnv("OMEGA_BRIDGE_CHILD_UID", "3001");
    vi.stubEnv("OMEGA_BRIDGE_CHILD_GID", "3002");
    const starts: StartOptions[] = [];
    for (let index = 0; index < 3; index += 1) starts.push(await startWith(() => module.createProtectedProjectLoader({} as never), discoverStudioProject));
    expect(capture.calls).toHaveBeenCalledTimes(1);
    for (const options of starts) {
      expect(options.hostConfiguration).toMatchObject({ OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" });
      expect(options.dataRoot).toBe("/data/bridge");
      expect(options.relayEnvironment).toMatchObject({ OMEGA_DEPLOY_NAME: "boot-deploy", OMEGA_BRIDGE_CHILD_UID: "2001" });
    }
    const seam = (module as unknown as { createProtectedProjectLoaderForTest?: (c: never, env: Record<string, string | undefined>) => ReturnType<typeof module.createProtectedProjectLoader> }).createProtectedProjectLoaderForTest;
    if (seam !== undefined) {
      await startWith(() => seam({} as never, { ...process.env, OMEGA_DEPLOY_NAME: "other", OMEGA_BRIDGE_CHILD_UID: undefined, OMEGA_BRIDGE_CHILD_GID: undefined }), discoverStudioProject);
      expect(capture.calls).toHaveBeenCalledTimes(1);
    }
  }, 60_000);
});

describe("RSI-BOOT-SEAM-NOT-IN-PRODUCTION", () => {
  it("no production file names the seam, and neither index.ts nor testing.ts exports it", () => {
    const offenders = walk(SRC).filter((file) => isProductionSource(file) && !file.endsWith(path.join("boundary", "protected-project-loader.ts")))
      .filter((file) => readFileSync(file, "utf8").includes(SEAM));
    expect(offenders).toEqual([]);
    for (const name of ["index.ts", "testing.ts"]) expect(readFileSync(path.join(SRC, name), "utf8")).not.toContain("createProtectedProjectLoaderForTest");
  });
  it("no other workspace package's production source names the seam or reaches studio's protected-project-loader by a relative or deep path", () => {
    const others = readdirSync(PACKAGES, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "studio")
      .map((entry) => path.join(PACKAGES, entry.name, "src"))
      .filter((dir) => existsSync(dir) && insidePackages(dir));
    expect(others.length).toBeGreaterThan(10);
    const files = others.flatMap(walk).filter(isProductionSource);
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter((file) => { const text = readFileSync(file, "utf8"); return text.includes(SEAM) || LOADER_SPECIFIER.test(text); });
    expect(offenders.map((file) => path.relative(PACKAGES, file))).toEqual([]);
  });
});
