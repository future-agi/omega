import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { afterAll, afterEach, beforeEach, it, vi } from "vitest";
import { assertMeasurement, emitMeasurements, fixtureSandbox, lineCard, prepareLineCard, lineProducers, measure, payload, probes } from "./approval-sanitize-test-support.js";

// Use a fresh undecided store with the real production trust posture.
const trustHome = mkdtempSync(join(tmpdir(), "approval-sanitize-trust-"));
afterAll(() => rmSync(trustHome, { recursive: true, force: true }));

beforeEach(() => { vi.stubEnv("NO_COLOR", "1"); vi.stubEnv("OMEGA_OFFLINE", "1"); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(emitMeasurements);
for (const producer of lineProducers) for (const probe of probes) {
  const id = `AS-L-${producer}-${probe.id}`;
  it(id, async () => {
    const fixture = prepareLineCard(producer, payload(probe));
    const gate = makeChatApproveTool(fixture.io, true, fixtureSandbox(fixture.input), false, () => [],
      undefined, undefined, undefined, undefined,
      directoryTrustAutoApprovalGate({ workspaceRoot: fixture.input.workspace, env: { OMEGA_HOME: trustHome } }));
    const rendered = await lineCard(fixture, gate);
    const surface = producer.startsWith("WRITE") ? "edit-diff-line" : "line-card";
    assertMeasurement(measure(id, surface, producer, probe, rendered));
  });
}
