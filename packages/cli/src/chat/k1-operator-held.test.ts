import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { cleanup, render } from "ink-testing-library";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { promptTakesEnter } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega, defineTool, InMemoryDurableRunStore, InMemoryMemoryStore, LocalSandbox, withBuiltInToolIdentity,
  type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type ToolCall
} from "@omega/core";
import * as inputWorkflow from "./input-workflow.js";
import { quickShellEscalation } from "./approval-gate.js";
import { chatCommand } from "../chat-command.js";
import * as agreement from "../chat-gate-agreement.js";
import { createChatBackgroundRuntime, laneApprovalChannel } from "./background-runtime.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { safeTuiHandlers } from "./tui/error-safety.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";
import {
  buildK1Display, createK1Identity, isK1DisplayFor, k1OriginalRedactions, renderK1Section,
  type K1DisplayEnvelope, type K1SemanticIdentity
} from "./decision-surface-envelope.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const hidden = String.fromCharCode(0x202e);
const high = String.fromCharCode(0xd800);
const low = String.fromCharCode(0xdc00);
const roots: string[] = [];
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "k1-g4-")); roots.push(root);
  const home = await mkdtemp(path.join(tmpdir(), "k1-g4-home-")); roots.push(home);
  vi.stubEnv("OMEGA_HOME", home);
  return root;
}
const provider: ModelProvider = {
  id: "k1-g4-fixture", supports: ["text"], generate: async () => ({ content: "fixture" })
};
function sandboxSpies() {
  const inspected = vi.spyOn(LocalSandbox.prototype, "inspectCommand").mockResolvedValue(
    { unresolved: [] } as unknown as Awaited<ReturnType<LocalSandbox["inspectCommand"]>>
  );
  const run = vi.spyOn(LocalSandbox.prototype, "run").mockResolvedValue(
    { exitCode: 0, stdout: "", stderr: "", timedOut: false } as Awaited<ReturnType<LocalSandbox["run"]>>
  );
  return { inspected, run };
}
function shellHarness(answer = false) {
  const requests: ChatConfirmRequest[] = [];
  const inspected: unknown[] = [], runs: unknown[] = [], output: string[] = [];
  const instance = {
    inspectCommand: async (input: unknown) => { inspected.push(input); return { unresolved: [] }; },
    run: async (input: unknown) => { runs.push(input); return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; }
  } as unknown as LocalSandbox;
  const execute = (command: string, signal?: AbortSignal, confirm?: (r: ChatConfirmRequest) => Promise<boolean>) =>
    inputWorkflow.handleQuickShell({ command, sandbox: instance, io: { stdout: { write: (v) => { output.push(typeof v === "string" ? v : Buffer.from(v).toString("utf8")); return true; } } },
      json: true, escalation: quickShellEscalation,
      confirm: async (r) => { requests.push(r); return confirm === undefined ? answer : confirm(r); },
      ...(signal === undefined ? {} : { signal }) });
  return { requests, inspected, runs, output, execute };
}
function pair(command = "chmod 777 fixture.txt", inheritedHidden = false): ChatConfirmRequest {
  const raw = { command, risk: "high" as const };
  const decisionIdentity = createK1Identity(raw, "shell", "local");
  const span = { fieldId: "f0", sourceStart: 0, sourceEnd: command.length };
  const decisionDisplay = buildK1Display(decisionIdentity, {
    fields: [{ fieldId: "f0", original: command, source: { kind: "original", path: ["command"] }, role: "text" }],
    sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain", parts: [{ kind: "field", encoding: "text", ...span }] }] }],
    required: [{ requirementId: "r0", lineIds: ["l0"], spans: [span] }], byteDomains: [], inheritedHidden, problems: []
  }, k1OriginalRedactions);
  return { ...raw, decisionIdentity, decisionDisplay };
}
function channel(io: ChatCommandIo, executionId: string, name: string) {
  const origin = `background lane ${executionId} · ${name}`;
  return Reflect.apply(laneApprovalChannel, undefined, [io, origin, { executionId, name }]) as ReturnType<typeof laneApprovalChannel>;
}
function handlers(onApproval: (r: TuiApprovalRequest) => void): TuiEventHandlers {
  return { onApproval, onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {},
    onThinking: () => {}, onStatus: () => {}, onModelOptions: () => {}, onExit: () => {} };
}
function held(identity: K1SemanticIdentity, header: agreement.HeaderSignal, gate: agreement.GateSignal): K1DisplayEnvelope {
  const build = Reflect.get(agreement, "buildK1HeldActionDisplay") as
    ((i: K1SemanticIdentity, h: agreement.HeaderSignal, g: agreement.GateSignal) => K1DisplayEnvelope) | undefined;
  expect(build, "new-10 mapped held-action producer exists").toBeTypeOf("function");
  return build!(identity, header, gate);
}

