// Shared fixture (excluded from the build as *.fixture.ts) for the ask-agent-serve-*.test.ts files: a real in-process Studio serve (the runs route and the chat route share
// it) over an entry whose agent is registered on a createOmega app with peers. Deterministic: one scripted functionModel answers
// every agent by its id; the trace is the app's in-memory sink. No network, ephemeral port, temp dir (removed on close, and when setup fails).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, createOmega, defineTool,
  type JsonObject, type ModelRequest, type ModelResponse, type TraceEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { PRESET_DECISION_HEADER, servePresetDecider } from "./preset-decision.js";
import { StudioClient, type StudioContentLane } from "@omega/studio-protocol";
import { loadStudioProject, startStudioServer, StudioDevStore } from "@omega/studio";
import { ASK_PRINCIPAL_HEADER, serveAskPrincipal } from "./ask-principal.js";

export { ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME };
export type Turn = (request: ModelRequest) => ModelResponse | string | Promise<ModelResponse | string>;

const textOf = (content: unknown): string => typeof content === "string" ? content : JSON.stringify(content);
export const toolTurns = (request: ModelRequest): string[] => request.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));
export const parsed = (text: string | undefined): JsonObject => { try { return JSON.parse(text ?? "{}") as JsonObject; } catch { return {}; } };
export const askCall = (args: JsonObject, id = "ask-1"): ModelResponse => ({ content: "", toolCalls: [{ id, name: ASK_AGENT_TOOL_NAME, arguments: args }] });
export const collectCall = (askId: string, id = "collect-1"): ModelResponse =>
  ({ content: "", toolCalls: [{ id, name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId, timeoutMs: 5_000 } }] });

export interface PeerSpec {
  readonly id: string;
  readonly name?: string;
  readonly askPolicy?: { readonly from: "workspace" | "none" | string[]; readonly contact?: string };
  readonly slowMs?: number;
}
export interface ServeOptions {
  readonly script: Record<string, Turn | string>;
  readonly peers: readonly PeerSpec[];
  readonly conciergeName?: string;
  readonly askAgents?: JsonObject;
  readonly contentLane?: StudioContentLane;
  readonly streaming?: "auto" | "off";
  readonly streamProvider?: boolean;
  /** The probe tool waits for this before it answers: a tool held open, so a run is mid-turn while a test acts on it. */
  readonly holdProbe?: Promise<void>;
}

