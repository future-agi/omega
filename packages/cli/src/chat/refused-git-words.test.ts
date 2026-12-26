/** A call that the chat does not run and the person can do: they read that it did not run, why, and what to do, in both chats. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { outsideFolderSentence } from "./own-folder-refusal.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { renderToolResultCard } from "./stream-records.js";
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
  git("switch", "-q", "-c", "rules");
  mkdirSync(path.join(root, ".omega"));
  writeFileSync(path.join(root, ".omega", "hooks.json"), "{}\n");
  git("add", ".omega");
  git("commit", "-q", "-m", "two");
  git("switch", "-q", "main");
  for (const name of ["a;b", "a`b"]) git("update-ref", `refs/remotes/origin/${name}`, "other");
  git("branch", "c;d", "rules");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** The reason as the gate of a chat hands it on. Nobody is asked. */
const reasonOfTheGate = (sandbox: ReadRootSandbox, line: string): Promise<string> =>
  refusedByTheGate(sandbox, "shell", { command: line });
async function refusedByTheGate(
  sandbox: ReadRootSandbox,
  toolName: string,
  args: Readonly<Record<string, string>>,
): Promise<string> {
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: new SessionToolApprovals(),
      confirm: () => Promise.reject(new Error("asked")),
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => "default",
    () => [],
    () => true,
  );
  const request = {
    id: "r",
    callId: "c",
    toolName,
    arguments: args,
    reason: "asks",
  };
  const decision = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  expect(decision.approved).toBe(false);
  return decision.reason!;
}
const reasonOfTheSandbox = (sandbox: ReadRootSandbox, line: string): Promise<string> =>
  sandbox.run({ command: "bash", args: ["-lc", line], cwd: "." }).then(
    ({ stderr }) => stderr,
    (reason: unknown) => (reason as Error).message,
  );

/** What stands on the full screen of that width when the reply is done. */
function onTheFullScreen(columns: number, name: string, detail: string, card: string): string {
  const tally = createRunTally({});
  try {
    tally.fitTo({ columns, rows: 40, calm: false, key: true });
    tally.asked("go on");
    tally.status({ busy: true, statusLabel: "thinking" });
    const step = { id: "1", name, detail };
    tally.step({ ...step, state: "running" });
    tally.step({ ...step, state: "failed", output: card });
    const [closing] = tally.message({ id: "a-final", role: "assistant", text: "It did not run." });
    if (process.env["SHOW_ROWS"] === "1") console.log(closing!.text);
    return closing!.text;
  } finally {
    tally.dispose();
  }
}
/** What the line chat writes about the same call. */
function inTheLineChat(name: string, error: string): string {
  const text = renderToolResultCard(
    { id: "1", name, ok: false, error, content: null },
    { person: true },
  );
  if (process.env["SHOW_ROWS"] === "1") console.log(text);
  return text;
}
/** The words of rows without their frame. */
const words = (rows: string): string => rows.replace(/[│↳]/gu, " ").replace(/\s+/gu, " ").trim();

const LINES = ["git merge --no-commit other", "git rebase other", "git stash -p", "git pull"];
const TYPE_IT = "You can type it in a terminal of your own.";
const FORMS = [
  ["git switch --detach other", `that is not in the chat yet. ${TYPE_IT}`],
  ["git checkout -b new other", `that is not in the chat yet. ${TYPE_IT}`],
  ["git switch rules", "You can type it in a terminal of your own: `git switch rules`"],
  ["git checkout rules", "You can type it in a terminal of your own: `git checkout rules`"],
  ["git switch 'a;b'", `only the other side has this branch. ${TYPE_IT}`],
  ["git switch 'a`b'", `only the other side has this branch. ${TYPE_IT}`],
  ["git merge rules", "You can type it in a terminal of your own: `git merge rules`"],
  ["git merge 'c;d'", `they can start programs or allow more. ${TYPE_IT}`],
  ["git clean -fdX", `) alone. ${TYPE_IT}`],
  ["git clean -fd $PLACE", `leaves the protected files alone in this line. ${TYPE_IT}`],
  ["git stash clear", `at once, and that is not in the chat yet. ${TYPE_IT}`],
  ...LINES.map((line) => [line, TYPE_IT] as const),
] as const;
it.each([
  ...FORMS.map(([line, end]) => [line, "the gate", reasonOfTheGate, end] as const),
  ...FORMS.map(([line, end]) => [line, "the sandbox", reasonOfTheSandbox, end] as const),
])("%s, refused by %s: not run, why, and where it works", async (line, _by, reasonOf, end) => {
  const sandbox = new ReadRootSandbox({
    primaryRoot: root,
    policyOptions: { confineShell: "off" },
  });
  const error = await reasonOf(sandbox, line);
  await sandbox.dispose();
  const card = formatTuiToolNotRun("shell", error)!;
  expect(card).toMatch(/^Tool shell did not run\. \[TUI-TOOL-004\]\n/u);
  expect(whyToolDidNotRun(card)).toBe("type it yourself");
  const sentence = outsideFolderSentence(card)!;
  expect(sentence).toMatch(/^Omega did not run it: \S.{20,}/u);
  expect(sentence.endsWith(end)).toBe(true);
  expect(card).not.toMatch(/connection|retry|Say so|the person|policy|operator/u);
  for (const columns of [60, 100]) {
    const rows = onTheFullScreen(columns, "shell", line, card);
    expect(words(rows)).toContain(`Not run: ${line} (type it yourself)`);
    expect(words(rows)).toContain(sentence);
    for (const row of rows.split("\n")) expect(row.length).toBeLessThanOrEqual(columns);
  }
  const written = inTheLineChat("shell", error);
  expect(words(written)).toBe(`Not run (type it yourself) ${sentence}`);
  expect(written).not.toMatch(/failed|…/u);
  for (const row of written.split("\n")) expect(row.length).toBeLessThanOrEqual(100);
});

