import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioDevArgs } from "./dev-command.js";

const m = vi.hoisted(() => ({ start: vi.fn(), ignored: vi.fn(), stale: vi.fn() }));
vi.mock("@omega/studio", async (original) => ({
  ...await original<typeof import("@omega/studio")>(),
  StudioWorkerHost: { start: m.start }
}));
vi.mock("./dev-key.js", () => ({ ensureOmegaIgnored: m.ignored, projectStudioKey: vi.fn() }));
vi.mock("./dev-open.js", () => ({ removeStaleStudioOpenPage: m.stale }));
import { startStudioDev } from "./dev-start.js";

const dirs: string[] = [];
const oldNode = "22.17.1";
const floorMessage = "Studio TypeScript entries require Node 22.18.0 or later; found Node 22.17.1. Upgrade Node or use a JS build step.";
const workerReached = new Error("test stopped at worker startup");
const previousExitCode = process.exitCode;

function project(modules: readonly string[], tsx = false): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-dev-node-floor-"));
  dirs.push(root);
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", ...(tsx ? { devDependencies: { tsx: "4.22.3" } } : {}) }));
  const entries = modules.map((module, index) => {
    mkdirSync(path.dirname(path.join(root, module)), { recursive: true });
    // Preflight must never execute entry code, even on a supported version.
    writeFileSync(path.join(root, module), 'throw new Error("preflight executed entry code");\n');
    return { id: `entry-${index}`, kind: "workflow", module, export: "workflow" };
  });
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries }));
  return root;
}

function args(root: string): StudioDevArgs {
  return {
    projectPath: root, host: "127.0.0.1", port: 0, open: false, newKey: false,
    storePath: path.join(root, ".omega", "studio.sqlite"), legacyStorePath: path.join(root, ".omega", "legacy.json"),
    disabledRouteGroups: [], allowOrigins: [], reload: "off", contentLane: "off"
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.start.mockRejectedValue(workerReached);
  m.ignored.mockReturnValue("kept-covers-all");
});
afterEach(() => {
  process.exitCode = previousExitCode;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("omega dev TypeScript Node floor", () => {
  it.each([false, true])("refuses a TypeScript manifest before any startup work (tsx declared: %s)", async (tsx) => {
    const root = project(["./entry.ts"], tsx);
    await expect(startStudioDev(args(root), { nodeVersion: oldNode })).rejects.toThrow(floorMessage);
    expect(m.start).not.toHaveBeenCalled();
    expect(m.ignored).not.toHaveBeenCalled();
    expect(m.stale).not.toHaveBeenCalled();
    expect(existsSync(path.join(root, ".omega"))).toBe(false);
  });

  it("checks mixed entries and an explicitly named manifest", async () => {
    const root = project(["./entry.mjs", "./nested/entry.mts"]);
    await expect(startStudioDev({ ...args(root), projectPath: path.join(root, "omega.studio.json") }, { nodeVersion: oldNode })).rejects.toThrow(floorMessage);
    expect(m.start).not.toHaveBeenCalled();
  });

  it.each(["ts", "mts", "cts", "tsx"])("checks --workflow entries with extension %s", async (extension) => {
    const root = project([`./entry.${extension}`]);
    await expect(startStudioDev({ ...args(root), workflowPath: path.join(root, `entry.${extension}`) }, { nodeVersion: oldNode })).rejects.toThrow(floorMessage);
    expect(m.start).not.toHaveBeenCalled();
    expect(m.ignored).not.toHaveBeenCalled();
  });

  it.each([false, true])("leaves JS-only projects unaffected below the TypeScript floor (tsx declared: %s)", async (tsx) => {
    const root = project(["./entry.js", "./other.mjs"], tsx);
    await expect(startStudioDev(args(root), { nodeVersion: oldNode })).rejects.toBe(workerReached);
    expect(m.start).toHaveBeenCalledOnce();
  });

  it("leaves a JavaScript --workflow and an empty project unaffected below the floor", async () => {
    const root = project(["./entry.mjs"]);
    await expect(startStudioDev({ ...args(root), workflowPath: path.join(root, "entry.mjs") }, { nodeVersion: oldNode })).rejects.toBe(workerReached);
    const empty = project([]);
    await expect(startStudioDev(args(empty), { nodeVersion: oldNode })).rejects.toBe(workerReached);
    expect(m.start).toHaveBeenCalledTimes(2);
  });

  it.each(["22.18.0", "22.18.1", "24.0.0"])("reaches normal worker startup on Node %s", async (nodeVersion) => {
    const root = project(["./entry.ts"]);
    await expect(startStudioDev(args(root), { nodeVersion })).rejects.toBe(workerReached);
    expect(m.start).toHaveBeenCalledOnce();
  });

  it("checks the floor before observed worker startup without weakening observation option refusal", async () => {
    const root = project(["./entry.ts"]);
    const operatorObservation = { socketPath: "/test/control.sock", operatorPid: 123, attemptId: "a".repeat(64), observerSha256: "b".repeat(64) };
    await expect(startStudioDev({ ...args(root), operatorObservation }, { nodeVersion: oldNode })).rejects.toThrow(floorMessage);
    await expect(startStudioDev({ ...args(root), operatorObservation: undefined } as unknown as StudioDevArgs, { nodeVersion: oldNode })).rejects.toThrow("OBS_OPTIONS_REFUSED");
    expect(m.start).not.toHaveBeenCalled();
    expect(m.ignored).not.toHaveBeenCalled();
  });
});
