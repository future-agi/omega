// Layout H: a child uid/gid pair that is half set or malformed is a refusal of the start, before any import or spawn, in serve and in
// the worker. Fully unset, or equal to the host's own ids, is not Layout H.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({ importUserModule: vi.fn(), workerStart: vi.fn() }));
vi.mock("@omega/studio", async importOriginal => {
  const original = await importOriginal<typeof import("@omega/studio")>();
  return { ...original, importUserModule: spies.importUserModule,
    StudioWorkerHost: { ...original.StudioWorkerHost, start: spies.workerStart } };
});
const { startAgentServer } = await import("./agent-server.js");
const { layoutHDecision } = await import("./layout-h.js");

const saved = { uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
const dirs: string[] = [];
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  delete process.env.OMEGA_BRIDGE_CHILD_UID; delete process.env.OMEGA_BRIDGE_CHILD_GID;
  spies.importUserModule.mockReset();
  spies.importUserModule.mockResolvedValue({ auth: { authenticate: () => undefined } });
  spies.workerStart.mockReset();
  spies.workerStart.mockRejectedValue(new Error("WORKER_START_REACHED"));
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  stderr.mockRestore();
  for (const [name, value] of [["OMEGA_BRIDGE_CHILD_UID", saved.uid], ["OMEGA_BRIDGE_CHILD_GID", saved.gid]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function project(): Promise<string> {
  const root = await mkdtemp(path.join(process.cwd(), "omega-layout-h-halfset-"));
  dirs.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], auth: { path: "./auth.mjs:auth" } }));
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "auth.mjs"), "export const auth = { authenticate() {} };\n");
  return root;
}
const failure = (promise: Promise<unknown>) => promise.then(() => "started", (error: unknown) => error instanceof Error ? error.message : String(error));
const start = (root: string, env: NodeJS.ProcessEnv) => startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite"), env });
const uid = () => String(process.getuid!() + 1), gid = () => String(process.getgid!() + 1);

describe("HALF-SET-IDS-REFUSED in serve", () => {
  it.each([
    ["UID set, GID missing", () => ({ OMEGA_BRIDGE_CHILD_UID: uid() })],
    ["GID set, UID missing", () => ({ OMEGA_BRIDGE_CHILD_GID: gid() })],
    ["a non-numeric GID", () => ({ OMEGA_BRIDGE_CHILD_UID: uid(), OMEGA_BRIDGE_CHILD_GID: "abc" })],
    ["a negative UID", () => ({ OMEGA_BRIDGE_CHILD_UID: "-1", OMEGA_BRIDGE_CHILD_GID: gid() })]
  ])("%s in options.env refuses the start before any import or worker", async (_name, ids) => {
    const root = await project();
    const message = await failure(start(root, ids()));
    expect(message).toMatch(/OMEGA_BRIDGE_CHILD_UID/);
    expect(message).not.toBe("started");
    expect(message).not.toBe("WORKER_START_REACHED");
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(spies.workerStart).not.toHaveBeenCalled();
  });

  it("a half-set pair in process.env refuses too", async () => {
    process.env.OMEGA_BRIDGE_CHILD_UID = uid();
    const root = await project();
    expect(await failure(start(root, {}))).toMatch(/OMEGA_BRIDGE_CHILD_UID/);
    expect(spies.importUserModule).not.toHaveBeenCalled();
  });

  it("layoutHDecision throws for a half-set pair", () => {
    expect(() => layoutHDecision({ OMEGA_BRIDGE_CHILD_UID: uid() })).toThrow(/OMEGA_BRIDGE_CHILD_UID/);
  });

  it("guard: fully unset is not Layout H", () => {
    expect(layoutHDecision({})).toBe(false);
  });
  it("guard: the host's own ids are not Layout H", () => {
    expect(layoutHDecision({ OMEGA_BRIDGE_CHILD_UID: String(process.getuid!()), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!()) })).toBe(false);
  });
});