// SITE new-05
describe("K1 G4 new-05 quick-shell producer", () => {
  it("captures original command, classified leaves and separate canonical argv beside raw execution", async () => {
    const h = shellHarness(true), signal = new AbortController().signal;
    const command = `chmod 777 'two words${hidden}.txt'`;
    await h.execute(command, signal);
    const request = h.requests[0]!;
    expect(request.decisionDisplay, "new-05 confirmation carries mapped display").toBeDefined();
    expect(isK1DisplayFor(request.decisionIdentity, request.decisionDisplay)).toBe(true);
    expect(request.command).toBe(command);
    expect(request.decisionDisplay!.status).toBe("complete");
    expect(renderK1Section(request.decisionDisplay!, "command", "verbatim").text).toContain("\\u202e");
    expect(request.decisionDisplay!.hasHidden).toBe(true);
    expect(request.decisionDisplay!.byteDomains.filter((d) => d.kind === "argv-element-utf8")).toHaveLength(3);
    expect(h.inspected).toEqual([{ command: "chmod", args: ["777", `two words${hidden}.txt`], cwd: ".", signal }]);
    expect(h.runs).toEqual(h.inspected);
    expect(JSON.parse(h.output.join(""))).toEqual({ bash: command, exitCode: 0, timedOut: false });
  });
  it.each(["chmod 777 fixture.txt", "git push --force origin main", `echo ${hidden}$(cat fixture.txt)`])("binds high/critical/escalated requests: %s", async (command) => {
    const h = shellHarness(false); await h.execute(command);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]!.decisionDisplay, "new-05 mapped classification").toBeDefined();
    expect(h.requests[0]!.command).toBe(command);
    expect(h.requests[0]!.decisionDisplay!.fields.some((f) => f.original === h.requests[0]!.risk)).toBe(true);
    expect(h.runs).toEqual([]);
  });
  it("never executes a display-budget failure even when an injected confirmer says yes", async () => {
    const h = shellHarness(true);
    await h.execute(`chmod 777 '${"x".repeat(1_000_001)}'`);
    expect(h.runs, "new-05 invalid projection is not execution authority").toEqual([]);
  });
  it("keeps printable execution and abort signal identity; decline never spawns", async () => {
    const h = shellHarness(true), controller = new AbortController();
    await h.execute("chmod 777 'two words.txt'", controller.signal);
    expect(h.runs).toEqual([{ command: "chmod", args: ["777", "two words.txt"], cwd: ".", signal: controller.signal }]);
    const declined = shellHarness(false); await declined.execute("chmod 777 fixture.txt"); expect(declined.runs).toEqual([]);
    const aborted = shellHarness(true); controller.abort(); await aborted.execute("chmod 777 fixture.txt", controller.signal);
    expect(aborted.requests).toEqual([]); expect(aborted.runs).toEqual([]);
  });
});

// SITE new-06
describe("K1 G4 new-06 real line operator route", () => {
  it("forwards the pair through line ! and requestChatConfirmation without changing the semantic command", async () => {
    const root = await workspace(), spy = sandboxSpies(), requests: ChatConfirmRequest[] = [];
    const command = `chmod 777 'line${hidden}.txt'`;
    await chatCommand(["--model", provider.id, "--session", "k1-g4-line"], {
      provider, workspace: root, isTty: false, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      stdout: { write: () => true }, confirm: async (r) => { requests.push(r); return false; },
      stdin: { async *[Symbol.asyncIterator]() { yield `!${command}\n`; yield "/exit\n"; } }
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.decisionDisplay, "new-06 actual line consumer retains producer pair").toBeDefined();
    expect(isK1DisplayFor(requests[0]!.decisionIdentity, requests[0]!.decisionDisplay)).toBe(true);
    expect(requests[0]!.command).toBe(command); expect(spy.run).not.toHaveBeenCalled();
  }, 60_000);
});

// SITE new-08
describe("K1 G4 new-08 real live operator route", () => {
  it("carries the quick-shell display through captureIo and both safe-handler wrappers", async () => {
    const root = await workspace(), spy = sandboxSpies(), requests: TuiApprovalRequest[] = [];
    const controller = createLiveTuiController({ io: { provider, workspace: root, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() }, args: ["--model", provider.id], workspaceRoot: root });
    try {
      await controller.start(safeTuiHandlers(handlers((r) => { requests.push(r); controller.resolveApproval(r.id, "deny"); })));
      controller.runShell!(`chmod 777 'live${hidden}.txt'`);
      await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 15_000 });
      const request = requests[0]!;
      expect(request.decisionDisplay, "new-08 live bridge retains the producer envelope").toBeDefined();
      expect(isK1DisplayFor(request.decisionIdentity, request.decisionDisplay)).toBe(true);
      const rendered = renderK1Section(request.decisionDisplay!, "command", "verbatim");
      expect(rendered.text).toContain("\\u202e"); expect(rendered.text).not.toContain("\\\\u202e");
      expect(rendered.hasHidden).toBe(true); expect(spy.run).not.toHaveBeenCalled();
    } finally { await controller.shutdown?.(); }
  }, 60_000);
});

