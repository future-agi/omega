import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { trimMessages } from "./trim-messages.js";
import type { ContentPart, JsonObject, Message, ToolCall } from "./types.js";

// Keep RED collectable: an absent implementation fails named assertions, not module resolution.
let api: typeof import("./message-utilities.js");
beforeAll(async () => {
  if (existsSync(new URL("./message-utilities.ts", import.meta.url))) {
    const path = "./message-utilities.js";
    api = await import(path) as typeof api;
  } else {
    const missing = (): never => { throw new Error("message utilities implementation is absent"); };
    api = {
      filterMessages: missing, mergeMessageRuns: missing, toOpenAIMessages: missing, toAnthropicMessages: missing,
      countTokensApproximately: missing, MessageUtilityError: class extends Error {} as never
    } as unknown as typeof api;
  }
});

const user = (content: string, extra: Partial<Message> = {}): Message => ({ role: "user", content, ...extra });
const assistant = (content: string, extra: Partial<Message> = {}): Message => ({ role: "assistant", content, ...extra });
const call = (id: string, name = "lookup", args: JsonObject = {}): ToolCall => ({ id, name, arguments: args });
const result = (id: string, content = `result ${id}`): Message => ({ role: "tool", toolCallId: id, content });
const text = (value: string): ContentPart => ({ type: "text", text: value });
const failure = (run: () => unknown): { code?: string; index?: number; partIndex?: number; message: string } => {
  try {
    run();
  } catch (error) {
    return error as { code?: string; index?: number; partIndex?: number; message: string };
  }
  throw new Error("expected a throw");
};

describe("filterMessages", () => {
  it("filterMessages keeps a message matching any include list and drops any exclude match", () => {
    const messages: Message[] = [
      { role: "system", content: "rules", id: "s1" },
      user("hi", { name: "ada", id: "u1" }),
      assistant("hello", { name: "bot", id: "a1" }),
      user("again", { name: "bob", id: "u2" })
    ];
    expect(api.filterMessages(messages, { includeRoles: ["user"] })).toEqual([messages[1], messages[3]]);
    expect(api.filterMessages(messages, { includeRoles: ["system"], includeNames: ["bot"] })).toEqual([messages[0], messages[2]]);
    expect(api.filterMessages(messages, { includeIds: ["u2"] })).toEqual([messages[3]]);
    expect(api.filterMessages(messages, { excludeRoles: ["system"], excludeNames: ["bob"] })).toEqual([messages[1], messages[2]]);
    expect(api.filterMessages(messages, { includeRoles: ["user"], excludeIds: ["u1"] })).toEqual([messages[3]]);
    expect(api.filterMessages(messages, {})).toEqual(messages);
    expect(api.filterMessages(messages)[0]).toBe(messages[0]);
  });

  it("filterMessages with excludeToolCalls true drops tool results and strips tool calls", () => {
    const messages: Message[] = [
      user("find it"),
      assistant("looking", { toolCalls: [call("c1")] }),
      result("c1"),
      assistant("", { toolCalls: [call("c2")] }),
      result("c2"),
      assistant("found")
    ];
    const out = api.filterMessages(messages, { excludeToolCalls: true });
    expect(out).toEqual([user("find it"), assistant("looking"), assistant("found")]);
    expect(Object.hasOwn(out[1]!, "toolCalls")).toBe(false);
    expect(messages[1]!.toolCalls).toHaveLength(1);
  });

  it("filterMessages with an id list removes only those calls and their results", () => {
    const messages: Message[] = [
      assistant("two calls", { toolCalls: [call("c1"), call("c2")] }),
      result("c1"),
      result("c2"),
      assistant("", { toolCalls: [call("c3")] }),
      result("c3")
    ];
    const out = api.filterMessages(messages, { excludeToolCalls: ["c1", "c3"] });
    expect(out).toEqual([assistant("two calls", { toolCalls: [call("c2")] }), result("c2")]);
  });

  it("filterMessages repairs orphaned tool pairs by default and leaves them when repairToolPairs is false", () => {
    const messages: Message[] = [
      user("go"),
      assistant("", { toolCalls: [call("c1"), call("c2")] }),
      result("c1"),
      assistant("", { toolCalls: [call("c3")] })
    ];
    const orphanResult: Message[] = [user("go"), result("gone"), assistant("ok")];
    expect(api.filterMessages(messages)).toEqual(messages);
    expect(api.filterMessages(orphanResult)).toEqual([user("go"), assistant("ok")]);
    expect(api.filterMessages(messages, { repairToolPairs: false })).toEqual(messages);
    expect(api.filterMessages(orphanResult, { repairToolPairs: false })).toEqual(orphanResult);
    const dropped = api.filterMessages([assistant("call", { id: "a" , toolCalls: [call("c1")] }), result("c1")], { excludeIds: ["a"] });
    expect(dropped).toEqual([]);
  });

  it("filterMessages keeps a pending tool call and removes a call whose result the filter dropped", () => {
    const messages: Message[] = [
      user("go"),
      assistant("", { toolCalls: [call("c1"), call("c2")] }),
      { ...result("c1"), id: "r1" },
      result("c2"),
      assistant("", { toolCalls: [call("c3")] })
    ];
    expect(api.filterMessages(messages)).toEqual(messages);
    expect(api.filterMessages(messages)[4]).toBe(messages[4]);
    expect(api.filterMessages(messages, { excludeIds: ["r1"] })).toEqual([user("go"), assistant("", { toolCalls: [call("c2")] }), result("c2"), messages[4]]);
    expect(api.filterMessages(messages, { excludeRoles: ["tool"] })).toEqual([user("go"), messages[4]]);
  });
});

