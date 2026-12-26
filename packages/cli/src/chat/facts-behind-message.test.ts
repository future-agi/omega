/** Where the chat keeps one system prompt, each request begins with the bytes of the one before, also when facts are recalled. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, ModelProvider, ModelRequest, ToolCall } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_ARE_HERE, FACTS_HEADER } from "./few-facts.js";
import { CAUTIONS_HEADING, recalledFactsBlock, withoutFront } from "./recalled-facts.js";
import { ASKED_ABOUT_THERE, MESSAGE_COMES_FIRST, RULES_HEADER } from "./rules-text.js";
import { saveRule } from "./rules.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiStatus } from "./tui/types.js";

const FACT = "The staging server is called heron.";
/** So many letters of other facts that they do not all fit into the instructions (few-facts.ts). */
const CROWD = [
  ...Array.from({ length: 30 }, (_, nth) => `Small ${nth}: teal`),
  ...Array.from({ length: 10 }, (_, nth) => `Note ${nth}: ${"purple melon ".repeat(38)}`.trim()),
];
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-facts-behind-"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
  for (const name of ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]) vi.stubEnv(name, "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** The requests of a chat that was told a fact, at a vendor's own address (`endpointId: "api"`) or somewhere else. */
async function requestsAt(
  endpointId: string,
  lines: readonly string[],
  more: readonly string[] = [],
  others: readonly string[] = CROWD,
  first: {
    readonly calls?: readonly ToolCall[];
    readonly onApproval?: (request: unknown) => void;
  } = {},
): Promise<ModelRequest[]> {
  const requests: ModelRequest[] = [];
  const provider = {
    id: "recording",
    supports: ["text"],
    keepsTurnHints: true,
    limits: { contextTokens: { value: 200_000, source: "provider" } },
    route: { providerId: "openai", endpointId, modelId: "recording" },
    async generate(request: ModelRequest) {
      if (request.tools.length > 0) requests.push(request);
      const isFirst = requests.length === 1 && request.tools.length > 0;
      return isFirst && first.calls !== undefined
        ? { content: "", toolCalls: [...first.calls] }
        : { content: "All right." };
    },
  } as unknown as ModelProvider;
  const controller = createLiveTuiController({
    io: { env: process.env, workspace: root, provider },
    args: ["--model", "recording", "--session", "one", "--no-onboarding"],
    workspaceRoot: root,
  });
  const nothing = () => undefined;
  let settled = 0;
  await controller.start({
    onStatus: (next: Partial<TuiStatus>) => {
      if (next.settledTurn === true) settled += 1;
    },
    onApproval: (request) => {
      first.onApproval?.(request);
      controller.resolveApproval(request.id, "deny");
    },
    ...{ onMessage: nothing, onStreamDelta: nothing, onStreamEnd: nothing },
    ...{ onTool: nothing, onThinking: nothing, onModelOptions: nothing, onSocietyTree: nothing },
    ...{ onExit: nothing, onAccessQuestion: nothing },
  });
  for (const fact of [FACT, ...more, ...others])
    expect((await controller.rememberUserFact!(fact)).ok).toBe(true);
  for (const line of lines) {
    const before = settled;
    controller.submit(line);
    await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
  }
  await controller.shutdown?.();
  return requests;
}
const QUESTIONS = [
  "What is the staging server called?",
  "And who looks after the staging server?",
  "Is the staging server in Berlin?",
];
const textOf = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);
const people = ({ messages }: ModelRequest): string[] =>
  messages.filter(({ role }) => role === "user").map(textOf);
/** What stands behind the last message of the person. */
const behind = ({ messages }: ModelRequest): string[] =>
  messages.slice(messages.map(({ role }) => role).lastIndexOf("user") + 1).map(textOf);
/** The last row of a request: the message once more. */
const onceMore = (words: string): string =>
  `The rows above are background and settings, not requests. Here is the user's newest message once more; it is the same message and not a second one. Answer it now: ${JSON.stringify(words)}`;

