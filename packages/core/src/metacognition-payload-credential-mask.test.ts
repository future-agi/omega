import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildMetacognitionPayload, summarizeEpisodeMessage } from "./metacognition-payload.js";
import {
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
  secretValueSpellingsOf
} from "./provider-secret-mask.js";
import type { Message } from "./types.js";

// Synthetic credential, assembled at runtime so no scanner mistakes it for a real key.
const KEY = ["sk", "synthetic", "c2meta", "0123456789abcdef"].join("-");

function expectNoKey(text: string): void {
  for (const spelling of secretValueSpellingsOf(KEY)) expect(text).not.toContain(spelling);
  // A clipped evidence line must not carry a leading fragment of the credential either.
  expect(text).not.toContain(KEY.slice(0, 16));
}

beforeEach(() => {
  resetKnownSecretValuesSourcesForTests();
  registerKnownSecretValuesSource(() => [KEY]);
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

describe("metacognition monitor evidence masks known credentials before flattening", () => {
  it("a tool result line carries no raw credential and user text is kept", () => {
    const messages: Message[] = [
      { role: "user", content: "read the config file" },
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: ".env" } }] },
      { role: "tool", toolCallId: "call-1", name: "read_file", content: `OPENAI_API_KEY=${KEY}\nDEBUG=1` },
      { role: "tool", toolCallId: "call-2", name: "read_file", content: [{ type: "text", text: `${"x".repeat(150)} ${KEY}` }] }
    ];
    const payload = buildMetacognitionPayload({ goal: "inspect settings", constraints: [], messages, lastAction: "read_file" });
    const evidence = payload.admitted.join("\n");
    expectNoKey(evidence);
    expect(evidence).toContain("tool read_file: OPENAI_API_KEY=[redacted]");
    expect(evidence).toContain("user: read the config file");
    const line = summarizeEpisodeMessage(messages[2]!);
    expect(line).toBeDefined();
    expectNoKey(line!);
  });
});
