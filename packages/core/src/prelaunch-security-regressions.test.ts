import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { WorkspaceTransactionManager, createWorkspaceSnapshotTool } from "./workspace-transactions.js";
import { createGitBranchStore } from "./git-branch-store.js";
import { compileForgedBody } from "./forged-context.js";
import { validateAgainstSchema } from "./tool-contract.js";
import { redactSecretsInJsonValue, redactSecretsInText } from "./secret-redaction.js";
import type { JsonObject } from "./types.js";

describe("pre-launch security regressions (core)", () => {
  it("workspace_snapshot rollback refuses to write through a symlinked directory outside workspace", () => {
    const base = mkdtempSync(path.join(tmpdir(), "omega-wtxn-sec-"));
    try {
      const workspace = path.join(base, "ws");
      const outside = path.join(base, "outside");
      mkdirSync(path.join(workspace, "sub"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(path.join(workspace, "sub", "target.txt"), "original-content");
      writeFileSync(path.join(outside, "target.txt"), "outside-untouched");

      const mgr = new WorkspaceTransactionManager({ workspaceRoot: workspace });
      try {
        const tool = createWorkspaceSnapshotTool(mgr);
        expect(tool.mutating).toBe(true);

        const cp = mgr.save("before");
        rmSync(path.join(workspace, "sub"), { recursive: true, force: true });
        symlinkSync(outside, path.join(workspace, "sub"));

        const rb = mgr.rollback(cp.id);
        expect(rb.ok).toBe(true);
        // Must NOT overwrite the file outside the workspace via the symlink
        expect(readFileSync(path.join(outside, "target.txt"), "utf8")).toBe("outside-untouched");
      } finally {
        mgr.dispose();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("createGitBranchStore rejects forged capability paths that traverse outside worktree", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "omega-gitbs-sec-"));
    try {
      const repoDir = path.join(base, "repo");
      const worktreeRoot = path.join(base, "wt");
      const victim = path.join(base, "victim.txt");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(worktreeRoot, { recursive: true });
      writeFileSync(victim, "must-survive");

      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
      writeFileSync(path.join(repoDir, "README.md"), "init\n");
      execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

      const store = createGitBranchStore({
        repoDir,
        worktreeRoot,
        resolveCapability: {
          resolve: () => ({
            files: [{ path: "../../victim.txt", content: "pwned" }],
            verifyCommand: "false"
          })
        }
      });
      try {
        await store.fork(
          { id: "parent", branchRef: "main", capabilities: [] },
          "child-traversal",
          ["cap-evil"]
        );
        expect(existsSync(victim)).toBe(true);
        expect(readFileSync(victim, "utf8")).toBe("must-survive");
      } finally {
        store.cleanup();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("forged-context terminates infinite loops via VM timeout", () => {
    const fn = compileForgedBody("function loop(i) { if (i && i.hang) { for (;;) {} } return 42; }");
    expect(fn).not.toBeNull();
    expect(fn!({ hang: false })).toBe(42);
    expect(() => fn!({ hang: true })).toThrow(/timed out/i);
  }, 15_000);

  it("validateAgainstSchema caps exponential $ref fan-out without hanging", () => {
    const defs: Record<string, JsonObject> = {};
    for (let i = 0; i < 35; i += 1) {
      defs[`d${i}`] = {
        allOf: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }]
      };
    }
    defs["d35"] = { type: "object" };
    const schema: JsonObject = {
      $defs: defs,
      $ref: "#/$defs/d0"
    };
    const start = Date.now();
    const res = validateAgainstSchema({}, schema);
    const elapsed = Date.now() - start;
    expect(res.valid).toBe(false);
    expect(res.errors[0]?.message).toContain("too complex");
    expect(elapsed).toBeLessThan(3_000);
  });

  it("secret-redaction redacts authorization, cookie headers, and bare Bearer tokens", () => {
    const opaqueBearer = "Bearer opaqueTokenValue1234567890abcdef";
    const redactedObj = redactSecretsInJsonValue({
      headers: {
        authorization: opaqueBearer,
        "proxy-authorization": "Basic dXNlcjpwYXNz",
        cookie: "session=supersecretcookie123456",
        "set-cookie": "sid=anothersecretcookie7890"
      }
    }) as { headers: Record<string, string> };
    expect(redactedObj.headers["authorization"]).toBe("[redacted]");
    expect(redactedObj.headers["proxy-authorization"]).toBe("[redacted]");
    expect(redactedObj.headers["cookie"]).toBe("[redacted]");
    expect(redactedObj.headers["set-cookie"]).toBe("[redacted]");

    const redactedText = redactSecretsInText(`token: ${opaqueBearer}`);
    expect(redactedText).not.toContain("opaqueTokenValue1234567890abcdef");
    expect(redactedText).toContain("Bearer [redacted]");
  });
});
