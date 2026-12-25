/** A git command that the chat does not run: the person reads that it did not run, why, and that they can type it themselves. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { outsideFolderSentence } from "./own-folder-refusal.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { createRunTally } from "./tui/run-status.js";
import { formatTuiToolNotRun, whyToolDidNotRun } from "./tui/turn-error-copy.js";

let root = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-refused-git-")));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  const git = (...args: readonly string[]) =>
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@example.com",
      ...args,
    ]);
  writeFileSync(path.join(root, "a.txt"), "one\n");
  git("init", "-q", "-b", "main");
  git("add", "a.txt");
  git("commit", "-q", "-m", "one");
  git("branch", "other");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each(["git switch other", "git merge other", "git rebase other", "git stash", "git pull"])(
  "%s: not run, why, and where it works",
  async (line) => {
    const sandbox = new ReadRootSandbox({
      primaryRoot: root,
      policyOptions: { confineShell: "off" },
    });
    const error = await sandbox.run({ command: "bash", args: ["-lc", line], cwd: "." }).then(
      ({ stderr }) => stderr,
      (reason: unknown) => (reason as Error).message,
    );
    const card = formatTuiToolNotRun("shell", error)!;
    expect(card).toMatch(/^Tool shell did not run\. \[TUI-TOOL-004\]\n/u);
    expect(whyToolDidNotRun(card)).toBe("type it yourself");
    const sentence = outsideFolderSentence(card)!;
    expect(sentence).toMatch(
      /^Omega did not run it: .+ You can type it in a terminal of your own\.$/u,
    );
    expect(card).not.toMatch(/connection|retry|Say so|the person/u);
    const tally = createRunTally({});
    try {
      tally.fitTo({ columns: 60, rows: 40, calm: false, key: true });
      tally.asked("go on");
      tally.status({ busy: true, statusLabel: "thinking" });
      const step = { id: "1", name: "shell", detail: line };
      tally.step({ ...step, state: "running" });
      tally.step({ ...step, state: "failed", output: card });
      const [closing] = tally.message({
        id: "a-final",
        role: "assistant",
        text: "It did not run.",
      });
      const shown = closing!.text.replace(/\s+/gu, " ");
      expect(shown).toContain(`Not run: ${line}`);
      expect(shown).toContain("You can type it in a terminal of your own.");
      if (process.env["SHOW_ROWS"] === "1") console.log(closing!.text);
    } finally {
      tally.dispose();
      await sandbox.dispose();
    }
  },
);

it("leaves a refusal alone that the person cannot get round, and says for that one that the sandbox blocked it", () => {
  const error =
    "Sandbox command is refused: keys may hold a protected file (.env) that these words would take along. Name the files one by one, without a pattern or a folder among them.";
  const card = formatTuiToolNotRun("shell", error)!;
  expect(card).toMatch(/^Tool shell was blocked by the sandbox/u);
  expect(card).not.toContain("connection");
  expect(whyToolDidNotRun(card)).toBe("not allowed here");
});