// SITE r2-26
describe("K1 G4 r2-26 live background bridge", () => {
  it("does not use origin prose as semantic command and keeps the paired origin display", async () => {
    const root = await workspace(), requests: TuiApprovalRequest[] = [];
    const original = pair(), scope = vi.fn();
    let sent: ChatConfirmRequest | undefined;
    vi.spyOn(inputWorkflow, "handleQuickShell").mockImplementation(async (input) => {
      const lane = channel({ confirm: async (request) => { sent = request; return input.confirm(request); } }, `bg-${high}`, `${low}name${hidden}`);
      await lane.io.confirm!({ ...original, onApprovalScope: scope });
    });
    const controller = createLiveTuiController({ io: { provider, workspace: root, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() }, args: ["--model", provider.id], workspaceRoot: root });
    try {
      await controller.start(safeTuiHandlers(handlers((r) => { requests.push(r); })));
      controller.runShell!("fixture");
      await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 15_000 });
      const request = requests[0]!;
      expect(request.command, "r2-26 semantic command excludes display-only lane prefix").toBe(original.command);
      expect(request.decisionDisplay).toBe(sent!.decisionDisplay);
      expect(request.decisionIdentity).toBe(sent!.decisionIdentity);
      expect(request.fromLocalGate).toBe(false); expect(request.allowPermanent).toBe(false);
      expect(renderK1Section(request.decisionDisplay!, "origin", "verbatim").text).toContain("\\ud800");
      expect(request.hasHiddenControlCharacters).toBe(true); expect(scope).not.toHaveBeenCalled();
      expect(request.origin).toBe(sent!.origin);
      const decide = vi.fn((decision: "once" | "session" | "always" | "deny") => controller.resolveApproval(request.id, decision));
      const view = render(createElement(ApprovalOverlay, {
        theme: defaultTuiTheme, request, onDecide: decide, columns: 120, rows: 40, motion: "off"
      }));
      await vi.waitFor(() => {
        expect(view.lastFrame()).toMatch(/background lane bg-[\s\S]*name[\s\S]* asks\./u);
        // The hidden signs are in the name of the lane: the card says so, and a code stands there for them.
        expect(view.lastFrame()).toContain("It holds characters that cannot be seen; they are shown here as codes.");
        expect(view.lastFrame()).toMatch(/\\u[0-9a-f{]/iu);
      });
      expect(view.lastFrame()).not.toContain(hidden);
      expect(decide).not.toHaveBeenCalled();
      await promptTakesEnter();
      view.stdin.write(String.fromCharCode(27));
      await vi.waitFor(() => expect(decide).toHaveBeenCalledWith("deny"));
      view.unmount();
    } finally { await controller.shutdown?.(); }
  }, 60_000);
});

