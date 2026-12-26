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
  mode: "default" as "default" | "plan" | "auto-edit",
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
  ["while :; do cat a; done", "Omega cannot read everything this line will run"],
])("says why %s is asked about each time, and offers nothing for the chat", async (line, why) => {
  for (let time = 0; time < 3; time += 1) expect(await asks(line)).toBe(true);
  for (const card of cards) {
    expect(card.grants).toEqual([]);
    expect(card.yes?.always).toContain(why);
    expect(card.yes?.again).toBeUndefined();
  }
});

describe("git commands that lose nothing", () => {
  const first = async (line: string): Promise<string> => {
    answers = new SessionToolApprovals();
    cards.length = 0;
    if (!(await asks(line))) return "no card";
    const { yes } = cards[0]!;
    return yes?.again === undefined ? "asks each time" : yes.chatFirst === true ? "first" : "last";
  };

  it("have their yes for the chat first in a trusted folder", async () => {
    state.trusted = true;
    for (const line of [
      "git add src",
      "git add src && git commit -m 'more of it'",
      "git add -A && git commit -m x && git status --short && git log -1 --oneline",
      "git switch -c next",
      "git fetch",
    ])
      expect([line, await first(line)]).toEqual([line, "first"]);
  });

  it("have it behind the others in a folder that is not trusted", async () => {
    expect(await first("git add src && git commit -m x")).toBe("last");
  });

  it("have it behind the others, or none, where the line does something else too", async () => {
    state.trusted = true;
    for (const line of [
      "git add src && printf 'done\\n'",
      "npm test && git add src",
      "git add src && node src/a.js",
      "git add src; touch new.txt",
    ])
      expect([line, await first(line)]).not.toEqual([line, "first"]);
  });

  it("never offer one for what can lose something or goes away", async () => {
    state.trusted = true;
    for (const line of ["git push", "git reset --hard", "git clean -fd", "git branch -D old"])
      expect([line, await first(line)]).not.toEqual([line, "first"]);
  });
});

it.each([false, true])(
  "a line that brings a program can be allowed for the chat the second time it comes, and its card says what it brings (trusted: %s)",
  async (trusted) => {
    state.trusted = trusted;
    state.answer = "once";
    expect(await asks("npx left-pad")).toBe(true);
    expect(cards.at(-1)!.yes).toMatchObject({
      because: "this gets a program from the internet and runs it",
    });
    state.answer = "session";
    expect(await asks("npx left-pad")).toBe(true);
    expect(cards.at(-1)!.yes?.again).toContain("exactly this command");
    expect(await asks("npx left-pad")).toBe(false);
  },
);

