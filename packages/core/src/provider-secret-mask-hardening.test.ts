import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider, messageToText } from "./models.js"; import { CohereChatProvider } from "./cohere-chat.js";
import { ownField } from "./own-fields.js";
import {
  knownSecretValuesNow,
  maskKnownCredentialValues,
  maskKnownSecretSpellings,
  maskKnownSecretSpellingsInJson,
  maskModelRequestSecrets, maskModelRequestForProvider, composeProviderText, providerMessageText,
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
  secretValueSpellings,
  secretValueSpellingsOf,
  type KnownSecretValuesSource
} from "./provider-secret-mask.js";
import type { ContentPart, JsonValue, Message, ModelProvider, ModelRequest } from "./types.js"; import { projectModelRequestForProviderToolResultMedia, toolResultMessageToSafeText } from "./model-provider-media.js"; import { bedrockConverseBody, bedrockModelTraits } from "./bedrock-converse.js";

// Synthetic fixtures only. Do not inspect the host's environment or open a credential store.
const marker = "[redacted]";
const omitted = ["synthetic", "omitted", "credential"].join("-");
const held = ["synthetic", "held", "credential"].join("-");
const incompleteError = "Credential values are incomplete.";
const withheldError = "Credential masking withheld protected content.";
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

function request(messages: Message[]): ModelRequest {
  return { agent: { id: "fixture-agent", name: "fixture-agent", instructions: "", model: "fixture-model" }, messages, tools: [], modalities: ["text"] };
}
function protectedRequest(text: string): ModelRequest {
  return request([
    { role: "system", content: text },
    { role: "developer", content: text },
    { role: "assistant", content: "", toolCalls: [{ id: "fixture-call", name: "fixture-tool", arguments: {} }] },
    { role: "tool", toolCallId: "fixture-call", name: "fixture-tool", content: text }
  ]);
}
function fixedRefusal(action: () => unknown, expected: string): boolean {
  try { action(); return false; } catch (error) {
    return error instanceof Error && ownField(error, "message") === expected;
  }
}
function captureProvider(): { provider: ChatCompletionsCompatibleProvider; body: () => string; calls: () => number } {
  let body = "";
  let calls = 0;
  const provider = new ChatCompletionsCompatibleProvider({
    id: "fixture-provider", model: "fixture-model", baseUrl: "https://provider.example.invalid/v1",
    apiKey: "synthetic-auth-placeholder",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const incoming = init === undefined ? undefined : ownField(init, "body");
      body = typeof incoming === "string" ? incoming : "";
      calls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch
  });
  return { provider, body: () => body, calls: () => calls };
}
function restoreProperty(target: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) Reflect.deleteProperty(target, key);
  else Object.defineProperty(target, key, descriptor);
}

