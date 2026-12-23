import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RuntimeContext, ToolApprovalRequest } from "@omega/core";
import { createCodeWorkerForgedToolApprover } from "../code-worker-forged-tool-approval.js";
import { assertMeasurement, cp, emitMeasurements, measure, payload, probes } from "./approval-sanitize-test-support.js";

beforeEach(() => { vi.stubEnv("NO_COLOR", "1"); vi.stubEnv("OMEGA_OFFLINE", "1"); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(emitMeasurements);
for (const field of ["NAME", "ARGUMENTS"] as const) for (const probe of probes) {
  const id = `AS-F-${field}-${probe.id}`;
  it(id, async () => {
    // Name bounding is 120 characters AFTER JSON escaping. Exercise long classes one code point
    // at a time so truncation cannot make a missing end marker look like a sanitizer defect.
    const variants = field === "NAME" && (probe.id === "H05" || probe.id === "H06")
      ? probe.points.map((point) => ({ ...probe, value: cp(point), points: [point] })) : [probe];
    for (const [index, variant] of variants.entries()) {
      const stdin = Object.assign(new PassThrough(), { isTTY: true });
      let card = "";
      const stdout = Object.assign(new Writable({ write(chunk: Buffer | string, _enc, done) {
        const text = chunk.toString();
        if (text.includes("Safety approval required")) card += text;
        if (text.includes("Choice: ")) setTimeout(() => stdin.write("n" + cp(13)), 250);
        done();
      } }), { isTTY: true });
      const request: ToolApprovalRequest = { id: "fixture", callId: "fixture", reason: "fixture", risk: "high",
        toolName: (field === "NAME" ? payload(variant) : "fixture_tool") as ToolApprovalRequest["toolName"],
        arguments: field === "ARGUMENTS" ? { query: payload(variant) } : {},
        annotations: { metadata: { forged: true, codeSha256: "b".repeat(64) } } };
      try {
        const decision = await createCodeWorkerForgedToolApprover({ policy: "ask",
          terminal: { stdin, stdout, answerTimeoutMs: 3000 } }).approveTool(request, {} as RuntimeContext);
        expect(!decision.approved && card.length > 0, `${id}: governed producer rendered and denied`).toBe(true);
        assertMeasurement(measure(`${id}-V${index}`, "forged-card", field, variant, card));
      } finally { stdin.destroy(); stdout.destroy(); }
    }
  }, 15_000);
}
