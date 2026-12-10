import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./index.js";

// commandApproval rules are graded against every program a line starts, not only the line's first
// word: `sh -c 'git push'` meets a `git push` rule (known issue: "Command approval rules miss shell
// one-liners").

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-approval-lines-"));
  await writeFile(path.join(root, "notes.txt"), "keep me");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("commandApproval rules inside shell lines", () => {
  it("a require-approval rule meets the program a sh -c line runs, through wrappers and nesting", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: { requireApprovalFor: ["git push"] } });
    for (const args of [
      ["-c", "git push origin main"],
      ["-c", "cd . && env git push origin main"],
      ["-c", "sh -c 'git push'"]
    ]) {
      await expect(sandbox.run({ command: "sh", args }), args.join(" ")).rejects.toThrow(
        /command-approval requires_approval .*matched require-approval rule "git push"/
      );
    }
    const ok = await sandbox.run({ command: "sh", args: ["-c", "echo fine"] });
    expect(ok.stdout.trim()).toBe("fine");
  });

  it("a deny rule refuses the line before anything in it runs", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: { deny: ["rm"] } });
    await expect(sandbox.run({ command: "sh", args: ["-c", "echo first && rm notes.txt"] })).rejects.toThrow(
      /command-approval denied .*matched deny rule "rm"/
    );
    expect(existsSync(path.join(root, "notes.txt"))).toBe(true);
  });

  it("inspectCommand reports the same refusal without running", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: { deny: ["rm"] } });
    const inspection = await sandbox.inspectCommand({ command: "sh", args: ["-c", "rm notes.txt"] });
    expect(inspection.refusal).toMatch(/command-approval denied/);
    expect(existsSync(path.join(root, "notes.txt"))).toBe(true);
  });
});
