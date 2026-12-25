import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  importMcpTools,
  InMemoryMemoryStore,
  LocalSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalRequest,
} from "@omega/core";
import { makeChatApproveTool, requestChatConfirmation } from "./approval-gate.js";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { createRefusedTeamChanges } from "./declined-write-gate.js";
import type { ChatConfirmDeclineCause, ChatConfirmRequest } from "./types.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./tui/types.js";

const roots: string[] = [];
const saved = { OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR };
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});
function folder(name: string): string {
  const root = mkdtempSync(path.join(tmpdir(), `omega-refused-${name}-`));
  roots.push(root);
  return root;
}
const call = (toolName: string, args: ToolApprovalRequest["arguments"]): ToolApprovalRequest =>
  asBuiltInCall({
    id: "approval",
    callId: "call",
    toolName,
    arguments: args,
    reason: "refused team changes test",
  });
const card: ChatConfirmRequest = {
  command: "apply 3 staged file changes",
  risk: "high",
  factor: "file_edit",
  grants: [],
};
const answer =
  (approved: boolean, cause?: ChatConfirmDeclineCause) =>
  async (request: ChatConfirmRequest): Promise<boolean> => {
    if (cause !== undefined) request.reportDecline?.(cause);
    return approved;
  };

describe("a refused team change card", () => {
  it.each(["full-access", "auto-edit", "default"] as const)(
    "makes every edit and command ask in %s until the next message",
    async (mode) => {
      const root = folder("gate");
      const sandbox = new LocalSandbox(root);
      const refused = createRefusedTeamChanges();
      const asked: string[] = [];
      const gate = makeChatApproveTool(
        {
          confirm: async (request) => {
            asked.push(request.command);
            return false;
          },
        },
        true,
        sandbox,
        false,
        () => ["cp"],
        undefined,
        undefined,
        () => refused.permissionMode(mode),
        () => [],
        refused.trust(() => true),
      );
      const calls = [
        call("file_write", { path: "one.txt", content: "again\n" }),
        call("file_write", { path: "other-name.txt", content: "again\n" }),
        call("shell", { command: "echo again > one.txt" }),
        call("shell", { command: "cp a.txt one.txt" }),
      ];
      const answers = async (): Promise<boolean[]> => {
        const all: boolean[] = [];
        for (const each of calls) all.push((await gate(each)).approved);
        return all;
      };

      const before = await answers();
      asked.length = 0;
      expect(await refused.watch(answer(false, "denied"))(card)).toBe(false);
      expect(await answers()).toEqual([false, false, false, false]);
      expect(asked).toHaveLength(4);

      refused.allowEdits(); // "allow edits this session" on one of those cards answers for edits, not for commands
      expect(await answers()).toEqual([true, true, false, false]);

      refused.lift();
      expect(await answers()).toEqual(before);
      if (mode === "full-access") expect(before).toEqual([true, true, true, true]);
    },
  );

  it("holds nothing after a yes, a stopped turn, or a card nobody could answer, and leaves plan mode alone", async () => {
    for (const [approved, cause] of [
      [true, undefined],
      [false, "interrupted"],
      [false, "no_interactive_channel"],
      [false, "timed_out"],
    ] as const) {
      const refused = createRefusedTeamChanges();
      await refused.watch(answer(approved, cause))(card);
      expect(refused.refused(), String(cause)).toBe(false);
      expect(refused.permissionMode("full-access")).toBe("full-access");
    }
    const headless = createRefusedTeamChanges(false);
    await headless.watch(answer(false, "denied"))(card);
    expect(headless.refused()).toBe(false);
    const refused = createRefusedTeamChanges();
    await refused.watch(answer(false))(card);
    expect(refused.permissionMode("plan")).toBe("plan");
  });

  it("does not take a piped session, where the card cannot be shown, for a refusal", async () => {
    const refused = createRefusedTeamChanges(),
      lines: string[] = [];
    const options = refused.card(
      (request) => requestChatConfirmation({ stdinIsTty: false }, false, request),
      (line) => lines.push(line),
    );
    expect(await options.confirmMemberCopies?.(card)).toBe(false);
    options.onMemberCopiesSettled?.({
      asked: true,
      approved: false,
      stagingRoot: "/copies/root",
    } as never);
    expect(refused.refused()).toBe(false);
    expect(lines).toEqual([]);
  });

  it("says once, for a team that ran as a tool call, what was refused and where the files are", async () => {
    const refused = createRefusedTeamChanges(),
      lines: string[] = [];
    const options = refused.card(answer(false, "denied"), (line) => lines.push(line));
    await options.confirmMemberCopies?.(card);
    options.onMemberCopiesSettled?.({
      asked: true,
      approved: false,
      stagingRoot: "/copies/root",
    } as never);
    expect(lines).toEqual([
      "You refused the team's changes: nothing was written, and its files stay at /copies/root. Until your next message, every edit and command in your folder asks you first.",
    ]);
    // A later team in the same turn whose work could not be offered was not refused by the person.
    options.onMemberCopiesSettled?.({
      asked: false,
      approved: false,
      stagingRoot: "/copies/second",
    } as never);
    expect(lines).toHaveLength(1);
  });
});

