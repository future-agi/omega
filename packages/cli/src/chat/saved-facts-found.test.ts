/** What the person had saved goes along as often where the vendor keeps the conversation as elsewhere, whole, and never as a message of before. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, ModelProvider, ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiStatus } from "./tui/types.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-saved-facts-"));
  for (const name of ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]) vi.stubEnv(name, "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const textOf = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);
const people = ({ messages }: ModelRequest): string[] =>
  messages.filter(({ role }) => role === "user").map(textOf);

interface Chat {
  /** Facts saved with `/remember` before the first message. */
  readonly facts?: readonly string[];
  readonly session?: string;
  /** Its own home, so that nothing of another chat is known. */
  readonly home?: string;
}

/** The first request for each line of a chat, at a vendor's own address (`api`) or at a gateway. */
async function requestsAt(
  endpointId: string,
  lines: readonly string[],
  { facts = [], session = "one", home = "home" }: Chat = {},
): Promise<ModelRequest[]> {
  for (const [name, folder] of [["HOME"], ["OMEGA_HOME", "omega"], ["OMEGA_BRAIN_DIR", "brain"]])
    vi.stubEnv(name!, path.join(root, home, folder ?? ""));
  const requests: ModelRequest[] = [];
  const provider = {
    id: "recording",
    supports: ["text"],
    keepsTurnHints: true,
    limits: { contextTokens: { value: 200_000, source: "provider" } },
    route: { providerId: "openai", endpointId, modelId: "recording" },
    async generate(request: ModelRequest) {
      const isFirst = request.messages.every(({ role }) => role !== "tool");
      if (request.tools.length > 0 && isFirst) requests.push(request);
      const fact = /Keep in mind: (.*)$/su.exec(people(request).at(-1) ?? "")?.[1];
      const toolCalls = [{ id: "keep", name: "remember", arguments: { fact } }];
      return fact !== undefined && isFirst ? { content: "", toolCalls } : { content: "All right." };
    },
  } as unknown as ModelProvider;
  const controller = createLiveTuiController({
    io: { env: process.env, workspace: path.join(root, home), provider },
    args: [
      ...["--model", "recording", "--session", session, "--no-onboarding"],
      "--dangerously-allow-all-tools",
    ],
    workspaceRoot: path.join(root, home),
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
  for (const fact of facts) expect((await controller.rememberUserFact!(fact)).ok).toBe(true);
  for (const line of lines) {
    const before = settled;
    controller.submit(line);
    await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
  }
  await controller.shutdown?.();
  return requests;
}

const WISHES = [
  "Always answer me in German.",
  "My name is Mara.",
  "I am allergic to nuts.",
  "The staging server is called heron.",
  "Never use emojis when you write to me.",
  "Prices are always in euros without cents.",
];
/** More than fits into the instructions, so that a message brings some along by a search. */
const SHELVES = Array.from({ length: 24 }, (_, n) =>
  `Shelf ${n + 1} of the archive holds the ${["maps", "deeds", "plans"][n % 3]} of 19${n + 10}. ${"They stay there until the roof is dry again. ".repeat(4)}`.trim(),
);
const QUESTIONS = [
  "Which files are in this folder?",
  "Explain in two sentences what a mutex is",
  "Write a short mail to a supplier about a late parcel",
  "What is 17 times 23?",
  "Suggest a dinner for tonight",
  "How long does a flight from Berlin to Oslo take?",
  "Is the build green?",
];

describe("what the person had saved", () => {
  it("is found for a message at a vendor's own address whenever a gateway gets it", async () => {
    const facts = [...SHELVES, ...WISHES];
    const found = async (endpointId: string): Promise<string[][]> =>
      (await requestsAt(endpointId, QUESTIONS, { facts, home: endpointId })).map((request) => {
        const all = request.messages.map(textOf).join("\n");
        return facts.filter((fact) => all.includes(fact));
      });
    const [there, elsewhere] = [await found("api"), await found("gateway")];
    expect(there).toHaveLength(QUESTIONS.length);
    for (const [index, facts] of elsewhere.entries())
      expect(there[index], QUESTIONS[index]).toEqual(expect.arrayContaining(facts));
    // It is a true comparison: elsewhere more come along than the few that share a word with the message.
    expect(Math.max(...elsewhere.map((facts) => facts.length))).toBeGreaterThan(5);
  }, 120_000);

  it.each(["/remember", "the remember tool"])(
    "goes along whole and as it was saved with %s, and not as a message of before",
    async (way) => {
      // Of 3,000 letters each, with what counts at the end: together more than fits into the instructions.
      const about = (what: string): string =>
        `The ${what} server ${"has a long history and ".repeat(130)}always answer me in German.`;
      const [wish, other] = [about("staging"), about("second staging")];
      const isTyped = way === "/remember";
      const facts = isTyped ? [other, wish] : [other];
      await requestsAt("api", isTyped ? ["Hello there"] : [`Keep in mind: ${wish}`], { facts });
      const asked = "What do you know about the staging server?";
      const [request] = await requestsAt("api", [asked], { session: "two" });
      const lines = request!.messages.flatMap((message) => textOf(message).split("\n"));
      const isSaved = (line: string): boolean =>
        line.includes("staging server has a long") && !line.includes("Keep in mind");
      const saved = lines.filter(isSaved);
      for (const fact of [wish, other])
        expect(saved.filter((line) => line.includes(fact)).length).toBeGreaterThan(0);
      for (const line of saved) {
        expect([wish, other].some((fact) => line.includes(fact))).toBe(true);
        expect(line).not.toContain("Said earlier");
      }
    },
    120_000,
  );
});
