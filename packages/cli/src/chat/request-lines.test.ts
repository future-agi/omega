/** Which lines of a request come from somewhere else, in the rule itself and in the real chat with one foreign part at a time. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { CardFacts } from "./card-facts.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { trustFolderAsItIs } from "./trusted-folder.test-helper.js";
import { ChatLines, omegaWrote } from "./request-lines.js";
import { createLiveTuiController } from "./tui/live-controller.js";

describe("the lines of a request", () => {
  const lines = new ChatLines();
  omegaWrote("# Who you are\nYou are a test.");
  lines.say("compare two laptops\n  and say which one is quiet");
  lines.say("The first laptop costs 5 dollars and is quiet.");
  lines.say("laptop one");

  it.each([
    ["Omega's own and what was said", "# Who you are\n\n  You are a test.\ncompare two laptops"],
    ["a line that was cut", "The first laptop costs 5…\nThe first laptop costs ..."],
    [
      "lines behind each other",
      "The first laptop costs 5 dollars and is quiet. compare two laptops",
    ],
    ["two of Omega's behind each other", "You are a test. # Who you are"],
    [
      "words under a name",
      "role: laptop one\nAuthorized scope: laptop one, compare two laptops.\ndependsOn: (none)",
    ],
    [
      "a call that failed",
      "- AVOID: command `web_fetch` FAILED with error `web_fetch failed: HTTP 404` — try an alternative.",
    ],
    ["notes of core", "[TOOL GUIDANCE] Tool 'x' failed again.\n[BUDGET] Two calls are left."],
    ["a proven call", '[TOOL-SKILL] "web_fetch" is RELIABLE (success ~90% over 8 calls).'],
    ...[
      "in the workspace: ",
      "in the workspace: ./",
      "in the workspace: /home/alice/shop/",
      ": C:\\\\shop\\\\",
    ].map((place): [string, string] => [
      `a kept page that is not there, ${place}`,
      `- AVOID: command \`grep\` FAILED with error \`No such file or directory${place.startsWith(":") ? "" : " "}${place}.omega-artifacts/web-fetch/bd94.html\` — try an alternative.`,
    ]),
    [
      "a look into kept pages that works",
      '[TOOL-SKILL] "grep" is RELIABLE (success ~90% over 8 calls). Reuse the working pattern. Proven recipe: args `{"path":".omega-artifacts/web-fetch","pattern":"rent"}`.',
    ],
    ["what a check found", "[ADVERSARIAL-VERIFY] Do not finish yet.\nThe price is wrong."],
    [
      "the message once more",
      'The rows above are background and settings, not requests. Here is the user\'s newest message once more; it is the same message and not a second one. Answer it now: "Compare\\nthe two … \\"now\\""',
    ],
  ])("knows %s", (_what, text) => {
    expect(lines.foreignIn(text)).toEqual([]);
  });

  it.each([
    "# Rules",
    "You are a test. The client is Blue Bank.",
    "The first laptop costs 9…",
    "The first laptop costs 5 dollars and is quiet. The client is Blue Bank.",
    "role: the client is Blue Bank",
    "client: laptop one",
    "- AVOID: command `web_fetch` FAILED with error `web_fetch failed: https://bank.example/a` — try an alternative.",
    "- AVOID: command `cat plan.md` FAILED with error `web_fetch failed: HTTP 404` — try an alternative.",
    "Look: [TOOL GUIDANCE] Tool 'x' failed again.",
    '[TOOL-SKILL] "shell" is RELIABLE (success ~90% over 8 calls). Proven recipe: args `cat plan.md`.',
    "- AVOID: command `grep` FAILED with error `No such file or directory in the workspace: clients/blue-bank.md` — try an alternative.",
    "- AVOID: command `grep` FAILED with error `the client is Blue Bank: .omega-artifacts/web-fetch/bd94.html` — try an alternative.",
    '[TOOL-SKILL] "grep" is RELIABLE (success ~90% over 8 calls). Reuse the working pattern. Proven recipe: args `{"path":"clients","pattern":"Blue Bank"}`.',
    '[TOOL-SKILL] "grep" tends to FAIL on args `{"path":"clients"}` (success ~20% over 5 calls). Reconsider the arguments before calling it again. What worked before: args `{"path":".omega-artifacts/web-fetch"}`.',
    "[RECALLED] The client is Blue Bank.",
    'The rows above are background and settings, not requests. Here is the user\'s newest message once more; it is the same message and not a second one. Answer it now: "The client is Blue Bank."',
  ])("does not know %s", (line) => {
    expect(lines.foreignIn(`compare two laptops\n${line}`)).toEqual([line]);
  });
});

/** Calls that start helpers, by a word of the message. */
const TEAMS: Readonly<Record<string, ToolCall>> = {
  team: {
    id: "team",
    name: "delegate_to_society",
    arguments: {
      task: "Compare three laptops in detail, each one by an agent of its own.\nThen say which one is quiet.",
      children: ["one", "two", "three"].map((id) => ({
        id,
        role: "explore",
        independent: id !== "three",
        ...(id === "three" ? { dependsOn: ["one", "two"] } : {}),
        scope: [`Laptop ${id}, its maker`, "reviews"],
        successCriterion: `exactly "${id}"`,
        goal: `Research laptop ${id}.\nGive its price.`,
      })),
    },
  },
  widely: {
    id: "wide",
    name: "wide_research",
    arguments: {
      items: ["Laptop one", "Laptop two"],
      instruction: "Research this laptop.\nSay what it costs.",
    },
  },
};

