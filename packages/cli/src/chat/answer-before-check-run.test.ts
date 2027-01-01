/** `omega chat "<message>"`: the extra check after a finished answer could not run. The answer stays, and the run ends well. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { REMINDER } from "./headless-verify-gate.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

const EMPTY_EXECUTED_SPEC_CONTRACT = JSON.stringify({
  deliverables: [],
  statedCheck: null,
  properties: [],
  sizeLimits: [],
  requiredMechanisms: [],
  mechanismGroundings: [],
  examples: [],
});
// The chat assembly's organs call the same provider; their requests are not the agent's turn.
const ORGAN_AGENT_IDS: ReadonlySet<string> = new Set([
  "chat-metacognition-monitor",
  "chat-forage-relevance",
  "chat-forge-codegen",
  "chat-model-skeptic-verifier",
  "harness-metacognition",
  "harness-forage-relevance",
  "harness-forge-codegen",
]);

const call = (name: string, args: Record<string, unknown>, id = name): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name, arguments: args as ToolCall["arguments"] }],
});
const done: ModelResponse = { content: "Done." };
/** The same answer or call from a model that writes for a while. */
const slow = new Set<ModelResponse>();
const slowly = (response: ModelResponse): ModelResponse => {
  const copy = { ...response };
  slow.add(copy);
  return copy;
};
const SLOW_ANSWER_MS = 1_500;
const write = (id = "write-1"): ModelResponse =>
  call("file_write", { path: "answer.py", content: "ANSWER = 42\n" }, id);

/** Answers the agent's own requests from a script, and every organ or verifier request with a fixed reply. */
class ScriptedChatProvider implements ModelProvider {
  readonly id = "fixture-headless-gate";
  readonly supports = ["text"] as const;
  readonly agentRequests: ModelRequest[] = [];
  readonly verifierRequests: ModelRequest[] = [];
  constructor(
    private readonly script: readonly ModelResponse[],
    private readonly onVerifierRequest?: (request: ModelRequest, index: number) => ModelResponse,
  ) {}
  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    if (request.agent.id === "omega-contract-verifier") {
      this.verifierRequests.push(
        JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest,
      );
      if (this.onVerifierRequest !== undefined) {
        return this.onVerifierRequest(request, this.verifierRequests.length - 1);
      }
      throw new Error(`unexpected omega-contract-verifier request ${this.verifierRequests.length}`);
    }
    if (
      request.messages.some(
        (message) =>
          typeof message.content === "string" &&
          message.content.toLowerCase().includes("verification-contract extractor"),
      )
    ) {
      return { content: EMPTY_EXECUTED_SPEC_CONTRACT };
    }
    if (ORGAN_AGENT_IDS.has(request.agent.id)) return { content: "ok" };
    this.agentRequests.push(
      JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest,
    );
    const response = this.script[this.agentRequests.length - 1];
    if (response === undefined)
      throw new Error(`unexpected agent request ${this.agentRequests.length}`);
    return response;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = this.respond(request);
    if (slow.has(response)) await new Promise((resolve) => setTimeout(resolve, SLOW_ANSWER_MS));
    return response;
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  /** The gate's reminders in the agent's latest request. */
  reminders(): Message[] {
    return (this.agentRequests.at(-1)?.messages ?? []).filter(
      (message) => message.role === "user" && message.content === REMINDER,
    );
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A trusted temp workspace (with `test_x.py` unless `tests` is false) and its own OMEGA_HOME. */
function workspaceWith(
  options: {
    readonly tests?: boolean;
    readonly homeConfig?: Record<string, unknown>;
    readonly files?: Record<string, string>;
  } = {},
) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-ws-"));
  dirs.push(home, workspace);
  if (options.tests !== false)
    writeFileSync(
      path.join(workspace, "test_x.py"),
      "from answer import ANSWER\n\ndef test_answer():\n    assert ANSWER == 42\n",
      "utf8",
    );
  if (options.homeConfig !== undefined)
    writeFileSync(path.join(home, "config.json"), JSON.stringify(options.homeConfig), "utf8");
  for (const [name, text] of Object.entries(options.files ?? {}))
    writeFileSync(path.join(workspace, name), text, "utf8");
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env,
  });
  return { workspace, env };
}

async function runChat(
  script: readonly ModelResponse[],
  args: readonly string[],
  options: {
    readonly plain?: boolean;
    readonly tests?: boolean;
    readonly homeConfig?: Record<string, unknown>;
    readonly files?: Record<string, string>;
    readonly stdin?: readonly string[];
    readonly confirmResult?: boolean;
    readonly extraEnv?: Record<string, string>;
    readonly onVerifierRequest?: (request: ModelRequest, index: number) => ModelResponse;
  } = {},
) {
  const { workspace, env } = workspaceWith(options);
  if (options.extraEnv !== undefined) Object.assign(env, options.extraEnv);
  const provider = new ScriptedChatProvider(script, options.onVerifierRequest);
  let text = "",
    problems = "";
  let confirmCalls = 0;
  const code = await chatCommand(
    [
      ...(options.plain === true ? [] : ["--json"]),
      "--model",
      provider.id,
      "--session",
      "headless-gate",
      ...args,
    ],
    {
      stdout: { write: (value: string) => ((text += value), true) },
      stderr: {
        write: (value: string) => ((problems += value), true),
      } as unknown as NodeJS.WritableStream,
      isTty: false,
      env,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      sleep: async () => {},
      confirm: async () => {
        confirmCalls += 1;
        return options.confirmResult ?? true;
      },
      ...(options.stdin !== undefined
        ? {
            stdin: (async function* () {
              yield* options.stdin!;
            })(),
          }
        : {}),
    },
  );
  const records = text.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      return typeof value.turn === "number" ? [value] : [];
    } catch {
      return [];
    }
  });
  return {
    code,
    text,
    problems,
    workspace,
    confirmCalls,
    provider,
    records,
    record: records.at(-1),
  };
}

const sh = (command: string): ModelResponse => call("shell", { command }, "check-1");
/** The request for the check is the first one without a reply in the script: the provider throws. */
describe("the extra check after a finished answer could not run", () => {
  it("a script gets the answer and exit code 0, and stderr says that the check did not run", async () => {
    const { code, record, problems, provider } = await runChat(
      [write(), done],
      ["write the answer file"],
    );
    expect(provider.agentRequests).toHaveLength(3);
    expect(provider.reminders()).toHaveLength(1);
    expect(code).toBe(0);
    expect(record).toMatchObject({ content: "Done.", stopReason: "completed" });
    expect(record).not.toHaveProperty("error");
    expect(problems).toContain("the answer is finished; the extra check after it could not run");
  });

  it("the plain output is the answer, once", async () => {
    const { code, text } = await runChat([write(), done], ["write the answer file"], {
      plain: true,
    });
    expect(code).toBe(0);
    expect(text.match(/Done\./gu)).toHaveLength(1);
    expect(text).not.toContain("was not answered");
  });

  it("a test that failed after the answer puts it in doubt: the turn fails as before", async () => {
    const { code, record } = await runChat(
      [write(), done, sh("python3 -c 'raise SystemExit(1)'")],
      ["write the answer file"],
    );
    expect(code).toBe(1);
    expect(record).toMatchObject({ stopReason: "failed" });
  });

  it("without an answer before it, the turn fails as before", async () => {
    const { code, record } = await runChat([write()], ["write the answer file"]);
    expect(code).toBe(1);
    expect(record).toMatchObject({ stopReason: "failed" });
  });
});
