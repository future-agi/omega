import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "../chat/agent-runtime.js";

/**
 * Lead ruling 261 (3e): `omega chat` line mode (`--json` and plain) attaches the same read-only member binding the
 * full-screen interface attaches, so the members of a `delegate_to_society` run go through the read-only member
 * runner: each runs on the chat runtime with the chat's read-only tools and the society's `ask_member` mounted for
 * its run. Before, line mode attached no binding and the members ran as text-only `workerProvider` members, with
 * none of the chat's tools. These cases drive the line-mode loop the built CLI runs, with a scripted model.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "omega-line-delegate-members-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const TASK = "Ship the release note and the bug list for this month";
const VERSION_REPLY = "Version 2.4.0 ships next; it adds resumable uploads.";
const PLAN = JSON.stringify({
  mode: "society",
  rationale: "split the note and the bug list",
  subtasks: [
    { id: "notes", objective: "Write the release note for the version that ships next", role: "researcher", dependsOn: [], successCriterion: "names the version" },
    { id: "bugs", objective: "List the bugs fixed this month", role: "implementer", dependsOn: [], successCriterion: "a list" }
  ]
});

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const allText = (request: ModelRequest): string => request.messages.map((message) => textOf(message.content)).join("\n");
const toolResults = (request: ModelRequest): string[] => request.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));

/** The chat turn delegates the task once; the "notes" member asks another member once and writes the note. */
class LineSocietyProvider implements ModelProvider {
  readonly id = "fixture-line-society";
  readonly supports = ["text"] as const;
  readonly notesMember: ModelRequest[] = [];
  readonly addressee: ModelRequest[] = [];
  private readonly emergence = createMockEmergenceProvider();

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = allText(request);
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    if (text.toLowerCase().includes("verification-contract extractor")) {
      return { content: JSON.stringify({ deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: [] }) };
    }
    if (/ROLE DESCRIPTION:/u.test(text)) return this.emergence.generate(request);
    if (text.includes("task decomposition planner") || request.agent.id === "society-goal-planner") return { content: PLAN };
    if (request.agent.id === CHAT_AGENT_ID) {
      return toolResults(request).length === 0
        ? { content: "", toolCalls: [{ id: "call-delegate-1", name: "delegate_to_society", arguments: { task: TASK } }] }
        : { content: "The team wrote the release note and the bug list." };
    }
    if (/asks you a question/u.test(request.agent.instructions)) {
      this.addressee.push(request);
      return { content: VERSION_REPLY };
    }
    if (text.includes("Write the release note")) {
      this.notesMember.push(request);
      const offered = request.tools.find((tool) => tool.name === "ask_member");
      if (offered !== undefined && toolResults(request).length === 0) {
        const ids = (offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum ?? [];
        return { content: "", toolCalls: [{ id: "call-ask-1", name: "ask_member", arguments: { memberId: ids[0] ?? "nobody", question: "Which version ships next?" } }] };
      }
      return { content: `Release note. ${toolResults(request).join(" ")}` };
    }
    return { content: "BUGS FIXED: the upload timeout (#41)." };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const call of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall: call };
    if (typeof response.content === "string" && response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function lineModeTurn(json: boolean): Promise<{ readonly code: number; readonly text: string; readonly provider: LineSocietyProvider }> {
  const provider = new LineSocietyProvider();
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const chunks: string[] = [];
  const code = await chatCommand([...(json ? ["--json"] : []), "--dangerously-allow-all-tools", "--model", provider.id, "--session", `line-delegate-${json ? "json" : "plain"}`, TASK], {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    isTty: false,
    color: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1"
    },
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider
  });
  return { code, text: chunks.join(""), provider };
}

describe("omega chat line mode: delegate_to_society members run through the read-only member runner", () => {
  for (const json of [true, false]) {
    it(`${json ? "--json" : "plain"} line mode: the member gets the chat's read-only tools and ask_member, and uses the reply`, async () => {
      const { code, text, provider } = await lineModeTurn(json);
      expect(code, text).toBe(0);
      expect(provider.notesMember.length, text).toBeGreaterThan(0);
      const first = provider.notesMember[0]!;
      const offered = first.tools.map((tool) => tool.name);
      // The read-only runner's member: the chat runtime's member agent, its read-only tools, and ask_member.
      expect(first.agent.id).toBe("chat-society-member");
      expect(offered).toContain("ask_member");
      expect(offered).toContain("file_read");
      expect(offered).not.toContain("file_write");
      expect(first.agent.instructions).toMatch(/call ask_member; their answer comes back as the tool result\.$/u);
      // The ask ran: the other member answered, and the member's next turn carries the reply.
      expect(provider.addressee).toHaveLength(1);
      expect(toolResults(provider.notesMember.at(-1)!).join(" ")).toContain("2.4.0");
    }, 120_000);
  }
});