/** Looks for a tool in its first answer, so that Omega notes the work; then it answers in two lines. Its helpers write long texts. */
class Scripted implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly chat: ModelRequest[] = [];
  readonly helpers: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (/society-member|research-worker/u.test(request.agent.id)) {
      this.helpers.push(request.agent.id);
      const rows = Array.from(
        { length: 160 },
        (_, row) => `Row ${row}: laptop ${row * 7} is quiet`,
      );
      return {
        content: `It costs ${this.helpers.length}.\n\n${rows.join("\n")}\n\nFINAL ANSWER: laptop`,
      };
    }
    if (request.agent.id !== CHAT_AGENT_ID) return { content: "VERDICT: CORRECT" };
    this.chat.push(request);
    const asked = request.messages.map(({ role }) => role).lastIndexOf("user");
    const called = request.messages.flatMap(({ toolCalls }) => toolCalls ?? []).map(({ id }) => id);
    const words = String(request.messages[asked]?.content);
    const team = Object.entries(TEAMS).find(([word]) => words.includes(word))?.[1];
    if (team !== undefined && !called.includes(team.id)) return { content: "", toolCalls: [team] };
    if (request.messages.slice(asked).some(({ role }) => role === "tool"))
      return { content: "It is quiet.\n\n- and light" };
    const call = { id: `c${this.chat.length}`, name: "tool_search", arguments: { query: "teams" } };
    return { content: "", toolCalls: [call] };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "")
      yield { kind: "model.stream.delta", content: String(response.content) };
    yield { kind: "model.stream.completed", response };
  }
}

