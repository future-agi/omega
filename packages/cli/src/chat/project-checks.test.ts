/** The project's own checks run after a change of code and before the answer, as ordinary commands of the run. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  defineTool,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RuntimeMiddleware,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProjectCheckMiddleware,
  createVerifyTreeController,
  discoverProjectChecks,
  formatProjectChecks,
  runFastVerifyGate,
  type ProjectCheckMiddlewareOptions,
  type ProjectCheckOutcome,
} from "./verify-tree.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(files: Readonly<Record<string, string | object>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-project-checks-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(
      path.join(root, name),
      typeof content === "string" ? content : JSON.stringify(content),
    );
  }
  return root;
}
const commands = (
  files: Parameters<typeof project>[0],
  changed: readonly string[] = ["src/a.ts"],
) =>
  discoverProjectChecks(project(files), changed).map(({ command, cwd }) =>
    cwd === undefined ? command : `${cwd}: ${command}`,
  );

describe("which checks a project has", () => {
  it("are its scripts: the tests, then the types or the build, then the linter", () => {
    const scripts = {
      build: "tsc",
      lint: "eslint .",
      test: "vitest run",
      typecheck: "tsc --noEmit",
      deploy: "x",
    };
    expect(commands({ "package.json": { scripts } })).toEqual([
      "npm test",
      "npm run typecheck",
      "npm run lint",
    ]);
    expect(
      commands({ "package.json": { scripts: { build: "tsc", check: "biome check" } } }),
    ).toEqual(["npm run build", "npm run check"]);
  });

  it.each([
    ["pnpm-lock.yaml", "pnpm test"],
    ["yarn.lock", "yarn test"],
    ["bun.lock", "bun run test"],
    ["package-lock.json", "npm test"],
  ])("are started by the package manager of %s", (lock, command) => {
    expect(commands({ "package.json": { scripts: { test: "x" } }, [lock]: "" })).toEqual([command]);
  });

  it("leave out what never ends, what changes files and what goes out", () => {
    for (const test of [
      'echo "Error: no test specified" && exit 1',
      "vitest --watch",
      "jest --watchAll",
      "react-scripts test",
      "nodemon --exec mocha",
      "vitest run -u",
      "npm publish",
      "git push",
      "",
    ])
      expect(commands({ "package.json": { scripts: { test } } })).toEqual([]);
    expect(commands({ "package.json": { scripts: { lint: "eslint . --fix" } } })).toEqual([]);
    expect(commands({ "package.json": { scripts: { lint: "biome check --write ." } } })).toEqual(
      [],
    );
    expect(
      commands({ "package.json": { scripts: { test: "vitest run", posttest: "npm publish" } } }),
    ).toEqual([]);
  });

  it("are found for other languages too", () => {
    expect(commands({ Makefile: "test: build\n\tgo test\nlint:\n\tx\ndeploy:\n\ty\n" })).toEqual([
      "make test",
      "make lint",
    ]);
    expect(
      commands({ "pyproject.toml": "[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\n" }, [
        "a.py",
      ]),
    ).toEqual(["python -m pytest -q", "python -m mypy .", "ruff check ."]);
    expect(commands({ "Cargo.toml": "[package]\n" }, ["src/main.rs"])).toEqual([
      "cargo test",
      "cargo check",
    ]);
    expect(commands({ "go.mod": "module x\n" }, ["main.go"])).toEqual([
      "go test ./...",
      "go vet ./...",
    ]);
    expect(commands({ "README.md": "x" })).toEqual([]);
  });

  it("are those of the package that all the changed files lie in", () => {
    const files = {
      "package.json": { scripts: { test: "all" } },
      "packages/a/package.json": { scripts: { test: "one" } },
      "packages/b/package.json": { scripts: { test: "two" } },
      "packages/empty/package.json": { name: "empty" },
    };
    expect(commands(files, ["packages/a/src/x.ts", "packages/a/y.ts"])).toEqual([
      "packages/a: npm test",
    ]);
    expect(commands(files, ["packages/a/x.ts", "packages/b/x.ts"])).toEqual(["npm test"]);
    expect(commands(files, ["packages/empty/x.ts"])).toEqual(["npm test"]);
    expect(commands(files, ["../outside/x.ts"])).toEqual([]);
  });

  it("are none where the file that names them is broken", () => {
    expect(commands({ "package.json": "{ not json" })).toEqual([]);
    expect(commands({ "package.json": "[]" })).toEqual([]);
    expect(commands({ "package.json": { scripts: "test" } })).toEqual([]);
  });
});

type Step = ModelResponse | ((request: ModelRequest) => ModelResponse);
const edit = (file = "a.ts", id = "e1"): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name: "file_write", arguments: { path: file } }],
});
const shell = (command: string): ModelResponse => ({
  content: "",
  toolCalls: [{ id: "own", name: "shell", arguments: { command } }],
});
const answer = (content = "It is done."): ModelResponse => ({ content });

async function run(
  steps: readonly Step[],
  options: Partial<ProjectCheckMiddlewareOptions> & {
    /** The exit code of each command, or what the tool says of it. */
    readonly shell?: (command: string, at: number) => number | JsonObject;
    readonly files?: Parameters<typeof project>[0];
    readonly approve?: (command: string) => boolean;
    readonly maxTurns?: number;
    readonly before?: RuntimeMiddleware;
    readonly agentTools?: readonly string[];
  } = {},
) {
  const {
    shell: outcome = () => 0,
    files,
    approve,
    maxTurns = 40,
    agentTools,
    before,
    ...own
  } = options;
  const workspaceRoot = project(
    files ?? { "package.json": { scripts: { test: "vitest run", lint: "eslint ." } }, "a.ts": "x" },
  );
  const requests: ModelRequest[] = [];
  const ran: JsonObject[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      const step = steps[Math.min(requests.length, steps.length) - 1]!;
      return typeof step === "function" ? step(request) : step;
    },
  };
  const checks = createProjectCheckMiddleware({ workspaceRoot, mayRun: () => true, ...own });
  const providers = new ProviderRegistry();
  providers.register(provider);
  const tools = new ToolRegistry();
  for (const tool of [
    defineTool({
      name: "file_write",
      description: "Writes.",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      execute: async (input: JsonObject) => ({ ok: true, path: input["path"]! }),
    }),
    defineTool({
      name: "shell",
      description: "Runs.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string" },
          cwd: { type: "string" },
          timeoutMs: { type: "number" },
        },
      },
      annotations: { risk: "high", approval: { mode: "always" } },
      execute: async (input: JsonObject) => {
        ran.push(input);
        const said = outcome(String(input["command"]), ran.length);
        return typeof said === "number"
          ? {
              exitCode: said,
              stdout: said === 0 ? "ok" : "1 failed: adds two numbers",
              stderr: "",
            }
          : said;
      },
    }),
  ])
    tools.register(tool);
  const runtime = new OmegaRuntime({
    providers,
    tools,
    middleware: [...(before === undefined ? [] : [before]), checks.middleware],
    preFinishCheck: false,
    maxTurns,
    approveTool: ({ toolName, arguments: input }) => ({
      approved: toolName !== "shell" || approve === undefined || approve(String(input["command"])),
    }),
  });
  const output = await runtime.run(
    {
      id: "chat",
      name: "Chat",
      instructions: "Help.",
      model: "scripted",
      tools: [...(agentTools ?? ["file_write", "shell"])],
      sandbox: { mode: "none" },
    },
    { input: "change it" },
  );
  return {
    output,
    requests,
    ran,
    commands: ran.map((input) => String(input["command"])),
    outcomes: checks.takeOutcomes(output.id),
  };
}