describe("C26 repair background approval provenance", () => {
  it("shows a real legacy background tool's lane in ApprovalOverlay before a grant executes it", async () => {
    const root = await workspace();
    git(root, ["init", "--quiet"]); git(root, ["config", "user.email", "k1-g4@example.invalid"]);
    git(root, ["config", "user.name", "K1 G4 fixture"]); git(root, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
    const requests: TuiApprovalRequest[] = [], sent: ChatConfirmRequest[] = [], ran: string[] = [];
    // Only capture the controller's real confirmation entry point. The background runtime,
    // tool approval gate, lane adapter, safe handlers and rendered overlay below are real.
    let confirm: ((request: ChatConfirmRequest) => Promise<boolean>) | undefined;
    vi.spyOn(inputWorkflow, "handleQuickShell").mockImplementation(async (input) => { confirm = input.confirm; });
    const controller = createLiveTuiController({
      io: { provider, workspace: root, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() },
      args: ["--model", provider.id], workspaceRoot: root
    });
    let runtime: Awaited<ReturnType<typeof createChatBackgroundRuntime>> | undefined;
    try {
      await controller.start(safeTuiHandlers(handlers((r) => { requests.push(r); })));
      controller.runShell!("capture confirmation channel");
      await vi.waitFor(() => expect(confirm).toBeTypeOf("function"), { timeout: 15_000 });
      const tool = defineTool({
        name: "terminal_exec", description: "Structured command fixture; records execution only.",
        inputSchema: { type: "object", properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } }, required: ["command"], additionalProperties: false },
        annotations: withBuiltInToolIdentity("terminal_exec", { destructive: true, risk: "high", approval: { mode: "always" } }),
        execute: (input: Record<string, unknown>) => {
          ran.push([String(input.command), ...((input.args as string[] | undefined) ?? [])].join(" "));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      });
      const memory = new InMemoryMemoryStore(), sessionStore = new InMemoryDurableRunStore();
      const app = createOmega({ providers: [laneProvider], memory, tools: [tool] });
      const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: laneProvider.id, tools: [tool.name] };
      const sessionRecord = await sessionStore.create({ agent,
        input: { input: "", sessionId: "c26-origin", workspaceId: "c26-origin" },
        metadata: { chatSessionId: "c26-origin", projectId: "c26-origin" } });
      runtime = await createChatBackgroundRuntime({
        browserOriginPolicy: browserOriginPolicyFromConfig({}),
        app, provider: laneProvider, memory, tools: [tool], io: { stdout: { write: () => true } },
        approvalIo: { confirm: async (request) => { sent.push(request); return confirm!(request); } },
        isTty: true, json: true, sessionStore, sessionRecord, sessionId: "c26-origin", projectId: "c26-origin", workspaceRoot: root,
        getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], sleep: async () => {},
        subagents: [{ id: "coder", name: "Repair Coder", scope: "all", instructions: "Run the fixture command." }]
      });
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "chmod the lane file" });
      expect(started.ok && started.worktree !== undefined).toBe(true);
      await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 15_000 });
      const request = requests[0]!;
      expect(sent[0]!.decisionIdentity).toBeUndefined(); expect(sent[0]!.decisionDisplay).toBeUndefined();
      expect(request.command).toBe(sent[0]!.command); expect(request.command).not.toContain("background lane");
      expect(request.origin).toBe(sent[0]!.origin); expect(request.origin).toMatch(/^background lane bg-.* · Repair Coder$/u);
      expect(request.fromLocalGate).toBe(false); expect(request.allowPermanent).toBe(false);
      const decide = vi.fn((decision: "once" | "session" | "always" | "deny") => controller.resolveApproval(request.id, decision));
      const view = render(createElement(ApprovalOverlay, {
        theme: defaultTuiTheme, request, onDecide: decide, columns: 120, rows: 40, motion: "off"
      }));
      await vi.waitFor(() => expect(view.lastFrame()).toContain(`${request.origin} asks.`));
      expect(view.lastFrame()).toContain("Omega wants to run chmod 777 lane.txt");
      expect(view.lastFrame()).toMatch(/^ *❯ No *$/mu);
      expect(ran).toEqual([]); expect(decide).not.toHaveBeenCalled();
      // Deliberate navigation then Enter, through the real card's key handler.
      await promptTakesEnter();
      // Up, past a wider yes where the card has one: the plain yes stands first.
      for (let ups = 0; ups < 3; ups += 1) view.stdin.write(`${String.fromCharCode(27)}[A`);
      await vi.waitFor(() => expect(view.lastFrame()).toMatch(/^ *❯ Yes *$/mu));
      expect(view.lastFrame()).toContain(`${request.origin} asks.`); expect(ran).toEqual([]); expect(decide).not.toHaveBeenCalled();
      view.stdin.write(String.fromCharCode(13));
      await vi.waitFor(() => expect(decide).toHaveBeenCalledWith("once"));
      await Promise.all(runtime.tasks.map((task) => task.promise));
      expect(ran).toEqual(["chmod 777 lane.txt"]);
      view.unmount();
    } finally {
      for (const request of requests) controller.resolveApproval(request.id, "deny");
      await runtime?.shutdown(); await controller.shutdown?.();
      for (const entry of git(root, ["worktree", "list", "--porcelain"]).split("\n")) {
        if (entry.startsWith("worktree ") && entry.slice("worktree ".length) !== root) {
          git(root, ["worktree", "remove", "--force", entry.slice("worktree ".length)]);
        }
      }
    }
  }, 60_000);
});

// SITE new-10
describe("K1 G4 new-10 mapped held explanation", () => {
  it("projects header reason, factor and why independently and retains raw agreement inputs", () => {
    const header = { path: "slow" as const, reason: `reason${high}` };
    const gate = { riskLevel: "critical" as const, primaryFactor: `${low}factor${hidden}`, factorReason: "why\\literal" };
    const raw = { header, gate }, identity = createK1Identity(raw, "shell", "local");
    const before = JSON.stringify(raw), display = held(identity, header, gate);
    expect(display.status).toBe("complete"); expect(isK1DisplayFor(identity, display)).toBe(true);
    const text = renderK1Section(display, "detail", "verbatim").text;
    expect(text).toContain("reason\\ud800"); expect(text).toContain("\\udc00factor\\u202e");
    expect(text).toContain("why\\\\literal"); expect(display.hasHidden).toBe(true);
    expect(JSON.stringify(raw)).toBe(before);
    expect(renderK1Section(held(createK1Identity(raw, "shell", "local"), header, gate), "detail", "verbatim").text).toBe(text);
  });
  it("masks original-context factor prose while retaining hidden provenance", () => {
    const value = ["sk", "-", "z".repeat(40)].join("");
    const header = { path: "slow" as const, reason: "high_risk" };
    const gate = { riskLevel: "high" as const, primaryFactor: "fixture", factorReason: `${["api", "key"].join("_")}=${value}${hidden}` };
    const display = held(createK1Identity({ header, gate }, "shell", "local"), header, gate);
    const rendered = renderK1Section(display, "detail", "verbatim");
    expect(rendered.text).not.toContain(value); expect(rendered.text).toContain("[redacted]");
    expect(display.hasHidden).toBe(true); expect(rendered.hasHidden).toBe(true);
    expect(display.fields.find((f) => f.original === gate.factorReason)!.redactions).not.toHaveLength(0);
  });
  it("matches existing printable explanation and rejects unbound source paths", () => {
    const header = { path: "slow" as const, reason: "high_risk" };
    const gate = { riskLevel: "high" as const, primaryFactor: undefined, factorReason: undefined };
    const display = held(createK1Identity({ header, gate }, "shell", "local"), header, gate);
    const legacy = agreement.renderHeldActionExplanation({ agreement: true, disagreementReason: undefined,
      headerSignal: header, gateSignal: gate, hasHeldAction: true, heldActionExplanation: undefined });
    expect(renderK1Section(display, "detail", "verbatim").text).toBe(legacy);
    expect(held(createK1Identity({ command: "different" }, "shell", "local"), header, gate).status).toBe("blocked");
  });
});

