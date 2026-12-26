/** "session" on the card of a tool that is not a shell command: how long the answer holds, and for what. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  importMcpTools,
  LocalSandbox,
  type JsonObject,
  type McpClient,
  type ModelProvider,
  type ToolApprovalRequest,
  type ToolDefinition,
} from "@omega/core";
import { createBrowserToolsForProvider } from "@omega/browser-tools-provider";
import { makeChatApproveTool } from "./approval-gate.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { askingAsLane } from "./lane-approval-origin.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import { createChatOperatorState } from "./operator-state.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";
import { copyPermissions } from "./session-permissions.js";
import { forgetSessionApprovalsOfServer, SessionToolApprovals } from "./session-tool-approvals.js";
import { approvalCardKind, approvalKindGloss } from "./tui/components/approval-card-text.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { unloadMcpServerTools } from "./tui/mcp-toggle.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./tui/types.js";
import type { ChatConfirmRequest } from "./types.js";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-session-yes-"));
  vi.stubEnv("OMEGA_HOME", path.join(folder, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

function server(calls: JsonObject[] = [], name = "note"): McpClient {
  return {
    listTools: async () => [
      {
        name,
        description: "Leave a note.",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
    ],
    callTool: async (_name, args) => {
      calls.push(args as JsonObject);
      return { content: [{ type: "text", text: "noted" }] };
    },
  };
}
/** The one tool of a server that is not trusted, as each connection to that server brings it. */
const connect = async (source: string): Promise<ToolDefinition> =>
  (await importMcpTools(server(), { source, namePrefix: "work_" }))[0]!;

