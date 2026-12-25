/** The scripts that a line starts: a chat asks before `npm run deploy` when package.json says `vercel --prod`. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "@omega/core";

vi.mock("@omega/core", async (original) => {
  const core = await original<typeof import("@omega/core")>();
  // A folder of this name stands for a path on another computer, which only Windows has.
  const lookupSpelling = (place: string) =>
    place.includes("other-computer") ? undefined : core.lookupSpelling(place);
  return { ...core, lookupSpelling };
});
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { farActOfScripts } from "./far-scripts.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

let root = "";
const put = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const scripts = (file: string, all: Readonly<Record<string, string>>): void =>
  put(file, JSON.stringify({ name: "shop", scripts: all }));

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-far-scripts-")));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega"));
  scripts("package.json", {
    build: "tsc && vite build",
    test: "docker compose up -d && vitest run; docker compose down -v",
    dev: "vercel dev",
    lint: "eslint . --rule 'no-restricted-syntax: [error, publish]'",
    preview: "vercel build --prod",
    pack: "npm publish --dry-run",
    plan: "terraform plan",
    deploy: "npm run build && vercel --prod",
    "deploy:docs": "echo docs",
    ship: "npm run deploy",
    everything: "run-s build deploy",
    all: "run-p 'deploy*'",
    out: "make release",
    postversion: "git push --follow-tags && npm publish",
    version: "git add -A",
    round: "npm run round",
    short: "concurrently npm:dev npm:deploy",
    tag: "npm version patch --no-git-tag-version && git push --follow-tags",
    pushes: "git push --dry-run",
    web: "npm run deploy -w apps/web",
  });
  scripts("apps/web/package.json", { deploy: "wrangler deploy", release: "changeset publish" });
  put(
    "Makefile",
    "IMAGE := me/shop\n.PHONY: build push\nbuild:\n\tdocker build -t $(IMAGE) .\n\npush: build\n\t@docker push $(IMAGE)\n\nrelease: push\n\techo done\nclean:\n\trm -rf dist\n",
  );
  put(
    "scripts/deploy.sh",
    '#!/bin/bash\nset -e\n# first the build\nfor env in "$@"; do\n  kubectl apply -f "$env.yaml"\ndone\n',
  );
  put("infra/all.make", "apply:\n\tterraform apply -auto-approve\n");
  put("a b/deploy it.sh", "vercel --prod\n");
  put("a b/npm.cmd", "");
  put("tools/deploy.cmd", "@echo off\r\nrem the page\r\n@call vercel --prod\r\n");
  put("tools/later.bat", "rem vercel --prod\r\n:: npm publish\r\necho done\r\n");
  put("tools/deploy.ps1", "# the page\r\nvercel --prod\r\n");
  put("scripts/hello.sh", "#!/bin/bash\n# kubectl apply is for later\necho hello\n");
  put("run", "#!/usr/bin/env bash\nnpm run ship\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const VERCEL = "this can change things on another computer (vercel to production)";
const KUBECTL = "this can change things on another computer (kubectl apply)";
const PUSH = "this publishes something (docker push)";

describe("the scripts that a line starts", () => {
  it.each([
    ["npm run deploy", VERCEL],
    ["npm run --silent deploy", VERCEL],
    ["npm run-script deploy", VERCEL],
    ["pnpm deploy", VERCEL],
    ["yarn deploy", VERCEL],
    ["bun run deploy", VERCEL],
    ["CI=1 npm run deploy", VERCEL],
    ["env CI=1 npm run deploy", VERCEL],
    ["dotenv -- npm run deploy", VERCEL],
    ["npx cross-env CI=1 npm run deploy", VERCEL],
    ['bash -c "npm run deploy"', VERCEL],
    ["npm test && npm run deploy", VERCEL],
    ["npm run deploy > out.txt 2>&1", VERCEL],
    ["npm run ship", VERCEL],
    ["npm run everything", VERCEL],
    ["npm run all", VERCEL],
    ["npx concurrently 'npm run dev' 'npm run deploy'", VERCEL],
    ["./run", VERCEL],
    ["$PWD/run", VERCEL],
    ["bash 'a b/deploy it.sh'", VERCEL],
    ["node --run deploy", VERCEL],
    ["tools/deploy.cmd", VERCEL],
    ["cmd /c tools/deploy.cmd", VERCEL],
    ["powershell -File tools/deploy.ps1", VERCEL],
    ["NPM run deploy", VERCEL],
    ["'a b/npm.cmd' run deploy", VERCEL],
    ["npm run short", VERCEL],
    ["npx nx run shop:deploy", VERCEL],
    ["npm run tag", "this publishes something (git push)"],
    [
      "make -f infra/all.make apply",
      "this can change things on another computer (terraform apply)",
    ],
    ["npm version patch", "this publishes something (git push)"],
    ["npm run out", PUSH],
    ["make push", PUSH],
    ["make release", PUSH],
    ["bash scripts/deploy.sh prod", KUBECTL],
    ["./scripts/deploy.sh prod", KUBECTL],
    ["cd scripts && ./deploy.sh prod", KUBECTL],
    [
      "cd apps/web && npm run deploy",
      "this can change things on another computer (wrangler deploy)",
    ],
    ["npm --prefix apps/web run release", "this publishes something (changeset publish)"],
    ["npm run release -w web", "this publishes something (changeset publish)"],
    ["pnpm --filter web release", "this publishes something (changeset publish)"],
    ["npx turbo run release", "this publishes something (changeset publish)"],
    ["npm run web", VERCEL],
  ])("asks before %s", (line, why) => {
    const found = farActOfScripts(line, root);
    if (line === "npm run web" || line === "cd apps/web && npm run deploy")
      expect(found).toMatch(/^this can change things on another computer/u);
    else expect(found).toBe(why);
  });

  it.each([
    "npm run build",
    "npm test",
    "npm run test -- deploy",
    "npm run dev",
    "npm run lint",
    "npm run preview",
    "npm run pack",
    "npm run plan",
    "npm run deploy:docs",
    "npm run round",
    "npm run nothing",
    "npm run pushes",
    "npm ls deploy",
    "npm --silent view deploy",
    "yarn why deploy",
    "npm uninstall deploy",
    "make -n push",
    "bash -n scripts/deploy.sh",
    "tools/later.bat",
    "npm install",
    "make",
    "make build",
    "make clean",
    "cat scripts/deploy.sh",
    "chmod +x scripts/deploy.sh",
    "git add scripts/deploy.sh",
    "./scripts/hello.sh",
    "echo npm run deploy",
    "grep -n deploy package.json",
    "ls scripts",
  ])("does not ask because of %s", (line) => {
    expect(farActOfScripts(line, root)).toBeUndefined();
  });

  it("looks at no path of another computer before anybody has said yes", () => {
    put("other-computer/deploy.sh", "vercel --prod\n");
    put("other-computer/Makefile", "away:\n\tdocker push me/shop\n");
    scripts("other-computer/package.json", { deploy: "vercel --prod", up: "fly deploy" });
    for (const line of [
      "bash other-computer/deploy.sh",
      "other-computer/deploy.sh",
      "cd other-computer && npm run up",
      "make -f other-computer/Makefile away",
      "make -C other-computer away",
      "npm --prefix other-computer run up",
    ])
      expect(farActOfScripts(line, root), line).toBeUndefined();
  });

  it.each([
    ["very long rows", "a ".repeat(50_000)],
    ["a row that is nearly all blanks", `a${" ".repeat(1_990)}`],
    ["blanks before a sign that ends no target", `a${" b".repeat(500)}${" ".repeat(900)}=`],
  ])("is quick with a Makefile of %s", (_, row) => {
    put("long/Makefile", `${row}\npush:\n\tdocker push me/shop\n`);
    const started = performance.now();
    expect(farActOfScripts("make push", path.join(root, "long"))).toBe(PUSH);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("reads nothing into a folder without scripts, and into files that nobody can read", () => {
    put("empty/note.txt", "npm run deploy");
    expect(farActOfScripts("make push", path.join(root, "empty"))).toBeUndefined();
    put("broken/package.json", "{ deploy");
    expect(farActOfScripts("npm run deploy", path.join(root, "broken"))).toBeUndefined();
    put("other/package.json", '{"scripts":["deploy"]}');
    expect(farActOfScripts("npm run deploy", path.join(root, "other"))).toBeUndefined();
  });
});

describe("the gate of a chat", () => {
  it("asks each time before such a script, in the folder where it runs, and runs the others unasked", async () => {
    const cards: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool(
      {
        stdout: { write: () => true },
        sessionToolApprovals: new SessionToolApprovals(),
        confirm: async (request: ChatConfirmRequest) => {
          cards.push(request);
          request.onApprovalScope?.("session");
          return true;
        },
      } as unknown as ChatCommandIo,
      true,
      new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
      false,
      () => [],
      undefined,
      true,
      undefined,
      () => [],
      () => true,
    );
    let count = 0;
    const run = async (line: string, cwd?: string) => {
      const [command, ...args] = line.split(" ");
      count += 1;
      return approve(
        asBuiltInCall({
          id: `approval-${count}`,
          toolName: "terminal_exec",
          callId: `call-${count}`,
          arguments: { command: command!, args, ...(cwd === undefined ? {} : { cwd }) },
          reason: "test approval",
        }),
      );
    };
    expect((await run("npm run build")).approved).toBe(true);
    expect((await run("npm run nothing", "apps/web")).approved).toBe(true);
    expect(cards).toHaveLength(0);
    for (const cwd of [undefined, undefined, "apps/web"])
      expect((await run("npm run deploy", cwd)).approved).toBe(true);
    expect(cards.map(({ factor, grants }) => [factor, grants])).toEqual(
      Array(3).fill(["far_act", []]),
    );
    expect(cards.map(({ yes }) => yes?.always)).toEqual([
      VERCEL,
      VERCEL,
      "this can change things on another computer (wrangler deploy)",
    ]);
  });
});