describe("mergeMessageRuns", () => {
  it("mergeMessageRuns joins consecutive same-role strings with the separator", () => {
    const messages = [user("one", { id: "first" }), user("two"), assistant("three"), user("four")];
    expect(api.mergeMessageRuns(messages)).toEqual([user("one\ntwo", { id: "first" }), assistant("three"), user("four")]);
    expect(api.mergeMessageRuns(messages, { separator: " | " })[0]).toEqual(user("one | two", { id: "first" }));
    expect(api.mergeMessageRuns(messages, { separator: "" })[0]!.content).toBe("onetwo");
    expect(messages[0]!.content).toBe("one");
  });

  it("mergeMessageRuns concatenates parts and tool calls but never merges tool messages or different names", () => {
    const out = api.mergeMessageRuns([
      user("a", { name: "ada" }),
      user("b", { name: "bob" }),
      { role: "user", content: [text("x")], name: "bob" },
      assistant("calls", { toolCalls: [call("c1")], createdAt: "2026-01-01T00:00:00Z", metadata: { first: true } }),
      assistant("more", { toolCalls: [call("c2")], metadata: { second: true } }),
      result("c1"),
      result("c2")
    ]);
    expect(out).toHaveLength(5);
    expect(out[0]).toEqual(user("a", { name: "ada" }));
    expect(out[1]).toEqual({ role: "user", name: "bob", content: [text("b"), text("\n"), text("x")] });
    expect(out[2]).toEqual(assistant("calls\nmore", { toolCalls: [call("c1"), call("c2")], createdAt: "2026-01-01T00:00:00Z", metadata: { first: true } }));
    expect(out.slice(3)).toEqual([result("c1"), result("c2")]);
  });
});

describe("toOpenAIMessages", () => {
  it("toOpenAIMessages maps tool calls, tool results, images and the developer role", () => {
    const messages: Message[] = [
      { role: "developer", content: "be brief" },
      { role: "user", name: "ada", content: [text("look"), { type: "image", url: "https://example.test/a.png", imageDetail: "original" }, { type: "image", data: "QUJD", mimeType: "image/jpeg", imageDetail: "low" }] },
      { role: "user", content: [text("one"), text("two")] },
      assistant("checking", { toolCalls: [call("c1", "lookup", { q: "x" })] }),
      result("c1", "found"),
      { role: "tool", name: "legacy", content: [text("by name")] },
      { role: "user", content: [{ type: "file", data: "UERG", mimeType: "application/pdf", filename: "a.pdf" }, { type: "event", name: "clicked", payload: { id: 1 } }] }
    ];
    const out = api.toOpenAIMessages(messages);
    expect(out[0]).toEqual({ role: "system", content: "be brief" });
    expect(out[1]).toEqual({ role: "user", name: "ada", content: [
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "https://example.test/a.png", detail: "auto" } },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD", detail: "low" } }
    ] });
    expect(out[2]).toEqual({ role: "user", content: "one\ntwo" });
    expect(out[3]).toEqual({ role: "assistant", content: "checking", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }] });
    expect(out[4]).toEqual({ role: "tool", tool_call_id: "c1", content: "found" });
    expect(out[5]).toEqual({ role: "tool", tool_call_id: "legacy", content: "by name" });
    expect(out[6]).toEqual({ role: "user", content: [
      { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,UERG" } },
      { type: "text", text: "clicked: {\"id\":1}" }
    ] });
    expect(api.toOpenAIMessages(messages.slice(0, 1), { developerRole: "developer" })[0]).toEqual({ role: "developer", content: "be brief" });
    expect(api.toOpenAIMessages([messages[2]!], { textFormat: "block" })[0]).toEqual({ role: "user", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] });
  });

  it("toOpenAIMessages never sends metadata, createdAt or providerMetadata", () => {
    const out = api.toOpenAIMessages([
      user("hi", { id: "u1", createdAt: "2026-01-01T00:00:00Z", metadata: { secret: "m" } }),
      assistant("ok", { toolCalls: [{ ...call("c1"), providerMetadata: { sig: "p" } }], metadata: { secret: "m" } }),
      result("c1")
    ]);
    const body = JSON.stringify(out);
    for (const leak of ["secret", "createdAt", "providerMetadata", "sig", "u1", "metadata"]) expect(body).not.toContain(leak);
    expect(failure(() => api.toOpenAIMessages([{ role: "tool", content: "no id" }])).code).toBe("invalid_message");
    const audio = failure(() => api.toOpenAIMessages([user("a"), { role: "user", content: [text("x"), { type: "audio", data: "QQ==", mimeType: "audio/wav" }] }]));
    expect(audio).toMatchObject({ code: "unsupported_part", index: 1, partIndex: 1 });
  });
});

