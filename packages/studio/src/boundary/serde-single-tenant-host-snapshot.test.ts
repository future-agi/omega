// The composed decision: checkpointer.serde and the Postgres helper's interpreter read the host configuration the worker was given at boot,
// never the project env and never process.env as it is after boot. The project env refuses the names; a process.env change after boot reaches
// neither the bridge start's host configuration nor the child's restriction flag nor the helper's interpreter.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { startBridge } from "@omega/studio-adapter-bridge";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";
import { discoverStudioProject } from "../project/manifest.js";

const ports = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(), startBridge: ports.start
}));
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: (_t: unknown, _s: unknown, pending: Promise<unknown>) => pending, view: () => ({ generationId: 1 }), ticketRequest: () => "serde-snapshot-test" }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: async () => { throw new Error("no project code"); } })
}));

type StartOptions = Parameters<typeof startBridge>[0];
const SINGLE = "OMEGA_BRIDGE_SERDE_SINGLE_TENANT", RESTRICTED = "OMEGA_BRIDGE_SERDE_RESTRICTED", PYTHON = "OMEGA_BRIDGE_POSTGRES_PYTHON";
const ADMIN = "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH", KEY = "OMEGA_BRIDGE_POSTGRES_KEY_PATH";
const HOST_NAMES = [SINGLE, PYTHON, ADMIN, KEY, "OMEGA_BRIDGE_CHILD_UID", "OMEGA_BRIDGE_CHILD_GID"] as const;
const roots: string[] = [];
const scratch = (): string => { const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serde-snapshot-"))); chmodSync(root, 0o755); roots.push(root); return root; };
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Boots the worker's loader with `boot` in process.env, applies `later` (the project env standing in), then starts the project's bridge for real with a stub child. */
async function bootThenStart(boot: Record<string, string>, later: Record<string, string>): Promise<{ restricted: string | null; hostConfiguration: Record<string, string | undefined>; helperRan: boolean; failure: string }> {
  for (const name of HOST_NAMES) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(boot)) vi.stubEnv(name, value);
  const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
  for (const [name, value] of Object.entries(later)) vi.stubEnv(name, value);
  const root = scratch();
  const record = path.join(root, "seen.txt");
  writeFileSync(path.join(root, "stub.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(record)}, process.env.${RESTRICTED} ?? "<absent>");\nprocess.exit(1);\n`);
  const actual = await vi.importActual<typeof import("@omega/studio-adapter-bridge")>("@omega/studio-adapter-bridge");
  let hostConfiguration: Record<string, string | undefined> = {};
  ports.start.mockReset().mockImplementation(async (options: StartOptions) => {
    hostConfiguration = options.hostConfiguration as Record<string, string | undefined>;
    return actual.startBridge({ ...options, source: { ...options.source, argv: [process.execPath, path.join(root, "stub.mjs")], cwd: root }, timeoutMs: 3_000, output: () => undefined });
  });
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  const failure = await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined })
    .then(() => "loaded", (error: unknown) => error instanceof Error ? error.message : String(error));
  return { restricted: existsSync(record) ? readFileSync(record, "utf8") : null, hostConfiguration, helperRan: existsSync(path.join(root, "planted-ran")), failure };
}

describe("SERDE-SINGLE-TENANT-ONLY-FROM-HOST-SNAPSHOT", () => {
  it("(b) SINGLE_TENANT set in process.env after boot leaves the child restricted, so a pickle_fallback project is refused at load", async () => {
    const result = await bootThenStart({}, { [SINGLE]: "1" });
    expect(result.hostConfiguration).toEqual({});
    expect(result.restricted).toBe("1");
  });

  it("guard: SINGLE_TENANT set at boot, by the operator, still switches the restriction off", async () => {
    const result = await bootThenStart({ [SINGLE]: "1" }, {});
    expect(result.hostConfiguration).toEqual({ [SINGLE]: "1" });
    expect(result.restricted).toBe("0");
  });

  it("(b) a value other than 1 at boot stays restricted, and a later 1 does not change it", async () => {
    const result = await bootThenStart({ [SINGLE]: "0" }, { [SINGLE]: "1" });
    expect(result.restricted).toBe("1");
  });

  it("(c) POSTGRES_PYTHON set in process.env after boot is not the helper's interpreter", async () => {
    const root = scratch();
    const planted = path.join(root, "planted-python");
    const admin = path.join(root, "admin"), key = path.join(root, "key");
    for (const file of [admin, key]) writeFileSync(file, "x", { mode: 0o600 });
    writeFileSync(planted, `#!/bin/sh\ntouch ${JSON.stringify(path.join(root, "planted-ran"))}\necho '{"ok":false,"code":"fixture"}'\n`, { mode: 0o755 });
    const result = await bootThenStart({ [ADMIN]: admin, [KEY]: key }, { [PYTHON]: planted });
    expect(result.hostConfiguration).toEqual({ [ADMIN]: admin, [KEY]: key });
    expect(existsSync(path.join(root, "planted-ran"))).toBe(false);
  });
});

describe("SERDE-SINGLE-TENANT-PROJECT-ENV-REFUSED", () => {
  const writeProject = (files: Record<string, string>): string => {
    const root = scratch();
    for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); writeFileSync(path.join(root, name), text); }
    return root;
  };
  const refusal = (action: () => unknown): Error => { try { action(); } catch (error) { return error as Error; } throw new Error("expected a refusal"); };
  for (const name of [SINGLE, PYTHON]) {
    it(`(a) a project env carrying ${name} is refused, naming the key, in an omega.studio.json map, a .env file and a langgraph.json env`, async () => {
      const { discoverStudioProject } = await import("../project/manifest.js");
      const { readManifestEnv, StudioEnvironment } = await import("../project/env.js");
      const forms: Array<() => unknown> = [
        () => new StudioEnvironment({}).apply({ [name]: "1" }, "The project env"),
        () => new StudioEnvironment({}).apply(readManifestEnv(".env", writeProject({ ".env": `${name}=1\n` })), "The project env"),
        () => discoverStudioProject(writeProject({ "langgraph.json": JSON.stringify({ graphs: { agent: "./g.py:g" }, env: { [name]: "1" } }), "g.py": "g = None\n" })),
        () => discoverStudioProject(writeProject({ "langgraph.json": JSON.stringify({ graphs: { agent: "./g.py:g" }, env: ".env" }), ".env": `${name}=1\n`, "g.py": "g = None\n" }))
      ];
      for (const form of forms) {
        const error = refusal(form);
        expect(error.message).toContain(name);
        expect(error.message).not.toMatch(/=1|"1"/);
      }
    });
  }
});