const PARTS = ["one", "two", "three"] as const;

/** A team of three that writes one file each; part three's answer never meets its criterion, so the team ends early. */
class TeamProvider implements ModelProvider {
  readonly id = "fixture-refused-team";
  readonly supports = ["text"] as const;
  singleAgentCalls = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = (content: unknown): string =>
      typeof content === "string" ? content : JSON.stringify(content);
    const all = [
      request.agent.instructions ?? "",
      ...request.messages.map((message) => text(message.content)),
    ].join("\n");
    if (/Propose the specialist roster|You staff a small specialist team/u.test(all))
      return { content: "writer-one, writer-two, writer-three" };
    if (/You are the planner for a society/u.test(all)) {
      return {
        content: JSON.stringify({
          mode: "society",
          rationale: "independent parts",
          subtasks: PARTS.map((part) => ({
            id: part,
            objective: `Do part <${part}>`,
            role: "implement",
            dependsOn: [],
            successCriterion:
              part === "three" ? 'the answer says exactly "ZED"' : `part ${part} is done`,
          })),
        }),
      };
    }
    const part = PARTS.find((each) => all.includes(`Assigned society subtask:\nDo part <${each}>`));
    if (part !== undefined) {
      return request.messages.some((message) => message.role === "tool")
        ? { content: `Part ${part} is finished.` }
        : {
            content: "",
            toolCalls: [
              {
                id: `write-${part}`,
                name: "file_write",
                arguments: { path: `${part}.txt`, content: `${part} by a member\n` },
              },
            ],
          };
    }
    if (request.tools.some((tool) => tool.name === "file_write")) {
      this.singleAgentCalls += 1;
      const written = request.messages.filter((message) => message.role === "tool").length;
      const next = PARTS[written];
      return next === undefined
        ? { content: "All three files are written." }
        : {
            content: "",
            toolCalls: [
              {
                id: `single-${next}-${this.singleAgentCalls}`,
                name: "file_write",
                arguments: { path: `${next}.txt`, content: `${next} by the single agent\n` },
              },
            ],
          };
    }
    return { content: "The parts were worked on by the team." };
  }
}