// SITE new-11
describe("K1 G4 new-11 background origin producer", () => {
  it("extends original executionId/name separately and preserves callbacks and command identity", async () => {
    const original = pair("chmod 777 fixture.txt", true), seen: ChatConfirmRequest[] = [], onApprovalScope = vi.fn();
    const executionId = `bg-${high}`, name = `${low}name`;
    const lane = channel({ confirm: async (r) => { seen.push(r); return false; } }, executionId, name);
    await lane.io.confirm!({ ...original, onApprovalScope });
    const request = seen[0]!;
    expect(request.decisionDisplay, "new-11 extends rather than silently discarding original lane boundaries").not.toBe(original.decisionDisplay);
    expect(isK1DisplayFor(request.decisionIdentity, request.decisionDisplay)).toBe(true);
    expect(request.decisionDisplay!.status).toBe("complete");
    expect(request.decisionIdentity!.origin).toBe("background");
    expect(request.decisionIdentity!.revision).not.toBe(original.decisionIdentity!.revision);
    expect(request.command).toBe(original.command); expect(request.onApprovalScope).toBe(onApprovalScope);
    expect(request.origin).toBe(`background lane ${executionId} · ${name}`);
    const rendered = renderK1Section(request.decisionDisplay!, "origin", "verbatim");
    expect(rendered.text).toBe("background lane bg-\\ud800 · \\udc00name"); expect(rendered.hasHidden).toBe(true);
    expect(request.decisionDisplay!.fields.some((f) => f.original === executionId)).toBe(true);
    expect(request.decisionDisplay!.fields.some((f) => f.original === name)).toBe(true);
    expect(request.decisionDisplay!.required.length).toBeGreaterThan(original.decisionDisplay!.required.length);
  });
  it("preserves inherited blocked state and never fabricates provenance from serialized origin", async () => {
    const original = pair();
    const invalid = { ...original, decisionDisplay: JSON.parse(JSON.stringify(original.decisionDisplay)) as K1DisplayEnvelope };
    let seen: ChatConfirmRequest | undefined;
    const lane = channel({ confirm: async (r) => { seen = r; return false; } }, "bg", "name");
    await lane.io.confirm!(invalid);
    expect(seen!.decisionDisplay!.status, "new-11 copied envelope is not trusted").toBe("blocked");
  });
  it("retains upstream problems and blocks a joined-only origin without upgrading authority", async () => {
    const raw = { command: "chmod 777 fixture.txt", risk: "high" as const };
    const decisionIdentity = createK1Identity(raw, "shell", "background");
    const decisionDisplay = buildK1Display(decisionIdentity, { fields: [], sections: [], required: [], byteDomains: [],
      inheritedHidden: true, problems: ["missing-required-change"] }, k1OriginalRedactions);
    let request: ChatConfirmRequest | undefined;
    const io: ChatCommandIo = { confirm: async (r) => { request = r; return true; } };
    const lane = channel(io, "bg", "name");
    expect(await lane.io.confirm!({ ...raw, decisionIdentity, decisionDisplay })).toBe(false);
    expect(request!.decisionDisplay!.problems).toContain("missing-required-change");
    expect(request!.decisionDisplay!.hasHidden).toBe(true);
    const legacyOrigin = laneApprovalChannel(io, "already joined origin");
    expect(await legacyOrigin.io.confirm!(pair())).toBe(false);
    expect(request!.decisionDisplay!.problems).toContain("lost-boundary");
    expect(request!.decisionIdentity!.origin).toBe("background");
  });
  it("keeps no-channel denial capability and never creates a raw-stdin reader", () => {
    let pulls = 0;
    const io: ChatCommandIo = { stdin: { async *[Symbol.asyncIterator]() { pulls++; yield "yes\n"; } } };
    const lane = channel(io, "bg", "name");
    expect(lane.interactive).toBe(false); expect(lane.io).toBe(io); expect(lane.io.confirm).toBeUndefined(); expect(pulls).toBe(0);
  });
});

// r4 FINDINGS K1-G4-SEC-r3-01 + K1-G4-CONTRACT-r3-001 (SITE new-05): a canonical argv leaf must keep the
// credential option/key context the command view masks with. Expected strings are pinned literals.
const ALL_SLOTS = ["command", "detail", "origin", "tool", "risk", "factor", "reason", "sandbox", "choices", "kind",
  "destination", "error", "plan"] as const;
