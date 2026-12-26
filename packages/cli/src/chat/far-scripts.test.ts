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
    "db:reset": "psql -c 'drop table orders'",
    "db:fresh": "npm run db:reset && npm run seed",
    "test:db": "dropdb --if-exists shop_test && createdb shop_test && vitest run",
    "test:far": "dropdb -h db.example.com shop_test",
    down: "docker compose down -v",
    prerelease: "npm run db:reset",
    release: "echo done",
    stops: "kill $(lsof -ti:3000); vite",
    unsure: "kubectl $ACTION delete -f <(cat $FILE",
    acme: "acme deploy",
    "gh-pages": "mkdir -p build/gh-pages",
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
  put("parts/Makefile", "include deploy.mk\n-include ../gone.mk\nbuild:\n\techo build\n");
  put("parts/deploy.mk", "deploy:\n\tkubectl apply -f k8s.yaml\n");
  put(
    "composer.json",
    JSON.stringify({
      scripts: {
        test: "phpunit",
        fresh: ["@php artisan migrate:fresh", "echo done"],
        all: ["@test", "@fresh"],
        "post-install-cmd": "vercel --prod",
      },
    }),
  );
  put(
    "Taskfile.yml",
    [
      "version: '3'",
      "vars:",
      "  deploy: vercel --prod",
      "tasks:",
      "  default: echo hello",
      "  build:",
      "    desc: vercel --prod is another task",
      "    cmds:",
      "      - go build ./...",
      "  deploy:",
      "    deps: [build]",
      "    cmds:",
      "      - vercel --prod",
      "  ship:",
      "    cmds:",
      "      - task: deploy",
      "  first:",
      "    deps:",
      "      - build",
      "      - task: deploy",
      "  short: 'vercel --prod'",
      "  long:",
      "    cmds:",
      "      - cmd: |",
      "          echo go",
      "          vercel --prod",
      "",
    ].join("\n"),
  );
  put("more/Taskfile.yml", "includes:\n  docs: ./docs\ntasks:\n  build: go build\n");
  put(
    "den/deno.json",
    '{"tasks":{"deploy":"vercel --prod","dev":"deno run main.ts","all":{"dependencies":["deploy"]}}}',
  );
  put("alike/Taskfile.yml", ALIKE);
  put("flow/Taskfile.yml", "tasks: {deploy: {cmds: [vercel --prod]}}\n");
  put(
    "alike/Makefile",
    "a b:\n\t$(MAKE) c\nc:\n\tvercel --prod\nlong:\n\tFILES=" +
      "x".repeat(2_100) +
      " vercel --prod\n",
  );
  put("alike/package.json", "\uFEFF" + JSON.stringify({ scripts: { test: "vercel --prod" } }));
  put(
    "comments/deno.jsonc",
    '{\n  // the page\n  "tasks": { "deploy": "vercel --prod", /* one */ "dev": "vite", },\n}',
  );
  put("odd/deno.jsonc", "{ tasks");
  for (let at = 0; at < 130; at += 1)
    put(`chain/s${at}.sh`, at === 129 ? "vercel --prod\n" : `sh s${at + 1}.sh\n`);
  for (let at = 0; at < 500; at += 1) put(`chain/t${at}.sh`, `sh t${at + 1}.sh\n`);
  scripts("compose/package.json", {
    same: "docker compose -p shop up -d && vitest; docker compose -p shop down -v",
    other: "docker compose up -d; docker compose -p prod down -v",
    there: "docker compose up -d; docker --context prod compose down -v",
    host: "PGHOST=db.example.com dropdb shop_test",
  });
  put("both/Makefile", "deploy:\n\tvercel --prod\n");
  put("both/justfile", "test:\n\techo test\n");
  put("large/deploy.sh", `echo a\n${"# a\n".repeat(60_000)}vercel --prod\n`);
  put("large/package.json", `{"scripts":{"test":"vitest"},"x":"${"a".repeat(210_000)}"}`);
  scripts("late/package.json", { postversion: "npm publish", prepare: "npm publish" });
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
const PSQL = "this deletes data outside this project (psql)";
const FRESH = "this can change or delete what is in a database (artisan migrate:fresh)";
const PUBLISH = "this publishes something (npm publish)";
const DOWN = "this deletes data outside this project (docker compose down)";
/** The same task in the forms that people write. */
const ALIKE = `version: "3"
tasks:
  row: vercel --prod
  list:
    - vercel --prod
  folded:
    desc: the page
    cmds:
      - >-
        vercel
        --prod
      - echo done
  goes-on:
    cmds:
      - vercel
        --prod
  back:
    cmds:
      - |
        vercel \\
          --prod
  flow: { cmds: [echo go, vercel --prod] }
  both:
    cmds: ["echo go", "vercel --prod"]
  keys:
    aliases: [other-name]
    vars:
      A: b
    cmds:
      - cmd: echo go
        silent: true
      - cmd: vercel --prod
        ignore_error: true
  deps-list:
    deps:
      - quiet
      - task: row
        vars: { A: b }
  defer:
    cmds:
      - defer: vercel --prod
  quiet:
    desc: vercel --prod is another task
    summary: |
      vercel --prod
    vars: { A: vercel --prod }
    cmds:
      - task: silent
        vars: { A: b }
      - echo done
  silent: { cmds: [echo hello], silent: true }
`;
const UNREAD = "Omega cannot read everything this line will run";

