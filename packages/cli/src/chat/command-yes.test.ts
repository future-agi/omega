/** Yeses at the real approval gate, in a folder answered with "ask me" and in a trusted one. Nothing is run. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const posture = vi.hoisted(() => ({ fenced: true }));
vi.mock("./shell-confinement-posture.js", async () => ({
  ...(await vi.importActual<object>("./shell-confinement-posture.js")),
  chatShellUnconfined: () => !posture.fenced,
  chatShellConfined: () => posture.fenced,
}));
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { askingAsLane, type LaneApprovalScope } from "./lane-approval-origin.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { withChangedRun } from "./changed-run.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

// The kinds of yes are tested here whether this release has them switched on or not (held-kinds.ts).
vi.mock("./held-kinds.js", async (original) => {
  const { HELD } = await original<typeof import("./held-kinds.js")>();
  return { HELD: { ...HELD, git: true } };
});

let root: string;
let sandbox: ReadRootSandbox;
let answers: SessionToolApprovals;
const cards: ChatConfirmRequest[] = [];
const state = {
  trusted: false,
  mode: "default" as "default" | "plan",
  refused: false,
  answer: "session" as "session" | "once" | "no",
};

const write = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const scripts = (test: string): string =>
  JSON.stringify({ name: "shop", scripts: { test, build: "tsc" } });

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-yes-gate-")));
  write("package.json", scripts("vitest run"));
  for (const file of [
    "src/a.js",
    "tests/a.test.js",
    "tests/b.test.js",
    "node_modules/.bin/vitest",
    "vendor/tool/package.json",
  ])
    write(file, scripts("vitest run"));
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "-A"]);
  sandbox = new ReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });
  answers = new SessionToolApprovals();
  cards.length = 0;
  Object.assign(state, { trusted: false, mode: "default", refused: false, answer: "session" });
  posture.fenced = true;
});
afterEach(async () => {
  await sandbox.dispose();
  rmSync(root, { recursive: true, force: true });
});

function gate(more: Partial<ChatCommandIo> = {}, isTty = true) {
  const io: ChatCommandIo = {
    stdout: { write: () => true },
    sessionToolApprovals: answers,
    confirm: async (request) => {
      cards.push(request);
      const { grants } = request;
      if (state.answer === "session" && (grants === undefined || grants.includes("session")))
        void request.onApprovalScope?.("session");
      return state.answer !== "no";
    },
    ...more,
  };
  const trust = Object.assign(() => state.trusted && !state.refused, {
    heldBack: () => state.refused && state.trusted,
    refused: () => state.refused,
  });
  return makeChatApproveTool(
    io,
    isTty,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => state.mode,
    () => [],
    trust,
  );
}
const call = (command: string, more: JsonObject = {}, toolName = "shell"): ToolApprovalRequest =>
  asBuiltInCall({
    id: "r",
    callId: "c",
    toolName,
    arguments: { command, ...more },
    reason: "asks",
  } as unknown as ToolApprovalRequest);
/** Asks for the line and says whether a card was shown. */
async function asks(
  command: string,
  more: JsonObject = {},
  approve = gate(),
  toolName = "shell",
): Promise<boolean> {
  const before = cards.length;
  await approve(call(command, more, toolName));
  return cards.length > before;
}

describe.each([
  ["a folder answered with ask me", false],
  ["a trusted folder without a fence", true],
])("in %s", (_name, trusted) => {
  beforeEach(() => {
    state.trusted = trusted;
    posture.fenced = !trusted;
  });

  it("a yes to npm test holds for npm test, however it is written", async () => {
    expect(await asks("npm test")).toBe(true);
    expect(cards[0]).toMatchObject({
      grants: trusted ? ["session"] : ["session", "always"],
      yes: {
        // Without a fence it ends with the window here: there is no git that says whether the project is the same later.
        again: `don't ask again for "npm test" ${trusted ? "until you close Omega" : "in this chat"}`,
        runs: { text: "vitest run", file: "package.json" },
      },
    });
    for (const line of [
      "npm test",
      "npm t",
      "CI=1 npm test 2>&1 | tail -20",
      "npm test -- tests/b.test.js",
      'npm test; echo "exit $?"',
    ])
      expect(await asks(line), line).toBe(false);
    expect(await asks("npm test", {}, gate(), "terminal_exec")).toBe(false);
  });

  it("asks for another command, another folder, and an option that names something else", async () => {
    await asks("npm test");
    state.answer = "once";
    for (const line of [
      "npm run build",
      "cd vendor/tool && npm test",
      "npm test -- --config x.js",
      "npm test > out.txt",
    ])
      expect(await asks(line), line).toBe(true);
    expect(await asks("npm test", { cwd: "vendor/tool" })).toBe(true);
  });

  it("asks once more after the script changed, and names both texts", async () => {
    await asks("npm test");
    write("package.json", scripts("node src/a.js"));
    expect(await asks("npm test")).toBe(true);
    expect(cards.at(-1)!.yes).toMatchObject({
      changedFrom: "vitest run",
      runs: { text: "node src/a.js" },
    });
    expect(await asks("npm test")).toBe(false);
  });
});

