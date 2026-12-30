import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { saveApprovalRule, loadApprovalRules } from "../approval-rules.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { approvalOptionsForRequest } from "./components/approval-keys.js";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { approvalEnterDefault } from "./components/approval-default-tier.js";
import type { ChatTuiController, TuiApprovalDenyCause, TuiApprovalRequest, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";

/**
 * F4 through the REAL live controller: the card the operator sees for an `edit_file` call is built by
 * the gate AND forwarded by the controller's confirm bridge. Before, the bridge forwarded only the
 * command, so even a gate that produced a diff would have shown `edit <path>` with nothing under it.
 */

const SKEPTIC_AGENT_IDS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};

/** Asks for ONE file change (a surgical edit by default), then answers once it sees the tool result. */
class EditOnceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  constructor(
    private readonly call: { readonly name: string; readonly arguments: JsonObject } = {
      name: "edit_file",
      arguments: { path: "math.ts", oldString: "return a - b;", newString: "return a + b;" }
    }
  ) {}

  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
    if (request.messages.some((message) => message.role === "tool" && message.toolCallId === "edit-1")) {
      return { content: "edit fixture completed." };
    }
    return {
      content: "",
      toolCalls: [{ id: "edit-1", name: this.call.name, arguments: this.call.arguments }]
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

function handlers(
  approvals: TuiApprovalRequest[],
  status: Partial<TuiStatus>[],
  onApproval: (request: TuiApprovalRequest) => void,
  tools: TuiTool[] = []
): TuiEventHandlers {
  return {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: (tool) => { tools.push(tool); },
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: (request) => {
      approvals.push(request);
      onApproval(request);
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
}

describe("live controller — edit approval card (F4)", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  // An answer for the chat is kept in Omega's own home, for the next time the chat is opened.
  let home = "";
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-approval-home-"));
    vi.stubEnv("OMEGA_HOME", home);
  });
  afterEach(async () => {
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  it("forwards the diff and offers once, allow-edits-this-session or deny — never a saved rule keyed on a file name", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const original = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
    await writeFile(path.join(ws, "math.ts"), original);

    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: { provider: new EditOnceProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => { live.resolveApproval(request.id, "deny"); }));
    live.setWorkflowMode?.("direct");
    live.submit("fix the subtraction in add");

    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    expect(approvals).toHaveLength(1);
    const card = approvals[0]!;
    expect(card.command).toBe("edit math.ts");
    expect(card.kind).toBe("file_edit");
    expect(card.factor).toBe("file_edit");
    expect(card.detail).toContain("-  return a - b;");
    expect(card.detail).toContain("+  return a + b;");
    // X07 — `session` here is the session's auto-edit switch; `always` (a rule keyed on a file name) never.
    expect(card.allowedDecisions).toEqual(["deny", "once", "session"]);
    expect(card.allowPermanent).toBe(false);
    // Tiered default: the gate placed the edit inside the workspace, so the card may open on "once".
    expect(card.workspaceContained).toBe(true);
    // …and it came from THIS process's gate — the only source a `once` default trusts.
    expect(card.fromLocalGate).toBe(true);
    expect(approvalEnterDefault(card)).toBe("once");
    // Denied ⇒ nothing was written.
    expect(await readFile(path.join(ws, "math.ts"), "utf8")).toBe(original);
  }, 30_000);

  it("omits the project-rule choice for a git_destructive_local command card", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(ws, "fixture.txt"), "preserve fixture\n");
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: {
        provider: new EditOnceProvider({ name: "terminal_exec", arguments: { command: "git", args: ["clean", "-fd"] } }),
        memory: new InMemoryMemoryStore(), workspace: ws
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"], workspaceRoot: ws,
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => live.resolveApproval(request.id, "deny")));
    live.setWorkflowMode?.("direct");
    live.submit("ask me about the fixture cleanup");
    await vi.waitFor(() => expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true), { timeout: 20_000 });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ factor: "git_destructive_local", allowPermanent: false });
    expect(approvalOptionsForRequest(approvals[0]!)).toEqual(["deny", "once"]);
    expect(approvals[0]!.yes?.always).toMatch(/^this can lose .*fixture\.txt.*, which (?:is|are) in no commit$/);
    expect(approvalEnterDefault(approvals[0]!)).toBe("deny");
    expect(await readFile(path.join(ws, "fixture.txt"), "utf8")).toBe("preserve fixture\n");
  }, 30_000);

  // Honest decline copy, end to end: what the card's answer was is what the model and the tool card
  // are told — the operator's deny, or no answer at all (here: the unattended auto-deny timer).
  it.each([
    [undefined, "Not run: you said no.", "operator"],
    ["timed_out", "its approval card got no answer", "no_answer"],
    ["words", "Not run: you said no.", "operator"]
  ] as const)("a deny with cause %s reads as %s", async (cause: TuiApprovalDenyCause | "words" | undefined, cardCopy, refusedBy) => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(ws, "math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
    const provider = new EditOnceProvider();
    const seen: string[] = [];
    const recording: ModelProvider = {
      id: provider.id,
      supports: provider.supports,
      generate: async (request) => {
        seen.push(...request.messages.filter((message) => message.role === "tool").map((message) => String(message.content)));
        return provider.generate(request);
      },
      stream: (request) => {
        seen.push(...request.messages.filter((message) => message.role === "tool").map((message) => String(message.content)));
        return provider.stream(request);
      }
    };
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const tools: TuiTool[] = [];
    const live = createLiveTuiController({
      io: { provider: recording, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => {
      if (cause === undefined) live.resolveApproval(request.id, "deny");
      else if (cause === "words") live.resolveApproval(request.id, "deny", undefined, "write a test first");
      else live.resolveApproval(request.id, "deny", cause);
    }, tools));
    live.setWorkflowMode?.("direct");
    live.submit("fix the subtraction in add");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    const card = tools.filter((tool) => tool.name === "edit_file").at(-1);
    expect(card?.output ?? "").toContain(cardCopy);
    expect(seen.some((content) => content.includes(`"refusedBy":"${refusedBy}"`))).toBe(true);
    expect(seen.some((content) => content.includes("write a test first"))).toBe(cause === "words");
  }, 30_000);

  it("a page that the person declined says its whole address with its end", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const url = `https://shop.example/${"part/".repeat(12)}one`;
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const tools: TuiTool[] = [];
    const live = createLiveTuiController({
      io: { provider: new EditOnceProvider({ name: "web_fetch", arguments: { url } }), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => live.resolveApproval(request.id, "deny"), tools));
    live.setWorkflowMode?.("direct");
    live.submit("read the page about the parts");
    await vi.waitFor(() => expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true), { timeout: 20_000 });
    expect(approvals).toHaveLength(1);
    const pages = tools.filter(({ name }) => name === "web_fetch");
    expect(pages.map(({ state }) => state)).not.toContain("running");
    expect(pages.at(-1)).toMatchObject({ state: "failed", whole: url });
    expect(pages.at(-1)?.detail).not.toBe(url);
  }, 30_000);

  // Review finding — a file_write card looked like the edit card (same kind, same diff) but offered
  // session and always on the label `write <path>`; "always" saved a durable rule for that text, which
  // can only ever match a terminal_exec command line. Both edit-style cards offer the same three answers:
  // once, allow edits this session (X07), or deny — never always.
  it("a file_write card offers once, allow-edits-this-session or deny, like an edit", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const original = "alpha\nbeta\n";
    await writeFile(path.join(ws, "notes.md"), original);

    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: {
        provider: new EditOnceProvider({ name: "file_write", arguments: { path: "notes.md", content: "alpha\ngamma\n" } }),
        memory: new InMemoryMemoryStore(),
        workspace: ws
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => { live.resolveApproval(request.id, "deny"); }));
    live.setWorkflowMode?.("direct");
    live.submit("replace beta with gamma in the notes");

    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    expect(approvals).toHaveLength(1);
    const card = approvals[0]!;
    expect(card.command).toBe("write notes.md");
    expect(card.kind).toBe("file_edit");
    expect(card.detail).toContain("+gamma");
    expect(card.allowedDecisions).toEqual(["deny", "once", "session"]);
    expect(card.allowPermanent).toBe(false);
    expect(await readFile(path.join(ws, "notes.md"), "utf8")).toBe(original);
  }, 30_000);

  // X07 (LOOP-12, PAR-16) — the card's answer for the chat applies the edit and is kept with the folder the card names.
  // The mode stays what the person picked.
  it("the answer for the chat applies the edit and leaves the mode as it is", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(ws, "math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const messages: string[] = [];
    const live = createLiveTuiController({
      io: { provider: new EditOnceProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    const h = handlers(approvals, status, (request) => { live.resolveApproval(request.id, "session"); });
    await live.start({ ...h, onMessage: (message) => { messages.push(message.text); } });
    live.setWorkflowMode?.("direct");
    expect(live.permissionMode?.()).toBe("default");
    live.submit("fix the subtraction in add");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    expect(approvals).toHaveLength(1);
    expect(await readFile(path.join(ws, "math.ts"), "utf8")).toContain("return a + b;");
    expect(approvals[0]!.yes?.again).toBe(`all edits, new files and renames in ${path.basename(ws)}, in this chat`);
    expect(live.permissionMode?.()).toBe("default");
    expect(status.some((frame) => frame.mode === "auto-edit")).toBe(false);
    expect(messages.some((message) => message.startsWith("permission mode"))).toBe(false);
    expect(readdirSync(path.join(home, "chat-answers"))).toEqual([expect.stringMatching(/^[0-9a-f]{40}\.\d+\.open$/u)]);
  }, 30_000);

  it("allow edits this session on a command card never changes the permission mode", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    execFileSync("mkdir", [path.join(ws, "sub")], { stdio: "ignore" });
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: {
        provider: new EditOnceProvider({ name: "shell", arguments: { command: "chmod -R 777 sub" } }),
        memory: new InMemoryMemoryStore(),
        workspace: ws
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => { live.resolveApproval(request.id, "session"); }));
    live.setWorkflowMode?.("direct");
    live.submit("open up the sub directory");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });
    expect(approvals.length).toBeGreaterThan(0);
    expect(approvals[0]!.kind).toBeUndefined();
    expect(live.permissionMode?.()).toBe("default");
  }, 30_000);
});


