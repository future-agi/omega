import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type McpClient,
  type ModelProvider,
} from "@omega/core";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  approvalRulesKeyPath,
  approvalRulesPath,
  earlierRulesNotCounted,
  loadApprovalRules,
  matchApprovalRule,
  revokeApprovalRule,
  saveApprovalRule,
} from "./approval-rules.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { buildDirectoryTrustInventory } from "./directory-trust-inventory.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { firstStartPath } from "../first-start.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiApprovalDecision, TuiEventHandlers, TuiStatus } from "./tui/types.js";

const KEY = "ab".repeat(32);
const TOOL = `tool:mcp__parcel__list_parcels#sha256:${"1".repeat(64)}`;
const OTHER_TOOL = `tool:mcp__parcel__list_parcels#sha256:${"2".repeat(64)}`;
const BEFORE = "2026-12-20T10:00:00.000Z";
const TRUSTED = "2026-12-20T11:00:00.000Z";
const AFTER = "2026-12-20T12:00:00.000Z";
const UNTRUSTED = 'this folder is not trusted; after "/trust", save them again with "always".';

let root: string;
let env: NodeJS.ProcessEnv;
let work: string;

/** The file 1.9.0 writes: its own id, and hashes that do not name the workspace. */
function writeEarlierStore(
  workspace: string,
  patterns: readonly string[],
  savedAt: string | readonly string[] = AFTER,
  protocol = "omega-approval-rules/v2",
): string {
  let prevHash = "genesis";
  const rules = patterns.map((pattern, index) => {
    const createdAt = typeof savedAt === "string" ? savedAt : savedAt[index]!;
    const entry = {
      id: index + 1,
      kind: "exact-command",
      pattern,
      createdAt,
      sessionId: "s1",
      prevHash,
    };
    const hash = createHmac("sha256", Buffer.from(KEY, "hex"))
      .update(
        [protocol, String(entry.id), entry.kind, pattern, createdAt, "s1", prevHash].join("\n"),
      )
      .digest("hex");
    prevHash = hash;
    return { ...entry, hash };
  });
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  const text = `${JSON.stringify({ protocol: "omega-approval-rules/v2", rules }, null, 2)}\n`;
  writeFileSync(approvalRulesPath(workspace), text);
  return text;
}

function trust(workspace: string, at = TRUSTED): void {
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "s1",
    env,
    now: () => new Date(at),
  });
}

