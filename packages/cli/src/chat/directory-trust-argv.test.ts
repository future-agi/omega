/**
 * `--trust-directory` must be usable by a session with no human, and useless to everything else.
 *
 * The properties under test are the ones that make it a security-preserving answer rather than a
 * bypass: it writes the SAME receipt the overlay writes, a re-decision says so with its receipt
 * (TUI-B08), turning a recorded `reduced` into `trusted` needs a terminal and is refused under an Omega
 * tool call, and every malformed form fails closed — leaving the ceremony to run rather than inventing
 * a decision.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DIRECTORY_TRUST_ARGV_FLAG,
  applyDirectoryTrustArgv,
  readDirectoryTrustArgv
} from "./directory-trust-argv.js";
import {
  loadDirectoryTrustLog,
  resolveDirectoryTrust,
  shouldRunDirectoryTrustCeremony
} from "./directory-trust.js";

const scratch: string[] = [];

function homeEnv(): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-argv-home-"));
  scratch.push(home);
  return { OMEGA_HOME: home };
}

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-trust-argv-ws-"));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readDirectoryTrustArgv", () => {
  it("reads both spellings", () => {
    expect(readDirectoryTrustArgv(["chat", DIRECTORY_TRUST_ARGV_FLAG, "trusted"])).toEqual({ decision: "trusted" });
    expect(readDirectoryTrustArgv([`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`])).toEqual({ decision: "reduced" });
  });

  it("is absent when the flag is absent", () => {
    expect(readDirectoryTrustArgv(["chat", "--model", "gpt-5.6-terra"])).toEqual({});
  });

  it("refuses an unknown value instead of defaulting to trusted", () => {
    const result = readDirectoryTrustArgv([`${DIRECTORY_TRUST_ARGV_FLAG}=yes`]);
    expect(result.decision).toBeUndefined();
    expect(result.error).toContain("must be trusted or reduced");
  });

  it("refuses a missing value, including when the next token is another flag", () => {
    expect(readDirectoryTrustArgv([DIRECTORY_TRUST_ARGV_FLAG]).error).toContain("requires a value");
    expect(readDirectoryTrustArgv([DIRECTORY_TRUST_ARGV_FLAG, "--model"]).error).toContain("requires a value");
  });

  it("refuses two different decisions rather than picking one", () => {
    const result = readDirectoryTrustArgv([DIRECTORY_TRUST_ARGV_FLAG, "trusted", `${DIRECTORY_TRUST_ARGV_FLAG}=reduced`]);
    expect(result.decision).toBeUndefined();
    expect(result.error).toContain("two different decisions");
  });

  it("accepts the same decision repeated", () => {
    expect(readDirectoryTrustArgv([DIRECTORY_TRUST_ARGV_FLAG, "trusted", `${DIRECTORY_TRUST_ARGV_FLAG}=TRUSTED`]))
      .toEqual({ decision: "trusted" });
  });
});

describe("applyDirectoryTrustArgv", () => {
  it("records a real receipt, so the ceremony no longer runs and the posture is full", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(true);

    const result = applyDirectoryTrustArgv({ args: [DIRECTORY_TRUST_ARGV_FLAG, "trusted"], workspaceRoot, env });

    expect(result).toEqual({ recorded: "trusted" });
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(false);
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "trusted", posture: "full" });
    // The receipt is in the same hash-chained log the overlay writes, and the chain still verifies.
    const log = loadDirectoryTrustLog(env);
    expect(log.chainOk).toBe(true);
    expect(log.entries).toHaveLength(1);
  });

  it("records `reduced` as faithfully as `trusted`", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    expect(applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env }))
      .toEqual({ recorded: "reduced" });
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "reduced", posture: "reduced" });
  });

  // TUI-B08 (X15, audit FR-06 step 3) — a directory once answered `reduced` (the old Esc) kept dropping its AGENTS.md
  // on every launch: `--trust-directory trusted` was ignored in silence (decisions.json = [(1,'reduced')]).
  it("re-decides a recorded `reduced` at a terminal, and names the receipt it wrote", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });

    const second = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=trusted`], workspaceRoot, env, interactive: true });

    const log = loadDirectoryTrustLog(env);
    expect(log.chainOk).toBe(true);
    expect(log.entries.map((entry) => [entry.seq, entry.decision, entry.sessionId])).toEqual([[1, "reduced", "argv"], [2, "trusted", "argv"]]);
    const receipt = log.entries[1]!;
    expect(second).toEqual({
      recorded: "trusted",
      notice: `--trust-directory trusted: recorded for ${receipt.dir} (it was reduced) · receipt 2 at ${receipt.at} in ${path.join(env.OMEGA_HOME!, "directory-trust", "decisions.json")}`
    });
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "trusted", posture: "full" });
  });

  it("passing the decision the directory already has writes nothing", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });
    expect(applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env, interactive: true })).toEqual({});
    expect(loadDirectoryTrustLog(env).entries).toHaveLength(1);
  });

  it("refuses to turn a recorded `reduced` into `trusted` without a terminal, and writes nothing", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });

    for (const interactive of [false, undefined]) {
      const result = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=trusted`], workspaceRoot, env, ...(interactive !== undefined ? { interactive } : {}) });
      expect(result.recorded).toBeUndefined();
      expect(result.error).toBe(`--trust-directory trusted: not recorded. ${loadDirectoryTrustLog(env).entries[0]!.dir} is recorded reduced, and changing that to trusted needs you at a terminal (stdin and stdout); run omega chat there and type /trust`);
    }
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "reduced" });
    expect(loadDirectoryTrustLog(env).entries).toHaveLength(1);
  });

  it("refuses to turn a recorded `reduced` into `trusted` under an Omega tool call, even at a terminal", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });
    const toolEnv = { ...env, OMEGA_TOOL_CALL: "omega chat" };

    const result = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=trusted`], workspaceRoot, env: toolEnv, interactive: true });

    expect(result.recorded).toBeUndefined();
    expect(result.error).toContain("this launch runs under an Omega tool call (OMEGA_TOOL_CALL is set)");
    expect(loadDirectoryTrustLog(env).entries).toHaveLength(1);
  });

  it("narrowing a trusted directory to `reduced` is never refused, terminal or not", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=trusted`], workspaceRoot, env });
    const result = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env: { ...env, OMEGA_TOOL_CALL: "omega chat" } });
    expect(result.recorded).toBe("reduced");
    expect(result.notice).toContain("--trust-directory reduced: recorded for ");
    expect(result.notice).toContain("(it was trusted) · receipt 2 at ");
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "reduced" });
  });

  it("does nothing at all without the flag — the ceremony still owns the first run", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    expect(applyDirectoryTrustArgv({ args: ["chat", "--model", "gpt-5.6-terra"], workspaceRoot, env })).toEqual({});
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(true);
  });

  it("fails closed on a malformed assertion: reports it and writes nothing", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    const result = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=sure`], workspaceRoot, env });
    expect(result.recorded).toBeUndefined();
    expect(result.error).toContain("must be trusted or reduced");
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(true);
  });
});
