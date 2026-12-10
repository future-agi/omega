import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { runAgent } from "./framework.js";
import { LocalSandbox } from "./sandbox.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * The built-in toolkit with the outside world real. The docs examples run these tools in a real
 * `LocalSandbox` (real files, real `bash`) with recorded model replies; this file adds the two
 * things they cannot: a real network fetch through `fetch_url` (real `curl`), and a real model
 * choosing the tools.
 *
 *   OMEGA_LIVE_WEB=1 pnpm --filter @omega/core exec vitest run src/agent-toolkit.live.test.ts
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... \
 *     pnpm --filter @omega/core exec vitest run src/agent-toolkit.live.test.ts
 *
 * The fetch suite skips by name without its flag. The model suite runs on every vendor of the live
 * matrix this machine can reach (each skipped one says why), at most 8 calls each.
 */

const workspaces: string[] = [];
function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-toolkit-live-"));
  workspaces.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true });
});

/** One scripted turn that calls `fetch_url`, then an answer: the model is fixed, the fetch is real. */
function callsFetchUrl(): ModelProvider {
  let turn = 0;
  return {
    id: "calls-fetch-url",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      turn += 1;
      if (turn === 1) return { content: "", toolCalls: [{ id: "f1", name: "fetch_url", arguments: { url: "https://example.com/" } }] };
      return { content: "done" };
    }
  };
}

describe.skipIf(process.env.OMEGA_LIVE_WEB !== "1")("fetch_url through real curl (real public page)", () => {
  it("fetches https://example.com/ in the sandbox and returns its body", async () => {
    const { tools } = createFullAccessAgentToolkit();
    const model = callsFetchUrl();
    const result = await runAgent(
      { name: "Fetcher", instructions: "Fetch.", model: model.id, tools },
      "Fetch example.com",
      { providers: [model], sandboxFactory: () => new LocalSandbox({ mode: "local", root: workspace() }) }
    );
    const call = result.toolResults[0]!;
    expect(call.name).toBe("fetch_url");
    expect(call.ok).toBe(true);
    expect(JSON.stringify(call.content)).toMatch(/Example Domain/);
  }, 60_000);
});

const matrix = await probeLiveModelMatrix({ requireOptIn: true, maxCalls: 8, models: { ollama: process.env.OMEGA_LIVE_MODEL_OLLAMA ?? "qwen2.5:3b" } }) // a 0.5b model cannot drive a tool turn;
console.info(`[agent-toolkit.live] ${liveMatrixSummary(matrix)}`);

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(`the toolkit driven by a real model: ${vendor.title}`, () => {
    it("writes a file, runs a command on it, and answers from the command's output", { timeout: 240_000 }, async () => {
      const provider = vendor.createModel({ maxCalls: 8 });
      const root = workspace();
      // Groq's free tier caps input tokens per minute, so it gets the two tools the scenario needs.
      const all = createFullAccessAgentToolkit().tools;
      const tools = vendor.vendor === "groq" ? all.filter((t) => t.name === "file_write" || t.name === "terminal_exec") : all;
      const result = await runAgent(
        {
          name: "Workspace helper",
          instructions: "Use the tools. Answer in one sentence.",
          model: provider.id,
          tools
        },
        "Create notes.txt with ONE file_write call whose content is the three lines alpha, beta, gamma, each followed by a newline character (so the file ends with a newline). Only after that call has returned, in a separate step, run `wc -l notes.txt` with terminal_exec and tell me the number it printed.",
        { providers: [provider], sandboxFactory: () => new LocalSandbox({ mode: "local", root }), maxTurns: 6 }
      );
      const written = readFileSync(path.join(root, "notes.txt"), "utf8");
      expect(written.trim().split("\n")).toEqual(["alpha", "beta", "gamma"]);
      const names = result.toolResults.map((r) => r.name);
      expect(names).toContain("file_write");
      // The toolkit's two command tools run the same sandboxed shell; a model may retry with `shell` after a refused call.
      const COMMAND_TOOLS = new Set(["terminal_exec", "shell"]);
      expect(names.some((name) => COMMAND_TOOLS.has(name))).toBe(true);
      // `wc -l` counts newline characters, so the oracle is the file as written: 3 when the model ended it with a
      // newline as asked, 2 when it did not (the content check above is the model's part). A retry after a
      // model-side mistake is allowed, so some terminal_exec must have succeeded; the answer must state its number.
      const expected = String(written.split("\n").length - 1);
      const execs = result.toolResults.filter((r) => COMMAND_TOOLS.has(r.name) && r.ok);
      const printed = execs.map((r) => /^(\d+)\b/.exec(String((r.content as { stdout?: string }).stdout ?? "").trim())?.[1]).find((n) => n === expected);
      expect(printed, `no successful command printed the file's line count ${expected}: ${JSON.stringify(result.toolResults.map((r) => [r.name, r.ok, r.error ?? JSON.stringify(r.content).slice(0, 160)]))}`).toBe(expected);
      const word = expected === "3" ? "three" : "two";
      expect(String(result.content), "the answer must state the number the command printed").toMatch(new RegExp(`\\b(${expected}|${word})\\b`, "i"));
      // Omega must not refuse a call the schema accepts.
      expect(result.toolResults.filter((r) => !r.ok && /not allowed|denied|refused|approval/i.test(r.error ?? ""))).toEqual([]);
      console.info(`[agent-toolkit.live] ${vendor.vendor}: ${names.join(", ")}`);
    });
  });
}
