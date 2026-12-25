/** A yes that holds covers what its card says and nothing else, and some lines get none. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerToCommand, type CommandAnswer } from "./command-yes.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

let root: string;
let answers: SessionToolApprovals;
const put = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const git = (...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: root,
    encoding: "utf8",
  });
const packageWith = (scripts: Record<string, string>, name = "shop"): string =>
  JSON.stringify({ name, scripts, workspaces: ["packages/*"] });

/** Asks for a line, gives the widest answer the card offers for the chat, and says what stood on the card. */
function ask(line: string, cwd?: string): CommandAnswer {
  const key = `${cwd ?? "."} ${line}`;
  const answer = answerToCommand({
    root,
    line,
    cwd,
    key,
    callId: "c",
    answers,
    standing: { trustedFolder: false, fenced: true },
    stopped: false,
    factor: "reduced_directory",
    kept: () => [],
    rate: () => undefined,
  });
  if (answer.covered === undefined) {
    answer.keep?.();
    answers.noteSeen(key);
  }
  return answer;
}
const twice = (line: string): CommandAnswer => {
  ask(line);
  return ask(line);
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-yes-card-")));
  git("init", "-q", "-b", "main");
  put(".gitignore", "node_modules\n");
  put("node_modules/.bin/vitest", "x");
  put("package.json", packageWith({ test: "vitest run" }));
  put("packages/cli/package.json", packageWith({ test: "vitest run" }, "cli"));
  for (const file of ["README.md", "src/a.js", "src/b.js", "scripts/build.sh", "run.sh"])
    put(file, "plain\n");
  git("add", ".");
  git("commit", "-q", "-m", "one");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  answers = new SessionToolApprovals();
});

describe("a script whose text acts somewhere else", () => {
  it.each([
    "npm publish",
    "cross-env NODE_ENV=production vercel --prod",
    "npx vercel --prod",
    "dotenv -e .env.prod -- npm publish",
    "sh -c 'npm publish'",
    "sudo terraform apply",
    "npx prisma migrate reset --force",
    "rails db:drop",
    "gsutil rm -r gs://b",
    "stripe refunds create",
    "curl -X DELETE https://api.example.com/v1/x",
    "lerna exec -- npm publish",
    "pnpm -r exec npm publish",
    "npm dist-tag add shop@1.0.0 latest",
    "tsc && node scripts/uploadArchives.js",
    "concurrently 'npm:build' 'aws s3 sync dist s3://b'",
    "doppler run -- fly deploy",
    "electron-builder --publish always",
    "$DEPLOY_COMMAND",
  ])("offers no answer for later: %s", (text) => {
    put("package.json", packageWith({ test: "vitest run", go: text }));
    const { card, keep, keepRules } = twice("npm run go");
    expect([card.again, keep, keepRules]).toEqual([undefined, undefined, undefined]);
    expect(card.always).toBeDefined();
  });

  it.each([
    "vitest run",
    "tsc -p . && node scripts/build.js",
    "cross-env NODE_ENV=production webpack --mode production",
    "rm -rf dist && tsc",
    "jest --resetMocks",
    "cargo build --release",
    "find dist -name '*.map' -delete",
    "prisma generate && next build",
    "eslint . --fix",
  ])("still offers one for %s", (text) => {
    put("package.json", packageWith({ test: "vitest run", go: text }));
    expect(ask("npm run go").card.again).toBeDefined();
    expect(ask("npm run go").covered).toBeDefined();
  });

  it("is found in the shell files a script or a line starts", () => {
    put("scripts/build.sh", "#!/bin/sh\n# npm publish is done by hand\necho built\n");
    put("package.json", packageWith({ go: "bash scripts/build.sh" }));
    expect(ask("npm run go").card.again).toBeDefined();
    expect(ask("bash scripts/build.sh").card.again).toBeDefined();
    put("scripts/build.sh", "#!/bin/sh\nset -e\nnpm publish\n");
    for (const line of ["npm run go", "bash scripts/build.sh", "./scripts/build.sh"])
      expect(twice(line).card.always, line).toContain("publish");
  });

  it("is found in the scripts a script calls and in the targets of a Makefile", () => {
    const scripts = { all: "npm run build && npm run last", build: "tsc", last: "run-s 'send:*'" };
    put("package.json", packageWith({ ...scripts, "send:it": "npm publish" }));
    expect(twice("npm run all").card.always).toContain("publish");
    put("package.json", packageWith({ ...scripts, "send:it": "echo done" }));
    expect(ask("npm run all").card.again).toBeDefined();
    put("Makefile", "all: build last\nbuild:\n\ttsc\nlast:\n\tnpm publish\ntest:\n\techo t\n");
    expect(twice("make all").card.always).toContain("publish");
    expect(ask("make test").card.again).toBeDefined();
  });
});