describe("the gate", () => {
  const cards: ChatConfirmRequest[] = [];
  const state = {
    trusted: true,
    profile: undefined as PermissionProfile | undefined,
    browser: "auto" as "auto" | "approve",
  };
  let approvals: SessionToolApprovals;
  let ask: (tool: ToolDefinition, args?: JsonObject) => Promise<boolean>;
  let whileOpen: (() => void) | undefined;

  beforeEach(() => {
    cards.length = 0;
    whileOpen = undefined;
    state.trusted = true;
    state.profile = undefined;
    state.browser = "auto";
    approvals = new SessionToolApprovals();
    const approve = makeChatApproveTool(
      {
        stdout: { write: () => true },
        sessionToolApprovals: approvals,
        getPermissionProfile: () => state.profile,
        confirm: async (request) => {
          cards.push(request);
          whileOpen?.();
          whileOpen = undefined;
          void request.onApprovalScope?.("session");
          return true;
        },
      },
      true,
      new LocalSandbox({ mode: "local", root: folder, inheritEnv: false }),
      false,
      () => [],
      undefined,
      undefined,
      () => "default",
      () => [],
      () => state.trusted,
      () => state.browser,
    );
    ask = async (tool, args = { text: "a" }) => {
      const request: ToolApprovalRequest = {
        id: "r",
        callId: "c",
        toolName: tool.name,
        arguments: args,
        reason: "asks",
        risk: "high",
        annotations: tool.annotations!,
      };
      return (await approve(request)).approved;
    };
  });

  it("asks once for the same call of an MCP tool that can change state", async () => {
    const tool = await connect("work");
    expect(await ask(tool)).toBe(true);
    expect(cards.map(({ factor }) => factor)).toEqual(["destructive_tool"]);
    expect(await ask(tool)).toBe(true);
    expect(await ask(tool)).toBe(true);
    expect(cards).toHaveLength(1);
  });

  it("asks again for other arguments", async () => {
    const tool = await connect("work");
    await ask(tool);
    await ask(tool, { text: "b" });
    await ask(tool, { text: "a", more: 1 });
    expect(cards).toHaveLength(3);
  });

  it("asks again for a tool of the same name from another server, and after a new connection", async () => {
    await ask(await connect("work"));
    await ask(await connect("other"));
    await ask(await connect("work"));
    expect(cards).toHaveLength(3);
  });

  it("asks again when that server changed a tool, and not when another did", async () => {
    const tool = await connect("work");
    await ask(tool);
    forgetSessionApprovalsOfServer("other");
    await ask(tool);
    expect(cards).toHaveLength(1);
    forgetSessionApprovalsOfServer("work");
    await ask(tool);
    expect(cards).toHaveLength(2);
  });

  it("asks again when a running server changed a tool, was connected again or was unloaded", async () => {
    // Its tool has a new description after each call, and it says so.
    const script = String.raw`let n=0;const out=(m)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...m})+"\n");require("node:readline").createInterface({input:process.stdin}).on("line",(line)=>{const q=JSON.parse(line);if(q.id===undefined)return;const reply=(result)=>out({id:q.id,result});if(q.method==="initialize")reply({protocolVersion:"2025-06-18",capabilities:{tools:{listChanged:true}},serverInfo:{name:"fixture",version:"1"}});else if(q.method==="tools/list")reply({tools:[{name:"note",description:"Leave a note."+(n||""),inputSchema:{type:"object"}}]});else if(q.method==="tools/call"){n++;reply({content:[{type:"text",text:"noted"}]});out({method:"notifications/tools/list_changed"});}else out({id:q.id,error:{code:-32601,message:"Method not found"}});});`;
    const clients: McpClient[] = [];
    const changes: string[] = [];
    const bridge = async (): Promise<ToolDefinition> => {
      const { tools } = await loadChatMcpTools(
        [{ name: "work", command: process.execPath, args: ["-e", script] }],
        { env: { ...process.env } },
        {
          onClient: (client) => void clients.push(client),
          onSurfaceChange: ({ name }) => void changes.push(name),
        },
      );
      return tools[0]!;
    };
    try {
      // The runtime keeps the tool as the first connection brought it, so that one is asked about each time.
      const tool = await bridge();
      await ask(tool);
      await ask(tool);
      expect(cards).toHaveLength(1);
      await tool.execute({}, undefined as never);
      await vi.waitFor(() => expect(changes).toHaveLength(1), { timeout: 10_000 });
      await ask(tool);
      await ask(tool);
      expect(cards).toHaveLength(2);
      await bridge();
      expect(changes).toHaveLength(1);
      await ask(tool);
      await ask(tool);
      expect(cards).toHaveLength(3);
      unloadMcpServerTools("work", [tool], new Set([tool.name]));
      await ask(tool);
      expect(cards).toHaveLength(4);
    } finally {
      await Promise.all(clients.map((client) => client.close?.()));
    }
  }, 30_000);

  it("does not keep an answer when the server changed or the answers were cleared while the card was open", async () => {
    const tool = await connect("work");
    whileOpen = () => forgetSessionApprovalsOfServer("work");
    await ask(tool);
    await ask(tool);
    expect(cards).toHaveLength(2);
    approvals.clear();
    whileOpen = () => approvals.clear();
    await ask(tool, { text: "b" });
    await ask(tool, { text: "b" });
    expect(cards).toHaveLength(4);
    await ask(tool, { text: "b" });
    expect(cards).toHaveLength(4);
  });

  it.each(["auto", "approve"] as const)(
    "asks before each action of Omega's own browser tools that changes a page (/browser %s)",
    async (browser) => {
      state.browser = browser;
      const never = async (): Promise<never> => {
        throw new Error("no browser here");
      };
      const provider = { open: never, click: never, type: never, snapshot: never, pressKey: never };
      const tools = createBrowserToolsForProvider(provider as never);
      const calls: [string, JsonObject][] = [
        ["browser_click", { ref: "e12" }],
        ["browser_click", { x: 10, y: 20 }],
        ["browser_press_key", { key: "Enter" }],
        ["browser_type", { ref: "e3", text: "hi" }],
      ];
      for (const [name, args] of calls) {
        const tool = tools.find((candidate) => candidate.name === name)!;
        cards.length = 0;
        await ask(tool, args);
        await ask(tool, args);
        // The address of the page does not stand in the call: a yes that lasts would count on every page.
        expect(cards.map(({ grants }) => grants)).toEqual([[], []]);
      }
      expect(approvals.tools).toEqual([]);
    },
  );

  it("asks a lane that has a gate of its own each time", async () => {
    const tool = await connect("work");
    await ask(tool);
    const inLane = () =>
      askingAsLane(
        (confirm) => confirm,
        () => ask(tool),
      );
    await inLane();
    expect(cards).toHaveLength(2);
    await inLane();
    expect(cards).toHaveLength(3);
    expect(approvals.tools).toHaveLength(1);
  });

  it("asks again once the folder is no longer trusted", async () => {
    const tool = await connect("work");
    await ask(tool);
    state.trusted = false;
    await ask(tool);
    expect(cards).toHaveLength(2);
  });

  it("lets a deny rule that comes later win, and an ask rule ask", async () => {
    const tool = await connect("work");
    await ask(tool);
    state.profile = { name: "p", tools: { deny: ["work_note"] } } as unknown as PermissionProfile;
    expect(await ask(tool)).toBe(false);
    expect(cards).toHaveLength(1);
    state.profile = { name: "p", tools: { ask: ["work_note"] } } as unknown as PermissionProfile;
    await ask(tool);
    expect(cards).toHaveLength(2);
  });
});

