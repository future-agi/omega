// A graph child's environment under an operator limit (OMEGA_BRIDGE_ENV_PASSTHROUGH, or empty by default under Layout H), through
// the protected loader and a real agent process (fake-bridge.mjs records the environment it was started with). The limit, the
// server's environment and the host configuration are read when the loader module loads, so each test stubs the environment and
// then imports the loader afresh. Also: the studio worker reads a manifest `env` file inside the project only.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";
import { discoverStudioProject } from "../project/manifest.js";


vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }),
    ticketRequest: () => "env-limit-test"
  }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: async () => { throw new Error("no import"); } })
}));

const FAKE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const NAME = "FAKE_LISTED";
const SERVER_VALUE = "server-synthetic-value-0001";
const PROJECT_VALUE = "project-synthetic-value-0002";
const OUTSIDE_SECRET = "outside-synthetic-secret-0003";
const roots: string[] = [];
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  for (const name of ["OMEGA_BRIDGE_ENV_PASSTHROUGH", "OMEGA_LAYOUT_H_CHILD_IDENTITY", "OMEGA_BRIDGE_CHILD_UID", "OMEGA_BRIDGE_CHILD_GID", NAME, "FAKE_OTHER"]) vi.stubEnv(name, undefined as unknown as string);
  stderr = vi.spyOn(process.stderr, "write");
});
afterEach(async () => {
  stderr.mockRestore();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Seen = { names: string[]; listed: string | null; values: Record<string, string> };
/** Builds the loader over the environment as it is now (its boot constants are computed from it), and loads a project with `manifest` and `bridges`. */
async function load(manifest: Record<string, unknown>, bridges?: (root: string) => unknown[], before?: (root: string) => Promise<void>) {
  // The boot environment is the one taken here, before `before` writes to this process's environment, as the loader's module load took it.
  const boot = { ...process.env };
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "studio-env-limit-")));
  roots.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "limit", entries: [], ...manifest }));
  await before?.(root);
  type Loader = ReturnType<typeof createProtectedProjectLoaderForTest>;
  const loader = createProtectedProjectLoaderForTest({} as unknown as Parameters<typeof createProtectedProjectLoaderForTest>[0], boot);
  const discovered = discoverStudioProject(root);
  const source = bridges === undefined ? discovered : { ...discovered, bridges: bridges(root) };
  const loaded = await loader.load({} as unknown as Parameters<Loader["load"]>[0], source as unknown as Parameters<Loader["load"]>[1], { beforeImport: async () => undefined });
  return { root, loaded };
}
const seen = async (root: string, id: string): Promise<Seen> => JSON.parse(await readFile(path.join(root, ".omega", "bridge", id, "env.json"), "utf8")) as Seen;
const entries = (described: unknown[]): string[] => [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(described)];
/** A Python discovery bridge whose process describes one entry with `field` naming FAKE_LISTED. */
const discovery = (field: "requiredEnv" | "optionalEnv") => (root: string) => [{ id: "discovery", module: "omega:python-discovery", argv: entries([{ id: "triage", state: "replay", [field]: [NAME] }]), cwd: root, env: [] }];
const countLines = (): string[] => stderr.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("agent process's environment left out"));

describe("GRAPH-ENV-DISCOVERY-REQUIRED-NOT-ALLOWLISTED: under Layout H with an empty allowlist, a discovery bridge's declared name gets no server value", () => {
  it("a requiredEnv name only the server sets is refused as missing, and the started probe did not get the value", async () => {
    vi.stubEnv("OMEGA_LAYOUT_H_CHILD_IDENTITY", "1");
    vi.stubEnv(NAME, SERVER_VALUE);
    const { root, loaded } = await load({}, discovery("requiredEnv"));
    expect(loaded.project.entries.map((entry) => entry.loadError?.message ?? null)).toEqual([`Missing required variables: ${NAME}`]);
    expect((await seen(root, "process")).listed).toBeNull();
  });
  it("an optionalEnv name only the server sets does not reach the child, and the left-out count includes it", async () => {
    vi.stubEnv("OMEGA_LAYOUT_H_CHILD_IDENTITY", "1");
    vi.stubEnv(NAME, SERVER_VALUE);
    const { root, loaded } = await load({}, discovery("optionalEnv"));
    expect(loaded.project.entries.map((entry) => entry.loadError ?? null)).toEqual([null]);
    const child = await seen(root, "process");
    expect(child.listed).toBeNull();
    expect(Object.values(child.values)).not.toContain(SERVER_VALUE);
    expect(countLines().at(-1)).toBe("omega: an agent process's environment left out 1 declared environment name (not on OMEGA_BRIDGE_ENV_PASSTHROUGH)\n");
  });
});

