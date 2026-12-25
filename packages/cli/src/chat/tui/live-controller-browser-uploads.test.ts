/**
 * Browser file uploads are ON in the full-screen terminal: a file the user attaches to a turn (`@shot.png`) is
 * registered for `browser_upload_file`, the model is told its attachment id (never its name or path), and the
 * browser provider the terminal builds resolves that id to the file's bytes. `OMEGA_BROWSER_UPLOADS=0` turns it off.
 *
 * The browser provider package is replaced by a recorder (no Chromium): the terminal's real tool runtime and the
 * real platform discovery run, and the test reads the options the terminal handed the provider. The model is an
 * in-process provider that records each request; the Omega home and the shared brain are temp dirs.
 */
import { mkdtempSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./types.js";

type UploadResolver = (attachmentId: string, sessionId: string | undefined) => unknown;

const browser = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>>, closeHangs: false, offerUploadTool: false }));

vi.mock("@omega/browser-tools-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/browser-tools-provider")>();
  return {
    ...actual,
    chromiumExecutableAvailable: () => true,
    createOmegaPlaywrightBrowserToolsProvider: (options: Record<string, unknown>) => {
      browser.options.push(options);
      return {
        close: () => (browser.closeHangs ? new Promise<void>(() => {}) : Promise.resolve()),
        lockAgentInput: () => {},
        unlockAgentInput: () => {},
        isAgentInputLocked: () => false
      };
    },
    // With `offerUploadTool`, the real browser_upload_file definition (its real annotations) with a stub body.
    createBrowserToolsForProvider: () => browser.offerUploadTool
      ? actual.createBrowserToolSchemaTemplates()
        .filter((tool) => tool.name === "browser_upload_file")
        .map((tool) => ({ ...tool, execute: async () => ({ ok: true }) }))
      : []
  };
});

const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
const isSkeptic = (request: ModelRequest): boolean =>
  ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(request.agent.id);