// Every assertion is boolean with a fixed message: failure output never prints a credential-bearing value.
describe("provider mask hardening", () => {
  it.each([0, 512])("S1 incomplete source count %i withholds protected provider content", async (count) => {
    const values = Array.from({ length: count }, (_, index) => `synthetic-held-value-${index}`);
    const original = protectedRequest(`quoted omitted value: '${omitted}'`);
    expect(JSON.stringify(original).includes(omitted), "fixture must expose the omitted spelling before masking").toBe(true);
    registerKnownSecretValuesSource(() => ({ values, complete: false }));
    expect(fixedRefusal(() => knownSecretValuesNow({}), incompleteError), "values-only collection must propagate incompleteness").toBe(true);
    expect(maskKnownCredentialValues(`quoted '${omitted}'`) === marker, "standalone masking must withhold the whole string").toBe(true);
    const masked = maskModelRequestSecrets(original);
    const protectedMessages = masked.messages.filter((message) => message.role !== "assistant");
    expect(protectedMessages.every((message) => message.content === marker), "every protected role must be withheld wholesale").toBe(true);
    const capture = captureProvider();
    await capture.provider.generate(original);
    expect(capture.calls() === 1 && capture.body().length > 0, "the injected provider sink must receive a payload").toBe(true);
    expect(!capture.body().includes(omitted) && capture.body().includes(marker), "the omitted spelling must not reach provider JSON").toBe(true);
  }, 5000);

  it("S1 incomplete source withholds event and descriptor content without changing caller-owned messages", () => {
    registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
    const original = request([
      { role: "system", content: [{ type: "event", name: omitted, payload: { text: omitted, number: 42 } }, { type: "file", filename: omitted, mimeType: omitted, url: omitted }] },
      { role: "user", content: "caller-owned text" },
      { role: "assistant", content: "caller-owned reply" }
    ]);
    const masked = maskModelRequestSecrets(original);
    expect(masked.messages[0]!.content === marker, "structured protected content must become one fixed marker").toBe(true);
    expect(masked.messages[1] === original.messages[1] && masked.messages[2] === original.messages[2], "unprotected messages must retain identity").toBe(true);
  });

  it("S2 throwing source cannot be silently skipped or echo its exception", async () => {
    registerKnownSecretValuesSource(() => [held]);
    registerKnownSecretValuesSource(() => { throw new Error(omitted); });
    expect(fixedRefusal(() => knownSecretValuesNow({}), incompleteError), "source failure must reach values-only callers as a fixed refusal").toBe(true);
    expect(maskKnownCredentialValues(`quoted '${omitted}'`) === marker, "a throwing source must withhold standalone text").toBe(true);
    const capture = captureProvider();
    await capture.provider.generate(protectedRequest(`quoted '${omitted}' and '${held}'`));
    expect(capture.calls() === 1 && !capture.body().includes(omitted) && !capture.body().includes(held) && capture.body().includes(marker), "a throwing source must not leak to the injected provider sink").toBe(true);
  }, 5000);

  it("S3 replacement synthesis counterexample refuses before provider egress", async () => {
    const constructed = ["scope", marker, "tail"].join("");
    const replaced = ["Known", "Token", "12345678"].join("");
    const text = `scope${replaced}tail`;
    expect(text.replace(replaced, marker) === constructed, "fixture must demonstrate replacement synthesis").toBe(true);
    const spellings = secretValueSpellings([constructed, replaced]);
    expect(fixedRefusal(() => maskKnownSecretSpellings(text, spellings), withheldError), "a placeholder collision must refuse rather than synthesize a spelling").toBe(true);
    registerKnownSecretValuesSource(() => [constructed, replaced]);
    const capture = captureProvider();
    let refused = false;
    try { await capture.provider.generate(protectedRequest(text)); } catch (error) {
      refused = error instanceof Error && ownField(error, "message") === withheldError;
    }
    expect(refused && capture.calls() === 0 && capture.body() === "", "collision refusal must happen before the provider sink").toBe(true);
  }, 5000);

  it("S3 marker containment and both partial joins retain the stream safeguard", () => {
    const patterns = ["redacted", `${marker}suffix-fixture`, `prefix-fixture${marker}`, "prefix-fixture[red", "acted]suffix-fixture"];
    const refused = patterns.every((pattern) => fixedRefusal(() => maskKnownSecretSpellings("ordinary text", secretValueSpellingsOf(pattern)), withheldError));
    expect(refused, "all marker-overlap forms must fail closed").toBe(true);
  });

  it("S3 final serialization check rejects cross-leaf and quoting-created spellings", () => {
    const numericParts = [12345678, 87654321];
    const joined = numericParts.join(",");
    expect(fixedRefusal(() => maskKnownSecretSpellingsInJson(numericParts, secretValueSpellings([joined])), withheldError), "a spelling spanning JSON scalar delimiters must refuse").toBe(true);
    const text = "synthetic-quoted-body";
    const quoted = JSON.stringify(text);
    expect(fixedRefusal(() => maskKnownSecretSpellings(text, secretValueSpellings([quoted])), withheldError), "a spelling constructed by serialization quotes must refuse").toBe(true);
  });

  it("S4 matching numeric leaf becomes a string marker in the real serializer", async () => {
    const numeric = Number(["12345678", "90123456"].join(""));
    const spelling = String(numeric);
    registerKnownSecretValuesSource(() => [spelling]);
    const original = request([{ role: "system", content: [{ type: "event", name: "fixture-event", payload: { code: numeric, safe: 17, nested: [numeric, true, null] } }] }]);
    const masked = maskModelRequestSecrets(original);
    const parts = masked.messages[0]!.content;
    const payload = Array.isArray(parts) && parts[0]?.type === "event" ? parts[0].payload : undefined;
    expect(payload !== undefined && ownField(payload, "code") === marker && ownField(payload, "safe") === 17, "matching numeric leaves must change type while unrelated numbers remain").toBe(true);
    const capture = captureProvider();
    await capture.provider.generate(original);
    expect(capture.calls() === 1 && !capture.body().includes(spelling) && capture.body().includes(marker), "numeric spelling must not reach serialized provider text").toBe(true);
  }, 5000);

  it("S4 low-level scalar spellings include booleans and null without lowering source floors", () => {
    for (const value of [true, false, null] as const) {
      const masked = maskKnownSecretSpellingsInJson({ leaf: value, safe: 17 }, secretValueSpellingsOf(String(value)));
      expect(typeof masked === "object" && masked !== null && ownField(masked, "leaf") === marker && ownField(masked, "safe") === 17, "an explicitly admitted scalar spelling must be replaced as a whole leaf").toBe(true);
    }
    registerKnownSecretValuesSource(() => ["true", "false", "null"]);
    expect(knownSecretValuesNow({}).length === 0, "registered-source admission floors must remain unchanged").toBe(true);
  });

  it("S5 inherited passphrase opt-out cannot disable collection or masking", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "passphrase");
    const passphrase = ["synthetic", "passphrase", "fixture"].join("-");
    let collected = false;
    let masked = false;
    try {
      Object.defineProperty(Object.prototype, "passphrase", { configurable: true, writable: true, value: false });
      collected = knownSecretValuesNow({ SSH_PASSPHRASE: passphrase }).includes(passphrase);
      process.env.SSH_PASSPHRASE = passphrase;
      masked = maskModelRequestSecrets(request([{ role: "system", content: passphrase }])).messages[0]!.content === marker;
    } finally { restoreProperty(Object.prototype, "passphrase", descriptor); }
    expect(collected && masked, "passphrases must remain collected and masked under inherited opt-out").toBe(true);
  });

  it("S5 inherited matcher fields and completeness cannot supply policy", () => {
    const fields = ["failure", "output", "hex", "complete"] as const;
    const descriptors = fields.map((field) => Object.getOwnPropertyDescriptor(Object.prototype, field));
    let safe = false;
    let incomplete = false;
    try {
      for (const field of fields) Object.defineProperty(Object.prototype, field, { configurable: true, get() { throw new Error("inherited field must not be read"); } });
      const spellings = secretValueSpellings([`${held}+suffix`]);
      safe = maskKnownSecretSpellings(`before ${encodeURIComponent(`${held}+suffix`)} after`, spellings) === `before ${marker} after`;
      const source = (() => ({ values: [] })) as unknown as KnownSecretValuesSource;
      registerKnownSecretValuesSource(source);
      incomplete = maskKnownCredentialValues(omitted) === marker;
    } finally { fields.forEach((field, index) => restoreProperty(Object.prototype, field, descriptors[index])); }
    expect(safe && incomplete, "inherited optional fields must neither steer matching nor mark a source complete").toBe(true);
  });

  it("control complete legacy and structured sources retain ordinary masking and request identity", () => {
    let reads = 0;
    const source = (): readonly string[] => { reads += 1; return [held]; };
    const remove = registerKnownSecretValuesSource(source);
    registerKnownSecretValuesSource(source);
    expect(reads === 0, "registration must remain lazy").toBe(true);
    expect(maskKnownCredentialValues(`before ${held} after`) === `before ${marker} after` && reads === 1, "legacy sources must mask normally and remain deduplicated").toBe(true);
    remove();
    registerKnownSecretValuesSource(() => ({ values: [held], complete: true }));
    const original = request([{ role: "system", content: "ordinary content" }]);
    expect(maskModelRequestSecrets(original) === original, "unmatched complete requests must retain identity").toBe(true);
    expect(maskKnownCredentialValues(`before ${held} after`) === `before ${marker} after`, "complete structured sources must preserve ordinary masking").toBe(true);
  });

  it("control URI provenance JSON escapes overlap selection and schema keys stay intact", () => {
    const value = ["synthetic", 'quote"', "slash\\", "+suffix"].join("-");
    const spellings = secretValueSpellings([value]);
    const variants = [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value).replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())];
    expect(variants.every((text) => maskKnownSecretSpellings(text, spellings) === marker), "raw JSON and mixed-case URI forms must still be masked").toBe(true);
    expect(maskKnownSecretSpellings("synthetic%2btail", secretValueSpellings(["synthetic%2Btail"])) === "synthetic%2btail", "literal percent escapes must remain case-sensitive").toBe(true);
    expect(maskKnownSecretSpellings("abcdefghijkl", secretValueSpellings(["abcdefgh", "cdefghijkl"])) === `${marker}ijkl`, "leftmost-longest overlap semantics must remain unchanged").toBe(true);
    const schema: JsonValue = { metadata: "metadata", n: 2, enabled: true };
    const result = maskKnownSecretSpellingsInJson(schema, secretValueSpellings(["metadata"]));
    expect(typeof result === "object" && result !== null && ownField(result, "metadata") === marker && ownField(result, "n") === 2 && ownField(result, "enabled") === true, "schema keys and unmatched primitive values must remain unchanged").toBe(true);
  });
});