function everyRendering(display: K1DisplayEnvelope): string {
  return ALL_SLOTS.flatMap((slot) => (["verbatim", "preview"] as const).flatMap((layout) => [
    renderK1Section(display, slot, layout).text, renderK1Section(display, slot, layout, "single-line").text
  ])).join("\n");
}
function argvOf(inspected: unknown): readonly string[] {
  return (inspected as { readonly args: readonly string[] }).args;
}
describe("K1 G4 r4 new-05 split credential option/value argv aliases", () => {
  const opaque = ["k1", "g4", "opaque", String(731)].join("");
  it("masks a separate --password value in every section while the spawned argv stays raw", async () => {
    const h = shellHarness(true);
    await h.execute(`chmod 777 --password ${opaque}`);
    const display = h.requests[0]!.decisionDisplay!;
    expect(display.status).toBe("complete");
    expect(renderK1Section(display, "command", "verbatim").text).toBe("chmod 777 --password [redacted]");
    expect(renderK1Section(display, "detail", "verbatim").text, "K1-G4-CONTRACT-r3-001 argv alias keeps option context")
      .toBe("\"chmod\"\n\"777\"\n\"--password\"\n\"[redacted]\"");
    expect(everyRendering(display)).not.toContain(opaque);
    const leaf = display.fields.find((f) => f.source.kind === "original" && f.source.path[0] === "argv" && f.source.path[1] === 3);
    expect(leaf!.redactions).toEqual([{ start: 0, end: 13, replacement: "[redacted]" }]);
    expect(display.byteDomains.filter((d) => d.kind === "argv-element-utf8").map((d) => d.totalBytes)).toEqual([5, 3, 10, 13]);
    expect(h.runs).toEqual([{ command: "chmod", args: ["777", "--password", opaque], cwd: "." }]);
  });
  it("masks a separate --api-key value after an operand and keeps a non-credential option value printable", async () => {
    const value = ["opaque", "synthetic", "value"].join("-");
    const h = shellHarness(false);
    await h.execute(`chmod 777 fixture.txt --api-key ${value}`);
    const display = h.requests[0]!.decisionDisplay!;
    expect(renderK1Section(display, "command", "verbatim").text).toBe("chmod 777 fixture.txt --api-key [redacted]");
    expect(renderK1Section(display, "detail", "verbatim").text, "K1-G4-SEC-r3-01 detail line never re-exposes the value")
      .toBe("\"chmod\"\n\"777\"\n\"fixture.txt\"\n\"--api-key\"\n\"[redacted]\"");
    expect(everyRendering(display)).not.toContain(value);
    expect(h.inspected).toEqual([{ command: "chmod", args: ["777", "fixture.txt", "--api-key", value], cwd: "." }]);
    expect(h.runs).toEqual([]);
    const plain = shellHarness(false);
    await plain.execute(`chmod 777 fixture.txt --mode ${opaque}`);
    expect(renderK1Section(plain.requests[0]!.decisionDisplay!, "detail", "verbatim").text, "printable control: no blanket argv mask")
      .toBe(`"chmod"\n"777"\n"fixture.txt"\n"--mode"\n"${opaque}"`);
  });
  it.each([
    { label: "key / separator / value", line: (v: string) => `chmod 777 fixture.txt password = ${v}` },
    { label: "key+separator / value", line: (v: string) => `chmod 777 fixture.txt token: ${v}` },
    { label: "key / separator+value", line: (v: string) => `chmod 777 fixture.txt secret =${v}` },
    { label: "bearer word / value", line: (v: string) => `chmod 777 fixture.txt Authorization: Bearer ${v}` }
  ])("masks the $label split in every section", async ({ line }) => {
    const h = shellHarness(false);
    await h.execute(line(opaque));
    const display = h.requests[0]!.decisionDisplay!;
    expect(display.status).toBe("complete");
    expect(renderK1Section(display, "command", "verbatim").text).not.toContain(opaque);
    expect(renderK1Section(display, "detail", "verbatim").text.split("\n").slice(-1)).toEqual(["\"[redacted]\""]);
    expect(everyRendering(display)).not.toContain(opaque);
    expect(argvOf(h.inspected[0]).slice(-1)[0]!.endsWith(opaque)).toBe(true);
  });
  it.each([
    0x000b, 0x000c, 0x00a0, 0x1680,
    0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
    0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff
  ])("masks credential assignment context across policy whitespace %i without changing argv", async (code) => {
    // These source units are whitespace to the frozen masker but NOT word separators to the POSIX
    // argv planner. The key therefore remains one leaf, and the secret value is the following leaf.
    const key = `password${String.fromCharCode(code)}=`;
    const h = shellHarness(false);
    await h.execute(`chmod 777 fixture.txt ${key} ${opaque}`);
    const display = h.requests[0]!.decisionDisplay!;
    expect(display.status).toBe("complete");
    expect(renderK1Section(display, "command", "verbatim").text).not.toContain(opaque);
    expect(renderK1Section(display, "detail", "verbatim").text.split("\n").slice(-1),
      "credential context retains every frozen-policy whitespace unit").toEqual(["\"[redacted]\""]);
    expect(everyRendering(display)).not.toContain(opaque);
    expect(h.inspected).toEqual([{ command: "chmod", args: ["777", "fixture.txt", key, opaque], cwd: "." }]);
    expect(h.runs).toEqual([]);
  });
  it("force-masks credential-option values even where the frozen policy keeps a path or placeholder pointer", async () => {
    for (const [option, value] of [["--token-file", "./fixture.txt"], ["--api-key", "<file>"]] as const) {
      const h = shellHarness(false);
      const line = `chmod 777 fixture.txt ${option} '${value}'`;
      await h.execute(line);
      const display = h.requests[0]!.decisionDisplay!;
      expect(renderK1Section(display, "command", "verbatim").text, "frozen policy keeps the pointer in the command view").toBe(line);
      expect(renderK1Section(display, "detail", "verbatim").text.split("\n").slice(-2)).toEqual([`"${option}"`, "\"[redacted]\""]);
      expect(argvOf(h.inspected[0]).slice(-2)).toEqual([option, value]);
    }
  });
});

