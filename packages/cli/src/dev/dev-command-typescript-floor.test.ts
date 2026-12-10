import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseStudioDevArgs, studioDevCommand } from "./dev-command.js";
import { startStudioDev, type StudioDevHandle } from "./dev-start.js";
import { printStudioDevStart } from "./dev-print.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";

const m = vi.hoisted(() => ({ worker: vi.fn(), ignored: vi.fn(), stale: vi.fn() }));
vi.mock("@omega/studio", async (original) => ({
  ...await original<typeof import("@omega/studio")>(), StudioWorkerHost: { start: m.worker }
}));
vi.mock("./dev-start.js", async (original) => ({
  ...await original<typeof import("./dev-start.js")>(), startStudioDev: vi.fn()
}));
vi.mock("./dev-key.js", () => ({ ensureOmegaIgnored: m.ignored, projectStudioKey: vi.fn() }));
vi.mock("./dev-open.js", () => ({ removeStaleStudioOpenPage: m.stale }));
vi.mock("./dev-print.js", () => ({ printStudioDevStart: vi.fn() }));
vi.mock("./dev-terminal.js", () => ({ runStudioDevInTerminal: vi.fn() }));

const flags = ["--observe-operator-socket=/test/control.sock", "--observe-operator-pid=123",
  `--observe-attempt-id=${"a".repeat(64)}`, `--observe-observer-sha256=${"b".repeat(64)}`];
const code = "ERR_STUDIO_TYPESCRIPT_NODE_VERSION";
const message = (version: string) => `Studio TypeScript entries require Node 22.18.0 or later; found Node ${version}. Upgrade Node or use a JS build step.`;
const dirs: string[] = [];
const previousExitCode = process.exitCode;
const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-command-node-floor-")); dirs.push(root);
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", devDependencies: { tsx: "4.22.3" } }));
  writeFileSync(path.join(root, "entry.ts"), 'throw new Error("entry must not execute in preflight");\n');
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "entry", kind: "workflow", module: "./entry.ts", export: "workflow" }] }));
  return root;
}

beforeEach(() => {
  vi.resetAllMocks();
  m.worker.mockRejectedValue(new Error("synthetic-worker-start-must-not-be-reached"));
  m.ignored.mockReturnValue("kept-covers-all");
  Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
  process.exitCode = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (tty === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
  else Object.defineProperty(process.stdout, "isTTY", tty);
  process.exitCode = previousExitCode;
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("omega dev command TypeScript Node floor", () => {
  it.each(["22.13.0", "22.17.1"])("preserves the real startup refusal in plain and observed commands on Node %s", async (nodeVersion) => {
    const original = await vi.importActual<typeof import("./dev-start.js")>("./dev-start.js");
    vi.mocked(startStudioDev).mockImplementation((args, options) => original.startStudioDev(args, { ...options, nodeVersion }));
    const root = project();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(studioDevCommand(["--project", root])).rejects.toMatchObject({ code, message: message(nodeVersion) });
    expect(stderr).not.toHaveBeenCalled(); // The normal top-level CLI reports plain-command rejections.
    await studioDevCommand([...flags, "--project", root]);
    expect(stderr.mock.calls).toEqual([[`${message(nodeVersion)}\n`]]);
    expect(stdout).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(m.worker).not.toHaveBeenCalled();
    expect(m.ignored).not.toHaveBeenCalled();
    expect(m.stale).not.toHaveBeenCalled();
    expect(printStudioDevStart).not.toHaveBeenCalled();
    expect(runStudioDevInTerminal).not.toHaveBeenCalled();
    expect(existsSync(path.join(root, ".omega"))).toBe(false);
  });

  it("keeps delegated, message-only, wrong-code and forged-code errors masked without inspecting their text", async () => {
    const root = project();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const marker = "synthetic-private-startup-detail";
    const read = vi.fn(() => { throw new Error("must-not-read-delegated-fields"); });
    const accessor = new Error(marker);
    Object.defineProperty(accessor, "message", { get: read });
    Object.defineProperty(accessor, "code", { get: read });
    for (const error of [new Error(marker), new Error(message("22.17.1")),
      Object.assign(new Error(message("22.17.1")), { code: "ERR_OTHER" }),
      Object.assign(new Error(marker), { code }),
      Object.assign(new Error(marker), { code: `${code}_OTHER` }), accessor,
      new Proxy(new Error(marker), { getPrototypeOf() { throw new Error(marker); } })]) {
      stderr.mockClear();
      vi.mocked(startStudioDev).mockRejectedValueOnce(error);
      await studioDevCommand([...flags, "--project", root]);
      expect(stderr.mock.calls).toEqual([["OBS_TRANSPORT_REFUSED\n"]]);
      expect(process.exitCode).toBe(1);
    }
    expect(read).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(printStudioDevStart).not.toHaveBeenCalled();
  });

  it("rejects a frozen prototype lookalike instead of trusting instanceof plus a copied code", async () => {
    const root = project();
    const original = await vi.importActual<typeof import("./dev-start.js")>("./dev-start.js");
    const refusal = await original.startStudioDev(parseStudioDevArgs(["--project", root]), { nodeVersion: "22.17.1" }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code, message: message("22.17.1") });
    const lookalike = Object.freeze(Object.assign(Object.create(Object.getPrototypeOf(refusal)), {
      code, message: "synthetic-private-prototype-detail"
    }));
    vi.mocked(startStudioDev).mockRejectedValueOnce(lookalike);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await studioDevCommand([...flags, "--project", root]);
    expect(stderr.mock.calls).toEqual([["OBS_TRANSPORT_REFUSED\n"]]);
    expect(stdout).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each(["wait", "print"] as const)("does not pass through a Node-floor refusal from the post-start %s phase", async (phase) => {
    const root = project();
    const original = await vi.importActual<typeof import("./dev-start.js")>("./dev-start.js");
    const refusal = await original.startStudioDev(parseStudioDevArgs(["--project", root]), { nodeVersion: "22.17.1" }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code, message: message("22.17.1") });
    const close = vi.fn().mockRejectedValue(new Error("synthetic-private-cleanup-detail"));
    const wait = phase === "wait" ? Promise.reject(refusal) : Promise.resolve();
    void wait.catch(() => undefined);
    vi.mocked(startStudioDev).mockResolvedValueOnce({ server: {}, key: { origin: "existing" }, worker: {}, close, wait } as unknown as StudioDevHandle);
    if (phase === "print") vi.mocked(printStudioDevStart).mockImplementationOnce(() => { throw refusal; });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await studioDevCommand([...flags, "--project", root]);
    expect(stderr.mock.calls).toEqual([["OBS_TRANSPORT_REFUSED\n"]]);
    expect(stdout).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });
});
