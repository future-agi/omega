import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { captureOutput, scriptedLines } from "./organism-acceptance-fixtures/io.js";
import { summaryOutputCap } from "./summary-output-cap.js";

const isSummary = (request: ModelRequest): boolean =>
  request.messages.some(
    (m) =>
      m.role === "user" &&
      typeof m.content === "string" &&
      m.content.startsWith("Summarize the conversation"),
  );

/** Four long turns, then `last`; returns the summary requests and the last /compact receipt. */
async function longChat(
  honorsMaxOutputTokens: boolean,
  last: readonly string[],
  summaryError?: string,
) {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-compact-no-cap-"));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  vi.stubEnv("OMEGA_HOME", workspace);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const summaries: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fixture-compact-cap",
    supports: ["text"],
    honorsMaxOutputTokens,
    limits: { inputTokens: { value: 64_000, source: "catalog" } },
    async generate(request) {
      // What a ChatGPT sign-in answers to any output cap.
      if (!honorsMaxOutputTokens && request.maxOutputTokens !== undefined)
        throw new Error("Unsupported parameter: max_output_tokens");
      if (isSummary(request)) {
        summaries.push(request);
        if (summaryError !== undefined) throw new Error(summaryError);
        return { content: "summary", usage: { inputTokens: 71, outputTokens: 3 } };
      }
      const text = request.messages.filter((m) => m.role === "user").at(-1)?.content;
      const long = ["one", "two", "three", "four"].includes(String(text));
      return {
        content: long ? "cobalt ".repeat(1000) : "ok",
        usage: { inputTokens: text === "pressure" ? 60_000 : 32, outputTokens: 2 },
      };
    },
  };
  const out = captureOutput();
  const exit = await chatCommand(
    ["--json", "--no-tui", "--model", provider.id, "--session", "no-cap"],
    {
      stdout: out.stdout,
      provider,
      workspace,
      env: { OMEGA_HOME: workspace },
      isTty: false,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: scriptedLines(["one", "two", "three", "four", "recent", ...last, "/exit"]),
    },
  );
  const lines = out.text().split("\n");
  const receipt = lines
    .filter((line) => line.startsWith('{"compact":'))
    .map((line) => JSON.parse(line).compact)
    .at(-1);
  return { summaries, receipt, exit, lines };
}

it.each([
  ["manual", ["/compact"]],
  ["automatic", ["pressure"]],
] as const)(
  "%s compaction works on a route that takes no output cap, and keeps its cap elsewhere",
  async (_name, last) => {
    const uncapped = await longChat(false, last);
    expect(uncapped.exit).toBe(0);
    expect(uncapped.receipt).toMatchObject({ status: "compacted" });
    expect(uncapped.summaries).toHaveLength(1);
    expect(uncapped.summaries[0]!.maxOutputTokens).toBeUndefined();

    const capped = await longChat(true, last);
    expect(capped.receipt).toMatchObject({ status: "compacted" });
    expect(capped.summaries[0]!.maxOutputTokens).toBe(4096);
  },
  60_000,
);

it("says why a typed /compact got no summary, and answers the next message", async () => {
  const full = "400 context_length_exceeded: sk-FAKE";
  const chat = await longChat(false, ["/compact", "after"], full);
  expect(chat.exit).toBe(0);
  expect(chat.receipt).toMatchObject({
    status: "refused",
    reason:
      "the chat is too long for the model to summarize in one request — /new starts a fresh chat",
  });
  expect(JSON.parse(chat.lines.at(-2)!)).toMatchObject({ input: "after", content: "ok" });
  expect(chat.lines.join("\n")).not.toContain("sk-FAKE");
}, 60_000);

it("leaves the cap out when any route in a chain takes none, and keeps it when none refuses", () => {
  const leg = (honorsMaxOutputTokens?: boolean): ModelProvider => ({
    id: "leg",
    supports: ["text"],
    ...(honorsMaxOutputTokens === undefined ? {} : { honorsMaxOutputTokens }),
    generate: async () => ({ content: "" }),
  });
  const chain = (...legs: ModelProvider[]): ModelProvider => ({
    ...leg(true),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => {
      legs.forEach(map);
      return legs[0]!;
    },
  });
  expect(summaryOutputCap(chain(leg(true), leg(false)), 4096)).toEqual({});
  expect(summaryOutputCap(chain(leg(true), chain(leg(), leg(false))), 4096)).toEqual({});
  expect(summaryOutputCap(chain(leg(true), leg()), 4096)).toEqual({ maxOutputTokens: 4096 });
  expect(summaryOutputCap(leg(), 4096)).toEqual({ maxOutputTokens: 4096 });
});
