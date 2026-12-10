import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assessGitRootEscalation,
  buildTrustCeremony,
  directoryTrustAllowsRelaxations,
  directoryTrustKeyPath,
  directoryTrustPosture,
  directoryTrustStorePath,
  DIRECTORY_TRUST_GATE_POLICY,
  DIRECTORY_TRUST_THREAT_MODEL,
  loadDirectoryTrustLog,
  recordDirectoryTrustDecision,
  resolveDirectoryKey,
  resolveDirectoryTrust,
  resolveGitRoot,
  shouldRunDirectoryTrustCeremony,
  TRUST_CONTRACT_VERSION,
  verifyDirectoryTrustChain,
} from "./directory-trust.js";

const tempDirs: string[] = [];

function makeEnv(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-trust-"));
  tempDirs.push(dir);
  return { OMEGA_HOME: dir };
}

const WS = "/work/project-a";
const WS_B = "/work/project-b";
const fixedNow = () => new Date("2026-07-05T12:00:00.000Z");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("directoryTrustAllowsRelaxations (the gate that makes 'run reduced' bite)", () => {
  it("allows relaxations ONLY when the directory's latest verified decision is trusted", () => {
    const env = makeEnv();
    // No decision recorded → relaxations WITHHELD (an undecided directory is reduced).
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
    // Explicit trusted → allowed.
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(true);
    // Explicit reduced (a different dir) → WITHHELD.
    recordDirectoryTrustDecision({ workspaceRoot: WS_B, decision: "reduced", sessionId: "s2", now: fixedNow, env });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS_B, env })).toBe(false);
    // A later downgrade of a trusted dir to reduced also withholds.
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "reduced", sessionId: "s3", now: fixedNow, env });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: WS, env })).toBe(false);
  });
});

describe("recordDirectoryTrustDecision + resolveDirectoryTrust", () => {
  it("a fresh directory is undecided and reduced (fail-safe default)", () => {
    const env = makeEnv();
    const res = resolveDirectoryTrust({ workspaceRoot: WS, env });
    expect(res.decision).toBeUndefined();
    expect(res.posture).toBe("reduced");
    expect(res.chainOk).toBe(true);
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: WS, env })).toBe(true);
  });

  it("recording 'trusted' gives full posture and stops the ceremony", () => {
    const env = makeEnv();
    const out = recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    expect(out.posture).toBe("full");
    expect(out.entry.decision).toBe("trusted");
    expect(out.entry.dir).toBe(resolveDirectoryKey(WS));
    expect(out.entry.contractVersion).toBe(TRUST_CONTRACT_VERSION);
    const res = resolveDirectoryTrust({ workspaceRoot: WS, env });
    expect(res.decision).toBe("trusted");
    expect(res.posture).toBe("full");
    expect(res.decidedAt).toBe("2026-07-05T12:00:00.000Z");
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: WS, env })).toBe(false);
    expect(directoryTrustPosture({ workspaceRoot: WS, env })).toBe("full");
  });

  it("recording 'reduced' records the decision but keeps reduced posture; it also sticks (no re-prompt)", () => {
    const env = makeEnv();
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "reduced", sessionId: "s1", now: fixedNow, env });
    const res = resolveDirectoryTrust({ workspaceRoot: WS, env });
    expect(res.decision).toBe("reduced");
    expect(res.posture).toBe("reduced");
    // A recorded "reduced" decision is not "undecided" — the ceremony must NOT re-run every launch.
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: WS, env })).toBe(false);
  });

  it("decisions are per-directory and independent", () => {
    const env = makeEnv();
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    expect(directoryTrustPosture({ workspaceRoot: WS, env })).toBe("full");
    expect(directoryTrustPosture({ workspaceRoot: WS_B, env })).toBe("reduced");
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: WS_B, env })).toBe(true);
  });

  it("the LATEST decision wins — a later 'reduced' downgrades an earlier 'trusted'", () => {
    const env = makeEnv();
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "reduced", sessionId: "s2", now: fixedNow, env });
    const res = resolveDirectoryTrust({ workspaceRoot: WS, env });
    expect(res.decision).toBe("reduced");
    expect(res.posture).toBe("reduced");
    const log = loadDirectoryTrustLog(env);
    expect(log.entries).toHaveLength(2);
    expect(log.chainOk).toBe(true);
  });

  it("stores the git root in the receipt when provided", () => {
    const env = makeEnv();
    const out = recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", gitRoot: "/work", now: fixedNow, env });
    expect(out.entry.gitRoot).toBe("/work");
  });
});

