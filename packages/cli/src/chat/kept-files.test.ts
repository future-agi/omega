import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createBaselineBashTools,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type ModelProvider,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keepWhatIsTold, keptInChat, keptLine, keptWithTyped } from "./kept-files.js";
import { redactVisibleCredentialAndPathText } from "./sensitive-text-redaction.js";

let project: string;
let home: string;
let sandbox: LocalSandbox;

beforeEach(() => {
  project = mkdtempSync(path.join(tmpdir(), "omega-kept-project-"));
  home = mkdtempSync(path.join(tmpdir(), "omega-kept-home-"));
  const git = (...args: readonly string[]) =>
    execFileSync("git", [
      "-C",
      project,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e.invalid",
      ...args,
    ]);
  git("init", "--quiet");
  writeFileSync(path.join(project, "a.js"), "one\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "one");
  writeFileSync(path.join(project, "a.js"), "two, in no commit\n");
  sandbox = ownFolder();
});
afterEach(async () => {
  await sandbox.dispose();
  for (const folder of [project, home]) rmSync(folder, { recursive: true, force: true });
});

/** On a Linux host without a runtime directory of the user a sandbox has no folder of its own (sandbox-temp-directory.ts). */
const ownFolder = (): LocalSandbox =>
  new LocalSandbox({ mode: "local", root: project, env: { XDG_RUNTIME_DIR: home } });

const shell = (command: string): ModelResponse => ({
  content: "",
  toolCalls: [{ id: `c${Math.random()}`, name: "shell", arguments: { command } }],
});

/** One message of a chat with these steps of the model; `$DIR` in an answer is the folder of the sandbox. */
async function chat(...steps: readonly (ModelResponse | string)[]) {
  const seen: string[] = [];
  let step = 0;
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    async generate({ messages }) {
      seen.push(JSON.stringify(messages.at(-1)?.content));
      const now = steps[step++] ?? "Done.";
      const folder = sandbox.describeTempDirectory().path ?? "";
      return typeof now === "string" ? { content: now.replaceAll("$DIR", folder) } : now;
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(
      createBaselineBashTools({ loginShell: false }).find(({ name }) => name === "shell")!,
    ),
    sandboxFactory: () => sandbox,
    disposeSandbox: false,
    approveTool: async () => ({ approved: true, reason: "the person says yes" }),
  } as never);
  keepWhatIsTold(runtime, { OMEGA_HOME: home });
  const { id } = await runtime.run(
    {
      id: "a",
      name: "A",
      instructions: "Work.",
      model: "fixture",
      tools: ["shell"],
      sandbox: { mode: "local" },
    } as never,
    { input: "save my changes as a patch", sessionId: "this-chat" } as never,
    { rawStringToolResults: true },
  );
  return { line: keptLine(id), seen, again: keptLine(id) };
}

/** The folder of the day, beside the list of the chats. */
function dayFolder(): string | undefined {
  const kept = path.join(home, "kept");
  const day = existsSync(kept) ? readdirSync(kept).find((name) => name.startsWith("2")) : undefined;
  return day === undefined ? undefined : path.join(kept, day);
}

/** The copies, by their place in it. */
function copies(): Record<string, string> {
  const folder = dayFolder();
  if (folder === undefined) return {};
  return Object.fromEntries(
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return [path.relative(folder, file), readFileSync(file, "utf8")];
      }),
  );
}

const LINE = (place: string): RegExp =>
  new RegExp(
    `^Kept for you: \\S*/kept/\\d{4}-\\d\\d-\\d\\d/${place}\\. The place it was in is emptied when you leave\\.$`,
    "u",
  );

