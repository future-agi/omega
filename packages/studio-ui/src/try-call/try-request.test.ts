// Try this call's request and words (STUDIO-10X §6.13): a try starts from what the turn ran the call with and sends only
// what changed against it, so the server's "changed" list and the page's agree; the user's message is input, never a
// setting; the setting a try writes is the turn's setting plus this node's changed agent settings (verdict S2-TRACE 2);
// a planned tool call is said and never run; every answer says its time, tokens and cost or "not priced".
import { describe, expect, it } from "vitest";
import type { StudioModelCall } from "@omega/studio-protocol/client";
import {
  basisWords, callPlace, changedFields, changedWords, plannedWords, resultLine, settingName, settingsOf, startingEdits, temperatureOf, tryOrigin, tryOriginKey, tryRequest
} from "./try-request.js";

const CALL: StudioModelCall = {
  callId: "model_call_2", model: "openrouter:google/gemini-3.5-flash", turn: 1, startedAt: "2026-10-22T10:00:01.000Z", durationMs: 1100,
  usage: { inputTokens: 175, outputTokens: 35, totalTokens: 210 }, costUsd: null, toolCalls: [],
  content: {
    promptSource: "transcript", response: '{"route": "note"}',
    prompt: [
      { role: "system", content: "You decide how Acme's support desk handles one customer message." },
      { role: "user", content: "My order A-1001 never arrived" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "lookup_order" }] },
      { role: "tool", content: '{"status":"held at depot"}', toolCallId: "c1" },
      { role: "user", content: "Order lookup: held at depot since 14 Oct" },
      { role: "note", content: "3 earlier messages are not kept" }
    ]
  }
};
const TOOLS = ["lookup_order", "issue_refund", "write_file"];
const AS_WRITTEN = { temperature: null, tools: TOOLS, allowedTools: TOOLS };

