// Shared fixture for the W1 lane transcript / continue / external-lane tests. Scripted providers only.
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type DurableRunRecord,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolDefinition,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";

export type ScriptStep = (request: ModelRequest) => ModelResponse | Promise<ModelResponse>;

export class ScriptedProvider implements ModelProvider {
  readonly id = "scripted-lane-provider";
  readonly supports = ["text"] as const;
  readonly requests: Message[][] = [];
  constructor(private readonly steps: ScriptStep[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push([...request.messages]);
    const step = this.steps.shift();
    if (step === undefined) return { content: "fallback answer" };
    return step(request);
  }
}

export const reply = (content: string): ScriptStep => () => ({ content });
export const callTool = (id: string, name: string, args: Record<string, string> = {}): ScriptStep => () => ({
  content: "",
  toolCalls: [{ id, name, arguments: args }],
});
export const fail = (message: string): ScriptStep => () => { throw new Error(message); };

export function readFixtureTool(onCall?: () => void | Promise<void>): ToolDefinition {
  return {
    name: "read_fixture",
    description: "Read the synthetic fixture.",
    inputSchema: {},
    annotations: { readOnly: true, risk: "low", provenance: { kind: "local" } },
    execute: async () => {
      await onCall?.();
      return { ok: true, content: "fixture body" };
    },
  } as ToolDefinition;
}

export const RESEARCHER: ChatSubAgentDescriptor = {
  id: "researcher",
  name: "Researcher",
  scope: "read-only",
  instructions: "Inspect only.",
};
export const CODER: ChatSubAgentDescriptor = {
  id: "coder",
  name: "Coder",
  scope: "all",
  instructions: "Edit in the worktree.",
};

export interface LaneFixtureInput {
  readonly provider: ModelProvider;
  readonly tools?: readonly ToolDefinition[];
  readonly history?: readonly Message[];
  readonly subagents?: readonly ChatSubAgentDescriptor[];
  readonly workspaceRoot?: string;
  readonly json?: boolean;
  readonly sessionStore?: InMemoryDurableRunStore;
  readonly sessionRecord?: DurableRunRecord;
  readonly stdout?: string[];
  readonly verificationCommand?: string;
}

export async function createLaneFixture(input: LaneFixtureInput) {
  const tools = [...(input.tools ?? [])];
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [input.provider], memory, tools });
  const sessionStore = input.sessionStore ?? new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: input.provider.id,
    tools: tools.map((tool) => tool.name),
  };
  const sessionRecord = input.sessionRecord ?? await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-session", workspaceId: "lane-project" },
    metadata: { chatSessionId: "lane-session", projectId: "lane-project" },
  });
  const stdout = input.stdout ?? [];
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider: input.provider,
    memory,
    tools,
    io: { stdout: { write: (chunk: string) => { stdout.push(String(chunk)); return true; } } as unknown as NodeJS.WritableStream },
    isTty: false,
    json: input.json ?? false,
    sessionStore,
    sessionRecord,
    sessionId: "lane-session",
    projectId: "lane-project",
    workspaceRoot: input.workspaceRoot ?? process.cwd(),
    getAgentSpec: () => agent,
    getHistory: () => input.history ?? [],
    approvedCommandPrefixes: () => [],
    maxRetries: 0,
    sleep: async () => {},
    subagents: input.subagents ?? [RESEARCHER],
    ...(input.verificationCommand !== undefined ? { verificationCommand: input.verificationCommand } : {}),
  });
  const durable = async () => {
    const record = (await sessionStore.list()).find((candidate) => candidate.id === sessionRecord.id);
    if (record === undefined) throw new Error("session record missing");
    return record;
  };
  const durableTasks = async () => restoreBackgroundTaskRecords(await durable(), { preserveRunning: true });
  return { runtime, sessionStore, sessionRecord, durable, durableTasks, stdout };
}

export async function settle(runtime: { readonly tasks: readonly { readonly promise: Promise<void> }[] }): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await Promise.all(runtime.tasks.map((task) => task.promise));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
