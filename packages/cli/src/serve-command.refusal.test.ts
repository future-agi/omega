// `omega serve` when the server refuses to start (release-candidate walk, gap G2; lead ruling on rig j-20261122t0530-e77ed5).
// The throw contract is kept: every start refusal that is not a channel's is re-thrown as the same object, and the bin's
// error printer (index.ts) prints its message and exits 1. Only Studio's module-scope refusal (code ERR_OMEGA_MODULE_SCOPE,
// module-scope.ts ModuleScopeError and project-core-entry-scope.ts ProjectCoreAdmissionError) gets one serve line first.
// The parent receives that refusal from the worker as a StudioIpcRemoteError (worker/ipc.ts:55-66: name and code kept,
// not the class), so it is matched by its code, never by class or message text. The projects are shaped as `omega init`
// writes them (omega.agent.json, no omega.studio.json), which Studio serves (manifest.ts fallback). Names are synthetic.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mintServeToken } from "@omega/agent-server";
import { ModuleScopeError } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";

const injected = vi.hoisted(() => ({ refusal: undefined as Error | undefined }));
vi.mock("@omega/agent-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/agent-server")>();
  return {
    ...actual,
    startAgentServer: async (options: Parameters<typeof actual.startAgentServer>[0]) => {
      if (injected.refusal !== undefined) throw injected.refusal;
      return actual.startAgentServer(options);
    }
  };
});
const { parseServeArgs, serveCommand } = await import("./serve-command.js");

const LINE = "omega serve: the server did not start, so nothing is being served (the reason is below).";
const STUDIO_MESSAGE = "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.";
const dirs: string[] = [];
afterEach(() => { injected.refusal = undefined; vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function initShapedProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-refusal-")); dirs.push(dir);
  writeFileSync(path.join(dir, "omega.agent.json"), JSON.stringify({ id: "sample-agent", name: "Sample Agent", instructions: "Answer briefly.", model: "echo" }));
  return dir;
}

async function serve(): Promise<{ code: number | undefined; thrown: unknown; errors: string[]; printed: string[] }> {
  const project = initShapedProject();
  vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
  const errors: string[] = [], printed: string[] = [];
  let code: number | undefined, thrown: unknown;
  try {
    code = await serveCommand(["--project", project, "--port", "0", "--store", path.join(project, "serve.sqlite")],
      { print: (line) => printed.push(line), printError: (line) => errors.push(line) });
  } catch (error) { thrown = error; }
  return { code, thrown, errors, printed };
}

/** What the parent process receives for a worker's ModuleScopeError: worker/ipc.ts StudioIpcRemoteError's own fields. */
function remoteShaped(message: string): Error {
  return Object.assign(new Error(message), { name: "ModuleScopeError", code: "ERR_OMEGA_MODULE_SCOPE", status: undefined, details: undefined });
}

describe("omega serve: a server that refuses to start", () => {
  it("an omega init project with no omega.studio.json is a project serve accepts", () => {
    const project = initShapedProject();
    expect(parseServeArgs(["--project", project]).projectPath).toBe(project);
  });

  it.each([
    ["Studio's own ModuleScopeError", () => new ModuleScopeError(STUDIO_MESSAGE)],
    ["the worker's refusal as the parent receives it (StudioIpcRemoteError fields)", () => remoteShaped(STUDIO_MESSAGE)]
  ] as const)("a Studio module-scope refusal (%s) prints one serve line, then is re-thrown as the same object", async (_label, make) => {
    injected.refusal = make();
    const result = await serve();
    expect(result.thrown).toBe(injected.refusal);
    expect(result.code).toBeUndefined();
    expect(result.errors).toEqual([LINE]);
    expect(result.printed).toEqual([]);
  });

  it("the same message without Studio's code gets no serve line: matched by code, not by text", async () => {
    injected.refusal = new Error(STUDIO_MESSAGE);
    const result = await serve();
    expect(result.thrown).toBe(injected.refusal);
    expect(result.errors).toEqual([]);
  });

  it("any other start refusal is re-thrown unchanged, with no serve line (the real server, a bad OMEGA_DEPLOYMENT_STOPPED)", async () => {
    vi.stubEnv("OMEGA_DEPLOYMENT_STOPPED", "sometimes");
    const result = await serve();
    expect(result.thrown).toBeInstanceOf(Error);
    expect((result.thrown as Error).message).toContain("OMEGA_DEPLOYMENT_STOPPED must be 1 or true");
    expect(result.code).toBeUndefined();
    expect(result.errors).toEqual([]);
    expect(result.printed).toEqual([]);
  });
});
