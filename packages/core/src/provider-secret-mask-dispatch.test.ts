import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, withModelProviderOperationDeadline } from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { isRefusedModelRequest } from "./model-provider-http-error.js";
import { withToolChoiceNoneRecovery } from "./tool-choice-none-recovery.js";
import { capOutputTokens } from "./testing/cap-output.js";
import { askForJsonObject } from "./harness-os/deliverables/json-reply.js";
import { ownField } from "./own-fields.js";
import * as masking from "./provider-secret-mask.js";
import type { JsonValue, ModelProvider, ModelRequest } from "./types.js";

// Synthetic runtime-built needles, id-only titles, fixed boolean assertions and injected sinks only.
const held = ["fixture", "dispatch", "outgoing"].join("-");
const incoming = ["fixture", "dispatch", "incoming"].join("-");
const marker = "[redacted]";
let savedEnvironment: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnvironment = process.env;
  process.env = Object.create(null) as NodeJS.ProcessEnv;
  masking.resetKnownSecretValuesSourcesForTests();
});
afterEach(() => {
  masking.resetKnownSecretValuesSourcesForTests();
  process.env = savedEnvironment;
});

function request(text = held): ModelRequest {
  return {
    agent: { id: "fixture-agent", name: "fixture-agent", instructions: "", model: "fixture-model" },
    messages: [
      { role: "system", content: "ordinary instruction" },
      { role: "assistant", content: "", toolCalls: [{ id: "fixture-call", name: "fixture-tool", arguments: {} }] },
      { role: "tool", toolCallId: "fixture-call", name: "fixture-tool", content: text }
    ],
    tools: [{ name: "fixture-tool", description: "ordinary tool", inputSchema: { type: "object", properties: {} } }],
    modalities: ["text"]
  };
}
function reply(stream: boolean, text = "ok"): Response {
  if (stream) return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } });
}
function sink(answer: (attempt: number, stream: boolean) => Response = (_n, stream) => reply(stream)) {
  const bodies: string[] = [];
  const signals: boolean[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "fixture-provider", model: "fixture-model", baseUrl: "https://provider.example.invalid/v1", timeoutMs: 1000,
    fetch: (async (_input: unknown, init?: RequestInit) => {
      const body = init === undefined ? undefined : ownField(init, "body");
      const text = typeof body === "string" ? body : "";
      bodies.push(text);
      signals.push(init !== undefined && ownField(init, "signal") instanceof AbortSignal);
      return answer(bodies.length, ownField(JSON.parse(text) as object, "stream") === true);
    }) as typeof fetch
  });
  return { provider, bodies, signals };
}
async function dispatch(provider: ModelProvider, input: ModelRequest, mode: "generate" | "stream"): Promise<void> {
  if (mode === "generate") { await provider.generate(input); return; }
  if (provider.stream === undefined) throw new Error("Fixture stream is missing.");
  for await (const _event of provider.stream(input)) { /* exhaust the bounded fixture */ }
}
function strings(value: JsonValue): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}
function absent(body: string, needle: string): boolean {
  return masking.secretValueSpellingsOf(needle).every((spelling) => !body.includes(spelling))
    && strings(JSON.parse(body) as JsonValue).every((text) => !text.includes(needle));
}
function rotatingOut(): () => number {
  let reads = 0;
  masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [held] : [], complete: true }));
  return () => reads;
}
function retry(provider: ModelProvider, callback?: (input: ModelRequest) => void): ModelProvider {
  return createRetryingModelProvider(provider, {
    maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, isAdditionalReplaySafe: isRefusedModelRequest,
    ...(callback === undefined ? {} : { onRetry: ({ request: input }) => callback(input), onRetryResume: ({ request: input }) => callback(input) })
  });
}

// Namespace lookup keeps this RED fixture compilable against r2, where refresh does not exist yet.
function refresh(input: ModelRequest): ModelRequest {
  const api = masking as unknown as { readonly refreshProviderRequestMask?: (request: ModelRequest) => ModelRequest };
  const operation = ownField(api, "refreshProviderRequestMask");
  if (operation === undefined) throw new Error("Dispatch refresh API is missing.");
  return operation(input);
}