describe("Try this call: what a try sends", () => {
  const origin = tryOrigin(CALL, AS_WRITTEN);

  it("starts from the kept prompt, as recorded: Studio's own notes are not messages; the system and the last user message are the editable ones", () => {
    expect(origin.messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
    expect(origin.systemAt).toBe(0);
    expect(origin.userAt).toBe(4);
    expect(startingEdits(origin)).toEqual({
      model: CALL.model, temperature: "", system: CALL.content!.prompt[0]!.content, user: "Order lookup: held at depot since 14 Oct", tools: TOOLS
    });
  });

  it("sends nothing it was not asked to change: as recorded is an empty request", () => {
    expect(tryRequest(origin, startingEdits(origin))).toEqual({ request: {} });
    expect(changedFields(origin, startingEdits(origin))).toEqual({ settings: [], message: false });
  });

  it("sends the model, the temperature, the whole prompt with the two edited messages, and the tools offered, each only when changed", () => {
    const edits = { ...startingEdits(origin), model: " openrouter:google/gemini-3.5-pro ", temperature: "0.4", system: "Always offer a refund first.", tools: ["lookup_order", "issue_refund"] };
    const sent = tryRequest(origin, edits);
    expect("request" in sent && sent.request).toEqual({
      model: "openrouter:google/gemini-3.5-pro", temperature: 0.4, tools: ["lookup_order", "issue_refund"],
      messages: [{ role: "system", content: "Always offer a refund first." }, ...origin.messages.slice(1)]
    });
    expect(changedFields(origin, edits).settings).toEqual(["model", "temperature", "instructions", "tools"]);
  });

  it("keeps the user's message out of every setting: it is the turn's input", () => {
    const edits = { ...startingEdits(origin), user: "Can you refund it instead?" };
    expect(changedFields(origin, edits)).toEqual({ settings: [], message: true });
    const sent = tryRequest(origin, edits);
    expect("request" in sent && sent.request.messages?.[4]?.content).toBe("Can you refund it instead?");
    expect(settingsOf(origin, edits)).toEqual({});
  });

  it("puts only this node's changed settings into the setting, and says what that setting starts from", () => {
    const edits = { ...startingEdits(origin), model: "openrouter:google/gemini-3.5-pro", system: "Be brief." };
    expect(settingsOf(origin, edits)).toEqual({ model: "openrouter:google/gemini-3.5-pro", instructions: "Be brief." });
    expect(settingName("Draft reply")).toBe("Draft reply as tried");
    expect(settingName("x".repeat(200)).length).toBe(120);
    expect(basisWords({ preset: null, config: {}, rebuilt: false })).toBe("what this turn ran with (As written)");
    expect(basisWords({ preset: { id: "p1", name: "Alt writer", version: 2 }, config: {}, rebuilt: false })).toBe('the setting this turn ran with, "Alt writer" v2');
    expect(basisWords({ preset: { id: "p1", name: "Alt writer", version: 2 }, config: {}, rebuilt: true })).toContain("as the turn recorded them");
  });

  it("refuses what cannot be sent, in words", () => {
    expect(tryRequest(origin, { ...startingEdits(origin), model: "gemini pro" })).toEqual({ problem: expect.stringContaining("no spaces") });
    expect(tryRequest(origin, { ...startingEdits(origin), temperature: "3" })).toEqual({ problem: expect.stringContaining("0 to 2") });
    expect(tryRequest(origin, { ...startingEdits(origin), tools: ["delete_everything"] })).toEqual({ problem: "Offer only the agent's own tools." });
    expect(temperatureOf(" ")).toEqual({ value: undefined });
    expect(temperatureOf("0")).toEqual({ value: 0 });
    expect(temperatureOf("", 0.9)).toEqual({ problem: "Temperature is a number from 0 to 2 (the turn ran at 0.9)." });
  });

  it("a turn that ran with a setting: the fields open on its temperature and tools, and as recorded sends nothing (verdict S2-TRACE 2)", () => {
    const ran = tryOrigin(CALL, { temperature: 0.9, tools: ["lookup_order"], allowedTools: TOOLS });
    const start = startingEdits(ran);
    expect([start.temperature, start.tools]).toEqual(["0.9", ["lookup_order"]]);
    expect(tryRequest(ran, start)).toEqual({ request: {} });
    expect(changedFields(ran, { ...start, temperature: "0.90" }).settings).toEqual([]);
    const warmer = { ...start, temperature: "0.4", tools: ["lookup_order", "issue_refund"] };
    expect(changedFields(ran, warmer).settings).toEqual(["temperature", "tools"]);
    expect("request" in tryRequest(ran, warmer) && tryRequest(ran, warmer)).toEqual({ request: { temperature: 0.4, tools: ["lookup_order", "issue_refund"] } });
    expect(settingsOf(ran, warmer)).toEqual({ temperature: 0.4, tools: ["lookup_order", "issue_refund"] });
    expect(settingsOf(ran, { ...start, system: "Be brief." })).toEqual({ instructions: "Be brief." });
    // A setting cannot say "no temperature": clearing it is refused in words, so what is kept is what was tried.
    expect(tryRequest(ran, { ...start, temperature: "" })).toEqual({ problem: expect.stringContaining("the turn ran at 0.9") });
  });

  it("an open try starts again only for another call or another starting point, never for the same one read again", () => {
    // The page reads the call and its starting point again as it moves (a reconnect, the trace re-read): each read is a
    // new object with the same values, which must keep the person's fields and answers (the origin's key, not its object).
    const read = { temperature: 0.9, tools: ["lookup_order"], allowedTools: [...TOOLS] };
    const again = JSON.parse(JSON.stringify(read)) as typeof read;
    expect(again).not.toBe(read);
    expect(tryOriginKey(CALL.callId, again)).toBe(tryOriginKey(CALL.callId, read));
    expect(tryOriginKey(CALL.callId, undefined)).toBe(tryOriginKey(CALL.callId, undefined));
    // Another call, another temperature, other tools offered or allowed, or a start now known: it starts again.
    const key = tryOriginKey(CALL.callId, read);
    expect(tryOriginKey("model_call_3", read)).not.toBe(key);
    expect(tryOriginKey(CALL.callId, { ...read, temperature: 0.4 })).not.toBe(key);
    expect(tryOriginKey(CALL.callId, { ...read, temperature: null })).not.toBe(key);
    expect(tryOriginKey(CALL.callId, { ...read, tools: ["lookup_order", "issue_refund"] })).not.toBe(key);
    expect(tryOriginKey(CALL.callId, { ...read, allowedTools: ["lookup_order"] })).not.toBe(key);
    expect(tryOriginKey(CALL.callId, undefined)).not.toBe(key);
  });

  it("with no known tools sends none and offers the agent's own", () => {
    const unknown = tryOrigin(CALL, undefined);
    expect(startingEdits(unknown).tools).toBeUndefined();
    expect(changedFields(unknown, startingEdits(unknown)).settings).toEqual([]);
  });
});

describe("Earlier conversational context", () => {
  type EarlierEdits = ReturnType<typeof startingEdits> & { readonly earlier: Readonly<Partial<Record<number, string>>> };
  const origin = tryOrigin(CALL, AS_WRITTEN);
  const edit = (earlier: EarlierEdits["earlier"]): EarlierEdits => ({ ...startingEdits(origin), earlier });

  it("changes an earlier user without changing the final user, order, roles or tool associations", () => {
    const before = JSON.stringify(origin);
    const edits = edit({ 1: "My order arrived damaged" });
    expect(tryRequest(origin, edits)).toEqual({ request: { messages: origin.messages.map((message, at) =>
      at === 1 ? { ...message, content: "My order arrived damaged" } : message) } });
    expect(changedFields(origin, edits)).toEqual({ settings: [], message: true });
    expect(settingsOf(origin, edits)).toEqual({});
    expect(JSON.stringify(origin)).toBe(before);
  });

  it("changes plain assistant text, including clearing it to empty text", () => {
    const assistant = tryOrigin({ ...CALL, content: { ...CALL.content!, prompt: [
      { role: "system", content: "Be helpful" }, { role: "assistant", content: "An earlier answer" },
      { role: "user", content: "Final question" }
    ] } }, AS_WRITTEN);
    for (const content of ["A different answer", ""]) {
      const edits: EarlierEdits = { ...startingEdits(assistant), earlier: { 1: content } };
      expect(tryRequest(assistant, edits)).toEqual({ request: { messages: [
        assistant.messages[0], { role: "assistant", content }, assistant.messages[2]
      ] } });
    }
  });

  it("keeps earlier context out of reusable settings even alongside persistent edits", () => {
    const edits: EarlierEdits = { ...edit({ 1: "Trial-only customer context" }), model: "other-model", system: "Be brief.", temperature: "0.3", tools: [] };
    expect(settingsOf(origin, edits)).toEqual({ model: "other-model", instructions: "Be brief.", temperature: 0.3, tools: [] });
    expect(changedFields(origin, edits)).toEqual({ settings: ["model", "temperature", "instructions", "tools"], message: true });
    const sent = tryRequest(origin, edits);
    expect("request" in sent && sent.request.messages?.[1]?.content).toBe("Trial-only customer context");
  });

  it("keeps untouched and reverted context an empty request", () => {
    for (const edits of [startingEdits(origin), edit({}), edit({ 1: origin.messages[1]!.content })]) {
      expect(tryRequest(origin, edits)).toEqual({ request: {} });
      expect(changedFields(origin, edits)).toEqual({ settings: [], message: false });
    }
  });

  it("ignores edits to tool-bearing messages, tool results, system and final-user positions or absent indexes", () => {
    const edits = edit({ 0: "wrong system", 2: "wrong tool call", 3: "wrong tool result", 4: "wrong final user", 99: "missing" });
    expect(tryRequest(origin, edits)).toEqual({ request: {} });
    expect(changedFields(origin, edits)).toEqual({ settings: [], message: false });
  });

  it.each(["image", "file", "audio", "video", "event", "custom"])("leaves projected [%s] content read-only while editing adjacent plain text", (kind) => {
    const unsupported = tryOrigin({ ...CALL, content: { ...CALL.content!, prompt: [
      { role: "user", content: `Look at this [${kind}]` },
      { role: "assistant", content: "Plain answer" }, { role: "user", content: "Final question" }
    ] } }, AS_WRITTEN);
    const edits: EarlierEdits = { ...startingEdits(unsupported), earlier: { 0: "flattened", 1: "Changed answer" } };
    expect(tryRequest(unsupported, edits)).toEqual({ request: { messages: [
      unsupported.messages[0], { role: "assistant", content: "Changed answer" }, unsupported.messages[2]
    ] } });
  });

  it("leaves truncated and tool-associated user text read-only", () => {
    const unsupported = tryOrigin({ ...CALL, content: { ...CALL.content!, prompt: [
      { role: "assistant", content: "Only a prefix", truncated: true },
      { role: "user", content: "Associated", toolCallId: "c1" }, { role: "user", content: "Final question" }
    ] } }, AS_WRITTEN);
    const edits: EarlierEdits = { ...startingEdits(unsupported), earlier: { 0: "rewritten", 1: "detached" } };
    expect(tryRequest(unsupported, edits)).toEqual({ request: {} });
  });

  it("ignores inherited context maps and inherited indexes but accepts an own empty string", () => {
    const inheritedIndex: EarlierEdits["earlier"] = Object.create({ 1: "inherited" });
    expect(tryRequest(origin, edit(inheritedIndex))).toEqual({ request: {} });
    const inheritedMap: EarlierEdits = Object.assign(Object.create({ earlier: { 1: "inherited" } }), startingEdits(origin));
    expect(tryRequest(origin, inheritedMap)).toEqual({ request: {} });
    const ownEmpty = Object.assign(Object.create({ 1: "inherited" }), { 1: "" }) as EarlierEdits["earlier"];
    const sent = tryRequest(origin, edit(ownEmpty));
    expect("request" in sent && sent.request.messages?.[1]?.content).toBe("");
  });
});

describe("Try this call: what an answer says", () => {
  it("says time, tokens and cost, or not priced", () => {
    expect(resultLine({ durationMs: 1900, usage: { inputTokens: 175, outputTokens: 35, totalTokens: 210 }, costUsd: 0.0007, model: "m" })).toBe("1.9 s · 175 in · 35 out tokens · $0.0007");
    expect(resultLine({ durationMs: 400, usage: null, costUsd: null, model: "m" })).toBe("0.4 s · no token counts reported · not priced");
  });

  it("says a planned tool call with its arguments and that it was not run", () => {
    expect(plannedWords({ id: "t1", name: "issue_refund", arguments: { order_id: "A-1001", amount: 129 } }))
      .toBe('would call issue_refund(order_id: "A-1001", amount: 129) · not run');
  });

  it("names what changed in a column, and which call of several it is", () => {
    expect(changedWords([])).toBe("as recorded");
    expect(changedWords(["model", "messages"])).toBe("model, prompt");
    expect(callPlace(0, 1)).toBeUndefined();
    expect(callPlace(1, 3)).toBe("Call 2 of 3");
  });
});

describe("A system or user message Studio cut for length", () => {
  const cut = (which: "system" | "user") => tryOrigin({ ...CALL, content: { ...CALL.content!, prompt: [
    { role: "system", content: "Be brief and polite, and then the text was cut", ...(which === "system" ? { truncated: true } : {}) },
    { role: "user", content: "Final question, cut", ...(which === "user" ? { truncated: true } : {}) }
  ] } }, AS_WRITTEN);

  it("never writes a cut system message as the agent's instructions", () => {
    const origin = cut("system");
    const edits = { ...startingEdits(origin), system: "Be brief." };
    expect(changedFields(origin, edits).settings).not.toContain("instructions");
    expect(settingsOf(origin, edits)).toEqual({});
    expect("problem" in tryRequest(origin, edits)).toBe(true);
  });

  it("does not send a cut system or user message as if it were whole", () => {
    for (const which of ["system", "user"] as const) {
      const origin = cut(which);
      const edits = { ...startingEdits(origin), [which]: "A different message" };
      const sent = tryRequest(origin, edits);
      expect("problem" in sent && sent.problem).toMatch(/cut/);
    }
  });

  it("still sends a change of model or temperature, with no messages", () => {
    const origin = cut("system");
    expect(tryRequest(origin, { ...startingEdits(origin), model: "other-model", temperature: "0.5" })).toEqual({ request: { model: "other-model", temperature: 0.5 } });
    expect(settingsOf(origin, { ...startingEdits(origin), model: "other-model" })).toEqual({ model: "other-model" });
  });

  it("an untouched try of a cut message is an empty request", () => {
    for (const which of ["system", "user"] as const) {
      const origin = cut(which);
      expect(tryRequest(origin, startingEdits(origin))).toEqual({ request: {} });
    }
  });

  it("does not send a cut user message when only the instructions are edited", () => {
    const origin = cut("user");
    const sent = tryRequest(origin, { ...startingEdits(origin), system: "New instructions" });
    expect("problem" in sent && sent.problem).toMatch(/cut/);
  });
});

describe("An earlier or tool message Studio cut for length", () => {
  const origin = tryOrigin({ ...CALL, content: { ...CALL.content!, prompt: [
    { role: "system", content: "Be helpful" },
    { role: "user", content: "Earlier question" },
    { role: "assistant", content: "Only a prefix", truncated: true },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "lookup_order" }] },
    { role: "tool", content: "A tool result cut short", toolCallId: "c1", truncated: true },
    { role: "user", content: "Final question" }
  ] } }, AS_WRITTEN);

  it("refuses to send when an earlier assistant message was cut and the instructions changed", () => {
    const sent = tryRequest(origin, { ...startingEdits(origin), system: "Be brief." });
    expect("problem" in sent && sent.problem).toMatch(/earlier message/);
  });

  it("refuses to send when a tool result was cut and an earlier message was edited", () => {
    const edits = { ...startingEdits(origin), earlier: { 1: "Another earlier question" } };
    const sent = tryRequest(origin, edits);
    expect("problem" in sent && sent.problem).toMatch(/earlier message/);
  });

  it("a cut earlier message still allows a model-only change", () => {
    expect(tryRequest(origin, { ...startingEdits(origin), model: "other-model" })).toEqual({ request: { model: "other-model" } });
  });

  it("says one plain line: change only the model or temperature, or undo the message edits", () => {
    const sent = tryRequest(origin, { ...startingEdits(origin), system: "Be brief." });
    expect("problem" in sent && sent.problem).toBe("Studio cut an earlier message for length, so this try can't send the prompt. Change only the model or temperature, or undo your edits to the messages.");
  });
});