// r2 tests assert on decoded provider TEXT as well as bytes at an injected fetch, never on leaves alone.
type CompositionFamily = "chat" | "anthropic" | "responses" | "cohere";
function compositionCapture(family: CompositionFamily, foldHistory = false): { provider: ModelProvider; body: () => string; calls: () => number } {
  let body = "";
  let calls = 0;
  const fetchSink = (async (_url: unknown, init?: RequestInit) => {
    const incoming = init === undefined ? undefined : ownField(init, "body");
    body = typeof incoming === "string" ? incoming : "";
    calls += 1;
    const streaming = ownField(JSON.parse(body) as object, "stream") === true;
    if (streaming) {
      const frames = family === "chat"
        ? [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]
        : [
            { type: "message_start", message: { id: "fixture-response", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
            { type: "message_stop" }
          ];
      const data = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + (family === "chat" ? "data: [DONE]\n\n" : "");
      return new Response(data, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const raw = family === "chat" ? { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }
      : family === "anthropic" ? { id: "fixture-response", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }
        : family === "responses" ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }
          : { message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, finish_reason: "COMPLETE" };
    return new Response(JSON.stringify(raw), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const common = { id: "fixture-composition", model: "fixture-model", baseUrl: "https://provider.example.invalid/v1", fetch: fetchSink };
  const provider: ModelProvider = family === "chat" ? new ChatCompletionsCompatibleProvider({ ...common, toolChoiceNoneAsText: foldHistory })
    : family === "anthropic" ? new AnthropicMessagesProvider({ ...common, authMode: "apiKey", token: () => "synthetic-auth-placeholder" })
      : family === "responses" ? new StructuredResponsesProvider(common)
        : new CohereChatProvider(common);
  return { provider, body: () => body, calls: () => calls };
}
function textValues(value: JsonValue): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textValues);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(textValues);
  return [];
}
function fieldsNamed(value: JsonValue, key: string): JsonValue[] {
  if (Array.isArray(value)) return value.flatMap((item) => fieldsNamed(item, key));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, item]) => [...(name === key ? [item] : []), ...fieldsNamed(item, key)]);
}
function capturedJson(capture: { body: () => string }): JsonValue { return JSON.parse(capture.body()) as JsonValue; }
function noSpellingAtSink(capture: { body: () => string; calls: () => number }, needle: string): boolean {
  const spellings = secretValueSpellingsOf(needle);
  return capture.calls() === 1 && capture.body() !== "" && spellings.every((spelling) => !capture.body().includes(spelling))
    && textValues(capturedJson(capture)).every((text) => spellings.every((spelling) => !text.includes(spelling)));
}
function pairedParts(parts: ContentPart[], id = "fixture-call"): ModelRequest {
  return request([
    { role: "assistant", content: "", toolCalls: [{ id, name: "fixture-tool", arguments: {} }] },
    { role: "tool", toolCallId: id, name: "fixture-tool", content: parts }
  ]);
}

const compositionFamilies: CompositionFamily[] = ["chat", "anthropic", "responses", "cohere"];
describe("provider composed-text hardening", () => {
  it.each(compositionFamilies)("S7 event render is masked at the injected sink for %s", async (family) => {
    const name = ["synthetic", "event"].join("-");
    const payload = { code: 17 };
    const needle = `${name}: ${JSON.stringify(payload)}`;
    registerKnownSecretValuesSource(() => [needle]);
    const original = request([{ role: "system", content: [{ type: "event", name, payload }] }]);
    expect(!name.includes(needle) && !JSON.stringify(payload).includes(needle), "fixture must require event composition").toBe(true);
    const capture = compositionCapture(family);
    await capture.provider.generate(original);
    expect(noSpellingAtSink(capture, needle), "event rendering must not send a known spelling").toBe(true);
    expect(textValues(capturedJson(capture)).includes(marker), "the rendered event must become the fixed marker").toBe(true);
    expect(messageToText(original.messages[0]) === needle, "the caller-owned event must remain untouched").toBe(true);
  }, 5000);

  it.each(["chat", "anthropic"] as const)("S7 streaming event rendering is masked for %s", async (family) => {
    const name = ["synthetic", "stream", "event"].join("-");
    const payload = { code: 17 };
    const needle = `${name}: ${JSON.stringify(payload)}`;
    registerKnownSecretValuesSource(() => [needle]);
    const capture = compositionCapture(family);
    for await (const _event of capture.provider.stream!(request([{ role: "system", content: [{ type: "event", name, payload }] }]))) { /* drain the injected stream */ }
    expect(noSpellingAtSink(capture, needle), "streaming serialization must share the composition mask").toBe(true);
  }, 5000);

  it.each(compositionFamilies)("S8 tool-part join masks the final text and preserves pairing for %s", async (family) => {
    const pieces = ["fixture-left", "fixture-right"];
    const needle = pieces.join("\n");
    registerKnownSecretValuesSource(() => [needle]);
    const original = pairedParts(pieces.map((text) => ({ type: "text", text })));
    const capture = compositionCapture(family);
    await capture.provider.generate(original);
    expect(noSpellingAtSink(capture, needle), "a credential synthesized by the tool-part join must not reach the sink").toBe(true);
    const json = capturedJson(capture);
    const idKey = family === "anthropic" ? "tool_use_id" : family === "responses" ? "call_id" : "tool_call_id";
    const ids = fieldsNamed(json, idKey);
    expect(ids.length > 0 && ids.every((id) => id === "fixture-call"), "tool-result protocol ids must survive masking").toBe(true);
    expect(textValues(json).includes(marker), "the composed tool result must be replaced, not dropped").toBe(true);
    expect(original.messages[1]!.role === "tool" && Array.isArray(original.messages[1]!.content), "input role and parts must not be mutated").toBe(true);
  }, 5000);

  it.each(["anthropic", "responses"] as const)("S9 system-message join uses the original snapshot for %s", async (family) => {
    const pieces = ["fixture-instruction-left", "fixture-instruction-right"];
    const needle = pieces.join("\n\n");
    let reads = 0;
    registerKnownSecretValuesSource(() => { reads += 1; return reads === 1 ? [needle] : []; });
    const capture = compositionCapture(family);
    await capture.provider.generate(request([{ role: "system", content: pieces[0]! }, { role: "developer", content: pieces[1]! }]));
    expect(noSpellingAtSink(capture, needle) && reads === 1, "system assembly must use one snapshot, never recollect at the join").toBe(true);
    expect(textValues(capturedJson(capture)).includes(marker), "joined instructions must be masked as a whole").toBe(true);
  }, 5000);

  it.each(compositionFamilies)("control ordinary event and tool compositions remain byte-identical for %s", async (family) => {
    registerKnownSecretValuesSource(() => [held]);
    const event = { type: "event" as const, name: "ordinary-event", payload: { code: 17 } };
    const original = pairedParts([{ type: "text", text: "ordinary left" }, { type: "text", text: "ordinary right" }]);
    const capture = compositionCapture(family);
    await capture.provider.generate({ ...original, messages: [{ role: "system", content: [event] }, ...original.messages] });
    const values = textValues(capturedJson(capture));
    expect(values.includes(`${event.name}: ${JSON.stringify(event.payload)}`) && values.includes("ordinary left\nordinary right"), "unmatched composed provider text must be unchanged").toBe(true);
  }, 5000);

  it.each(["anthropic", "responses"] as const)("control ordinary system joins retain separators for %s", async (family) => {
    registerKnownSecretValuesSource(() => [held]);
    const capture = compositionCapture(family);
    await capture.provider.generate(request([{ role: "system", content: "ordinary left" }, { role: "developer", content: "ordinary right" }]));
    expect(textValues(capturedJson(capture)).includes("ordinary left\n\nordinary right"), "system-join separators must remain byte-identical").toBe(true);
  }, 5000);

  it.each(compositionFamilies)("control excluded user assistant and protocol fields stay untouched for %s", async (family) => {
    const needle = ["synthetic", "excluded", "value"].join("-");
    registerKnownSecretValuesSource(() => [needle]);
    const original = pairedParts([{ type: "text", text: "ordinary result" }], needle);
    const capture = compositionCapture(family);
    await capture.provider.generate({ ...original, messages: [{ role: "user", content: needle }, { role: "assistant", content: needle }, ...original.messages] });
    const json = capturedJson(capture);
    const idKey = family === "anthropic" ? "tool_use_id" : family === "responses" ? "call_id" : "tool_call_id";
    expect(fieldsNamed(json, idKey).includes(needle), "registered spellings in protocol ids must stay paired and unchanged").toBe(true);
    expect(roleTextValues(json, "user").includes(needle) && roleTextValues(json, "assistant").includes(needle), "user and assistant role content must remain unchanged").toBe(true);
    expect(textValues(json).filter((text) => text === needle).length >= 3, "excluded user and assistant text must reach the sink unchanged").toBe(true);
  }, 5000);

  it.each(compositionFamilies)("control schema-key provenance survives rendered events for %s", async (family) => {
    const key = ["synthetic", "schema", "key"].join("-");
    registerKnownSecretValuesSource(() => [key]);
    const event = { type: "event" as const, name: "ordinary-event", payload: { [key]: 17 } };
    const capture = compositionCapture(family);
    await capture.provider.generate(request([{ role: "system", content: [event] }]));
    expect(textValues(capturedJson(capture)).includes(`${event.name}: ${JSON.stringify(event.payload)}`), "matches confined to a schema-key token must not be renamed or refused").toBe(true);
  }, 5000);

  it("S10 media placeholders are checked again after the projector joins them", async () => {
    const prefix = "fixture-media-prefix";
    const placeholder = "[image:image/png omitted: unsupported transport]";
    const needle = [prefix, placeholder].join("\n");
    registerKnownSecretValuesSource(() => [needle]);
    const capture = compositionCapture("chat");
    await capture.provider.generate(pairedParts([{ type: "text", text: prefix }, { type: "image", mimeType: "image/png", data: "cGl4ZWxz" }]));
    expect(noSpellingAtSink(capture, needle) && textValues(capturedJson(capture)).includes(marker), "projected placeholders must not synthesize a credential").toBe(true);
  }, 5000);

  it("S10 request snapshots are isolated across concurrent calls sharing original message objects", async () => {
    const pieces = ["fixture-shared-left", "fixture-shared-right"];
    const needle = pieces.join("\n");
    let reads = 0;
    registerKnownSecretValuesSource(() => { reads += 1; return reads === 1 ? [needle] : []; });
    const original = pairedParts(pieces.map((text) => ({ type: "text", text })));
    const first = compositionCapture("chat");
    const second = compositionCapture("chat");
    await Promise.all([first.provider.generate(original), second.provider.generate(original)]);
    expect(noSpellingAtSink(first, needle), "a later request must not overwrite the first request snapshot").toBe(true);
    expect(reads === 2 && textValues(capturedJson(second)).includes(needle), "a new dispatch must collect fresh values without tagging shared input objects").toBe(true);
  }, 5000);

  it("S10 projection and nested delegation retain the same snapshot without changing exclusions", () => {
    const needle = ["fixture-adapter-left", "fixture-adapter-right"].join("\n");
    let reads = 0;
    registerKnownSecretValuesSource(() => { reads += 1; return reads === 1 ? [needle] : []; });
    const capture = compositionCapture("chat");
    const original = pairedParts(needle.split("\n").map((text) => ({ type: "text", text })));
    const prepared = maskModelRequestForProvider(original);
    const projected = projectModelRequestForProviderToolResultMedia(capture.provider, prepared);
    const delegated = maskModelRequestForProvider(projected);
    expect(reads === 1 && toolResultMessageToSafeText(delegated.messages[1]!) === marker, "adapter projection and nested providers must share the original snapshot").toBe(true);
    const excluded = request([{ role: "user", content: original.messages[1]!.content }]);
    const excludedPrepared = maskModelRequestForProvider(excluded);
    expect(messageToText(excludedPrepared.messages[0]) === needle, "shared content in an excluded role must not acquire protected provenance").toBe(true);
  });

  it("S10 Bedrock system and fallback tool renderings mask at their composition boundaries", () => {
    const system = ["fixture-bedrock-left", "fixture-bedrock-right"];
    const tool = ["fixture-tool-left", "fixture-tool-right"];
    const systemNeedle = system.join("\n\n");
    const toolNeedle = `Result of tool call fixture-call: ${tool.join("\n")}`;
    registerKnownSecretValuesSource(() => [systemNeedle, toolNeedle]);
    const original = pairedParts(tool.map((text) => ({ type: "text", text })));
    const prepared = maskModelRequestForProvider({ ...original, messages: [{ role: "system", content: system[0]! }, { role: "developer", content: system[1]! }, ...original.messages] });
    for (const model of ["amazon.nova-fixture", "mistral.mistral-7b-instruct-fixture"]) {
      const body = bedrockConverseBody(prepared, { providerId: "fixture-bedrock", traits: bedrockModelTraits(model) });
      const rendered = textValues(body);
      expect(rendered.includes(marker) && rendered.every((text) => !text.includes(systemNeedle) && !text.includes(toolNeedle)), "Bedrock system lifting and textual tool fallback must use the same composition mask").toBe(true);
    }
  });

  it("S10 schema spans persist through system joins without exempting ordinary JSON-looking text", () => {
    const key = ["synthetic", "joined", "schema"].join("-");
    registerKnownSecretValuesSource(() => [key]);
    const prepared = maskModelRequestForProvider(request([{ role: "system", content: [{ type: "event", name: "ordinary-event", payload: { [key]: 17 } }] }, { role: "developer", content: "ordinary next" }]));
    const fragments = prepared.messages.map(providerMessageText);
    const combined = composeProviderText(prepared.messages, fragments, "\n\n");
    expect(combined.includes(key) && combined.endsWith("\n\nordinary next"), "schema-key positional provenance must survive prompt assembly").toBe(true);
    const literal = maskModelRequestForProvider(request([{ role: "system", content: `ordinary-event: {"${key}":17}` }]));
    expect(!messageToText(literal.messages[0]).includes(key), "JSON-looking plain text must not inherit the event schema-key exclusion").toBe(true);
  });
});


function roleTextValues(value: JsonValue, role: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => roleTextValues(item, role));
  if (value === null || typeof value !== "object") return [];
  const content = ownField(value, "content");
  const own = ownField(value, "role") === role && content !== undefined ? textValues(content) : [];
  return [...own, ...Object.values(value).flatMap((item) => roleTextValues(item, role))];
}

