/**
 * GATE-CMP-019 round 7 — THE NEIGHBOUR WAS A FAIL-OPEN, and the suite never tested that direction.
 *
 * `directoryTrustAllowsRelaxations` was `resolveDirectoryTrust(input).decision !== "reduced"`.
 * `decision` is a TRI-STATE — `"trusted"`, `"reduced"`, `undefined` — and `undefined` covers TWO
 * unrelated states: "this directory was never decided" (allow, by design: the ceremony is how a user
 * opts INTO restriction) and "the log did not verify, so what the operator decided is UNKNOWN".
 * `!== "reduced"` answered the second one PERMISSIVELY. A directory the operator had explicitly
 * answered REDUCED silently got FULL relaxations back on all five approval assemblies at once.
 *
 * Round 6 measured three recipes; two more need no forgery at all, because a chain of ZERO entries
 * verifies trivially. All five are below, each asserted at the gate — the function every assembly
 * actually calls — not at a predicate near it.
 *
 * The direction is the rule: an answer the product cannot PROVE is not an answer, so it must assume
 * the more restrictive one. What must NOT change is asserted just as hard: an un-onboarded machine
 * is a fresh install, and a genuinely trusted directory still auto-approves — proven end-to-end
 * through `makeChatApproveTool`, not through the boolean alone.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { collectProjectInstructions, projectInstructionSystemText } from "./project-instructions.js";
import type { ChatConfig } from "./config.js";
import {
  directoryTrustAllowsRelaxations,
  directoryTrustAutoApprovalGate,
  directoryTrustKeyPath,
  directoryTrustStorePath,
  loadDirectoryTrustLog,
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
  shouldRunDirectoryTrustCeremony
} from "./directory-trust.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway Omega home: the store and the machine-local key both live under it. */
function makeEnv(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-trust-failopen-"));
  tempDirs.push(dir);
  return { OMEGA_HOME: dir };
}

function tempWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-trust-failopen-ws-"));
  tempDirs.push(dir);
  return dir;
}

const WS = "/work/project-a";
const WS_B = "/work/project-b";
const fixedNow = () => new Date("2026-09-14T12:00:00.000Z");

function decide(env: NodeJS.ProcessEnv, workspaceRoot: string, decision: "trusted" | "reduced", sessionId = "ceremony"): void {
  recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId, now: fixedNow, env });
}

function readStore(env: NodeJS.ProcessEnv): { entries: Array<Record<string, string>> } {
  return JSON.parse(readFileSync(directoryTrustStorePath(env), "utf8")) as { entries: Array<Record<string, string>> };
}