describe("provider dispatch snapshot", () => {
  it.each(["generate", "stream"] as const)("D01 rotation-out retry %s", async (mode) => {
    const reads = rotatingOut();
    const capture = sink((attempt, stream) => attempt === 1 ? new Response("fixture transient refusal", { status: 503 }) : reply(stream));
    const input = request();
    const before = JSON.stringify(input);
    const callbacks: boolean[] = [];
    await dispatch(retry(capture.provider, (seen) => callbacks.push(seen === input)), input, mode);
    expect(capture.bodies.length === 2 && capture.bodies.every((body) => absent(body, held)), "every replay must retain the first collected value").toBe(true);
    expect(reads() >= 2 && callbacks.length === 2 && callbacks.every(Boolean), "retry observations must retain caller identity while the carrier refreshes").toBe(true);
    expect(JSON.stringify(input) === before && before.includes(held), "dispatch must not modify the caller transcript").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D02 rotation-in retry %s", async (mode) => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [held] : reads === 2 ? [incoming] : [], complete: true }));
    const capture = sink((attempt, stream) => attempt === 1 ? new Response("fixture transient refusal", { status: 503 }) : reply(stream));
    await dispatch(retry(capture.provider), request(`${held}\n${incoming}`), mode);
    expect(capture.bodies.length === 2 && absent(capture.bodies[0]!, held) && capture.bodies[0]!.includes(incoming), "the first attempt must use the first source observation").toBe(true);
    expect(absent(capture.bodies[1]!, held) && absent(capture.bodies[1]!, incoming), "retry must add incoming values without dropping outgoing values").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D03 rotation-out deadline delegation %s", async (mode) => {
    const reads = rotatingOut();
    const capture = sink();
    const bound = masking.maskModelRequestForProvider(request());
    await dispatch(withModelProviderOperationDeadline(capOutputTokens(capture.provider, 64), 1000), bound, mode);
    expect(capture.bodies.length === 1 && absent(capture.bodies[0]!, held) && capture.signals.every(Boolean) && reads() === 1, "signal and cap clones must not collect outside their supplied carrier").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D04 rotation-out Groq recovery %s", async (mode) => {
    rotatingOut();
    const capture = sink((attempt, stream) => attempt === 1
      ? new Response(JSON.stringify({ error: { message: "Tool choice is none, but model called a tool", code: "tool_use_failed" } }), { status: 400 })
      : reply(stream, attempt === 2 ? "" : "ok"));
    await dispatch(withToolChoiceNoneRecovery(capture.provider), { ...request(), toolChoice: "none" }, mode);
    expect(capture.bodies.length === 3 && capture.bodies.every((body) => absent(body, held)), "resend and folded-history re-ask must retain the initial source value").toBe(true);
    expect(capture.bodies[2]!.includes("plain text") && capture.bodies[2]!.includes(marker), "the final recovery must exercise the words-only request").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D05 rotation-in undeclared-tool recovery %s", async (mode) => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [held] : reads === 2 ? [incoming] : [], complete: true }));
    const capture = sink((attempt, stream) => attempt === 1
      ? new Response(JSON.stringify({ error: { message: "tool_use_failed attempted to call tool 'json' which was not in request.tools" } }), { status: 400 })
      : reply(stream, attempt === 2 ? "" : "ok"));
    await dispatch(withToolChoiceNoneRecovery(capture.provider), { ...request(`${held}\n${incoming}`), toolChoice: "auto" }, mode);
    expect(capture.bodies.length === 3 && capture.bodies.slice(1).every((body) => absent(body, held) && absent(body, incoming)), "recovery must recollect into the same union before folding new text").toBe(true);
  }, 5000);

  it("D06 repair carries and refreshes the dispatch", async () => {
    rotatingOut();
    const capture = sink((_attempt, stream) => reply(stream, "ordinary non-object reply"));
    const result = await askForJsonObject(capture.provider, request(), () => undefined);
    expect(result.calls === 2 && capture.bodies.length === 2 && capture.bodies.every((body) => absent(body, held)), "JSON repair must not reconstruct an unbound original").toBe(true);
  }, 5000);

  it("D07 shared carrier is monotone and incompleteness is sticky", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => {
      reads += 1;
      return { values: reads === 1 ? [held] : reads === 2 ? [incoming] : [], complete: reads !== 3 };
    });
    const original = request(`${held}\n${incoming}`);
    const first = masking.maskModelRequestForProvider(original);
    const sibling = masking.carryProviderRequestMask(first, { ...original });
    refresh(first);
    const remasked = masking.maskModelRequestForProvider(sibling);
    const content = remasked.messages[2]!.content;
    expect(typeof content === "string" && !content.includes(held) && !content.includes(incoming), "sibling derivatives must see the monotone carrier update").toBe(true);
    refresh(first);
    refresh(first);
    const withheld = masking.carryProviderRequestMask(first, original);
    expect(withheld.messages[0]!.content === marker && withheld.messages[2]!.content === marker, "a later complete collection must not undo an incomplete observation").toBe(true);
  }, 5000);

  it("D08 independent dispatches do not share carriers", async () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [held] : [incoming], complete: true }));
    const original = request(`${held}\n${incoming}`);
    const left = sink();
    const right = sink();
    await Promise.all([left.provider.generate(original), right.provider.generate(original)]);
    expect(absent(left.bodies[0]!, held) && left.bodies[0]!.includes(incoming) && absent(right.bodies[0]!, incoming) && right.bodies[0]!.includes(held), "concurrent calls sharing source messages must keep independent carriers").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D09 ordinary bytes and exclusions %s", async (mode) => {
    masking.registerKnownSecretValuesSource(() => ({ values: [held], complete: true }));
    const original = request("ordinary tool result");
    original.messages.push({ role: "user", content: held }, { role: "assistant", content: held });
    const direct = sink();
    const wrapped = sink();
    await dispatch(direct.provider, original, mode);
    await dispatch(withModelProviderOperationDeadline(retry(withToolChoiceNoneRecovery(wrapped.provider)), 1000), original, mode);
    expect(direct.bodies.length === 1 && wrapped.bodies.length === 1 && direct.bodies[0] === wrapped.bodies[0] && wrapped.bodies[0]!.includes(held), "ordinary wire bytes and intentionally excluded user and assistant text must remain unchanged").toBe(true);
  }, 5000);

  it("D10 masking refusal remains terminal under permissive retry predicates", async () => {
    const collision = [marker, "fixture", "collision"].join("-");
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [] : [collision], complete: true }));
    const capture = sink((attempt, stream) => attempt === 1 ? new Response("fixture refusal", { status: 503 }) : reply(stream));
    const wrapped = createRetryingModelProvider(capture.provider, { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, isTransient: () => true, isAdditionalReplaySafe: () => true });
    let fixed = false;
    try { await wrapped.generate(request()); } catch (error) {
      fixed = error instanceof Error && ownField(error, "message") === "Credential masking withheld protected content.";
    }
    expect(fixed && capture.bodies.length === 1, "unsafe refresh must refuse before any second physical send").toBe(true);
  }, 5000);
});