describe("the checks before an answer", () => {
  it("run after a change of code, and an answer that passes them stands without another call of the model", async () => {
    const { output, commands: ran, requests, outcomes } = await run([edit(), answer()]);
    expect(ran).toEqual(["npm test", "npm run lint"]);
    expect(output.content).toBe("It is done.");
    expect(requests).toHaveLength(2);
    expect(outcomes).toMatchObject([
      { command: "npm test", status: "pass" },
      { command: "npm run lint", status: "pass" },
    ]);
  });

  it("leave the run to end as every other: a hook on its end sees the answer once, with no call left", async () => {
    const ends: string[] = [];
    const { output } = await run([edit(), answer()], {
      before: {
        name: "on-the-end",
        afterModel: ({ content, toolCalls }) => {
          if ((toolCalls?.length ?? 0) === 0) ends.push(String(content));
        },
      },
    });
    expect(ends).toEqual(["It is done."]);
    expect(output.stopReason).toBeUndefined();
  });

  it("go back to the model with what failed, and run again after its repair", async () => {
    const {
      output,
      commands: ran,
      requests,
      outcomes,
    } = await run([edit(), answer("Done."), edit("a.ts", "e2"), answer("Repaired.")], {
      shell: (command, at) => (command === "npm test" && at === 1 ? 1 : 0),
    });
    const told = JSON.stringify(requests[2]!.messages);
    expect(told).toContain("1 failed: adds two numbers");
    expect(told).toContain("If your change broke one, repair your change");
    expect(ran).toEqual(["npm test", "npm run lint", "npm test", "npm run lint"]);
    expect(output.content).toBe("Repaired.");
    expect(outcomes.map((one) => one.status)).toEqual(["pass", "pass"]);
  });

  it("do not go round for ever", async () => {
    const steps = [1, 2, 3, 4, 5].flatMap((at) => [edit("a.ts", `e${at}`), answer(`Try ${at}.`)]);
    const { commands: ran, outcomes, output } = await run(steps, { shell: () => 1, maxRepairs: 2 });
    expect(ran.filter((command) => command === "npm test")).toHaveLength(3); // the first time and after two repairs
    expect(output.content).toBe("Try 4.");
    expect(outcomes[0]).toMatchObject({ command: "npm test", status: "fail", exitCode: 1 });
  });

  it("let an answer stand that says what fails and changes nothing more", async () => {
    const {
      output,
      requests,
      commands: ran,
    } = await run([edit(), answer("Done."), answer("The old test of the date fails, as before.")], {
      shell: () => 1,
    });
    expect(output.content).toBe("The old test of the date fails, as before.");
    expect(requests).toHaveLength(3);
    expect(ran).toEqual(["npm test", "npm run lint"]);
  });

  it.each([2, 3, 4])(
    "never cost an answer that comes on the last turn of a run (%d)",
    async (maxTurns) => {
      const { output } = await run([edit(), answer()], { maxTurns });
      expect(output.content).toBe("It is done.");
    },
  );

  it("do not run on a turn that may call no tool", async () => {
    const { middleware, takeOutcomes } = createProjectCheckMiddleware({
      workspaceRoot: project({ "package.json": { scripts: { test: "x" } } }),
      mayRun: () => true,
    });
    const context = { runId: "r", turn: 1, state: new Map(), agent: { id: "chat" } } as never;
    const result = { id: "e1", name: "file_write", ok: true, content: { ok: true, path: "a.ts" } };
    const tools = [{ name: "shell" }];
    const finish = async (request: object) => {
      await middleware.afterTool!(result, {
        ...(context as object),
        call: edit().toolCalls![0],
      } as never);
      await middleware.beforeModel!({ messages: [], tools, ...request } as never, context);
      return middleware.afterModel!(answer(), context);
    };
    expect(await finish({ toolChoice: "none" })).toBeUndefined();
    expect(await finish({ tools: [] })).toBeUndefined();
    expect(takeOutcomes("r")).toEqual([]);
    expect(await finish({})).toMatchObject({
      content: "It is done.",
      toolCalls: [{ name: "shell" }],
    });
  });

  it("do not run where the agent has no shell", async () => {
    const { output, outcomes } = await run([edit(), answer()], { agentTools: ["file_write"] });
    expect(output.content).toBe("It is done.");
    expect(outcomes).toEqual([]);
  });

  it("have all together one time limit", async () => {
    const { ran } = await run([edit(), answer()], { budgetMs: 60_000 });
    const limits = ran.map((input) => Number(input["timeoutMs"]));
    expect(limits.every((limit) => limit > 0)).toBe(true);
    expect(limits.reduce((sum, limit) => sum + limit, 0)).toBeLessThanOrEqual(60_000);
  });

  it("do not send the model to repair a check that only took too long", async () => {
    const { output, requests, outcomes } = await run([edit(), answer()], {
      shell: () => ({ exitCode: 124, timedOut: true, stdout: "", stderr: "" }),
    });
    expect(output.content).toBe("It is done.");
    expect(requests).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ status: "timeout" });
  });

  it("stay within a number of commands", async () => {
    const scripts = { test: "a", typecheck: "b", lint: "c" };
    const { commands: ran } = await run([edit(), answer()], {
      files: { "package.json": { scripts }, "a.ts": "x" },
      maxChecks: 2,
    });
    expect(ran).toEqual(["npm test", "npm run typecheck"]);
  });

  it("run in the folder of the package", async () => {
    const { ran } = await run([edit("packages/a/x.ts"), answer()], {
      files: { "packages/a/package.json": { scripts: { test: "x" } }, "packages/a/x.ts": "x" },
    });
    expect(ran).toMatchObject([{ command: "npm test", cwd: "packages/a" }]);
  });

  it.each([
    [
      "the model ran the tests itself after its change",
      [edit(), shell("npm test"), answer()],
      ["npm test"],
    ],
    ["no file was changed", [answer()], []],
    ["only a text was changed", [edit("README.md"), answer()], []],
  ] as const)("do not run where %s", async (_name, steps, expected) => {
    expect((await run(steps)).commands).toEqual(expected);
  });

  it("run when the model tested first and then changed the code", async () => {
    expect((await run([shell("npm test"), edit(), answer()])).commands).toEqual([
      "npm test",
      "npm test",
      "npm run lint",
    ]);
  });

  it("do not run where they are switched off", async () => {
    const { commands: ran, outcomes } = await run([edit(), answer()], { isOn: () => false });
    expect(ran).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  it("run only what may run without a question, and say what did not", async () => {
    const { commands: ran, outcomes } = await run([edit(), answer()], {
      mayRun: (command) => command === "npm test",
    });
    expect(ran).toEqual(["npm test"]);
    expect(outcomes).toMatchObject([
      { command: "npm test", status: "pass" },
      { command: "npm run lint", status: "not run" },
    ]);
  });

  it("run nothing when nobody says that they may", async () => {
    expect((await run([edit(), answer()], { mayRun: undefined })).commands).toEqual([]);
  });

  it("go through the gate of the chat like each command, and a no ends them", async () => {
    const {
      commands: ran,
      output,
      outcomes,
    } = await run([edit(), answer()], { approve: () => false });
    expect(ran).toEqual([]);
    expect(output.content).toBe("It is done.");
    expect(outcomes.every((one) => one.status === "not run")).toBe(true);
  });

  it("keep two runs apart", async () => {
    const checks = createProjectCheckMiddleware({ workspaceRoot: project({}) });
    expect(checks.takeOutcomes("another run")).toEqual([]);
  });
});