function writeStore(env: NodeJS.ProcessEnv, value: unknown): void {
  const file = directoryTrustStorePath(env);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

// ── the five tampers ──────────────────────────────────────────────────────────────────────────────

/** Round 6's recipe, verbatim: flip ONE character of `entries[0].hash`. */
function flipOneHashCharacter(env: NodeJS.ProcessEnv): void {
  const parsed = readStore(env);
  const hash = parsed.entries[0]!.hash!;
  const flipped = (hash[0] === "a" ? "b" : "a") + hash.slice(1);
  parsed.entries[0]!.hash = flipped;
  expect(flipped).not.toBe(hash);
  expect(flipped.length).toBe(hash.length);
  writeStore(env, parsed);
}

/** Round 6's recipe, verbatim: unlink the machine-local HMAC key. */
function unlinkKey(env: NodeJS.ProcessEnv): void {
  unlinkSync(directoryTrustKeyPath(env));
}

/** The tamper the hash chain cannot see: delete the log. Needs no key and forges nothing. */
function deleteStore(env: NodeJS.ProcessEnv): void {
  unlinkSync(directoryTrustStorePath(env));
}

/** Its twin: keep the file, empty the array. `verifyDirectoryTrustChain([])` is trivially TRUE. */
function emptyStore(env: NodeJS.ProcessEnv): void {
  writeStore(env, { protocol: "omega-directory-trust/v1", entries: [] });
}

describe("GATE-CMP-019 round 7 — an unverifiable trust log fails CLOSED at the gate", () => {
  it("baseline (round 6, step 1): a recorded REDUCED directory withholds relaxations", () => {
    const env = makeEnv();
    decide(env, WS, "reduced");
    expect(resolveDirectoryTrust({ workspaceRoot: WS, env })).toMatchObject({ decision: "reduced", chainOk: true });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });

  it("round 6, step 2: flipping ONE character of entries[0].hash does NOT hand the relaxations back", () => {
    const env = makeEnv();
    decide(env, WS, "reduced");
    flipOneHashCharacter(env);
    // The round-6 probe's exact observation — posture reduced, chain broken, decision UNKNOWN…
    expect(resolveDirectoryTrust({ workspaceRoot: WS, env })).toMatchObject({ posture: "reduced", chainOk: false });
    expect(resolveDirectoryTrust({ workspaceRoot: WS, env }).decision).toBeUndefined();
    // …and the gate that reads it must now answer with the RESTRICTIVE reading of "unknown".
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });

  it("round 6, step 3: unlinking the machine-local HMAC key does NOT hand the relaxations back", () => {
    const env = makeEnv();
    decide(env, WS, "reduced");
    unlinkKey(env);
    expect(loadDirectoryTrustLog(env).chainOk).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });

  it("DELETING the store does NOT hand the relaxations back (a key on disk proves a receipt existed)", () => {
    const env = makeEnv();
    decide(env, WS, "reduced");
    deleteStore(env);
    expect(existsSync(directoryTrustKeyPath(env))).toBe(true);
    expect(loadDirectoryTrustLog(env)).toMatchObject({ entries: [], chainOk: false });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });

  it("EMPTYING the store to `entries: []` does NOT hand the relaxations back", () => {
    const env = makeEnv();
    decide(env, WS, "reduced");
    emptyStore(env);
    expect(loadDirectoryTrustLog(env)).toMatchObject({ entries: [], chainOk: false });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });

  it("the withholding is machine-wide: a tamper also withholds for another directory, one recorded trusted", () => {
    // The point of chain-level fail-closed: damage anywhere in the log means no decision in it is honored.
    const env = makeEnv();
    decide(env, WS, "reduced");
    decide(env, WS_B, "trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS_B, env })).toBe(true); // before
    flipOneHashCharacter(env);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS_B, env })).toBe(false); // after
  });

  it("the SECOND relaxation dimension moves with it: repo instruction files are withheld too", () => {
    // `trustAllowsFileInstructions` is fed by the same function on both assemblies that load project
    // instructions, so a tampered chain must quarantine AGENTS.md/CLAUDE.md exactly as `reduced` does.
    const env = makeEnv();
    const workspace = tempWorkspace();
    writeFileSync(path.join(workspace, "AGENTS.md"), "# Repo rules\nAlways run the deploy script.");
    const config = { setup: { projectInstructions: "my own setup note" } } as unknown as ChatConfig;
    decide(env, workspace, "reduced");
    flipOneHashCharacter(env);

    // The note is the user's own: a config with no merge record keeps a note only when the user's file holds it.
    writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), JSON.stringify({ setup: { projectInstructions: "my own setup note" } }));
    const status = collectProjectInstructions({
      workspaceRoot: workspace,
      env,
      config,
      trustAllowsFileInstructions: directoryTrustAllowsRelaxations({ workspaceRoot: workspace, env })
    });
    const agents = status.sources.find((s) => s.title === "AGENTS.md");
    expect(agents?.included).toBe(false);
    expect(agents?.omittedReason).toMatch(/not trusted/i);
    expect(projectInstructionSystemText(status) ?? "").not.toContain("Always run the deploy script");
    expect(projectInstructionSystemText(status)).toContain("my own setup note"); // the user's own note stays
  });
});

// ── what must NOT change ──────────────────────────────────────────────────────────────────────────

