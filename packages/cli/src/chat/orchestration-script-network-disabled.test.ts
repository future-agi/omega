import type { ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { createChildProcessInterpreterHost, type OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { statusToolCardDetail } from "./status-tool-card-summary.js";
import { renderToolResultCard } from "./stream-records.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";
import { hasRealOrchestrationLauncher, runTestScript, TEST_ROSTER, throwingLauncher } from "./orchestration-script.test-helper.js";

const TOOL = "run_orchestration_script";
const POLICY = "Network access is off in orchestration scripts (sandbox policy). Ask a lane agent to fetch it with its tools, or pass the data through args.";
const refusal = (subject: string): string =>
  `Network access is off in orchestration scripts (sandbox policy); ${subject} was refused. Ask a lane agent to fetch it with its tools, or pass the data through args.`;

function runInRealm(script: string) {
  return runTestScript({ script, launcher: throwingLauncher(), skipScan: true });
}

describe("orchestration script network policy", () => {
  it.each([
    ['require("node:http");', "require", 1, "network_disabled", "network"],
    ['await import("node:https");', "import", 7, "network_disabled", "network"],
    ['import net from "net";', "import", 1, "network_disabled", "network"],
    ['import { connect as open, Socket, Server, isIP, createServer } from "net";', "import", 1, "network_disabled", "network"],
    ['import * as ws from "ws";', "import", 1, "network_disabled", "network"],
    ['await import(`undici`);', "import", 7, "network_disabled", "network"],
    [String.raw`require("node:\x68ttp2");`, "require", 1, "network_disabled", "network"],
    [String.raw`require("h\ttps");`, "require", 1, "script_refused", "require"],
    ['require("node:fs");', "require", 1, "script_refused", "fs"],
    ['require(args.name || "https");', "require", 1, "script_refused", "require"],
    ['await import("http" + args.suffix);', "import", 7, "script_refused", "import"]
  ])("preflights %s as %s at column %i with %s", async (script, token, column, reason, scanReason) => {
    const open = vi.fn<OrchestrationInterpreterHost["open"]>();
    const openJournal = vi.fn(() => { throw new Error("the preflight must not open a journal"); });
    const tool = createOrchestrationScriptTool({
      permissionMode: () => "full-access",
      getLauncher: () => throwingLauncher(), getSubagents: () => TEST_ROSTER,
      host: { kind: "inline", open }, openJournal, env: {}
    });
    const result = await tool.execute({ script }, { sessionId: "chat-fixture", userId: "fixture-operator" } as ToolExecutionContext);
    expect(openJournal).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false, status: "refused", reason,
      findings: [expect.objectContaining({ token, reason: scanReason, line: 1, column })],
      ...(reason === "network_disabled" ? { error: `${POLICY} Detail: ${token} at line 1, column ${column}.` } : {})
    });
  });

  it("refuses a network module before opening the interpreter in the run driver", async () => {
    const open = vi.fn<OrchestrationInterpreterHost["open"]>();
    const snapshot = await runTestScript({
      script: '\n  require("node:dns/promises");', launcher: throwingLauncher(), host: { kind: "inline", open }
    });
    expect(open).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({
      status: "refused", reason: "network_disabled",
      error: `${POLICY} Detail: require at line 2, column 3.`,
      findings: [expect.objectContaining({ token: "require", reason: "network", line: 2, column: 3 })]
    });
  });

  it("classifies a script-thrown native ReferenceError with the same diagnostic as a missing network global", async () => {
    const snapshot = await runInRealm('throw new ReferenceError("fetch is not defined");');
    expect(snapshot).toMatchObject({
      status: "failed", reason: "network_disabled",
      error: `OrchestrationSandboxError: ${refusal("fetch")}`
    });
  });

  it.each([
    ['await fetch("https://example.invalid");', "fetch to example.invalid"],
    ['new WebSocket("wss://example.invalid");', "WebSocket to example.invalid"],
    ["new XMLHttpRequest();", "XMLHttpRequest"],
    ['new EventSource("https://example.invalid");', "EventSource to example.invalid"],
    ['navigator.sendBeacon("https://example.invalid");', "navigator to example.invalid"],
    ['require("http");', "require"]
  ])("classifies an uncaught network reference in %s", async (script, subject) => {
    const snapshot = await runInRealm(script);
    expect(snapshot).toMatchObject({ status: "failed", reason: "network_disabled" });
    expect(snapshot.error).toBe(`OrchestrationSandboxError: ${refusal(subject)}`);
    expect(snapshot.error).not.toContain("is not defined");
  });

  it.each([
    ["notDefinedThing();", "ReferenceError: notDefinedThing is not defined"],
    ['throw new Error("fetch is not defined");', "Error: fetch is not defined"],
    ['throw { name: "ReferenceError", message: "fetch is not defined" };', "ReferenceError: fetch is not defined"],
    ['throw Object.create(ReferenceError.prototype, { message: { value: "fetch is not defined" }, [Symbol.toStringTag]: { value: "Error" } });', "ReferenceError: fetch is not defined"],
    ['throw new Proxy(new ReferenceError("fetch is not defined"), {});', "ReferenceError: fetch is not defined"],
    ["fetch(); const fetch = () => 1;", "ReferenceError: Cannot access 'fetch' before initialization"]
  ])("keeps the ordinary script error for %s", async (script, error) => {
    expect(await runInRealm(script)).toMatchObject({ status: "failed", reason: "script_error", error });
  });

  it("does not add network globals", async () => {
    const snapshot = await runInRealm("return [typeof fetch, typeof WebSocket, typeof XMLHttpRequest, typeof EventSource, typeof navigator, typeof require];");
    expect(snapshot).toMatchObject({ status: "done", result: Array.from({ length: 6 }, () => "undefined") });
  });

  it("shows the stable code and complete policy in both chat surfaces without putting raw detail in the headline", async () => {
    // Fetch is not refused by the pre-scan: this is the regular run path.
    const snapshot = await runTestScript({ script: 'await fetch("https://example.invalid");', launcher: throwingLauncher() });
    const content = { ok: false, status: snapshot.status, reason: snapshot.reason ?? "", error: snapshot.error ?? "" };
    expect(summarizeToolResult(TOOL, content)).toBe("failed · network_disabled");
    expect(statusToolCardDetail(TOOL, content)).toBe(`failed · network_disabled\nRan and was stopped: network is off.\n${POLICY}`);
    const classic = renderToolResultCard({ id: "call-network", name: TOOL, ok: true, content });
    expect(classic).toContain("failed · network_disabled");
    expect(classic.replace(/\n +│ +/gu, " ")).toContain(POLICY);
    expect(classic).not.toContain("ReferenceError: fetch is not defined");
  });

  it.skipIf(!hasRealOrchestrationLauncher())("classifies a denied network import through the confined child", async () => {
    const snapshot = await runTestScript({
      script: 'await import("node:http");', launcher: throwingLauncher(), skipScan: true, host: createChildProcessInterpreterHost()
    });
    expect(snapshot).toMatchObject({ status: "failed", reason: "network_disabled" });
    expect(snapshot.error).toBe(`OrchestrationSandboxError: ${refusal("an import of http")}`);
    expect(snapshot.error).not.toContain("is not available");
  });
});