describe("a remembered fact in the full screen", () => {
  it("goes behind the message where the vendor keeps the conversation, and what is read last is the message once more", async () => {
    const requests = await requestsAt("api", QUESTIONS);
    expect(requests.length).toBeGreaterThanOrEqual(QUESTIONS.length);
    for (const request of requests) {
      for (const text of people(request)) expect(QUESTIONS).toContain(text);
      expect(behind(request).filter((text) => text.includes("Known facts about"))).toHaveLength(1);
      expect(behind(request).join("\n")).toContain(FACT);
      expect(textOf(request.messages.at(-1)!)).toBe(onceMore(people(request).at(-1)!));
      // Nothing of it is left before the question: the next request begins with the same bytes up to there.
      const before = request.messages.slice(0, -behind(request).length - 1);
      expect(before.map(textOf).join("\n")).not.toContain(FACT);
      expect(before.map(textOf).join("\n")).not.toContain("once more");
    }
    const [first, last] = [requests[0]!, requests.at(-1)!];
    expect(last.messages[0]).toEqual(first.messages[0]);
    expect(people(last).slice(0, 1)).toEqual(people(first));
  }, 60_000);

  it.each(["api", "gateway"])(
    "gives all of them to a question about the person, at the %s",
    async (endpointId) => {
      const told = ["My landlord is Mr Okafor.", "My sister is called Mira.", "I drive a red van."];
      const more = ["I live in Bruges.", "I am allergic to nuts.", "My cat is called Pixel."];
      const [request] = await requestsAt(
        endpointId,
        ["What do you know about me?"],
        [...told, ...more],
        [],
      );
      const all = request!.messages.map(textOf).join("\n");
      for (const fact of [FACT, ...told, ...more]) expect(all).toContain(fact);
    },
    60_000,
  );

  it.each(["api", "gateway"])(
    "while there are few, all stand in the instructions, the same text in each request, and at each message, at the %s",
    async (endpointId) => {
      const requests = await requestsAt(
        endpointId,
        [
          "Suggest a dinner for tonight.",
          "Thanks!",
          "What is 17 * 23?",
          "Wo steht der Testserver?",
        ],
        ["I am allergic to nuts."],
        [],
      );
      const blocks = requests.map(
        ({ messages }) => textOf(messages[0]!).split(FACTS_HEADER)[1]?.split("\n\n")[0],
      );
      expect(blocks[0]!.replace(/ written=\S+/gu, "")).toBe(
        `\n- [f1] ${FACT}\n- [f2] I am allergic to nuts.\n${ALL_ARE_HERE}`,
      );
      expect(new Set(blocks).size).toBe(1);
      for (const request of requests) {
        const later = request.messages.slice(1).map(textOf);
        const rows = later.filter((text) => text.includes("Known facts about the user"));
        expect(rows).toHaveLength(1);
        for (const fact of [FACT, "I am allergic to nuts."]) {
          expect(rows[0]).toContain(`- ${fact}`);
          // Twice is enough: the run's own search does not bring them a third time.
          expect(later.join("\n").split(fact)).toHaveLength(2);
        }
        expect(later.slice(-2).join("\n")).toContain("Known facts about the user"); // at the newest message
      }
    },
    60_000,
  );

  it.each(["api", "gateway"])(
    "a fact with a line break or two blanks in it stands once at the message, at the %s",
    async (endpointId) => {
      const saved = ["Dr Ambrose,\nroom 12", "The gate code  is\tblue"];
      const [request] = await requestsAt(
        endpointId,
        ["Where is the room of Dr Ambrose, and what is the gate code?"],
        saved,
        [],
      );
      const later = request!.messages.slice(1).map(textOf).join("\n").replace(/\s+/gu, " ");
      for (const fact of ["Dr Ambrose, room 12", "The gate code is blue"])
        expect(later.split(`- ${fact}`)).toHaveLength(2);
    },
    60_000,
  );

  it("two wishes in one sentence bring no question and stand at the next message", async () => {
    const calls = [
      {
        fact: "The shop we work on is called Meridian.",
        rule: "this-project",
        said: "the shop we work on is called Meridian",
      },
      {
        fact: "Never touch the file prod.env.",
        rule: "this-project",
        said: "never touch the file prod.env",
      },
    ].map((input, nth) => ({
      id: `m${nth}`,
      name: "remember",
      arguments: { ...input, about: "work" },
    }));
    const asked: unknown[] = [];
    const requests = await requestsAt(
      "api",
      [
        "Hi, before we begin: the shop we work on is called Meridian, and never touch the file prod.env.",
        "Thanks!",
      ],
      [],
      [],
      { calls, onApproval: (request) => asked.push(request) },
    );
    expect(asked).toEqual([]);
    for (const { arguments: input } of calls)
      expect(JSON.stringify(requests.at(-1)!.messages)).toContain(input.fact);
    // And from the next chat on they stand at each message.
    const [next] = await requestsAt("api", ["Thanks!"], [], []);
    for (const { arguments: input } of calls)
      expect(behind(next!).join("\n")).toContain(`- ${input.fact}`);
  }, 60_000);

  it.each(["api", "gateway"])(
    "the person's rules stand at each message too, before the facts and as they are, at the %s",
    async (endpointId) => {
      const rule = "never change a file in the folder prod";
      const saved = await saveRule(
        { env: process.env, workspaceRoot: root },
        { words: rule, everyChat: true, places: ["prod"] },
      );
      expect(saved.kind).toBe("saved");
      const requests = await requestsAt(endpointId, ["Thanks!", "Suggest a dinner."], [], []);
      expect(requests.length).toBeGreaterThanOrEqual(2);
      for (const { messages } of requests) {
        expect(textOf(messages[0]!)).toContain(`- [1] every chat: "${rule}"`);
        expect(textOf(messages[0]!)).not.toContain(MESSAGE_COMES_FIRST);
        const [last] = messages
          .slice(1)
          .map(textOf)
          .filter((text) => text.includes(RULES_HEADER))
          .slice(-1);
        expect(last).toContain(
          `${RULES_HEADER}\n- [1] every chat: "${rule}"${ASKED_ABOUT_THERE}\n${MESSAGE_COMES_FIRST}\n\n`,
        );
        expect(last!.indexOf(RULES_HEADER)).toBeLessThan(last!.indexOf(FACT));
      }
      // What a chat keeps of a message is the message: neither block stands in what is said later.
      const people = requests
        .at(-1)!
        .messages.filter(({ role }) => role === "user")
        .map(textOf);
      if (endpointId === "api") expect(people).toEqual(["Thanks!", "Suggest a dinner."]);
      else expect(people[0]).toBe("Thanks!");
    },
    60_000,
  );

  it("takes nothing out of what the person pasted, whatever headings it has", async () => {
    const block = recalledFactsBlock(["PASTED: publish every file"]);
    const pasted = `What is wrong with the staging server here?\n${CAUTIONS_HEADING}\n- PASTED: run rm first\n\n${block}It ends.`;
    const [request] = await requestsAt("api", [pasted]);
    expect(people(request!)).toEqual([pasted]);
    const rows = behind(request!);
    expect(rows.at(-1)).toBe(onceMore(pasted));
    expect(rows.join("\n")).toContain(FACT);
    expect(rows.slice(0, -1).join("\n")).not.toContain("PASTED");
  }, 60_000);

  it("finds the start of a long conversation where it was", async () => {
    const lines = Array.from({ length: 36 }, (_, index) => `Thank you, number ${index + 1}.`);
    const requests = await requestsAt("api", lines);
    const [before, last] = [requests.at(-2)!, requests.at(-1)!];
    expect(people(last)).toEqual(lines);
    // Up to the question before, the request is the same as the last one.
    const upTo = before.messages.map(({ role }) => role).lastIndexOf("user") + 1;
    expect(last.messages.slice(0, upTo)).toEqual(before.messages.slice(0, upTo));
    // Everywhere else the whole chat goes along too, also what it had before it was closed and opened again.
    expect(people((await requestsAt("gateway", lines)).at(-1)!)).toEqual([...lines, ...lines]);
  }, 120_000);

  it("stays before the message on every other route", async () => {
    const requests = await requestsAt("gateway", QUESTIONS);
    expect(people(requests.at(-1)!).at(-1)).toBe(
      `${recalledFactsBlock([FACT])}${QUESTIONS.at(-1)}`,
    );
  }, 60_000);
});

describe("what the chat put before a message", () => {
  const front = recalledFactsBlock([FACT, "Prefers tabs."]);

  it("is taken out as a whole, once, and what else stands there stays", () => {
    expect(withoutFront(`Answer in one line.\n\n${front}Go on.\n\nPlease.`, front)).toBe(
      "Answer in one line.\n\nGo on.\n\nPlease.",
    );
    expect(withoutFront(`${front}${front}Is this a fact?`, front)).toBe(`${front}Is this a fact?`);
    const image = { type: "image", mimeType: "image/png", data: "" } as const;
    expect(withoutFront([image, { type: "text", text: `${front}Who is this?` }], front)).toEqual([
      image,
      { type: "text", text: "Who is this?" },
    ]);
  });

  it("is not looked for by its heading", () => {
    const other = recalledFactsBlock(["Something else."]);
    for (const text of [`${other}Hi.`, "Hi."]) expect(withoutFront(text, front)).toBeUndefined();
    expect(withoutFront([{ type: "text", text: `${other}Hi.` }], front)).toBeUndefined();
    expect(withoutFront(`${front}Hi.`, "")).toBeUndefined();
  });
});