describe("toAnthropicMessages", () => {
  it("toAnthropicMessages lifts system text and puts parallel tool results in one user turn", () => {
    const out = api.toAnthropicMessages([
      { role: "system", content: "rule one" },
      { role: "developer", content: "rule two" },
      user("find both"),
      assistant("on it", { toolCalls: [call("c1", "a", { n: 1 }), call("c2", "b")] }),
      result("c1", "first"),
      result("c2", "second"),
      user("thanks")
    ]);
    expect(out.system).toBe("rule one\n\nrule two");
    expect(out.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "find both" }] },
      { role: "assistant", content: [{ type: "text", text: "on it" }, { type: "tool_use", id: "c1", name: "a", input: { n: 1 } }, { type: "tool_use", id: "c2", name: "b", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "first" }, { type: "tool_result", tool_use_id: "c2", content: "second" }, { type: "text", text: "thanks" }] }
    ]);
    const separate = api.toAnthropicMessages([user("a"), user("b")], { mergeConsecutive: false });
    expect(separate.messages).toHaveLength(2);
    expect(api.toAnthropicMessages([user("a"), user("b")]).messages).toHaveLength(1);
  });

  it("toAnthropicMessages maps images and pdf files and refuses audio with its indexes", () => {
    const out = api.toAnthropicMessages([{ role: "user", content: [
      { type: "image", url: "https://example.test/a.png" },
      { type: "image", data: "QUJD" },
      { type: "image", data: "QUJD", mimeType: "image/webp" },
      { type: "file", data: "UERG", mimeType: "application/pdf", filename: "doc.pdf" },
      { type: "file", url: "https://example.test/b.pdf", mimeType: "application/pdf" },
      { type: "file", data: "aGVsbG8=", mimeType: "text/plain", filename: "n.txt" }
    ] }]);
    expect(out.messages[0]!.content).toEqual([
      { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
      { type: "image", source: { type: "base64", media_type: "image/webp", data: "QUJD" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "UERG" }, title: "doc.pdf" },
      { type: "document", source: { type: "url", url: "https://example.test/b.pdf" } },
      { type: "document", source: { type: "text", media_type: "text/plain", data: "hello" }, title: "n.txt" }
    ]);
    const toolWithImage = api.toAnthropicMessages([assistant("", { toolCalls: [call("c1")] }), { role: "tool", toolCallId: "c1", content: [text("see"), { type: "image", data: "QUJD" }] }]);
    expect(toolWithImage.messages[1]!.content).toEqual([{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "see" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }] }]);
    expect(failure(() => api.toAnthropicMessages([user("a"), { role: "user", content: [text("x"), { type: "audio", data: "QQ==" }] }]))).toMatchObject({ code: "unsupported_part", index: 1, partIndex: 1 });
    expect(failure(() => api.toAnthropicMessages([{ role: "user", content: [{ type: "file", data: "QQ==", mimeType: "application/zip" }] }]))).toMatchObject({ code: "unsupported_part", index: 0, partIndex: 0 });
  });

  it("toOpenAIMessages and toAnthropicMessages refuse a binary part in a text-only position with its indexes", () => {
    const image: ContentPart = { type: "image", data: "QUJD", mimeType: "image/png" };
    const toolResult: Message[] = [assistant("", { toolCalls: [call("c1")] }), { role: "tool", toolCallId: "c1", content: [text("see"), image] }];
    expect(failure(() => api.toOpenAIMessages(toolResult))).toMatchObject({ code: "unsupported_part", index: 1, partIndex: 1 });
    expect(failure(() => api.toAnthropicMessages([user("a"), { role: "system", content: [text("rules"), image] }]))).toMatchObject({ code: "unsupported_part", index: 1, partIndex: 1 });
  });

  it("toAnthropicMessages copies tool_use input so editing the body leaves the conversation unchanged", () => {
    const args: JsonObject = { q: "x", nested: { n: 1 } };
    const out = api.toAnthropicMessages([assistant("", { toolCalls: [call("c1", "lookup", args)] })]);
    const content = out.messages[0]!.content as JsonObject[];
    expect(content).toEqual([{ type: "tool_use", id: "c1", name: "lookup", input: { q: "x", nested: { n: 1 } } }]);
    expect(content[0]!.input).not.toBe(args);
  });
});