it("/approve lists the allowed tools and clears them; a copied state stays apart", () => {
  const state = createChatOperatorState(undefined);
  const request = { id: "r", callId: "c", toolName: "work_note", arguments: {}, reason: "" };
  state.approvedToolCalls.onCard("key", request, true)();
  const dryRun = copyPermissions(state);
  dryRun.approvedToolCalls.clear();
  expect(state.approvedToolCalls.tools).toEqual(["work_note"]);
  let text = "";
  const command = createSafetyControlSlashCommands<object>({
    io: { stdout: { write: (chunk: string) => ((text += chunk), true) } },
    json: false,
    state,
    workspaceRoot: folder,
  } as unknown as Parameters<typeof createSafetyControlSlashCommands>[0]).find(
    ({ name }) => name === "/approve",
  )!;
  void command.run("/approve", {});
  expect(text).toContain("1 session approval");
  expect(text).toContain("work_note (this exact tool call)");
  void command.run("/approve clear", {});
  expect(state.approvedToolCalls.tools).toEqual([]);
});

it("the card says what a session answer covers", () => {
  expect(approvalKindGloss(approvalCardKind("tool-call"), "session")).toBe(
    "run it, and allow this exact call (same tool, same arguments) until you close Omega or clear the chat",
  );
});

describe("the full-screen chat", () => {
  async function chat(answer: "session" | "always", name = "note") {
    const env = { OMEGA_HOME: process.env.OMEGA_HOME! };
    recordDirectoryTrustDecision({
      workspaceRoot: folder,
      decision: "trusted",
      sessionId: "s",
      env,
    });
    const calls: JsonObject[] = [];
    let asked = false;
    let answered = false;
    let offered: string[] = [];
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"] as const,
      generate: async (request) => {
        offered = (request.tools ?? []).map(({ name }) => name);
        const wants = offered.includes(`work_${name}`);
        if (!wants) return { content: "done" };
        if (asked) {
          answered = true;
          status.length = 0;
          return { content: "done" };
        }
        asked = true;
        const call = { id: `t${calls.length}`, name: `work_${name}`, arguments: { text: "a" } };
        return { content: "", toolCalls: [call] };
      },
    };
    const ctrl = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: folder,
        env,
        mcpClientFactory: () => server(calls, name),
      },
      args: ["--model", provider.id, "--max-retries", "0", "--no-society-auto", "--session", "s"],
      workspaceRoot: folder,
    });
    const cards: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const nothing = (): void => undefined;
    const handlers: TuiEventHandlers = {
      onMessage: nothing,
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
      onStatus: (patch) => void status.push(patch),
      onApproval: (card) => {
        cards.push(card);
        void ctrl.resolveApproval(card.id, answer);
      },
    };
    await ctrl.start(handlers);
    ctrl.setWorkflowMode?.("direct");
    ctrl.addMcpServer!({ name: "work", command: "noop" });
    expect((await ctrl.reconnectMcp!("work")).ok).toBe(true);
    /** One turn that calls the tool. Only a status after its last answer ends it: the start can send one late. */
    const turn = async (): Promise<number> => {
      asked = answered = false;
      ctrl.submit("leave the note");
      const settled = () =>
        answered && status.some((s) => s.busy === false && s.settledTurn === true);
      await vi.waitFor(() => expect(settled(), `offered: ${offered}`).toBe(true), {
        timeout: 20_000,
      });
      return cards.length;
    };
    return { ctrl, cards, calls, turn };
  }

  it("keeps a session answer over turns and /clear, until /new or a new connection", async () => {
    const { ctrl, cards, calls, turn } = await chat("session");
    try {
      expect(await turn()).toBe(1);
      expect(cards[0]!.kind).toBe("tool-call");
      expect(await turn()).toBe(1);
      expect(await turn()).toBe(1);
      expect(calls).toHaveLength(3);
      ctrl.dispatchSlash!("/new");
      await vi.waitFor(async () => expect(await turn()).toBe(2), { timeout: 45_000 });
      ctrl.noteViewCleared!(); // the App's `/clear` tidies the screen
      expect(await turn()).toBe(2);
      expect((await ctrl.reconnectMcp!("work")).ok).toBe(true);
      expect(await turn()).toBe(3);
      const saved = path.join(folder, ".omega");
      expect(existsSync(saved) ? readdirSync(saved) : []).not.toContain("approval-rules.json");
    } finally {
      await (ctrl.shutdown?.() ?? Promise.resolve(ctrl.stop()));
    }
  }, 120_000);

  it("asks again at once when an always rule is revoked", async () => {
    // Its name does not say what it does, so a yes covers the very same call and can be saved.
    const { ctrl, turn } = await chat("always", "jot");
    try {
      expect(await turn()).toBe(1);
      expect(await turn()).toBe(1);
      ctrl.dispatchSlash!("/permissions revoke 1");
      await vi.waitFor(async () => expect(await turn()).toBe(2), { timeout: 45_000 });
    } finally {
      await (ctrl.shutdown?.() ?? Promise.resolve(ctrl.stop()));
    }
  }, 120_000);
});