describe("DX8-CORE-01 deletes always ask through the real controller", () => {
  let home: string;
  let workspace: string;
  let live: ChatTuiController | undefined;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-delete-home-"));
    workspace = await mkdtemp(path.join(tmpdir(), "omega-delete-workspace-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, "omega"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trust" });
  });
  afterEach(async () => {
    await (live?.shutdown?.() ?? Promise.resolve(live?.stop()));
    live = undefined;
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it.each(["same path", "different path", "earlier session"] as const)("a saved delete rule cannot suppress the card: %s", async (scenario) => {
    let target = "note.txt";
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"],
      async generate(request) {
        if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
        const lastUser = request.messages.map((m) => m.role).lastIndexOf("user");
        if (request.messages.slice(lastUser + 1).some((m) => m.role === "tool")) return { content: "delete fixture completed." };
        return { content: "", toolCalls: [{ id: `delete-${lastUser}`, name: "file_delete", arguments: { path: target } }] };
      },
    };
    if (scenario === "earlier session") {
      saveApprovalRule({ workspaceRoot: workspace, pattern: "delete note.txt", sessionId: "old-session" });
    }
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    let decision: "once" | "deny" = scenario === "earlier session" ? "deny" : "once";
    live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace, env: process.env },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"], workspaceRoot: workspace,
    });
    await live.start(handlers(approvals, status, (request) => { live!.resolveApproval(request.id, decision); }));
    live.setWorkflowMode?.("direct");
    const runDelete = async () => {
      status.length = 0;
      live!.submit(`delete ${target}`);
      await vi.waitFor(() => expect(status.some((s) => s.busy === false && s.settledTurn === true)).toBe(true), { timeout: 20_000 });
    };
    await writeFile(path.join(workspace, target), "original contents\n");
    if (scenario !== "earlier session") {
      await runDelete();
      expect(existsSync(path.join(workspace, target))).toBe(false); // once still executes
      saveApprovalRule({ workspaceRoot: workspace, pattern: "delete note.txt", sessionId: "fixture-session" });
      if (scenario === "different path") target = "other.txt";
      await writeFile(path.join(workspace, target), "replacement contents\n");
      decision = "deny";
    }
    expect(loadApprovalRules(workspace).chainOk).toBe(true);
    await runDelete();
    expect.soft(approvals).toHaveLength(scenario === "earlier session" ? 1 : 2);
    for (const card of approvals) {
      expect.soft(card.allowedDecisions).toEqual(["deny", "once"]);
      expect.soft(card.allowPermanent).toBe(false);
      expect.soft(approvalOptionsForRequest(card)).toEqual(["deny", "once"]);
    }
    expect(existsSync(path.join(workspace, target))).toBe(true); // deny preserves the new bytes
    expect(await readFile(path.join(workspace, target), "utf8")).toBe(scenario === "earlier session" ? "original contents\n" : "replacement contents\n");
  }, 60_000);

  // The gate asks about these each time, so their cards offer nothing to keep, and "always" that an earlier version
  // saved for exactly this line does not count there: the same in the full screen and in the line chat.
  it.each([
    ["a place outside, nothing saved", "outside", false, 1],
    ["a place outside, exactly this line saved", "outside", true, 1],
    ["input that the saved line does not name", "input", true, 1],
    ["a link whose target the saved line does not name", "link", true, 1]
  ] as const)("a command with %s", async (scenario, what, saved, cards) => {
    const outside = path.join(home, "probe");
    await symlink(outside, path.join(workspace, "link.txt"));
    await writeFile(outside, "x");
    const [line, args]: readonly [string, JsonObject] = what === "outside" ? [`chmod 777 ${outside}`, { command: "chmod", args: ["777", outside] }]
      : what === "input" ? ["bash", { command: "bash", args: [], stdin: "true" }]
        : ["cat link.txt", { command: "cat", args: ["link.txt"] }];
    if (saved) saveApprovalRule({ workspaceRoot: workspace, pattern: line, sessionId: "old-session" });
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    live = createLiveTuiController({
      io: { provider: new EditOnceProvider({ name: "terminal_exec", arguments: args }), memory: new InMemoryMemoryStore(), workspace, env: process.env },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"], workspaceRoot: workspace,
    });
    await live.start(handlers(approvals, status, (request) => { live!.resolveApproval(request.id, "deny"); }));
    live.setWorkflowMode?.("direct");
    live.submit("run the probe");
    await vi.waitFor(() => expect(status.some((s) => s.busy === false && s.settledTurn === true)).toBe(true), { timeout: 20_000 });
    expect(approvals, scenario).toHaveLength(cards);
    for (const card of approvals) expect(approvalOptionsForRequest(card)).toEqual(["deny", "once"]);
  }, 30_000);
});

