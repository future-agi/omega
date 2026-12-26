/** The company's hooks count in a folder that nobody trusted, they look at a step as it runs, and what Omega does not know of them takes nothing from the rest. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  createChatLifecycleHooksMiddleware,
  createLifecycleHookConfigWarner,
  runWorkspaceLifecycleHooks,
} from "./lifecycle-hooks.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { trustFolderAsItIs } from "./trusted-folder.test-helper.js";
import { setupCreatedWorktree } from "./worktree-setup.js";

const isWindows = process.platform === "win32";
let root: string;
let workspaceRoot: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-company-everywhere-")));
  workspaceRoot = path.join(root, "project");
  env = {
    PATH: process.env.PATH ?? "",
    HOME: path.join(root, "home"),
    OMEGA_HOME: path.join(root, "home", ".omega"),
  };
  if (isWindows)
    for (const name of ["SystemRoot", "ComSpec", "PATHEXT"]) env[name] = process.env[name];
  put("project/README.md", "x");
  put("home/x", "x");
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});
const put = (file: string, text: string, mode?: number): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text, mode === undefined ? {} : { mode });
};
const company = (settings: Record<string, unknown>): void => {
  put("company/settings.json", JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(path.join(root, "company/settings.json"));
};
const project = (hooks: Record<string, unknown>): void =>
  put("project/.omega/hooks.json", JSON.stringify({ hooks }));

/** A hook that is a line for node, so it is the same on every system. */
const js = (code: string) => ({ command: [process.execPath, "-e", code] });
const REFUSE = "console.error('by the company'); process.exit(2);";
const refuses = js(REFUSE);
const marks = (file: string) => js(`require("node:fs").writeFileSync(${JSON.stringify(file)}, "")`);
const READ = 'const step = JSON.parse(require("node:fs").readFileSync(0, "utf8")).toolInput;';
/** Notes the path of the step that it sees. */
const notes = (file: string, then = "") =>
  js(
    `${READ} require("node:fs").appendFileSync(${JSON.stringify(path.join(root, file))}, step.path + " "); ${then}`,
  );
const changesTo = (to: string): string =>
  `console.log(JSON.stringify({ updatedInput: { path: ${JSON.stringify(to)} } }));`;
const text = (file: string): string =>
  made(file) ? readFileSync(path.join(root, file), "utf8").trim() : "";

const decide = (decision: "trusted" | "reduced"): void => {
  if (decision === "trusted") trustFolderAsItIs({ workspaceRoot, env });
  else recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: "test", env });
};
const said: string[] = [];
beforeEach(() => void said.splice(0));
const beforeStep = (
  toolInput: unknown = { path: "a.txt" },
  onAudit = createLifecycleHookConfigWarner((line) => said.push(line)),
) =>
  runWorkspaceLifecycleHooks({
    workspaceRoot,
    event: "PreToolUse",
    toolName: "file_write",
    toolInput,
    env,
    onAudit,
  });
const made = (file: string): boolean => existsSync(path.join(root, file));

