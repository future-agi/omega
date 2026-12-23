// D2-INSTALL-REALPATH (ledger L01/L05, RN03-2; merges A1-INSTALL-SHADOW and B1-ENTRY-REALPATH, one RED, no double
// credit). The installed Omega runtime is selected from the CLI's own realpath, never from the project or its
// node_modules; a missing installed entry or one that escapes the installed package by symlink is refused, typed,
// before evaluation, and so is one that vanishes while it is being resolved; the real launch hands the worker the
// admitted roots (project, installed runtime), each a canonical real path, in the TRANSPORT-PIN argv packet, checked
// against the shared CORE fixture (or the inline copy while CORE has not landed). A project root that cannot be
// canonicalised is left out, never admitted as a raw path.
import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findStudioWorkerEntry, spawnStudioWorker } from "./spawn.js";

interface Refusal {
  readonly kind?: unknown;
  readonly code?: unknown;
}
type SpawnOptions = Parameters<typeof spawnStudioWorker>[0];

const fixture = fileURLToPath(new URL("./caller-guard-launch.fixture.mjs", import.meta.url));
const sharedPacketFixture = fileURLToPath(new URL("../boundary/fixtures/bootstrap-packet.v1.json", import.meta.url));
/** Inline copy of the expected shared fixture (ASSUMPTIONS.json) until CORE writes boundary/fixtures/bootstrap-packet.v1.json. */
const INLINE_PACKET_FIXTURE: Readonly<Record<string, unknown>> = Object.freeze({
  schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: ["/canonical/project", "/canonical/omega-runtime"],
  installedRuntimeDir: "/canonical/omega-runtime", permittedStartupTokens: [], hookFreeze: true, inspect: false
});
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cg-location-")));
  roots.push(root);
  return root;
}
const inside = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};
function lookalike(file: string, marker: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, file.endsWith(".mjs")
    ? `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "lookalike:" + import.meta.url + "\\n");\n`
    : `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "lookalike:" + __filename + "\\n");\n`);
}
/** A synthetic installed omega package beside a project full of exact-name lookalikes. */
function layout() {
  const root = scratch();
  const marker = path.join(root, "lookalike-marker.txt");
  const pkg = path.join(root, "install", "node_modules", "@omega", "cli");
  mkdirSync(path.join(pkg, "dist", "chunks"), { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/cli", bin: { omega: "./bin/omega.mjs" } }));
  writeFileSync(path.join(pkg, "dist", "omega.mjs"), "export {};\n");
  writeFileSync(path.join(pkg, "dist", "chunks", "spawn-synthetic.mjs"), "export {};\n");
  writeFileSync(path.join(pkg, "dist", "studio-worker.mjs"), "export {};\n");
  const project = path.join(root, "project");
  for (const file of ["studio-worker.mjs", "worker-main.js", path.join("node_modules", "@omega", "cli", "dist", "studio-worker.mjs"), path.join("node_modules", ".bin", "studio-worker.mjs")]) {
    lookalike(path.join(project, file), marker);
  }
  mkdirSync(path.join(root, "bin"));
  symlinkSync(path.join(pkg, "dist", "omega.mjs"), path.join(root, "bin", "omega"));
  return { root, marker, pkg, project };
}
/** The SAME no-evaluation assertion for ON and OFF. */
const lookalikeEvaluated = (marker: string): boolean => existsSync(marker) && readFileSync(marker, "utf8").trim() !== "";

describe("D2-INSTALL-REALPATH: the installed runtime comes from the CLI realpath", () => {
  it("D2-INSTALL-REALPATH canonical, chunk and symlinked CLI anchors select the installed entry and root, never a project lookalike", async () => {
    const { resolveInstalledRuntime } = await import("./installed-runtime.js");
    const { root, marker, pkg, project } = layout();
    const installedEntry = realpathSync(path.join(pkg, "dist", "studio-worker.mjs"));
    for (const anchor of [path.join(pkg, "dist", "omega.mjs"), path.join(pkg, "dist", "chunks", "spawn-synthetic.mjs"), path.join(root, "bin", "omega")]) {
      const entry = findStudioWorkerEntry(pathToFileURL(anchor).href);
      expect(entry).toBe(installedEntry);
      const runtime = resolveInstalledRuntime(pathToFileURL(anchor).href, entry);
      expect(runtime.cliRealpath).toBe(realpathSync(anchor));
      expect(runtime.installedRuntimeRoot).toBe(realpathSync(pkg));
      expect(runtime.bootstrapRealpath).toBe(installedEntry);
      expect(runtime.runtimeProfileId).toBe("installed-bundle");
      expect(inside(project, runtime.installedRuntimeRoot)).toBe(false);
    }
    expect(lookalikeEvaluated(marker)).toBe(false);
  });

  it("D2-INSTALL-REALPATH a missing installed entry and an installed entry escaping by symlink are refused, typed, before evaluation", async () => {
    const { resolveInstalledRuntime } = await import("./installed-runtime.js");
    const { marker, pkg, project } = layout();
    const anchor = pathToFileURL(path.join(pkg, "dist", "omega.mjs")).href;
    const installedEntry = path.join(pkg, "dist", "studio-worker.mjs");
    rmSync(installedEntry);
    const missing = ((): Refusal => { try { resolveInstalledRuntime(anchor, installedEntry); } catch (error) { return error as Refusal; } throw new Error("accepted a missing entry"); })();
    expect(missing.kind).toBe("StudioBoundaryRefusal");
    expect(missing.code).toBe("INSTALLED_RUNTIME_LOCATION_REFUSED");
    symlinkSync(path.join(project, "studio-worker.mjs"), installedEntry);
    const escaped = ((): Refusal => { try { resolveInstalledRuntime(anchor, installedEntry); } catch (error) { return error as Refusal; } throw new Error("accepted an escaping entry"); })();
    expect(escaped.kind).toBe("StudioBoundaryRefusal");
    expect(escaped.code).toBe("INSTALLED_RUNTIME_LOCATION_REFUSED");
    expect(() => findStudioWorkerEntry(anchor)).toThrow();
    expect(lookalikeEvaluated(marker)).toBe(false);
  });

  it("D2-INSTALL-REALPATH the real launch admits exactly the project root and the CLI-realpath runtime root, in the shared packet shape", async () => {
    const { resolveInstalledRuntime } = await import("./installed-runtime.js");
    const { project, marker } = layout();
    const worker = await spawnStudioWorker({
      entry: fixture, target: { kind: "project", path: project }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 10_000,
      env: { HOME: project, CALLER_GUARD_REPORT_DIR: project }, generationId: "3", signal: new AbortController().signal, sessionRevision: 0
    } as unknown as SpawnOptions, () => undefined);
    children.push(worker.child);
    const report = (worker.project as unknown as { readonly report: { readonly bootstrapCount: number; readonly packet: Readonly<Record<string, unknown>> | null } }).report;
    expect(report.bootstrapCount).toBe(1);
    const packet = report.packet!;
    const expectedRuntime = resolveInstalledRuntime(new URL("./spawn.ts", import.meta.url).href, fixture).installedRuntimeRoot;
    expect(packet.schema).toBe("omega-studio-bootstrap/v1");
    expect(packet.generation).toBe(3);
    expect(packet.installedRuntimeDir).toBe(expectedRuntime);
    expect(packet.admittedRoots).toEqual([realpathSync(project), expectedRuntime]);
    expect(inside(project, expectedRuntime)).toBe(false);
    expect(packet.hookFreeze).toBe(true);
    expect(packet.inspect).toBe(false);
    const shape = existsSync(sharedPacketFixture) ? JSON.parse(readFileSync(sharedPacketFixture, "utf8")) as Readonly<Record<string, unknown>> : INLINE_PACKET_FIXTURE;
    expect(Object.keys(packet).sort()).toEqual(Object.keys(shape).sort());
    for (const [key, value] of Object.entries(shape)) {
      expect(Array.isArray(packet[key]), key).toBe(Array.isArray(value));
      expect(typeof packet[key], key).toBe(typeof value);
    }
    expect(lookalikeEvaluated(marker)).toBe(false);
  }, 20_000);

  it("D2-INSTALL-REALPATH a project root that cannot be canonicalised is never admitted as a raw path; the real launch omits it", async () => {
    const { resolveInstalledRuntime, studioProjectRoot } = await import("./installed-runtime.js");
    const { studioBootstrapPacket } = await import("./native-launch.js");
    const root = scratch();
    const manifest = path.join(root, "omega.project.json");
    writeFileSync(manifest, "{}\n");
    const missingManifest = path.join(root, "missing.project.json");
    const missingDirectory = path.join(root, "missing-project");
    expect(studioProjectRoot({ kind: "project", path: manifest }), "an existing manifest admits its canonical directory").toBe(root);
    expect(studioProjectRoot({ kind: "project", path: root }), "an existing project directory").toBe(root);
    expect(studioProjectRoot({ kind: "project", path: missingManifest }), "a missing manifest file").toBeUndefined();
    expect(studioProjectRoot({ kind: "project", path: missingDirectory }), "a missing project directory").toBeUndefined();
    expect(studioProjectRoot({ kind: "workflow", modulePath: path.join(missingDirectory, "flow.mjs"), cwd: missingDirectory }), "a missing workflow cwd").toBeUndefined();
    const runtime = resolveInstalledRuntime(new URL("./spawn.ts", import.meta.url).href, fixture).installedRuntimeRoot;
    expect(() => studioBootstrapPacket({ generation: 1, projectRoot: undefined, installedRuntimeDir: runtime, permittedStartupTokens: [], inspect: false }))
      .toThrow(/canonical project root/u);
    await expect(spawnStudioWorker({
      entry: fixture, target: { kind: "project", path: missingManifest }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 10_000,
      env: { HOME: root, CALLER_GUARD_REPORT_DIR: root }, generationId: "1", signal: new AbortController().signal, sessionRevision: 0
    } as unknown as SpawnOptions, () => undefined)).rejects.toThrow(/canonical project root/u);
  }, 20_000);

  it("D2-INSTALL-REALPATH OFF control: a launcher that selects the project-location lookalike actually evaluates it and the SAME assertion fails", async () => {
    const { project, marker } = layout();
    const child = fork(path.join(project, "studio-worker.mjs"), [], { execPath: process.execPath, execArgv: [], env: { HOME: project }, stdio: ["pipe", "pipe", "pipe", "ipc"] });
    children.push(child);
    await new Promise<void>((resolve) => { child.once("exit", () => resolve()); setTimeout(resolve, 10_000); });
    expect(lookalikeEvaluated(marker)).toBe(true);
  }, 20_000);
});

// Last in this file: the row below replaces node:fs for one fresh import of installed-runtime.js and restores it after.
describe("D2-INSTALL-REALPATH: a location that vanishes during resolution", () => {
  it("D2-INSTALL-REALPATH an entry or workspace root that vanishes during resolution is refused, typed, never a raw fs error", async () => {
    const { pkg } = layout();
    const installedAnchor = pathToFileURL(path.join(pkg, "dist", "omega.mjs")).href;
    const installedEntry = realpathSync(path.join(pkg, "dist", "studio-worker.mjs"));
    // A pnpm workspace: its marker is seen, then its root cannot be resolved to a real path.
    const workspace = path.join(scratch(), "ws");
    const member = path.join(workspace, "packages", "synthetic");
    mkdirSync(path.join(member, "dist"), { recursive: true });
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    writeFileSync(path.join(member, "package.json"), JSON.stringify({ name: "synthetic" }));
    writeFileSync(path.join(member, "dist", "launch.mjs"), "export {};\n");
    writeFileSync(path.join(member, "dist", "worker-main.js"), "export {};\n");
    // Exact real paths only: the entry vanishes between its realpath and its stat; the workspace root on its realpath.
    const vanished: { readonly stat: ReadonlySet<string>; readonly realpath: ReadonlySet<string> } = { stat: new Set([installedEntry]), realpath: new Set([workspace]) };
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      const fault = (call: "stat" | "realpath", file: unknown): void => {
        if (vanished[call].has(String(file))) throw Object.assign(new Error(`ENOENT: no such file or directory, ${call} '${String(file)}'`), { code: "ENOENT" });
      };
      const statSync = (...args: unknown[]): unknown => { fault("stat", args[0]); return Reflect.apply(actual.statSync, actual, args); };
      const realpathSync = Object.assign((...args: unknown[]): unknown => { fault("realpath", args[0]); return Reflect.apply(actual.realpathSync, actual, args); },
        { native: (...args: unknown[]): unknown => { fault("realpath", args[0]); return Reflect.apply(actual.realpathSync.native, actual, args); } });
      return { ...actual, statSync, realpathSync };
    });
    try {
      const { resolveInstalledRuntime } = await import("./installed-runtime.js");
      const outcomes: [unknown, unknown][] = [];
      for (const [anchor, entry] of [[installedAnchor, installedEntry], [pathToFileURL(path.join(member, "dist", "launch.mjs")).href, path.join(member, "dist", "worker-main.js")]] as const) {
        try {
          resolveInstalledRuntime(anchor, entry);
          outcomes.push(["accepted", null]);
        } catch (error) {
          const refusal = error as Refusal;
          outcomes.push([refusal.kind, refusal.code]);
        }
      }
      expect(outcomes).toEqual([["StudioBoundaryRefusal", "INSTALLED_RUNTIME_LOCATION_REFUSED"], ["StudioBoundaryRefusal", "INSTALLED_RUNTIME_LOCATION_REFUSED"]]);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });
});