describe.skipIf(process.platform === "win32")(
  "work that was saved in the folder of the commands",
  () => {
    it("is there after the chat, as a person asked for it on 26 December 2026", async () => {
      const { line, again } = await chat(
        shell('git diff HEAD > "$TMPDIR/mine.patch"'),
        shell("git reset --hard HEAD"),
        "The changes were saved as a patch at:\n\n```text\n$DIR/mine.patch\n```",
      );
      expect(readFileSync(path.join(project, "a.js"), "utf8")).toBe("one\n");
      await sandbox.dispose();
      expect(copies()).toEqual({ "mine.patch": expect.stringContaining("+two, in no commit") });
      expect(line).toMatch(LINE("mine\\.patch"));
      expect(again).toBeUndefined();
      expect(statSync(path.join(home, "kept")).mode & 0o077).toBe(0);
    });

    it("is kept when work was thrown away, also when no answer names it: files and folders, no caches", async () => {
      const { line } = await chat(
        shell(
          'mkdir -p "$TMPDIR/backup/node_modules/x" "$TMPDIR/npm-cache" && cp a.js "$TMPDIR/backup/" && echo 1 > "$TMPDIR/backup/node_modules/x/i.js" && echo 1 > "$TMPDIR/npm-cache/i"',
        ),
        shell('git diff HEAD > "$TMPDIR/x" && git checkout -- a.js'),
        "All is as before.",
      );
      expect(copies()).toEqual({
        x: expect.stringContaining("+two"),
        [path.join("backup", "a.js")]: "two, in no commit\n",
      });
      expect(line).toMatch(
        /^Kept for you: (?:backup, x|x, backup) in \S+\. The place they were in is emptied/u,
      );
    });

    it("is kept when the rest of that line fails", async () => {
      await chat(
        shell('git diff HEAD > "$TMPDIR/work.patch"; git reset --hard; exit 1'),
        "I saved your changes and took them back. The tests fail.",
      );
      expect(copies()).toEqual({ "work.patch": expect.stringContaining("+two") });
    });

    it("is kept before such a command begins: whoever stops it in the middle has the copy", async () => {
      let during: Record<string, string> = {};
      const run = sandbox.run.bind(sandbox);
      sandbox.run = async (command) => {
        if (JSON.stringify(command.args).includes("reset --hard")) during = copies();
        return await run(command);
      };
      await chat(shell('git diff HEAD > "$TMPDIR/mine.patch"'), shell("git reset --hard"), "Done.");
      expect(Object.keys(during)).toEqual(["mine.patch"]);
    });

    it("is kept from a folder of its own, but no log and no empty file", async () => {
      const { line } = await chat(
        shell(
          'd=$(mktemp -d "$TMPDIR/work.XXXX") && git diff HEAD > "$d/mine.patch"; echo 1 > "$TMPDIR/build.log"; : > "$TMPDIR/empty.txt"',
        ),
        shell("git reset --hard HEAD"),
        "The patch is mine.patch.",
      );
      // Once: the answer names a file of the folder that is kept already.
      expect(Object.entries(copies())).toEqual([
        [expect.stringMatching(/^work\.\w+\/mine\.patch$/u), expect.stringContaining("+two")],
      ]);
      expect(line).toMatch(LINE("work\\.\\w+"));
    });

    it.each([
      ["git reset --hard HEAD", true],
      ["git clean -fd", true],
      ["git checkout -- a.js", true],
      ["git checkout a.js", true],
      ["git checkout .", true],
      ["git restore a.js", true],
      ["git restore --staged --worktree a.js", true],
      ["git switch -f main", true],
      ["git stash drop", true],
      ["git rm -f a.js", true],
      ['git apply -R "$TMPDIR/x.patch"', true],
      ['patch -R -p1 < "$TMPDIR/x.patch"', true],
      ["git show HEAD:a.js > a.js", true],
      ["git checkout -b fix", false],
      ["git checkout main", false],
      ["git switch main", false],
      ["git restore --staged a.js", false],
      ["git rm --cached a.js", false],
      ["git reset HEAD a.js", false],
      ["git stash", false],
      ["git show HEAD", false],
      ["git apply x.patch", false],
    ])("knows whether work is thrown away, also by the person: %s", async (command, isGone) => {
      await sandbox.run({ command: "bash", args: ["-c", 'echo 1 > "$TMPDIR/mine.txt"'] });
      const line = keptWithTyped(command, { OMEGA_HOME: home });
      if (isGone) expect(line).toMatch(LINE("mine\\.txt"));
      else expect(line).toBeUndefined();
      expect(Object.keys(copies())).toEqual(isGone ? ["mine.txt"] : []);
    });

    it.each([
      ["$TMPDIR/out.csv", "out.csv"],
      ["`${TMPDIR}/out.csv`", "out.csv"],
      ["the file `out.csv`", "out.csv"],
      ["$TMPDIR/part/b.txt", "b.txt"],
      ["the list in b.txt", "b.txt"],
      ["the folder $TMPDIR/part", path.join("part", "b.txt")],
      ["the difference is in a.diff.", "a.diff"],
      ["$TMPDIR/my last notes.md", "my last notes.md"],
    ])("is kept when the answer says %s", async (words, copy) => {
      await chat(
        shell(
          'mkdir "$TMPDIR/part"; cd "$TMPDIR"; echo 1 > out.csv; echo 2 > part/b.txt; echo 3 > cache; echo 4 > a.diff; echo 5 > "my last notes.md"',
        ),
        `It is ready: ${words}`,
      );
      expect(Object.keys(copies())).toEqual([copy]);
    });

    it("is not kept when it is only a log or a cache, or a file of the project has that name", async () => {
      const { line } = await chat(
        shell(
          'echo 1 > "$TMPDIR/build.log"; echo 2 > "$TMPDIR/a.js"; echo 3 > "$TMPDIR/package.json"',
        ),
        "The tests pass. I changed src/a.js and package.json. Rebuild.log is gone, `/other/build.log` too.",
      );
      expect(copies()).toEqual({});
      expect(line).toBeUndefined();
    });

    it("is not lost to a second one of the same name: only a file that has grown takes the place of its copy", async () => {
      const first = await chat(
        shell('echo first > "$TMPDIR/mine.patch"'),
        "See $TMPDIR/mine.patch",
      );
      const grown = await chat(shell('echo more >> "$TMPDIR/mine.patch"'), "I added a line.");
      expect(first.line).toMatch(LINE("mine\\.patch"));
      expect(grown.line).toBeUndefined();
      expect(copies()).toEqual({ "mine.patch": "first\nmore\n" });
      await chat(
        shell(': > "$TMPDIR/mine.patch"'),
        "There is nothing to save in $TMPDIR/mine.patch",
      );
      expect(copies()).toEqual({ "mine.patch": "first\nmore\n" });
      const second = await chat(
        shell('echo second > "$TMPDIR/mine.patch"'),
        "See $TMPDIR/mine.patch",
      );
      expect(second.line).toMatch(LINE("mine-2\\.patch"));
      expect(copies()).toEqual({ "mine.patch": "first\nmore\n", "mine-2.patch": "second\n" });
    });

    it("is looked at again after every step, and what nobody was told of takes one place at most", async () => {
      await chat(shell('echo 1 > "$TMPDIR/notes.md"'), "See $TMPDIR/notes.md");
      const { line } = await chat(
        shell('echo 2 > "$TMPDIR/notes.md"'),
        shell('echo 3 > "$TMPDIR/notes.md"'),
        "I changed your notes.",
      );
      expect(line).toBeUndefined();
      expect(copies()).toEqual({ "notes.md": "1\n", "notes-2.md": "3\n" });
      expect((await chat("They are in notes.md.")).line).toMatch(LINE("notes-2\\.md"));
    });

    it("follows no link, and writes over no copy of another chat", async () => {
      writeFileSync(path.join(home, "key"), "secret\n");
      await chat(shell('echo 1 > "$TMPDIR/a.txt"'), "See $TMPDIR/a.txt");
      symlinkSync(
        path.join(home, "key"),
        path.join(sandbox.describeTempDirectory().path!, "key.txt"),
      );
      await chat("See $TMPDIR/key.txt");
      await sandbox.dispose();
      sandbox = ownFolder();
      await chat(shell('echo 3 > "$TMPDIR/a.txt"'), "See $TMPDIR/a.txt");
      expect(copies()).toEqual({ "a.txt": "1\n", "a-2.txt": "3\n" });
    });

    it("is told of when it could not be kept, once", async () => {
      writeFileSync(path.join(home, "kept"), "not a folder");
      const { line } = await chat(shell('echo 1 > "$TMPDIR/a.txt"'), "See $TMPDIR/a.txt");
      expect(line).toMatch(
        /^Not kept: \S+\/a\.txt \(it could not be copied\)\. It is gone when you leave\.$/u,
      );
      expect((await chat("See $TMPDIR/a.txt")).line).toBeUndefined();
    });

    it.skipIf(process.getuid?.() === 0)(
      "one file that cannot be read does not cost the others",
      async () => {
        const { line } = await chat(
          shell(
            'mkdir "$TMPDIR/b"; echo 1 > "$TMPDIR/b/a.txt"; echo 2 > "$TMPDIR/b/c.txt"; chmod 0 "$TMPDIR/b/a.txt"',
          ),
          "See $TMPDIR/b/",
        );
        expect(copies()).toEqual({ [path.join("b", "c.txt")]: "2\n" });
        expect(line).toMatch(/Not kept: \S+\/b\/a\.txt \(it could not be copied\)/u);
      },
    );

    it("is told of again in a chat that is opened again, as long as it lies there", async () => {
      await chat(shell('echo 1 > "$TMPDIR/a.txt"'), "See $TMPDIR/a.txt");
      const env = { OMEGA_HOME: home };
      expect(keptInChat("this-chat", env)).toMatch(/^Kept for you in this chat: \S+\/a\.txt$/u);
      expect(keptInChat("another-chat", env)).toBeUndefined();
      rmSync(dayFolder()!, { recursive: true });
      expect(keptInChat("this-chat", env)).toBeUndefined();
    });

    it("the place stands on the screen, and no other of Omega's own files does", () => {
      const text =
        "Kept for you: ~/.omega/kept/2026-12-26/my last changes.patch, ~/.omega/providers.json";
      expect(redactVisibleCredentialAndPathText(text)).toBe(
        "Kept for you: ~/.omega/kept/2026-12-26/my last changes.patch, [redacted-local-path]",
      );
    });

    it("the model hears that the folder goes, once for each new file, and nothing for another command", async () => {
      const { seen } = await chat(
        shell('git diff HEAD > "$TMPDIR/mine.patch"'),
        shell('wc -c "$TMPDIR/mine.patch"'),
        shell("ls"),
        "Done.",
      );
      expect(seen[1]).toContain("[temporary files]");
      expect(seen[1]).toContain("mine.patch");
      expect(seen[1]).toContain("is deleted when this session ends");
      expect(seen[2]).not.toContain("[temporary files]");
      expect(seen[3]).not.toContain("[temporary files]");
    });
  },
);