describe("GRAPH-ENV-WIRING: the graph child's environment under an operator limit, by key and value", () => {
  const base = (): string[] => ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"].filter((name) => typeof process.env[name] === "string");
  const own = (child: Seen): string[] => child.names.filter((name) => !name.startsWith("OMEGA_BRIDGE_"));
  it("an explicit bridge: an allowlisted name takes the boot server value, a project name the project's, and nothing else is added", async () => {
    vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", NAME);
    vi.stubEnv(NAME, SERVER_VALUE);
    const { root } = await load({ env: { FAKE_OTHER: PROJECT_VALUE }, bridge: { command: entries([{ id: "triage", state: "replay" }]), env: [NAME, "FAKE_OTHER", "FAKE_ABSENT"] } }, undefined, async () => {
      // A write to the live environment after the module loaded: the child takes the boot snapshot's value, not this one.
      process.env[NAME] = "live-synthetic-value-0004";
    });
    const child = await seen(root, "process");
    expect(own(child).sort()).toEqual([...base(), NAME, "FAKE_OTHER"].sort());
    expect(child.values[NAME]).toBe(SERVER_VALUE);
    expect(child.values.FAKE_OTHER).toBe(PROJECT_VALUE);
    for (const name of base()) expect(child.values[name], name).toBe(process.env[name]);
    const lines = countLines();
    expect(lines).toEqual(["omega: an agent process's environment left out 1 declared environment name (not on OMEGA_BRIDGE_ENV_PASSTHROUGH)\n"]);
    for (const text of [NAME, "FAKE_OTHER", "FAKE_ABSENT", SERVER_VALUE, PROJECT_VALUE]) expect(lines[0]).not.toContain(text);
  });
  it("a discovery bridge: an allowlisted optionalEnv name takes the boot server value", async () => {
    vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", NAME);
    vi.stubEnv(NAME, SERVER_VALUE);
    const { root, loaded } = await load({}, discovery("optionalEnv"));
    expect(loaded.project.entries.map((entry) => entry.loadError ?? null)).toEqual([null]);
    const child = await seen(root, "process");
    expect(own(child).sort()).toEqual([...base(), NAME].sort());
    expect(child.values[NAME]).toBe(SERVER_VALUE);
    expect(countLines().at(-1)).toBe("omega: an agent process's environment left out 0 declared environment names (not on OMEGA_BRIDGE_ENV_PASSTHROUGH)\n");
  });
});

describe("LAYOUT-H-FROM-SNAPSHOT: a session or project write of the child identity names does not switch the limit or the child identity", () => {
  it("written after the module loaded (no limit at boot): the limit stays off and the child starts as this process's user", async () => {
    vi.stubEnv(NAME, SERVER_VALUE);
    const other = String((process.getuid?.() ?? 0) + 1);
    const { root, loaded } = await load({ bridge: { command: entries([{ id: "triage", state: "replay" }]), env: [NAME] } }, undefined, async () => {
      process.env.OMEGA_LAYOUT_H_CHILD_IDENTITY = "1";
      process.env.OMEGA_BRIDGE_CHILD_UID = other;
      process.env.OMEGA_BRIDGE_CHILD_GID = other;
    });
    expect(loaded.project.entries.map((entry) => entry.loadError?.message ?? null)).toEqual([null]);
    expect((await seen(root, "process")).listed).toBe(SERVER_VALUE);
    expect(countLines()).toEqual([]);
  });
  it("cleared after the module loaded (Layout H at boot): the limit stays on", async () => {
    vi.stubEnv("OMEGA_LAYOUT_H_CHILD_IDENTITY", "1");
    vi.stubEnv(NAME, SERVER_VALUE);
    const { root } = await load({ bridge: { command: entries([{ id: "triage", state: "replay" }]), env: [NAME] } }, undefined, async () => {
      delete process.env.OMEGA_LAYOUT_H_CHILD_IDENTITY;
      process.env.OMEGA_BRIDGE_ENV_PASSTHROUGH = NAME;
    });
    expect((await seen(root, "process")).listed).toBeNull();
  });
});

describe("STUDIO-MANIFEST-ENV-CONFINED: the studio worker reads a manifest env file inside the project only", () => {
  const escapes: Array<[string, (root: string, outside: string) => Promise<string>]> = [
    ["a .. path", async (root, outside) => { await writeFile(path.join(outside, "leak.env"), `${NAME}=${OUTSIDE_SECRET}\n`); return path.relative(root, path.join(outside, "leak.env")); }],
    ["a symbolic link", async (root, outside) => {
      await writeFile(path.join(outside, "leak.env"), `${NAME}=${OUTSIDE_SECRET}\n`); await symlink(path.join(outside, "leak.env"), path.join(root, ".env")); return ".env";
    }],
    ["an oversize file", async (root) => { await writeFile(path.join(root, ".env"), `${NAME}=${OUTSIDE_SECRET}\n${"# pad\n".repeat(20_000)}`); return ".env"; }]
  ];
  for (const [label, arrange] of escapes) {
    it(`STUDIO-MANIFEST-ENV-CONFINED (${label}): the load is refused, no agent process starts and the value is not applied`, async () => {
      const outside = realpathSync(await mkdtemp(path.join(tmpdir(), "studio-env-outside-")));
      roots.push(outside);
      let root = "";
      const attempt = load({ bridge: { command: entries([{ id: "triage", state: "replay" }]), env: [NAME] } }, undefined, async (projectRoot) => {
        root = projectRoot;
        const setting = await arrange(projectRoot, outside);
        const manifest = JSON.parse(await readFile(path.join(projectRoot, "omega.studio.json"), "utf8")) as Record<string, unknown>;
        await writeFile(path.join(projectRoot, "omega.studio.json"), JSON.stringify({ ...manifest, env: setting }));
      });
      await expect(attempt).rejects.toThrow(/omega\.studio\.json env file .*(must stay inside the project|without symbolic links|is larger than)/);
      expect(existsSync(path.join(root, ".omega", "bridge", "process", "env.json")), "an agent process started").toBe(false);
      expect(process.env[NAME]).not.toBe(OUTSIDE_SECRET);
    });
  }
  it("STUDIO-MANIFEST-ENV-CONFINED guard: an in-project .env file is applied", async () => {
    const { root } = await load({ env: ".env", bridge: { command: entries([{ id: "triage", state: "replay" }]), env: [NAME] } }, undefined, async (projectRoot) => {
      await mkdir(projectRoot, { recursive: true });
      await writeFile(path.join(projectRoot, ".env"), `${NAME}=${PROJECT_VALUE}\n`);
    });
    expect((await seen(root, "process")).listed).toBe(PROJECT_VALUE);
  });
});
