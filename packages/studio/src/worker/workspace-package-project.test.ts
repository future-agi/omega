// A project that is a package of a workspace, in the built worker: it loads the core and the neighbours that npm and pnpm put
// outside its folder, its core is registered for masking before the entry runs, and nothing else of the root loads.
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnStudioWorker } from "./spawn.js";

type SpawnOptions = Parameters<typeof spawnStudioWorker>[0];

const builtWorker = fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url));
const CORE = "@future-agi/omega-core";
const children: ChildProcess[] = [];
let scratch: string;
let root: string;
beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-workspace-package-")));
  root = path.join(scratch, "shop");
});
afterEach(() => {
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

function file(name: string, content: string | object): void {
  const at = path.join(root, name);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, typeof content === "string" ? content : JSON.stringify(content));
}
/** Links as the package managers write them: relative, and junctions on Windows. */
function link(from: string, to: string): void {
  const at = path.join(root, from);
  mkdirSync(path.dirname(at), { recursive: true });
  symlinkSync(
    process.platform === "win32"
      ? path.join(root, to)
      : path.relative(path.dirname(at), path.join(root, to)),
    at,
    "junction",
  );
}
const says = (what: string): string =>
  `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(path.join(scratch, "log"))}, "${what}\\n");`;
function coreAt(folder: string): void {
  file(`${folder}/package.json`, {
    name: CORE,
    version: "1.2.3",
    type: "module",
    exports: { ".": { import: "./index.mjs" } },
  });
  file(
    `${folder}/index.mjs`,
    `${says("core")} export function registerKnownSecretValuesSource() { appendFileSync(${JSON.stringify(path.join(scratch, "log"))}, "registered\\n"); }`,
  );
}
function shop(
  layout: "npm" | "pnpm" | "bun",
  imports = 'import { hello } from "@shop/shared";',
): string {
  if (layout === "pnpm") file("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
  file("package.json", {
    name: "shop",
    private: true,
    ...(layout === "pnpm" ? {} : { workspaces: ["packages/*"] }),
  });
  file("packages/agent/package.json", { name: "@shop/agent", type: "module" });
  file("packages/agent/omega.studio.json", {
    entries: [{ id: "probe", kind: "workflow", module: "./src/entry.mjs", export: "workflow" }],
  });
  file(
    "packages/agent/src/entry.mjs",
    `import "${CORE}"; ${imports} ${says("entry")}
export const workflow = { id: "probe", name: "Probe", version: "1", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input", label: "In" }, { id: "out", kind: "agent", label: "Out", config: { agentId: "probe" } }],
  edges: [{ id: "next", source: "in", target: "out", kind: "next" }] };`,
  );
  file("packages/shared/package.json", {
    name: "@shop/shared",
    type: "module",
    exports: "./index.ts",
  });
  file(
    "packages/shared/index.ts",
    `import { word } from "@shop/words"; export const hello: string = word; ${says("neighbour")}`,
  );
  file("packages/words/package.json", {
    name: "@shop/words",
    type: "module",
    exports: "./index.mjs",
  });
  file("packages/words/index.mjs", 'export const word = "hello";');
  file("private/secret.mjs", `${says("secret")} export const secret = 1;`);
  if (layout === "npm") {
    coreAt(`node_modules/${CORE}`);
    for (const name of ["agent", "shared", "words"])
      link(`node_modules/@shop/${name}`, `packages/${name}`);
  } else {
    const stored = `node_modules/.${layout}/@future-agi+omega-core@1.2.3/node_modules/${CORE}`;
    coreAt(stored);
    link(`packages/agent/node_modules/${CORE}`, stored);
    link("packages/agent/node_modules/@shop/shared", "packages/shared");
    link("packages/shared/node_modules/@shop/words", "packages/words");
  }
  return path.join(root, "packages", "agent");
}
async function load(project: string): Promise<readonly string[]> {
  const home = path.join(scratch, "home");
  mkdirSync(home, { recursive: true });
  const worker = await spawnStudioWorker(
    {
      entry: builtWorker,
      target: { kind: "project", path: project },
      typescript: { loader: "none", execArgv: [] },
      timeoutMs: 30_000,
      env: {
        HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
        OMEGA_HOME: home,
        OMEGA_FI_TRACING: "off",
        OMEGA_TRACE_EXPORT_MODE: "off",
      },
      generationId: "1",
      signal: new AbortController().signal,
      sessionRevision: 0,
    } as unknown as SpawnOptions,
    (ipc) => {
      ipc.handle("secrets", async () => null);
    },
  );
  children.push(worker.child);
  return worker.project.entries.map((entry) => entry.id);
}
const log = (): readonly string[] =>
  existsSync(path.join(scratch, "log"))
    ? readFileSync(path.join(scratch, "log"), "utf8").trim().split("\n")
    : [];

describe("a project that is a package of a workspace", () => {
  for (const layout of ["npm", "pnpm", "bun"] as const) {
    it(`loads its core and its neighbours as ${layout} lays them out, and registers that core first`, async () => {
      expect(existsSync(builtWorker), `build @omega/studio first (${builtWorker})`).toBe(true);
      expect(await load(shop(layout))).toEqual(["probe"]);
      expect(log()).toEqual(["core", "registered", "neighbour", "entry"]);
    }, 60_000);

    it(`also loads from the root's own omega.studio.json, as ${layout} lays it out`, async () => {
      shop(layout);
      file("omega.studio.json", {
        entries: [
          {
            id: "probe",
            kind: "workflow",
            module: "./packages/agent/src/entry.mjs",
            export: "workflow",
          },
        ],
      });
      expect(await load(root)).toEqual(["probe"]);
      expect(log()).toEqual(["core", "registered", "neighbour", "entry"]);
    }, 60_000);
  }

  it("does not load another folder of the root", async () => {
    const project = shop("npm", 'import "../../../private/secret.mjs";');
    await expect(load(project)).rejects.toMatchObject({
      message: expect.stringContaining("outside the admitted project root"),
      details: { refusedFile: path.join(root, "private", "secret.mjs") },
    });
    expect(log()).not.toContain("secret");
  }, 60_000);

  it("loads as before when the root's list does not name it: neither the root's node_modules nor its packages", async () => {
    const hoisted = shop("npm");
    file("package.json", {
      name: "shop",
      private: true,
      workspaces: ["packages/*", "!packages/agent"],
    });
    await expect(load(hoisted)).rejects.toThrow("outside the admitted project root");
    rmSync(root, { recursive: true });
    const linked = shop("pnpm");
    file("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
    await expect(load(linked)).rejects.toThrow("Studio refused this project's own Omega core");
    expect(log()).toEqual([]);
  }, 60_000);
});
