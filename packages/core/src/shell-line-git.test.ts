/**
 * git as a LAUNCHER, through the sandbox that enforces the shell-line guard (`inspectCommand`).
 *
 * Five review rounds each found another git spelling that starts a program the line never names:
 * `-c alias.x='!…'`, then subcommand options (`--upload-pack`, `archive --exec`, `grep -O`), then a
 * `git config` write followed by an innocent `git`, then `EDITOR=… git commit`. Each is asked about
 * (`unresolvable_shell_construct`: a gate prompts, a surface that cannot ask denies); a literal
 * command-line value holding a denied program or a protected path is refused outright. Ordinary git
 * stays clean — that half matters as much, or every `git log` would prompt.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let root = "";
let sandbox: LocalSandbox;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-git-guard-"));
  await writeFile(path.join(root, ".env"), "GUARD_SECRET=1\n");
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, "notes.txt"), "n\n");
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    env: { HOME: root },
    commandDenylist: ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"],
    // `.git` is left out: with it protected, every writing subcommand (commit, fetch, rebase …) is refused
    // before its launcher options are read (`shell-line-git-writes.ts`, tested in shell-line-guard.test.ts),
    // and this file tests how those options are read.
    antiLeak: { forbiddenPaths: [".env", ".ssh", "secrets", ".omega"] }
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const line = (text: string) => sandbox.inspectCommand({ command: "bash", args: ["-lc", text] });
const factors = async (text: string) => (await line(text)).unresolved.map((entry) => entry.factor);

describe("git subcommand options that start a program are asked about", () => {
  const asked = [
    // the other side's program, which runs locally for a local or ext:: repository
    "git fetch --upload-pack='touch x' origin",
    "git fetch --upload='touch x' origin", // parse-options accepts a unique abbreviation
    "git pull --upload-pack 'touch x'",
    "git fetch -u origin", // --update-head-ok on fetch, asked about anyway (documented over-ask)
    "git clone -u 'touch x' ../repo dir",
    "git clone --upload-pack='touch x' ../repo dir",
    "git ls-remote --upload-pack='touch x' ../repo",
    "git ls-remote -u 'touch x' ../repo",
    "git push --receive-pack='touch x' origin main",
    "git push --exec='touch x' origin main",
    "git send-pack --receive-pack='touch x' ../repo main",
    "git archive --remote=../repo HEAD",
    "git archive --remote ../repo --exec='touch x' HEAD",
    // a pager, an exec step, an external diff command
    "git grep -O foo",
    "git grep -Oless foo",
    "git grep --open-files-in-pager=less foo",
    "git grep -nO foo",
    "git rebase --exec 'touch x' main",
    "git rebase -x 'touch x' main",
    "git rebase -ix 'touch x' main",
    "git difftool -x 'touch x'",
    "git difftool --extcmd='touch x'",
    "git mergetool --extcmd 'touch x'",
    "git send-email --smtp-server='touch x' a.patch",
    // commands git runs for you
    "git submodule foreach 'touch x'",
    "git submodule --quiet foreach --recursive touch x",
    "git bisect run touch x",
    "git filter-branch --tree-filter 'touch x' HEAD",
    "git instaweb",
    "git hook run pre-commit",
    "git -C sub hook run --ignore-missing post-checkout -- a",
    // hooks from a template, config written into a new repository
    "git init --template=./tpl fresh",
    "git clone --template ./tpl ../repo dir",
    "git clone -c core.fsmonitor='touch x' ../repo dir",
    "git clone --config=core.pager=less ../repo dir",
    // the subcommand itself decided at run time
    "git $SUB status"
  ];
  it.each(asked)("%s → asked (unresolvable)", async (text) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor), text).toContain("unresolvable_shell_construct");
  });

  const refused: ReadonlyArray<readonly [string, string]> = [
    ["git fetch --upload-pack='rm notes.txt' origin", "Sandbox command is denied by policy: rm"],
    ["git rebase --exec 'rm notes.txt' main", "Sandbox command is denied by policy: rm"],
    ["git rebase -x'sudo true' main", "Sandbox command is denied by policy: sudo"],
    ["git submodule foreach 'rm -rf .'", "Sandbox command is denied by policy: rm"],
    ["git bisect run rm notes.txt", "Sandbox command is denied by policy: rm"],
    ["git difftool --extcmd='cat .env'", "protected path: .env"],
    ["git grep -O'cat .env' foo", "protected path: .env"],
    ["git filter-branch --index-filter 'rm notes.txt' HEAD", "Sandbox command is denied by policy: rm"]
  ];
  it.each(refused)("%s → refused (a literal value is analysed)", async (text, message) => {
    expect((await line(text)).refusal, text).toContain(message);
  });
});

describe("git config writes to keys git runs are asked about; ordinary config is not", () => {
  const asked = [
    "git config alias.x '!touch x'",
    "git config alias.x 'submodule foreach touch x'", // a non-`!` alias is a git command line
    "git config --global alias.x '!touch x'",
    "git config --local core.pager 'touch x'",
    "git config core.editor vim",
    "git config core.fsmonitor 'touch x'",
    "git config core.sshCommand 'ssh -i k'",
    "git config core.hooksPath ./hooks",
    "git config core.askPass ./ask",
    "git config diff.pdf.textconv 'touch x'",
    "git config diff.pdf.command 'touch x'",
    "git config diff.external 'touch x'",
    "git config filter.lfs.smudge 'touch x'",
    "git config filter.x.process 'touch x'",
    "git config credential.helper '!touch x'",
    "git config credential.https://example.com.helper store",
    "git config gpg.program ./gpg",
    "git config gpg.ssh.program ./ssh-keygen",
    "git config sequence.editor 'touch x'",
    "git config pager.log 'touch x'",
    "git config merge.ours.driver 'touch x'",
    "git config include.path ../evil.cfg",
    "git config includeIf.gitdir:/x/.path ../evil.cfg",
    "git config protocol.ext.allow always",
    "git config --add core.pager 'touch x'",
    "git config --replace-all core.pager 'touch x'",
    "git config set core.pager 'touch x'",
    "git config --file=../other.cfg core.pager 'touch x'",
    "git config --type=path core.hooksPath ./hooks",
    "git config -e",
    "git config --edit --global",
    "git config --rename-section foo alias",
    "git config CORE.PAGER 'touch x'", // keys are case-insensitive
    "git config $KEY 'touch x'"
  ];
  it.each(asked)("%s → asked (unresolvable)", async (text) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor), text).toContain("unresolvable_shell_construct");
  });

  it("the two-step `git config` then `git` is caught at the config write", async () => {
    expect(await factors("git config alias.x '!touch x' && git x")).toContain("unresolvable_shell_construct");
    expect((await line("git config alias.x '!rm notes.txt'; git x")).refusal).toContain("Sandbox command is denied by policy: rm");
    expect((await line("git config core.pager 'cat .env' && git log")).refusal).toContain("protected path: .env");
  });

  const clean = [
    "git config user.name 'Some One'",
    "git config --global user.email a@b.c",
    "git config core.autocrlf false",
    "git config --get core.pager",
    "git config --get-regexp alias",
    "git config --list",
    "git config -l --show-origin",
    "git config get core.editor",
    "git config list",
    "git config --unset alias.x",
    "git config unset core.pager",
    "git config core.pager" // one operand: a read
  ];
  it.each(clean)("%s → runs with no prompt", async (text) => {
    expect(await line(text), text).toEqual({ unresolved: [] });
  });
});

describe("environment assignments naming a program another program starts are asked about", () => {
  const asked = [
    "EDITOR='touch x' git commit",
    "VISUAL=vim git commit",
    "PAGER=less git log",
    "GIT_PAGER=cat git log",
    "GIT_EDITOR=true git commit",
    "GIT_SEQUENCE_EDITOR=true git rebase -i main",
    "GIT_SSH_COMMAND='ssh -i k' git fetch",
    "GIT_EXTERNAL_DIFF=./d git diff",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=less git log",
    "GIT_CONFIG_PARAMETERS=\"'core.pager=less'\" git log",
    "GIT_ASKPASS=./a git fetch",
    "SSH_ASKPASS=./a git fetch",
    "GIT_DIR=../other/.git git status",
    "env EDITOR=vim git commit",
    "env GIT_PAGER=less git log",
    "export EDITOR=vim; git commit",
    "export PAGER; git log",
    "declare -x VISUAL=vim; git commit",
    "LESSOPEN='|touch x' less notes.txt"
  ];
  it.each(asked)("%s → asked (unresolvable)", async (text) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor), text).toContain("unresolvable_shell_construct");
  });

  const refused: ReadonlyArray<readonly [string, string]> = [
    ["EDITOR='rm notes.txt' git commit", "Sandbox command is denied by policy: rm"],
    ["GIT_PAGER='cat .env' git log", "protected path: .env"],
    ["env GIT_EDITOR='sudo true' git commit", "Sandbox command is denied by policy: sudo"],
    ["GIT_SSH_COMMAND='rm notes.txt' git fetch", "Sandbox command is denied by policy: rm"]
  ];
  it.each(refused)("%s → refused (the value is analysed)", async (text, message) => {
    expect((await line(text)).refusal, text).toContain(message);
  });

  it("reading one of these names is not setting it", async () => {
    // (unset here, so they are unknown variables — asked about for THAT reason, not as a launcher)
    expect(await factors("echo \"$PAGER\" \"$EDITOR\" \"$GIT_DIR\"")).not.toContain("unresolvable_shell_construct");
    expect(await line("grep EDITOR notes.txt")).toEqual({ unresolved: [] });
  });
});

describe("ordinary git auto-runs", () => {
  const clean = [
    "git status",
    "git status --short",
    "git diff",
    "git diff --stat HEAD~1",
    "git log --oneline -5",
    "git show HEAD",
    "git branch -a",
    "git -C sub status",
    "git --no-pager log",
    "git --no-pager diff -- notes.txt",
    "git fetch origin",
    "git fetch --prune",
    "git pull --rebase",
    "git push -u origin main", // -u is --set-upstream on push
    "git push --force-with-lease origin main",
    "git clone ../repo dir",
    "git ls-remote origin",
    "git grep -n foo",
    "git grep -e foo -- notes.txt",
    "git rebase main",
    "git rebase -i --autosquash main",
    "git submodule update --init",
    "git bisect start",
    "git archive HEAD -o out.tar",
    "git difftool --tool=vimdiff",
    "git commit -m 'message'",
    "git add -A && git commit -m save"
  ];
  it.each(clean)("%s → runs with no prompt", async (text) => {
    expect(await line(text), text).toEqual({ unresolved: [] });
  });
});
