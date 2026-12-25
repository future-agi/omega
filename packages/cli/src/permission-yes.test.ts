/** A saved approval of `omega run --review` counts in the folder it was given in, on the computer it was given on. */
import { execFileSync } from "node:child_process";
import {
  cpSync,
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
import type { JsonObject } from "@omega/core";
import { FilePermissionStore, PermissionController } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalRulesKeyPath } from "./chat/approval-rules.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { setupCreatedWorktree } from "./chat/worktree-setup.js";
import { firstStartPath, noteFirstStart } from "./first-start.js";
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
/** From here on this test's stores are plain JSON, which is also how a file made by hand is read. */
const plain = (): unknown => vi.stubEnv("OMEGA_STORE_ENCRYPTION", "off");
function edit(folder: string, change: (grant: Record<string, unknown>) => void): void {
  const file = storeOf(folder);
  const state = JSON.parse(readFileSync(file, "utf8")) as { grants: Record<string, unknown>[] };
  for (const grant of state.grants) change(grant);
  writeFileSync(file, JSON.stringify(state));
}
const unsigned = (folder: string): void =>
  edit(folder, (grant) => {
    delete grant.metadata;
  });

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-permission-yes-")));
  mine = path.join(top, "mine");
  other = path.join(top, "other");
  mkdirSync(path.join(mine, ".omega"), { recursive: true });
  mkdirSync(other);
  for (const folder of [mine, other]) writeFileSync(path.join(folder, "readme.txt"), "a project"); // one with nothing but its .omega has moved away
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

  it.each([
    [
      "copied",
      () => cpSync(path.join(mine, ".omega"), path.join(other, ".omega"), { recursive: true }),
    ],
    ["linked", () => symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK)],
    [
      "linked as a single file",
      () => {
        mkdirSync(path.join(other, ".omega"));
        symlinkSync(storeOf(mine), storeOf(other), "file");
      },
    ],
    [
      "linked, and the folder is on the list of trusted ones",
      () => {
        symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
        const trust = { workspaceRoot: other, decision: "trusted", sessionId: "test" } as const;
        recordDirectoryTrustDecision(trust);
      },
    ],
  ])("does not count in another folder, also a trusted one: %s", async (_how, bring) => {
    await approvedIn(mine);
    bring();
    for (const trusted of [false, true]) {
      const there = await run(other, { trusted });
      expect(there.approved).toBe(false);
      expect(there.said).toContain("belongs to another folder");
      expect(there.said).toContain("omega permissions approve");
      expect(there.said).toContain("--permission-store");
      expect(there.said).not.toContain("trust-directory");
    }
    expect((await run(other, { named: true })).approved).toBe(true);
  });

  const git = (folder: string, args: string[], input?: string): string =>
    execFileSync("git", args, { cwd: folder, encoding: "utf8", ...(input ? { input } : {}) });
  /** Puts `other/.omega` in git's list as a link, as a clone has it. */
  const track = (): void => {
    git(other, ["init", "-q"]);
    const blob = git(other, ["hash-object", "-w", "--stdin"], "elsewhere").trim();
    git(other, ["update-index", "--add", "--cacheinfo", `120000,${blob},.omega`]);
  };
  const trust = (workspaceRoot: string): void =>
    void recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test" });
  /** `other` shares `mine`'s files by a link that was there, with work in `other` after it, before this release. */
  const linkedBefore = async (): Promise<void> => {
    symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
    const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
    await wait();
    const turn = { goal: "g", model: "m", workspace: other, status: "completed" as const };
    await createTrajectDbBridge({ workspaceRoot: other, autoDetect: false }).recordTurn(turn);
    await wait();
    rmSync(firstStartPath(), { force: true });
    noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
  };

  it.each(["no", "git has it"])(
    "does not count through a link that is older than this release: %s",
    async (tracked) => {
      plain();
      await linkedBefore();
      if (tracked !== "no") track();
      trust(mine);
      trust(other);
      await approvedIn(mine);
      expect((await run(other, { trusted: true })).approved).toBe(false);
      unsigned(mine);
      expect((await run(other, { trusted: true })).approved).toBe(false);
      expect((await run(mine, { trusted: true })).approved).toBe(true);
    },
  );

  it.each(["per-call", "until-revoked"])(
    "without a signature does not count behind a link that git tracks, also in a trusted folder: %s",
    async (duration) => {
      plain();
      await approvedIn(mine);
      edit(mine, (grant) => {
        delete grant.metadata;
        grant.duration = duration;
      });
      symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
      track();
      trust(other);
      const there = await run(other, { trusted: true });
      expect(there.approved).toBe(false);
      expect(there.said).toContain("belongs to another folder");
      // Given here, it is signed for this folder and counts here only.
      await approve(other);
      expect((await run(other, { trusted: true })).approved).toBe(true);
    },
  );

  /** A worktree of `mine` whose `.omega` is a link to the one of the checkout. */
  const worktree = (): string => {
    git(mine, ["init", "-q"]);
    const as = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
    git(mine, [...as, "commit", "-q", "--allow-empty", "-m", "start"]);
    const folder = path.join(top, "worktree");
    git(mine, ["worktree", "add", "-q", folder]);
    symlinkSync(path.join(mine, ".omega"), path.join(folder, ".omega"), LINK);
    return folder;
  };

  it("counts in a worktree of the project and in its checkout, in both directions, trusted or not", async () => {
    const beside = worktree();
    await approvedIn(mine);
    expect((await run(beside)).approved).toBe(true);
    await approvedIn(beside);
    expect((await run(mine)).approved).toBe(true);
  });

  it("without a signature counts in a worktree only when both folders are trusted", async () => {
    plain();
    const beside = worktree();
    await approvedIn(mine);
    unsigned(mine);
    trust(beside);
    expect((await run(beside, { trusted: true })).approved).toBe(false);
    trust(mine);
    expect((await run(beside, { trusted: true })).approved).toBe(true);
  });

  it("does not count in a worktree when git has the link", async () => {
    const beside = worktree();
    const blob = git(beside, ["hash-object", "-w", "--stdin"], "elsewhere").trim();
    git(beside, ["update-index", "--add", "--cacheinfo", `120000,${blob},.omega`]);
    await approvedIn(mine);
    expect((await run(beside)).approved).toBe(false);
  });

  it("counts in the first file that Omega links into a new worktree", async () => {
    git(mine, ["init", "-q"]);
    const as = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
    git(mine, [...as, "commit", "-q", "--allow-empty", "-m", "start"]);
    await approvedIn(mine);
    const link = [".omega/tool-permissions.json"];
    writeFileSync(path.join(mine, ".omega", "worktree.json"), JSON.stringify({ link }));
    const folder = path.join(top, "worktree");
    git(mine, ["worktree", "add", "-q", folder]);
    const setup = { sourceRoot: mine, worktreeRoot: folder, branch: "work", created: true };
    expect((await setupCreatedWorktree({ ...setup, trusted: true })).linked).toHaveLength(1);
    expect((await run(folder)).approved).toBe(true);
  });

  it("counts under every profile", async () => {
    await approvedIn(mine);
    vi.stubEnv("OMEGA_PROFILE", "work");
    expect((await run(mine)).approved).toBe(true);
  });

  it("that this computer did not sign counts in a trusted folder, or when the person names the file", async () => {
    plain();
    for (const how of [{ trusted: true }, { named: true }]) {
      await approvedIn(mine);
      unsigned(mine);
      const refused = await run(mine);
      expect(refused.approved).toBe(false);
      for (const way of [
        "omega permissions approve",
        "trust-directory trusted` in it, at a terminal,",
        "--permission-store",
      ])
        expect(refused.said).toContain(way);
      expect((await run(mine, how)).approved).toBe(true);
      rmSync(storeOf(mine));
    }
    await approvedIn(mine);
    rmSync(approvalRulesKeyPath()); // as on another computer
    expect((await run(mine)).approved).toBe(false);
    expect((await run(mine, { trusted: true })).approved).toBe(true);
  });

  it.each([
    ["arguments", { id: "ord-43" }],
    ["approvedArguments", { id: "ord-43" }],
    ["argumentScope", "any"],
    ["duration", "session"],
    ["expiresAt", "2099-01-01T00:00:00Z"],
  ])("changed after it was given does not count: %s", async (field, value) => {
    plain();
    await approvedIn(mine);
    edit(mine, (grant) => {
      grant[field] = value;
    });
    expect((await run(mine)).approved).toBe(false);
    expect((await run(mine, { id: "ord-43" })).approved).toBe(false);
  });

  it("that waits for trust because it stands is still named as such", async () => {
    plain();
    await approvedIn(mine);
    edit(mine, (grant) => {
      grant.duration = "until-revoked";
    });
    expect((await run(mine)).said).toContain("A standing grant (until-revoked) covers it");
  });
});

