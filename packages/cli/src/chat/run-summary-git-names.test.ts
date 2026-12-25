import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createRunSummarySlashCommand } from "./run-summary-surface.js";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-run-summary-git-"));
  git("init", "-q");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function git(...args: string[]): string {
  return execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" });
}

/** The command that the summary shows for keeping the new files. */
async function shownCommand(): Promise<string> {
  let text = "";
  const io = { stdout: { write: (value: string) => ((text += value), true) } };
  const command = createRunSummarySlashCommand({
    io,
    json: false,
    workspaceRoot: folder,
    getDeltas: () => [],
    getBackgroundTasks: () => [],
    getSessionStartedAt: () => undefined,
  });
  await command.run("/run-summary --json", undefined as never);
  const { actions } = (JSON.parse(text) as { runSummary: { actions: { keep: string[] } } })
    .runSummary;
  expect(actions.keep).toHaveLength(1);
  expect(actions.keep[0]).toMatch(/^\/run git /u);
  return actions.keep[0]!.slice("/run ".length);
}

// Windows has no file names with `:`, `*`, `?` or a backslash.
const NAMES = [
  "a[b].ts",
  ...(process.platform === "win32" ? [] : [":(exclude)a.ts", "*", "a?.ts", "a\\b.ts"]),
];

it.each(NAMES)("the command for a file named %s takes that file only", async (name) => {
  writeFileSync(path.join(folder, name), "one\n");
  const shown = await shownCommand();
  expect(shown).toMatch(/^git --literal-pathspecs add -- /u);
  expect(shown.endsWith(` ${/[*?]/u.test(name) ? `'${name}'` : `"${name}"`}`)).toBe(true);
  for (const other of ["ab.ts", "a1.ts", "other.ts"])
    writeFileSync(path.join(folder, other), "two\n");
  execSync(shown, { cwd: folder });
  expect(git("ls-files", "-z")).toBe(`${name}\0`);
});

it("an ordinary file name stands in the command as it is", async () => {
  mkdirSync(path.join(folder, "src"));
  writeFileSync(path.join(folder, "new.ts"), "one\n");
  expect(await shownCommand()).toBe("git add -- new.ts");
});
