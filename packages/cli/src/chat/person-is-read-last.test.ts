/**
 * What the model reads last in a chat is the person's message, whatever Omega adds to a request: saved facts, rules, what was done
 * for earlier messages, a changed setting. A model answers what it reads last, so with text of Omega behind it a plain question can
 * get the answer to an older one. Where such text stands behind the message, to keep the vendor's cache, the message is said once
 * more behind that text. Behind a tool call the tool's result is last.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiStatus } from "./tui/types.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-read-last-"));
  await mkdir(path.join(root, "shop"));
  await writeFile(path.join(root, "shop", "notes.txt"), "The port of heron is 8443.\n");
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
  for (const name of ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]) vi.stubEnv(name, "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** The providers whose requests the chat puts together in different ways. */
const ROUTES = [
  ["OpenAI with a key", { providerId: "openai", endpointId: "api" }, true],
  ["Anthropic with a key", { providerId: "anthropic", endpointId: "api" }, true],
  ["the ChatGPT sign-in", { providerId: "openai", endpointId: "codex" }, true],
  ["a gateway", { providerId: "openai", endpointId: "gateway" }, false],
] as const;

/** More facts than fit into the instructions, so that some are looked up for a message. */
const CROWD = Array.from({ length: 10 }, (_, nth) =>
  `Note ${nth}: ${"purple melon ".repeat(38)}`.trim(),
);
const FACTS = ["The staging server is called heron.", "Mira looks after the staging server."];

const LOOK = "Look into notes.txt for the port of the staging server.";
/** The file that it asks for is not there. */
const MISSING = "Look into gone.txt too.";
const LINES = [
  "What is the staging server called?",
  LOOK,
  MISSING,
  "And who looks after the staging server?",
  "continue",
  "Is the staging server in Berlin?",
];

/**
 * What may stand behind, by its text. The first one stays there on purpose: it sends the model back into a file that has changed since.
 * The other two are known and not wanted: after a call that failed, the note about it stands behind that result, and on a route
 * without a cache the list of earlier steps behind every later message. Never a text out of memory.
 */
/** The message once more, behind Omega's rows; what stands in it is the person's own text as a JSON string. */
const ONCE_MORE = /^The rows above are background[^\n]* Answer it now: ("[^\n]*")$/u;
const FILE_TOOL = /^\[TOOL-SKILL\] /u;
const AFTER_A_FAILED_CALL = /^\[CURIOSITY\] /u;
const FAILED_STEPS = /^\[MEMORY CONTEXT — prior turns of this task\] [\s\S]*Tools: file_read:fail/u;

const textOf = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** The requests of one chat with the lines of a person, each with the line that it was made for. */
async function chatOn(
  route: { readonly providerId: string; readonly endpointId: string },
  keepsTurnHints: boolean,
  facts: readonly string[],
) {
  const requests: { readonly line: string; readonly messages: readonly Message[] }[] = [];
  let line = "";
  const provider = {
    id: "recording",
    supports: ["text"],
    ...(keepsTurnHints ? { keepsTurnHints: true } : {}),
    limits: { contextTokens: { value: 200_000, source: "provider" } },
    route: { ...route, modelId: "recording" },
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.tools.length === 0) return { content: "Noted." };
      requests.push({ line, messages: structuredClone(request.messages) });
      const isFirst = requests.filter((one) => one.line === line).length === 1;
      if ((line === LOOK || line === MISSING) && isFirst) {
        const file = line === LOOK ? "notes.txt" : "gone.txt";
        const call = { id: `read-${file}`, name: "file_read", arguments: { path: file } };
        return { content: "", toolCalls: [call] } as unknown as ModelResponse;
      }
      return { content: "All right." };
    },
  } as unknown as ModelProvider;
  const shop = path.join(root, "shop");
  const controller: ChatTuiController = createLiveTuiController({
    io: { env: process.env, workspace: shop, provider },
    args: ["--model", "recording", "--session", "one", "--no-onboarding"],
    workspaceRoot: shop,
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
  for (const next of LINES) {
    // A setting that changes in the middle of a chat is told to the model with the next message.
    if (next === "continue") controller.dispatchSlash?.("/mode plan");
    const before = settled;
    line = next;
    controller.submit(next);
    await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
  }
  await controller.shutdown?.();
  return requests;
}

describe.each(ROUTES)("a chat with %s", (_, route, keepsTurnHints) => {
  it.each([
    ["few saved facts", FACTS],
    ["more saved facts than fit", [...CROWD, ...FACTS]],
  ])(
    "has the person's message last in the first request for it, with %s",
    async (__, facts) => {
      const requests = await chatOn(route, keepsTurnHints, facts);
      /** Every request that ends with something else, with the beginning of what stands there. */
      const wrong: string[] = [];
      const without = (
        messages: readonly Message[],
        known: readonly RegExp[],
      ): readonly Message[] => {
        const at = messages.length - 1;
        return messages[at]!.role === "system" &&
          known.some((text) => text.test(textOf(messages[at]!)))
          ? messages.slice(0, at)
          : messages;
      };
      for (const line of LINES) {
        const [first, ...later] = requests.filter((one) => one.line === line);
        expect(first, line).toBeDefined();
        const isAfterFailure = !keepsTurnHints && LINES.indexOf(line) > LINES.indexOf(MISSING);
        const last = without(
          first!.messages,
          isAfterFailure ? [FILE_TOOL, FAILED_STEPS] : [FILE_TOOL],
        ).at(-1)!;
        // Where the vendor keeps the conversation the message is sent as it was typed; elsewhere facts can stand before it in its text.
        const again = last.role === "system" ? ONCE_MORE.exec(textOf(last))?.[1] : undefined;
        const words = again === undefined ? textOf(last) : (JSON.parse(again) as string);
        const isLast =
          (last.role === "user" || again !== undefined) &&
          (keepsTurnHints ? words === line : words.endsWith(line));
        if (!isLast)
          wrong.push(
            `first request for "${line}" ends with ${last.role}: ${textOf(last).slice(0, 300)}`,
          );
        // As it was typed it stands there too, once.
        const asTyped = first!.messages.filter(
          (message) => message.role === "user" && textOf(message).endsWith(line),
        );
        expect(asTyped, line).toHaveLength(1);
        for (const { messages } of later) {
          const end = without(
            messages,
            line === MISSING ? [FILE_TOOL, AFTER_A_FAILED_CALL] : [FILE_TOOL],
          ).at(-1)!;
          if (end.role !== "tool")
            wrong.push(
              `a later request for "${line}" ends with ${end.role}: ${textOf(end).slice(0, 300)}`,
            );
        }
      }
      expect(wrong).toEqual([]);
      for (const line of [LOOK, MISSING])
        expect(requests.filter((one) => one.line === line).length, line).toBeGreaterThan(1);
    },
    120_000,
  );
});
