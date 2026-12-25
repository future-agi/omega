import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type Message, type ModelRequest } from "./index.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";

// Only synthetic secrets and injected fetch; never collect the host's credential environment.
let savedEnvironment: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnvironment = process.env;
  process.env = Object.create(null) as NodeJS.ProcessEnv;
  resetKnownSecretValuesSourcesForTests();
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
  process.env = savedEnvironment;
});

const REPLY = {
  id: "msg_reminder", type: "message", role: "assistant", model: "claude-sonnet-5",
  content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 2 }
};
const STREAM_FRAMES = [
  { type: "message_start", message: { ...REPLY, content: [], stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" }
];

type Mode = "generate" | "stream";
type Placement = "appended" | "standalone";
const HINT = "Keep the answer brief.";
const hint = (): Message => ({ role: "system", content: HINT, metadata: { omegaTurnHint: true } });

function request(placement: Placement): ModelRequest {
  return {
    agent: { id: "reminder-agent", name: "Reminder agent", instructions: "test", model: "reminder-provider" },
    messages: [
      { role: "system", content: "Stable instructions." },
      { role: "user", content: "Start." },
      { role: "assistant", content: "Ready." },
      ...(placement === "appended" ? [{ role: "user", content: "Continue." } as Message] : []),
      hint()
    ],
    tools: [], modalities: ["text"]
  };
}

async function capture(input: ModelRequest, mode: Mode, promptCaching?: boolean) {
  const serialized: string[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "reminder-provider", model: "claude-sonnet-5", promptCaching,
    baseUrl: "https://provider.example.invalid", authMode: "apiKey", token: () => "synthetic-auth-placeholder",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const raw = String(init?.body);
      serialized.push(raw);
      return JSON.parse(raw).stream
        ? new Response(STREAM_FRAMES.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
          status: 200, headers: { "content-type": "text/event-stream" }
        })
        : new Response(JSON.stringify(REPLY), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch
  });
  const original = structuredClone(input);
  if (mode === "generate") {
    expect((await provider.generate(input)).content).toBe("ok");
  } else {
    const events = [];
    for await (const event of provider.stream(input)) events.push(event);
    expect(events.at(-1)).toMatchObject({ kind: "model.stream.completed", response: { content: "ok" } });
  }
  expect(input).toEqual(original);
  expect(serialized).toHaveLength(1);
  return { raw: serialized[0]!, body: JSON.parse(serialized[0]!) };
}

// Literal pre-fix wire fixtures: pin bytes, including key order, without regenerating expectations through the provider.
// While caching, every plain-text message goes as one text block, so its shape never changes across turns.
const BASELINE = {
  appended: '{"model":"claude-sonnet-5","max_tokens":32000,"messages":[{"role":"user","content":[{"type":"text","text":"Start."}]},{"role":"assistant","content":[{"type":"text","text":"Ready."}]},{"role":"user","content":[{"type":"text","text":"Continue.","cache_control":{"type":"ephemeral"}},{"type":"text","text":"<system-reminder>\\nKeep the answer brief.\\n</system-reminder>"}]}],"system":[{"type":"text","text":"Stable instructions.","cache_control":{"type":"ephemeral"}}]}',
  standalone: '{"model":"claude-sonnet-5","max_tokens":32000,"messages":[{"role":"user","content":[{"type":"text","text":"Start."}]},{"role":"assistant","content":[{"type":"text","text":"Ready.","cache_control":{"type":"ephemeral"}}]},{"role":"user","content":[{"type":"text","text":"<system-reminder>\\nKeep the answer brief.\\n</system-reminder>"}]}],"system":[{"type":"text","text":"Stable instructions.","cache_control":{"type":"ephemeral"}}]}'
};

describe.each(["generate", "stream"] as const)("Anthropic reminder breakpoint identity in %s", (mode) => {
  describe.each(["appended", "standalone"] as const)("%s reminder", (placement) => {
    it("skips a generated reminder whose opening wrapper is masked", async () => {
      const spelling = "<system-reminder>\n";
      registerKnownSecretValuesSource(() => [spelling]);
      const { body, raw } = await capture(request(placement), mode);
      const reminder = body.messages.at(-1).content.at(-1);
      expect(reminder.text).toBe(`[redacted]${HINT}\n</system-reminder>`);
      expect(raw).not.toContain(JSON.stringify(spelling).slice(1, -1));
      expect(reminder).not.toHaveProperty("cache_control");
      const previous = placement === "appended" ? body.messages.at(-1).content.at(-2) : body.messages.at(-2).content.at(-1);
      expect(previous.cache_control).toEqual({ type: "ephemeral" });
      expect(Object.keys(reminder).sort()).toEqual(["text", "type"]);
    });

    it("skips a generated reminder withheld by an incomplete masking snapshot", async () => {
      registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
      const { body } = await capture(request(placement), mode);
      const reminder = body.messages.at(-1).content.at(-1);
      expect(reminder.text).toBe("[redacted]");
      expect(reminder).not.toHaveProperty("cache_control");
      const previous = placement === "appended" ? body.messages.at(-1).content.at(-2) : body.messages.at(-2).content.at(-1);
      expect(previous.cache_control).toEqual({ type: "ephemeral" });
      expect(Object.keys(reminder).sort()).toEqual(["text", "type"]);
    });

    it("preserves the unmasked request bytes", async () => {
      const { raw } = await capture(request(placement), mode);
      const baseline = BASELINE[placement];
      expect(raw).toBe(mode === "stream" ? `${baseline.slice(0, -1)},"stream":true}` : baseline);
    });

    it("retains promptCaching false without markers or fallback reminders", async () => {
      registerKnownSecretValuesSource(() => ["<system-reminder>\n"]);
      const { raw, body } = await capture(request(placement), mode, false);
      expect(raw).not.toContain("cache_control");
      expect(body.system).toEqual([{ type: "text", text: `Stable instructions.\n\n${HINT}` }]);
      expect(body.messages.at(-1).content).toBe(placement === "appended" ? "Continue." : "Ready.");
    });
  });

  it("caches real user wrapper-prefix text rather than treating it as a generated hint", async () => {
    const input = request("appended");
    const text = "<system-reminder>\nThis is user-authored text.";
    const messages: Message[] = [...input.messages.slice(0, -2), { role: "user", content: [{ type: "text", text }] }, hint()];
    const { body } = await capture({ ...input, messages }, mode);
    expect(body.messages.at(-1).content).toEqual([
      { type: "text", text, cache_control: { type: "ephemeral" } },
      { type: "text", text: `<system-reminder>\n${HINT}\n</system-reminder>` }
    ]);
  });
});
