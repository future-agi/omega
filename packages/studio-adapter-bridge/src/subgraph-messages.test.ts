// Deterministic wire checks; real SDK/child attribution is proved by the Python harness.
import { describe, expect, it } from "vitest";
import { BridgeProtocolError, parseFrame } from "./protocol.js";

const task = "3a681455-1a65-4999-a274-5aa210bac54b";

describe("LangGraph subgraph message namespaces", () => {
  it("R32-MESSAGE-NAMESPACE preserves raw ordered SDK namespace components", () => {
    for (const namespace of [
      [`nested:${task}`],
      [`nested:${task}`, "leaf:other-task"],
      ["node with spaces:task-a", "葉:task-b"],
      ["nested:task:with-colons"],
      ["n:" + "x".repeat(1022)],
      []
    ]) {
      const frame = { kind: "message", text: "a token", namespace };
      expect(parseFrame("message", { ...frame, future: true })).toEqual(frame);
      expect(parseFrame("message", parseFrame("message", frame))).toEqual(frame);
    }
  });

  it("R32-MESSAGE-ORDER keeps token order and distinct sibling/deep namespaces", () => {
    const frames = [
      { kind: "message", text: "before " },
      { kind: "message", text: "first ", namespace: [`nested:${task}`] },
      { kind: "message", text: "second", namespace: [`nested:${task}`] },
      { kind: "message", text: "deeper", namespace: [`nested:${task}`, "leaf:child-task"] },
      { kind: "message", text: "sibling", namespace: ["nested:another-task"] },
      { kind: "message", text: " after" }
    ];
    expect(frames.map(frame => parseFrame("message", frame))).toEqual(frames);
  });

  it.each([
    { name: "undefined own field", namespace: undefined },
    { name: "null", namespace: null },
    { name: "string instead of array", namespace: "nested:task" },
    { name: "boolean", namespace: true },
    { name: "object", namespace: { 0: "nested:task" } },
    { name: "non-string component", namespace: ["nested:task", 1] },
    { name: "null component", namespace: [null] },
    { name: "nested array", namespace: [["nested:task"]] },
    { name: "sparse array", namespace: Array<string>(1) },
    { name: "empty component", namespace: [""] },
    { name: "node without task", namespace: ["nested"] },
    { name: "empty task", namespace: ["nested:"] },
    { name: "empty node", namespace: [":task"] },
    { name: "joined path instead of component", namespace: ["nested:task|leaf:task"] },
    { name: "newline", namespace: ["nested:ta\nsk"] },
    { name: "NUL", namespace: ["nested:ta\u0000sk"] },
    { name: "DEL", namespace: ["nested:ta\u007fsk"] },
    { name: "format character", namespace: ["nested:ta" + String.fromCharCode(0x200b) + "sk"] },
    { name: "nonprinting separator", namespace: ["nested:ta" + String.fromCharCode(0x00a0) + "sk"] },
    { name: "component over namespace bound", namespace: ["n:" + "x".repeat(1023)] },
    { name: "joined path over namespace bound", namespace: ["n:" + "x".repeat(510), "m:" + "x".repeat(510)] }
  ])("R32-MESSAGE-INVALID rejects $name", ({ namespace }) => {
    expect(() => parseFrame("message", { text: "token", namespace })).toThrow(BridgeProtocolError);
  });

  it("R32-MESSAGE-ROOT-BYTES leaves legacy root frames byte-identical", () => {
    for (const text of ["", "hello", "two\nlines", "雪"]) {
      const expected = JSON.stringify({ kind: "message", text });
      const parsed = parseFrame("message", { text, future: true });
      expect(JSON.stringify(parsed)).toBe(expected);
      expect(Object.hasOwn(parsed!, "namespace")).toBe(false);
    }
  });

  it("R32-MESSAGE-OWN-FIELD ignores inherited namespace without changing the root frame", () => {
    for (const namespace of [["nested:task"], null, "invalid"]) {
      const body = Object.assign(Object.create({ namespace }) as object, { text: "root" });
      const parsed = parseFrame("message", body);
      expect(JSON.stringify(parsed)).toBe('{"kind":"message","text":"root"}');
      expect(Object.hasOwn(parsed!, "namespace")).toBe(false);
    }
  });

  it("R32-MESSAGE-TEXT-CONTROL still requires own string text with a valid namespace", () => {
    for (const text of [undefined, null, 1, {}, []]) {
      expect(() => parseFrame("message", { text, namespace: ["nested:task"] })).toThrow(BridgeProtocolError);
    }
    const body = Object.assign(Object.create({ text: "inherited" }) as object, { namespace: ["nested:task"] });
    expect(() => parseFrame("message", body)).toThrow(BridgeProtocolError);
  });
});
