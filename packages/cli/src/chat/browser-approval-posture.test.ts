import { describe, expect, it, vi } from "vitest";
import { OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY, OMEGA_TOOL_EXECUTION_ORDER_SERIAL } from "@omega/core";
import { createBrowserToolSchemaTemplates, createBrowserToolsForProvider } from "@omega/browser-tools-provider";
import { BROWSER_ACTING_TOOLS, BROWSER_DRIVER_TOOLS, BROWSER_OPTIONAL_DRIVER_TOOLS } from "./browser-driver-status.js";
import { browserCapabilityInstructions } from "./capability-operating-instructions/browser.js";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import {
  BROWSER_APPROVAL_INVARIANT,
  BROWSER_PAGE_CHANGING_TOOLS,
  browserAutonomyAutoApproveReason,
  describeBrowserAutonomy
} from "./browser-approval-posture.js";
import { createDefaultChatOperatorState, DEFAULT_CHAT_BROWSER_AUTONOMY } from "./operator-state.js";
import { formatBrowserAutonomyStatus } from "./tui/browser-command-intent.js";
import type { ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

/**
 * GATE-CMP-003 — the shipped default auto-approved EVERY browser tool, including the six the provider
 * annotates `readOnly:false` / `destructive:true`, in a directory the operator had explicitly run
 * REDUCED, while the `/browser` screen printed "approval-gated on risk and permissioned per call".
 *
 * Fixture fidelity matters here and is the reason the retired test in `approval-gate.test.ts` could not
 * see the hole: it built `annotations: { readOnly: false, risk: "high" }` with no `destructive` key.
 * `annotationsForBrowserTool` (browser-tools-provider/src/index.ts:3895-3909) stamps every field below,
 * so these requests are shaped like the ones the runtime actually gates.
 */
function browserCall(toolName: string, readOnly: boolean): ToolApprovalRequest {
  return asBuiltInCall({
    id: `approval-${toolName}`,
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: `call-${toolName}`,
    arguments: readOnly ? { url: "https://example.com" } : { selector: "#place-order" },
    reason: "test approval",
    risk: "high",
    annotations: {
      title: toolName,
      readOnly,
      destructive: !readOnly,
      idempotent: false,
      openWorld: true,
      risk: "high",
      approval: { mode: "on-risk", reason: "Browser control can use logged-in sessions and external services." }
    }
  } as ToolApprovalRequest);
}

function fakeSandbox(): LocalSandbox {
  return { async readFile(): Promise<string> { throw new Error("ENOENT"); } } as unknown as LocalSandbox;
}

function gate(options: {
  readonly confirm?: (request: ChatConfirmRequest) => Promise<boolean>;
  readonly isTty?: boolean;
  readonly autonomy?: "auto" | "approve";
  readonly trusted?: boolean;
  readonly permissionMode?: "default" | "auto-edit" | "plan" | "full-access";
}) {
  return makeChatApproveTool(
    options.confirm !== undefined ? { confirm: options.confirm } : {},
    options.isTty ?? false,
    fakeSandbox(),
    true,
    () => [],
    undefined,
    undefined,
    () => options.permissionMode ?? "default",
    undefined,
    () => options.trusted ?? true,
    () => options.autonomy ?? "auto"
  );
}

describe("GATE-CMP-003 browser approval posture", () => {
  it("names browser_drag, browser_close_tab and browser_upload_file as page-changing, optional driver tools (offered when the provider supports them, not required for `available`), and non-read-only in the provider", () => {
    const templates = new Map(createBrowserToolSchemaTemplates().map((tool) => [tool.name, tool]));
    for (const name of ["browser_drag", "browser_close_tab", "browser_upload_file"]) {
      expect(BROWSER_ACTING_TOOLS, name).toContain(name); // the approval-gating list itself
      expect(BROWSER_PAGE_CHANGING_TOOLS, name).toContain(name);
      expect(BROWSER_OPTIONAL_DRIVER_TOOLS, name).toContain(name);
      expect(BROWSER_DRIVER_TOOLS, name).not.toContain(name);
      expect(templates.get(name)?.annotations?.readOnly, name).toBe(false);
    }
    // Every tool the posture treats as page-changing is a real, non-read-only provider tool.
    for (const name of BROWSER_PAGE_CHANGING_TOOLS) {
      expect(templates.get(name)?.annotations?.readOnly, name).toBe(false);
    }
  });

  it("BROWSER_PAGE_CHANGING_TOOLS is the very array BROWSER_ACTING_TOOLS, so asserting on one asserts the other", () => {
    expect(BROWSER_PAGE_CHANGING_TOOLS).toBe(BROWSER_ACTING_TOOLS);
  });

  it("both tools declare browser.control and serial execution in the schema templates", () => {
    const templates = new Map(createBrowserToolSchemaTemplates().map((tool) => [tool.name, tool]));
    for (const name of ["browser_drag", "browser_close_tab"]) {
      expect(templates.get(name)?.annotations, name).toMatchObject({
        readOnly: false,
        permissions: [expect.objectContaining({ id: "browser.control" })],
        metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL }
      });
    }
  });

  it("listed but not registered: a source without drag / closeTabForModel leaves both tools out", () => {
    const stub = async () => ({}) as never;
    const bare = { open: stub, click: stub, type: stub, snapshot: stub, scroll: stub, pressKey: stub, hover: stub, selectOption: stub, waitFor: stub, navigate: stub };
    const names = createBrowserToolsForProvider(bare as never).map((tool) => tool.name);
    expect(names).toContain("browser_click");
    for (const name of ["browser_drag", "browser_close_tab"]) {
      expect(BROWSER_ACTING_TOOLS, name).toContain(name); // still named in the approval list
      expect(names, name).not.toContain(name); // but never offered by a source that cannot do them
    }
  });

  it("the operating instructions name all three tools among the approval-gated actions, and not among the autonomous ones", () => {
    const text = browserCapabilityInstructions({ names: new Set(["browser_open"]) } as never).join("\n");
    const start = text.indexOf("The actions that CHANGE the page");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = text.indexOf("are approval-gated", start);
    expect(end).toBeGreaterThan(start);
    const gated = text.slice(start, end);
    expect(gated).toContain("`browser_drag`");
    expect(gated).toContain("`browser_close_tab`");
    expect(gated).toContain("`browser_upload_file`");
    const autoStart = text.indexOf("runs autonomously WITHOUT asking");
    expect(autoStart).toBeGreaterThanOrEqual(0);
    const autonomous = text.slice(autoStart, start);
    expect(autonomous).not.toContain("browser_drag");
    expect(autonomous).not.toContain("browser_close_tab");
    expect(autonomous).not.toContain("browser_upload_file");
  });

  it("the shipped default posture is `auto`, and the gate's no-getter fallback is the same constant", () => {
    expect(createDefaultChatOperatorState().browserAutonomy).toBe(DEFAULT_CHAT_BROWSER_AUTONOMY);
    expect(DEFAULT_CHAT_BROWSER_AUTONOMY).toBe("auto");
  });

  it("auto NEVER waives a page-changing browser action — not even in a trusted directory", async () => {
    for (const toolName of BROWSER_PAGE_CHANGING_TOOLS) {
      const prompts: ChatConfirmRequest[] = [];
      const approve = gate({
        confirm: async (request) => { prompts.push(request); return false; },
        autonomy: "auto",
        trusted: true
      });
      const decision = await approve(browserCall(toolName, false));
      expect(prompts, `${toolName} must reach the gate`).toHaveLength(1);
      expect(prompts[0]?.risk).toBe("high");
      expect(decision.approved, `${toolName} must not be auto-approved`).toBe(false);
      expect(decision.reason).not.toContain("auto-approved");
    }
  });

  it("auto NEVER waives a page-changing browser action in an EXPLICITLY REDUCED directory (the filed case)", async () => {
    for (const toolName of BROWSER_PAGE_CHANGING_TOOLS) {
      const prompts: ChatConfirmRequest[] = [];
      const approve = gate({
        confirm: async (request) => { prompts.push(request); return false; },
        autonomy: "auto",
        trusted: false
      });
      const decision = await approve(browserCall(toolName, false));
      expect(prompts, `${toolName} must reach the gate when the directory is reduced`).toHaveLength(1);
      expect(decision.approved).toBe(false);
    }
  });

  it("a page-changing action a non-interactive session cannot ask about FAILS CLOSED", async () => {
    const approve = gate({ isTty: false, autonomy: "auto", trusted: true }); // no confirm handler at all
    const decision = await approve(browserCall("browser_click", false));
    expect(decision.approved).toBe(false);
  });

  it("auto still waives a READ-ONLY browser action — the eight reads stay unattended", async () => {
    let confirmCalls = 0;
    const approve = gate({ confirm: async () => { confirmCalls += 1; return false; }, autonomy: "auto", trusted: true });
    for (const toolName of ["browser_open", "browser_snapshot", "browser_dom_query", "browser_table_aggregate", "browser_links", "browser_scroll", "browser_hover", "browser_wait"]) {
      const decision = await approve(browserCall(toolName, true));
      expect(decision.approved, `${toolName} should still auto-run`).toBe(true);
      expect(decision.reason).toBe("browser autonomy (auto): read-only browser action auto-approved.");
    }
    expect(confirmCalls).toBe(0);
  });

  it("an explicitly REDUCED directory withholds the read waiver too", async () => {
    const prompts: ChatConfirmRequest[] = [];
    const approve = gate({ confirm: async (r) => { prompts.push(r); return false; }, autonomy: "auto", trusted: false });
    const decision = await approve(browserCall("browser_open", true));
    expect(prompts).toHaveLength(1);
    expect(decision.approved).toBe(false);
  });

  it("an UNANNOTATED browser tool is gated under auto — the waiver fails closed on a missing annotation", async () => {
    const prompts: ChatConfirmRequest[] = [];
    const approve = gate({ confirm: async (r) => { prompts.push(r); return false; }, autonomy: "auto", trusted: true });
    const decision = await approve({
      id: "approval-browser_future",
      toolName: "browser_future" as ToolApprovalRequest["toolName"],
      callId: "call-browser_future",
      arguments: { anything: true },
      reason: "test approval"
    } as ToolApprovalRequest);
    expect(prompts).toHaveLength(1);
    expect(decision.approved).toBe(false);
  });

  it("the waiver predicate is the whole rule: posture, trust, and an explicit readOnly:true", () => {
    const readOnly = browserCall("browser_open", true).annotations;
    const pageChanging = browserCall("browser_click", false).annotations;
    expect(browserAutonomyAutoApproveReason({ autonomy: "auto", annotations: readOnly, trustAllowsAutoApprovals: true })).toContain("auto-approved");
    expect(browserAutonomyAutoApproveReason({ autonomy: "auto", annotations: readOnly, trustAllowsAutoApprovals: false })).toBeUndefined();
    expect(browserAutonomyAutoApproveReason({ autonomy: "approve", annotations: readOnly, trustAllowsAutoApprovals: true })).toBeUndefined();
    expect(browserAutonomyAutoApproveReason({ autonomy: "auto", annotations: pageChanging, trustAllowsAutoApprovals: true })).toBeUndefined();
    expect(browserAutonomyAutoApproveReason({ autonomy: "auto", annotations: undefined, trustAllowsAutoApprovals: true })).toBeUndefined();
  });

  it("`approve` posture still gates every browser action, reads included", async () => {
    const prompts: ChatConfirmRequest[] = [];
    const approve = gate({ confirm: async (r) => { prompts.push(r); return false; }, autonomy: "approve", trusted: true });
    expect((await approve(browserCall("browser_click", false))).approved).toBe(false);
    expect((await approve(browserCall("browser_open", true))).approved).toBe(false);
    expect(prompts).toHaveLength(2);
  });

  it("`full-access` is unchanged — it is the loud posture and still outranks everything", async () => {
    const approve = gate({ autonomy: "approve", trusted: false, permissionMode: "full-access" });
    const decision = await approve(browserCall("browser_click", false));
    expect(decision).toEqual({ approved: true, reason: "full-access mode: action auto-approved.", reviewerId: "operator" });
  });

  it("browser posture still does not leak to the shell", async () => {
    const prompts: ChatConfirmRequest[] = [];
    const approve = gate({ confirm: async (r) => { prompts.push(r); return false; }, autonomy: "auto", trusted: true });
    const decision = await approve(asBuiltInCall({
      id: "approval-terminal_exec",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "call-terminal_exec",
      arguments: { command: "curl", args: ["https://example.com"] },
      reason: "test approval"
    } as ToolApprovalRequest));
    expect(decision.approved).toBe(false);
    expect(prompts).toHaveLength(1);
  });

  it("THE SCREEN AND THE RUNTIME AGREE: every action the posture line calls gated is gated BY THE GATE, and the invariant names the same set", async () => {
    const statusLine = formatBrowserAutonomyStatus("auto");
    // The line the operator reads names the exception, and the invariant printed below it names the same set.
    for (const toolName of BROWSER_PAGE_CHANGING_TOOLS) {
      const bare = toolName.replace(/^browser_/, "");
      expect(statusLine, `posture line must name ${bare}`).toContain(bare);
      expect(BROWSER_APPROVAL_INVARIANT, `invariant must name ${bare}`).toContain(bare);
      // ...the rule refuses to waive it...
      expect(browserAutonomyAutoApproveReason({
        autonomy: "auto",
        annotations: browserCall(toolName, false).annotations,
        trustAllowsAutoApprovals: true
      }), `${toolName} is named as gated, so it must not be waivable`).toBeUndefined();
      // ...and the GATE the runtime actually calls honors that refusal, so the sentence is not a claim
      // the runtime contradicts. Asserted through `makeChatApproveTool`, not the predicate alone: the
      // filed defect was precisely a gate that ignored a rule stated correctly elsewhere.
      const prompts: ChatConfirmRequest[] = [];
      const approve = gate({ confirm: async (r) => { prompts.push(r); return false; }, autonomy: "auto", trusted: true });
      const decision = await approve(browserCall(toolName, false));
      expect(decision.approved, `the gate must not auto-approve ${toolName}`).toBe(false);
      expect(prompts, `the gate must ask about ${toolName}`).toHaveLength(1);
    }
    expect(statusLine).toContain("read-only browser actions run unattended");
    expect(statusLine).toContain("/browser approve");
    expect(statusLine).not.toContain("browser actions run unattended. ");
    // The printed invariant deliberately stops short of the reduced-directory half: only the TUI
    // assembly hands the gate a trust getter, so a screen that promised it would be false in line mode.
    // The gate being STRICTER than the sentence is safe; the reverse is the defect.
    expect(BROWSER_APPROVAL_INVARIANT).not.toContain("reduced");
    expect(describeBrowserAutonomy("approve")).toBe("approve — you'll confirm each browser action");
  });
});