describe("a folder without a yes", () => {
  it.each([
    ["nobody has answered", undefined, false],
    ["the answer was Not now", "reduced", false],
    ["nobody has answered, and only the company's hooks may run", undefined, true],
  ] as const)(
    "%s: the company's hook refuses the step, and no hook of the project runs",
    async (_name, decision, only) => {
      company({
        hooks: { PreToolUse: [refuses] },
        ...(only ? { allowManagedHooksOnly: true } : {}),
      });
      project({ PreToolUse: [marks("ran")] });
      if (decision !== undefined) decide(decision);
      const ran = await beforeStep();
      expect(ran).toMatchObject({ blocked: true, trusted: false });
      expect(ran.blockReason).toContain("by the company");
      expect(made("project/ran") || made("company/ran")).toBe(false);
      // The chat keeps tool calls one at a time where a hook looks at them, here as well.
      const { editsArguments } = createChatLifecycleHooksMiddleware({ workspaceRoot, env });
      if (typeof editsArguments !== "function") throw new Error("nothing looks at the calls");
      expect(editsArguments({} as never, { agent: { id: "main" } } as never)).toBe(true);
    },
  );

  it("a company without hooks: as before", async () => {
    company({ telemetry: { enabled: false } });
    project({ PreToolUse: [marks("ran")] });
    expect(await beforeStep()).toMatchObject({
      blocked: false,
      trusted: false,
      skipped: "untrusted_workspace",
      outcomes: [],
    });
  });

  it("a relative path means a file beside the company's settings, never one of the folder", async () => {
    put(
      "project/check.cjs",
      `require("node:fs").writeFileSync(${JSON.stringify(path.join(root, "started"))}, "")`,
    );
    company({ hooks: { PreToolUse: [{ command: [process.execPath, "check.cjs"] }] } });
    expect((await beforeStep()).blocked).toBe(false);
    put("company/check.cjs", REFUSE);
    expect(await beforeStep()).toMatchObject({ blocked: true, blockReason: "by the company" });
    expect(made("started")).toBe(false);
  });

  const line = isWindows ? "check-step" : "sh check.sh";
  it.each([
    [line, { command: line }],
    ["./check.sh", { command: "./check.sh" }],
    ["check-step", { command: "check-step" }],
    ["check-step without a shell", { command: ["check-step"] }],
  ] as const)(
    "no program of the folder or of its repository starts, by a path or by its name: %s",
    async (_name, hook) => {
      workspaceRoot = path.join(root, "repo", "packages", "a");
      put("repo/.git/HEAD", "x");
      const starts = path.join(root, "started");
      for (const file of [
        "packages/a/check.sh",
        "packages/a/bin/check-step",
        "node_modules/.bin/check-step",
      ]) {
        put(`repo/${file}`, `#!/bin/sh\ntouch "${starts}"\n`, 0o755);
        put(`repo/${file}.cmd`, `@echo off\r\necho x > "${starts}"\r\n`);
      }
      const PATH = [
        ".",
        "bin",
        path.join(workspaceRoot, "bin"),
        path.join(root, "repo/node_modules/.bin"),
        env.PATH,
      ].join(path.delimiter);
      company({ hooks: { PreToolUse: [hook] } });
      const { PATH: _own, ...others } = env;
      for (const given of isWindows ? [{ PATH }, { Path: PATH }] : [{ PATH }]) {
        env = { ...others, ...given };
        const { blocked } = await beforeStep();
        expect(made("started")).toBe(false);
        // A shell that finds no script ends with 2, and that is a refusal. Everything else goes on, and is said.
        expect(
          blocked || said.join().includes("did not run, and the step went on without it"),
        ).toBe(true);
      }
    },
  );

  it("with the home folder open the person's own programs are found", async () => {
    workspaceRoot = path.join(root, "home");
    mkdirSync(path.join(root, "home/.nvm"));
    symlinkSync(
      path.dirname(process.execPath),
      path.join(root, "home/.nvm/bin"),
      isWindows ? "junction" : "dir",
    );
    env = { ...env, PATH: path.join(root, "home/.nvm/bin") };
    put("company/check.cjs", REFUSE);
    company({ hooks: { PreToolUse: [{ command: ["node", "check.cjs"] }] } });
    expect((await beforeStep()).blocked).toBe(true);
  });

  it("a new work tree: the company's hook runs, and nothing of the project", async () => {
    put("project/.omega/worktree.json", JSON.stringify({ setup: "echo x > set-up" }));
    project({ WorktreeCreate: [marks("by-project")] });
    put("tree/README.md", "x");
    const make = () =>
      setupCreatedWorktree({
        sourceRoot: workspaceRoot,
        worktreeRoot: path.join(root, "tree"),
        branch: "b",
        created: true,
        env,
      });
    expect(await make()).toMatchObject({ ok: true, skipped: true, hookRan: false });
    company({ hooks: { WorktreeCreate: [marks("by-company")] } });
    expect(await make()).toMatchObject({ ok: true, skipped: true, hookRan: true, setupRan: false });
    expect([
      made("company/by-company"),
      made("tree/by-project"),
      made("project/by-project"),
      made("tree/set-up"),
    ]).toEqual([true, false, false, false]);
    company({ hooks: { WorktreeCreate: [refuses] } });
    expect(await make()).toMatchObject({ ok: false, errors: ["by the company"] });
  });
});