describe("countTokensApproximately", () => {
  it("countTokensApproximately adds per-message overhead and a fixed cost per media part", () => {
    expect(api.countTokensApproximately([user("abcd")])).toBe(1 + 3);
    expect(api.countTokensApproximately([user("abcde")])).toBe(2 + 3);
    expect(api.countTokensApproximately([user("abcd", { name: "abcd" })])).toBe(2 + 3);
    expect(api.countTokensApproximately([user("abcd", { name: "abcd" })], { countName: false })).toBe(1 + 3);
    const huge = "A".repeat(1_000_000);
    expect(api.countTokensApproximately([{ role: "user", content: [text("abcd"), { type: "image", data: huge, mimeType: "image/png" }] }])).toBe(1 + 3 + 85);
    expect(api.countTokensApproximately([{ role: "user", content: [{ type: "file", url: "https://example.test/x" }, { type: "audio", data: huge }] }], { tokensPerMediaPart: 10, extraTokensPerMessage: 0 })).toBe(20);
    expect(api.countTokensApproximately([assistant("", { toolCalls: [call("c1", "abcd", { q: "xy" })] })], { extraTokensPerMessage: 0 })).toBe(Math.ceil((4 + "{\"q\":\"xy\"}".length) / 4));
    expect(api.countTokensApproximately([{ role: "user", content: [{ type: "event", name: "ab", payload: { k: 1 } }] }], { extraTokensPerMessage: 0, charsPerToken: 1 })).toBe(2 + "{\"k\":1}".length);
    expect(api.countTokensApproximately([user("abcd")], { charsPerToken: 2, extraTokensPerMessage: 0 })).toBe(2);
  });

  it("countTokensApproximately counts an empty list as zero and works as a trimMessages tokenCounter", () => {
    expect(api.countTokensApproximately([])).toBe(0);
    const history = [user("aaaa"), assistant("bbbb"), user("cccc")];
    const kept = trimMessages(history, { maxTokens: 8, tokenCounter: (messages) => api.countTokensApproximately(messages) });
    expect(kept).toEqual(history.slice(-2));
  });
});

