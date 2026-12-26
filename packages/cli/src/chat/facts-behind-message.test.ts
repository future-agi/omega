/** Where the chat keeps one system prompt, each request begins with the bytes of the one before, also when facts are recalled. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, ModelProvider, ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAUTIONS_HEADING, recalledFactsBlock, withoutFront } from "./recalled-facts.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiStatus } from "./tui/types.js";

const FACT = "The staging server is called heron.";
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
      return { content: "All right." };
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
    ...{ onApproval: nothing, onMessage: nothing, onStreamDelta: nothing, onStreamEnd: nothing },
    ...{ onTool: nothing, onThinking: nothing, onModelOptions: nothing, onSocietyTree: nothing },
    ...{ onExit: nothing, onAccessQuestion: nothing },
  });
  for (const fact of [FACT, ...more])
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
      );
      const all = request!.messages.map(textOf).join("\n");
      for (const fact of [FACT, ...told, ...more]) expect(all).toContain(fact);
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
