// A project whose canonical root is the installed runtime root (a source checkout served from its own root: the
// workspace build's runtime root is the workspace, deploy/self-hosting.md `omega serve --token-file <path>`). The launch
// admits that one root (native-launch.ts studioBootstrapPacket), and the worker and the boundary policy take it as the
// project root too: the admitted location set is the same one root in every phase.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { admitLocation, decodeBootstrapArgument, encodeBootstrapArgument, projectRootOf } from "../boundary/policy.js";
import type { BootstrapPacket } from "../boundary/contracts.js";
import { resolveInstalledRuntime } from "./installed-runtime.js";
import { studioBootstrapPacket } from "./native-launch.js";
import { spawnStudioWorker } from "./spawn.js";

type SpawnOptions = Parameters<typeof spawnStudioWorker>[0];

const builtWorker = fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url));
const workspace = realpathSync(fileURLToPath(new URL("../../../../", import.meta.url)));
const children: ChildProcess[] = [];
const scratches: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const root of scratches.splice(0)) rmSync(root, { recursive: true, force: true });
});

function code(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return (error as { readonly code?: unknown }).code;
  }
  return "accepted";
}

describe("a project at the installed runtime root (one admitted root)", () => {
  it("the boundary policy accepts the one-root packet the launch builds and names that root as the project root", () => {
    const packet = studioBootstrapPacket({ generation: 1, projectRoot: workspace, installedRuntimeDir: workspace, permittedStartupTokens: [], inspect: false });
    expect(packet.admittedRoots).toEqual([workspace]);
    const element = encodeBootstrapArgument(packet as unknown as BootstrapPacket);
    const decoded = decodeBootstrapArgument(element);
    expect(decoded.admittedRoots).toEqual([workspace]);
    expect(projectRootOf(decoded)).toBe(workspace);
  });

  it("with one admitted root, a module outside the workspace is refused in the project phase, as in the bootstrap phase", () => {
    const decoded = decodeBootstrapArgument(encodeBootstrapArgument(studioBootstrapPacket({
      generation: 1, projectRoot: workspace, installedRuntimeDir: workspace, permittedStartupTokens: [], inspect: false
    }) as unknown as BootstrapPacket));
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-workspace-root-outside-")));
    scratches.push(outside);
    const file = path.join(outside, "outside.mjs");
    writeFileSync(file, "export {};\n");
    const roots = { installedRuntimeRoot: decoded.installedRuntimeDir, projectRoot: projectRootOf(decoded) };
    for (const phase of ["bootstrap", "project"] as const) expect(code(() => admitLocation(pathToFileURL(file).href, roots, phase)), phase).toBe("POLICY_DENIED");
    const inside = admitLocation(pathToFileURL(path.join(workspace, "package.json")).href, roots, "project");
    expect(inside.kind === "file" ? inside.canonicalFinalPath : "", "a workspace file is admitted").toBe(path.join(workspace, "package.json"));
  });

  it("a single root that is not the installed runtime root, an empty list and a repeated root are refused", () => {
    const other = path.join(workspace, "packages");
    for (const [name, roots] of [["other root", [other]], ["empty", []], ["repeated", [workspace, workspace]]] as const) {
      const packet = { schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: roots, installedRuntimeDir: workspace,
        permittedStartupTokens: [], hookFreeze: true, inspect: false } as unknown as BootstrapPacket;
      expect(code(() => encodeBootstrapArgument(packet)), name).toBe("POLICY_INVALID");
    }
  });

  it("the built worker starts and loads a project at the workspace root instead of refusing the bootstrap packet", async () => {
    expect(existsSync(builtWorker), `build @omega/studio first (${builtWorker})`).toBe(true);
    expect(existsSync(path.join(workspace, "omega.agent.json")), "the workspace root is an agent project").toBe(true);
    expect(resolveInstalledRuntime(new URL("./spawn.ts", import.meta.url).href, builtWorker).installedRuntimeRoot).toBe(workspace);
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-workspace-root-")));
    scratches.push(home);
    const worker = await spawnStudioWorker({
      entry: builtWorker, target: { kind: "project", path: workspace }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 30_000,
      env: { HOME: home, USERPROFILE: home, TMPDIR: home, OMEGA_HOME: home, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" },
      generationId: "1", signal: new AbortController().signal, sessionRevision: 0
    } as unknown as SpawnOptions, (ipc) => { ipc.handle("secrets", async () => null); });
    children.push(worker.child);
    expect(worker.project.root).toBe(workspace);
    expect(worker.project.entries.length).toBeGreaterThan(0);
  }, 60_000);
});