describe("validation", () => {
  it("a non-boolean or unknown enum option throws invalid_option", () => {
    const bad: Array<() => unknown> = [
      () => api.filterMessages([], { repairToolPairs: "false" as unknown as boolean }),
      () => api.filterMessages([], { excludeToolCalls: 1 as unknown as boolean }),
      () => api.filterMessages([], { includeRoles: ["robot" as never] }),
      () => api.filterMessages([], { includeNames: [""] }),
      () => api.filterMessages([], { includeIds: ["x".repeat(257)] }),
      () => api.filterMessages([], { excludeIds: "u1" as unknown as string[] }),
      () => api.mergeMessageRuns([], { separator: "x".repeat(65) }),
      () => api.mergeMessageRuns([], { separator: 1 as unknown as string }),
      () => api.toOpenAIMessages([], { developerRole: "admin" as never }),
      () => api.toOpenAIMessages([], { textFormat: "xml" as never }),
      () => api.toAnthropicMessages([], { mergeConsecutive: 1 as unknown as boolean }),
      () => api.countTokensApproximately([], { charsPerToken: 0 }),
      () => api.countTokensApproximately([], { charsPerToken: Number.NaN }),
      () => api.countTokensApproximately([], { extraTokensPerMessage: -1 }),
      () => api.countTokensApproximately([], { tokensPerMediaPart: 10_001 }),
      () => api.countTokensApproximately([], { countName: "yes" as unknown as boolean }),
      () => api.countTokensApproximately([], 5 as unknown as object)
    ];
    for (const [i, run] of bad.entries()) expect(failure(run).code, `case ${i}`).toBe("invalid_option");
    expect(() => api.countTokensApproximately([], { charsPerToken: 0.5, extraTokensPerMessage: 0, tokensPerMediaPart: 0 })).not.toThrow();
    expect(() => api.filterMessages([], { includeRoles: [] })).not.toThrow();
    expect(failure(() => api.filterMessages([{ role: "robot", content: "x" } as unknown as Message, user("a")]))).toMatchObject({ code: "invalid_message", index: 0 });
    expect(failure(() => api.filterMessages([user("a"), { role: "user" } as unknown as Message]))).toMatchObject({ code: "invalid_message", index: 1 });
    expect(failure(() => api.countTokensApproximately([{ role: "user", content: [{ type: "sticker" } as unknown as ContentPart] }]))).toMatchObject({ code: "invalid_message", index: 0, partIndex: 0 });
    expect(failure(() => api.filterMessages("nope" as unknown as Message[])).code).toBe("invalid_message");
  });

  it("an over-cap message list throws too_large", () => {
    const many = Array.from({ length: 10_001 }, () => user("x"));
    expect(failure(() => api.filterMessages(many)).code).toBe("too_large");
    expect(failure(() => api.countTokensApproximately(many)).code).toBe("too_large");
    expect(api.countTokensApproximately(many.slice(1))).toBe(10_000 * 4);
    const parts = Array.from({ length: 1_001 }, () => text("x"));
    expect(failure(() => api.toOpenAIMessages([{ role: "user", content: parts }]))).toMatchObject({ code: "too_large", index: 0 });
    const names = Array.from({ length: 1_001 }, (_, i) => `n${i}`);
    expect(failure(() => api.filterMessages([], { includeNames: names })).code).toBe("too_large");
    expect(() => api.filterMessages([], { includeNames: names.slice(1) })).not.toThrow();
  });

  it("ignores options inherited from an Object.create base and never mutates the input", () => {
    const base = { includeRoles: ["assistant"], separator: "XX", developerRole: "developer", textFormat: "block", mergeConsecutive: false, countName: false, tokensPerMediaPart: 1 };
    const inherited = Object.create(base) as object;
    const messages = [user("a"), user("b"), { role: "developer", content: "d" } as Message];
    expect(api.filterMessages(messages, inherited)).toEqual(messages);
    expect(api.mergeMessageRuns(messages, inherited)[0]!.content).toBe("a\nb");
    expect(api.toOpenAIMessages(messages, inherited)[2]).toEqual({ role: "system", content: "d" });
    expect(api.toAnthropicMessages(messages, inherited).messages).toHaveLength(1);
    expect(api.countTokensApproximately([user("abcd", { name: "abcd" })], inherited)).toBe(2 + 3);
    const inheritedMessage = Object.create({ role: "user", content: "inherited" }) as Message;
    expect(failure(() => api.filterMessages([inheritedMessage])).code).toBe("invalid_message");

    const frozen = Object.freeze(messages.map((m) => Object.freeze({ ...m })));
    const snapshot = JSON.stringify(frozen);
    api.filterMessages(frozen, { excludeToolCalls: true });
    api.mergeMessageRuns(frozen);
    api.toOpenAIMessages(frozen);
    api.toAnthropicMessages(frozen);
    api.countTokensApproximately(frozen);
    expect(JSON.stringify(frozen)).toBe(snapshot);
  });

  it("errors carry code and indexes only, never message text", () => {
    const secret = "needle-private-text";
    const bad = [user(secret, { name: secret, id: secret }), { role: "user", content: [{ type: "audio", data: secret }] } as Message];
    const cases: Array<() => unknown> = [
      () => api.toOpenAIMessages(bad),
      () => api.toAnthropicMessages(bad),
      () => api.filterMessages(bad, { includeNames: [secret.repeat(100)] }),
      () => api.mergeMessageRuns([...bad, { role: "robot", content: secret } as unknown as Message])
    ];
    for (const run of cases) {
      const error = failure(run);
      expect(error.message).not.toContain(secret);
      expect(Object.keys(error).sort()).not.toContain("content");
      expect(error).toBeInstanceOf(api.MessageUtilityError);
      expect(error).toMatchObject({ name: "MessageUtilityError" });
    }
    expect(failure(() => api.toOpenAIMessages(bad))).toMatchObject({ code: "unsupported_part", index: 1, partIndex: 0 });
  });
});
