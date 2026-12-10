import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
  secretValueSpellingsOf,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand
} from "@omega/core";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";

// Synthetic credential, assembled at runtime; it matches no provider key pattern, so only known-value masking hides it.
const KEY = ["codeworker", "synthetic", "c2mask", "credential", "value"].join("-");
const COMPACT_MARKER = "You are compacting a coding agent's working transcript";

class FileSandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly files = new Map<string, string>();
  async run(_command: SandboxRunCommand): Promise<SandboxCommandResult> {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }
  async readFile(filePath: string): Promise<string> {
    return this.files.get(filePath) ?? this.files.get(filePath.replace(/^.*\//, "")) ?? "";
  }
  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }
  async listFiles(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }
}

/** Reads the credential file a few times, answers every tool-less side request benignly, and records compaction requests. */
class ReadingProvider implements ModelProvider {
  readonly id = "c2mask-code-worker";
  readonly supports = ["text"] as const;
  readonly compactionRequests: ModelRequest[] = [];
  private turn = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    if (text.includes(COMPACT_MARKER)) {
      this.compactionRequests.push(request);
      return { content: "- read the settings file" };
    }
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };
    this.turn += 1;
    if (this.turn <= 8) {
      return {
        content: `reading settings ${this.turn}`,
        toolCalls: [{ id: `read-${this.turn}`, name: "terminal.read_file", arguments: { path: "settings.env" } }]
      };
    }
    return { content: "done" };
  }
}

function agent(model: string): AgentSpec {
  return { id: "omega-code-worker", name: "Omega Code Worker", instructions: "Use terminal tools.", model, tools: ["terminal.read_file"] };
}

beforeEach(() => {
  resetKnownSecretValuesSourcesForTests();
  registerKnownSecretValuesSource(() => [KEY]);
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

describe("code-worker --context-compaction summarizer requests carry no known credential", () => {
  it("masks tool results before the compaction prompt is built", async () => {
    const provider = new ReadingProvider();
    const sandbox = new FileSandbox();
    sandbox.files.set("settings.env", `SERVICE_TOKEN=${KEY}\n${"PADDING=xxxxxxxxxxxxxxxx\n".repeat(80)}`);
    await runCodeWorkerChatRuntime({
      args: [
        "--no-adversarial-verify", "--no-context-rot", "--no-curiosity", "--no-embodiment", "--no-memory", "--no-pressure", "--no-spend", "--no-tool-skill",
        "--deep-context", "--context-compaction", "--context-window-max", "8000", "--context-compact-fraction", "0.05",
        "--context-engage-min-tokens", "0", "--context-compaction-keep-recent", "2"
      ],
      task: "Read settings.env and report.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id),
      sandboxFactory: () => sandbox
    });
    expect(provider.compactionRequests.length).toBeGreaterThan(0);
    const sent = provider.compactionRequests.map((request) => JSON.stringify(request.messages)).join("\n");
    for (const spelling of secretValueSpellingsOf(KEY)) expect(sent).not.toContain(spelling);
    expect(sent).toContain("SERVICE_TOKEN=[redacted]");
  }, 60_000);
});
