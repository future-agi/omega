/** The project's own checks in both chats: a failing test comes back to the model, and the person reads what ran. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./tui/types.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  await Promise.allSettled(controllers.splice(0).map((controller) => controller.shutdown?.()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-checks-story-"));
  roots.push(root);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "node check.cjs" } }),
  );
  writeFileSync(
    path.join(root, "check.cjs"),
    'require("fs").appendFileSync("ran.log", "x");\nif (require("./add.cjs")(1, 2) !== 3) { console.error("adds two numbers: FAILED"); process.exit(1); }\n',
  );
  return root;
}
function home(): NodeJS.ProcessEnv {
  const root = mkdtempSync(path.join(tmpdir(), "omega-checks-home-"));
  roots.push(root);
  return { ...process.env, OMEGA_HOME: root };
}
type Trust = "trusted" | "reduced" | "undecided";
/** A person's answer about the folder, given before the chat. */
function decide(workspaceRoot: string, decision: Trust, env: NodeJS.ProcessEnv): void {
  if (decision !== "undecided")
    recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: "before", env });
}
const write = (id: string, sum: string): ModelResponse => ({
  content: "",
  toolCalls: [
    {
      id,
      name: "file_write",
      arguments: { path: "add.cjs", content: `module.exports = (a, b) => ${sum};\n` },
    },
  ],
});

/** Writes a wrong sum, says that it is done, and repairs it only when a test tells it so. */
class Coder implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly asked: string[] = [];
  constructor(private readonly first: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id !== "omega-chat") return { content: "VERDICT: CORRECT" };
    const text = JSON.stringify(request.messages);
    this.asked.push(text);
    if (!text.includes("first-write")) return write("first-write", this.first);
    if (text.includes("adds two numbers: FAILED") && !text.includes("second-write"))
      return write("second-write", "a + b");
    return { content: "The sum is there." };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall } as ModelStreamEvent;
    if (response.content !== "")
      yield { kind: "model.stream.delta", content: response.content as string };
    yield { kind: "model.stream.completed", response };
  }
}

async function lineChat(
  first: string,
  args: readonly string[],
  prepare: (root: string) => void = () => {},
  trust: Trust = "trusted",
) {
  const workspace = project();
  prepare(workspace);
  const env = home();
  decide(workspace, trust, env);
  const provider = new Coder(first);
  const questions: string[] = [];
  let output = "";
  await chatCommand(["--model", "fixture", "--session", "checks", ...args], {
    stdout: { write: (text) => ((output += text), true) },
    isTty: false,
    env,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: (async function* () {
      yield "write add.cjs, which adds two numbers";
      yield "/exit";
    })(),
    confirm: async (request) => (questions.push(request.command), true),
  });
  const ran = ((): number => {
    try {
      return readFileSync(path.join(workspace, "ran.log"), "utf8").length;
    } catch {
      return 0;
    }
  })();
  return { workspace, provider, output, questions, ran };
}
const count = (text: string, part: string): number => text.split(part).length - 1;

