import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, OmegaRuntime, type AgentSpec } from "./index.js";

/**
 * `RunOutput.memoriesWritten` holds nothing of a masked value (lead rulings 193 (2) and 284).
 *
 * At c321bea44 a run whose automatic write masked an e-mail address and a card number returned the stored record with
 * its guard findings, and each finding's `redactedPreview` held the value's first 4 characters (`ada.…(24 chars)`,
 * `4111…(16 digits)`). At b35cd76bb each kept `valueLength` and `valueHash`, an unkeyed SHA-256 prefix of the value
 * (ruling 284: never store a hash of personal or secret data). Now each keeps its kind and location only: detector,
 * class, field, and the label's start in the stored text (ruling 316 Q8).
 */

const EMAIL = "ada.lovelace@example.com";
const CARD = ["4111", "1111", "1111", "1111"].join(" ");
/** A random id can hold 4111 by chance. Only a whole UUID is taken out, which no card number can be. */
const withoutIds = (text: string) => text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const chat: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  instructions: "Answer briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
};

describe("the runtime's stored findings", () => {
  it("memoriesWritten and the stored record hold each masked value's kind and location, and no hash, length or prefix of it", async () => {
    const memory = new InMemoryMemoryStore();
    const output = await new OmegaRuntime({ memory }).run(chat, { input: `Bill ${EMAIL}, card ${CARD}.`, sessionId: "s1" });

    const [written] = output.memoriesWritten;
    const findings = ((written?.metadata?.memoryGuard as { findings?: Record<string, unknown>[] } | undefined)?.findings ?? [])
      .filter((finding) => finding.class === "pii");
    // `start` is where each label begins in the stored text (lead ruling 316 Q8), never an offset in the text as given.
    expect(written?.content).toBe("Bill [REDACTED:pii.email], card [REDACTED:pii.credit-card].");
    expect(findings).toEqual([
      { detector: "pii.email", class: "pii", field: "text", start: 5 },
      { detector: "pii.credit-card", class: "pii", field: "text", start: written!.content.indexOf("[REDACTED:pii.credit-card]") }
    ]);

    const printed = [JSON.stringify(output.memoriesWritten), JSON.stringify(await memory.list())];
    for (const text of printed) {
      expect(text).not.toContain("ada.");
      expect(withoutIds(text)).not.toContain("4111");
      expect(text).not.toMatch(/…\(\d+ (?:chars|digits)\)/);
      for (const value of [EMAIL, CARD]) expect(text).not.toContain(sha256(value).slice(0, 12));
      expect(text).not.toContain("valueHash");
    }
    expect(output.memoriesMasked?.[0]?.kinds).toEqual(["pii.email", "pii.credit-card"]);
  });
});
