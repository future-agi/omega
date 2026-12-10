import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { afterAll, expect, it } from "vitest";
import { WARNING, emitMeasurements, fixtureSandbox, lineCard, prepareLineCard, measure, payload, probes } from "./approval-sanitize-test-support.js";

// Use a fresh undecided store with the real production trust posture.
const trustHome = mkdtempSync(join(tmpdir(), "approval-sanitize-trust-"));
afterAll(() => rmSync(trustHome, { recursive: true, force: true }));

// The hidden character lies outside the visible preview. These are warning-provenance cases,
// not claims that a zero RAW count proves this portion was displayed or sanitized.
for (const producer of ["MCPARGS", "WRITEADDED", "EDITNEW"] as const) for (const probe of probes) {
  const id = `AS-C-${producer}-${probe.id}`;
  it(id, async () => {
    const value = producer === "MCPARGS" ? "ordinary".repeat(20) + payload(probe)
      : Array.from({ length: 85 }, (_, n) => `ordinary row ${n}`).join("\n") + "\n" + payload(probe);
    const fixture = prepareLineCard(producer, value);
    const gate = makeChatApproveTool(fixture.io, true, fixtureSandbox(fixture.input), false, () => [],
      undefined, undefined, undefined, undefined,
      directoryTrustAutoApprovalGate({ workspaceRoot: fixture.input.workspace, env: { OMEGA_HOME: trustHome } }));
    const rendered = await lineCard(fixture, gate);
    expect(rendered.includes("ordinary"), `${id}: real capped card displayed ordinary rows`).toBe(true);
    const row = measure(id, "preview-cap", producer, probe, rendered);
    expect(row.unsafeCount === 0, `${id}: capped visible rows contain no unsafe code point`).toBe(true);
    expect(rendered.includes(WARNING) === (probe.id !== "P0"), `${id}: hidden source character still triggers fixed warning`).toBe(true);
  });
}
afterAll(emitMeasurements);
