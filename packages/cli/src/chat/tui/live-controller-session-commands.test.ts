/**
 * Session and slash-command behaviour that only the REAL live controller can show: the capture io the
 * TUI hands its slash registry, and how commands reach it. Drives `createLiveTuiController` (the TUI's
 * own dispatch surface), not line mode.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

/** Every clipboard write the controller makes goes here — a test must never touch a real clipboard. */
const clipboard = vi.hoisted(() => ({ copied: [] as string[], land: true }));

vi.mock("../clipboard-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clipboard-delivery.js")>()),
  terminalClipboardCopyText: () => (text: string) => {
    if (!clipboard.land) {
      throw new Error("no clipboard route: fixture");
    }
    clipboard.copied.push(text);
  }
}));

const { createLiveTuiController } = await import("./live-controller.js");

class ReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
  return { handlers, messages, status };
}

async function createGitTestWorkspace(prefix: string): Promise<string> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), prefix));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "tui-test@example.invalid"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "TUI test"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "commit", "--allow-empty", "--quiet", "-m", "test fixture"], { stdio: "ignore" });
  return workspaceRoot;
}

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];

async function startController(): Promise<{ controller: ChatTuiController; c: ReturnType<typeof collector> }> {
  const workspaceRoot = await createGitTestWorkspace("omega-tui-session-commands-");
  const c = collector();
  const controller = createLiveTuiController({
    io: { provider: new ReplyProvider(), memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
    args: ["--model", "gemini-3.5-flash", "--no-society-auto"],
    workspaceRoot
  });
  started.push({ controller, workspaceRoot });
  await controller.start(c.handlers);
  return { controller, c };
}

const systemText = (messages: readonly TuiMessage[]): string =>
  messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");

afterEach(async () => {
  clipboard.copied.length = 0;
  clipboard.land = true;
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("/copy-context in the TUI reaches the real clipboard, and says so only when it did", () => {
  it("copies through the terminal clipboard route, not an OSC-52 escape into the transcript capture", async () => {
    // Was: the capture io claimed isTty with no copyText, so the escape went into the transcript
    // capture (then sanitised away) and the receipt said "Copied … via the terminal's OSC-52 escape".
    const { controller, c } = await startController();
    const before = c.messages.length;
    controller.dispatchSlash!("/copy-context");
    await vi.waitFor(() => expect(systemText(c.messages.slice(before))).toMatch(/copied|not copied|clipboard/i), { timeout: 20_000 });
    expect(clipboard.copied).toHaveLength(1);
    expect(clipboard.copied[0]!.length).toBeGreaterThan(0);
    expect(systemText(c.messages.slice(before))).toContain("Copied");
  }, 60_000);

  it("reports a failed copy (never 'Copied') when no clipboard route lands", async () => {
    clipboard.land = false;
    const { controller, c } = await startController();
    const before = c.messages.length;
    controller.dispatchSlash!("/copy-context");
    await vi.waitFor(() => expect(c.messages.length).toBeGreaterThan(before), { timeout: 20_000 });
    await vi.waitFor(() => expect(c.status.at(-1)?.busy).toBe(false), { timeout: 20_000 });
    expect(systemText(c.messages.slice(before))).not.toContain("Copied");
  }, 60_000);
});

describe("/copy-context --json in the TUI keeps the scripting contract", () => {
  // The JSON receipt says copiedToClipboard:true only when a route landed. When none did, it is
  // fallback-ready and carries the text in fallbackText (the same contract context-surface.test.ts
  // pins for an injected copyText).
  const copyReceipt = (messages: readonly TuiMessage[]): Record<string, unknown> | undefined => {
    const line = systemText(messages).split("\n").find((candidate) => candidate.includes('"copy":{'));
    return line === undefined ? undefined : (JSON.parse(line.slice(line.indexOf("{"))) as { copy: Record<string, unknown> }).copy;
  };

  it("a landed copy reports copied; a failed one is fallback-ready with the text", async () => {
    const { controller, c } = await startController();
    let before = c.messages.length;
    controller.dispatchSlash!("/copy-context --json");
    await vi.waitFor(() => expect(copyReceipt(c.messages.slice(before))).toBeDefined(), { timeout: 20_000 });
    expect(copyReceipt(c.messages.slice(before))).toMatchObject({ ok: true, status: "copied", copiedToClipboard: true });
    expect(clipboard.copied).toHaveLength(1);

    clipboard.land = false;
    await vi.waitFor(() => expect(c.status.at(-1)?.busy).toBe(false), { timeout: 20_000 });
    before = c.messages.length;
    controller.dispatchSlash!("/copy-context --json");
    await vi.waitFor(() => expect(copyReceipt(c.messages.slice(before))).toBeDefined(), { timeout: 20_000 });
    const failed = copyReceipt(c.messages.slice(before))!;
    expect(failed).toMatchObject({ ok: false, status: "fallback-ready", copiedToClipboard: false, fallbackReady: true });
    expect(String(failed.fallbackText)).toContain("context:");
  }, 60_000);
});

describe("after a FAILED startup, slash commands tell the truth about the dead session", () => {
  it("/retry-start re-runs startup in process and reports that it still failed (never 'Startup already succeeded')", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-failed-start-");
    const home = await mkdtemp(path.join(tmpdir(), "omega-tui-failed-start-home-"));
    const c = collector();
    const controller = createLiveTuiController({
      // No provider, no credentials anywhere this process can see → startup refuses.
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), PATH: process.env.PATH ?? "" }
      },
      args: ["--backend", "openai", "--model", "gpt-4o"],
      workspaceRoot
    });
    started.push({ controller, workspaceRoot });
    await controller.start(c.handlers);
    expect(c.status.some((s) => s.statusLabel === "no backend" || s.statusLabel === "error"), JSON.stringify(c.status)).toBe(true);

    const before = c.messages.length;
    controller.dispatchSlash!("/retry-start");
    await vi.waitFor(() => expect(c.messages.length).toBeGreaterThan(before), { timeout: 20_000 });
    expect(systemText(c.messages.slice(before))).toContain("retrying session startup");
    // The retry is fire-and-forget: wait for its outcome before tearing the home down. Nothing changed,
    // so the second start fails the same way and the session stays in the failed-start state.
    await vi.waitFor(() => expect(c.messages.some((m, i) => i >= before && m.id.startsWith("sys-retry-fail-"))).toBe(true), { timeout: 20_000 });
    const reply = systemText(c.messages.slice(before));
    expect(reply).not.toContain("Startup already succeeded");
    expect(reply).not.toContain("session started");
    expect(controller.hasStartupFailure?.()).toBe(true);
    await rm(home, { recursive: true, force: true });
  }, 60_000);
});

