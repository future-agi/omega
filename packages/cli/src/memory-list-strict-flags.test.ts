import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

// `omega memory list --workspace=ws_1` listed every workspace, where `memory search` with the same flag
// fails closed (framework audit L08-M6).
describe("omega memory list fails closed on a tenant flag it cannot read", () => {
  let tmp: string;
  let store: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-list-strict-"));
    store = path.join(tmp, "memory.json");
    for (const workspace of ["ws_1", "ws_2"]) {
      const code = await memoryCommand(
        ["put", "--store", store, "--scope", "workspace", "--workspace-id", workspace, "--importance", "0.5", "--content", `${workspace} private roadmap`, "--json"],
        { stdout: { write: () => true }, stdin: process.stdin }
      );
      expect(code).toBe(0);
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmp, { recursive: true, force: true });
  });

  async function list(args: string[]): Promise<{ code: number; json: { count?: number; records?: { workspaceId?: string }[]; ok?: boolean; error?: { code: string; message: string } } }> {
    let stdout = "";
    const code = await memoryCommand(["list", "--store", store, ...args, "--json"], { stdout: { write: (chunk: string) => ((stdout += chunk), true) }, stdin: process.stdin });
    return { code, json: JSON.parse(stdout) };
  }

  it("--workspace-id ws_1 lists one workspace (the control)", async () => {
    const r = await list(["--workspace-id", "ws_1"]);
    expect(r.code).toBe(0);
    expect(r.json.records?.map((record) => record.workspaceId)).toEqual(["ws_1"]);
  });

  it("--workspace-id=ws_1 is read as --workspace-id ws_1", async () => {
    const r = await list(["--workspace-id=ws_1"]);
    expect(r.code).toBe(0);
    expect(r.json.records?.map((record) => record.workspaceId)).toEqual(["ws_1"]);
  });

  // A tenant flag given no value passed the check, so `list` read no filter and listed every workspace.
  it.each([[[] as string[]], [["--provenance"]], [["--"]]])("--workspace-id with no value (then %j) lists nothing and exits 2", async (rest) => {
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
    const code = await memoryCommand(["list", "--store", store, "--workspace-id", ...rest], { stdout: { write: (chunk: string) => ((stdout += chunk), true) }, stdin: process.stdin });
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe("omega memory list: --workspace-id needs a value.\nNothing was run. `omega memory list --help` lists its options.\n");
  });

  // `--workspace-id ""` passed the check as the value "", so list filtered on an empty workspace id (lead ruling 428 Q2).
  it('--workspace-id "" lists nothing and exits 2 with `--workspace-id needs a value.`, as --workspace-id= does', async () => {
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
    const code = await memoryCommand(["list", "--store", store, "--workspace-id", ""], { stdout: { write: (chunk: string) => ((stdout += chunk), true) }, stdin: process.stdin });
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe("omega memory list: --workspace-id needs a value.\nNothing was run. `omega memory list --help` lists its options.\n");
    const json = await list(["--workspace-id", ""]); // list() adds --json last
    expect(json.code).toBe(2);
    expect(json.json.records).toBeUndefined();
    expect(json.json).toMatchObject({ ok: false, error: { code: "unknown-flag", problems: [{ token: "--workspace-id", flag: "--workspace-id", kind: "missing-value" }] } });
  });

  it("--workspace-id= and --workspace-id --json are refused the same way, with the problem in the JSON", async () => {
    for (const args of [["--workspace-id="], ["--workspace-id"]]) {
      const r = await list(args); // list() adds --json last
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.json.records, args.join(" ")).toBeUndefined();
      expect(r.json.error?.message, args.join(" ")).toContain("omega memory list: --workspace-id needs a value.");
    }
  });

  it.each([[["--workspace=ws_1"], "--workspace-id"], [["--workspace-idd", "ws_1"], "--workspace-id"], [["--no-such-flag", "x"], undefined]] as const)(
    "%j lists nothing and exits 2",
    async (args, suggestion) => {
      const r = await list([...args]);
      expect(r.code).toBe(2);
      expect(r.json).toMatchObject({ ok: false, error: { code: "unknown-flag" } });
      expect(r.json.records).toBeUndefined();
      if (suggestion !== undefined) expect(r.json.error?.message).toContain(`did you mean ${suggestion}?`);
    }
  );
});