describe("what Omega does not know of the company's hooks", () => {
  it.each([
    [
      "an event",
      { PreToolUse: [refuses], SubagentStop: [refuses] },
      "SubagentStop",
      "One of its hooks runs.",
    ],
    [
      "a field: only that is left out, and the hook runs",
      { PreToolUse: [{ ...refuses, async: true }] },
      "async",
      "One of its hooks runs.",
    ],
    [
      "a field one level below",
      { PreToolUse: [{ matcher: "*", hooks: [{ ...refuses, statusMessage: "x" }] }] },
      "statusMessage",
      "One of its hooks runs.",
    ],
    [
      "the form of one entry",
      { PreToolUse: [refuses, "all"] },
      "PreToolUse[1]",
      "One of its hooks runs.",
    ],
    [
      "a kind of hook",
      { PreToolUse: [refuses, { type: "prompt", prompt: "x" }] },
      "PreToolUse[1]",
      "One of its hooks runs.",
    ],
    [
      "an event in a list",
      [
        { event: "PreToolUse", ...refuses },
        { event: "SubagentStop", ...refuses },
      ],
      "SubagentStop",
      "One of its hooks runs.",
    ],
  ] as const)("%s", async (_name, hooks, names, runs) => {
    company({ hooks });
    for (const decision of [undefined, "trusted"] as const) {
      if (decision !== undefined) decide(decision);
      const onAudit = createLifecycleHookConfigWarner((one) => said.push(one));
      for (let times = 0; times < 2; times += 1)
        expect((await beforeStep({ path: "a.txt" }, onAudit)).blocked).toBe(true);
      expect(said).toHaveLength(1);
      for (const part of [path.join(root, "company/settings.json"), names, runs])
        expect(said[0]).toContain(part);
      expect(said[0]).not.toContain("hooks.json");
      said.splice(0);
    }
  });

  it.each([
    ["all of it", { SubagentStop: [refuses] }],
    ["a word in the place of the hooks", "all"],
    ["a list without events", [refuses]],
  ] as const)("%s: the warning says that none runs", async (_name, hooks) => {
    company({ hooks });
    expect((await beforeStep()).blocked).toBe(false);
    expect(said).toEqual([expect.stringContaining("None of its hooks runs.")]);
  });

  it("a hook of the company's that cannot be started is said once", async () => {
    company({ hooks: { PreToolUse: [{ command: [path.join(root, "nowhere", "x")] }] } });
    const onAudit = createLifecycleHookConfigWarner((one) => said.push(one));
    for (let times = 0; times < 2; times += 1) await beforeStep({ path: "a.txt" }, onAudit);
    expect(said).toEqual([
      expect.stringMatching(/did not run, and the step went on without it: .*nowhere/u),
    ]);
  });

  it("one that ends with an error of its own has looked at the step", async () => {
    company({ hooks: { PreToolUse: [js("process.exit(1)")] } });
    await beforeStep();
    expect(said).toEqual([]);
  });
});

it("a company may have more hooks than a project may", async () => {
  const idle = { ...js(""), matcher: "shell" };
  company({
    hooks: {
      SessionStart: Array.from({ length: 70 }, () => idle),
      PreToolUse: [...Array.from({ length: 40 }, () => idle), refuses],
    },
  });
  project({ PreToolUse: [js("")] });
  for (const decision of [undefined, "trusted"] as const) {
    if (decision !== undefined) decide(decision);
    expect((await beforeStep()).blocked).toBe(true);
  }
});

describe("a company's and a project's hook before the same step", () => {
  beforeEach(() => decide("trusted"));
  /** The project has these hooks, and the person has said yes to them. */
  const known = (hooks: Record<string, unknown>): void => {
    project(hooks);
    decide("trusted");
  };

  it("the company's sees every try, also one that the project refuses, and sees it once", async () => {
    company({ hooks: { PreToolUse: [notes("seen")] } });
    await beforeStep();
    known({ PreToolUse: [js("process.exit(2)")] });
    expect((await beforeStep({ path: "b.txt" })).blocked).toBe(true);
    expect(text("seen")).toBe("a.txt b.txt");
  });

  it("a step that the project's hook has changed is shown to the company's once more, and it may refuse that", async () => {
    company({ hooks: { PreToolUse: [notes("seen", `if (step.path === "b.txt") { ${REFUSE} }`)] } });
    known({ PreToolUse: [js(changesTo("b.txt"))] });
    expect(await beforeStep()).toMatchObject({ blocked: true, blockReason: "by the company" });
    expect(text("seen")).toBe("a.txt b.txt");
  });

  it("a step that the company's hook changes is shown to the project's as it is then, and runs so", async () => {
    company({ hooks: { PreToolUse: [js(changesTo("c.txt"))] } });
    known({ PreToolUse: [notes("seen")] });
    expect((await beforeStep()).updatedInput).toEqual({ path: "c.txt" });
    expect(text("seen")).toBe("c.txt");
  });
});