describe("a run that waits for the answer", () => {
  it("goes on when the approval is written some time after the question is marked as answered", async () => {
    const write = FilePermissionStore.prototype.createGrant;
    vi.spyOn(FilePermissionStore.prototype, "createGrant").mockImplementation(async function (
      this: FilePermissionStore,
      grant,
    ) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return await write.call(this, grant);
    });
    const given = await run(mine, { waitMs: 5_000, asked: () => void approve(mine) });
    expect(given.approved).toBe(true);
  });

  it("takes an answer given meanwhile in any way, and no other", async () => {
    const answer = (request: string): void =>
      void new PermissionController(new FilePermissionStore(storeOf(mine))).approve(request);
    expect((await run(mine, { waitMs: 5_000, asked: answer })).approved).toBe(true);
  });

  it("does not take what was in the file before with the same request", async () => {
    plain();
    await approvedIn(mine);
    unsigned(mine);
    const file = storeOf(mine);
    const state = JSON.parse(readFileSync(file, "utf8")) as {
      requests: Record<string, unknown>[];
      grants: Record<string, unknown>[];
    };
    state.requests[0]!.status = "pending"; // a shipped question with its answer beside it
    state.grants[0]!.approvedArguments = { id: "all" };
    writeFileSync(file, JSON.stringify(state));
    const refused = await run(mine, { waitMs: 200 });
    expect(refused.approved).toBe(false);
    const given = await run(mine, { waitMs: 5_000, asked: () => void approve(mine) });
    expect(given.approved).toBe(true);
    expect(given.arguments).toBeUndefined();
  });
});

