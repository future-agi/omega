import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSpec, ModelToolSchema } from "@omega/core";
import { resolveConnectBackend } from "./backend.js";
import { OmegaConnectStore } from "./store.js";
import { RedactedSecret } from "./redacted-secret.js";
import type { ConnectVendor } from "./store.js";

/**
 * TUI-RR speed: the ChatGPT-account Codex endpoint is sent `parallel_tool_calls: true` on every
 * tool-bearing request (its registry `requestDefaults`). Measured 2026-09-24: all seven allowlisted
 * models answered 200 with it; on gpt-6-luna a three-file read came back as 3 calls with it true or
 * omitted and 1 call with it false — so the pin keeps the server's current default from changing
 * under Omega. Every other backend's request is byte-identical.
 */
const agent: AgentSpec = {
  id: "agent_codex_parallel_test",
  name: "Codex Parallel Test",
  instructions: "Answer.",
  model: "placeholder",
  sandbox: { mode: "none" }
};

const TOOLS: ModelToolSchema[] = [
  { name: "file_read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } }
];

let home: string;
let emptyCodexHome: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-codex-parallel-"));
  emptyCodexHome = mkdtempSync(path.join(tmpdir(), "omega-codex-parallel-empty-"));
});
afterEach(() => {
  for (const dir of [home, emptyCodexHome]) rmSync(dir, { recursive: true, force: true });
});

function recordingFetch(record: { body?: Record<string, unknown>; url?: string }): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    record.url = String(url);
    record.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (record.url.includes("/chat/completions")) {
      return Response.json({
        id: "x",
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
      });
    }
    if (record.body.stream === true) {
      return new Response(
        'data: {"type":"response.output_text.delta","delta":"ok"}\n\n' +
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } }
      );
    }
    return Response.json({ id: "r", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  }) as unknown as typeof fetch;
}

async function send(
  vendor: ConnectVendor,
  oauth: boolean,
  env: Record<string, string>,
  tools: ModelToolSchema[],
  model?: string
): Promise<{ readonly url: string; readonly body: Record<string, unknown> }> {
  const dir = mkdtempSync(path.join(home, `${vendor}-`));
  const store = new OmegaConnectStore({ dir, env: {} as NodeJS.ProcessEnv });
  if (oauth) {
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("oai-oauth-tok", "openai-oauth"),
      source: "login",
      meta: { chatgptAccountId: "acct_xyz" }
    });
  }
  const record: { body?: Record<string, unknown>; url?: string } = {};
  const result = await resolveConnectBackend({
    vendor,
    store,
    ...(model !== undefined ? { model } : {}),
    env: { CODEX_HOME: emptyCodexHome, ...env } as NodeJS.ProcessEnv,
    fetch: recordingFetch(record)
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  await result.provider.generate({
    agent: { ...agent, model: result.model },
    messages: [{ role: "user", content: "read a.js" }],
    tools,
    modalities: ["text"]
  });
  return { url: record.url ?? "", body: record.body ?? {} };
}

describe("parallel_tool_calls on the Codex backend", () => {
  it("is sent true on a tool-bearing request", async () => {
    const { url, body } = await send("openai", true, {}, TOOLS, "gpt-6-luna");
    expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(body.parallel_tool_calls).toBe(true);
    expect(body.tools).toHaveLength(1);
  });

  it("is not sent on a tool-free request (the skeptic, the metacognitive monitor)", async () => {
    const { body } = await send("openai", true, {}, [], "gpt-6-luna");
    expect("parallel_tool_calls" in body).toBe(false);
  });
});

describe("every other backend's tool-bearing request carries no parallel_tool_calls", () => {
  it("API-key OpenAI (public Responses API), even on a Codex-allowlisted model", async () => {
    const { url, body } = await send("openai", false, { OPENAI_API_KEY: "sk-test" }, TOOLS, "gpt-6-luna");
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(JSON.stringify(body)).not.toContain("parallel_tool_calls");
  });

  it("chat-completions (Groq)", async () => {
    const { url, body } = await send("groq", false, { GROQ_API_KEY: "gsk_test" }, TOOLS);
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(JSON.stringify(body)).not.toContain("parallel_tool_calls");
  });
});