describe("another tool after a refused team change card", () => {
  it.each([true, false])(
    "asks once each time and names the folder's trust only where that is the reason (trusted: %s)",
    async (trusted) => {
      const refused = createRefusedTeamChanges(),
        cards: ChatConfirmRequest[] = [];
      const gate = makeChatApproveTool(
        {
          confirm: async (request) => {
            cards.push(request);
            void request.onApprovalScope?.("session");
            return true;
          },
        },
        true,
        new LocalSandbox(folder("tool")),
        false,
        () => [],
        undefined,
        undefined,
        () => refused.permissionMode("default"),
        () => [],
        refused.trust(() => trusted),
      );
      const server = {
        listTools: async () => [
          {
            name: "note",
            description: "Leave a note.",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          },
        ],
        callTool: async () => ({ content: [{ type: "text" as const, text: "noted" }] }),
      };
      const options = { source: "work", namePrefix: "work_", trustedServer: true };
      const tool = (await importMcpTools(server, options))[0]!;
      const note = () =>
        gate({
          id: "note",
          callId: "note",
          toolName: tool.name,
          arguments: { text: "a" },
          reason: "refused team changes test",
          risk: "high",
          annotations: tool.annotations!,
        });
      await refused.watch(answer(false, "denied"))(card);
      await note();
      await note();
      expect(cards.map(({ grants }) => grants)).toEqual([[], []]);
      expect(cards.map(({ askedForLackOfTrust }) => askedForLackOfTrust === true)).toEqual([
        !trusted,
        !trusted,
      ]);
      refused.lift();
      await note();
      await note();
      expect(cards).toHaveLength(trusted ? 3 : 4); // the answer for the session counts again
    },
  );
});

describe("a command after a refused team change card", () => {
  it.each([
    [true, "refused_team_changes"],
    [false, "reduced_directory"],
  ])("names why it asks (trusted: %s)", async (trusted, factor) => {
    const refused = createRefusedTeamChanges(),
      cards: ChatConfirmRequest[] = [];
    const gate = makeChatApproveTool(
      {
        confirm: async (request) => {
          cards.push(request);
          return false;
        },
      },
      true,
      new LocalSandbox(folder("command")),
      false,
      () => [],
      undefined,
      undefined,
      () => refused.permissionMode("default"),
      () => [],
      refused.trust(() => trusted),
    );
    await refused.watch(answer(false, "denied"))(card);
    await gate(call("shell", { command: "ls" }));
    expect(cards.map((each) => each.factor)).toEqual([factor]);
    expect(describeApprovalFactor("refused_team_changes")).toContain("until your next message");
    refused.lift();
    await gate(call("shell", { command: "ls" }));
    expect(cards.slice(1).map((each) => each.factor)).toEqual(trusted ? [] : [factor]);
  });
});

describe("the turn after a refused team change card", () => {
  it("ends with the refusal, and no single agent writes the refused files in full access", async () => {
    const workspace = folder("turn"),
      home = folder("home");
    process.env.OMEGA_HOME = home;
    process.env.OMEGA_BRAIN_DIR = path.join(home, "brain");
    mkdirSync(path.join(workspace, "src"));
    writeFileSync(path.join(workspace, "src/keep.txt"), "keep\n");
    const provider = new TeamProvider(),
      messages: TuiMessage[] = [],
      cards: string[] = [];
    let settled = false;
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace },
      args: ["--model", provider.id, "--full-access", "--society-member-copies"],
      workspaceRoot: workspace,
    });
    const handlers: TuiEventHandlers = {
      onMessage: (message) => {
        messages.push(message);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        if (status.settledTurn === true) settled = true;
      },
      onApproval: (request) => {
        cards.push(request.command);
        controller.resolveApproval(request.id, "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    try {
      await controller.start(handlers);
      controller.setSocietyMode?.(true);
      controller.submit(
        "Use the team: write one.txt, two.txt and three.txt, one part for each member.",
      );
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 60_000 });
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatch(/^apply \d staged file changes? from society run /u);
    for (const part of PARTS)
      expect(existsSync(path.join(workspace, `${part}.txt`)), `${part}.txt`).toBe(false);
    expect(provider.singleAgentCalls).toBe(0);
    const final = messages.filter((message) => message.role === "assistant").at(-1)?.text ?? "";
    expect(final).toMatch(
      /Not applied: the change card was not approved; your tree is as it was, and the staged copy is kept at /u,
    );
    const copies = path.join(workspace, ".omega/society-copies");
    expect(readFileSync(path.join(copies, readdirSync(copies)[0]!, "root/one.txt"), "utf8")).toBe(
      "one by a member\n",
    );
  }, 90_000);
});