it.each([
  [
    "git switch rules",
    "your changes are in the way",
    /^Omega did not run it: git would stop here, because "a\.txt" has changes that are in no commit\.$/u,
  ],
  [
    "git stash && git switch other",
    "one at a time",
    /^Omega did not run it: git stash runs only .+ Omega can run its commands one after the other\.$/u,
  ],
  [
    "env git clean -fd",
    "one at a time",
    /^Omega did not run it: with other words around it, git clean could reach protected files\. Omega can run it in a line by itself\.$/u,
  ],
  [
    "git clean -fd && if true; then touch b.txt; fi",
    "one at a time",
    /^Omega did not run it: with other words around it, git clean could reach protected files\. Omega can run it in a line by itself\.$/u,
  ],
  ["git stash pop stash@{2}", "no such stash", /^Omega did not run it: there is no such stash\.$/u],
  [
    "git merge --abort",
    "nothing to end",
    /^Omega did not run it: there is nothing to end here\.$/u,
  ],
  ["git merge x", "no such branch", / there is no branch or commit x\. `git branch --all` lists/u],
] as const)("%s: what stands in the way, in a few words", async (line, few, whole) => {
  execFileSync("git", ["-C", root, "branch", "-f", "rules", "main"]);
  const commit = ["-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-qam", "three"];
  execFileSync("git", ["-C", root, "switch", "-q", "rules"]);
  writeFileSync(path.join(root, "a.txt"), "three\n");
  execFileSync("git", ["-C", root, ...commit]);
  execFileSync("git", ["-C", root, "switch", "-q", "main"]);
  writeFileSync(path.join(root, "a.txt"), "mine\n");
  const sandbox = new ReadRootSandbox({
    primaryRoot: root,
    policyOptions: { confineShell: "off" },
  });
  const card = formatTuiToolNotRun("shell", await reasonOfTheGate(sandbox, line))!;
  await sandbox.dispose();
  expect(whyToolDidNotRun(card)).toBe(few);
  expect(outsideFolderSentence(card)).toMatch(whole);
  expect(card).not.toMatch(/What works|the person|Say so/u);
});

it.each([
  ["the gate", reasonOfTheGate],
  ["the sandbox", reasonOfTheSandbox],
] as const)(
  "a branch that is not there, refused by %s: the person reads just that",
  async (_by, reasonOf) => {
    const sandbox = new ReadRootSandbox({
      primaryRoot: root,
      policyOptions: { confineShell: "off" },
    });
    const error = await reasonOf(sandbox, "git switch nowhere");
    await sandbox.dispose();
    const card = formatTuiToolNotRun("shell", error)!;
    expect(whyToolDidNotRun(card)).toBe("no such branch");
    const sentence =
      "Omega did not run it: there is no branch nowhere. `git branch --all` lists the names.";
    expect(outsideFolderSentence(card)).toBe(sentence);
    expect(card).not.toMatch(/sandbox —|connection|retry|terminal/u);
    expect(words(inTheLineChat("shell", error))).toBe(`Not run (no such branch) ${sentence}`);
  },
);

it.each(["a;b", "a|b", "a$(b)", "a`b", "-a", "a b"])(
  "names no command for a branch that cannot be typed as it stands: %s",
  (name) => {
    const card = formatTuiToolNotRun(
      "shell",
      `Sandbox command is refused: only the other side has this branch. Say so, and that the person can type it in a terminal of their own: \`git switch ${name}\``,
    )!;
    expect(outsideFolderSentence(card)).toBe(
      `Omega did not run it: only the other side has this branch. ${TYPE_IT}`,
    );
  },
);

it("a file outside the open folder: the line chat says it whole, too", async () => {
  const sandbox = new ReadRootSandbox({
    primaryRoot: root,
    policyOptions: { confineShell: "off" },
  });
  const error = await refusedByTheGate(sandbox, "file_delete", {
    path: "../outside.txt",
  });
  await sandbox.dispose();
  const written = inTheLineChat("file_delete", error);
  expect(words(written)).toMatch(
    /^Not run \(outside the open folder\) .+ lies outside the folder that is open here \(.+\.$/u,
  );
  expect(written).not.toMatch(/failed|…|policy|operator/u);
});

it("a script reads the whole reason as before", async () => {
  const sandbox = new ReadRootSandbox({
    primaryRoot: root,
    policyOptions: { confineShell: "off" },
  });
  const error = await reasonOfTheGate(sandbox, "git rebase other");
  await sandbox.dispose();
  const written = renderToolResultCard({
    id: "1",
    name: "shell",
    ok: false,
    error,
    content: null,
  });
  expect(written).toContain("shell failed: Sandbox command is refused: ");
});

it("leaves a refusal alone that the person cannot get round, and says for that one that the sandbox blocked it", () => {
  const error =
    "Sandbox command is refused: keys may hold a protected file (.env) that these words would take along. Name the files one by one, without a pattern or a folder among them.";
  const card = formatTuiToolNotRun("shell", error)!;
  expect(card).toMatch(/^Tool shell was blocked by the sandbox/u);
  expect(card).not.toContain("connection");
  expect(whyToolDidNotRun(card)).toBe("not allowed here");
});