import { foldToolHistoryIntoText } from "./tool-history-text.js";
import { bridgeOllamaToolResultImages, OLLAMA_TOOL_IMAGE_CARRIER } from "./ollama-tool-images.js";

// The first two sends exercise Groq recovery; the third fails only after the words-only fold.
function foldedRetrySink(): ReturnType<typeof sink> {
  return sink((attempt, stream) => {
    if (attempt === 1) return new Response(JSON.stringify({ error: { message: "Tool choice is none, but model called a tool", code: "tool_use_failed" } }), { status: 400 });
    if (attempt === 3) return new Response("fixture transient refusal", { status: 503 });
    return reply(stream, attempt === 2 ? "" : "ok");
  });
}
function sentMessages(body: string): object[] {
  const messages: unknown = ownField(JSON.parse(body) as object, "messages");
  return Array.isArray(messages) ? messages.filter((value): value is object => typeof value === "object" && value !== null) : [];
}
function sentRoleTexts(body: string, role: string): string[] {
  return sentMessages(body).filter((message) => ownField(message, "role") === role).flatMap((message) => {
    const content = ownField(message, "content");
    return typeof content === "string" ? [content] : [];
  });
}
function sourceAtFourth(first: readonly string[], fourth: readonly string[]): () => number {
  let reads = 0;
  masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? first : reads >= 4 ? fourth : [], complete: true }));
  return () => reads;
}