it("offers two scripts of one line together, and shows what both run", async () => {
  expect(await asks("npm run build && npm test")).toBe(true);
  expect(cards[0]!.yes).toMatchObject({
    again: 'don\'t ask again for "npm run build" and "npm test" in this chat',
    runs: { text: "npm run build: tsc   npm test: vitest run", file: "package.json" },
  });
  expect(await asks("npm test")).toBe(false);
  expect(await asks("npm run build")).toBe(false);
});

it("offers the same command again the second time, and then does not ask", async () => {
  expect(await asks("mkdocs build")).toBe(true);
  expect(cards[0]!.grants).toEqual([]);
  expect(await asks("mkdocs build")).toBe(true);
  expect(cards[1]).toMatchObject({
    grants: ["session"],
    yes: { again: "don't ask again for exactly this command until you close Omega" },
  });
  expect(await asks("mkdocs build")).toBe(false);
  expect(await asks("mkdocs serve")).toBe(true);
});

it.each([
  ["npm publish", "this publishes something (npm publish)"],
  ["cat ../a.txt", "this is outside "],
  ["for f in a; do cat a; done", "Omega cannot read everything this line will run"],
])("says why %s is asked about each time, and offers nothing for the chat", async (line, why) => {
  for (let time = 0; time < 3; time += 1) expect(await asks(line)).toBe(true);
  for (const card of cards) {
    expect(card.grants).toEqual([]);
    expect(card.yes?.always).toContain(why);
    expect(card.yes?.again).toBeUndefined();
  }
});

it("allows an installed runner behind npx, and starts it without a download", async () => {
  expect(await asks("npx vitest run tests/a.test.js")).toBe(true);
  expect(await asks("npx vitest run tests/b.test.js")).toBe(false);
  const run = withChangedRun(sandbox, {
    command: "bash",
    args: ["-lc", "npx vitest run tests/b.test.js"],
    cwd: ".",
  });
  expect(run.args.at(-1)).toContain("vitest run tests/b.test.js");
});

it("counts while trust and fence are as good as when it was given", async () => {
  state.trusted = true;
  posture.fenced = false;
  await asks("npm test");
  state.trusted = false;
  expect(await asks("npm test")).toBe(true); // given in a trusted folder, asked again without trust: and answered again
  state.trusted = true;
  expect(await asks("npm test")).toBe(false); // more trust takes nothing away
  answers.clear();
  posture.fenced = true;
  state.trusted = false;
  await asks("npm test");
  posture.fenced = false;
  expect(await asks("npm test")).toBe(true);
});

it("asks about a line whose looking part cannot be changed, also after a yes to its script", async () => {
  await asks("npm test");
  expect(await asks("npm test && git diff")).toBe(false);
  const own = sandbox;
  // One that runs every line as it is written.
  sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })) as ReadRootSandbox;
  try {
    expect(await asks("npm test")).toBe(false);
    expect(await asks("npm test && git diff")).toBe(true);
  } finally {
    sandbox = own;
  }
});

it("does not count in plan mode, with input, with hidden characters, or after the person refused a team's changes", async () => {
  await asks("npm test");
  expect(await asks("npm test", { stdin: "x" })).toBe(true);
  expect(await asks("npm test\u200b")).toBe(true);
  state.refused = true;
  expect(await asks("npm test")).toBe(true);
  expect(cards.at(-1)!.grants).toEqual([]);
  state.refused = false;
  state.mode = "plan";
  expect(await gate()(call("npm test"))).toMatchObject({
    approved: false,
    metadata: { posture: "plan" },
  });
});

