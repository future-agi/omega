import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { captureOutput, scriptedLines } from "./organism-acceptance-fixtures/io.js";

const isSummary = (request: ModelRequest): boolean =>
  request.messages.some(
    (m) =>
      m.role === "user" &&
      typeof m.content === "string" &&
      m.content.startsWith("Summarize the conversation"),
  );

/** Four long turns, then `last`; returns the summary requests and the last /compact receipt. */
async function longChat(honorsMaxOutputTokens: boolean, last: readonly string[]) {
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
  const receipt = out
    .text()
    .split("\n")
    .filter((line) => line.startsWith('{"compact":'))
    .map((line) => JSON.parse(line).compact)
    .at(-1);
  return { summaries, receipt, exit };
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