// A card offers only the grants its session can honour, and the receipt says only what is true.
describe("approval card grants follow directory trust through the real controller", () => {
  let home: string;
  let workspace: string;
  let live: ChatTuiController | undefined;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-grants-home-"));
    workspace = await mkdtemp(path.join(tmpdir(), "omega-grants-workspace-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, "omega"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  });
  afterEach(async () => {
    await (live?.shutdown?.() ?? Promise.resolve(live?.stop()));
    live = undefined;
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  async function cardsFor(
    call: { readonly name: string; readonly arguments: JsonObject },
    decision: "deny" | "always" = "deny"
  ): Promise<{ readonly approvals: TuiApprovalRequest[]; readonly messages: string[] }> {
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const messages: string[] = [];
    live = createLiveTuiController({
      io: { provider: new EditOnceProvider(call), memory: new InMemoryMemoryStore(), workspace, env: process.env },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"], workspaceRoot: workspace,
    });
    const h = handlers(approvals, status, (request) => live!.resolveApproval(request.id, decision));
    await live.start({ ...h, onMessage: (message) => { messages.push(message.text); } });
    live.setWorkflowMode?.("direct");
    live.submit("check the curl version");
    await vi.waitFor(() => expect(status.some((s) => s.busy === false && s.settledTurn === true)).toBe(true), { timeout: 20_000 });
    return { approvals, messages };
  }

  const curl = { name: "terminal_exec", arguments: { command: "curl", args: ["--version"] } };

  it("a trusted folder's command card keeps session and always, and the receipt is true", async () => {
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trust" });
    const { approvals, messages } = await cardsFor(curl, "always");
    expect(approvals).toHaveLength(1);
    expect(approvalOptionsForRequest(approvals[0]!)).toEqual(["deny", "once", "session", "always"]);
    expect(messages.some((text) => text.startsWith("✓ saved rule #1 — this exact command skips the prompt here"))).toBe(true);
    expect(loadApprovalRules(workspace).rules.map((rule) => rule.pattern)).toEqual(["curl --version"]);
  }, 30_000);

  // The overlay matches saved rules on the card's command alone, so a call shape whose gate withholds remembered
  // grants must not offer `always`: a rule saved as `python3` must not skip a later card for different stdin.
  it.each<[string, string, JsonObject]>([
    ["interpreter stdin", "python3", { command: "python3", stdin: "print(1)" }],
    ["an outside-workspace read", "cat /etc/hosts", { command: "cat", args: ["/etc/hosts"] }]
  ])("in a trusted folder, a saved rule does not skip the card for %s, which offers once or deny only", async (_label, pattern, args) => {
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trust" });
    saveApprovalRule({ workspaceRoot: workspace, pattern, sessionId: "fixture-rule" });
    const { approvals } = await cardsFor({ name: "terminal_exec", arguments: args });
    expect(approvals).toHaveLength(1);
    expect(approvalOptionsForRequest(approvals[0]!)).toEqual(["deny", "once"]);
  }, 30_000);

  it("a trusted folder's git_destructive_local card offers once only, never session or always", async () => {
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trust" });
    // Where `git clean` would remove nothing, nobody is asked (git-work-card.ts): give it a file to lose.
    await writeFile(path.join(workspace, "untracked.txt"), "not saved anywhere\n");
    const { approvals } = await cardsFor({ name: "terminal_exec", arguments: { command: "git", args: ["clean", "-fd"] } });
    expect(approvals).toHaveLength(1);
    // What throws work away is allowed one time only, also in a trusted folder (yes-kinds.ts, isForOnce).
    expect(approvalOptionsForRequest(approvals[0]!)).toEqual(["deny", "once"]);
  }, 30_000);

  it("a store saved under another Omega home is named as such when a save moves it aside, not as tampering", async () => {
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trust" });
    saveApprovalRule({ workspaceRoot: workspace, pattern: "curl -V", sessionId: "other-home", env: { ...process.env, OMEGA_HOME: path.join(home, "other-omega") } });
    const { messages } = await cardsFor(curl, "always");
    const receipt = messages.find((text) => text.startsWith("✓ saved rule #1"));
    expect(receipt).toContain("could not be verified with this Omega home's key (saved under another Omega home or profile, or edited)");
    expect(receipt).not.toContain("failed verification");
  }, 30_000);
});