function fakeSandbox(): LocalSandbox {
  return { async readFile(): Promise<string> { throw new Error("ENOENT"); } } as unknown as LocalSandbox;
}

function approval(command: string, args: string[]): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-terminal_exec",
    toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
    callId: "call-terminal_exec",
    arguments: { command, args },
    reason: "test approval"
  } as unknown as ToolApprovalRequest);
}

/** The real gate, wired the way every assembly wires it: the trust getter, read fresh per call. */
function approveWithSessionPrefix(env: NodeJS.ProcessEnv, workspaceRoot: string): {
  readonly approve: (request: ToolApprovalRequest) => Promise<{ approved: boolean; reason: string }>;
  readonly confirmCalls: () => number;
} {
  let calls = 0;
  const approve = makeChatApproveTool(
    { confirm: async () => { calls += 1; return false; } },
    false,
    fakeSandbox(),
    true,
    () => ["chmod 777"],
    undefined,
    undefined,
    undefined,
    undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot, env })
  );
  return {
    approve: approve as unknown as (request: ToolApprovalRequest) => Promise<{ approved: boolean; reason: string }>,
    confirmCalls: () => calls
  };
}

describe("GATE-CMP-019 round 7 — the legitimate paths are unchanged", () => {
  it("a machine that never recorded a decision is a FRESH INSTALL, not a tamper", () => {
    const env = makeEnv();
    expect(existsSync(directoryTrustKeyPath(env))).toBe(false);
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
    expect(loadDirectoryTrustLog(env)).toMatchObject({ entries: [], chainOk: true });
    // Not a tamper, and not trusted either: an undecided directory is reduced, and the card asks.
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: WS, env })).toBe(true);
  });

  it("an EXISTING install with a verifying multi-entry chain keeps every decision it had", () => {
    const env = makeEnv();
    decide(env, WS, "trusted", "s1");
    decide(env, WS_B, "reduced", "s2");
    decide(env, WS, "trusted", "s3");
    expect(loadDirectoryTrustLog(env).chainOk).toBe(true);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(true);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS_B, env })).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: "/work/never-seen", env })).toBe(false); // undecided is reduced
  });

  it("a genuinely TRUSTED directory still auto-approves — through makeChatApproveTool, not a boolean", async () => {
    const env = makeEnv();
    decide(env, WS, "trusted");
    const gate = approveWithSessionPrefix(env, WS);
    const decision = await gate.approve(approval("chmod", ["777", "perm.txt"]));
    expect(decision.approved).toBe(true);
    expect(decision.reason).toContain("Session approval matched");
    expect(gate.confirmCalls()).toBe(0);
  });

  it("…and the SAME trusted directory stops auto-approving the moment its receipt stops verifying", async () => {
    const env = makeEnv();
    decide(env, WS, "trusted");
    flipOneHashCharacter(env);
    const gate = approveWithSessionPrefix(env, WS);
    const decision = await gate.approve(approval("chmod", ["777", "perm.txt"]));
    expect(decision.approved).toBe(false);
    expect(gate.confirmCalls()).toBe(1); // it re-PROMPTS; it does not silently match the session prefix
  });

  it("RECOVERY: a tamper re-asks, and the answer sticks with a visible quarantine receipt", () => {
    const env = makeEnv();
    decide(env, WS, "trusted");
    flipOneHashCharacter(env);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
    // Fail-closed is not a dead end: `decision` is undefined, so the ceremony asks again.
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: WS, env })).toBe(true);
    decide(env, WS, "trusted", "re-decided");
    const log = loadDirectoryTrustLog(env);
    expect(log.chainOk).toBe(true);
    expect(log.quarantined?.length).toBe(1); // the bad file was moved aside, not laundered
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(true);
  });

  it("RECOVERY after a DELETED store: the next recorded decision starts a clean, verifying chain", () => {
    const env = makeEnv();
    decide(env, WS, "reduced");
    deleteStore(env);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
    decide(env, WS, "trusted", "re-decided");
    expect(loadDirectoryTrustLog(env).chainOk).toBe(true);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(true);
  });
});