// r4 FINDING K1-G4-SEC-r3-02 (SITE new-11): the coordinated-reader route has no request-level hook for the
// origin adapter, so it must not be an approval route for a lane at all.
const laneProvider: ModelProvider = {
  id: "k1-g4-lane-fixture", supports: ["text"],
  generate: async (request: ModelRequest): Promise<ModelResponse> =>
    request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")
      ? { content: "lane artifact" }
      : { content: "", toolCalls: [{ id: "lane-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "chmod", args: ["777", "lane.txt"] } }] }
};
function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
describe("K1 G4 r4 new-11 coordinated-reader lane channel", () => {
  it("fails closed for a reader-only channel and keeps the confirm adapter route", () => {
    let reads = 0;
    const io: ChatCommandIo = { stdout: { write: () => true }, readControlLine: async () => { reads++; return "once"; } };
    const lane = channel(io, "bg-1", `lane${hidden}`);
    expect(lane.interactive, "K1-G4-SEC-r3-02 reader route cannot bypass the origin adapter").toBe(false);
    expect(lane.io.confirm).toBeUndefined(); expect(reads).toBe(0);
    expect(laneApprovalChannel(io, "background lane bg-1 · lane").interactive).toBe(false);
    const adapted = channel({ ...io, confirm: async () => false }, "bg-1", "lane");
    expect(adapted.interactive).toBe(true); expect(adapted.io.confirm).toBeTypeOf("function"); expect(reads).toBe(0);
  });
  it("never runs a lane's gated command or reads an answer through the line-mode coordinated reader", async () => {
    const root = await workspace();
    git(root, ["init", "--quiet"]); git(root, ["config", "user.email", "k1-g4@example.invalid"]);
    git(root, ["config", "user.name", "K1 G4 fixture"]); git(root, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
    const ran: string[] = [], printed: string[] = [];
    let reads = 0;
    const tool = defineTool({
      name: "terminal_exec",
      description: "Run a structured command (fixture).",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
        required: ["command"],
        additionalProperties: false
      },
      annotations: withBuiltInToolIdentity("terminal_exec", { destructive: true, risk: "high", approval: { mode: "always" } }),
      execute: (input: Record<string, unknown>) => {
        ran.push([String(input.command), ...((input.args as string[] | undefined) ?? [])].join(" "));
        return { exitCode: 0, stdout: "", stderr: "" };
      }
    });
    const memory = new InMemoryMemoryStore(), sessionStore = new InMemoryDurableRunStore();
    const app = createOmega({ providers: [laneProvider], memory, tools: [tool] });
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: laneProvider.id, tools: [tool.name] };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "k1-g4-reader", workspaceId: "k1-g4" },
      metadata: { chatSessionId: "k1-g4-reader", projectId: "k1-g4" }
    });
    const readerIo: ChatCommandIo = {
      stdout: { write: (v) => { printed.push(typeof v === "string" ? v : Buffer.from(v).toString("utf8")); return true; } },
      readControlLine: async () => { reads++; return "o"; }
    };
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app, provider: laneProvider, memory, tools: [tool], io: { stdout: { write: () => true } }, approvalIo: readerIo,
      isTty: true, json: true, sessionStore, sessionRecord, sessionId: "k1-g4-reader", projectId: "k1-g4", workspaceRoot: root,
      getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], sleep: async () => {},
      subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Make a focused fixture edit." }]
    });
    try {
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "chmod the lane file" });
      expect(started.ok && started.worktree !== undefined).toBe(true);
      await Promise.all(runtime.tasks.map((task) => task.promise));
      expect(ran, "K1-G4-SEC-r3-02 unadapted reader route fails closed").toEqual([]);
      expect(reads).toBe(0); expect(printed.join("")).not.toContain("chmod 777");
    } finally {
      await runtime.shutdown();
      try {
        for (const entry of git(root, ["worktree", "list", "--porcelain"]).split("\n")) {
          if (entry.startsWith("worktree ") && entry.slice("worktree ".length) !== root) {
            git(root, ["worktree", "remove", "--force", entry.slice("worktree ".length)]);
          }
        }
      } catch {
        // best-effort fixture cleanup
      }
    }
  }, 30_000);
});


