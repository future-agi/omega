/**
 * GATE-CMP-019 round 4 — a PATH is not a directory.
 *
 * The row's invariant is "run this directory reduced withholds the remembered relaxations". The trust
 * log keyed that decision by `path.resolve(workspaceRoot)`, so two spellings of one directory keyed
 * two different answers: reached through a symlink, a directory the operator had explicitly run
 * REDUCED read back as "no decision yet", which `directoryTrustAllowsRelaxations` resolves to TRUE.
 * That defeats the posture on every assembly at once — the three round 3 repaired and the web gate
 * round 4 added — without touching any of them.
 *
 * Measured on the shipped pin (9d253fe4), decision recorded for the real path:
 *   resolveDirectoryTrust(real)    -> {"decision":"reduced", ...}   allowsRelaxations = false
 *   resolveDirectoryTrust(symlink) -> {"posture":"reduced"}         allowsRelaxations = TRUE
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assessGitRootEscalation,
  directoryTrustAllowsRelaxations,
  recordDirectoryTrustDecision,
  resolveDirectoryKey,
  resolveDirectoryTrust
} from "./directory-trust.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function hermeticOmegaHome(): void {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-path-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("GATE-CMP-019 — the trust decision is keyed to the DIRECTORY, not to the route taken to it", () => {
  it("a reduced decision recorded for the real path also bites when the directory is reached by a symlink", () => {
    hermeticOmegaHome();
    const real = tempDir("omega-trust-real-");
    const link = path.join(tempDir("omega-trust-link-"), "alias");
    symlinkSync(real, link);

    recordDirectoryTrustDecision({ workspaceRoot: real, decision: "reduced", sessionId: "ceremony", env: process.env });

    expect(resolveDirectoryTrust({ workspaceRoot: real, env: process.env }).decision).toBe("reduced");
    expect(resolveDirectoryTrust({ workspaceRoot: link, env: process.env }).decision).toBe("reduced");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: real, env: process.env })).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: link, env: process.env })).toBe(false);
  });

  it("and the other way round: a decision recorded through the symlink bites on the real path", () => {
    hermeticOmegaHome();
    const real = tempDir("omega-trust-real-");
    const link = path.join(tempDir("omega-trust-link-"), "alias");
    symlinkSync(real, link);

    recordDirectoryTrustDecision({ workspaceRoot: link, decision: "reduced", sessionId: "ceremony", env: process.env });

    expect(directoryTrustAllowsRelaxations({ workspaceRoot: real, env: process.env })).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: link, env: process.env })).toBe(false);
  });

  it("the recorded key is the canonical directory, and an unresolvable path still gets a key", () => {
    const real = tempDir("omega-trust-real-");
    const link = path.join(tempDir("omega-trust-link-"), "alias");
    symlinkSync(real, link);
    expect(resolveDirectoryKey(link)).toBe(resolveDirectoryKey(real));

    const missing = path.join(real, "not-created-yet");
    expect(resolveDirectoryKey(missing)).toBe(path.resolve(missing));
  });

  it("a TRUSTED decision is not widened by this: an unrelated directory is still undecided", () => {
    hermeticOmegaHome();
    const decided = tempDir("omega-trust-decided-");
    const other = tempDir("omega-trust-other-");
    recordDirectoryTrustDecision({ workspaceRoot: decided, decision: "trusted", sessionId: "ceremony", env: process.env });

    expect(resolveDirectoryTrust({ workspaceRoot: decided, env: process.env }).decision).toBe("trusted");
    expect(resolveDirectoryTrust({ workspaceRoot: other, env: process.env }).decision).toBeUndefined();
  });
  it("the ceremony reads the SAME canonical directory as the trust key (git-root escalation is not fooled by a symlink)", () => {
    // assessGitRootEscalation compares the trust key against the git root with a string-prefix test.
    // Resolve one side and not the other and a symlinked cwd misreports the scope the ceremony prints.
    const repo = tempDir("omega-trust-repo-");
    const nested = path.join(repo, "packages", "thing");
    mkdirSync(nested, { recursive: true });
    const link = path.join(tempDir("omega-trust-link-"), "alias");
    symlinkSync(nested, link);

    const viaReal = assessGitRootEscalation({ workspaceRoot: nested, gitRoot: repo, homeDir: "/nonexistent-home" });
    const viaLink = assessGitRootEscalation({ workspaceRoot: link, gitRoot: repo, homeDir: "/nonexistent-home" });
    expect(viaReal.escalated).toBe(true);
    expect(viaLink).toEqual(viaReal);

    // ...and a git root reached by its own symlink spelling is the same repository, not an ancestor.
    const repoLink = path.join(tempDir("omega-trust-link2-"), "repo-alias");
    symlinkSync(repo, repoLink);
    expect(assessGitRootEscalation({ workspaceRoot: repo, gitRoot: repoLink, homeDir: "/nonexistent-home" }).escalated).toBe(false);
  });
});
