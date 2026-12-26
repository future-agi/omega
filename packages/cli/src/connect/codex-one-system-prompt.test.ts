import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentSpec,
  type Message,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { ChatTurnPrompts, keepsOneSystemPrompt } from "../chat/stable-prompt.js";
import { resolveConnectBackend } from "./backend.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";

type Item = Readonly<Record<string, unknown>>;
type Body = Readonly<Record<string, unknown>> & {
  readonly instructions: string;
  readonly input: readonly Item[];
};
interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Body;
}

const homes: string[] = [];
afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

const look = defineTool({
  name: "look",
  description: "Looks at something.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    return { ok: true, value: "seen" };
  },
});

/** Two chat turns of two requests each on the ChatGPT sign-in, with one kept system prompt or one for each turn. */
async function chat(keep: boolean): Promise<Sent[]> {
  const home = mkdtempSync(path.join(tmpdir(), "omega-codex-prompt-"));
  homes.push(home);
  const store = new OmegaConnectStore({ dir: home, env: {} });
  await store.setCredential({
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret("made-up-token", "openai-oauth"),
    source: "login",
    meta: { chatgptAccountId: "made-up-account" },
  });
  const sent: Sent[] = [];
  const answer = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    sent.push({ url: String(url), headers, body });
    const item =
      sent.length % 2 === 1
        ? {
            type: "function_call",
            id: "fc_1",
            call_id: `call_${sent.length}`,
            name: "look",
            arguments: "{}",
          }
        : { type: "message", content: [{ type: "output_text", text: "Done." }] };
    const events = [
      ...(item.type === "message" ? [{ type: "response.output_text.delta", delta: "Done." }] : []),
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: { output: [item], usage: { input_tokens: 1, output_tokens: 1 } },
      },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  const resolved = await resolveConnectBackend({
    vendor: "openai",
    model: "gpt-6-luna",
    store,
    env: { HOME: home, OMEGA_HOME: home, CODEX_HOME: home },
    fetch: answer,
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  const { provider } = resolved;
  expect(resolved.authMode).toBe("oauth");
  expect(keepsOneSystemPrompt(provider, {})).toBe(true);
  const tools = new ToolRegistry();
  tools.register(look);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    compactTurnHints: true,
  });
  const prompts = new ChatTurnPrompts();
  const history: Message[] = [];
  for (const [turn, note] of ["Earlier work: one.", "Earlier work: two."].entries()) {
    const spec: AgentSpec = {
      id: "a",
      name: "A",
      instructions: "Answer.",
      model: provider.id,
      tools: ["look"],
    };
    const next = prompts.next({ spec, note, keep, historyLength: history.length });
    const out = await runtime.run(
      next.spec,
      { input: `Question ${turn}?`, history: [...history] },
      next.run as object,
    );
    history.push(
      { role: "user", content: `Question ${turn}?` },
      { role: "assistant", content: out.content as string },
    );
  }
  expect(sent).toHaveLength(4);
  return sent;
}

/** Each field with the type of its value. */
const fields = (item: Item): Record<string, string> =>
  Object.fromEntries(Object.entries(item).map(([key, value]) => [key, typeof value]));

describe("the ChatGPT sign-in with one system prompt for the chat", () => {
  it("sends the fields it sent before, and changes only the text", async () => {
    const [before, after] = [await chat(false), await chat(true)];
    for (const [index, request] of after.entries()) {
      const earlier = before[index]!;
      expect(request.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(request.url).toBe(earlier.url);
      expect(request.headers).toEqual(earlier.headers);
      const { instructions: _now, input, ...rest } = request.body;
      const { instructions: _earlier, input: _input, ...earlierRest } = earlier.body;
      // The cache key is random for each run of a runtime without a session.
      expect({ ...rest, prompt_cache_key: undefined }).toEqual({
        ...earlierRest,
        prompt_cache_key: undefined,
      });
      expect(fields(request.body)).toEqual(fields(earlier.body));
      expect(rest).toMatchObject({ store: false, stream: true });
      // The turn's text and the message once more are two more developer entries, the kind the runtime's own hints have on this route.
      const [notes, others] = [
        input.filter((item) => item["role"] === "developer"),
        input.filter((item) => item["role"] !== "developer"),
      ];
      expect(others).toEqual(earlier.body.input);
      expect(notes.map(fields)).toEqual([
        { role: "string", content: "string" },
        { role: "string", content: "string" },
      ]);
    }
  });

  it("keeps the instructions the same from turn to turn, and a turn's requests one behind the other", async () => {
    const before = await chat(false);
    expect(before[2]!.body.instructions).not.toBe(before[0]!.body.instructions);
    const after = await chat(true);
    for (const request of after) {
      expect(request.body.instructions).toBe(after[0]!.body.instructions);
    }
    expect(after[0]!.body.instructions).not.toContain("Earlier work");
    for (const at of [0, 2]) {
      const first = after[at]!.body.input;
      expect(after[at + 1]!.body.input.slice(0, first.length)).toEqual(first);
    }
    expect(after[2]!.body.input.slice(-2)).toEqual([
      { role: "developer", content: "Earlier work: two." },
      { role: "developer", content: expect.stringMatching(/Answer it now: "Question \d\?"$/u) },
    ]);
    expect(JSON.stringify(after[2]!.body)).not.toContain("Earlier work: one.");
  });
});