// r5 P1 K1-G4-CONTRACT-r4-001: POSIX quote/escape removal can erase the boundary the
// original-command masker relied on. Expected argv and display strings are independent literals.
describe("K1 G4 r5 new-05 original-command mask custody after POSIX parsing", () => {
  const opaque = ["k1", "g4", "opaque", String(731)].join("");
  it.each([
    { label: "single-quoted option after a literal", quote: "'", prefix: "prefix" },
    { label: "double-quoted option after a literal", quote: '"', prefix: "prefix" },
    { label: "single-quoted option after a dash", quote: "'", prefix: "prefix-" },
    { label: "double-quoted option after a dash", quote: '"', prefix: "prefix-" }
  ])("retains the original mask for $label", async ({ quote, prefix }) => {
    const h = shellHarness(false), signal = new AbortController().signal;
    const argument = `${prefix}--password ${opaque}`;
    const command = `chmod 777 ${prefix}${quote}--password ${opaque}${quote}`;
    await h.execute(command, signal);
    const request = h.requests[0]!, display = request.decisionDisplay!;
    expect(display.status).toBe("complete");
    expect(request.command).toBe(command);
    expect(renderK1Section(display, "command", "verbatim").text).not.toContain(opaque);
    expect(everyRendering(display), "K1-G4-CONTRACT-r4-001 original mask cannot be lost in canonical aliases").not.toContain(opaque);
    expect(renderK1Section(display, "detail", "verbatim").text).toBe('"[redacted]"\n"[redacted]"\n"[redacted]"');
    expect(display.fields.filter((f) => f.source.kind === "original" && f.source.path[0] === "argv").map((f) => f.original))
      .toEqual(["chmod", "777", argument]);
    expect(display.byteDomains.filter((d) => d.kind === "argv-element-utf8").map((d) => d.totalBytes))
      .toEqual([5, 3, Buffer.byteLength(argument)]);
    expect(h.inspected).toEqual([{ command: "chmod", args: ["777", argument], cwd: ".", signal }]);
    expect(h.runs).toEqual([]);
  });
  it.each(["'", '"', "\\"])("retains known-prefix masking across removed syntax %j", async (syntax) => {
    const value = ["sk", "-", "z".repeat(40)].join("");
    const command = syntax === "\\" ? `chmod 777 prefix\\${value}` : `chmod 777 prefix${syntax}${value}${syntax}`;
    const h = shellHarness(false);
    await h.execute(command);
    const display = h.requests[0]!.decisionDisplay!;
    expect(display.status).toBe("complete");
    expect(renderK1Section(display, "command", "verbatim").text).not.toContain(value);
    expect(everyRendering(display), "quote removal cannot turn masked key material into an unmasked prefixed word").not.toContain(value);
    expect(renderK1Section(display, "detail", "verbatim").text).toBe('"[redacted]"\n"[redacted]"\n"[redacted]"');
    expect(h.inspected).toEqual([{ command: "chmod", args: ["777", `prefix${value}`], cwd: "." }]);
    expect(h.runs).toEqual([]);
  });
  it("retains hidden custody and raw execution/AbortSignal identity when an injected confirmer approves", async () => {
    const h = shellHarness(true), signal = new AbortController().signal;
    const argument = `prefix--password ${opaque}${hidden}`;
    const command = `chmod 777 prefix'--password ${opaque}${hidden}'`;
    await h.execute(command, signal);
    const display = h.requests[0]!.decisionDisplay!;
    expect(everyRendering(display)).not.toContain(opaque);
    expect(display.hasHidden).toBe(true);
    expect(h.requests[0]!.hasHiddenControlCharacters).toBe(true);
    expect(renderK1Section(display, "detail", "preview").hasHidden).toBe(true);
    expect(h.inspected).toEqual([{ command: "chmod", args: ["777", argument], cwd: ".", signal }]);
    expect(h.runs).toEqual(h.inspected);
    expect(JSON.parse(h.output.join(""))).toEqual({ bash: command, exitCode: 0, timedOut: false });
  });
  it("keeps a benign quote-concatenated option printable when no original mask exists", async () => {
    const h = shellHarness(false);
    const command = `chmod 777 prefix'--mode ${opaque}'`;
    await h.execute(command);
    const display = h.requests[0]!.decisionDisplay!;
    expect(display.status).toBe("complete");
    expect(renderK1Section(display, "command", "verbatim").text).toBe(command);
    expect(renderK1Section(display, "detail", "verbatim").text).toBe(`"chmod"\n"777"\n"prefix--mode ${opaque}"`);
    expect(h.inspected).toEqual([{ command: "chmod", args: ["777", `prefix--mode ${opaque}`], cwd: "." }]);
    expect(h.runs).toEqual([]);
  });
});
