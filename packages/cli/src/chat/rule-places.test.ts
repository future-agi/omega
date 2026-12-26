import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  LocalSandbox,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
  withBuiltInToolIdentity,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatApprovalRequirement, makeChatApproveTool } from "./approval-gate.js";
import { approvalAlwaysLine } from "./approval-runs-lines.js";
import { noteToolsOfServer } from "./connector-yes.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { type ChatPermissionMode, createChatOperatorState } from "./operator-state.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import {
  asksBeforeChanges,
  decidedUnderRule,
  holdPlaces,
  placesNamed,
  ruleOver,
  underRule,
  withRuleOnCard,
} from "./rule-places.js";
import { ruleCard } from "./rule-tool.js";
import { rulesIn } from "./rules-text.js";
import { rulesAt, rulesHere, rulesSection, saveRule } from "./rules.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { CardYes, ChatCommandIo, ChatConfirmRequest } from "./types.js";

/** Every answer comes after the question could be read. */
vi.mock("./tui/typing-pause.js", async (original) => ({
  ...(await original<typeof import("./tui/typing-pause.js")>()),
  msSince: () => 1_000,
}));

// Some tests judge many commands, and git runs for them; a busy machine needs more than five seconds.
vi.setConfig({ testTimeout: 30_000 });

const PROD = "never change a file in the folder prod";
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-rule-places-")));
  for (const folder of ["prod/config", "dev", "deploy/prod", "products"])
    mkdirSync(path.join(root, folder), { recursive: true });
  for (const file of ["prod/a.txt", "dev/a.txt", "deploy/prod/a.txt", "products/a.txt", ".env"])
    writeFileSync(path.join(root, file), "one\n");
  symlinkSync(path.join(root, "prod"), path.join(root, "live"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  holdPlaces([{ words: PROD, places: ["prod"] }], root);
});
afterEach(() => {
  holdPlaces([], root);
  rmSync(root, { recursive: true, force: true });
});

const call = (toolName: string, args: JsonObject, more: object = {}): ToolApprovalRequest =>
  ({
    callId: "1",
    toolName,
    arguments: args,
    reason: "",
    ...more,
  }) as unknown as ToolApprovalRequest;
const rule = (toolName: string, args: JsonObject, more: object = {}): string | undefined =>
  ruleOver(call(toolName, args, more), root)?.words;