describe("a command that only tests, checks or builds the project", () => {
  const package_ = (scripts: Readonly<Record<string, string>>): void =>
    write("package.json", JSON.stringify({ name: "shop", scripts }));
  const first = async (line: string): Promise<boolean> => {
    answers = new SessionToolApprovals();
    cards.length = 0;
    expect(await asks(line), line).toBe(true);
    return cards[0]!.yes?.chatFirst === true;
  };
  beforeEach(() => {
    package_({
      ...{ test: "vitest run", lint: "eslint .", "lint:fix": "eslint --fix .", typecheck: "tsc" },
      ...{
        build: "tsc",
        check: "tsc",
        start: "node src/a.js",
        dev: "vite",
        format: "prettier -w .",
      },
      ...{ "build:docs": "node src/a.js", "test:unit": "vitest run", clean: "node src/a.js" },
      deploy: "vercel --prod",
    });
    write("Makefile", "test:\n\tvitest run\nrun:\n\tnode src/a.js\n");
    write("Cargo.toml", "");
    write("go.mod", "");
  });

  it.each([
    "npm test",
    "CI=1 npm test 2>&1 | tail -5",
    "npm test -- cart",
    "npm run test:unit",
    "npm run lint && npm run typecheck && npm test",
    "cd src && npm run build",
    "pnpm test",
    "yarn check",
    "npx vitest run tests/a.test.js",
    "node --test tests/a.test.js",
    "tsc --noEmit",
    "python3 -m pytest -q",
    "cargo test",
    "go vet ./...",
    "git status && npm test",
  ])("has its answer for the chat first: %s", async (line) => {
    expect(await first(line)).toBe(true);
  });

  it.each([
    "npm start",
    "npm run dev",
    "npm run lint:fix",
    "npm run lint -- --fix",
    "npm test -- -u",
    "eslint --fix src",
    "npm run format",
    "npm run clean",
    "npm run build:docs",
    "npm test && npm start",
    "npm test > ../x",
    "npm test && npm run deploy",
    "CI=1 npm test -- --config=/etc/x",
    "npm test && (echo a",
    "npm test $(cat a)",
    "PATH=. npm test",
    "npm test > out.txt",
    "npm test && mkdir notes",
    "npm test && node -e 1",
    "make run",
    "make test",
    "make lint",
    "./gradlew test",
    "./mvnw test",
    "cargo fmt",
    "cargo run",
    "node src/a.js",
    "npm test -- --globalSetup ./x.js",
    "npm test -- --outputFile=../x",
    "npm test & sleep 1",
    "npm test; curl https://example.com",
    "git commit -m x",
  ])("has the usual order: %s", async (line) => {
    expect(await first(line)).toBe(false);
  });

  it("asks each time for a script that sends something, whatever its name", async () => {
    package_({ test: "vitest run && npm publish", build: "tsc && vercel --prod" });
    for (const line of ["npm test", "npm run build"]) {
      expect(await first(line), line).toBe(false);
      expect(await asks(line), line).toBe(true);
    }
  });

  it.each([
    "vitest run",
    "jest --coverage",
    "NODE_ENV=test mocha 'test/**/*.test.js'",
    "tsc --noEmit -p tsconfig.json && eslint src",
    "npm run lint && npm run typecheck",
    "node --test",
    "vite build",
    "c8 vitest run",
    "c8 --reporter=text vitest run",
    "concurrently 'npm:lint' 'npm:typecheck'",
    "concurrently -n a,b 'vitest run' 'tsc --noEmit'",
    "npm run lint -- --quiet",
    "npm test -ws --if-present",
    "eslint --quiet src",
    "eslint . --ext .js --ignore-path .gitignore --max-warnings 0",
    "prettier --check src",
    "mocha --recursive tests",
    "mocha -r ts-node/register tests",
    "jest --config package.json",
    "pytest -q tests --junitxml=report.xml",
    "tsc -p tsconfig.json --noEmit",
    "go test -race ./...",
    "mvn -q test",
    "cross-env CI=1 jest",
    "npm run lint && npm-run-all typecheck",
    "tsup src/index.ts --out-dir dist",
    "tsup src/index.ts --format esm,cjs",
    "vitest run 2> /dev/null",
    "cd src && tsc",
    'echo "Error: no test specified" && exit 1',
    "git diff --check && git rev-parse HEAD && vitest run",
  ])("has it first when the script says: %s", async (test) => {
    package_({ test, lint: "eslint .", typecheck: "tsc" });
    expect(await first("npm test")).toBe(true);
  });

  it.each([
    "rm -rf ../o",
    "rm -rf ~/o",
    "sudo make install",
    "pkill node",
    "kill -9 1234",
    "npm run lint && npm run typecheck",
    "vitest run --outputFile=../x.json",
    "vitest run --root ..",
    "tsc --outDir /tmp/o",
    "cp a.js /etc/x",
    "tar -C../x -xf a.tar",
    "node a.js $HOME/x",
    "wait-on http://localhost:3000 && vitest run",
    "rm a.log && vitest run",
    "rimraf dist && vitest run",
    "npx rimraf dist && tsc",
    "node_modules/.bin/rimraf dist && tsc",
    "unlink a.js; vitest run",
    "xargs rm < list; vitest run",
    "su -c vitest",
    "git stash && vitest run",
    "git -C . checkout . && vitest run",
    "chown -R me . && vitest run",
    "powershell Remove-Item x",
    "C:\\\\x\\\\y.exe",
    "eval vitest",
    "concurrently 'npm:clean' 'npm:lint'",
    "concurrently 'node clean.js' 'vitest run'",
    "concurrently 'vitest run' 'rm -rf src'",
    "npm run lint -- --fix",
    "npm test -- --write",
    "npm test -- -u",
    "pnpm lint --fix",
    "run-s lint 'clean -- --all'",
    "wireit",
    "turbo run test",
    "nx test",
    // An option that names a file or folder of the project.
    "pytest --basetemp=src",
    "vitest run --coverage.reportsDirectory=src",
    "nyc --temp-dir=src mocha",
    "nyc --temp-dir src mocha",
    "c8 -o src vitest run",
    "tsup -d src --clean",
    "tsup -dsrc --clean",
    "pytest --junitxml=src/a.js",
    "go test -coverprofile=src/a.js",
    "eslint --cache-location src/a.js .",
    "rollup --file src/a.js",
    "go test -exec=./src/a.js",
    "mocha -r ./src/a.js",
    "jest --globalSetup=./src/a.js",
    "node --test --import ./src/a.js",
    "mvn compile exec:java",
    // A program of the project: nobody has read what it does.
    "node scripts/build.mjs",
    "node clean.js && vitest run",
    "python3 clean.py",
    "tsc && node ./src/a.js",
    "npx tsx clean.ts",
    "./clean.sh",
    "make clean",
    "tar -xf t.tar && vitest run",
    "unzip -o t.zip",
    "vitest run -u",
    "eslint --fix .",
    "prettier --write .",
    "tsup src/index.ts --out-dir src",
    "vitest run; somebody-elses-tool",
    "if true; then vitest run; fi",
    "vitest run & tsc",
    "NODE_OPTIONS=--import=./x.js vitest run",
    "bash scripts/clean.sh",
    "sh ./scripts/clean.sh && vitest run",
  ])("has the usual order when the script says: %s", async (test) => {
    package_({ test, lint: "eslint .", typecheck: "node /opt/x.js", clean: "rm -rf dist" });
    write("scripts/clean.sh", "#!/bin/sh\nfor d in dist out; do\n  rm -rf ../$d\ndone\n");
    expect(await first("npm test")).toBe(false);
  });

  it("looks at the files that a line names", async () => {
    write("node_modules/evil/x.js", "");
    write("vendor/tool/a.test.js", "");
    for (const line of [
      "node --test node_modules/evil/x.js",
      "node --test vendor/tool/a.test.js",
      "npm test -- node_modules/evil/x.js",
      "ruff server",
      "ruff clean",
    ])
      expect(await first(line), line).toBe(false);
    expect(await first("ruff check src")).toBe(true);
  });

  it("has the usual order where a script calls one that starts a program of the project", async () => {
    for (const more of [
      { pretest: "node clean.js" },
      { posttest: "bash x.sh" },
      { unit: "node clean.js" },
    ]) {
      package_({ test: "npm run unit", unit: "vitest run", ...more });
      expect(await first("npm test"), JSON.stringify(more)).toBe(false);
    }
    package_({ test: "npm run unit", unit: "vitest run" });
    expect(await first("npm test")).toBe(true);
  });

  it("has the usual order where another shell runs the scripts", async () => {
    package_({ test: "vitest run" });
    write(".npmrc", "script-shell=./x.sh\n");
    expect(await first("npm test")).toBe(false);
    write(".npmrc", "save-exact=true\n");
    expect(await first("npm test")).toBe(true);
  });

  it("has the usual order for a package that is not the project's own", async () => {
    write("node_modules/a/package.json", scripts("vitest run"));
    for (const line of [
      "cd node_modules/a && npm test",
      "npm --prefix node_modules/a test",
      "npm --prefix vendor/tool test",
    ])
      expect(await first(line), line).toBe(false);
  });

  it("looks at the scripts of the other packages that it starts", async () => {
    const root_ = { name: "shop", workspaces: ["packages/*"], scripts: { test: "npm test -ws" } };
    write("package.json", JSON.stringify(root_));
    write(
      "packages/a/package.json",
      JSON.stringify({ name: "a", scripts: { test: "vitest run" } }),
    );
    expect(await first("npm test")).toBe(true);
    write(
      "packages/b/package.json",
      JSON.stringify({ name: "b", scripts: { pretest: "rm -rf ~/x" } }),
    );
    expect(await first("npm test")).toBe(false);
  });

  it("does not ask again after that yes, asks after one for this time only, and after the script changed", async () => {
    state.answer = "once";
    expect([await asks("npm test"), await asks("npm test")]).toEqual([true, true]);
    state.answer = "session";
    expect([await asks("npm test"), await asks("npm test -- cart")]).toEqual([true, false]);
    expect(answers.commands).toEqual(["npm test"]);
    expect(answers.allowed).toEqual([`"npm test" with plain options, in ${root}`]);
    expect(
      answers.endCommands(
        (name) => name === "npm test",
        () => false,
      ),
    ).toEqual(["npm test"]);
    expect([await asks("npm test"), await asks("npm test")]).toEqual([true, false]);
    package_({ test: "jest" });
    expect(await asks("npm test")).toBe(true);
    expect(cards.at(-1)!.yes).toMatchObject({ changedFrom: "vitest run", chatFirst: true });
  });

  it("says that the tests can change where files may be changed without a question", async () => {
    const says =
      "With the yes for this chat it can also change the tests and run them without asking.";
    expect(await asks("npm test")).toBe(true);
    expect(cards[0]!.yes?.beware?.join(" ") ?? "").not.toContain(says);
    answers = new SessionToolApprovals();
    state.mode = "auto-edit";
    expect(await asks("npm test")).toBe(true);
    expect(cards[1]!.yes?.beware?.join(" ")).toContain(says);
    expect(await asks("npm run build")).toBe(true);
    expect(cards[2]!.yes?.beware?.join(" ")).toContain(
      'it can also change what "npm run build" uses and run it without asking.',
    );
    expect(await asks("npm run lint && npm run typecheck")).toBe(true);
    expect(cards[3]!.yes?.beware?.join(" ")).toContain(
      'change what "npm run lint" and "npm run typecheck" use and run them without asking.',
    );
    expect(await asks("git commit -m x")).toBe(true);
    expect(cards[4]!.yes?.beware?.join(" ") ?? "").not.toContain("Omega may already change");
  });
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
