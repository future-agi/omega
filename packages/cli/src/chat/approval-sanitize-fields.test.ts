import { PassThrough } from "node:stream";
import { afterAll, expect, it } from "vitest";
import { requestChatConfirmationOutcome } from "./approval-gate.js";
import type { ChatConfirmRequest } from "./types.js";
import { assertMeasurement, emitMeasurements, measure, payload, probes } from "./approval-sanitize-test-support.js";

// Supplemental public confirmation-boundary checks. These deliberately exercise malformed external
// request fields too; they are NOT counted as model-to-gate producer closure. Producer cases live in
// approval-sanitize-line and the live/managed controller suites.
for (const field of ["command", "tool", "detail", "risk", "factor", "sandbox"] as const) for (const probe of probes) {
  const id = `AS-BND-${field}-${probe.id}`;
  it(id, async () => {
    const value = payload(probe);
    const request: ChatConfirmRequest = { command: "fixture", risk: "high",
      ...(field === "sandbox" ? {} : { [field]: value }) } as ChatConfirmRequest;
    let text = "";
    const stdout = Object.assign(new PassThrough(), { isTTY: true });
    stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); });
    try {
      const result = await requestChatConfirmationOutcome({ stdout, isTty: true, color: false,
        workspace: field === "sandbox" ? value : "/fixture", readControlLine: async () => "n" }, true, request);
      expect(!result.approved, `${id}: actual confirmation branch stayed denied`).toBe(true);
      assertMeasurement(measure(id, "confirmation-boundary", field === "factor" ? "factor-and-reason" : field, probe, text));
      expect(text.includes("choices") && text.includes("Choice:"), `${id}: fixed choice rows remain visible`).toBe(true);
    } finally { stdout.destroy(); }
  });
}
afterAll(emitMeasurements);