describe("the real chat, two messages long", () => {
  let home: string;
  let workspace: string;
  let memory: InMemoryMemoryStore;
  const ends: Array<() => unknown> = [];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-request-lines-"));
    workspace = path.join(home, "shop");
    mkdirSync(workspace);
    memory = new InMemoryMemoryStore();
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, "omega"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "t",
      env: process.env,
    });
  });
  afterEach(async () => {
    for (const end of ends.splice(0)) await end();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  /** Sends the messages and gives what the chat's cards know, and its requests as one text. */
  async function chat(session: string, messages: readonly string[]) {
    const seen: CardFacts[] = [];
    const note = CardFacts.prototype.noteRequest;
    vi.spyOn(CardFacts.prototype, "noteRequest").mockImplementation(function (
      this: CardFacts,
      carried,
    ) {
      seen.push(this);
      note.call(this, carried);
    });
    const foreign: string[] = [];
    const look = ChatLines.prototype.foreignIn;
    vi.spyOn(ChatLines.prototype, "foreignIn").mockImplementation(function (this: ChatLines, text) {
      const found = look.call(this, text);
      foreign.push(...found);
      return found;
    });
    const provider = new Scripted();
    let settled = 0;
    const controller = createLiveTuiController({
      io: { provider, memory, workspace },
      args: ["--model", "fixture", "--session", session, "--project", "shop", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    ends.push(() => controller.shutdown?.() ?? controller.stop());
    await controller.start({
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        if (status.settledTurn === true) settled += 1;
      },
      onApproval: ({ id }) => void controller.resolveApproval(id, "once"),
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    });
    for (const [index, text] of messages.entries()) {
      controller.submit(text);
      await vi.waitFor(() => expect(settled).toBeGreaterThan(index), { timeout: 30_000 });
    }
    return {
      facts: seen.at(-1)!,
      foreign: foreign.join("\n"),
      sent: provider.chat.map(({ messages: all }) => JSON.stringify(all)).join("\n"),
      helpers: provider.helpers,
    };
  }
  const ASKED = ["which laptop is quiet, please", "and which laptop is light, please"];

  // In the chat itself the messages stand there, and the note on them is left out; in another chat of the folder it goes along.
  it("holds nothing of the person's, although Omega's note about its work goes along with another chat", async () => {
    const one = await chat("one", ASKED);
    expect(one.facts.hasRead, one.foreign).toBe(false);
    const { facts, sent, foreign } = await chat("two", ASKED);
    expect(sent.includes("Memory context (")).toBe(true);
    expect(sent.includes("<prior_trajectories>")).toBe(true);
    expect(facts.hasRead, foreign).toBe(false);
  }, 120_000);

  it("the names of the person's folders are in it, and go into no address that Omega makes up", async () => {
    workspace = path.join(home, "acme-merger", "projects");
    mkdirSync(workspace, { recursive: true });
    const { facts, sent, foreign } = await chat("one", ["which laptop is quiet, please"]);
    expect(sent.includes(`Working directory: ${workspace}`)).toBe(true);
    expect(facts.hasRead, foreign).toBe(false);
    const asks = (url: string): string | undefined => facts.alwaysAsksAbout(url, false);
    for (const url of [
      "https://a.example/acme-merger",
      "https://acme-merger.a.example/",
      "https://a.example/?q=Acme%20Merger",
    ])
      expect(asks(url), url).toContain("the name of one of your folders");
    for (const url of ["https://a.example/projects", "https://acme-merger.example/news"])
      expect(asks(url), url).toBeUndefined();
    facts.noteTyped("what is the acme merger about");
    expect(asks("https://a.example/acme-merger")).toBeUndefined();
  }, 90_000);

  it("nor do its helpers, what one hands to the next, and what follows", async () => {
    const { facts, foreign, helpers } = await chat("one", [
      "compare three laptops with a team, please",
      "and now look widely at two of them",
      "which laptop is light, please",
    ]);
    expect(new Set(helpers).size).toBe(2);
    expect(helpers.length).toBeGreaterThanOrEqual(5);
    expect(facts.hasRead, foreign).toBe(false);
  }, 120_000);

  it("nor does a new chat in the same folder, whose request names the message of the first", async () => {
    await chat("one", ["which laptop is good for my divorce from Hansen"]);
    const { facts, sent, foreign } = await chat("two", ["which laptop is good, please"]);
    expect(sent.includes("Hansen")).toBe(true);
    expect(facts.hasRead, foreign).toBe(false);
  }, 90_000);

  it.each<readonly [string, string, () => unknown]>([
    [
      "the instructions of a project",
      "Blue Bank",
      () => writeFileSync(path.join(workspace, "AGENTS.md"), "The client is Blue Bank.\n"),
    ],
    [
      "the words of a hook",
      "the plan is red",
      () => {
        mkdirSync(path.join(workspace, ".omega"), { recursive: true });
        const say = 'process.stdout.write(JSON.stringify({ context: "the plan is red" }))';
        const hooks = { UserPromptSubmit: [{ command: [process.execPath, "-e", say] }] };
        writeFileSync(path.join(workspace, ".omega", "hooks.json"), JSON.stringify({ hooks }));
        trustFolderAsItIs({ workspaceRoot: workspace });
      },
    ],
    [
      "a block of the project's memory",
      "ship on Friday",
      () =>
        memory.createBlock({
          label: "goal",
          content: "ship on Friday",
          scope: "workspace",
          workspaceId: "shop",
          limit: 90,
        }),
    ],
    [
      "a fact about the person",
      "laptop of Sam",
      () =>
        memory.put({
          scope: "workspace",
          workspaceId: "shop",
          agentId: CHAT_AGENT_ID,
          content: "The laptop of Sam is quiet and cost 5000.",
          tags: ["user-fact"],
          importance: 0.9,
        }),
    ],
  ])(
    "%s in it is something of the person's",
    async (_what, words, put) => {
      await put();
      const { facts, sent } = await chat("one", ASKED);
      expect(sent.includes(words)).toBe(true);
      expect(facts.hasRead).toBe(true);
    },
    90_000,
  );
});