describe("the project's checks in the line chat", () => {
  it("bring a failed test back to the model, which repairs it before it is done", async () => {
    const { workspace, output, ran } = await lineChat("a - b", ["--yolo"]);
    expect(readFileSync(path.join(workspace, "add.cjs"), "utf8")).toContain("a + b");
    expect(ran).toBe(2);
    expect(output).toMatch(/Checks: npm test passed \(\d/u);
  }, 60_000);

  it("cost no further call of the model, and no second answer, when they pass", async () => {
    const { provider, output, ran } = await lineChat("a + b", ["--yolo"]);
    expect(ran).toBe(1);
    expect(provider.asked).toHaveLength(2);
    expect(count(output, "The sum is there.")).toBe(1);
  }, 60_000);

  it.each([
    ["with them", [], "x"],
    ["without them", ["--verify-tree", "off"], undefined],
  ] as const)(
    "the turn ends the same %s: its usual reason, and once the hook of its end",
    async (_name, more, checked) => {
      const args = ["--yolo", "--json", "--trust-directory", "trusted", ...more];
      const { workspace, output, ran } = await lineChat("a + b", args, (root) => {
        mkdirSync(path.join(root, ".omega"), { recursive: true });
        const hooks = { Stop: [{ command: "echo end >> stops.log" }] };
        writeFileSync(path.join(root, ".omega", "hooks.json"), JSON.stringify({ hooks }));
      });
      const turn = output
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line))
        .find((record) => record.stopReason !== undefined);
      expect(turn).toMatchObject({ stopReason: "completed", content: "The sum is there." });
      expect(ran).toBe(checked?.length ?? 0);
      expect(readFileSync(path.join(workspace, "stops.log"), "utf8")).toBe("end\n");
    },
    60_000,
  );

  it("ask nothing: without a yes for the command they do not run, and the person reads that", async () => {
    const { questions, output, ran } = await lineChat("a + b", []);
    expect(questions.some((question) => question.includes("npm"))).toBe(false);
    expect(ran).toBe(0);
    expect(output).toContain("Checks: npm test not run");
  }, 60_000);

  it.each(["reduced", "undecided"] as const)(
    "never start by themselves in a folder that is %s, whatever the level: the words of the project would run there",
    async (trust) => {
      const { questions, output, ran } = await lineChat("a + b", ["--yolo"], undefined, trust);
      expect(ran).toBe(0);
      expect(questions).toEqual([]);
      expect(output).toContain("Checks: npm test not run");
    },
    60_000,
  );

  it("are off with the rest of the check", async () => {
    const { output, ran } = await lineChat("a + b", ["--yolo", "--verify-tree", "off"]);
    expect(ran).toBe(0);
    expect(output).not.toContain("Checks:");
  }, 60_000);
});

describe("the project's checks in the full-screen chat", () => {
  async function screenChat(first: string, trust: Trust) {
    const workspace = project();
    const env = home();
    decide(workspace, trust, env);
    const provider = new Coder(first);
    const messages: string[] = [];
    const streamed: string[] = [];
    const labels: string[] = [];
    let busy: boolean | undefined;
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace, env },
      args: ["--model", "fixture", "--no-society-auto", "--lean", "--yolo"],
      workspaceRoot: workspace,
    });
    controllers.push(controller);
    const nothing = (): void => {};
    await controller.start({
      onMessage: (message) => messages.push(message.text),
      onStatus: (status) => {
        busy = status.busy ?? busy;
        if (status.statusLabel !== undefined) labels.push(status.statusLabel);
      },
      onApproval: (request) => controller.resolveApproval(request.id, "once"),
      onStreamDelta: (text) => streamed.push(text),
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    } as TuiEventHandlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("write add.cjs, which adds two numbers");
    const checks = (): string | undefined => messages.find((text) => text.startsWith("Checks: "));
    await vi.waitFor(() => expect(checks()).toBeDefined(), { timeout: 20_000 });
    await vi.waitFor(() => expect(busy).toBe(false), { timeout: 10_000 });
    return {
      workspace,
      provider,
      labels,
      checks: checks(),
      ran: existsSync(path.join(workspace, "ran.log")),
      // What was on the screen word by word, and how often the answer stands there in the end.
      streamed: count(streamed.join(""), ANSWER),
      answers: messages.filter((text) => text.includes(ANSWER)).length,
    };
  }
  const ANSWER = "The sum is there.";

  it("bring a failed test back to the model", async () => {
    const { workspace, checks, answers } = await screenChat("a - b", "trusted");
    expect(checks).toMatch(/npm test passed/u);
    expect(readFileSync(path.join(workspace, "add.cjs"), "utf8")).toContain("a + b");
    expect(answers).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("leave one answer when they pass, shown once they are through", async () => {
    const { provider, labels, checks, streamed, answers } = await screenChat("a + b", "trusted");
    expect(checks).toMatch(/npm test passed/u);
    expect(provider.asked).toHaveLength(2);
    expect([streamed, answers]).toEqual([0, 1]);
    expect(labels).toContain("Verifying…");
    expect(labels.lastIndexOf("finalizing")).toBeGreaterThan(labels.indexOf("Verifying…"));
  }, 60_000);

  it.each(["reduced", "undecided"] as const)(
    "never start by themselves in a folder that is %s, and the answer comes word by word as ever",
    async (trust) => {
      const { checks, ran, streamed } = await screenChat("a + b", trust);
      expect(ran).toBe(false);
      expect(checks).toBe("Checks: npm test not run");
      expect(streamed).toBe(1);
    },
    60_000,
  );
});