// Use the actual definitions, including their non-JSON built-in identity. No browser is launched.
const providerExecution = vi.fn(async (): Promise<never> => { throw new Error("unexpected browser execution"); });
const actualBrowserTools = createBrowserToolsForProvider({
  open: providerExecution,
  click: providerExecution,
  type: providerExecution,
  snapshot: providerExecution,
  scroll: providerExecution,
  pressKey: providerExecution,
  hover: providerExecution,
  selectOption: providerExecution,
  waitFor: providerExecution,
  navigate: providerExecution,
  readRecord: providerExecution,
});

function actualBrowserCall(toolName: string, args: ToolApprovalRequest["arguments"]): ToolApprovalRequest {
  const tool = actualBrowserTools.find((candidate) => candidate.name === toolName)!;
  return {
    id: `approval-${toolName}`,
    toolName: tool.name,
    callId: `call-${toolName}`,
    arguments: args,
    reason: "browser approval regression",
    annotations: tool.annotations!,
  };
}

const recordReadInputs: ToolApprovalRequest["arguments"][] = [
  { selector: "button#save-draft", fields: ["Status"] },
  { href: "/record/1", fields: ["Status"] },
];

describe("DX9-B01 record reads are page actions at the default posture", () => {
  it.each(recordReadInputs)("asks before a real browser_read_record definition can run: %j", async (args) => {
    const confirm = vi.fn(async () => false);
    const approve = gate({ confirm, permissionMode: "default", autonomy: "auto", trusted: true });
    const request = actualBrowserCall("browser_read_record", args);
    const decision = await approve(request);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decision.approved).toBe(false);
    expect(request.annotations).toMatchObject({ readOnly: false, destructive: true });
    expect(BROWSER_PAGE_CHANGING_TOOLS).toContain("browser_read_record");
    expect(providerExecution).not.toHaveBeenCalled();
  });

  it("fails closed without confirm while an actual snapshot still runs unattended", async () => {
    const approve = gate({ isTty: false, permissionMode: "default", autonomy: "auto", trusted: true });
    for (const args of recordReadInputs) {
      expect((await approve(actualBrowserCall("browser_read_record", args))).approved).toBe(false);
    }
    expect((await approve(actualBrowserCall("browser_snapshot", {}))).approved).toBe(true);
    expect(providerExecution).not.toHaveBeenCalled();
  });
});
