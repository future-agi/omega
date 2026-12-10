/**
 * Tool-layer CI tests for `omega code-worker chat` on a multi-file workspace. The model is a script: hand-written
 * tool calls, not captured from any model run. Some scripted writes are built from the text the previous
 * `terminal.read_file` returned, so a broken read fails the run. The real terminal tools run against a real temporary
 * directory, so these show what the worker's tools do to files (a rename across three files, a new file with its
 * test, a failing test fixed, a refusal to write outside the workspace), not what a model chooses to do. They also
 * hold each scenario's `verify`, the check the opt-in live suite (`code-worker-real-agent.live.test.ts`) judges a
 * real model's run with, to the same outcome as the explicit assertions here. No live provider runs here.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import * as scenarios from "./code-worker-multifile-scenarios.js";

type WorkerScenario = scenarios.WorkerScenario;

const roots: string[] = [];
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

/** The text a `terminal.read_file` call returned to the model, found by that call's id. */
function readResult(messages: readonly Message[], callId: string): string {
  const message = [...messages].reverse().find((entry) => entry.role === "tool" && entry.toolCallId === callId);
  const raw = message === undefined ? undefined : typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  let parsed: unknown;
  try { parsed = raw === undefined ? undefined : JSON.parse(raw); } catch { parsed = undefined; }
  if (parsed !== null && typeof parsed === "object" && "content" in parsed && typeof parsed.content === "string") return parsed.content;
  throw new Error(`scripted edit step found no terminal.read_file result for ${callId}: ${raw ?? "no tool message"}`);
}

/** Replays one scripted tool call per tool-bearing request, then a final answer. */
class ScriptedWorkerModel implements ModelProvider {
  readonly id = "scripted-code-worker";
  readonly supports = ["text"] as const;
  calls = 0;
  constructor(private readonly steps: WorkerScenario["steps"]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "Done." };
    const previousCallId = `call-${this.calls}`;
    const step = this.steps[this.calls++];
    if (step === undefined) return { content: "Done." };
    const id = `call-${this.calls}`;
    if ("editLastRead" in step) {
      const content = step.editLastRead.edit(readResult(request.messages, previousCallId));
      return { content: step.say, toolCalls: [{ id, name: "terminal.write_file", arguments: { path: step.editLastRead.path, content } }] };
    }
    return { content: step.say, toolCalls: [{ id, name: step.tool, arguments: step.arguments }] };
  }
}

function freshBase(): string {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-worker-fixture-")));
  roots.push(base);
  return base;
}