const asides = (workspace: string): string[] =>
  readdirSync(path.join(workspace, ".omega")).filter((name) =>
    name.startsWith("approval-rules.json."),
  );

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-earlier-rules-")));
  env = { PATH: process.env.PATH, HOME: root, OMEGA_HOME: path.join(root, "home") };
  work = path.join(root, "work");
  mkdirSync(work);
  mkdirSync(path.join(root, "home"));
  writeFileSync(approvalRulesKeyPath(env), `${KEY}\n`, { mode: 0o600 });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a rules store written before 1.10", () => {
  it("keeps its answers for commands and tools, each with its exact scope", () => {
    trust(work);
    const text = writeEarlierStore(work, ["npm test", TOOL]);
    const snapshot = loadApprovalRules(work, env);
    expect(snapshot.chainOk).toBe(true);
    expect(snapshot.rules.map((rule) => rule.pattern)).toEqual(["npm test", TOOL]);
    expect(earlierRulesNotCounted(snapshot)).toBeUndefined();
    expect(matchApprovalRule(snapshot.rules, "npm test -- --watch")).toBeUndefined();
    expect(matchApprovalRule(snapshot.rules, TOOL)?.id).toBe(2);
    expect(matchApprovalRule(snapshot.rules, OTHER_TOOL)).toBeUndefined();
    expect(readFileSync(approvalRulesPath(work), "utf8")).toBe(text); // reading changes nothing
  });

  it("carries them into this version's store on the next save", () => {
    trust(work);
    writeEarlierStore(work, ["npm test", TOOL]);
    const saved = saveApprovalRule({
      workspaceRoot: work,
      pattern: OTHER_TOOL,
      sessionId: "s2",
      env,
    });
    expect(saved).toMatchObject({ created: true, rule: { id: 3 } });
    expect([saved.quarantinedTo, saved.earlierKeptAt]).toEqual([undefined, undefined]);
    const snapshot = loadApprovalRules(work, env);
    expect(snapshot.chainOk).toBe(true);
    expect(snapshot.askedAgain).toBeUndefined();
    expect(snapshot.rules.map((rule) => [rule.id, rule.pattern])).toEqual([
      [1, "npm test"],
      [2, TOOL],
      [3, OTHER_TOOL],
    ]);
    expect(JSON.parse(readFileSync(approvalRulesPath(work), "utf8")).protocol).toBe(
      "omega-approval-rules/v3",
    );
    expect(asides(work)).toEqual([]);
  });

  it("keeps the earlier file when a save leaves out some of its answers", () => {
    trust(work, "2026-12-20T13:00:00.000Z");
    const text = writeEarlierStore(work, ["npm test", TOOL]);
    const saved = saveApprovalRule({
      workspaceRoot: work,
      pattern: "npm test",
      sessionId: "s2",
      env,
    });
    expect(saved.quarantinedTo).toBeUndefined();
    expect(saved.earlierKeptAt).toMatch(/approval-rules\.json\.before-1\.10-/);
    expect(readFileSync(path.join(work, saved.earlierKeptAt!), "utf8")).toBe(text);
    expect(loadApprovalRules(work, env)).toMatchObject({
      chainOk: true,
      rules: [{ id: 1, pattern: "npm test" }],
    });
  });

  it("counts the file an earlier release used here, whatever git and the time of the trust say, until it changes", async () => {
    trust(work, "2026-12-20T13:00:00.000Z");
    writeEarlierStore(work, ["npm test", TOOL]);
    execFileSync("git", ["init", "-q"], { cwd: work });
    execFileSync("git", ["add", "-f", ".omega/approval-rules.json"], { cwd: work });
    expect(loadApprovalRules(work, env).rules).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const firstStart = (at: string): void =>
      writeFileSync(firstStartPath(env), JSON.stringify({ version: 1, at, earlierHome: true }));
    firstStart(new Date().toISOString());
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
    firstStart("2026-12-20T12:30:00.000Z"); // the trust came after the update
    expect(loadApprovalRules(work, env).rules).toEqual([]);
    firstStart(new Date().toISOString());
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeEarlierStore(work, ["npm test", TOOL]); // written again after the update, as a pull does
    expect(loadApprovalRules(work, env).rules).toEqual([]);
  });

  it("does not count an old store whose .omega folder is linked from another place", () => {
    trust(work);
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeEarlierStore(elsewhere, [TOOL], BEFORE);
    symlinkSync(path.join(elsewhere, ".omega"), path.join(work, ".omega"));
    const later = new Date(Date.now() + 60_000);
    writeFileSync(
      firstStartPath(env),
      JSON.stringify({ version: 1, at: later.toISOString(), earlierHome: true }),
    );
    vi.useFakeTimers({ now: later.getTime() + 1_000, toFake: ["Date"] });
    try {
      expect(loadApprovalRules(work, env).rules).toEqual([]);
      rmSync(path.join(work, ".omega"));
      writeEarlierStore(work, [TOOL], BEFORE);
      expect(loadApprovalRules(work, env).rules).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count the earlier file by its age when the folder was trusted after the update", () => {
    const end = Date.now() + 60_000;
    writeEarlierStore(work, [TOOL], BEFORE);
    writeFileSync(
      firstStartPath(env),
      JSON.stringify({ version: 1, at: new Date(end).toISOString(), earlierHome: true }),
    );
    vi.useFakeTimers({ now: end + 5_000, toFake: ["Date"] });
    try {
      trust(work, new Date(end + 1_000).toISOString());
      expect(loadApprovalRules(work, env).rules).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes one of them and leaves no file aside when nothing is asked again", () => {
    trust(work);
    writeEarlierStore(work, [TOOL, OTHER_TOOL]);
    expect(revokeApprovalRule(work, 1, env)).toMatchObject({ chainOk: true, remaining: 1 });
    expect(loadApprovalRules(work, env).rules.map((rule) => rule.pattern)).toEqual([OTHER_TOOL]);
    expect(asides(work)).toEqual([]);
  });

  it("a second yes to a trusted folder changes nothing, a yes after the trust was taken back is new", async () => {
    const decide = (decision: "trusted" | "reduced", at: string): unknown =>
      recordDirectoryTrustDecision({
        workspaceRoot: work,
        decision,
        sessionId: "s1",
        env,
        now: () => new Date(at),
      });
    trust(work);
    writeEarlierStore(work, ["npm test", TOOL], [BEFORE, AFTER]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(
      firstStartPath(env),
      JSON.stringify({ version: 1, at: new Date().toISOString(), earlierHome: true }),
    );
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
    decide("trusted", "2027-01-20T13:00:00.000Z"); // after the update
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
    decide("reduced", "2027-01-20T14:00:00.000Z");
    expect(loadApprovalRules(work, env).askedAgain?.countOnceTrusted).toBe(1);
    decide("trusted", "2027-01-20T15:00:00.000Z");
    expect(loadApprovalRules(work, env).rules.map((rule) => rule.pattern)).toEqual([TOOL]);
  });

  it("revokes an answer that is asked again, and the others keep their standing", () => {
    trust(work);
    writeEarlierStore(work, ["npm test", TOOL, OTHER_TOOL]);
    execFileSync("git", ["init", "-q"], { cwd: work });
    execFileSync("git", ["add", "-f", ".omega/approval-rules.json"], { cwd: work });
    const author = [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
    ];
    execFileSync("git", [...author, "commit", "-q", "-m", "rules"], { cwd: work });
    expect(revokeApprovalRule(work, 9, env)).toEqual({ remaining: 0, chainOk: true });
    expect(revokeApprovalRule(work, 2, env)).toMatchObject({
      removed: { id: 2, pattern: TOOL },
      remaining: 2,
      chainOk: true,
    });
    const tracked = loadApprovalRules(work, env);
    expect([tracked.chainOk, tracked.rules]).toEqual([true, []]);
    expect(tracked.askedAgain?.rules.map((rule) => rule.id)).toEqual([1, 3]);
    execFileSync("git", ["rm", "-q", "--cached", ".omega/approval-rules.json"], { cwd: work });
    expect(loadApprovalRules(work, env).rules.map((rule) => rule.pattern)).toEqual([
      "npm test",
      OTHER_TOOL,
    ]);
    expect(asides(work)).toEqual([]);
  });

  it("says so when git could not be asked", () => {
    trust(work);
    writeEarlierStore(work, [TOOL]);
    execFileSync("git", ["init", "-q"], { cwd: work });
    writeFileSync(path.join(work, ".git", "config"), "[core\n"); // git refuses to read this repository
    const snapshot = loadApprovalRules(work, env);
    expect(snapshot.rules).toEqual([]);
    expect(earlierRulesNotCounted(snapshot)).toBe(
      'Omega asks once more about 1 saved approval from before 1.10: git could not be asked whether the file came with the project; "git status" here shows why; saving them again with "always" works too.',
    );
  });

  it.each([
    [
      "save",
      () => saveApprovalRule({ workspaceRoot: work, pattern: OTHER_TOOL, sessionId: "s2", env }),
    ],
    ["revoke", () => revokeApprovalRule(work, 2, env)],
    ["revoke of one asked again", () => revokeApprovalRule(work, 1, env)],
  ])("a %s that cannot be written leaves the store as it is", (_name, change) => {
    trust(work);
    const text = writeEarlierStore(work, ["npm test", TOOL], [BEFORE, AFTER]);
    const blocked = `${approvalRulesPath(work)}.tmp-${process.pid.toString(36)}`;
    mkdirSync(blocked);
    expect(change).toThrow();
    expect(readFileSync(approvalRulesPath(work), "utf8")).toBe(text);
    expect(loadApprovalRules(work, env).rules.map((rule) => rule.pattern)).toEqual([TOOL]);
    rmSync(blocked, { recursive: true });
    change();
    expect(loadApprovalRules(work, env).chainOk).toBe(true);
  });

  it("revoking one that is asked again does not make a rule older than the trust count", () => {
    trust(work, "2026-12-20T13:00:00.000Z");
    writeEarlierStore(work, ["npm test", TOOL]);
    expect(revokeApprovalRule(work, 1, env).removed?.pattern).toBe("npm test");
    const snapshot = loadApprovalRules(work, env);
    expect([snapshot.chainOk, snapshot.rules]).toEqual([true, []]);
    expect(snapshot.askedAgain?.rules.map((rule) => rule.pattern)).toEqual([TOOL]);
  });

  it.each([
    ["in a directory without a recorded trust", UNTRUSTED, () => undefined],
    [
      "older than the trust in this directory",
      "given while this folder was not trusted; save them again",
      () => trust(work, "2026-12-20T13:00:00.000Z"),
    ],
    [
      "in a directory answered as reduced",
      UNTRUSTED,
      () =>
        recordDirectoryTrustDecision({
          workspaceRoot: work,
          decision: "reduced",
          sessionId: "s1",
          env,
          now: () => new Date(TRUSTED),
        }),
    ],
  ])("does not count an answer %s", (_name, words, prepare) => {
    prepare();
    writeEarlierStore(work, [TOOL]);
    const snapshot = loadApprovalRules(work, env);
    expect(snapshot.rules).toEqual([]);
    expect(snapshot.askedAgain?.rules).toHaveLength(1);
    expect(earlierRulesNotCounted(snapshot)).toContain(words);
  });

  it("does not count a store copied from another trusted directory into one trusted later", () => {
    const other = path.join(root, "other");
    mkdirSync(other);
    trust(work, BEFORE);
    writeEarlierStore(work, [TOOL], TRUSTED);
    mkdirSync(path.join(other, ".omega"));
    writeFileSync(approvalRulesPath(other), readFileSync(approvalRulesPath(work)));
    trust(other, AFTER);
    expect(loadApprovalRules(work, env).rules).toHaveLength(1);
    expect(loadApprovalRules(other, env).rules).toEqual([]);
  });

  it("counts no answer while the folder is not trusted, and counts them again after", async () => {
    const decide = (decision: "trusted" | "reduced", at: string): unknown =>
      recordDirectoryTrustDecision({
        workspaceRoot: work,
        decision,
        sessionId: "s1",
        env,
        now: () => new Date(at),
      });
    trust(work);
    const text = writeEarlierStore(work, ["npm test", TOOL]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(
      firstStartPath(env),
      JSON.stringify({ version: 1, at: new Date().toISOString(), earlierHome: true }),
    );
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
    decide("reduced", "2026-12-20T13:00:00.000Z");
    const reduced = loadApprovalRules(work, env);
    expect([reduced.chainOk, reduced.rules]).toEqual([true, []]);
    expect(earlierRulesNotCounted(reduced)).toBe(
      'Omega asks once more about 2 saved approvals from before 1.10: this folder is not trusted now; after "/trust", answers saved while it was trusted can count again; do that before you save one with "always", which puts the earlier ones aside.',
    );
    expect(readFileSync(approvalRulesPath(work), "utf8")).toBe(text);
    decide("trusted", "2027-01-20T13:00:00.000Z"); // after the update
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
    decide("reduced", "2027-01-20T14:00:00.000Z");
    const saved = saveApprovalRule({
      workspaceRoot: work,
      pattern: OTHER_TOOL,
      sessionId: "s2",
      env,
    });
    expect(readFileSync(path.join(work, saved.earlierKeptAt!), "utf8")).toBe(text);
    decide("trusted", "2027-01-20T15:00:00.000Z");
    expect(loadApprovalRules(work, env).rules.map((rule) => rule.pattern)).toEqual([OTHER_TOOL]);
  });

  it.each([
    {
      name: "the trust was taken back",
      steps: ["trusted 11", "reduced 13"],
      shown: "2 rules saved before 1.10",
      note: "once you trust this folder, all of them can count again, and Omega then does not ask first, unless git tracks the file",
      after: ["npm test", TOOL],
    },
    {
      name: "one answer is older than the first trust",
      steps: ["trusted 11", "reduced 13"],
      savedAt: [BEFORE, AFTER],
      shown: "2 rules saved before 1.10",
      note: "once you trust this folder, 1 of them can count again, and Omega then does not ask first, unless git tracks the file; Omega asks once more about the others",
      after: [TOOL],
    },
    {
      name: "git tracks the file",
      steps: ["trusted 11", "reduced 13"],
      tracked: true,
      shown: "2 rules saved before 1.10",
      note: "can count again, and Omega then does not ask first, unless git tracks the file",
      after: [],
    },
    {
      name: "the folder was never trusted",
      steps: [],
      shown: "2 rules saved before 1.10",
      note: "Omega asks once more about them, also after you trust this folder",
      after: [],
    },
    {
      name: "the folder is trusted and one answer is older than that",
      steps: ["trusted 11"],
      savedAt: [BEFORE, AFTER],
      shown: "2 rules saved before 1.10",
      note: "1 of them counts; Omega asks once more about the others",
      after: [TOOL],
    },
    {
      name: "the folder is trusted and all count",
      steps: ["trusted 11"],
      shown: "2 rules",
      note: "the saved rules verify on this machine",
      after: ["npm test", TOOL],
    },
  ])("the question about trust says what a yes does with them: $name", async (testCase) => {
    const decide = (decision: "trusted" | "reduced", hour: string): unknown =>
      recordDirectoryTrustDecision({
        workspaceRoot: work,
        decision,
        sessionId: "s1",
        env,
        now: () => new Date(`2026-12-20T${hour}:00:00.000Z`),
      });
    for (const step of testCase.steps) {
      const [decision, hour] = step.split(" ") as ["trusted" | "reduced", string];
      decide(decision, hour);
    }
    writeEarlierStore(work, ["npm test", TOOL], testCase.savedAt);
    if (testCase.tracked === true) {
      execFileSync("git", ["init", "-q"], { cwd: work });
      execFileSync("git", ["add", "-f", ".omega/approval-rules.json"], { cwd: work });
    }
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: work, env });
    const group = inventory.groups.find((entry) => entry.kind === "approvalSettings");
    expect(group?.items).toEqual([`.omega/approval-rules.json (${testCase.shown})`]);
    expect(group?.note).toContain(testCase.note);
    decide("trusted", "15");
    expect(loadApprovalRules(work, env).rules.map((rule) => rule.pattern)).toEqual(testCase.after);
  });

  it("does not count a store that git tracks", () => {
    trust(work);
    writeEarlierStore(work, [TOOL]);
    execFileSync("git", ["init", "-q"], { cwd: work });
    expect(loadApprovalRules(work, env).rules).toHaveLength(1);
    execFileSync("git", ["add", "-f", ".omega/approval-rules.json"], { cwd: work });
    const tracked = loadApprovalRules(work, env);
    expect(tracked.rules).toEqual([]);
    expect(earlierRulesNotCounted(tracked)).toBe(
      'Omega asks once more about 1 saved approval from before 1.10: git tracks the file, so it may have come with the project; "git rm --cached .omega/approval-rules.json" lets it count again.',
    );
    execFileSync("git", ["rm", "-q", "--cached", ".omega/approval-rules.json"], { cwd: work });
    expect(loadApprovalRules(work, env).rules).toHaveLength(1);
  });

  it("refuses a changed file, and this version's entries under the earlier id", () => {
    trust(work);
    const text = writeEarlierStore(work, [TOOL]);
    writeFileSync(approvalRulesPath(work), text.replace(TOOL, OTHER_TOOL));
    expect(loadApprovalRules(work, env).chainOk).toBe(false);
    rmSync(approvalRulesPath(work));
    saveApprovalRule({ workspaceRoot: work, pattern: TOOL, sessionId: "s1", env });
    const current = readFileSync(approvalRulesPath(work), "utf8");
    const other = path.join(root, "other");
    mkdirSync(path.join(other, ".omega"), { recursive: true });
    trust(other, BEFORE); // trusted before the entry was made, so only the hash can refuse it there
    writeFileSync(
      approvalRulesPath(other),
      current.replace("omega-approval-rules/v3", "omega-approval-rules/v2"),
    );
    expect(loadApprovalRules(other, env).chainOk).toBe(false);
    writeFileSync(
      approvalRulesPath(work),
      text.replace("omega-approval-rules/v2", "omega-approval-rules/v3"),
    );
    expect(loadApprovalRules(work, env).chainOk).toBe(false);
  });

  it("reads a store of the earlier version again after going back", () => {
    trust(work);
    writeEarlierStore(work, [TOOL]);
    saveApprovalRule({ workspaceRoot: work, pattern: OTHER_TOOL, sessionId: "s2", env });
    writeEarlierStore(work, [TOOL]); // what 1.9.0 leaves after its next "always"
    expect(loadApprovalRules(work, env)).toMatchObject({
      chainOk: true,
      rules: [{ pattern: TOOL }],
    });
  });

  it("says in plain words what is asked again", async () => {
    trust(work, "2026-12-20T13:00:00.000Z");
    writeEarlierStore(work, ["npm test", TOOL]);
    vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME!);
    let out = "";
    const registry = new ChatSlashRegistry<void>();
    registry.registerAll(
      createSafetyControlSlashCommands<void>({
        io: {
          stdout: {
            write: (text: string) => {
              out += text;
              return true;
            },
          },
        },
        json: false,
        workspaceRoot: work,
        state: createDefaultChatOperatorState(),
      }),
    );
    await registry.dispatch("/permissions rules", undefined);
    const list = out;
    await registry.dispatch("/permissions revoke 1", undefined);
    vi.unstubAllEnvs();
    expect(list).toContain("approval rules: none count now.");
    expect(list).toContain("remove one for good: /permissions revoke <id>");
    expect(out.slice(list.length)).toContain(
      '✓ revoked rule #1 — "npm test" prompts again · 1 rule remains',
    );
    expect(out).toContain(
      'Omega asks once more about 2 saved approvals from before 1.10: given while this folder was not trusted; save them again with "always" in a chat at a terminal; in a script, "/approve <command>" as the first line allows a command for that chat.\n    #1  "npm test"',
    );
    expect(out).not.toMatch(/FAILED|corrupt|verification/);
    expect(existsSync(approvalRulesPath(work))).toBe(true);
  });
});

