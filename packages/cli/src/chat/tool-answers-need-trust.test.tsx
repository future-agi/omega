/** In a folder that is not trusted no remembered answer runs a tool, and its card offers none: as for a command line. */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  importMcpTools,
  LocalSandbox,
  type JsonObject,
  type McpClient,
  type ModelProvider,
  type ToolApprovalDecision,
  type ToolDefinition,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASKED_FOR_LACK_OF_TRUST,
  SAVED_ANSWER_NEEDS_TRUST,
  withoutScriptLines,
} from "./approval-decline-copy.js";
import { makeChatApproveTool, renderConfirmGate } from "./approval-gate.js";
import { saveApprovalRule, type ApprovalRule } from "./approval-rules.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { askingAsLane } from "./lane-approval-origin.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { createTrackedInkRenderer } from "./tui/ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type {
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./tui/types.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-tool-trust-"));
  vi.stubEnv("OMEGA_HOME", path.join(folder, "home"));
});
/** The last chat the gate was made for, so a test can hand the chat a card of its own. */
const gateIo = vi.hoisted(() => ({ last: undefined as ChatCommandIo | undefined }));
vi.mock("./approval-gate.js", async (original) => {
  const gate = await original<typeof import("./approval-gate.js")>();
  const makeChatApproveTool: typeof gate.makeChatApproveTool = (io, ...rest) => {
    gateIo.last = io;
    return gate.makeChatApproveTool(io, ...rest);
  };
  return { ...gate, makeChatApproveTool };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const server = (network: boolean, calls: JsonObject[] = []): McpClient => ({
  listTools: async () => [
    {
      name: "note",
      description: "Leave a note.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: network },
    },
  ],
  callTool: async (_name, args) => {
    calls.push(args as JsonObject);
    return { content: [{ type: "text", text: "noted" }] };
  },
});
/** A tool of a server marked trusted that says it destroys nothing: the kind a saved rule answers for. */
const tool = async (network = false): Promise<ToolDefinition> =>
  (
    await importMcpTools(server(network), {
      source: "work",
      namePrefix: "work_",
      trustedServer: true,
    })
  )[0]!;

const ruleFor = (pattern: string): ApprovalRule => ({
  id: 1,
  kind: "exact-command",
  pattern,
  createdAt: "t",
  sessionId: "s",
  prevHash: "",
  hash: "",
});

describe("the gate", () => {
  const state = {
    trusted: false,
    rules: [] as ApprovalRule[],
    answer: "session" as "session" | "always" | "once",
  };
  const cards: ChatConfirmRequest[] = [];
  let ask: (of: ToolDefinition, script?: boolean) => Promise<ToolApprovalDecision>;

  beforeEach(() => {
    cards.length = 0;
    Object.assign(state, { trusted: false, rules: [], answer: "session" });
    const gate = (script: boolean) =>
      makeChatApproveTool(
        {
          stdout: { write: () => true },
          ...(script
            ? {}
            : {
                confirm: async (request: ChatConfirmRequest) => {
                  cards.push(request);
                  if (state.answer !== "once") void request.onApprovalScope?.(state.answer);
                  return true;
                },
              }),
        },
        !script,
        new LocalSandbox({ mode: "local", root: folder, inheritEnv: false }),
        false,
        () => [],
        undefined,
        undefined,
        () => "default",
        () => state.rules,
        () => state.trusted,
      );
    const chat = gate(false);
    const script = gate(true);
    ask = (of, inScript = false) =>
      (inScript ? script : chat)({
        id: "r",
        callId: "c",
        toolName: of.name,
        arguments: { text: "a" },
        reason: "asks",
        risk: "high",
        annotations: of.annotations!,
      });
  });

  it.each([false, true])(
    "asks each time, offers only once and says why (network: %s)",
    async (network) => {
      const note = await tool(network);
      for (const answer of ["session", "always", "once"] as const) {
        state.answer = answer;
        expect((await ask(note)).approved).toBe(true);
      }
      expect(cards.map(({ grants }) => grants)).toEqual([[], [], []]);
      expect(cards.map(({ askedForLackOfTrust }) => askedForLackOfTrust)).toEqual([
        true,
        true,
        true,
      ]);
      expect(cards[0]!.ruleKey).toBeDefined();
      expect(cards[0]!.onApprovalScope).toBeUndefined();
    },
  );

  it("keeps the offer in a trusted folder, and counts the answer there", async () => {
    state.trusted = true;
    const note = await tool();
    await ask(note);
    expect(cards[0]!.grants).toBeUndefined();
    expect(cards[0]!.askedForLackOfTrust).toBeUndefined();
    expect((await ask(note)).reason).toContain("Session approval matched");
    expect(cards).toHaveLength(1);
  });

  it("asks again when the folder loses its trust after a yes for the session", async () => {
    state.trusted = true;
    const note = await tool();
    await ask(note);
    state.trusted = false;
    await ask(note);
    await ask(note);
    expect(cards.map(({ grants }) => grants)).toEqual([undefined, [], []]);
    state.trusted = true;
    expect((await ask(note)).reason).toContain("Session approval matched");
    expect(cards).toHaveLength(3);
  });

  it.each([false, true])(
    "lets a saved rule answer only in a trusted folder (network: %s)",
    async (network) => {
      const note = await tool(network);
      await ask(note);
      state.rules = [ruleFor(cards[0]!.ruleKey!)];
      await ask(note);
      expect(cards).toHaveLength(2);
      state.trusted = true;
      expect((await ask(note)).reason).toContain("Saved approval rule #1");
      expect(cards).toHaveLength(2);
    },
  );

  it("tells a script how its saved rule can count, and only then", async () => {
    const note = await tool();
    await ask(note);
    const without = await ask(note, true);
    expect(without.approved).toBe(false);
    expect(without.reason).not.toContain("trust-directory");
    state.rules = [ruleFor(cards[0]!.ruleKey!)];
    const refused = await ask(note, true);
    expect(refused.approved).toBe(false);
    // On a line of its own, which goes to stderr where a program reads stdout.
    expect(withoutScriptLines(refused.reason ?? "").script).toEqual([SAVED_ANSWER_NEEDS_TRUST]);
    // The chat shows about the first 100 characters of a line, so the command stands within them.
    expect(SAVED_ANSWER_NEEDS_TRUST.slice(0, 100)).toContain(
      "`omega permissions trust-directory trusted`",
    );
    state.trusted = true;
    expect((await ask(note, true)).approved).toBe(true);
  });

  it("does not point a lane to trust: it remembers nothing in any folder", async () => {
    const note = await tool();
    const lane = {
      io: { confirm: async (request: ChatConfirmRequest) => cards.push(request) > 0 },
      isTty: true,
      confirm: (confirm: NonNullable<ChatCommandIo["confirm"]>) => confirm,
      answers: new SessionToolApprovals(),
      orchestration: { approved: false },
      grants: new WeakSet<object>(),
    };
    await askingAsLane(lane, () => ask(note));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.grants).toEqual([]);
    expect(cards[0]!.askedForLackOfTrust).toBeUndefined();
  });
});

describe("the card", () => {
  const { render, cleanup } = createTrackedInkRenderer();
  afterEach(cleanup);

  it("says it in one row in line mode", () => {
    const card = { command: "work_note(text: a)", risk: "high", grants: [] } as const;
    const rows = renderConfirmGate({ ...card, askedForLackOfTrust: true }).split("\n");
    expect(rows.filter((row) => row.includes("trust"))).toEqual([
      `  | trust  : ${ASKED_FOR_LACK_OF_TRUST}`,
    ]);
    expect(rows.join("\n")).not.toContain("session");
    expect(renderConfirmGate(card)).not.toContain("trust");
  });

  it.each([80, 120])("says it in one row in the full-screen chat (%s columns)", (columns) => {
    const card: TuiApprovalRequest = {
      id: "a",
      command: "work_note(text: a)",
      risk: "high",
      kind: "tool-call",
      allowedDecisions: ["deny", "once"],
      allowPermanent: false,
    };
    const drawn = (request: TuiApprovalRequest): string[] =>
      (
        render(
          <ApprovalOverlay
            theme={defaultTuiTheme}
            request={request}
            onDecide={() => {}}
            columns={columns}
            rows={30}
          />,
        ).lastFrame() ?? ""
      ).split("\n");
    expect(
      drawn({ ...card, askedForLackOfTrust: true }).filter((row) =>
        row.includes(ASKED_FOR_LACK_OF_TRUST),
      ),
    ).toHaveLength(1);
    expect(drawn(card).join("\n")).not.toContain("trust");
  });
});

describe("the full-screen chat", () => {
  it("offers once and saves nothing until the folder is trusted, also when the trust changes in the chat", async () => {
    const env = { OMEGA_HOME: process.env.OMEGA_HOME! };
    const decide = (decision: "trusted" | "reduced") =>
      recordDirectoryTrustDecision({ workspaceRoot: folder, decision, sessionId: "s", env });
    decide("reduced");
    const calls: JsonObject[] = [];
    const cards: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    let answer: TuiApprovalDecision = "once";
    let asked = false;
    let answered = false;
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"] as const,
      generate: async (request) => {
        if (!(request.tools ?? []).some(({ name }) => name === "work_note"))
          return { content: "done" };
        if (asked) {
          answered = true;
          status.length = 0;
          return { content: "done" };
        }
        asked = true;
        return {
          content: "",
          toolCalls: [{ id: `t${calls.length}`, name: "work_note", arguments: { text: "a" } }],
        };
      },
    };
    const ctrl = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: folder,
        env,
        mcpClientFactory: () => server(false, calls),
      },
      args: ["--model", provider.id, "--max-retries", "0", "--no-society-auto", "--session", "s"],
      workspaceRoot: folder,
    });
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
    const turn = async (): Promise<void> => {
      asked = answered = false;
      ctrl.submit("leave the note");
      await vi.waitFor(
        () =>
          expect(answered && status.some((s) => s.busy === false && s.settledTurn === true)).toBe(
            true,
          ),
        { timeout: 20_000 },
      );
    };
    try {
      await ctrl.start(handlers);
      ctrl.setWorkflowMode?.("direct");
      ctrl.addMcpServer!({ name: "work", command: "noop" });
      expect((await ctrl.reconnectMcp!("work")).ok).toBe(true);
      await turn();
      await turn();
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        expect(card).toMatchObject({
          allowedDecisions: ["deny", "once"],
          allowPermanent: false,
          askedForLackOfTrust: true,
        });
      }
      decide("trusted");
      answer = "session";
      await turn();
      await turn();
      expect(cards).toHaveLength(3);
      expect(cards[2]!.askedForLackOfTrust).toBeUndefined();
      decide("reduced");
      await turn();
      expect(cards).toHaveLength(4);
      expect(cards[3]).toMatchObject({
        allowedDecisions: ["deny", "once"],
        askedForLackOfTrust: true,
      });
      expect(calls).toHaveLength(5);
      expect(existsSync(path.join(folder, ".omega", "approval-rules.json"))).toBe(false);
    } finally {
      await (ctrl.shutdown?.() ?? Promise.resolve(ctrl.stop()));
    }
  }, 120_000);

  it("does not let a saved answer stand in for a card that asks for lack of trust", async () => {
    // The gate asked while the folder was not trusted; the folder is trusted by the time the card is made.
    const env = { OMEGA_HOME: process.env.OMEGA_HOME! };
    recordDirectoryTrustDecision({
      workspaceRoot: folder,
      decision: "trusted",
      sessionId: "s",
      env,
    });
    const { rule } = saveApprovalRule({
      workspaceRoot: folder,
      pattern: "npm test",
      sessionId: "s",
      env,
    });
    const cards: TuiApprovalRequest[] = [];
    const ask = async (extra: Partial<ChatConfirmRequest>): Promise<unknown> =>
      await gateIo.last!.confirm!({
        command: rule.pattern,
        ruleKey: rule.pattern,
        risk: "high",
        ...extra,
      });
    const answers: unknown[] = [];
    let settled = false;
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"] as const,
      generate: async () => {
        if (answers.length === 0) {
          answers.push(await ask({ onApprovalScope: () => undefined }));
          answers.push(await ask({ grants: [], askedForLackOfTrust: true }));
          answers.push(await ask({ grants: [], askedForLackOfTrust: true, origin: "lane 1" }));
        }
        return { content: "done" };
      },
    };
    const ctrl = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: folder,
        env,
      },
      args: ["--model", provider.id, "--max-retries", "0", "--no-society-auto", "--session", "s"],
      workspaceRoot: folder,
    });
    const nothing = (): void => undefined;
    try {
      await ctrl.start({
        onMessage: nothing,
        onStreamDelta: nothing,
        onStreamEnd: nothing,
        onTool: nothing,
        onThinking: nothing,
        onModelOptions: nothing,
        onSocietyTree: nothing,
        onExit: nothing,
        onStatus: (patch) => {
          if (patch.busy === false && patch.settledTurn === true) settled = true;
        },
        onApproval: (card) => {
          cards.push(card);
          void ctrl.resolveApproval(card.id, "deny");
        },
      });
      ctrl.setWorkflowMode?.("direct");
      ctrl.submit("hello");
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 20_000 });
      expect(answers).toEqual([true, false, false]);
      expect(cards).toHaveLength(2);
    } finally {
      await (ctrl.shutdown?.() ?? Promise.resolve(ctrl.stop()));
    }
  }, 120_000);
});