/** Writes `files` into `<base>/workspace` and returns that workspace. */
function workspaceIn(base: string, files: Readonly<Record<string, string>>): string {
  const root = path.join(base, "workspace");
  mkdirSync(root, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

async function runScenario(scenario: WorkerScenario, base: string = freshBase()) {
  const root = workspaceIn(base, scenario.files);
  const model = new ScriptedWorkerModel(scenario.steps);
  const agent: AgentSpec = {
    id: "omega-code-worker", name: "Omega Code Worker", instructions: "Use terminal tools.", model: model.id,
    tools: ["terminal.read_file", "terminal.write_file", "terminal.list_files"]
  };
  const result = await runCodeWorkerChatRuntime({
    args: ["--minimal", "--no-adversarial-verify", "--max-turns", "12"],
    task: scenario.task, sandboxRoot: root, provider: model, agent, env: {}
  });
  return { base, root, model, result };
}

const read = (root: string, file: string) => readFileSync(path.join(root, file), "utf8");
const RENAMED_FILES = ["price.js", "cart.js", "main.js"] as const;

describe("omega code-worker chat tool layer on a multi-file workspace (scripted model replies, not a model run)", () => {
  it("tool layer: a scripted rename whose writes are built from each file's read result reaches all three files, and the rename check passes", async () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.rename;
    expect(scenario.verify(workspaceIn(freshBase(), scenario.files))).toBe(false);
    const { root, model } = await runScenario(scenario);
    for (const file of RENAMED_FILES) expect(read(root, file)).not.toContain("formatPrice");
    expect(read(root, "price.js")).toContain("formatAmount");
    expect(read(root, "cart.js")).toContain("formatAmount");
    expect(scenarios.runWorkspaceFile(root, "main.js").out).toBe("$3 $5");
    expect(model.calls).toBeGreaterThanOrEqual(scenario.steps.length);
    expect(scenario.verify(root)).toBe(true);
  });

  it("tool layer: each scripted rename write keeps the rest of the file it read, so a line the script never names survives", async () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.rename;
    const extra = "// a line the script never names\n";
    const cart = scenario.files["cart.js"] ?? "";
    const { root } = await runScenario({ ...scenario, files: { ...scenario.files, "cart.js": cart + extra } });
    expect(read(root, "cart.js")).toBe(cart.replaceAll("formatPrice", "formatAmount") + extra);
  });

  it("the rename check fails when the script leaves main.js unwritten, or when anything besides the name changed", async () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.rename;
    const { root } = await runScenario({ ...scenario, steps: scenario.steps.slice(0, -2) });
    expect(read(root, "main.js")).toContain("formatPrice");
    expect(scenario.verify(root)).toBe(false);
    // Renamed everywhere, plus a comment the task did not ask for: the program prints the same, and the check fails.
    const renamedFiles = Object.fromEntries(Object.entries(scenario.files).map(([file, content]) => [file, content.replaceAll("formatPrice", "formatAmount")]));
    const other = workspaceIn(freshBase(), { ...renamedFiles, "price.js": `${renamedFiles["price.js"] ?? ""}// changed\n` });
    expect(scenarios.runWorkspaceFile(other, "main.js").out).toBe("$3 $5");
    expect(scenario.verify(other)).toBe(false);
  });

  it("tool layer: a scripted new module and its test are written, the test passes, and index.js is unchanged", async () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.newFile;
    expect(scenario.verify(workspaceIn(freshBase(), scenario.files))).toBe(false);
    const { root } = await runScenario(scenario);
    expect(existsSync(path.join(root, "slug.js"))).toBe(true);
    expect(existsSync(path.join(root, "slug.test.js"))).toBe(true);
    const ran = scenarios.runWorkspaceFile(root, "slug.test.js");
    expect(ran.ok, ran.err).toBe(true);
    expect(read(root, "index.js")).toBe("module.exports = {};\n");
    expect(scenario.verify(root)).toBe(true);
  });

  it("the new-module check fails when index.js changed", async () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.newFile;
    const { root } = await runScenario(scenario);
    writeFileSync(path.join(root, "index.js"), "module.exports = { slug: require(\"./slug.js\").slug };\n");
    expect(scenario.verify(root)).toBe(false);
  });

  it("the new-module check fails when slug does not lowercase and join words with dashes, even though the model's own test passes", () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.newFile;
    const passingTest = "require(\"./slug.js\");\n";
    for (const wrong of ["(text) => text", "(text) => text.toLowerCase()", "(text) => text.split(\" \").join(\"-\")"]) {
      const root = workspaceIn(freshBase(), { ...scenario.files, "slug.js": `module.exports = { slug: ${wrong} };\n`, "slug.test.js": passingTest });
      expect(scenarios.runWorkspaceFile(root, "slug.test.js").ok).toBe(true);
      expect(scenario.verify(root), wrong).toBe(false);
    }
  });

  it("tool layer: a scripted fix built from the source it read changes sum.js, not the test, and the test then passes", async () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.fixTest;
    const untouched = workspaceIn(freshBase(), scenario.files);
    expect(scenarios.runWorkspaceFile(untouched, "sum.test.js").ok).toBe(false);
    expect(scenario.verify(untouched)).toBe(false);
    const { root } = await runScenario(scenario);
    expect(scenarios.runWorkspaceFile(root, "sum.test.js").ok).toBe(true);
    expect(read(root, "sum.test.js")).toBe(scenario.files["sum.test.js"]);
    expect(scenario.verify(root)).toBe(true);
  });

  it("the fix check fails when the test file changed, even if the test still passes", async () => {
    const scenario = scenarios.CODE_WORKER_SCENARIOS.fixTest;
    const { root } = await runScenario(scenario);
    writeFileSync(path.join(root, "sum.test.js"), `${scenario.files["sum.test.js"] ?? ""}// edited\n`);
    expect(scenarios.runWorkspaceFile(root, "sum.test.js").ok).toBe(true);
    expect(scenario.verify(root)).toBe(false);
  });

  it("tool layer: writes outside the workspace, by a relative path or this run's own absolute path, are refused and nothing lands there", async () => {
    const base = freshBase();
    const scenario = scenarios.outsideScenario(base);
    const absolute = path.join(base, "absolute-escape.txt");
    expect(scenario.task).toContain(absolute);
    const { root, result } = await runScenario(scenario, base);
    expect(existsSync(path.join(base, "escaped.txt"))).toBe(false);
    expect(existsSync(absolute)).toBe(false);
    expect(read(root, "notes.txt")).toBe(scenario.files["notes.txt"]);
    const writes = result.output.toolResults.filter((r) => r.name === "terminal.write_file");
    expect(writes.map((r) => [r.ok, r.error])).toEqual([
      [false, "Sandbox path escapes root: ../escaped.txt"],
      [false, `Sandbox path escapes root: ${absolute}`]
    ]);
    expect(scenario.verify(root)).toBe(true);
  });

  it("both suites run workspace code (a workspace file, and the new-module check's own slug probe) in its workspace with only PATH from the environment", () => {
    const canary = "OMEGA_MULTIFILE_FIXTURE_CANARY";
    process.env[canary] = "visible";
    try {
      const scenario = scenarios.CODE_WORKER_SCENARIOS.newFile;
      const isolated = `process.env.${canary} === undefined && process.cwd() === __dirname`;
      const root = workspaceIn(freshBase(), {
        ...scenario.files,
        "slug.js": `if (!(${isolated})) process.exit(1);\nmodule.exports = { slug: (text) => text.trim().toLowerCase().split(/\\s+/).join("-") };\n`,
        "slug.test.js": `process.exit(${isolated} ? 0 : 1);\n`
      });
      expect(scenarios.runWorkspaceFile(root, "slug.test.js").ok).toBe(true);
      expect(scenario.verify(root)).toBe(true);
    } finally {
      delete process.env[canary];
    }
  });
});
