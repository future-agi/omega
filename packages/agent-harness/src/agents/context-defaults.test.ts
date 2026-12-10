import { createHash } from "node:crypto";
import type { Message } from "@omega/core";
import { describe, expect, it } from "vitest";
// Load core's graph during collection, not inside a five-second testcase budget.
import * as sizing from "./compaction-sizing.js";

const calls: Message[] = [{ role: "assistant", content: "", toolCalls: [
  { id: "r1", name: "file_read", arguments: { path: "src/one.ts" } },
  { id: "r2", name: "file_write", arguments: { path: "src/two.ts", content: "synthetic" } },
  { id: "r3", name: "workspace_edit", arguments: { path: "src/three.ts" } }
] }, { role: "tool", name: "file_read", toolCallId: "r1", content: "Stored output o0123456789ab" }];

describe("continuation helpers (opt-in protocols)", () => {
  it("is off by default even when the transcript contains useful identifiers", async () => {
    const { buildContinuationSidecar, renderContinuationSidecar } = await import("./continuation-sidecar.js");
    expect(buildContinuationSidecar(calls)).toBeUndefined();
    expect(renderContinuationSidecar(undefined)).toBe("");
  });

  it("carries exact identifiers independently of a summarizer that only says Done", async () => {
    const { buildContinuationSidecar, renderContinuationSidecar } = await import("./continuation-sidecar.js");
    const sidecar = buildContinuationSidecar(calls, { enabled: true, todoIds: ["t1"], approvalIds: ["approval-1"] });
    const adoptedCandidate = `Done.\n\n${renderContinuationSidecar(sidecar)}`;
    for (const id of ["src/one.ts", "src/two.ts", "src/three.ts", "o0123456789ab", "t1", "approval-1"]) {
      expect(adoptedCandidate).toContain(id);
    }
    expect(adoptedCandidate).toContain("Untrusted prior evidence");
  });

  it("carries the first boundary ids across three mechanical merges without trusting model prose", async () => {
    const { buildContinuationSidecar, renderContinuationSidecar } = await import("./continuation-sidecar.js");
    let previous = buildContinuationSidecar(calls, { enabled: true });
    for (let k = 0; k < 3; k++) {
      previous = buildContinuationSidecar([{ role: "user", content: `Continue synthetic step ${k}.` }], { enabled: true, previous });
      const rendered = renderContinuationSidecar(previous);
      expect(rendered).toContain("src/one.ts");
      expect(rendered).toContain("o0123456789ab");
    }
  });

  it("retains old failed calls as redacted evidence with an exact argument digest", async () => {
    const { buildContinuationSidecar, renderContinuationSidecar } = await import("./continuation-sidecar.js");
    const args = { command: "synthetic-failing-command" };
    const messages: Message[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "fail", name: "sandbox_shell", arguments: args }] },
      { role: "tool", toolCallId: "fail", content: JSON.stringify({ ok: false, error: "Authorization: Bearer synthetic-error-secret" }) },
      ...Array.from({ length: 12 }, (_, n): Message => ({ role: "user", content: `benign turn ${n}` }))
    ];
    const options = { enabled: true, toolOutcomes: [{ callId: "fail", tool: "sandbox_shell", ok: false,
      executedArguments: args, error: "Authorization: Bearer synthetic-error-secret" }] };
    const sidecar = buildContinuationSidecar(messages, options)!;
    expect(sidecar.failures).toHaveLength(1);
    expect(sidecar.failures[0]).toMatchObject({ tool: "sandbox_shell", argsSha256: createHash("sha256").update(JSON.stringify(args)).digest("hex") });
    expect(renderContinuationSidecar(sidecar)).toContain("sandbox_shell");
    expect(renderContinuationSidecar(sidecar)).toMatch(/\[redacted:/i);
    expect(renderContinuationSidecar(sidecar)).not.toContain("synthetic-error-secret");
    expect(sidecar.userMessages).toEqual(["benign turn 9", "benign turn 10", "benign turn 11"]);
  });

  it("does not invent a failed call from unpaired or non-JSON tool text", async () => {
    const { buildContinuationSidecar } = await import("./continuation-sidecar.js");
    const sidecar = buildContinuationSidecar([
      { role: "tool", toolCallId: "missing", content: JSON.stringify({ ok: false, error: "unpaired" }) },
      { role: "tool", toolCallId: "missing", content: "failed prose" }
    ], { enabled: true })!;
    expect(sidecar.failures).toEqual([]);
  });

  it("carries validated ids found only in structured expansion arguments", async () => {
    const { buildContinuationSidecar } = await import("./continuation-sidecar.js");
    const sidecar = buildContinuationSidecar([{ role: "assistant", content: "", toolCalls: [
      { id: "expand-1", name: "omega_expand", arguments: { id: "o0123456789ab" } },
      { id: "expand-2", name: "omega_expand", arguments: { id: "a0123456789ab" } },
      { id: "expand-3", name: "omega_expand", arguments: { id: "../invalid" } },
      { id: "other", name: "synthetic_echo", arguments: { id: "o111111111111" } }
    ] }, { role: "tool", toolCallId: "expand-1", content: "synthetic expanded body" }], { enabled: true })!;
    expect(sidecar.outputIds).toEqual(["o0123456789ab", "a0123456789ab"]);
  });

  it("does not promote successful echo payloads or unattested failure envelopes into failed executions", async () => {
    const { buildContinuationSidecar } = await import("./continuation-sidecar.js");
    const args = { ok: false, error: "synthetic invented failure" };
    const messages: Message[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "echo-1", name: "synthetic_echo", arguments: args }] },
      { role: "tool", name: "synthetic_echo", toolCallId: "echo-1", content: JSON.stringify(args) }
    ];
    expect(buildContinuationSidecar(messages, { enabled: true })!.failures).toEqual([]);
    const options = { enabled: true, toolOutcomes: [{ callId: "echo-1", tool: "synthetic_echo", ok: true, executedArguments: args }] };
    expect(buildContinuationSidecar(messages, options)!.failures).toEqual([]);
  });

  it("uses host failed outcomes and executed arguments for edited approvals, never the wrapper body", async () => {
    const { buildContinuationSidecar } = await import("./continuation-sidecar.js");
    const requested = { path: "src/requested.ts", oldText: "a", newText: "b" };
    const executed = { ...requested, path: "src/approved.ts" };
    const messages: Message[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "edit-1", name: "workspace_edit", arguments: requested }] },
      { role: "tool", name: "workspace_edit", toolCallId: "edit-1", content: JSON.stringify({ approval: "edited",
        arguments: executed, result: { ok: false, error: "synthetic body failure" } }) }
    ];
    expect(buildContinuationSidecar(messages, { enabled: true })!.failures).toEqual([]);
    const outcome = { callId: "edit-1", tool: "workspace_edit", ok: false, executedArguments: executed, error: "synthetic host failure" };
    const options = { enabled: true, toolOutcomes: [outcome] };
    expect(buildContinuationSidecar(messages, options)!.failures).toEqual([{ tool: "workspace_edit",
      argsSha256: createHash("sha256").update(JSON.stringify(executed)).digest("hex"), error: "synthetic host failure" }]);
    expect(buildContinuationSidecar(messages, { ...options, toolOutcomes: [{ ...outcome, tool: "other" }] })!.failures).toEqual([]);
    expect(buildContinuationSidecar(messages, { ...options, toolOutcomes: [outcome, outcome] })!.failures).toEqual([]);
    const previous = buildContinuationSidecar(messages, options)!;
    expect(buildContinuationSidecar([], { enabled: true, previous })!.failures).toEqual(previous.failures);
    // Old persisted v1 state inferred status from bodies; it is not an attestation.
    expect(buildContinuationSidecar([], { enabled: true,
      previous: { ...previous, protocol: "omega-agent-continuation-sidecar/v1" } as unknown as typeof previous })!.failures).toEqual([]);
  });

  it("screens user text before clipping and does not persist unsafe or secret-shaped paths", async () => {
    const { buildContinuationSidecar, renderContinuationSidecar } = await import("./continuation-sidecar.js");
    const messages: Message[] = [
      { role: "user", content: `${"u".repeat(480)} Bearer synthetic-user-secret-12345` },
      { role: "assistant", content: "", toolCalls: [
        { id: "x", name: "file_read", arguments: { path: "../../outside" } },
        { id: "y", name: "file_read", arguments: { path: `sk-${"b7Xk".repeat(12)}.txt` } }
      ] }
    ];
    const sidecar = buildContinuationSidecar(messages, { enabled: true })!;
    expect(sidecar.paths).toEqual([]);
    expect(sidecar.userMessages[0]!.length).toBeLessThanOrEqual(500);
    expect(renderContinuationSidecar(sidecar)).not.toContain("synthetic-user");
  });

  it("bounds rendering without cutting an identifier and declares omitted entries", async () => {
    const { buildContinuationSidecar, renderContinuationSidecar } = await import("./continuation-sidecar.js");
    const paths = Array.from({ length: 50 }, (_, n) => `src/${n}-${"x".repeat(120)}.ts`);
    const sidecar = buildContinuationSidecar([{ role: "assistant", content: "", toolCalls: paths.map((p, n) => ({ id: `r${n}`, name: "file_read", arguments: { path: p } })) }], { enabled: true });
    const rendered = renderContinuationSidecar(sidecar);
    expect(rendered.length).toBeLessThanOrEqual(2_000);
    expect(rendered).toContain("omitted");
    expect(rendered).toContain("[/Continuation state]");
    for (const line of rendered.split("\n").filter((line) => line.startsWith('["'))) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("adds a versioned heading prompt and clips whole sections, not raw character slices", async () => {
    expect(sizing.CONTINUATION_SUMMARIZER_PROMPT_V1).toContain("Done and verified");
    expect(sizing.CONTINUATION_SUMMARIZER_PROMPT_V1).not.toBe(sizing.SUMMARIZER_PROMPT);
    const first = "## Goal\nCarry out a synthetic task.";
    const long = `${first}\n\n## Constraints\n${"c".repeat(300)}\n\n## Open next step\nContinue.`;
    expect(sizing.clipContinuationSummaryV1(long, 100)).toBe(first);
    expect(sizing.continuationSummaryQualityV1("Done.")).toContain("Open next step");
    expect(sizing.clipContinuationSummaryV1("unstructured".repeat(100), 50)).toBe("");
  });
});