describe("two folders whose questions a link puts into one file", () => {
  const pending = async () =>
    await new FilePermissionStore(storeOf(mine)).listRequests({ status: "pending" });
  const decide = async (folder: string, id: string): Promise<number> =>
    await permissionsCommand(["approve", id, "--permission-store", storeOf(folder), "--json"]);
  beforeEach(() => {
    symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });

  it("each have their own, which names the folder that asked and is answered there", async () => {
    await run(other);
    await run(mine);
    const [theirs, own] = await pending();
    expect(await pending()).toHaveLength(2);
    const print = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await permissionsCommand(["list", "--permission-store", storeOf(mine)]);
    const shown = print.mock.calls.map(([text]) => String(text)).join("");
    expect(shown.match(/asked in/gu)).toHaveLength(1);
    expect(shown.replace(/\s+/gu, "")).toContain(`askedin${other}`.replace(/\s+/gu, ""));
    await expect(decide(mine, theirs!.id)).rejects.toThrow(
      /was asked for in .*other\. Nothing was decided\. Run the same command in that folder\./u,
    );
    await expect(decide(other, own!.id)).rejects.toThrow(/was not asked for in this folder/u);
    expect(await decide(other, theirs!.id)).toBe(0);
    expect((await run(mine)).approved).toBe(false);
    expect((await run(other)).approved).toBe(true);
    expect(await decide(mine, own!.id)).toBe(0);
    expect((await run(mine)).approved).toBe(true);
  });

  it("a waiting run takes no answer given for the other folder", async () => {
    const answered = await run(mine, {
      waitMs: 300,
      asked: (id) => void decide(other, id).catch(() => undefined),
    });
    expect(answered.approved).toBe(false);
    const waiting = await run(other, {
      waitMs: 300,
      asked: (id) => void decide(mine, id).catch(() => undefined),
    });
    expect(waiting.approved).toBe(false);
    const right = await run(other, { waitMs: 5_000, asked: (id) => void decide(other, id) });
    expect(right.approved).toBe(true);
  });
});

it("a store is the person's own choice only when it is named", () => {
  expect(runMcpApprovalOptions(["--review"])?.storeNamed).toBe(false);
  expect(runMcpApprovalOptions(["--permission-store", "x.json"])?.storeNamed).toBe(true);
});
