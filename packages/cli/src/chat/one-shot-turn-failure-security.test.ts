import { describe, expect, it } from "vitest";
import { buildOneShotTurnFailure, formatOneShotTurnFailure, oneShotFailureDetail } from "./one-shot-turn-failure.js";
import { renderFailedTurnOutput } from "./turn-output.js";
import { truncateText } from "./utils.js";

// These are deliberately fake credentials, never provider keys.
const fixtures = [
  { name: "assignment", message: "password=omega-fixture-abc", secret: "omega-fixture-abc" },
  { name: "JSON apiKey", message: '{"apiKey":"omega-fixture-json-value","error":"request rejected"}', secret: "omega-fixture-json-value" },
  { name: "key-shaped value", message: "request rejected: sk-omegaFixtureFakeKey0123456789", secret: "sk-omegaFixtureFakeKey0123456789" },
  { name: "provider JSON message assignment", message: 'Model provider fixture failed: 401 {"error":{"message":"password=omega-fixture-abc"}}', secret: "omega-fixture-abc" },
  { name: "provider JSON message key", message: 'Model provider fixture failed: 401 {"error":{"message":"Incorrect API key provided: sk-omegaFixtureFakeKey0123456789"}}', secret: "sk-omegaFixtureFakeKey0123456789" }
];
const context = { backend: "ollama", model: "fixture-model" };

function humanOutput(message: string): string {
  const chunks: string[] = [];
  renderFailedTurnOutput({
    io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
    json: false,
    turn: 1,
    line: "hello",
    message,
    oneShot: context
  });
  return chunks.join("");
}

describe("one-shot human failure credential safety", () => {
  it.each(fixtures)("redacts $name in the built and formatted failure", ({ message, secret }) => {
    const failure = buildOneShotTurnFailure({ ...context, message });
    expect(oneShotFailureDetail(message)).not.toContain(secret);
    expect(failure.cause.detail).not.toContain(secret);
    const formatted = formatOneShotTurnFailure(failure);
    expect(formatted).not.toContain(secret);
    expect(formatted).toContain("[redacted");
    expect(formatted).toContain(`  Fix: ${failure.fix}`);
  });

  it.each(fixtures)("redacts $name through renderFailedTurnOutput with oneShot and json:false", ({ message, secret }) => {
    const output = humanOutput(message);
    expect(output).not.toContain(secret);
    expect(output).toContain("[redacted");
    expect(output).toContain("The message failed:");
  });

  it("preserves a benign provider detail and its complete human output byte for byte", () => {
    const message = "connect ECONNREFUSED 127.0.0.1:11434";
    const failure = buildOneShotTurnFailure({ ...context, message });
    expect(oneShotFailureDetail(message)).toBe(message);
    expect(failure.cause).toEqual({ kind: "unreachable", detail: message });
    expect(failure.fix).toBe("Omega could not reach the ollama server. Start it (`ollama serve`), or point OLLAMA_HOST at it, then run this command again.");
    expect(failure.next).toEqual(["ollama serve"]);
    const expected = [
      "",
      `  ✗ The message failed: ${message}`,
      `  Fix: ${failure.fix}`,
      "  The message was not saved.",
      ""
    ].join("\n");
    expect(formatOneShotTurnFailure(failure)).toBe(expected);
    expect(humanOutput(message)).toBe(expected);
  });

  it("preserves the existing cap for long benign provider text", () => {
    const message = "connect ECONNREFUSED 127.0.0.1:11434; " + "retry after starting the server. ".repeat(15);
    expect(oneShotFailureDetail(message)).toBe(truncateText(message.trim(), 300));
  });

  it("keeps the separately routed JSON error field raw", () => {
    const chunks: string[] = [];
    const message = fixtures[0]!.message;
    renderFailedTurnOutput({
      io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
      json: true, turn: 1, line: "hello", message, oneShot: context
    });
    expect(JSON.parse(chunks.join(""))).toMatchObject({ turn: 1, input: "hello", error: message });
  });
});
