/**
 * `confinedDeletePrograms` — `rm` is ASKED about, not refused, but only while the shell is kernel-
 * confined. Release persona simulation (coder-py-cli): a routine test line that cleaned up a temp
 * database with `rm` was refused outright ("Sandbox command is denied by policy: rm") and the user's
 * task could not be verified. Under active confinement the kernel keeps writes in the workspace and
 * `.git` write-denied, so committed work stays restorable (untracked or uncommitted files an `rm`
 * deletes do not — hence asked every time): the sandbox reports the line as
 * `confined_file_delete` (a gate must ask, every time) and runs it once asked. Without confinement
 * (Linux today, `confineShell:"off"`) nothing changes: `rm` is refused.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";

const DENIED = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
const PROTECTED = [".git", ".env", ".ssh", "secrets", ".omega"];

let root = "";

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-confined-delete-"));
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, ".git", "config"), "[core]\n");
  await writeFile(path.join(root, ".env"), "SECRET=1\n");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function sandboxFor(confineShell: LocalSandboxPolicy["confineShell"], confinedDeletePrograms: readonly string[] | null = ["rm"]): LocalSandbox {
  return new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    env: { HOME: root },
    commandDenylist: DENIED,
    antiLeak: { forbiddenPaths: PROTECTED },
    ...(confineShell !== undefined ? { confineShell } : {}),
    ...(confinedDeletePrograms !== null ? { confinedDeletePrograms } : {})
  });
}

const line = (sandbox: LocalSandbox, text: string) => sandbox.inspectCommand({ command: "bash", args: ["-lc", text] });

describe("confined delete programs — confinement INACTIVE: rm stays refused", () => {
  it.each(["rm tmp.db", "python3 t.py && rm tmp.db", "find . -name '*.db' -delete", "echo tmp.db | xargs rm"])("%s → refused", async (text) => {
    const sandbox = sandboxFor("off");
    expect(sandbox.describeConfinement().shell.writeConfinement).not.toBe("enforced");
    const inspection = await line(sandbox, text);
    expect(inspection.refusal).toMatch(/^Sandbox command is denied by policy: rm/u);
    expect(inspection.unresolved.map((entry) => entry.factor)).not.toContain("confined_file_delete");
  });

  it("refuses at run(): the file survives", async () => {
    await writeFile(path.join(root, "keep.db"), "x");
    await expect(sandboxFor("off").run({ command: "bash", args: ["-lc", "rm keep.db"] })).rejects.toThrow(/denied by policy: rm/u);
    expect(existsSync(path.join(root, "keep.db"))).toBe(true);
  });
});

describe.runIf(process.platform === "darwin")("confined delete programs — confinement ACTIVE (macOS seatbelt): rm asks", () => {
  it("reports rm as confined_file_delete instead of refusing it — through wrappers and find -delete too", async () => {
    const sandbox = sandboxFor("auto");
    expect(sandbox.describeConfinement().shell.writeConfinement).toBe("enforced");
    for (const text of ["rm tmp.db", "python3 t.py && rm tmp.db", "find . -name '*.db' -delete", "echo tmp.db | xargs rm"]) {
      const inspection = await line(sandbox, text);
      expect(inspection.refusal, text).toBeUndefined();
      expect(inspection.unresolved.map((entry) => entry.factor), text).toContain("confined_file_delete");
    }
    const direct = await sandbox.inspectCommand({ command: "rm", args: ["tmp.db"] });
    expect(direct.refusal).toBeUndefined();
    expect(direct.unresolved.map((entry) => entry.factor)).toContain("confined_file_delete");
    // The card's detail says what .git protects and what it does not.
    const detail = direct.unresolved.find((entry) => entry.factor === "confined_file_delete")?.detail ?? "";
    expect(detail).toContain("committed work can be restored");
    expect(detail).toContain("untracked or uncommitted files");
    expect(detail).not.toContain("stays recoverable");
  });

  it("every OTHER denylisted program is still refused, and so is a protected path", async () => {
    const sandbox = sandboxFor("auto");
    expect((await line(sandbox, "rm tmp.db && sudo ls")).refusal).toMatch(/denied by policy: sudo/u);
    expect((await line(sandbox, "dd if=/dev/zero of=x count=1")).refusal).toMatch(/denied by policy: dd/u);
    expect((await line(sandbox, "rm -rf .git")).refusal).toMatch(/protected path: \.git/u);
  });

  it("runs once asked: the file is gone (run() no longer refuses it)", async () => {
    const sandbox = sandboxFor("auto");
    await writeFile(path.join(root, "tmp.db"), "x");
    const result = await sandbox.run({ command: "bash", args: ["-lc", "rm tmp.db"] });
    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(root, "tmp.db"))).toBe(false);
    expect(existsSync(path.join(root, ".git", "config"))).toBe(true);
  });

  it("a policy without confinedDeletePrograms keeps refusing rm even under confinement", async () => {
    const sandbox = sandboxFor("auto", null);
    expect((await line(sandbox, "rm tmp.db")).refusal).toMatch(/denied by policy: rm/u);
  });
});