describe("/add-dir in the TUI makes the directory readable, as its receipt says", () => {
  it("a file_read outside the workspace succeeds after /add-dir of its directory", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "omega-tui-add-dir-"));
    const target = path.join(outside, "note.txt");
    await writeFile(target, "EXTERNAL-READ-MARKER-4242\n", "utf8");
    const toolResults: string[] = [];
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      async generate(request) {
        return reply(request);
      },
      async *stream(request) {
        const response = reply(request);
        for (const toolCall of response.toolCalls ?? []) {
          yield { kind: "model.stream.tool_call", toolCall };
        }
        if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
        yield { kind: "model.stream.completed", response };
      }
    };
    function reply(request: ModelRequest): ModelResponse {
      const serialized = JSON.stringify(request.messages);
      if (serialized.includes("VERDICT:")) {
        return { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
      }
      const toolMessage = request.messages.find((message) => message.role === "tool" && message.toolCallId === "read-outside-1");
      if (toolMessage !== undefined) {
        toolResults.push(typeof toolMessage.content === "string" ? toolMessage.content : JSON.stringify(toolMessage.content));
        return { content: "read it" };
      }
      return { content: "", toolCalls: [{ id: "read-outside-1", name: "file_read", arguments: { path: target } }] };
    }

    const workspaceRoot = await createGitTestWorkspace("omega-tui-add-dir-ws-");
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "gemini-3.5-flash", "--no-society-auto"],
      workspaceRoot
    });
    started.push({ controller, workspaceRoot });
    await controller.start(c.handlers);

    const before = c.messages.length;
    controller.dispatchSlash!(`/add-dir ${outside}`);
    await vi.waitFor(() => expect(systemText(c.messages.slice(before))).toContain(outside), { timeout: 20_000 });
    await vi.waitFor(() => expect(c.status.at(-1)?.busy).toBe(false), { timeout: 20_000 });

    controller.submit("read the note in the added directory");
    await vi.waitFor(() => expect(toolResults.length).toBeGreaterThan(0), { timeout: 30_000 });
    expect(toolResults[0]).toContain("EXTERNAL-READ-MARKER-4242");
    await rm(outside, { recursive: true, force: true });
  }, 90_000);
});
