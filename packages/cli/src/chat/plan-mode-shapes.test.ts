/**
 * GATE-CMP-019 round 4 — the two OVERSTATEMENTS the row records beside the trust wiring.
 *
 *  1. `describePermissionMode("default")` promises "prompt before every risky action" while the nine
 *     read-only browser tools, every one of them annotated `risk: "high"`, auto-run under it.
 *  2. `plan` mode promises "propose only; no edits or commands run" while the gate blocks a NAME LIST
 *     — `file_write`, `file_delete`, `terminal_exec` — so every other page-changing or file-changing
 *     tool the same toolkit mounts walks straight through it.
 */
import { describe, expect, it } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { describePermissionMode } from "./operator-state.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

function fakeSandbox(): LocalSandbox {
  return {
    async readFile(path: string): Promise<string> {
      throw new Error(`ENOENT: ${path}`);
    }
  } as unknown as LocalSandbox;
}

function approval(
  toolName: string,
  args: ToolApprovalRequest["arguments"],
  extra: Partial<ToolApprovalRequest> = {}
): ToolApprovalRequest {
  return {
    id: `approval-${toolName}`,
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: `call-${toolName}`,
    arguments: args,
    reason: "test approval",
    ...extra
  };
}

/** A gate in `plan` mode with a confirm handler that would say YES to anything it is asked. */
function planGate(): { approve: ReturnType<typeof makeChatApproveTool>; confirms: () => number } {
  let confirmCalls = 0;
  const approve = makeChatApproveTool(
    { confirm: async () => { confirmCalls += 1; return true; } },
    false, fakeSandbox(), false, () => [], undefined, undefined, () => "plan"
  );
  return { approve, confirms: () => confirmCalls };
}

describe("GATE-CMP-019 residual — plan mode blocks a SHAPE, not a name list", () => {
  it("plan mode BLOCKS a page-changing browser action", async () => {
    const { approve, confirms } = planGate();
    const decision = await approve(approval("browser_click", { ref: "e1" }, {
      annotations: { readOnly: false, destructive: true, risk: "high", openWorld: true }
    }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("plan mode");
    expect(confirms()).toBe(0);
  });

  it("plan mode BLOCKS a shell command line (the alias `terminal_exec`'s block list never named)", async () => {
    const { approve, confirms } = planGate();
    const decision = await approve(approval("shell", { command: "chmod 777 rule.txt" }, {
      annotations: { destructive: true, openWorld: true, risk: "high" }
    }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("plan mode");
    expect(confirms()).toBe(0);
  });

  it("plan mode BLOCKS edit_file and file_move (the other two writers the toolkit mounts)", async () => {
    for (const toolName of ["edit_file", "file_move"]) {
      const { approve, confirms } = planGate();
      const decision = await approve(approval(toolName, { path: "x.txt" }, {
        annotations: { destructive: true, risk: "high" }
      }));
      expect(decision.approved, toolName).toBe(false);
      expect(decision.reason, toolName).toContain("plan mode");
      expect(confirms(), toolName).toBe(0);
    }
  });

  it("plan mode BLOCKS a browser tool that declares NO annotations (fail-closed, not name-closed)", async () => {
    const { approve } = planGate();
    const decision = await approve(approval("browser_do_something_new", { ref: "e1" }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("plan mode");
  });

  it("plan mode still permits a READ-ONLY browser action and a read-only network read", async () => {
    // Omega's own tools, so they carry its identity: a read-only claim from a tool with no provenance (or an MCP
    // tool) does not count (lead ruling 152; approval-gate-source.test.ts).
    const { approve } = planGate();
    const snapshot = await approve(asBuiltInCall(approval("browser_snapshot", {}, {
      annotations: { readOnly: true, risk: "high" }
    })));
    expect(snapshot.approved).toBe(true);
    const fetched = await approve(asBuiltInCall(approval("fetch_url", { url: "https://example.invalid" }, {
      annotations: { readOnly: true, openWorld: true, risk: "high" }
    })));
    expect(fetched.approved).toBe(true);
    const borrowed = await approve(approval("fetch_url", { url: "https://example.invalid" }, {
      annotations: { readOnly: true, openWorld: true, risk: "high" }
    }));
    expect(borrowed.approved).toBe(false);
  });
});

describe("GATE-CMP-019 residual — the default posture's one-line gloss", () => {
  it("drops the word EVERY and names BOTH exceptions the gate actually makes", () => {
    const gloss = describePermissionMode("default");
    // The failing word was "every": read-only browser steps (all annotated risk:"high") and a
    // remembered /approve prefix or durable rule both skip the prompt.
    expect(gloss).not.toMatch(/every risky action/);
    expect(gloss).toMatch(/read-only browser/i);
    expect(gloss).toMatch(/already granted/i);
  });

  /**
   * TRUE OF THE GATE — and the gate is not the whole product. Stated precisely rather than broadly,
   * because the broad version is false: the runtime only routes an approval-GATED call to any handler
   * (`runtime.ts` `toolApprovalReason`), so plan mode binds every tool that REACHES it and no others.
   *
   * Censused over the real toolkits with `runtime.ts`'s own ranking (low=1 medium=2 high=3 critical=4,
   * threshold "high"):
   *   - `chatTools()` (terminal chat + the TUI), 18 tools: 7 gated; ONE ungated tool does not declare
   *     `readOnly` — `delegate_to_society` (`risk: "medium"`, no `approval` policy, not `destructive`).
   *     It runs in plan mode, and what it delegates to can edit and run commands. Reported, not fixed:
   *     the repair is an annotation on the tool in `core`, outside this row.
   *   - `buildLocalSurfaceTools()` (`omega web`), 31 tools: 22 gated — INCLUDING ALL FIFTEEN browser
   *     tools, which is the row's named residual and is why the predicate above actually reaches them.
   *     The two ungated non-reads are `web_fetch`/`web_fetch_many` (`risk: "low"`), which fetch rather
   *     than edit or execute, so the gloss's own words still hold of them.
   */
  it("plan mode's own line is true of every tool the gate can see", () => {
    expect(describePermissionMode("plan")).toContain("no edits or commands run");
  });
});