it.each([
  "npx vercel --prod",
  "npx changeset publish",
  "npx prisma migrate reset --force",
  "npx wrangler delete",
  "cargo publish",
  "mvn deploy",
  "npm publish -w packages/cli",
  "npm unpublish shop@1.0.0",
  "pnpm vercel --prod",
  "rclone sync dist remote:b",
  "gh release create v1",
  "npx rimraf src",
  "python3 manage.py flush",
  "tmux new -d 'npm publish'",
  "chamber exec shop -- terraform destroy",
])("a line that acts somewhere else is asked about each time: %s", (line) => {
  for (const { card, covered, keep, forOnce } of [ask(line), ask(line), ask(line)]) {
    expect([covered, card.again, keep, forOnce]).toEqual([undefined, undefined, undefined, true]);
    expect(card.always).toBeDefined();
  }
});

it.each([
  "npm install",
  "npm ci",
  "npm install lodash",
  "yarn",
  "pnpm i",
  "pip install -r requirements.txt",
  "uv sync",
  "cargo add serde",
])("an install is asked about each time: %s", (line) => {
  const { card, covered, forOnce } = twice(line);
  expect([covered, card.again, forOnce]).toEqual([undefined, undefined, true]);
  expect(card.always).toContain("installs packages");
});

it.each([
  "git add src/a.js",
  "git add .",
  "git commit -am x",
  "git switch main",
  "git checkout -b next",
  "git pull origin main",
  "git add src && npm test",
])("offers no answer for the git line itself: %s", (line) => {
  for (const { card, covered, keep } of [ask(line), ask(line), ask(line)])
    expect([covered, card.again, keep]).toEqual([undefined, undefined, undefined]);
});

it("a part that only looks holds on that yes only with Omega's changes in the line", () => {
  put("package.json", packageWith({ test: "vitest run" }));
  ask("npm test");
  expect(ask("npm test 2>&1 | tail -5").needsChanges).toBeUndefined();
  const { covered, needsChanges, changes } = ask("npm test && git diff");
  expect([covered !== undefined, needsChanges]).toEqual([true, true]);
  expect(changes.map(({ text }) => text).join()).toContain("exclude");
});

it("a yes to the tests of one package is none to another script text in another one", () => {
  put("package.json", packageWith({ test: "vitest run" }));
  put("packages/cli/package.json", packageWith({ test: "echo other" }, "cli"));
  git("commit", "-q", "-m", "cli", "packages/cli/package.json");
  expect(ask("npm test").card.again).toBeDefined();
  expect(ask("npm test").covered).toBeDefined();
  expect(ask("cd packages/cli && npm test").covered).toBeUndefined();
  expect(ask("npm test", "packages/cli").covered).toBeDefined();
});

it("keeps the yes to a script file for this chat only: nobody sees when the file changes", () => {
  put("run.sh", "#!/bin/sh\necho one\n");
  expect(ask("npm test").keepRules).toBeDefined();
  const { card, keepRules } = ask("./run.sh");
  expect([card.again, keepRules]).toEqual([expect.any(String), undefined]);
});