describe("integrity — hash chain, fail-closed, atomic 0600", () => {
  it("the store is written 0600 and chains verify", () => {
    const env = makeEnv();
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    const mode = statSync(directoryTrustStorePath(env)).mode & 0o777;
    expect(mode).toBe(0o600);
    const keyMode = statSync(directoryTrustKeyPath(env)).mode & 0o777;
    expect(keyMode).toBe(0o600);
    expect(verifyDirectoryTrustChain(loadDirectoryTrustLog(env).entries, env)).toBe(true);
  });

  it("a store directory an older build left 0755 loses its group/other bits on the next write", () => {
    const env = makeEnv();
    const storeDir = path.dirname(directoryTrustStorePath(env));
    mkdirSync(storeDir, { recursive: true, mode: 0o755 });
    chmodSync(storeDir, 0o755);
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    expect(statSync(storeDir).mode & 0o777).toBe(0o700);
    expect(statSync(directoryTrustStorePath(env)).mode & 0o777).toBe(0o600);
  });

  it("a hand-edited entry fails verification and is treated as undecided (fail-closed)", () => {
    const env = makeEnv();
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    const file = directoryTrustStorePath(env);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    parsed.entries[0].sessionId = "attacker"; // any field change breaks the keyed hash
    writeFileSync(file, JSON.stringify(parsed, null, 2));
    const res = resolveDirectoryTrust({ workspaceRoot: WS, env });
    expect(res.chainOk).toBe(false);
    expect(res.decision).toBeUndefined();
    expect(res.posture).toBe("reduced");
    // fail-closed re-prompts
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: WS, env })).toBe(true);
  });

  it("the next write quarantines a tampered store and starts a clean, verifying chain", () => {
    const env = makeEnv();
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env });
    const file = directoryTrustStorePath(env);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    parsed.entries[0].sessionId = "attacker";
    writeFileSync(file, JSON.stringify(parsed, null, 2));
    const out = recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "reduced", sessionId: "s2", now: fixedNow, env });
    expect(out.quarantinedTo).toBeDefined();
    const log = loadDirectoryTrustLog(env);
    expect(log.chainOk).toBe(true);
    expect(log.entries).toHaveLength(1);
    expect(log.entries[0]!.decision).toBe("reduced");
    expect(log.quarantined?.length).toBe(1);
  });

  it("a repo-shipped log cannot self-validate under a different machine key (no pre-approval)", () => {
    const envA = makeEnv();
    recordDirectoryTrustDecision({ workspaceRoot: WS, decision: "trusted", sessionId: "s1", now: fixedNow, env: envA });
    // Copy A's decisions.json into a fresh home B that has a DIFFERENT (absent) key.
    const envB = makeEnv();
    const contents = readFileSync(directoryTrustStorePath(envA), "utf8");
    const targetB = directoryTrustStorePath(envB);
    mkdirSync(path.dirname(targetB), { recursive: true });
    writeFileSync(targetB, contents);
    const res = resolveDirectoryTrust({ workspaceRoot: WS, env: envB });
    expect(res.chainOk).toBe(false);
    expect(res.posture).toBe("reduced");
  });

  it("verifyDirectoryTrustChain is trivially true for an empty log", () => {
    const env = makeEnv();
    expect(verifyDirectoryTrustChain([], env)).toBe(true);
  });

  it("unparseable JSON is fail-closed (chainOk false, empty entries)", () => {
    const env = makeEnv();
    const file = directoryTrustStorePath(env);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{ not json");
    const log = loadDirectoryTrustLog(env);
    expect(log.chainOk).toBe(false);
    expect(log.entries).toHaveLength(0);
  });
});