describe("what a person reads of the checks", () => {
  const one = (
    command: string,
    status: "pass" | "fail" | "timeout" | "not run",
    durationMs = 2_100,
  ) => ({
    id: `project:${command}`,
    command,
    status,
    durationMs,
  });

  it("is each check with its result", () => {
    expect(
      formatProjectChecks([
        one("npm test", "pass"),
        one("npm run lint", "fail"),
        one("npm run build", "timeout"),
        one("make x", "not run"),
      ]),
    ).toBe(
      "Checks: npm test passed (2.1 s) · npm run lint failed (2.1 s) · npm run build took too long (2.1 s) · make x not run",
    );
    expect(formatProjectChecks([])).toBeUndefined();
  });

  const receiptOf = (
    projectChecks: readonly ProjectCheckOutcome[],
    mode: "fast" | "deep" = "fast",
  ) => {
    const controller = createVerifyTreeController({ initialMode: mode });
    const workspaceRoot = project({ "a.ts": "x\n" });
    return controller.evaluateTurn({
      workspaceRoot,
      goal: "edit a.ts",
      filesChanged: ["a.ts"],
      diffStats: [{ path: "a.ts", added: 1, removed: 0 }],
      // The last command passed: that hides no failure of the one before it.
      toolResults: [
        { id: "1", name: "file_write", ok: true, content: { path: "a.ts" } },
        { id: "2", name: "shell", ok: false, content: { command: "npm test", exitCode: 1 } },
        { id: "3", name: "shell", ok: true, content: { command: "npm run lint", exitCode: 0 } },
      ],
      projectChecks,
    });
  };

  it.each(["fast", "deep"] as const)(
    "stands in the receipt of the turn, and a failure is its result (%s)",
    async (mode) => {
      const receipt = await receiptOf([one("npm test", "fail"), one("npm run lint", "pass")], mode);
      expect(receipt.verdict).toBe("fail");
      expect(receipt.findings.map((finding) => finding.message).join("\n")).toContain("npm test");
      expect(receipt.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "project:npm test", passed: false, status: "fail" }),
          expect.objectContaining({ id: "project:npm run lint", passed: true, status: "pass" }),
        ]),
      );
      expect(receipt.projectChecks).toHaveLength(2);
    },
  );

  it("warns of one that took too long, and counts none that did not run", async () => {
    const late = await receiptOf([one("npm test", "timeout"), one("npm run lint", "not run")]);
    expect(late.verdict).toBe("warn");
    expect(late.checks.some((check) => check.id === "project:npm run lint")).toBe(false);
    expect(late.projectChecks).toHaveLength(2);
  });

  it("leaves a receipt without them as it was", async () => {
    const receipt = await runFastVerifyGate({
      workspaceRoot: project({ "a.ts": "x" }),
      goal: "edit",
      filesChanged: ["a.ts"],
      diffStats: [{ path: "a.ts", added: 1, removed: 0 }],
    });
    expect("projectChecks" in receipt).toBe(false);
  });
});
