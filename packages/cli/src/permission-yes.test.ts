/** A saved approval of `omega run --review` counts in the folder it was given in, on the computer it was given on. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@omega/core";
import { FilePermissionStore, PermissionController } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { firstStartPath, noteFirstStart } from "./first-start.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { permissionsCommand } from "./permissions-command.js";
import { createRunMcpApprovalHandler, runMcpApprovalOptions } from "./run-mcp.js";

const LINK = process.platform === "win32" ? "junction" : "dir";
const agent = { id: "orders", name: "Orders", instructions: "Orders.", model: "scripted" };
let top: string;
/** The folder an approval is given in, and another one. */
let mine: string;
let other: string;

const storeOf = (folder: string): string => path.join(folder, ".omega", "tool-permissions.json");
interface Run {
  readonly trusted?: boolean;
  readonly named?: boolean;
  readonly waitMs?: number;
  readonly id?: string;
  /** Called with the id of the request the run has queued. */
  readonly asked?: (request: string) => void;
}
let runs = 0;
/** One gated call of `omega run --review` in `folder`; no two runs have the same id, nor two calls. */
async function run(folder: string, how: Run = {}) {
  let said = "";
  runs += 1;
  const ask = createRunMcpApprovalHandler({
    storePath: storeOf(folder),
    trustAllowsAutoApprovals: () => how.trusted === true,
    storeNamed: how.named === true,
    waitMs: how.waitMs ?? 0,
    stderr: (text) => {
      said += text;
      how.asked?.(/request (perm_req_[\w-]+)/u.exec(text)![1]!);
    },
  });
  const args: JsonObject = { id: how.id ?? "ord-42" };
  const decision = await ask(
    { id: "a", toolName: "orders_cancel", callId: `c${runs}`, arguments: args, reason: "gated" },
    { runId: `r${runs}`, traceId: "t", sessionId: `s${runs}`, agent },
  );
  return { approved: decision.approved, arguments: decision.arguments, said };
}
/** `omega permissions approve` in `folder`, for the call its last run queued. */
async function approve(folder: string, ...flags: string[]): Promise<void> {
  const [request] = await new FilePermissionStore(storeOf(folder)).listRequests({
    status: "pending",
  });
  const args = ["approve", request!.id, "--permission-store", storeOf(folder), "--json", ...flags];
  expect(await permissionsCommand(args)).toBe(0);
}
async function approvedIn(folder: string, ...flags: string[]): Promise<void> {
  expect((await run(folder)).approved).toBe(false);
  await approve(folder, ...flags);
}

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-permission-yes-")));
  mine = path.join(top, "mine");
  other = path.join(top, "other");
  mkdirSync(path.join(mine, ".omega"), { recursive: true });
  mkdirSync(other);
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("a saved approval", () => {
  it("lets one call run in the folder it was given in, trusted or not", async () => {
    for (const trusted of [false, true]) {
      await approvedIn(mine);
      expect((await run(mine, { trusted, id: "ord-43" })).approved).toBe(false);
      expect((await run(mine, { trusted })).approved).toBe(true);
      expect((await run(mine, { trusted })).approved).toBe(false);
      rmSync(storeOf(mine));
    }
  });

  it("counts in every folder that shares it by a link the person made before this release", async () => {
    symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
    const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
    await wait();
    const turn = { goal: "g", model: "m", workspace: other, status: "completed" as const };
    await createTrajectDbBridge({ workspaceRoot: other, autoDetect: false }).recordTurn(turn);
    await wait();
    rmSync(firstStartPath(), { force: true });
    noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
    await wait();
    await approvedIn(mine);
    expect((await run(other)).approved).toBe(true);
    await approvedIn(other);
    expect((await run(mine)).approved).toBe(true);
  });

  it("counts in both folders that share it by a link git does not track, in whichever it is given", async () => {
    symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
    execFileSync("git", ["init", "-q"], { cwd: other });
    recordDirectoryTrustDecision({ workspaceRoot: other, decision: "trusted", sessionId: "test" });
    await approvedIn(mine);
    expect((await run(other)).approved).toBe(true);
    await approvedIn(other);
    expect((await run(mine)).approved).toBe(true);
  });

  it("counts in a worktree of a trusted checkout that shares it by a link", async () => {
    const inMine = (...args: string[]): unknown => execFileSync("git", args, { cwd: mine });
    inMine("init", "-q");
    inMine("-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "a", "--allow-empty");
    inMine("worktree", "add", "-q", "--detach", other);
    symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
    recordDirectoryTrustDecision({ workspaceRoot: mine, decision: "trusted", sessionId: "t" });
    await approvedIn(mine);
    expect((await run(other)).approved).toBe(true);
  });
});

describe("a run that waits for the answer", () => {
  it("takes an answer given meanwhile in any way, and no other", async () => {
    const answer = (request: string): void =>
      void new PermissionController(new FilePermissionStore(storeOf(mine))).approve(request);
    expect((await run(mine, { waitMs: 5_000, asked: answer })).approved).toBe(true);
  });
});

it("a store is the person's own choice only when it is named", () => {
  expect(runMcpApprovalOptions(["--review"])?.storeNamed).toBe(false);
  expect(runMcpApprovalOptions(["--permission-store", "x.json"])?.storeNamed).toBe(true);
});