describe("assessGitRootEscalation (pure)", () => {
  const HOME = "/home/dev";

  it("no repo → not escalated, directory-only scope", () => {
    const a = assessGitRootEscalation({ workspaceRoot: "/work/project", homeDir: HOME });
    expect(a.escalated).toBe(false);
    expect(a.gitRoot).toBeUndefined();
    expect(a.scopeNote).toMatch(/directory only/i);
  });

  it("git root == the opened directory → not escalated", () => {
    const a = assessGitRootEscalation({ workspaceRoot: "/work/project", gitRoot: "/work/project", homeDir: HOME });
    expect(a.escalated).toBe(false);
    expect(a.gitRoot).toBe("/work/project");
  });

  it("git root ABOVE the opened directory → escalated with a reason", () => {
    const a = assessGitRootEscalation({ workspaceRoot: "/work/project/sub/dir", gitRoot: "/work/project", homeDir: HOME });
    expect(a.escalated).toBe(true);
    expect(a.reason).toMatch(/extends above/i);
    expect(a.reason).toContain("/work/project");
  });

  it("git root == home directory → escalated (unusually broad)", () => {
    const a = assessGitRootEscalation({ workspaceRoot: "/home/dev/notes", gitRoot: "/home/dev", homeDir: HOME });
    expect(a.escalated).toBe(true);
    expect(a.reason).toMatch(/home directory/i);
  });

  it("git root == filesystem root → escalated", () => {
    const a = assessGitRootEscalation({ workspaceRoot: "/srv/thing", gitRoot: "/", homeDir: HOME });
    expect(a.escalated).toBe(true);
    expect(a.reason).toMatch(/filesystem root/i);
  });
});

describe("resolveGitRoot (injectable)", () => {
  it("uses the injected runner and trims to undefined on empty", () => {
    expect(resolveGitRoot("/x", { runGit: () => "/x/repo\n".trim() })).toBe("/x/repo");
    expect(resolveGitRoot("/x", { runGit: () => "" })).toBeUndefined();
    expect(resolveGitRoot("/x", { runGit: () => undefined })).toBeUndefined();
  });
});

describe("buildTrustCeremony (pure projection)", () => {
  it("folds the directory, git assessment, and the honest copy into the model", () => {
    const model = buildTrustCeremony({ workspaceRoot: WS, gitRoot: "/work", homeDir: "/home/dev" });
    expect(model.directory).toBe(resolveDirectoryKey(WS));
    expect(model.escalation.escalated).toBe(true); // /work is above /work/project-a
    expect(model.threatModel).toBe(DIRECTORY_TRUST_THREAT_MODEL);
    expect(model.gatePolicy).toBe(DIRECTORY_TRUST_GATE_POLICY);
    expect(model.contractVersion).toBe(TRUST_CONTRACT_VERSION);
  });

  it("the ceremony copy names BOTH threats and is non-empty (contract shown)", () => {
    expect(DIRECTORY_TRUST_THREAT_MODEL.length).toBeGreaterThanOrEqual(2);
    expect(DIRECTORY_TRUST_THREAT_MODEL.join(" ")).toMatch(/prompt injection/i);
    expect(DIRECTORY_TRUST_THREAT_MODEL.join(" ")).toMatch(/git.?root/i);
    expect(DIRECTORY_TRUST_GATE_POLICY.length).toBeGreaterThanOrEqual(2);
    for (const line of [...DIRECTORY_TRUST_THREAT_MODEL, ...DIRECTORY_TRUST_GATE_POLICY]) {
      expect(line.trim().length).toBeGreaterThan(0);
    }
  });
});