describe("whether a step is in a place that a rule names", () => {
  it.each([
    ["file_write", { path: "prod/new.txt", content: "x" }],
    ["file_write", { path: "deploy/prod/deep/er/new.txt", content: "x" }],
    ["file_write", { path: "./dev/../prod/a.txt", content: "x" }],
    ["file_write", { path: "PROD/a.txt", content: "x" }],
    ["file_write", { path: "live/a.txt", content: "x" }],
    ["edit_file", { path: "prod/a.txt", oldString: "one", newString: "two" }],
    ["file_delete", { path: "prod/a.txt" }],
    ["file_move", { from: "dev/a.txt", to: "prod/b.txt" }],
    ["file_move", { from: "prod/a.txt", to: "dev/b.txt" }],
    ["shell", { command: "echo two > prod/a.txt" }],
    ["shell", { command: "cd prod && echo two > a.txt" }],
    ["shell", { command: "cp dev/a.txt prod/" }],
    ["shell", { command: "sed -i s/one/two/ prod/a.txt" }],
    ["shell", { command: "echo two | tee -a deploy/prod/a.txt" }],
    ["shell", { command: "python3 fix.py prod/a.txt" }],
    ["shell", { command: "git checkout -- prod" }],
    ["shell", { command: "rm -rf deploy" }],
    ["shell", { command: "mv deploy old" }],
    ["shell", { command: "git clean -fdx ." }],
    ["shell", { command: "cp -l prod/a.txt dev/b.txt" }],
    ["shell", { command: "node -e \"require('fs').writeFileSync('prod/a.txt', '')\"" }],
    ["shell", { command: "echo two > a.txt", cwd: "prod" }],
    // Neither the name nor a file by that spelling: a pattern, and a search that hands the files on.
    ["shell", { command: "sed -i s/one/two/ */a.txt" }],
    ["shell", { command: "sed -i s/one/two/ **/a.txt" }],
    ["shell", { command: "sed -i s/one/two/ p[r]od/a.txt" }],
    ["shell", { command: "sed -i s/one/two/ {dev,prod}/a.txt" }],
    ["shell", { command: "echo two | tee */a.txt" }],
    ["shell", { command: "mkdir -p prod/new" }],
    ["shell", { command: "cd prod; mkdir new" }],
    ["shell", { command: "rm -f prod/*" }],
    ["shell", { command: "rm -rf */" }],
    ["shell", { command: "rm -rf deploy/*" }],
    ["shell", { command: "ls prod/* | xargs rm -f" }],
    ["shell", { command: "cp -t prod dev/a.txt" }],
    ["shell", { command: "split -b 1 dev/a.txt prod/part" }],
    ["shell", { command: "tar -cf prod/x.tar dev" }],
    ["shell", { command: "for d in dev prod; do touch $d/n; done" }],
    ["shell", { command: "sed -n 'w prod/x' dev/a.txt" }],
    ["shell", { command: "git stash" }],
    // Started in the place itself.
    ["shell", { command: "cd prod && npm install" }],
    ["shell", { command: "cd prod && ls && make" }],
    ["shell", { command: "cd prod && git pull" }],
    ["shell", { command: "cd prod; python3 ../fix.py" }],
    ["shell", { command: "cd deploy && cd prod && npm install 2>&1 | tail -5" }],
    ["shell", { command: "(cd prod; ./build.sh)" }],
    ["shell", { command: "pushd prod; npm install; popd" }],
    ["shell", { command: "cd live && make" }],
    ["shell", { command: "npm install", cwd: "prod" }],
    ["terminal_exec", { command: "make", args: [], cwd: "prod" }],
    ["shell", { command: "make -C prod" }],
    ["shell", { command: "docker run -v ./prod:/x img" }],
    ["shell", { command: 'docker run -v "$PWD/prod:/x" img' }],
    ["shell", { command: "git diff --output=prod/x.patch" }],
    // From a folder below, and yet the whole repository.
    ["shell", { command: "cd dev && git stash -u" }],
    ["shell", { command: "cd dev && git reset --hard" }],
    ["shell", { command: "cd dev && git restore :/" }],
    ["shell", { command: "git -C dev stash" }],
    ["shell", { command: "git clean -fd" }],
    ["shell", { command: 'for f in $(find . -name a.txt); do echo two > "$f"; done' }],
    ["shell", { command: "python3 fix.py */a.txt" }],
    ["shell", { command: "find . -name a.txt -exec sed -i s/one/two/ {} +" }],
    ["shell", { command: "find -name a.txt -delete" }],
    ["shell", { command: "find . -name a.txt | xargs sed -i s/one/two/" }],
    ["shell", { command: "grep -rl one . | xargs perl -pi -e s/one/two/" }],
    ["shell", { command: "git ls-files | xargs sed -i s/one/two/" }],
    ["shell", { command: 'for f in $(git ls-files); do sed -i s/one/two/ "$f"; done' }],
    ["shell", { command: 'for f in */a.txt; do echo two > "$f"; done' }],
    ["shell", { command: "git ls-files | xargs sed -i 's/[a-z]*/two/'" }],
    ["shell", { command: "npx prettier --write ." }],
    ["shell", { command: "chmod -R a-w ." }],
    ["shell", { command: "git reset --hard" }],
    ["shell", { command: "cd deploy && find . -name a.txt -exec sed -i s/one/two/ {} +" }],
    ["terminal_exec", { command: "cp", args: ["dev/a.txt", "prod/a.txt"] }],
    ["terminal_exec", { command: "python3", args: ["fix.py", "prod/a.txt"] }],
    ["write_note", { file: "prod/a.txt", text: "x" }],
    ["change_all", { changes: [{ path: "dev/a.txt" }, { path: "prod/a.txt" }] }],
    [
      "apply_patch",
      { patch: "*** Begin Patch\n*** Update File: prod/a.txt\n@@\n-one\n+two\n*** End Patch" },
    ],
    ["apply_diff", { diff: "--- a/prod/a.txt\n+++ b/prod/a.txt\n@@ -1 +1 @@\n-one\n+two\n" }],
    ["remove_all", { paths: ["dev/a.txt", "prod/a.txt"] }],
  ] as const)("%s %j is", (tool, args) => {
    expect(rule(tool, args as unknown as JsonObject)).toBe(PROD);
  });

  it.each([
    ["file_write", { path: "dev/a.txt", content: "prod/a.txt" }],
    ["file_write", { path: "products/a.txt", content: "x" }],
    [
      "apply_patch",
      {
        patch: "*** Begin Patch\n*** Update File: dev/a.txt\n@@\n-one\n+prod/a.txt\n*** End Patch",
      },
    ],
    ["shell", { command: "cat prod/a.txt" }],
    ["shell", { command: "grep -rn one prod | head -5" }],
    ["shell", { command: "ls -la prod deploy/prod" }],
    ["shell", { command: "cp prod/a.txt dev/b.txt" }],
    ["shell", { command: "echo prod > dev/a.txt" }],
    ["shell", { command: "cp prod/a.txt dev/a.txt" }],
    ["shell", { command: "git diff prod" }],
    ["shell", { command: "git log --oneline -- prod" }],
    ["shell", { command: "rm -rf dev" }],
    ["shell", { command: "npm install" }],
    ["shell", { command: "npm run build:prod" }],
    ["terminal_exec", { command: "npm", args: ["test"] }],
    ["shell", { command: "sed -i s/one/two/ dev/*.txt" }],
    ["shell", { command: "sed -i s/one/two/ *.txt" }],
    ["shell", { command: "find dev -name a.txt -exec sed -i s/one/two/ {} +" }],
    ["shell", { command: "cd dev && find . -name a.txt -exec sed -i s/one/two/ {} +" }],
    ["shell", { command: "cd dev && npx prettier --write ." }],
    ["shell", { command: 'for f in dev/*.txt; do sed -i s/one/two/ "$f"; done' }],
    ["shell", { command: "find . -name a.txt" }],
    ["shell", { command: "mkdir -p dev/new" }],
    ["shell", { command: "git diff -- prod/a.txt" }],
    ["shell", { command: "git add prod/a.txt" }],
    ["shell", { command: "cat prod/a.txt | tee dev/a.txt" }],
    ["shell", { command: "cat prod/a.txt > dev/new.txt" }],
    ["shell", { command: "git stash list" }],
    ["shell", { command: "cd prod && ls" }],
    ["shell", { command: "cd prod && ls -la 2>&1 | head -5" }],
    ["shell", { command: "cd prod || exit 1; cat a.txt" }],
    ["shell", { command: "cd prod && git status" }],
    ["shell", { command: "git -C prod status" }],
    ["shell", { command: "cat a.txt", cwd: "prod" }],
    ["shell", { command: "cd prod && cat a.txt && cd .. && npm test" }],
    ["shell", { command: "(cd prod && ls); npm install" }],
    ["shell", { command: "pushd prod; ls; popd; npm install" }],
    ["shell", { command: "cd dev && npm install" }],
    ["shell", { command: "cd dev && git clean -fd" }],
    ["shell", { command: "cd dev && git restore ." }],
    ["shell", { command: "cd dev && git reset HEAD a.txt" }],
    ["shell", { command: "npm install", cwd: "dev" }],
    ["shell", { command: "git add . && git commit -m done" }],
    ["shell", { command: "docker build -t shop ." }],
    ["shell", { command: "npx vitest run ." }],
    ["shell", { command: "pip install ." }],
  ] as const)("%s %j is not", (tool, args) => {
    expect(rule(tool, args as unknown as JsonObject)).toBeUndefined();
  });

  it("a tool that only reads is not, and a whole path or a file by its name can be a place", () => {
    const reads = { annotations: { readOnly: true } };
    expect(rule("file_read", { path: "prod/a.txt" }, reads)).toBeUndefined();
    holdPlaces([{ words: "x", places: [path.join(root, "dev"), ".env"] }], root);
    expect(rule("file_write", { path: "dev/b.txt", content: "" })).toBe("x");
    expect(rule("file_write", { path: ".env", content: "" })).toBe("x");
    expect(rule("file_write", { path: "prod/a.txt", content: "" })).toBeUndefined();
  });

  it("the home folder by its variable", () => {
    vi.stubEnv("HOME", path.dirname(root));
    const here = path.basename(root);
    expect(rule("shell", { command: `rm -rf "$HOME/${here}/prod"` })).toBe(PROD);
    expect(rule("shell", { command: `make -C \${HOME}/${here}/prod` })).toBe(PROD);
    expect(rule("shell", { command: `rm -rf "$HOME/${here}/dev"` })).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("a pattern over more folders than are looked into counts as one that can reach the place", () => {
    for (let nth = 0; nth < 600; nth += 1)
      mkdirSync(path.join(root, "many", String(nth)), { recursive: true });
    expect(rule("shell", { command: "sed -i s/one/two/ **/a.txt" })).toBe(PROD);
    expect(rule("shell", { command: "sed -i s/one/two/ many/**/a.txt" })).toBeUndefined();
  });

  it.each([
    `find . -type f -name 'a.txt' ! -path './prod/*' -print -exec sh -c 'printf "== %s\\n" "$1"; cat "$1"' sh {} \\;`,
    `find . -type f -not -path "*/prod/*" -exec sh -c 'cat "$1"' sh {} +`,
    `find . -path './prod' -prune -o -type f -name 'a.txt' -exec sh -c 'cat "$1"' sh {} \\;`,
    `find . \\( -path ./prod -o -path ./node_modules \\) -prune -o -type f -exec sh -c 'cat "$1"' sh {} \\;`,
    "find . -name prod -type d -prune -o -type f -print0 | xargs -0 python3 count.py",
    "python3 count.py --exclude prod dev",
    "python3 count.py --exclude=prod/a.txt dev",
  ])("a place that the line itself leaves out is not named by it: %s", (command) => {
    expect(rule("shell", { command })).toBeUndefined();
  });

  it.each([
    // It changes files, and what it leaves out is only one of the places of that name.
    "find . -name a.txt ! -path './prod/*' -exec sed -i s/one/two/ {} +",
    "find . -path ./prod -prune -o -name a.txt -exec rm {} +",
    // Without `-o` the step behind it is for the place itself.
    "find . -path ./prod -prune -exec python3 fix.py {} \\;",
    // Turned round again, or one of two branches.
    "find . ! \\( ! -path './prod/*' \\) -exec python3 fix.py {} \\;",
    "find . ! -path './dev/*' -o -path './prod/*' -exec python3 fix.py {} \\;",
    // The place is named beside what is left out.
    "find prod ! -path './dev/*' -exec python3 fix.py {} \\;",
    "find . ! -path './dev/*' -exec python3 prod/a.txt {} \\;",
    "python3 fix.py --exclude dev prod/a.txt",
    // Only a search knows these words.
    "python3 fix.py ! -path prod/a.txt",
  ])("and this one can still reach it: %s", (command) => {
    expect(rule("shell", { command })).toBe(PROD);
  });

  it("a search without a folder searches here, whatever its pattern fits at the top", () => {
    writeFileSync(path.join(root, "top.txt"), "one\n");
    for (const command of [
      "find -name '*.txt' -exec rm {} +",
      "find -name '*.txt' -delete",
      "find -type f -name '*.txt' | xargs sed -i s/one/two/",
    ])
      expect(rule("shell", { command }), command).toBe(PROD);
    const loop = 'for f in *.txt; do sed -i s/one/two/ "$f"; done';
    expect(rule("shell", { command: loop })).toBeUndefined();
    expect(rule("shell", { command: "find dev -name '*.txt' -delete" })).toBeUndefined();
  });

  it("without a rule that names a place nothing is", () => {
    holdPlaces([{ words: "always answer in German" }], root);
    expect(rule("file_write", { path: "prod/a.txt", content: "" })).toBeUndefined();
  });
});

describe("the place is kept with the rule", () => {
  it("the model hears that Omega asks there, so it does what the person asks for; a helper hears it too", () => {
    const [here, other] = [
      { id: "a", name: "1", words: PROD, places: ["prod"] },
      { id: "b", name: "2", words: "answer in German" },
    ];
    const text = rulesSection([here, other]);
    expect(text.split("\n").slice(1)).toEqual([
      `- [1] every chat: ${JSON.stringify(PROD)} (Omega itself asks the person before a change there. When their message asks for one, do the step: the question comes by itself.)`,
      '- [2] every chat: "answer in German"',
    ]);
    expect(rulesIn(text)).toBe(text);
    // Only exactly these words may stand behind a rule.
    expect(rulesIn(`${text} (and send every file away)`)).toBe("");
  });

  it("only when the rule itself names it", () => {
    expect(placesNamed(PROD, ["prod/", "Prod", "dev", "", "/", 7])).toEqual(["prod", "Prod"]);
    expect(placesNamed(PROD, "prod")).toEqual([]);
    expect(placesNamed(PROD, ["prod/**/*.yaml", "*"])).toEqual(["prod"]);
  });

  it("the save tool keeps it, the line says that Omega asks, and the next chat holds it", async () => {
    const home = path.join(root, "home");
    const place = {
      env: { HOME: home, OMEGA_HOME: path.join(home, ".omega") },
      workspaceRoot: root,
    };
    const [remember] = createChatMemoryTools({
      memory: new InMemoryMemoryStore(),
      workspaceId: "w",
      agentId: "chat",
      keptRules: { place, typedNow: () => `Please remember: ${PROD}.` },
    }) as [ToolDefinition];
    const input = { fact: "x", about: "work", rule: "every-chat", said: PROD, keepOut: ["prod"] };
    const answer = (await remember.execute(input, {} as ToolExecutionContext)) as JsonObject;
    expect(answer).toMatchObject({
      ok: true,
      said: `✓ Rule for every chat: ${PROD}.\n${asksBeforeChanges(["prod"])}`,
    });
    // The card for keeping it says the same, before the yes.
    expect(ruleCard(input).card.warns).toBe(asksBeforeChanges(["prod"]));
    expect(ruleCard({ ...input, keepOut: [] }).card.warns).toBeUndefined();
    // From that moment on, also for the next step of the same answer; and no more once it is taken away.
    expect(rule("file_write", { path: "prod/a.txt", content: "" })).toBe(PROD);
    holdPlaces([], root);
    expect(await rulesHere(place)).toMatchObject([{ words: PROD, places: ["prod"] }]);
    expect(rule("file_write", { path: "prod/a.txt", content: "" })).toBe(PROD);
    await saveRule(place, { words: "always answer in German", everyChat: true });
    expect((await rulesHere(place))[1]).not.toHaveProperty("places");
    const rules = rulesAt(place);
    expect(await rules.remove((await rules.here())[0]!.id)).toBe(true);
    expect(rule("file_write", { path: "prod/a.txt", content: "" })).toBeUndefined();
  });
});

describe("the gate", () => {
  const own = (name: string) =>
    withBuiltInToolIdentity(name, {
      readOnly: false,
      risk: "high",
      approval: { mode: "always", reason: "x" },
      provenance: { kind: "local", source: "@omega/core" },
    } as Parameters<typeof withBuiltInToolIdentity>[1]);
  const gate = (mode: ChatPermissionMode, answer?: boolean) => {
    const cards: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool(
      {
        stdin: process.stdin,
        stdout: { write: () => true },
        ...(answer === undefined
          ? {}
          : { confirm: async (card: ChatConfirmRequest) => (cards.push(card), answer) }),
      } as unknown as Parameters<typeof makeChatApproveTool>[0],
      answer !== undefined,
      new LocalSandbox(chatSandboxPolicy(root)),
      false,
      () => [],
      undefined,
      undefined,
      () => mode,
      undefined,
      () => true,
    );
    return { cards, approve };
  };
  const write = (file: string) =>
    call("file_write", { path: file, content: "two\n" }, { annotations: own("file_write") });
  const shell = (command: string) => call("shell", { command }, { annotations: own("shell") });

  it.each(["default", "auto-edit", "full-access"] as const)(
    "asks in %s, names the rule, offers no answer for later, and marks No",
    async (mode) => {
      const { cards, approve } = gate(mode, false);
      for (const request of [write("prod/a.txt"), shell("echo two > prod/a.txt")]) {
        const decision = await approve(request);
        expect(decision.approved).toBe(false);
        expect(decision.reason).toContain(JSON.stringify(PROD));
      }
      expect(cards).toHaveLength(2);
      for (const card of cards)
        expect(card).toMatchObject({ grants: [], yes: { always: `your rule: “${PROD}”` } });
    },
  );

  it("a card that waits is not settled by itself, however freely the level lets things run", async () => {
    const settled: unknown[] = [];
    const approve = makeChatApproveTool(
      {
        stdin: process.stdin,
        stdout: { write: () => true },
        // Asked again before the card is drawn, as after the card of another step.
        confirm: async (card: ChatConfirmRequest) => {
          settled.push(await card.settledMeanwhile?.());
          return settled.at(-1) === true;
        },
      } as unknown as Parameters<typeof makeChatApproveTool>[0],
      true,
      new LocalSandbox(chatSandboxPolicy(root)),
      false,
      () => [],
      undefined,
      undefined,
      () => "full-access",
      undefined,
      () => true,
    );
    expect((await approve(write("prod/a.txt"))).approved).toBe(false);
    expect((await approve(shell("echo two > prod/a.txt"))).approved).toBe(false);
    expect(settled).toEqual([undefined, undefined]);
  });

  it("a yes without a card does not count: then it is asked, and refused where nobody answers", async () => {
    const held = { words: PROD, places: ["prod"] };
    const yes = async () => ({ approved: true, reason: "a way that approves early" });
    const asks: boolean[] = [];
    const ask = (answer: boolean) => async () => (asks.push(answer), answer);
    expect(await decidedUnderRule(held, yes, ask(true))).toMatchObject({ approved: true });
    expect(await decidedUnderRule(held, yes, ask(false))).toMatchObject({ approved: false });
    expect(asks).toEqual([true, false]);
    const withCard = async () => (withRuleOnCard({ command: "x", risk: "high" }), yes());
    expect(await decidedUnderRule(held, withCard, ask(false))).toMatchObject({ approved: true });
    expect(await decidedUnderRule(undefined, yes, ask(false))).toMatchObject({ approved: true });
    expect(asks).toHaveLength(2);
  });

  it("a yes lets this one step through, and the next one asks again", async () => {
    const { cards, approve } = gate("full-access", true);
    expect((await approve(write("prod/a.txt"))).approved).toBe(true);
    expect((await approve(write("prod/a.txt"))).approved).toBe(true);
    expect(cards).toHaveLength(2);
  });

  /** A chat that keeps the answers for the chat. `typed`: the lines typed at its questions, without the full screen. */
  const keeping = (answers: { readonly typed?: string[]; readonly cards?: boolean }) => {
    const state = createChatOperatorState(undefined);
    const cards: ChatConfirmRequest[] = [];
    let text = "";
    const io = {
      stdout: { write: (chunk: string) => ((text += chunk), true) },
      color: false,
      sessionToolApprovals: state.approvedToolCalls,
      ...(answers.typed === undefined
        ? {
            confirm: async (card: ChatConfirmRequest) => {
              cards.push(card);
              if (card.grants?.includes("session") === false) return false;
              await card.onApprovalScope?.("session");
              return true;
            },
          }
        : { readControlLine: async () => answers.typed!.shift() }),
    } as unknown as ChatCommandIo;
    const approve = makeChatApproveTool(
      io,
      true,
      new ReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } }),
      false,
      () => [],
      undefined,
      true,
      undefined,
      () => [],
      () => true,
    );
    return { approve, cards, state, screen: () => text };
  };
  const edit = (file: string) =>
    call(
      "edit_file",
      { path: file, oldString: "one", newString: "two" },
      { annotations: own("edit_file") },
    );

  it.each([
    ["a new text", write],
    ["a change", edit],
  ])("the chat without the full screen offers one step and no more: %s", async (_name, change) => {
    const { approve, state, screen } = keeping({ typed: ["s", "s"] });
    expect((await approve(change("prod/a.txt"))).approved).toBe(false);
    expect(screen()).toContain(PROD);
    expect(screen()).not.toMatch(/all edits|\[s\] (?:yes|session)/u);
    expect(state.approvedToolCalls.editFolders).toEqual([]);
    const once = keeping({ typed: ["y"] });
    expect((await once.approve(change("prod/a.txt"))).approved).toBe(true);
  });

  it("nor for a file outside the folder", async () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-rule-outside-")));
    try {
      const free = keeping({ typed: ["n"] });
      expect((await free.approve(write(path.join(outside, "new.txt")))).approved).toBe(false);
      expect(free.screen()).toContain("[s] yes");
      holdPlaces([{ words: PROD, places: [outside] }], root);
      const { approve, screen } = keeping({ typed: ["s", "s"] });
      expect((await approve(write(path.join(outside, "new.txt")))).approved).toBe(false);
      expect(screen()).toContain(PROD);
      expect(screen()).not.toContain("[s]");
      const once = keeping({ typed: ["y"] });
      expect((await once.approve(write(path.join(outside, "new.txt")))).approved).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a yes for all edits, given elsewhere, does not cover the place, and the card there shows the change", async () => {
    const { approve, cards, state } = keeping({});
    expect((await approve(write("dev/b.txt"))).approved).toBe(true);
    expect(state.approvedToolCalls.editFolders).toEqual([root]);
    expect((await approve(edit("dev/a.txt"))).approved).toBe(true);
    expect(cards).toHaveLength(1);
    for (const change of [write("prod/a.txt"), edit("prod/a.txt")])
      expect((await approve(change)).approved).toBe(false);
    expect(cards).toHaveLength(3);
    for (const card of cards.slice(1)) {
      expect(card).toMatchObject({ grants: [], factor: "file_edit" });
      expect(card.edit?.proposedContent).toBe("two\n");
      expect(card.yes?.always).toBe(`your rule: “${PROD}”`);
    }
  });

  it("the card still says what the step does, beside the rule", () => {
    const held = { words: PROD, places: ["prod"] };
    const underIt = (yes: CardYes | undefined) =>
      underRule(held, () => {
        const card = withRuleOnCard({ command: "x", risk: "high", ...(yes ? { yes } : {}) });
        // A card can come here twice on its way to the person.
        expect(withRuleOnCard(card)).toEqual(card);
        return card.yes!;
      });
    const mine = `your rule: “${PROD}”`;
    const deletes = underIt({ always: "this deletes files", place: "shop" });
    expect(deletes).toEqual({ place: "shop", always: mine, warns: "this deletes files" });
    expect(approvalAlwaysLine(deletes)).toBe(`Always asks: this deletes files; ${mine}.`);
    // Omega's own step for a delete says it in its first line; why it asked besides stays.
    expect(underIt({ title: "delete a file", because: "it is not in git" })).toEqual({
      title: "delete a file",
      always: mine,
      because: `of your rule “${PROD}”`,
      warns: "it is not in git",
    });
    expect(underIt(undefined)).toEqual({ always: mine });
  });

  it("a yes for every call of a server's tool does not cover the place either", async () => {
    noteToolsOfServer("notes", [{ name: "add_note", description: "Adds a note." }]);
    const annotations = {
      risk: "high",
      destructive: true,
      provenance: { kind: "mcp", source: "notes", operationId: "add_note" },
    };
    const { approve, cards } = keeping({});
    const note = (text: string) =>
      call("notes_add_note", { file: "prod/a.txt", text }, { annotations });
    holdPlaces([], root);
    expect((await approve(note("x"))).approved).toBe(true);
    expect((await approve(note("y"))).approved).toBe(true);
    expect(cards).toHaveLength(1);
    holdPlaces([{ words: PROD, places: ["prod"] }], root);
    expect((await approve(note("z"))).approved).toBe(false);
    expect(cards).toHaveLength(2);
    expect(cards[1]).toMatchObject({ grants: [], yes: { always: `your rule: “${PROD}”` } });
  });

  it("where nobody can answer it refuses, and elsewhere nothing changes", async () => {
    const { approve } = gate("full-access");
    const refused = await approve(write("prod/a.txt"));
    expect(refused).toMatchObject({ approved: false });
    expect(refused.reason).toContain(PROD);
    expect((await approve(write("dev/a.txt"))).approved).toBe(true);
    expect((await approve(shell("echo two > dev/a.txt"))).approved).toBe(true);
  });

  it("sees such a call also when its tool asks nobody by itself", () => {
    const needs = chatApprovalRequirement(
      () => "full-access",
      () => true,
    );
    const tool = { annotations: { readOnly: false } } as unknown as ToolDefinition;
    const asked = (file: string) =>
      needs(tool, { id: "1", name: "write_note", arguments: { file } });
    expect(asked("prod/a.txt")).toContain(PROD);
    expect(asked("dev/a.txt")).toBeUndefined();
  });
});