it("is not for a helper, and a helper's yes is not for the chat", async () => {
  await asks("npm test");
  const lane = {
    io: {
      confirm: async (request: ChatConfirmRequest) => {
        cards.push(request);
        void request.onApprovalScope?.("session");
        return true;
      },
    },
    isTty: true,
    confirm: (confirm) => confirm,
    answers: new SessionToolApprovals(),
    orchestration: { approved: false },
    grants: new WeakSet(),
  } as LaneApprovalScope;
  const approve = gate();
  expect(await askingAsLane(lane, () => asks("npm test", {}, approve))).toBe(true);
  expect(await askingAsLane(lane, () => asks("npm test", {}, approve))).toBe(false);
  expect(await askingAsLane(lane, () => asks("npm run build", {}, approve))).toBe(true);
  expect(await asks("npm run build", {}, approve)).toBe(true);
});

it("has no meaning where nobody answers: a script, one prompt at the start, a program that answers", async () => {
  await asks("npm test");
  for (const [more, isTty] of [
    [{}, false],
    [{ oneShot: true }, true],
    [{ nobodyAnswers: true }, true],
  ] as const) {
    const approve = gate(more, isTty);
    expect(await asks("npm test", {}, approve)).toBe(true);
    expect(cards.at(-1)!.yes).toBeUndefined();
  }
});

describe("looking", () => {
  it.each([
    ["a folder answered with ask me", false, true],
    ["a folder answered with ask me, without a fence", false, false],
    ["a trusted folder without a fence", true, false],
  ])("needs no card in %s", async (_name, trusted, fenced) => {
    state.trusted = trusted;
    posture.fenced = fenced;
    for (const line of [
      "ls -la",
      "cat src/a.js | head -50",
      "git status",
      "git diff",
      "grep -rn foo src",
      "find . -name '*.js' | wc -l",
      "node --version",
    ])
      expect(await asks(line), line).toBe(false);
    for (const line of ["cat .env.local", "ls ..", "sort -o a src/a.js", "node src/a.js"])
      expect(await asks(line), line).toBe(true);
  });

  it("starts none of the project's git programs, and leaves the files with secrets out of a search", async () => {
    await asks("git status");
    const status = withChangedRun(sandbox, {
      command: "bash",
      args: ["-lc", "git status"],
      cwd: ".",
    });
    expect(status.args.at(-1)).toMatch(
      /^git --no-optional-locks -c core\.fsmonitor=false -c core\.hooksPath=.* status --ignore-submodules=all$/u,
    );
    await asks("grep -Rn foo src | head -5");
    const search = withChangedRun(sandbox, {
      command: "bash",
      args: ["-lc", "grep -Rn foo src | head -5"],
      cwd: ".",
    });
    expect(search.args.at(-1)).toMatch(/^grep -rn '--exclude=\.env\*' .* foo src \| head -5$/u);
    // Used up: the next run of the same line starts as it is written.
    expect(
      withChangedRun(sandbox, { command: "bash", args: ["-lc", "git status"], cwd: "." }).args.at(
        -1,
      ),
    ).toBe("git status");
  });

  it("puts its changes at their place in a line that writes the repository as well", async () => {
    await asks("git add package.json");
    const line = "git add package.json && git status";
    expect(await asks(line)).toBe(false);
    const run = withChangedRun(sandbox, { command: "bash", args: ["-lc", line], cwd: "." });
    expect(run.args.at(-1)).toMatch(
      /^git add package\.json && git --no-optional-locks -c core\.fsmonitor=false -c core\.hooksPath=.* status --ignore-submodules=all$/u,
    );
    expect(await sandbox.run({ command: "bash", args: ["-lc", line], cwd: "." })).toMatchObject({
      exitCode: 0,
    });
  });

  it("asks as before after the person refused a team's changes, and in a script", async () => {
    state.refused = true;
    expect(await asks("ls")).toBe(true);
    state.refused = false;
    expect(await asks("ls", {}, gate({ oneShot: true }))).toBe(true);
  });
});

it("follows a line through its cd, in a trusted folder too", async () => {
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-yes-outside-")));
  writeFileSync(path.join(outside, "notes.txt"), "x");
  symlinkSync(path.join(outside, "notes.txt"), path.join(root, "src", "link.txt"));
  state.trusted = true;
  try {
    for (const line of [
      "cat src/link.txt",
      "cd src && cat link.txt",
      "cd src; cat link.txt | sort",
      "cd src && cat *.txt",
    ]) {
      expect(await asks(line), line).toBe(true);
      expect(cards.at(-1)).toMatchObject({
        factor: "outside_workspace_path",
        yes: { always: expect.stringContaining("this is outside") },
      });
    }
    expect(await asks("cd src && cat a.js")).toBe(false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