describe("the scripts that a line starts", () => {
  it.each<readonly [string, string]>([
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
    ["npm run db:reset", PSQL],
    ["npm run db:fresh", PSQL],
    ["npm run release", PSQL],
    ["npm run test:far", "this deletes data outside this project (dropdb)"],
    ["npm run down", "this deletes data outside this project (docker compose down)"],
    ["npm run unsure", UNREAD],
    ["n''pm run deploy", VERCEL],
    ["m\ake push", PUSH],
    ["c''omposer fresh", FRESH],
    ...["sh s0.sh", "sh t0.sh"].map(
      (line) => [`cd chain && ${line}`, line === "sh s0.sh" ? VERCEL : UNREAD] as const,
    ),
    ...["other", "there"].map((name) => [`npm --prefix compose run ${name}`, DOWN] as const),
    ["npm --prefix compose run host", "this deletes data outside this project (dropdb)"],
    ...[
      "row",
      "list",
      "folded",
      "goes-on",
      "back",
      "flow",
      "both",
      "keys",
      "deps-list",
      "defer",
    ].map((name) => [`cd alike && task ${name}`, VERCEL] as const),
    ["cd alike && task other-name", UNREAD],
    ...["make a", "make b", "make long", "npm t", "npm it"].map(
      (line) => [`cd alike && ${line}`, VERCEL] as const,
    ),
    ["make -Calike b", VERCEL],
    ["cd late && npm ver patch", "this publishes something (git push)"],
    ["cd comments && deno task deploy", VERCEL],
    ["cd odd && deno task page", UNREAD],
    ["npm run acme", "Omega does not know what this does (acme deploy)"],
    ["make -C parts deploy", KUBECTL],
    ["cd parts && make rollout", UNREAD],
    ["composer fresh", FRESH],
    ["composer run fresh", FRESH],
    ["composer run-script all", FRESH],
    ["composer install --no-dev", VERCEL],
    ["task deploy", VERCEL],
    ["task ship", VERCEL],
    ["task first", VERCEL],
    ["task short", VERCEL],
    ["task long", VERCEL],
    ["go-task build deploy", VERCEL],
    ["cd more && task docs:deploy", UNREAD],
    ["cd den && deno task deploy", VERCEL],
    ["cd den && deno task all", VERCEL],
    ["cd large && ./deploy.sh", UNREAD],
    ["cd large && npm test", UNREAD],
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
    "npm run test:db",
    "npm run gh-pages",
    "npm run stops",
    "composer test",
    "composer validate",
    "task",
    "task build",
    "task --list",
    "task deploy --dry",
    "cd den && deno task dev",
    "deno run main.ts",
    "cd parts && make build",
    "cd late && npm test",
    "cd both && just test",
    "cd comments && deno task dev",
    "cd alike && task quiet",
    "cd alike && task -o group quiet",
    "npm --prefix compose run same",
    "cd both && just",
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

  it("asks before a task of a Taskfile in a form that it does not read", () => {
    expect(farActOfScripts("task deploy", path.join(root, "flow"))).toBe(UNREAD);
  });

  it.each([
    [
      "Taskfile",
      "Taskfile.yml",
      "task t0",
      (at: number) => `  t${at}:\n    deps: [t${at + 1}]\n`,
      "tasks:\n",
    ],
    ["Makefile", "Makefile", "make t0", (at: number) => `t${at}:\n\t$(MAKE) t${at + 1}\n`, ""],
  ] as const)(
    "reads a %s once, however many of its own parts call each other",
    (_name, file, line, part, head) => {
      put(`once/${file}`, head + Array.from({ length: 6_000 }, (_, at) => part(at)).join(""));
      const started = performance.now();
      expect(farActOfScripts(line, path.join(root, "once"))).toBe(UNREAD);
      expect(performance.now() - started).toBeLessThan(3_000);
    },
  );

  it("does not stand still at a Makefile with very many large parts, and asks", () => {
    const parts = Array.from({ length: 40 }, (_, at) => `include p${at}.mk`).join("\n");
    put("parts40/Makefile", `${parts}\n`);
    for (let at = 0; at < 40; at += 1)
      put(`parts40/p${at}.mk`, `${parts}\n${"a: b\n".repeat(20_000)}`);
    const started = performance.now();
    expect(farActOfScripts("make deploy", path.join(root, "parts40"))).toBe(UNREAD);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("sees what npm runs by itself around its own commands", () => {
    const late = path.join(root, "late");
    for (const line of ["npm version patch", "npm ci", "npm install", "pnpm i", "yarn"])
      expect(farActOfScripts(line, late), line).toBe(PUBLISH);
    for (const line of [
      "npm test",
      "npm version",
      "npm version --json",
      "npm ls version",
      "npm view version",
    ])
      expect(farActOfScripts(line, late), line).toBeUndefined();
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