describe("provider composition boundary controls", () => {
  it.each(["anthropic", "responses"] as const)("control incomplete sources do not invent a system prompt for %s", async (family) => {
    registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
    const capture = compositionCapture(family);
    await capture.provider.generate(request([{ role: "user", content: "ordinary user input" }, { role: "assistant", content: "ordinary assistant reply" }]));
    const values = textValues(capturedJson(capture));
    expect(values.includes("ordinary user input") && values.includes("ordinary assistant reply") && !values.includes(marker), "absent protected content must not create a masked system role").toBe(true);
  }, 5000);
});


describe("provider rendering provenance regressions", () => {
  it.each(["chat", "anthropic"] as const)("control shared event parts keep user and assistant compositions excluded for %s", async (family) => {
    const event = { type: "event" as const, name: "fixture-shared-event", payload: { code: 17 } };
    const needle = `${event.name}: ${JSON.stringify(event.payload)}`;
    registerKnownSecretValuesSource(() => [needle]);
    const capture = compositionCapture(family);
    await capture.provider.generate(request([{ role: "system", content: [event] }, { role: "user", content: [event] }, { role: "assistant", content: [event] }]));
    const json = capturedJson(capture);
    expect(textValues(json).includes(marker) && roleTextValues(json, "user").includes(needle) && roleTextValues(json, "assistant").includes(needle), "protected and excluded uses of the same part must not contaminate each other").toBe(true);
  }, 5000);

  it("S10 serialization-only event synthesis refuses with a fixed message before the sink", async () => {
    const event = { type: "event" as const, name: "fixture-quoted-event", payload: { code: 17 } };
    const needle = JSON.stringify(`${event.name}: ${JSON.stringify(event.payload)}`);
    registerKnownSecretValuesSource(() => [needle]);
    const capture = compositionCapture("chat");
    let refused = false;
    try { await capture.provider.generate(request([{ role: "system", content: [event] }])); } catch (error) {
      refused = error instanceof Error && ownField(error, "message") === withheldError;
    }
    expect(refused && capture.calls() === 0, "JSON quoting introduced after event assembly must refuse without leaking the value").toBe(true);
  }, 5000);

  it("S10 tool-history fallback checks its final header and result composition", async () => {
    const text = "ordinary fixture result";
    const needle = `Results of the tool calls you made:\n- fixture-tool({}) returned ${text}`;
    registerKnownSecretValuesSource(() => [needle]);
    const capture = compositionCapture("chat", true);
    await capture.provider.generate({ ...pairedParts([{ type: "text", text }]), toolChoice: "none" });
    expect(noSpellingAtSink(capture, needle) && textValues(capturedJson(capture)).includes(marker), "a tool-history fallback must mask before moving protected text into its user carrier").toBe(true);
  }, 5000);
});