describe("provider folded-origin refresh", () => {
  it.each(["generate", "stream"] as const)("D11 %s", async (mode) => {
    const reads = sourceAtFourth([], [incoming]);
    const capture = foldedRetrySink();
    const input: ModelRequest = { ...request(incoming), toolChoice: "none" };
    const before = JSON.stringify(input);
    await dispatch(withToolChoiceNoneRecovery(retry(capture.provider)), input, mode);
    expect(reads() === 4 && capture.bodies.length === 4, "the fixture must reach exactly the post-fold retry observation").toBe(true);
    expect(capture.bodies.slice(0, 3).every((body) => !absent(body, incoming)), "the rotating value must remain visible before its first observation").toBe(true);
    expect(absent(capture.bodies[3]!, incoming) && capture.bodies[3]!.includes(marker), "the final physical body must mask the rotated-in folded result").toBe(true);
    expect(capture.bodies[2]!.includes("plain text") && JSON.stringify(input) === before, "recovery must fold without mutating caller history").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D12 %s", async (mode) => {
    const reads = sourceAtFourth([held], [incoming]);
    const capture = foldedRetrySink();
    await dispatch(withToolChoiceNoneRecovery(retry(capture.provider)), { ...request(`${held}\n${incoming}`), toolChoice: "none" }, mode);
    expect(reads() === 4 && capture.bodies.length === 4 && capture.bodies.every((body) => absent(body, held)), "all attempts must retain the earlier collected value").toBe(true);
    expect(!absent(capture.bodies[2]!, incoming) && absent(capture.bodies[3]!, incoming), "the fourth observation must also mask the incoming value after folding").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D13 %s", async (mode) => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [held] : [], complete: reads !== 4 }));
    const capture = foldedRetrySink();
    const ordinaryProtected = ["ordinary", "protected", "result"].join(" ");
    let folded: ModelRequest | undefined;
    const wrapped = withToolChoiceNoneRecovery(retry(capture.provider, (seen) => { folded = seen; }));
    await dispatch(wrapped, { ...request(`${held}\n${incoming}\n${ordinaryProtected}`), toolChoice: "none" }, mode);
    expect(reads === 4 && capture.bodies.length === 4 && capture.bodies[2]!.includes(ordinaryProtected), "incompleteness must first arrive after the words-only fold").toBe(true);
    expect(absent(capture.bodies[3]!, incoming) && absent(capture.bodies[3]!, held) && !capture.bodies[3]!.includes(ordinaryProtected), "incompleteness must withhold the whole protected fragment, not only known values").toBe(true);
    if (folded === undefined) throw new Error("Fixture folded request is missing.");
    await dispatch(capture.provider, refresh(folded), mode);
    expect(reads === 5 && capture.bodies.length === 5 && absent(capture.bodies[4]!, incoming) && !capture.bodies[4]!.includes(ordinaryProtected), "a later complete observation must not restore withheld folded content").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D14 %s", async (mode) => {
    sourceAtFourth([], [incoming]);
    const capture = foldedRetrySink();
    const input: ModelRequest = { ...request(incoming), toolChoice: "none" };
    input.messages.push({ role: "user", content: incoming }, { role: "assistant", content: incoming });
    await dispatch(withToolChoiceNoneRecovery(retry(capture.provider)), input, mode);
    const users = sentRoleTexts(capture.bodies[3]!, "user");
    const assistants = sentRoleTexts(capture.bodies[3]!, "assistant");
    expect(users.includes(incoming) && assistants.includes(incoming), "genuine user and assistant text must not become protected by the recovery fold").toBe(true);
    expect(users.some((text) => text.startsWith("Results of the tool calls") && text.includes(marker) && !text.includes(incoming)), "the protected derivative must still be masked beside identical excluded text").toBe(true);
  }, 5000);

  it.each(["generate", "stream"] as const)("D15 %s", async (mode) => {
    sourceAtFourth([held], [incoming]);
    const capture = foldedRetrySink();
    const input: ModelRequest = { ...request(`${held}\n${incoming}`), toolChoice: "none" };
    input.messages[1] = { role: "assistant", content: "", toolCalls: [{ id: "fixture-call", name: "fixture-tool", arguments: { visible: incoming } }] };
    const before = JSON.stringify(input);
    await dispatch(withToolChoiceNoneRecovery(retry(capture.provider)), input, mode);
    const expected = `Results of the tool calls you made:\n- fixture-tool(${JSON.stringify({ visible: incoming })}) returned ${marker}\n${marker}`;
    expect(sentRoleTexts(capture.bodies[3]!, "user").includes(expected), "a mixed fold must preserve excluded call arguments while remasking protected fragments").toBe(true);
    expect(JSON.stringify(input) === before, "a mixed fragment master must never mark or rewrite caller-owned objects").toBe(true);
  }, 5000);

  it("D16", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [] : [incoming], complete: reads < 3 }));
    const input = request(incoming);
    input.messages[1] = { role: "assistant", content: "", toolCalls: [{ id: "fixture-call", name: "fixture-tool", arguments: { visible: incoming } }] };
    const bound = masking.maskModelRequestForProvider(input);
    const folded = foldToolHistoryIntoText(bound);
    const derivative = folded.messages.find((message) => message.role === "user");
    if (derivative === undefined) throw new Error("Fixture derivative is missing.");
    const clone = masking.carryProviderMessageMask(derivative, { ...derivative });
    const sibling = masking.carryProviderRequestMask(folded, { ...folded, messages: [clone] });
    refresh(bound);
    const masked = masking.maskModelRequestForProvider(sibling);
    const text = masked.messages[0]!.content;
    expect(typeof text === "string" && text.endsWith(`returned ${marker}`) && text.includes(JSON.stringify({ visible: incoming })), "structural clones must retain fragment exclusions after a sibling refresh").toBe(true);
    const rendered = masking.composeProviderText(masked.messages[0]!, [masking.providerMessageText(masked.messages[0]!)]);
    expect(rendered === text, "subsequent provider text rendering must retain mixed-fragment provenance").toBe(true);
    refresh(bound);
    const incomplete = masking.maskModelRequestForProvider(sibling);
    const withheld = masking.composeProviderText(incomplete.messages[0]!, [masking.providerMessageText(incomplete.messages[0]!)]);
    expect(withheld.includes(JSON.stringify({ visible: incoming })) && !withheld.includes("returned"), "incomplete rendering must withhold protected gaps without deleting excluded arguments").toBe(true);
    expect(Object.getOwnPropertySymbols(clone).length === 0 && Object.keys(clone).every((key) => key === "role" || key === "content"), "origin policy must remain absent from message fields and symbols").toBe(true);
  }, 5000);

  it("D17", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [] : [incoming, OLLAMA_TOOL_IMAGE_CARRIER], complete: reads < 3 }));
    const input = request();
    input.messages[2] = { role: "tool", toolCallId: "fixture-call", content: [{ type: "image", mimeType: "image/png", url: `https://media.example.invalid/${incoming}` }] };
    input.messages.push({ role: "user", content: incoming });
    const before = JSON.stringify(input);
    const bound = masking.maskModelRequestForProvider(input);
    const bridged = masking.carryProviderRequestMask(bound, { ...bound, messages: bridgeOllamaToolResultImages(bound.messages) });
    const refreshed = refresh(bridged);
    const carrier = refreshed.messages.find((message) => message.role === "user" && Array.isArray(message.content));
    expect(carrier !== undefined && !JSON.stringify(carrier).includes(incoming) && !JSON.stringify(carrier).includes(OLLAMA_TOOL_IMAGE_CARRIER) && JSON.stringify(carrier).includes(marker), "a retained media bridge must remask both its generated text and protected descriptors").toBe(true);
    expect(refreshed.messages.some((message) => message.role === "user" && message.content === incoming) && JSON.stringify(input) === before, "the bridge must preserve genuine user text and caller-owned media").toBe(true);
    const incomplete = refresh(bridged);
    expect(incomplete.messages.some((message) => message.role === "user" && message.content === marker), "an incomplete observation must withhold a retained protected media carrier").toBe(true);
  }, 5000);

  it("D18", async () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => ({ values: ++reads === 1 ? [] : [incoming], complete: true }));
    const shared: import("./types.js").ContentPart = { type: "text", text: incoming };
    const input = request();
    input.messages[2] = { role: "tool", toolCallId: "fixture-call", content: [shared] };
    input.messages.push({ role: "user", content: [shared] });
    const before = JSON.stringify(input);
    const bound = masking.maskModelRequestForProvider(input);
    const protectedContent = bound.messages[2]!.content;
    if (!Array.isArray(protectedContent)) throw new Error("Fixture protected parts are missing.");
    const mixed = masking.carryProviderRequestMask(bound, { ...bound, messages: [{ role: "user", content: [protectedContent[0]!, shared] }] });
    const refreshed = refresh(mixed);
    const content = refreshed.messages[0]!.content;
    expect(Array.isArray(content) && ownField(content[0]!, "text") === marker && ownField(content[1]!, "text") === incoming, "part provenance must protect only the private protected clone").toBe(true);
    const capture = sink();
    await capture.provider.generate(refreshed);
    const sent = strings(JSON.parse(capture.bodies[0]!) as JsonValue);
    expect(sent.includes(marker) && sent.includes(incoming) && JSON.stringify(input) === before, "mixed user carriers must serialize protected and excluded siblings without marking their caller source").toBe(true);
  }, 5000);
});