export async function serveAsk(options: ServeOptions) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ask-serve-"));
  try {
    return await serveAskIn(dir, options);
  } catch (error) {
    // A setup that fails after the dir is made leaves nothing behind: serveAskIn closes what it opened, then the dir goes.
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function serveAskIn(dir: string, options: ServeOptions) {
  const requests: ModelRequest[] = [];
  const tenancy: Array<{ agentId: string; userId?: string; orgId?: string; workspaceId?: string }> = [];
  const slow = new Map(options.peers.map((p) => [p.id, p.slowMs ?? 0]));
  const model = functionModel({
    id: "ask-serve-scripted",
    stream: Object.hasOwn(options, "streamProvider") && options.streamProvider === true,
    respond: async (request) => {
      requests.push({ ...request, messages: [...request.messages], tools: [...(request.tools ?? [])] });
      const delay = slow.get(request.agent.id) ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const turn = options.script[request.agent.id];
      return turn === undefined ? "ok" : typeof turn === "string" ? turn : await turn(request);
    }
  });
  const probe = defineTool({
    name: "tenancy_probe", description: "Records the caller scope the run carries.", inputSchema: { type: "object", properties: {} },
    execute: async (_input, context) => {
      if (options.holdProbe !== undefined) await options.holdProbe;
      const c = context as unknown as Record<string, string | undefined>;
      tenancy.push({ agentId: context.agent.id, ...(c.userId !== undefined ? { userId: c.userId } : {}),
        ...(c.orgId !== undefined ? { orgId: c.orgId } : {}), ...(c.workspaceId !== undefined ? { workspaceId: c.workspaceId } : {}) });
      return "probed";
    }
  });
  const concierge = agent({ id: "concierge", name: options.conciergeName ?? "Concierge", instructions: "Help the guest.", model: model.id, memory: false });
  const peers = options.peers.map((p) => agent({ id: p.id, name: p.name ?? (p.id[0]!.toUpperCase() + p.id.slice(1)), instructions: `You are ${p.id}.`,
    model: model.id, memory: false, tools: [probe], ...(p.askPolicy !== undefined ? { askPolicy: p.askPolicy } : {}) } as never));
  // Not an InMemoryTraceSink: Studio clears those when a served run ends (runs/trace-release.ts), and these events are read after it.
  const trace = { events: [] as TraceEvent[], record(event: TraceEvent) { this.events.push(event); } };
  const app = createOmega({ providers: [model], trace, autoTracing: false, agents: [concierge, ...peers],
    ...(Object.hasOwn(options, "streaming") && options.streaming !== undefined ? { streaming: options.streaming } : {}),
    ...(options.askAgents !== undefined ? { askAgents: options.askAgents } : {}) } as never);
  // Studio's public project loader builds the chat `agent` entry; its importModule seam hands it this in-process
  // module ({ concierge, app }) for the declared file, which exists only so the loader finds a module path.
  const modulePath = path.join(dir, "concierge.ts");
  await writeFile(modulePath, "export {};\n");
  const { project } = await loadStudioProject({
    name: "ask-serve-test", root: dir, source: "manifest",
    declarations: [{ type: "module", id: "concierge", kind: "agent", label: "concierge", modulePath, module: "./concierge.ts", export: "concierge" }]
  }, { env: {}, importModule: async () => ({ concierge, app }) });
  const loadError = project.entries[0]?.loadError;
  if (loadError !== undefined) throw new Error(`ask-serve fixture entry failed to load: ${loadError.message}`);
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  let server: Awaited<ReturnType<typeof startStudioServer>>;
  try {
    server = await startStudioServer({ project, devStore, identity: { mode: "serve", deployment: null, authHandlers: false },
      privateAskPrincipal: true,
      ...(options.contentLane === undefined ? {} : { contentLane: options.contentLane }) });
  } catch (error) {
    devStore.close();
    throw error;
  }
  // These direct private-listener tests stand in for the authenticated front's token principal, and send the
  // front's preset decision on each run start (no preset), as L4d's serve front does.
  const fetchAsFront: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(ASK_PRINCIPAL_HEADER, serveAskPrincipal({ kind: "token" }));
    headers.set(PRESET_DECISION_HEADER, JSON.stringify([{ id: null, readable: true }]));
    return fetch(input, { ...init, headers });
  };
  const client = new StudioClient({ baseUrl: server.url, token: server.token, fetch: fetchAsFront });
  return {
    client, trace, requests, tenancy, devStore,
    // A front built over this upstream decides each run start's assistant as omega serve's does (no presets here).
    upstream: { host: "127.0.0.1", port: server.port, token: server.token, presetDecision: servePresetDecider({
      defaultEntryId: () => "concierge", defaultPresetOf: () => null, threadEntryOf: () => undefined, runOf: async () => undefined }) },
    requestsOf: (id: string) => requests.filter((r) => r.agent.id === id),
    offered: (request: ModelRequest | undefined) => (request?.tools ?? []).map((t) => t.name),
    askTool: (request: ModelRequest | undefined) => (request?.tools ?? []).find((t) => t.name === ASK_AGENT_TOOL_NAME),
    events: (kind: string): TraceEvent[] => trace.events.filter((e) => e.kind === kind),
    chat: async (message: string) => {
      const thread = await client.createThread({ entryId: "concierge" });
      return client.sendChatMessage(thread.id, { message });
    },
    runs: (input: string, scope: { userId?: string; workspaceId?: string } = {}) => client.run({ entry: "concierge", input, ...scope } as never),
    close: async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); }
  };
}