describe("the full-screen chat says what a tool card has to do with an answer from before 1.10", () => {
  it("in a trusted folder, in one that is not trusted now, and in one that never was", async () => {
    vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME!);
    trust(work);
    const server: McpClient = {
      listTools: async () => [
        {
          name: "note",
          description: "Leave a note.",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "noted" }] }),
    };
    let asked = false;
    let answered = false;
    let calls = 0;
    let cards = 0;
    let answer: TuiApprovalDecision = "always";
    const said: string[] = [];
    const status: Partial<TuiStatus>[] = [];
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"] as const,
      generate: async (request) => {
        if (!(request.tools ?? []).some(({ name }) => name === "work_note"))
          return { content: "done" };
        if (asked) {
          answered = true;
          status.length = 0;
          return { content: "done" };
        }
        asked = true;
        calls += 1;
        return {
          content: "",
          toolCalls: [{ id: `t${calls}`, name: "work_note", arguments: { text: "a" } }],
        };
      },
    };
    const chat = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: work,
        env,
        mcpClientFactory: () => server,
      },
      args: ["--model", provider.id, "--max-retries", "0", "--no-society-auto", "--session", "s"],
      workspaceRoot: work,
    });
    const nothing = (): void => undefined;
    const handlers: TuiEventHandlers = {
      onMessage: ({ text }) => void said.push(text),
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
      onStatus: (patch) => void status.push(patch),
      onApproval: ({ id }) => {
        cards += 1;
        void chat.resolveApproval(id, answer);
      },
    };
    /** One turn that calls the tool: how many cards it showed and what was said about saved answers. */
    const turn = async (): Promise<{ cards: number; said: string[] }> => {
      asked = answered = false;
      cards = said.length = 0;
      chat.submit("leave the note");
      await vi.waitFor(
        () =>
          expect(answered && status.some((s) => s.busy === false && s.settledTurn === true)).toBe(
            true,
          ),
        { timeout: 20_000 },
      );
      return {
        cards,
        said: said.filter((text) => /before 1\.10|saved rule|rule was not saved/.test(text)),
      };
    };
    const reduce = (): void =>
      void recordDirectoryTrustDecision({
        workspaceRoot: work,
        decision: "reduced",
        sessionId: "s1",
        env,
      });
    try {
      await chat.start(handlers);
      chat.setWorkflowMode?.("direct");
      chat.addMcpServer!({ name: "work", command: "noop" });
      expect((await chat.reconnectMcp!("work")).ok).toBe(true);
      expect((await turn()).cards).toBe(1);
      const key = loadApprovalRules(work, env).rules[0]!.pattern;
      expect(key).toMatch(/^tool:work_note#sha256:/);

      // Trusted, and the answer is older than the trust.
      writeEarlierStore(work, [key, "npm test"], BEFORE);
      const again = await turn();
      expect(again.cards).toBe(1);
      expect(again.said[0]).toBe(
        'Omega asks once more about answers saved before 1.10 · "always" saves this one again',
      );
      expect(again.said[1]).toMatch(
        /^✓ saved rule #1 .* · Omega asks once more about the other answers saved before 1\.10 \(kept in \.omega[\\/]approval-rules\.json\.before-1\.10-/,
      );
      expect(asides(work)).toHaveLength(1);
      expect(await turn()).toEqual({ cards: 0, said: [] });

      // Not trusted now: the answer from the trusted time can count again, the older one cannot.
      answer = "once";
      reduce();
      writeEarlierStore(work, [key]);
      expect(await turn()).toEqual({
        cards: 1,
        said: ['Answers saved before 1.10 can count again after "/trust"'],
      });
      writeEarlierStore(work, [key], BEFORE);
      expect(await turn()).toEqual({
        cards: 1,
        said: ['Answers saved before 1.10: "/trust" first, then "always" saves this one again'],
      });
      writeEarlierStore(work, [OTHER_TOOL]);
      expect(await turn()).toEqual({ cards: 1, said: [] });

      trust(work, new Date().toISOString());
      writeEarlierStore(work, [key]);
      expect(await turn()).toEqual({ cards: 0, said: [] });

      // Behind a link to another project: "always" lasts for the session, and the file there stays as it is.
      answer = "always";
      const other = path.join(root, "other");
      mkdirSync(other);
      writeFileSync(path.join(other, "readme.txt"), "other");
      const theirs = writeEarlierStore(other, [key]);
      rmSync(path.join(work, ".omega"), { recursive: true });
      symlinkSync(path.join(other, ".omega"), path.join(work, ".omega"), "junction");
      const linked = await turn();
      const wayOut = "To save answers for this folder, replace the link with a folder of its own";
      expect(linked.cards).toBe(1);
      expect(linked.said).toEqual([
        `Answers saved before 1.10 do not count here: ".omega" is a link to another project. ${wayOut}`,
        expect.stringMatching(
          /^Approved for this session only\. The rule was not saved: .*approval-rules\.json is a link to /,
        ),
      ]);
      expect(linked.said[1]).toContain(wayOut);
      expect((await turn()).cards).toBe(0);
      expect(readFileSync(approvalRulesPath(other), "utf8")).toBe(theirs);
      expect(calls).toBe(9);
    } finally {
      await (chat.shutdown?.() ?? Promise.resolve(chat.stop()));
      vi.unstubAllEnvs();
    }
  }, 120_000);
});