/** A vision-capable model that records every request and answers "ok". */
class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text", "image"] as const;
  readonly seen: string[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.seen.push(JSON.stringify(request));
    return isSkeptic(request) ? SKEPTIC : { content: "ok" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(JSON.stringify(request));
    const response = isSkeptic(request) ? SKEPTIC : { content: "ok" };
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): { handlers: TuiEventHandlers; status: Partial<TuiStatus>[] } {
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
    onStatus: (s) => status.push(s), onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
  };
  return { handlers, status };
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const ATTACHMENT_ID = /att-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u;

describe("full-screen terminal: browser file uploads are on by default", () => {
  let ws: string;
  let home: string;
  const controllers: ChatTuiController[] = [];
  const savedHomeEnv = { OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR };
  beforeEach(() => {
    browser.options = [];
    browser.closeHangs = false;
    browser.offerUploadTool = false;
    ws = mkdtempSync(path.join(tmpdir(), "omega-browser-uploads-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-browser-uploads-home-"));
    process.env.OMEGA_HOME = home;
    process.env.OMEGA_BRAIN_DIR = path.join(home, "brain");
  });
  afterEach(async () => {
    for (const c of controllers.splice(0)) await (c.shutdown?.() ?? c.stop());
    for (const [key, value] of Object.entries(savedHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  const attachTurn = async (env?: NodeJS.ProcessEnv) => {
    const imgPath = path.join(ws, "private-shot.png");
    await writeFile(imgPath, PNG);
    const provider = new RecordingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws, ...(env !== undefined ? { env } : {}) },
      args: ["--model", "fixture"],
      workspaceRoot: ws
    });
    controllers.push(controller);
    await controller.start(c.handlers);
    controller.submit(`upload this to the form @${imgPath}`);
    await vi.waitFor(() => expect(provider.seen.join("\n")).toContain(PNG.toString("base64")), { timeout: 30_000 });
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), { timeout: 60_000 });
    return { provider, controller, status: c.status, seen: provider.seen.join("\n") };
  };

  it("an attached file gets an attachment id the model reads, and the terminal's browser provider resolves it to the file's bytes", async () => {
    const { seen } = await attachTurn();
    expect(browser.options).toHaveLength(1);
    const resolve = browser.options[0]!["resolveUploadAttachment"] as UploadResolver | undefined;
    expect(typeof resolve).toBe("function");
    const id = ATTACHMENT_ID.exec(seen)?.[0];
    expect(id, "the model is told the attachment id").toBeDefined();
    expect(seen).toContain("browser_upload_file");
    // The question still names no local file, the id stands in for it; only the note for this turn has the name.
    expect(seen).not.toContain("form @");
    const file = await resolve!(id!, undefined) as { name: string; mimeType: string; bytes: Uint8Array } | undefined;
    expect(file?.name).toBe("private-shot.png");
    expect(file?.mimeType).toBe("image/png");
    expect(Buffer.from(file!.bytes).equals(PNG)).toBe(true);
    // An id the user did not attach, or a request from another browser session, is refused.
    expect(await resolve!("att-00000000-0000-0000-0000-000000000000", undefined)).toBeUndefined();
    expect(await resolve!(id!, "another-session")).toBeUndefined();
  }, 120_000);

  it("OMEGA_BROWSER_UPLOADS=0 turns uploads off: no resolver, and the model is told no attachment id", async () => {
    const { seen } = await attachTurn({ ...process.env, OMEGA_BROWSER_UPLOADS: "0" });
    expect(browser.options).toHaveLength(1);
    expect(browser.options[0]!["resolveUploadAttachment"]).toBeUndefined();
    expect(ATTACHMENT_ID.test(seen)).toBe(false);
  }, 120_000);

  it("an id stops resolving when the next turn starts: only the current turn's files stay uploadable", async () => {
    const { provider, controller, status, seen } = await attachTurn();
    const resolve = browser.options[0]!["resolveUploadAttachment"] as UploadResolver;
    const id = ATTACHMENT_ID.exec(seen)![0];
    expect((await resolve(id, undefined) as { name: string } | undefined)?.name).toBe("private-shot.png");
    const settled = status.filter((s) => s.settledTurn === true).length;
    controller.submit("now just say hello");
    await vi.waitFor(() => expect(status.filter((s) => s.settledTurn === true).length).toBeGreaterThan(settled), { timeout: 60_000 });
    expect(provider.seen.length).toBeGreaterThan(1);
    expect(await resolve(id, undefined)).toBeUndefined();
  }, 180_000);

  it("shutdown forgets the files before the browser is closed: a hung browser close leaves none in memory", async () => {
    browser.closeHangs = true;
    const { controller, seen } = await attachTurn();
    const resolve = browser.options[0]!["resolveUploadAttachment"] as UploadResolver;
    const id = ATTACHMENT_ID.exec(seen)![0];
    expect(await resolve(id, undefined)).toBeDefined();
    await (controller.shutdown?.() ?? controller.stop());
    expect(await resolve(id, undefined)).toBeUndefined();
  }, 120_000);
  it("the approval card for a real browser_upload_file call names the file, type and size (the controller's own approval wiring)", async () => {
    browser.offerUploadTool = true;
    const imgPath = path.join(ws, "private-shot.png");
    await writeFile(imgPath, PNG);
    const long = (c: string): string => c.repeat(100);
    class UploadCaller implements ModelProvider {
      readonly id = "fixture";
      readonly supports = ["text", "image"] as const;
      private respond(request: ModelRequest): ModelResponse {
        if (isSkeptic(request)) return SKEPTIC;
        if (request.messages.some((message) => message.role === "tool" && message.toolCallId === "upload-1")) return { content: "ok" };
        const id = ATTACHMENT_ID.exec(JSON.stringify(request))?.[0] ?? "att-missing";
        return {
          content: "",
          toolCalls: [{ id: "upload-1", name: "browser_upload_file", arguments: { attachmentId: id, ref: long("r"), selector: long("s"), label: long("l"), timeoutMs: 5000, includeScreenshot: true } }]
        };
      }
      async generate(request: ModelRequest): Promise<ModelResponse> { return this.respond(request); }
      async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const response = this.respond(request);
        for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
        if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
        yield { kind: "model.stream.completed", response };
      }
    }
    const approvals: TuiApprovalRequest[] = [];
    const c = collector();
    let controller!: ChatTuiController;
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onApproval: (request) => { approvals.push(request); controller.resolveApproval(request.id, "deny"); }
    };
    controller = createLiveTuiController({
      io: { provider: new UploadCaller(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controllers.push(controller);
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit(`upload this to the form @${imgPath}`);
    await vi.waitFor(() => expect(approvals.length).toBeGreaterThan(0), { timeout: 60_000 });
    const card = approvals[0]!;
    expect(card.command).toContain("browser_upload_file");
    expect(card.command).toContain('file="private-shot.png"');
    expect(card.command).toContain("size=");
    expect(card.command).not.toContain(ws);
  }, 120_000);

  it("the terminal's browser provider puts a consequential call to the person through the approval overlay: once to allow, deny to refuse, and a card that names the tool", async () => {
    const approvals: TuiApprovalRequest[] = [];
    const c = collector();
    let controller!: ChatTuiController;
    let decision: "once" | "deny" = "deny";
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onApproval: (request) => { approvals.push(request); void controller.resolveApproval(request.id, decision); }
    };
    controller = createLiveTuiController({
      io: { provider: new RecordingProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws
    });
    controllers.push(controller);
    await controller.start(handlers);
    controller.submit("hello");
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), { timeout: 60_000 });
    expect(browser.options).toHaveLength(1);
    const confirm = browser.options[0]!["confirmConsequential"] as ((request: { tool: string; reason: string; origin?: string }) => Promise<boolean>) | undefined;
    expect(typeof confirm, "the terminal hands the provider an approver").toBe("function");
    const request = { tool: "browser_click", reason: 'submit control; name matches "pay"', origin: "https://shop.example" };
    decision = "deny";
    await expect(confirm!(request)).resolves.toBe(false);
    decision = "once";
    await expect(confirm!(request)).resolves.toBe(true);
    expect(approvals).toHaveLength(2);
    expect(approvals[0]!.command).toContain("browser_click");
  }, 120_000);
});