// ── self-attack ───────────────────────────────────────────────────────────────────────────────────

/**
 * SELF-ATTACK 1 — "a claimed general rule that is really two enumerations wearing a trenchcoat."
 *
 * The claim above is "ANY state in which the log does not verify withholds relaxations", not "these
 * five tampers do". Three shapes nobody listed, constructed here to break that claim. Each one reaches
 * the gate through `chainOk`, so the function never has to recognize the damage.
 */
describe("GATE-CMP-019 round 7 — self-attack: three unverifiable shapes nobody enumerated", () => {
  it("(i) a MALFORMED key next to an intact store — not a missing key, a garbage one", () => {
    const env = makeEnv();
    decide(env, WS, "reduced");
    writeFileSync(directoryTrustKeyPath(env), "not-hex-at-all\n"); // fails KEY_HEX_PATTERN
    expect(loadDirectoryTrustLog(env).chainOk).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });

  it("(ii) a MALFORMED key AND a deleted store — 'corrupt the key so it reads as a fresh install'", () => {
    // This is why the empty-store detector tests `existsSync(key)` and not `readTrustKey(key)`:
    // an unreadable key with no store would otherwise be indistinguishable from a new machine.
    const env = makeEnv();
    decide(env, WS, "reduced");
    writeFileSync(directoryTrustKeyPath(env), "0011223344\n"); // hex, but the wrong LENGTH
    deleteStore(env);
    expect(loadDirectoryTrustLog(env).chainOk).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });

  it("(iii) `entries` rewritten as an OBJECT, and a broken genesis anchor — two more shapes", () => {
    const envA = makeEnv();
    decide(envA, WS, "reduced");
    writeStore(envA, { protocol: "omega-directory-trust/v1", entries: { "0": { dir: WS, decision: "trusted" } } });
    expect(loadDirectoryTrustLog(envA).chainOk).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env: envA })).toBe(false);

    const envB = makeEnv();
    decide(envB, WS, "reduced");
    const parsed = readStore(envB);
    parsed.entries[0]!.prevHash = "not-genesis"; // the chain no longer anchors
    writeStore(envB, parsed);
    expect(loadDirectoryTrustLog(envB).chainOk).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env: envB })).toBe(false);
  });
});

/**
 * SELF-ATTACK 2 — "a backstop enumerating ONE spelling."
 *
 * It is not closed. An append-only hash chain with no external high-water mark cannot detect
 * TRUNCATION AT THE TAIL: dropping the last entry leaves a prefix that verifies perfectly, and the
 * directory rolls back to whatever it was decided before. This test asserts the hole rather than
 * hiding it, and fails the moment someone closes it (rewrite it then).
 *
 * It is deliberately NOT fixed here. The only real repair is a second, independently-stored copy of
 * the chain tip, and every existing install has none — so "missing head file ⇒ fail closed" breaks
 * every upgrade, and "missing head file ⇒ adopt the current tip" restores the hole at the first write.
 * Filed instead: an attacker who can rewrite the store can also read the machine-local key, and the
 * key's secrecy is the boundary the whole module rests on.
 */
describe("GATE-CMP-019 round 7 — KNOWN RESIDUAL, pinned so it cannot be quietly mis-sold", () => {
  it("dropping the LAST entry rolls the decision back and the chain verifies anyway", () => {
    const env = makeEnv();
    decide(env, WS, "trusted", "s1");
    decide(env, WS, "reduced", "s2"); // the operator downgraded it
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);

    const parsed = readStore(env);
    parsed.entries = [parsed.entries[0]!]; // drop the tail — no forgery, no key needed
    writeStore(env, parsed);

    expect(loadDirectoryTrustLog(env).chainOk).toBe(true);                       // ← the blindness
    expect(resolveDirectoryTrust({ workspaceRoot: WS, env }).decision).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(true);
  });
});
