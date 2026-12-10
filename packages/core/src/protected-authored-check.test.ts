import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createProtectedAuthoredCheckExecutor, deliverableContextFor, type ShellCommandPort } from "./protected-authored-check.js";

const localShell: ShellCommandPort = async ({ command, cwd, timeoutMs }) => {
  const res = spawnSync("bash", ["-lc", command], { cwd, encoding: "utf8", timeout: timeoutMs ?? 10_000 });
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? String(res.error?.message ?? ""),
    timedOut: Boolean(res.error && /timed out/i.test(res.error.message)),
  };
};

describe("protected authored-check executor", () => {
  it("executes authored checks by shebang instead of forcing bash", async () => {
    const exec = createProtectedAuthoredCheckExecutor({ runShell: localShell });
    const res = await exec("#!/usr/bin/env python3\nprint('REALITY_VERDICT: PASS')\n");
    expect(res.stdout).toContain("REALITY_VERDICT: PASS");
    expect(res.exitCode).toBe(0);
  });

  it("returns insufficient and restores a protected deliverable when the check mutates it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-protected-check-"));
    const protectedPath = join(dir, "answer.txt");
    writeFileSync(protectedPath, "original");
    const exec = createProtectedAuthoredCheckExecutor({ runShell: localShell, protectedPaths: [protectedPath] });

    const res = await exec(`#!/usr/bin/env python3
from pathlib import Path
Path(${JSON.stringify(protectedPath)}).write_text("mutated")
print("REALITY_VERDICT: PASS")
`);

    expect(res.stdout).toContain("REALITY_VERDICT: INSUFFICIENT");
    expect(res.stderr).toContain("DELIVERABLE_MUTATION_GUARD");
    expect(readFileSync(protectedPath, "utf8")).toBe("original");
  });

  it("removes a protected path that was missing before a mutating check created it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-protected-check-"));
    const protectedPath = join(dir, "created.txt");
    const exec = createProtectedAuthoredCheckExecutor({ runShell: localShell, protectedPaths: [protectedPath] });

    const res = await exec(`#!/usr/bin/env python3
from pathlib import Path
Path(${JSON.stringify(protectedPath)}).write_text("created")
print("REALITY_VERDICT: PASS")
`);

    expect(res.stdout).toContain("REALITY_VERDICT: INSUFFICIENT");
    expect(existsSync(protectedPath)).toBe(false);
  });

  it("builds read-only deliverable context from contract deliverables", () => {
    const ctx = deliverableContextFor({ deliverables: ["/app/result.json"] });
    expect(ctx).toContain("/app/result.json");
    expect(ctx).toContain("read-only");
    expect(ctx).toContain("do not create");
  });
});
