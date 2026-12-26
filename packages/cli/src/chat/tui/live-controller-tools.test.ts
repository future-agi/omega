/** Commands, schedules, monitors, tools and MCP servers. */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryDurableRunStore,
  type ModelProvider,
  type ModelRequest,
  type McpClient,
} from "@omega/core";
import { TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV } from "./live-controller.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import { taskTreeBackgroundContinuationPrompt } from "../task-tree-continuation-hint.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers } from "./types.js";
import { callWord } from "./call-word.js";
import { createRunTally } from "./run-status.js";
import { applyTuiEvent, initialTuiState, type TuiEvent } from "./state.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { startTuiModelSwitch } from "./model-switch-action.js";
import {
  createLiveTuiController,
  createGitTestWorkspace,
  trustTestWorkspace,
  removeTestWorkspace,
  isHarnessSkeptic,
  FixtureProvider,
  FeatureInventoryCoordinationProbeProvider,
  CapturingProvider,
  VisionCapturingProvider,
  ViewImageRoundTripProvider,
  TerminalToolProvider,
  SingleToolCallProvider,
  BackgroundTaskToolProvider,
  MergeTaskProvider,
  RequestBackgroundMergeProvider,
  orchestrationCards,
  collector,
  assistantMessagesText,
  tick,
  latestWorkflowReceipt,
  fileOmegaHome,
  fakeMcpClient,
  PartialReplyHangProvider,
  SlowThenFastProvider,
  PartialThenFailProvider,
  trustForOmegaStores,
  useLiveControllerHooks,
} from "./live-controller.test-helper.js";

useLiveControllerHooks();

describe("live TUI controller — backend slash via the live persistent session", () => {
  it("dispatches /tools through the REAL slash registry and renders its output", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("x"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    expect(controller.dispatchSlash).toBeDefined();
    controller.dispatchSlash!("/tools");
    await tick(200);
    const toolMsg = c.messages.find(
      (m) => m.role === "system" && /tools|file_read|terminal/.test(m.text),
    );
    expect(toolMsg, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
  }, 30000);

  it("STATEFUL: a turn writes history, then a backend /last reads it from the SAME live session", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("the-shared-session-reply"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("hi there"); // a real turn mutates the live session's history + lastAssistant
    await vi.waitFor(() => expect(latestWorkflowReceipt(c.status)).toBeDefined(), {
      timeout: 8_000,
    });
    controller.dispatchSlash!("/last"); // a backend slash command reads that SAME session
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) => message.role === "system" && /the-shared-session-reply/.test(message.text),
          ),
        ).toBe(true);
      },
      { timeout: 4_000 },
    );
    const last = c.messages.find(
      (m) => m.role === "system" && /the-shared-session-reply/.test(m.text),
    );
    expect(last, c.messages.map((m) => m.text.slice(0, 80)).join(" || ")).toBeDefined();
    controller.dispatchSlash!("/route last --json");
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" && message.text.includes('"workflowRouteReceipt"'),
          ),
        ).toBe(true);
      },
      { timeout: 4_000 },
    );
    const routeReceipt = c.messages.find(
      (m) => m.role === "system" && m.text.includes('"workflowRouteReceipt"'),
    );
    expect(routeReceipt, c.messages.map((m) => m.text.slice(0, 80)).join(" || ")).toBeDefined();
    const parsed = JSON.parse(routeReceipt!.text) as {
      workflowRouteReceipt: {
        available: boolean;
        receipt?: {
          routeMode: string;
          execution: { modelTurn: boolean; taskTree: { toolCalled: boolean } };
        };
        execution: { modelTurn: boolean; pendingTurnQueued: boolean };
      };
    };
    expect(parsed.workflowRouteReceipt).toMatchObject({
      available: true,
      execution: {
        modelTurn: false,
        pendingTurnQueued: false,
      },
      receipt: {
        routeMode: "auto",
        execution: {
          modelTurn: true,
          taskTree: { toolCalled: false },
        },
      },
    });
    controller.dispatchSlash!("/now --json");
    await tick(150);
    const nowReceipt = c.messages.find(
      (m) => m.role === "system" && m.text.includes('"now"') && m.text.includes('"workflow"'),
    );
    expect(nowReceipt, c.messages.map((m) => m.text.slice(0, 80)).join(" || ")).toBeDefined();
    const nowParsed = JSON.parse(nowReceipt!.text) as {
      now: {
        workflow: {
          last: {
            available: boolean;
            receipt?: {
              routeMode: string;
              execution: { modelTurn: boolean; taskTree: { toolCalled: boolean } };
            };
          };
          inspect: string;
        };
        safety: { modelTurn: boolean };
      };
    };
    expect(nowParsed.now.workflow).toMatchObject({
      last: {
        available: true,
        receipt: {
          routeMode: "auto",
          execution: {
            modelTurn: true,
            taskTree: { toolCalled: false },
          },
        },
      },
      inspect: "/route last --json",
    });
    expect(nowParsed.now.safety.modelTurn).toBe(false);
    controller.dispatchSlash!("/clear");
    await tick(150);
    expect(
      c.status.some(
        (s) =>
          Object.prototype.hasOwnProperty.call(s, "workflowReceipt") &&
          s.workflowReceipt === undefined,
      ),
    ).toBe(true);
  }, 30000);
});

describe("live TUI controller — commands submitted during startup are held, not dropped", () => {
  it("a slash command and a !shell fired mid-startup run once the session is ready (T8 parity)", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("x"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    // The ready step runs the first held line; each later one runs when the line before it settles. The
    // App does that, so this test does it in the App's place.
    const queue = tuiTurnQueueOf(controller)!;
    const started = controller.start({
      ...c.handlers,
      onStatus: (status) => {
        c.handlers.onStatus(status);
        if (status.settledTurn !== true) return;
        const next = queue.shiftNext();
        if (next?.run === "shell") controller.runShell!(next.payload.slice(1));
        else if (next !== undefined) controller.dispatchSlash!(next.payload);
      },
    });
    // Land both BEFORE startup resolves: pre-fix these printed "still starting up — try again in a
    // moment." and dropped the input into the void; now they are held and drained at ready, exactly
    // like a held message (T8).
    controller.dispatchSlash!("/tools");
    controller.runShell!("echo omega-pre-ready-shell-proof");
    expect(c.messages.some((m) => m.text.includes("holding your command"))).toBe(true);
    expect(c.messages.some((m) => m.text.includes("holding your shell command"))).toBe(true);
    await started;
    await vi.waitFor(
      () => {
        const tools = c.messages.find(
          (m) => m.role === "system" && /tools|file_read|terminal/.test(m.text),
        );
        expect(tools, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
      },
      { timeout: 8000 },
    );
    await vi.waitFor(
      () => {
        const shell = c.messages.find(
          (m) => m.role === "system" && /omega-pre-ready-shell-proof/.test(m.text),
        );
        expect(shell, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
      },
      { timeout: 8000 },
    );
  }, 30000);
});

describe("live TUI controller — Omega differentiators run THROUGH the TUI (not just in code)", () => {
  function mk() {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("the answer is 42"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    return { c, controller };
  }

  it("EVAL: after a turn, /eval scores the live reply (score moves with the assertion)", async () => {
    const { c, controller } = mk();
    await controller.start(c.handlers);
    controller.submit("hi");
    await vi.waitFor(() => expect(latestWorkflowReceipt(c.status)).toBeDefined(), {
      timeout: 8_000,
    });
    controller.dispatchSlash!("/eval contains 42");
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) => message.role === "system" && /PASS|score 1/i.test(message.text),
          ),
        ).toBe(true);
      },
      { timeout: 4_000 },
    );
    controller.dispatchSlash!("/eval contains zzz");
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) => message.role === "system" && /FAIL|score 0/i.test(message.text),
          ),
        ).toBe(true);
      },
      { timeout: 4_000 },
    );
    const sys = c.messages
      .filter((m) => m.role === "system")
      .map((m) => m.text)
      .join("\n");
    expect(sys).toMatch(/PASS|score 1/i); // "42" is in the reply → pass
    expect(sys).toMatch(/FAIL|score 0/i); // "zzz" is not → fail
  }, 30000);

  it("FORGE: /forge renders its real status through the TUI dispatch", async () => {
    const { c, controller } = mk();
    await controller.start(c.handlers);
    controller.dispatchSlash!("/forge");
    await tick(150);
    const sys = c.messages.find(
      (m) => m.role === "system" && /forge|tool-forge|--forge-tools/i.test(m.text),
    );
    expect(sys, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
  }, 30000);

  it("SOCIETY: /society renders a real plan/receipt through the TUI dispatch", async () => {
    const { c, controller } = mk();
    await controller.start(c.handlers);
    controller.dispatchSlash!("/society");
    await tick(150);
    const sys = c.messages.find((m) => m.role === "system" && /societ|delegat|agent/i.test(m.text));
    expect(sys, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
  }, 30000);

  // These roadmap items (SE3 fork · SE5 undo/retry · SE6 export · SE7 title · N3 usage) are delivered by
  // REAL backend commands that the TUI reaches via dispatchSlash — prove each round-trips (a receipt, not
  // a "command failed" crash), rather than rebuilding TUI-native duplicates.
  it("session/usage backend commands are reachable + produce receipts through the TUI dispatch", async () => {
    const { c, controller } = mk();
    await controller.start(c.handlers);
    const cmds = ["/usage", "/export", "/undo", "/retry", "/title", "/fork", "/mcp", "/compact"];
    // Receipts only: on a host whose local sandbox cannot hold network "none", start() also posts the first-run
    // notice (id sys-network-none, lead ruling 149) and the start's safety line, which are not a command's receipt.
    const receipts = () =>
      c.messages.filter(
        (m) =>
          m.role === "system" && m.id !== "sys-network-none" && !m.id.startsWith("start-safety-"),
      );
    for (let i = 0; i < cmds.length; i++) {
      controller.dispatchSlash!(cmds[i]!);
      // Serialize on the shared output buffer by receipt, not by a fixed sleep: each dispatch clears and
      // rewrites one buffer, so wait for THIS command's system receipt to post before dispatching the next.
      // A fixed tick raced — a slow `/fork` (async session fork) could resolve AFTER `/mcp` had already
      // cleared+rewritten the buffer, so fork's late `.then` read mcp's text (duplicate mcp receipt, no fork).
      await vi.waitFor(
        () => {
          expect(receipts().length).toBe(i + 1);
        },
        { timeout: 5000 },
      );
    }
    const sys = receipts();
    const failed = sys.filter((m) => /command failed/i.test(m.text));
    expect(failed.map((m) => m.text).join(" | ")).toBe(""); // none crashed → all reachable in the TUI
    expect(sys.length, "expected exactly one receipt per dispatched command").toBe(cmds.length);
    // The fork receipt carries real fork content — proves the shared-buffer race is fixed, not just the count.
    expect(
      sys.some((m) => /Forked \d+ turn/.test(m.text)),
      sys.map((m) => m.text.slice(0, 40)).join(" | "),
    ).toBe(true);
  }, 30000);
});

describe("live TUI controller — !shell and @file parity (Gemini CLI / Claude Code)", () => {
  it("!shell runs a real command through the governed sandbox and renders output", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-shell-"));
    const c = collector();
    try {
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("x"),
          memory: new InMemoryMemoryStore(),
          workspace: dir,
        },
        args: ["--model", "fixture"],
        workspaceRoot: dir,
      });
      await controller.start(c.handlers);
      expect(controller.runShell).toBeDefined();
      controller.runShell!("echo omega-shell-proof");
      await vi.waitFor(
        () => {
          const out = c.messages.find(
            (m) => m.role === "system" && /omega-shell-proof/.test(m.text),
          );
          expect(out, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
        },
        { timeout: 8000 },
      );
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30000);

  it("@file mentions resolve into the turn (notice or expanded context) without error", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ack"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("summarize @package.json");
    await vi.waitFor(() => expect(latestWorkflowReceipt(c.status)).toBeDefined(), {
      timeout: 8_000,
    });
    expect(c.deltas.join("")).toContain("ack");
    // No turn error — the @mention path ran (resolved or noticed), then the turn completed.
    const errors = c.messages.filter((m) => m.role === "system" && /turn error/.test(m.text));
    expect(errors, errors.map((e) => e.text).join(" | ")).toHaveLength(0);
  }, 30000);
});

describe("live TUI controller — @selection from the connected editor", () => {
  it("puts the editor's selected text into the model input", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-selection-"));
    const provider = new CapturingProvider();
    const c = collector();
    try {
      await mkdir(path.join(dir, ".omega"), { recursive: true });
      await writeFile(
        path.join(dir, ".omega", "ide-bridge.json"),
        JSON.stringify({
          protocol: "omega-ide-bridge/v1",
          editor: "vscode",
          port: 4555,
          token: "bridge-token",
          workspaceRoot: dir,
          updatedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      const requested: string[] = [];
      const bridgeFetch = (async (input: string | URL | Request) => {
        requested.push(input instanceof Request ? input.url : String(input));
        return new Response(
          JSON.stringify({
            editor: "vscode",
            workspaceRoot: dir,
            activeFile: path.join(dir, "src", "app.ts"),
            selection: { text: "const pickedFromEditor = 42;", startLine: 7, endLine: 7 },
            diagnostics: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: dir, fetch: bridgeFetch },
        args: ["--model", "fixture", "--no-society-auto"],
        workspaceRoot: dir,
      });
      await controller.start(c.handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("explain @selection");
      await vi.waitFor(
        () =>
          expect(
            provider.seen.some((request) => request.includes("const pickedFromEditor = 42;")),
          ).toBe(true),
        { timeout: 15_000 },
      );
      expect(requested).toContain("http://127.0.0.1:4555/context");
      expect(
        c.messages.some((message) => message.text.includes("no active editor selection")),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30000);
});

describe("live TUI controller — image input (Phase Q)", () => {
  it("normal chat can call view_image and receive local pixels in the next model turn", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-view-image-round-trip-"));
    try {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      await writeFile(path.join(dir, "pixel.png"), png);
      const provider = new ViewImageRoundTripProvider();
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: dir },
        args: ["--model", "fixture"],
        workspaceRoot: dir,
      });

      await controller.start(c.handlers);
      controller.submit("What is shown in the local image?");
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("LOCAL_IMAGE_PIXELS_VISIBLE");
        },
        { timeout: 8_000 },
      );

      expect(provider.toolWasExposed).toBe(true);
      expect(provider.sawImageMedia).toBe(true);
      const toolMessage = provider.seen
        .flatMap((request) => request.messages)
        .find(
          (message) => message.role === "tool" && message.toolCallId === "view-image-round-trip",
        );
      expect(toolMessage?.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "image",
            data: png.toString("base64"),
            mimeType: "image/png",
          }),
        ]),
      );
      const errors = c.messages.filter(
        (message) => message.role === "system" && /turn error/i.test(message.text),
      );
      expect(errors).toHaveLength(0);
    } finally {
      await removeTestWorkspace(dir);
    }
  }, 30_000);

  it("an @image.png ref routes a multimodal ContentPart[] (real image part) into the run", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-img-"));
    const imgPath = path.join(dir, "shot.png");
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(imgPath, bytes);
    const cap = new VisionCapturingProvider(); // vision-capable; records the ModelRequest the runtime sends
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: cap, memory: new InMemoryMemoryStore(), workspace: process.cwd() },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit(`describe this screenshot @${imgPath}`);
    await vi.waitFor(
      () => {
        expect(cap.seen.join("\n")).toContain(bytes.toString("base64"));
      },
      { timeout: 8_000 },
    );
    const errors = c.messages.filter((m) => m.role === "system" && /turn error/.test(m.text));
    expect(errors, errors.map((e) => e.text).join(" | ")).toHaveLength(0);
    const seen = cap.seen.join("\n");
    // the image part reached the model request as a real vision block (base64 of the file bytes)
    expect(seen).toContain('"type":"image"');
    expect(seen).toContain(bytes.toString("base64"));
    // the @path was stripped from the prompt text (not sent as a literal path token); a note in front of it has the name
    expect(seen).toContain("describe this screenshot");
    expect(seen).not.toContain("describe this screenshot @");
    expect(seen).toContain("Attached to the user's next message");
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, 30000);

  it("sends image sources only on the current turn and persists sanitized history for later turns", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-img-history-"));
    try {
      const imgPath = path.join(dir, "private-shot.png");
      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      await writeFile(imgPath, bytes);
      const imageUrl = "https://cdn.example.test/private-image.png?token=do-not-replay";
      const sessionId = "image-history-does-not-replay-sources";
      const sessionStore = new InMemoryDurableRunStore();
      const cap = new VisionCapturingProvider();
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: cap,
          memory: new InMemoryMemoryStore(),
          sessionStore,
          workspace: dir,
        },
        args: ["--model", "fixture", "--session", sessionId, "--solo"],
        workspaceRoot: dir,
      });

      await controller.start(c.handlers);
      controller.submit(`compare these two images @${imgPath} ${imageUrl}`);
      let firstRequest = "";
      await vi.waitFor(
        () => {
          firstRequest =
            cap.seen.find(
              (request) => request.includes(bytes.toString("base64")) && request.includes(imageUrl),
            ) ?? "";
          expect(firstRequest).not.toBe("");
        },
        { timeout: 8_000 },
      );
      await vi.waitFor(
        () => {
          expect(c.status.filter((status) => status.settledTurn === true)).toHaveLength(1);
        },
        { timeout: 8_000 },
      );

      expect(firstRequest).toContain("compare these two images");
      expect(firstRequest.split(imgPath)).toHaveLength(2); // in the note for this turn
      expect(firstRequest.split(bytes.toString("base64"))).toHaveLength(2);
      expect(firstRequest.split(imageUrl)).toHaveLength(2);

      const followUp = "what did I ask you to compare?";
      controller.submit(followUp);
      let laterRequest = "";
      await vi.waitFor(
        () => {
          laterRequest = cap.seen.find((request) => request.includes(followUp)) ?? "";
          expect(laterRequest).not.toBe("");
        },
        { timeout: 8_000 },
      );
      await vi.waitFor(
        () => {
          expect(c.status.filter((status) => status.settledTurn === true)).toHaveLength(2);
        },
        { timeout: 8_000 },
      );

      expect(laterRequest).toContain("compare these two images");
      expect(laterRequest).toContain(
        "[2 attachments supplied for this turn; attachment data and source references omitted from retained history]",
      );
      expect(laterRequest).not.toContain(imgPath);
      expect(laterRequest).not.toContain("private-shot.png");
      expect(laterRequest).not.toContain(imageUrl);
      expect(laterRequest).not.toContain(bytes.toString("base64"));

      const transcript = await controller.loadSessionTranscript!(sessionId);
      const persistedText = transcript.map((message) => message.text).join("\n");
      expect(persistedText).toContain("compare these two images");
      expect(persistedText).toContain(
        "[2 attachments supplied for this turn; attachment data and source references omitted from retained history]",
      );
      expect(persistedText).toContain(followUp);
      expect(persistedText).not.toContain(imgPath);
      expect(persistedText).not.toContain("private-shot.png");
      expect(persistedText).not.toContain(imageUrl);
      expect(persistedText).not.toContain(bytes.toString("base64"));
    } finally {
      await removeTestWorkspace(dir);
    }
  }, 30_000);

  it("image file names mentioned in prose reach the model verbatim, with no attachment notice (f0014)", async () => {
    const cap = new VisionCapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: cap, memory: new InMemoryMemoryStore(), workspace: process.cwd() },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("optimize public/logo.png and public/hero.jpg");
    await vi.waitFor(
      () => {
        expect(c.status.some((status) => status.settledTurn === true)).toBe(true);
      },
      { timeout: 8_000 },
    );
    // Pre-fix the names were lifted out as attachments: the model received "optimize and".
    expect(cap.seen.join("\n")).toContain("optimize public/logo.png and public/hero.jpg");
    expect(cap.seen.join("\n")).not.toContain('"type":"image"');
    expect(
      c.messages.filter(
        (m) => m.role === "system" && /not attached|Image input|TUI-FILE-001/.test(m.text),
      ),
    ).toEqual([]);
  }, 30000);

  it("a text-only model + an image gives a friendly switch-model notice (no cryptic crash)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-img-"));
    const imgPath = path.join(dir, "pic.png");
    await writeFile(
      imgPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ack"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture"], // FixtureProvider supports text only
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit(`what's in @${imgPath}`);
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) => message.role === "system" && /cannot take pictures/.test(message.text),
          ),
        ).toBe(true);
        expect(c.deltas.join("")).toContain("ack");
      },
      { timeout: 8_000 },
    );
    const turnErrors = c.messages.filter((m) => m.role === "system" && /turn error/.test(m.text));
    expect(turnErrors, turnErrors.map((e) => e.text).join(" | ")).toHaveLength(0);
    expect(c.deltas.join("")).toContain("ack"); // text-only turn still went through
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, 30000);
});

describe("live TUI controller — memory-governance organs (Phase N Wave 2)", () => {
  it("PROVENANCE organ: a remembered fact is stamped with provenance on write", async () => {
    const store = new InMemoryMemoryStore();
    const provider = new SingleToolCallProvider("remember", { fact: "The user prefers dark mode" });
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: store, workspace: process.cwd() },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("remember my preference");
    await vi.waitFor(
      async () =>
        expect((await store.list("workspace")).some((r) => r.content.includes("dark mode"))).toBe(
          true,
        ),
      { timeout: 8000 },
    );
    const rec = (await store.list("workspace")).find((r) => r.content.includes("dark mode"))!;
    // the write went THROUGH the provenance-stamping wrapper → metadata.provenance is present
    const provenance = (
      rec.metadata as { provenance?: { source?: string; writtenAt?: string } } | undefined
    )?.provenance;
    expect(provenance?.source).toBe("conversation");
    expect(typeof provenance?.writtenAt).toBe("string");
  }, 30000);

  it("FAILURE-MEMORY organ: a tool that fails (ok:false) writes an 'AVOID' lesson", async () => {
    const store = new InMemoryMemoryStore();
    // An unknown tool name → the runtime returns a ToolResult with ok:false → failure-memory distills a lesson.
    const provider = new SingleToolCallProvider("definitely_not_a_real_tool", { x: 1 });
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: store, workspace: process.cwd() },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("do the thing");
    await vi.waitFor(
      () => expect(c.status.some((s) => s.busy === false && s.statusLabel === "ready")).toBe(true),
      { timeout: 8000 },
    );
    // D4 (a63ce849): the lesson is written via `recordOperationalLesson`, which scopes machine-generated
    // lessons to the AGENT (deduped, demoted, TTL'd) instead of the workspace — a human-taught fact and a
    // machine failure note no longer share the top-ranked workspace scope. The write is fire-and-forget,
    // so poll the store rather than assuming the lesson landed with the ready frame.
    let lesson: Awaited<ReturnType<typeof store.list>>[number] | undefined;
    await vi.waitFor(
      async () => {
        const records = await store.list("agent");
        lesson = records.find((r) => r.content.startsWith("AVOID"));
        expect(
          lesson,
          `records: ${records.map((r) => r.content.slice(0, 40)).join(" | ")}`,
        ).toBeDefined();
      },
      { timeout: 8000 },
    );
    expect(lesson!.tags).toContain("failure");
    // and it's provenance-stamped too (both organs on the same write path)
    expect(
      (lesson!.metadata as { provenance?: { source?: string } } | undefined)?.provenance?.source,
    ).toBe("conversation");
  }, 30000);
});

describe("live TUI controller — permission persistence (Phase Y2 bug-fix)", () => {
  it("a 'session'-approved terminal command is NOT re-prompted on the next identical issue", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-tui-approval-home-"));
    trustTestWorkspace(process.cwd(), { ...process.env, OMEGA_HOME: home });
    const approvals: { id: string }[] = [];
    const provider = new TerminalToolProvider("chmod", ["777", "omega-perm-probe-xyz"]);
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });
    try {
      // Approve "session" the FIRST time the gate asks; record every prompt so we can assert it asks only once.
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "session");
      };
      await controller.start(c.handlers);

      controller.submit("run the command");
      await vi.waitFor(() => expect(approvals.length).toBeGreaterThanOrEqual(1), { timeout: 8000 });
      await vi.waitFor(
        () =>
          expect(
            c.tools.filter(
              (tool) =>
                tool.name === "terminal_exec" && (tool.state === "ok" || tool.state === "failed"),
            ),
          ).toHaveLength(1),
        { timeout: 8000 },
      );
      await vi.waitFor(
        () =>
          expect(c.status.some((s) => s.busy === false && s.statusLabel === "ready")).toBe(true),
        { timeout: 8000 },
      );

      // SECOND identical command: the registered session prefix must auto-approve → NO second prompt.
      const promptsAfterFirst = approvals.length;
      c.status.length = 0;
      c.deltas.length = 0;
      controller.submit("run the command again");
      await vi.waitFor(
        () =>
          expect(
            c.tools.filter(
              (tool) =>
                tool.name === "terminal_exec" && (tool.state === "ok" || tool.state === "failed"),
            ),
          ).toHaveLength(2),
        { timeout: 8000 },
      );
      await vi.waitFor(() => expect(c.deltas.join("")).toContain("done"), { timeout: 8000 });
      await tick(100);
      expect(approvals.length, `expected no re-prompt; saw ${approvals.length} total prompts`).toBe(
        promptsAfterFirst,
      );
      expect(promptsAfterFirst).toBe(1); // exactly one prompt across both turns
    } finally {
      controller.stop();
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30000);
});

describe("live TUI controller — /mcp add (Phase MCP: real in-chat config write, gated)", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-add-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const mk = () =>
    createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
      },
      args: ["--model", "fixture"],
      workspaceRoot: process.cwd(),
    });

  it("writes a REAL gated (trusted:false) server entry + a note pointing at hot-reconnect (MCP.4)", async () => {
    const controller = mk();
    const res = controller.addMcpServer!({ name: "demo", command: "npx", args: ["-y", "pkg"] });
    expect(res.ok).toBe(true);
    expect(res.note).toMatch(/reconnect/i); // MCP.4: load now via /mcp reconnect, not "restart"

    const { readServers, scopeFile } = await import("../../mcp-command.js");
    const servers = readServers(scopeFile("user", { env: { ...process.env, OMEGA_HOME: home } }));
    const demo = servers.find((s) => s.name === "demo");
    expect(demo, "server was actually written to config").toBeDefined();
    expect(demo!.trusted).toBe(false); // gated by default — its tools require approval
    expect(demo!.command).toBe("npx");
    expect(demo!.args).toEqual(["-y", "pkg"]);
  });

  it("refuses a duplicate name without overwriting", () => {
    const controller = mk();
    expect(controller.addMcpServer!({ name: "dup", command: "a" }).ok).toBe(true);
    const second = controller.addMcpServer!({ name: "dup", command: "b" });
    expect(second.ok).toBe(false);
    expect(second.note).toMatch(/already/i);
  });

  it("forces trusted:false even if the caller passes trusted:true", async () => {
    const controller = mk();
    controller.addMcpServer!({ name: "sneaky", command: "x", trusted: true });
    const { readServers, scopeFile } = await import("../../mcp-command.js");
    const servers = readServers(scopeFile("user", { env: { ...process.env, OMEGA_HOME: home } }));
    expect(servers.find((s) => s.name === "sneaky")!.trusted).toBe(false);
  });
});

describe("live TUI controller — /schedule (Phase V: scheduler, real persistence + tick→fire wiring)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-sched-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("scheduleTask persists to .omega/scheduled-tasks.json and list/cancel work (no start needed)", async () => {
    await trustForOmegaStores(ws);
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("hi"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    const created = await controller.scheduleTask!({
      prompt: "do later",
      trigger: { kind: "once", at: Date.now() + 60_000 },
    });
    expect(controller.listScheduledTasks!().map((t) => t.id)).toContain(created.id);

    // persisted to the workspace file
    const raw = await readFile(path.join(ws, ".omega", "scheduled-tasks.json"), "utf8");
    expect(JSON.parse(raw).find((t: { id: string }) => t.id === created.id)).toBeDefined();

    expect(controller.cancelScheduledTask!(created.id)).toBe(true);
    expect(controller.listScheduledTasks!().find((t) => t.id === created.id)?.status).toBe(
      "cancelled",
    );
  });

  it("a due task FIRES through onScheduledFire once the tick runs (the real end-to-end wiring)", async () => {
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.onScheduledFire!((prompt) => fired.push(prompt));
    await controller.start(c.handlers);
    // schedule a task already due → the ~2s tick should fire it
    await controller.scheduleTask!({
      prompt: "scheduled hello",
      trigger: { kind: "once", at: Date.now() - 1_000 },
    });
    await tick(2_400);
    expect(fired).toContain("scheduled hello");
    // and it doesn't re-fire (once)
    await tick(2_200);
    expect(fired.filter((p) => p === "scheduled hello")).toHaveLength(1);
  }, 30000);
});

describe("live TUI controller — scheduled tasks appear in the process panel (Phase V.4)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-sched-ps-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("listProcesses() includes an active scheduled task as a 'scheduled' row", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "nightly report",
      trigger: { kind: "every", intervalMs: 3_600_000, nextAt: Date.now() + 3_600_000 },
    });
    const procs = controller.listProcesses!();
    const sched = procs.find((p) => p.kind === "scheduled");
    expect(sched, JSON.stringify(procs)).toBeDefined();
    expect(sched!.label).toContain("nightly report");
  }, 30000);
});

describe("live TUI controller — monitor triggers (Phase V.2: /schedule when-file)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-mon-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("a file-exists monitor FIRES once the watched file appears (real fs + timer)", async () => {
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.onScheduledFire!((prompt) => fired.push(prompt));
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "the file arrived",
      trigger: { kind: "monitor", check: { kind: "file-exists", path: "ready.flag" } },
    });

    // not there yet → no fire after a tick
    await tick(2_400);
    expect(fired).toEqual([]);

    // create the watched file → the next monitor tick should fire it
    await writeFile(path.join(ws, "ready.flag"), "x", "utf8");
    await tick(2_400);
    expect(fired).toContain("the file arrived");

    // one-shot: stays present but does not re-fire
    await tick(2_200);
    expect(fired.filter((p) => p === "the file arrived")).toHaveLength(1);
  }, 30000);
});

describe("live TUI controller — event-deferred (Phase V.3: on-event / fire-event)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-evt-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("a task waiting on an event fires when fireSchedulerEvent is called (+ chains)", async () => {
    const fired: string[] = [];
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.onScheduledFire!((prompt) => fired.push(prompt));
    const a = await controller.scheduleTask!({
      prompt: "deploy step",
      trigger: { kind: "event", event: "deploy" },
    });
    // chain: B waits on A's completion
    await controller.scheduleTask!({
      prompt: "post-deploy notify",
      trigger: { kind: "event", event: `task:${a.id}` },
    });

    expect(fired).toEqual([]); // dormant until the event
    const ran = controller.fireSchedulerEvent!("deploy");
    expect(ran.map((t) => t.prompt)).toEqual(["deploy step", "post-deploy notify"]);
    expect(fired).toEqual(["deploy step", "post-deploy notify"]);
  });
});

describe("live TUI controller — command monitor (Phase V.2b: /schedule when <cmd> then <prompt>)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-cmdmon-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("a command monitor fires when the command exits 0 (real governed sandbox)", async () => {
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.onScheduledFire!((prompt) => fired.push(prompt));
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "cmd passed",
      trigger: { kind: "monitor", check: { kind: "command", command: "true" } },
    });
    await vi.waitFor(() => expect(fired).toContain("cmd passed"), {
      timeout: 10_000,
      interval: 100,
    });
  }, 30000);

  it("a monitor command the sandbox refuses is never created; one the guard cannot vet needs the approval card", async () => {
    const approvals: Array<{ command: string; factor?: string }> = [];
    let answer: "once" | "deny" = "deny";
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, answer);
    };
    // Before start there is no sandbox to check with: a command monitor is refused, not created unchecked.
    await expect(
      controller.scheduleTask!({
        prompt: "early",
        trigger: { kind: "monitor", check: { kind: "command", command: "true" } },
      }),
    ).rejects.toThrow(/sandbox is not ready/);
    await controller.start(c.handlers);
    await expect(
      controller.scheduleTask!({
        prompt: "wipe",
        trigger: {
          kind: "monitor",
          check: { kind: "command", command: "test -d build && rm -rf build" },
        },
      }),
    )
      // Without kernel confinement the denylist refuses `rm`; under it `rm` is asked every time, which a
      // monitor (unattended, every tick) can never carry — refused either way, never created.
      .rejects.toThrow(
        /^not scheduled: (?:Sandbox command is denied by policy: rm|the monitor command deletes files \(rm\))/u,
      );
    expect(approvals).toEqual([]); // a refusal is never put to the operator as a question
    const opaque = {
      prompt: "opaque",
      trigger: {
        kind: "monitor" as const,
        check: { kind: "command" as const, command: 'eval "$CHECK"' },
      },
    };
    await expect(controller.scheduleTask!(opaque)).rejects.toThrow(
      "not scheduled: the monitor command was not confirmed (unresolvable_shell_construct)",
    );
    expect(approvals.at(-1)).toMatchObject({ factor: "unresolvable_shell_construct" });
    expect(approvals.at(-1)?.command).toContain('eval "$CHECK"');
    answer = "once";
    const created = await controller.scheduleTask!(opaque);
    expect(created.trigger).toMatchObject({
      check: { confirmed: expect.arrayContaining(["unresolvable_shell_construct"]) },
    });
    expect(controller.listScheduledTasks!().map((t) => t.prompt)).toEqual(["opaque"]);
    controller.cancelScheduledTask!(created.id);
  }, 30000);

  it("a monitor the sandbox starts refusing at a tick is STOPPED with a visible note, not retried as not-met", async () => {
    await writeFile(path.join(ws, ".env"), "TICK-LEAK\n", "utf8");
    await writeFile(path.join(ws, "notes.txt"), "n\n", "utf8");
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.onScheduledFire!((prompt) => fired.push(prompt));
    await controller.start(c.handlers);
    const created = await controller.scheduleTask!({
      prompt: "never",
      trigger: {
        kind: "monitor",
        check: { kind: "command", command: "cat *.txt >/dev/null; false" },
      },
    });
    await symlink(".env", path.join(ws, "leak.txt")); // the glob now names a protected file
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (m) =>
              m.role === "system" &&
              m.text.includes(`monitor ${created.id} stopped`) &&
              /protected path: \.env/.test(m.text),
          ),
        ).toBe(true);
      },
      { timeout: 10_000, interval: 100 },
    );
    expect(controller.listScheduledTasks!().find((t) => t.id === created.id)?.status).toBe(
      "cancelled",
    );
    expect(fired).toEqual([]);
  }, 30000);

  it("a command monitor that keeps failing never fires", async () => {
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.onScheduledFire!((prompt) => fired.push(prompt));
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "never",
      trigger: { kind: "monitor", check: { kind: "command", command: "false" } },
    });
    await tick(2_600);
    expect(fired).toEqual([]);
  }, 30000);
});

describe("live TUI controller — tool-result event source (Phase V.3b)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-toolevt-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("a SUCCEEDING tool emits tool:<name>, firing a task waiting on it", async () => {
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new TerminalToolProvider("true", []),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    }; // auto-approve the tool
    controller.onScheduledFire!((p) => fired.push(p));
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "ran after the tool",
      trigger: { kind: "event", event: "tool:terminal_exec" },
    });
    controller.submit("use a tool");
    await vi.waitFor(() => expect(fired).toContain("ran after the tool"), { timeout: 8_000 });
  }, 30000);

  it.each([
    ["shell", { command: `echo ${"a".repeat(80)}  &&  echo two` }],
    ["terminal_exec", { command: "true", args: ["b".repeat(80), "c"] }],
  ])(
    "%s: the event that it runs has the whole command, so the screen knows it again",
    async (name, args) => {
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new SingleToolCallProvider(name, args),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit("run it");
      await vi.waitFor(() => expect(c.tools.some((tool) => tool.state === "ok")).toBe(true), {
        timeout: 20_000,
      });
      const [running, done] = ["running", "ok"].map(
        (state) => c.tools.find((tool) => tool.state === state)!,
      );
      const line = ["command", "args"]
        .flatMap((key) => (args as Record<string, string | string[]>)[key] ?? [])
        .join(" ");
      expect(running!.detail).toHaveLength(60);
      expect(running!.whole).toBe(line);
      expect(running!.call).toBe(callWord(name, args));

      // Cut off once, then these very events: nothing is left open.
      const tally = createRunTally();
      tally.fitTo({ columns: 110, rows: 40, calm: false, key: true });
      tally.asked("run it");
      tally.status({ busy: true, statusLabel: "thinking" });
      tally.step({ ...running!, id: "cut" });
      const cut = "Tool was interrupted before it produced a result.";
      tally.step({ id: "cut", name, state: "failed", detail: running!.detail!, output: cut });
      tally.step(running!);
      tally.step(done!);
      const closing = tally.message({ id: "a-final-1", role: "assistant", text: "Done." })[0]!.text;
      tally.dispose();
      expect(closing).toMatch(/^✓ 2 steps in \d+s · ran 1 command, 1 cut off/u);
    },
    30000,
  );

  it("does not let a scheduled turn fire another schedule from its own tool event", async () => {
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new TerminalToolProvider("true", []),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    controller.onScheduledFire!((prompt) => {
      fired.push(prompt);
      controller.submit(prompt);
    });
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "start the scheduled tool",
      trigger: { kind: "event", event: "kick" },
    });
    await controller.scheduleTask!({
      prompt: "self-triggered follow-up",
      trigger: { kind: "event", event: "tool:terminal_exec" },
    });

    controller.fireSchedulerEvent!("kick");
    await vi.waitFor(
      () => {
        expect(
          c.tools.some(
            (tool) =>
              tool.name === "terminal_exec" && (tool.state === "ok" || tool.state === "failed"),
          ),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );

    expect(fired).toEqual(["start the scheduled tool"]);
    expect(
      c.messages.some(
        (message) =>
          message.role === "system" && message.text.includes("Coordination cycle paused"),
      ),
    ).toBe(true);
  }, 30000);
});

describe("live TUI controller — MCP secret seam (Phase MCP.3b: write env == read env)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-secret-seam-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("a secret stored via the REAL controller is read back through the bridge's real path", async () => {
    const env = { ...process.env, OMEGA_HOME: ws };
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
        env,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.storeMcpSecret!("NOTION_TOKEN", "tok_v");

    const { getMcpSecret } = await import("../mcp-secrets.js");
    const { resolvePlaceholderEnv } = await import("../mcp-bridge.js");
    // write-path (controller, options.io.env) and read-path (same env) resolve the SAME file
    expect(getMcpSecret("NOTION_TOKEN", env)).toBe("tok_v");
    // the bridge's REAL read path injects it into a spawn env for a placeholder server
    expect(resolvePlaceholderEnv({ NOTION_TOKEN: "" }, env, (n) => getMcpSecret(n, env))).toEqual({
      NOTION_TOKEN: "tok_v",
    });
  });
});

describe("live TUI controller — URL monitor (Phase V.2c: /schedule when-url)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-urlmon-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("a URL monitor fires once the URL becomes reachable (2xx), via injected fetch", async () => {
    await trustForOmegaStores(ws);
    let reachable = false;
    const fakeFetch = (async () => ({ ok: reachable })) as unknown as typeof fetch;
    const fired: string[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
        fetch: fakeFetch,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    controller.onScheduledFire!((p) => fired.push(p));
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "site is up",
      trigger: { kind: "monitor", check: { kind: "url", url: "https://example.test/health" } },
    });
    await tick(2_400);
    expect(fired).toEqual([]); // 404/unreachable → not fired
    reachable = true;
    await tick(2_400);
    expect(fired).toContain("site is up");
  }, 30000);
});

describe("live TUI controller — agent-callable schedule tool (Phase V.4, governed)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-schedtool-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("the agent's schedule_task call is APPROVAL-GATED, then schedules on approval", async () => {
    const approvals: unknown[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new SingleToolCallProvider("schedule_task", {
          when: "in 1h",
          prompt: "nightly digest",
        }),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit("set up a nightly digest");
    await tick(800);
    // governance: the gate PROMPTED before the agent could schedule
    expect(approvals.length, "schedule_task must be approval-gated").toBeGreaterThan(0);
    // and, once approved, the task was actually scheduled
    expect(controller.listScheduledTasks!().some((t) => t.prompt === "nightly digest")).toBe(true);
  }, 30000);

  it("the model's command monitor is inspected: a refused command is never created, an unvettable one needs its own card", async () => {
    const run = async (
      when: string,
      prompt: string,
      answer: (req: { factor?: string }) => "once" | "deny",
    ) => {
      const approvals: Array<{ command: string; factor?: string }> = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new SingleToolCallProvider("schedule_task", { when, prompt }),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, answer(req));
      };
      await controller.start(c.handlers);
      controller.submit("watch for it");
      await vi.waitFor(
        () =>
          expect(
            c.tools.some(
              (tool) =>
                tool.name === "schedule_task" && (tool.state === "ok" || tool.state === "failed"),
            ),
          ).toBe(true),
        { timeout: 10_000 },
      );
      return {
        approvals,
        scheduled: controller.listScheduledTasks!().filter((t) => t.prompt === prompt),
      };
    };
    // The tool card is approved; the sandbox still refuses the command, so nothing is scheduled.
    const refused = await run("when rm -rf build then", "cleanup done", () => "once");
    expect(refused.scheduled).toEqual([]);
    expect(refused.approvals.some((req) => req.factor === "unresolvable_shell_construct")).toBe(
      false,
    );
    // An eval the guard cannot vet: the tool card is approved, the monitor's OWN card (naming the
    // factor) is denied → not scheduled.
    const denied = await run("when eval $CHECK then", "opaque denied", (req) =>
      req.factor === "unresolvable_shell_construct" ? "deny" : "once",
    );
    expect(
      denied.approvals.filter((req) => req.factor === "unresolvable_shell_construct"),
    ).toHaveLength(1);
    expect(denied.scheduled).toEqual([]);
    const allowed = await run("when eval $CHECK then", "opaque allowed", () => "once");
    expect(allowed.scheduled).toHaveLength(1);
    expect(allowed.scheduled[0]!.trigger).toMatchObject({
      check: { confirmed: expect.arrayContaining(["unresolvable_shell_construct"]) },
    });
  }, 60000);

  it("DENYING the approval means nothing is scheduled (the agent cannot self-schedule unattended)", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new SingleToolCallProvider("schedule_task", {
          when: "in 1h",
          prompt: "should not run",
        }),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "deny");
    };
    await controller.start(c.handlers);
    controller.submit("try to schedule");
    await tick(800);
    expect(controller.listScheduledTasks!().some((t) => t.prompt === "should not run")).toBe(false);
  }, 30000);

  it("removes schedule_task and scheduler firing from strict whole-task-cap runs", async () => {
    const witnessControlRoot = await mkdtemp(path.join(tmpdir(), "omega-strict-witness-"));
    const witnessPath = path.join(witnessControlRoot, "witness.json");
    const provider = new FeatureInventoryCoordinationProbeProvider("coordination");
    const c = collector();
    const approvals: TuiApprovalRequest[] = [];
    const fired: string[] = [];
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: ws,
        env: {
          ...fileOmegaHome(),
          TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
          OMEGA_TOOL_REPETITION_GUARD: "enforce",
          OMEGA_MAX_TOOL_CALLS_PER_TURN: "4",
          [TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV]: witnessPath,
        },
      },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--no-society-auto"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (request) => {
      approvals.push(request);
    };
    controller.onScheduledFire?.((prompt) => fired.push(prompt));
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("attempt an unrequested coordination call");
    await vi.waitFor(
      () =>
        expect(
          c.status.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true),
      { timeout: 10_000 },
    );

    expect(provider.observedToolSets.every((tools) => !tools.includes("schedule_task"))).toBe(true);
    expect(approvals).toHaveLength(0);
    expect(controller.listScheduledTasks!()).toHaveLength(0);
    expect(fired).toHaveLength(0);
    await rm(witnessControlRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, 30000);
});

describe("live TUI controller — agent-callable background task tool (task distribution)", () => {
  let ws: string;
  // The folder name holds the call id on purpose: every request names the folder, and that must not read as a tool result.
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-bgtool-1"));
    trustTestWorkspace(ws);
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("the agent's start_background_task call is approval-gated, then starts a background lane", async () => {
    const approvals: TuiApprovalRequest[] = [];
    // Keep the sub-agent alive while asserting its launch. An instant fixture completion can race
    // the foreground turn's tool-result presentation under a busy serial CI worker.
    const provider = new BackgroundTaskToolProvider(true);
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
    };
    await controller.start(c.handlers);
    controller.submit("start a background researcher on the docs");

    await vi.waitFor(
      () => {
        expect(approvals, "start_background_task must be approval-gated").toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    const approval = approvals[0];
    if (approval === undefined) {
      throw new Error("start_background_task approval was not captured");
    }
    expect(approvals, "start_background_task must be approval-gated").toHaveLength(1);
    expect(approval.command).toContain("start_background_task");
    expect((controller.listProcesses?.() ?? []).some((p) => p.kind === "background-task")).toBe(
      false,
    );

    controller.resolveApproval(approval.id, "once");
    try {
      await vi.waitFor(
        () => {
          expect(provider.backgroundStartCount).toBe(1);
        },
        { timeout: 10_000 },
      );
      await vi.waitFor(
        () => {
          expect(
            (controller.listProcesses?.() ?? []).some(
              (p) =>
                p.kind === "background-task" &&
                p.label === "inspect background docs" &&
                p.status === "running",
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );
      await vi.waitFor(
        () => {
          // The card settles ok and carries the lane id. Since 39ae3325 (defect D — no walls of JSON in
          // the transcript) the card BODY is the human summary ("running") and the full receipt — with
          // the `bg-<n>` id — lives on `raw` for /verbose; check whichever field carries the receipt.
          expect(
            c.tools.some(
              (tool) =>
                tool.name === "start_background_task" &&
                tool.state === "ok" &&
                (tool.raw ?? tool.output ?? "").includes("bg-"),
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );
    } finally {
      provider.releaseBackgroundTask();
    }
  }, 45000);

  it("fires scheduler event tasks when a background lane completes", async () => {
    const expectedPrompt = "continue latest task tree after background completion";
    const fired: string[] = [];
    const provider = new BackgroundTaskToolProvider(true);
    // Observe the held fixture's actual start, not a polling deadline racing lane startup.
    // Both generate and stream increment this field before waiting for release.
    let backgroundStartCount = provider.backgroundStartCount;
    const backgroundStarted = new Promise<void>((resolve) => {
      Object.defineProperty(provider, "backgroundStartCount", {
        get: () => backgroundStartCount,
        set: (count: number) => {
          backgroundStartCount = count;
          resolve();
        },
      });
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    const scheduledFire = new Promise<void>((resolve) => {
      controller.onScheduledFire!((prompt) => {
        fired.push(prompt);
        resolve();
      });
    });
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: expectedPrompt,
      trigger: { kind: "event", event: "background:done" },
    });
    controller.submit("start a background researcher on the docs");

    try {
      await backgroundStarted;
      expect(provider.backgroundStartCount).toBe(1);
      expect(
        (controller.listProcesses?.() ?? []).some(
          (process) => process.kind === "background-task" && process.status === "running",
        ),
      ).toBe(true);
      expect(fired).toEqual([]);
    } finally {
      provider.releaseBackgroundTask();
    }
    // The runtime checkpoints the lane before delivering this real scheduler notification.
    await scheduledFire;
    expect(fired).toEqual([expectedPrompt]);
  }, 45000);

  it("does not let a scheduled turn's background lane restart an on-event cycle", async () => {
    const fired: string[] = [];
    const provider = new BackgroundTaskToolProvider(true);
    let backgroundStartCount = provider.backgroundStartCount;
    const backgroundStarted = new Promise<void>((resolve) => {
      Object.defineProperty(provider, "backgroundStartCount", {
        get: () => backgroundStartCount,
        set: (count: number) => {
          backgroundStartCount = count;
          resolve();
        },
      });
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    controller.onScheduledFire!((prompt) => {
      fired.push(prompt);
      controller.submit(prompt);
    });
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: "start a background researcher on the docs",
      trigger: { kind: "event", event: "kick" },
    });
    await controller.scheduleTask!({
      prompt: "continue after background completion",
      trigger: { kind: "event", event: "background:done" },
    });

    controller.fireSchedulerEvent!("kick");
    try {
      await backgroundStarted;
      expect(fired).toEqual(["start a background researcher on the docs"]);
    } finally {
      provider.releaseBackgroundTask();
    }
    // The line comes with the decision not to fire, about 400 ms after the release and later on a busy machine.
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" && message.text.includes("Coordination cycle paused"),
          ),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    await tick(100);
    expect(fired).toEqual(["start a background researcher on the docs"]);
  }, 45000);

  it("fires scheduled task-tree continuation through drive_task_tree instead of replanning", async () => {
    const approvals: unknown[] = [];
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("continuation settled"),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      approvals.push(req);
      controller.resolveApproval(req.id, "once");
    };
    controller.onScheduledFire!((prompt) => controller.submit(prompt));
    await controller.start(c.handlers);
    await controller.scheduleTask!({
      prompt: taskTreeBackgroundContinuationPrompt({
        route: "elastic",
        waitMs: 100,
        maxSteps: 2,
      }),
      trigger: { kind: "event", event: "task-tree:background:done" },
    });
    controller.fireSchedulerEvent!("task-tree:background:done");

    await vi.waitFor(
      () => {
        expect(
          c.tools.some(
            (tool) =>
              tool.name === "drive_task_tree" && (tool.state === "ok" || tool.state === "failed"),
          ),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    // F3 — the operator approved this continuation when it was scheduled; driving the tree they
    // started does not ask again (and an unattended fire must not park on a card nobody sees).
    expect(orchestrationCards(approvals), "a requested continuation is not re-asked").toEqual([]);
    expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(false);
  }, 30000);

  it.each(["auto", "organism", "elastic", "society"] as const)(
    "routes /merge-task directly under %s and records the governed merge receipt",
    async (routeMode) => {
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider: new MergeTaskProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.setWorkflowMode?.("direct");
      const statusFloor = c.status.length;
      controller.submit("start merge researcher");

      await vi.waitFor(
        () => {
          expect(
            controller
              .listProcesses?.()
              .some(
                (process) =>
                  process.kind === "background-task" &&
                  process.label === "inspect merge artifact" &&
                  process.status === "done",
              ),
          ).toBe(true);
        },
        { timeout: 8_000 },
      );
      await vi.waitFor(
        () => {
          expect(
            c.status
              .slice(statusFloor)
              .some(
                (status) =>
                  status.busy === false &&
                  status.settledTurn === true &&
                  status.statusLabel === "ready",
              ),
          ).toBe(true);
        },
        { timeout: 8_000 },
      );

      controller.setWorkflowMode?.(routeMode);
      const messageFloor = c.messages.length;
      const deltaFloor = c.deltas.length;
      controller.dispatchSlash!("/merge-task bg-1");

      await vi.waitFor(
        () => {
          expect(
            assistantMessagesText(c.messages.slice(messageFloor)) +
              c.deltas.slice(deltaFloor).join(""),
          ).toContain("merge prompt reviewed with no file changes");
        },
        { timeout: 8_000 },
      );
      await vi.waitFor(
        () => {
          expect(
            c.messages.some(
              (message) =>
                message.role === "system" &&
                message.text.includes("merge receipt: merge-bg-1-") &&
                message.text.includes("no_changes"),
            ),
          ).toBe(true);
        },
        { timeout: 8_000 },
      );
      expect(c.tools.some((tool) => tool.name === "run_task_tree")).toBe(false);
      expect(controller.workflowMode?.()).toBe(routeMode);

      controller.dispatchSlash!("/task bg-1");
      await vi.waitFor(
        () => {
          expect(
            c.messages.some(
              (message) =>
                message.role === "system" &&
                message.text.includes("merge receipts:") &&
                message.text.includes("no_changes") &&
                message.text.includes("no file edits"),
            ),
          ).toBe(true);
        },
        { timeout: 8_000 },
      );
    },
    30000,
  );

  it("records a merge receipt when request_background_merge is called during the active turn", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new RequestBackgroundMergeProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("start merge bridge researcher");

    await vi.waitFor(
      () => {
        expect(
          controller
            .listProcesses?.()
            .some(
              (process) =>
                process.kind === "background-task" &&
                process.label === "inspect merge bridge artifact" &&
                process.status === "done",
            ),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );

    controller.submit("request merge with bridge tool");

    await vi.waitFor(
      () => {
        expect(
          c.tools.some((tool) => tool.name === "request_background_merge" && tool.state === "ok"),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" &&
              message.text.includes("merge receipt: merge-bg-1-") &&
              message.text.includes("no_changes"),
          ),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    await vi.waitFor(
      () => {
        expect(
          c.status.some(
            (status) =>
              status.workflowReceipt?.execution.mergeReview?.toolName ===
                "request_background_merge" &&
              status.workflowReceipt.execution.mergeReview.taskId === "bg-1" &&
              status.workflowReceipt.execution.mergeReview.ok === true,
          ),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );

    controller.dispatchSlash!("/task bg-1");
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" &&
              message.text.includes("merge receipts:") &&
              message.text.includes("no_changes") &&
              message.text.includes("no file edits"),
          ),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
  }, 30000);

  it("denying approval means no background lane starts", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new BackgroundTaskToolProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "deny");
    };
    await controller.start(c.handlers);
    controller.submit("try to start a background researcher");
    await tick(800);

    const processes = controller.listProcesses?.() ?? [];
    expect(processes.some((p) => p.kind === "background-task")).toBe(false);
  }, 30000);
});

describe("live TUI controller — import provider keys (Phase IMPORT.2, governed)", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-import-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("copies a Hermes .env provider key into Omega's connect store — value NEVER echoed", async () => {
    const hermes = path.join(home, ".hermes");
    await mkdtemp(hermes).catch(() => undefined);
    const { mkdir, writeFile: wf } = await import("node:fs/promises");
    await mkdir(hermes, { recursive: true });
    await wf(path.join(hermes, ".env"), "ANTHROPIC_API_KEY=sk-hermes-secret\nLOG=debug\n", "utf8");
    const env = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, "omega") };
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory: new InMemoryMemoryStore(),
        workspace: home,
        env,
      },
      args: ["--model", "fixture"],
      workspaceRoot: home,
    });
    const res = await controller.importProviderKeys!("hermes");
    expect(res.imported).toEqual(["anthropic"]);
    expect(JSON.stringify(res)).not.toContain("sk-hermes-secret"); // value never surfaced

    // it actually landed in the governed connect store
    const { OmegaConnectStore } = await import("../../connect/store.js");
    const cfg = await new OmegaConnectStore({ env }).load();
    expect(Object.keys(cfg.credentials)).toContain("anthropic");
  });

  it("reports nothing when the source has no importable keys", async () => {
    const env = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, "omega") };
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory: new InMemoryMemoryStore(),
        workspace: home,
        env,
      },
      args: ["--model", "fixture"],
      workspaceRoot: home,
    });
    const res = await controller.importProviderKeys!("hermes");
    expect(res.imported).toEqual([]);
  });
});

describe("live controller — MCP.4 hot-reconnect (no restart)", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp4-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const make = () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
        mcpClientFactory: () => fakeMcpClient(),
      },
      args: [],
      workspaceRoot: process.cwd(),
    });
    return { c, controller };
  };

  it("bridges a configured-but-not-yet-loaded server's tools INTO the live session", async () => {
    const { c, controller } = make();
    await controller.start(c.handlers);
    // Add a server mid-session (writes the gated config to OMEGA_HOME) — its tools are NOT loaded yet.
    const add = controller.addMcpServer!({ name: "echosrv", command: "noop" });
    expect(add.ok).toBe(true);
    expect(add.note).toMatch(/reconnect/i); // the note now points at the new path, not "restart"
    // Reconnect → bridges it NOW, no restart.
    const res = await controller.reconnectMcp!("echosrv");
    expect(res.ok).toBe(true);
    expect(res.note).toContain("echosrv");
    expect(res.note).toMatch(/\+1 tool/);
    // It is in the LIVE tool registry: /tools (real slash registry against the live session) shows it.
    controller.dispatchSlash!("/tools");
    await tick();
    expect(c.messages.some((m) => m.text.includes("echosrv_echo"))).toBe(true);
  }, 30000); // controller.start alone costs seconds on a loaded box — same explicit budget the streaming tests use

  it("/mcp list counts a server added in THIS session, not the startup snapshot (f0000)", async () => {
    const { c, controller } = make();
    await controller.start(c.handlers);
    // Pre-fix /mcp list read the startup config (rt.config.mcpServers), so right after /mcp add it said
    // "mcp servers · 0 … none configured" while /mcp enable|disable|reconnect all found the server.
    expect(controller.addMcpServer!({ name: "addedlive", command: "noop" }).ok).toBe(true);
    controller.dispatchSlash!("/mcp list");
    await vi.waitFor(
      () => {
        expect(
          c.messages.some((m) => /mcp servers · 1\b/.test(m.text) && m.text.includes("addedlive")),
        ).toBe(true);
      },
      { timeout: 8_000 },
    );
    expect(c.messages.some((m) => m.text.includes("none configured"))).toBe(false);
  }, 30000);

  it("REVIEW-19: a targeted reconnect on a CONNECTED server tears down + re-bridges (config changes apply live, one verb)", async () => {
    // Wave-1 refused with "already connected"; W2-06 applied the deferred teardown: the second
    // reconnect unloads the server's live tools, then re-bridges from CURRENT disk config with a
    // FRESH client — so the receipt's "re-applies config live" promise is true, with no duplicates.
    const c = collector();
    let clients = 0;
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
        // First bridge serves one tool; the re-bridge (fresh client) serves two — as if config/tools changed.
        mcpClientFactory: () => {
          clients += 1;
          const tools = clients >= 2 ? ["echo", "ping"] : ["echo"];
          return {
            async listTools() {
              return tools.map((name) => ({
                name,
                description: name,
                inputSchema: { type: "object" as const },
              }));
            },
            async callTool() {
              return { content: [] };
            },
          } as McpClient;
        },
      },
      args: [],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.addMcpServer!({ name: "echosrv", command: "noop" });
    const first = await controller.reconnectMcp!("echosrv");
    expect(first.ok).toBe(true);
    expect(first.note).toMatch(/\+1 tool/);
    const again = await controller.reconnectMcp!("echosrv");
    expect(again.ok).toBe(true); // NOT "already connected" — torn down + re-bridged
    expect(again.note).toMatch(/reconnected "echosrv"/);
    expect(again.note).toMatch(/\+2 tools/); // the fresh client's CURRENT tool set
    // The live registry holds the re-bridged set exactly once (teardown prevented duplicates).
    controller.dispatchSlash!("/tools");
    await tick();
    const toolsFrame = c.messages.map((m) => m.text).join("\n");
    expect(toolsFrame).toContain("echosrv_echo");
    expect(toolsFrame).toContain("echosrv_ping");
    // A BARE reconnect keeps its sweep semantics: everything already connected → honest no-op note.
    const bare = await controller.reconnectMcp!();
    expect(bare.ok).toBe(true);
    expect(bare.note).toMatch(/already connected/i);
  }, 30000);

  it("reports an honest error for an unknown server", async () => {
    const { c, controller } = make();
    await controller.start(c.handlers);
    const res = await controller.reconnectMcp!("ghost");
    expect(res.ok).toBe(false);
    expect(res.note).toMatch(/no configured MCP server/i);
  }, 30000);

  it("RETRIES a server that was configured but FAILED to bridge at startup (not wrongly 'already connected')", async () => {
    // A server present in config.json at startup, but whose first bridge attempt fails (connection refused).
    // The seed must come from what ACTUALLY imported — not the config name — so `/mcp reconnect` can retry it.
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ mcpServers: [{ name: "flaky", command: "noop" }] }) + "\n",
    );
    let calls = 0;
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
        // First call = startup → throws (unavailable); subsequent call = the reconnect → works.
        mcpClientFactory: () => {
          calls += 1;
          if (calls === 1) {
            return {
              async listTools() {
                throw new Error("connection refused");
              },
              async callTool() {
                throw new Error("down");
              },
            } as McpClient;
          }
          return fakeMcpClient();
        },
      },
      args: [],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    // The startup bridge failed → it must NOT be treated as "already connected"; reconnect retries and succeeds.
    const res = await controller.reconnectMcp!("flaky");
    expect(res.ok).toBe(true);
    expect(res.note).toMatch(/\+1 tool/);
    controller.dispatchSlash!("/tools");
    await tick();
    expect(c.messages.some((m) => m.text.includes("flaky_echo"))).toBe(true);
  }, 30000);

  it("a server that wants a sign-in leads there from /mcp reconnect and /mcp list", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
        mcpClientFactory: () =>
          ({
            async listTools() {
              throw new Error("MCP HTTP request failed with status 401.");
            },
            async callTool() {
              return { content: [] };
            },
          }) as McpClient,
      },
      args: [],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    expect(controller.addMcpServer!({ name: "docs", url: "https://docs.example/mcp" }).ok).toBe(
      true,
    );
    const res = await controller.reconnectMcp!("docs");
    expect(res.ok).toBe(false);
    expect(res.note).toContain(
      "needs you to sign in — run: omega mcp login docs, then /mcp reconnect docs",
    );
    controller.dispatchSlash!("/mcp list");
    await vi.waitFor(
      () => {
        expect(c.messages.some((m) => m.text.includes("needs sign-in: omega mcp login docs"))).toBe(
          true,
        );
      },
      { timeout: 8_000 },
    );
  }, 30000);

  it("/mcp list reports a FAILED reconnect as unavailable, not the startup 'configured' (f0000)", async () => {
    // Pre-fix the per-server status came from the STARTUP bridge outcomes only: a server added this
    // session whose `/mcp reconnect` just failed (TUI-MCP-006) still listed as "configured · auth ok".
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
        mcpClientFactory: () =>
          ({
            async listTools() {
              throw new Error("connection refused");
            },
            async callTool() {
              throw new Error("down");
            },
          }) as McpClient,
      },
      args: [],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    expect(controller.addMcpServer!({ name: "downsrv", command: "noop" }).ok).toBe(true);
    const res = await controller.reconnectMcp!("downsrv");
    expect(res.ok).toBe(false);
    const before = c.messages.length;
    controller.dispatchSlash!("/mcp list --json");
    await vi.waitFor(
      () => {
        expect(c.messages.slice(before).some((m) => m.text.includes('"mcpList"'))).toBe(true);
      },
      { timeout: 8_000 },
    );
    const line = c.messages.slice(before).find((m) => m.text.includes('"mcpList"'))!.text;
    const parsed = JSON.parse(line.slice(line.indexOf("{"))) as {
      mcpList: { servers: Array<{ name: string; status: string }> };
    };
    expect(parsed.mcpList.servers.find((sv) => sv.name === "downsrv")?.status).toBe("unavailable");
  }, 30000);
});

describe("live controller — W2-06 probe-first /mcp add", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-probeadd-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const makeProbed = (
    listTools: () => Promise<
      { name: string; description: string; inputSchema: { type: "object" } }[]
    >,
  ) => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("hi"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...process.env, OMEGA_HOME: home },
        mcpClientFactory: () =>
          ({
            listTools,
            async callTool() {
              return { content: [] };
            },
          }) as McpClient,
      },
      args: [],
      workspaceRoot: process.cwd(),
    });
    return { c, controller };
  };

  it("success: probes (connect + list + latency) BEFORE saving, saves enabled, and offers the live bridge", async () => {
    const { c, controller } = makeProbed(async () => [
      { name: "search", description: "s", inputSchema: { type: "object" as const } },
      { name: "write", description: "w", inputSchema: { type: "object" as const } },
    ]);
    await controller.start(c.handlers);
    const res = await controller.probeAddMcpServer!({ name: "probed", command: "noop" });
    expect(res.ok).toBe(true);
    expect(res.connected).toBe(true);
    expect(res.note).toMatch(
      /^✓ "probed" connected \(\d+ms\) · 2 tools — bridge now\? \[Y\/n\/select\]$/,
    );
    expect(res.toolNames).toEqual(["search", "write"]);
    // Saved ENABLED in the real user-scope config the runtime loads.
    const disk = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as {
      mcpServers: { name: string; trusted?: boolean; enabled?: boolean }[];
    };
    expect(disk.mcpServers[0]).toMatchObject({ name: "probed", trusted: false });
    expect(disk.mcpServers[0]!.enabled).toBeUndefined();
    // The bridge-now "Y" path is the existing reconnect — callable immediately, no restart.
    const bridged = await controller.reconnectMcp!("probed");
    expect(bridged.ok).toBe(true);
    expect(bridged.note).toMatch(/\+2 tools/);
  }, 30000);

  it("failure: saves the entry DISABLED (enabled:false, config kept) with the classified fix + recovery command", async () => {
    const { c, controller } = makeProbed(async () => {
      throw new Error("connection refused");
    });
    await controller.start(c.handlers);
    const res = await controller.probeAddMcpServer!({ name: "broke", command: "broke-mcp" });
    expect(res.ok).toBe(true); // the config write happened…
    expect(res.connected).toBe(false); // …but disabled, so startup never half-loads it
    expect(res.note).toContain(`✗ "broke" didn't connect — saved disabled`);
    expect(res.note).toContain("/mcp enable broke");
    expect(res.note).toContain("omega mcp test broke");
    const disk = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as {
      mcpServers: { name: string; enabled?: boolean }[];
    };
    expect(disk.mcpServers[0]).toMatchObject({ name: "broke", enabled: false });
    // The saved-disabled entry refuses a plain reconnect and names the real re-enable path.
    const reconnect = await controller.reconnectMcp!("broke");
    expect(reconnect.ok).toBe(false);
    expect(reconnect.note).toContain("/mcp enable broke");
  }, 30000);

  it("duplicate names write NOTHING (probe-first add keeps the plain add's duplicate guard)", async () => {
    const { c, controller } = makeProbed(async () => []);
    await controller.start(c.handlers);
    controller.addMcpServer!({ name: "dup", command: "noop" });
    const res = await controller.probeAddMcpServer!({ name: "DUP", command: "other" });
    expect(res.ok).toBe(false);
    expect(res.connected).toBe(false);
    expect(res.note).toContain("already configured");
    const disk = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as {
      mcpServers: { name: string; command?: string }[];
    };
    expect(disk.mcpServers).toHaveLength(1);
    expect(disk.mcpServers[0]).toMatchObject({ name: "dup", command: "noop" });
  }, 30000);
});

describe("live TUI controller — turn ownership (adversarial findings 1/3/9/11/13/21/29/30)", () => {
  // A fresh workspace per suite: these tests interleave turns and interrupts, so they must not
  // read/write the developer's real .omega stores (and the giant real chat-sessions.json flakes).
  let ownershipDir: string;
  beforeEach(async () => {
    ownershipDir = await mkdtemp(path.join(tmpdir(), "omega-turn-ownership-"));
  });
  afterEach(async () => {
    await rm(ownershipDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  function mkController(provider: ModelProvider, extraArgs: readonly string[] = []) {
    return createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ownershipDir },
      args: ["--model", "fixture", "--no-society-auto", ...extraArgs],
      workspaceRoot: ownershipDir,
    });
  }

  it("a backend slash finishing while a model turn streams keeps busy:true — no ready frame, no settle signal (findings 1/9)", async () => {
    const c = collector();
    const provider = new PartialReplyHangProvider("streaming half…", 30_000);
    const controller = mkController(provider, ["--lean"]);
    await controller.start(c.handlers);
    controller.submit("long task");
    await provider.started;
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("streaming half…"), {
      timeout: 5_000,
    });
    const statusFloor = c.status.length;
    try {
      controller.dispatchSlash!("/tools");
      await vi.waitFor(
        () =>
          expect(
            c.messages.some((m) => m.role === "system" && /tools|file_read|terminal/.test(m.text)),
          ).toBe(true),
        { timeout: 5_000 },
      );
      // The slash settled while the turn was still in flight: no busy flip, no HUD claim, no drain signal.
      const midTurnFrames = c.status.slice(statusFloor);
      expect(midTurnFrames.some((s) => s.busy === false)).toBe(false);
      expect(midTurnFrames.some((s) => s.settledTurn === true)).toBe(false);
      expect(midTurnFrames.some((s) => s.statusLabel?.startsWith("running /") === true)).toBe(
        false,
      );
    } finally {
      provider.release();
    }
    // The turn itself still settles normally afterwards — ONE genuine completion frame.
    await vi.waitFor(
      () =>
        expect(
          c.status
            .slice(statusFloor)
            .some((s) => s.busy === false && s.settledTurn === true && s.statusLabel === "ready"),
        ).toBe(true),
      { timeout: 6_000 },
    );
    expect(c.status.slice(statusFloor).filter((s) => s.settledTurn === true)).toHaveLength(1);
  }, 30000);

  it("!shell finishing while a model turn streams keeps busy:true too (finding 1)", async () => {
    const c = collector();
    const provider = new PartialReplyHangProvider("still working…", 30_000);
    const controller = mkController(provider, ["--lean"]);
    await controller.start(c.handlers);
    controller.submit("long task");
    await provider.started;
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("still working…"), {
      timeout: 5_000,
    });
    const statusFloor = c.status.length;
    try {
      controller.runShell!("echo shell-mid-turn-proof");
      await vi.waitFor(
        () =>
          expect(
            c.messages.some((m) => m.role === "system" && /shell-mid-turn-proof/.test(m.text)),
          ).toBe(true),
        { timeout: 8_000 },
      );
      const midTurnFrames = c.status.slice(statusFloor);
      expect(midTurnFrames.some((s) => s.busy === false)).toBe(false);
      expect(midTurnFrames.some((s) => s.settledTurn === true)).toBe(false);
    } finally {
      provider.release();
    }
    await vi.waitFor(
      () =>
        expect(
          c.status.slice(statusFloor).some((s) => s.busy === false && s.settledTurn === true),
        ).toBe(true),
      { timeout: 5_000 },
    );
  }, 30000);

  it("Esc mid-reply posts ONE clean salvage line — no duplicate abort error, HUD stays interrupted, queue signal held (findings 13/29)", async () => {
    const c = collector();
    let streamEnds = 0;
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onStreamEnd: () => {
        streamEnds += 1;
      },
    };
    const provider = new PartialReplyHangProvider("half a reply", 30_000);
    const controller = mkController(provider, ["--lean"]);
    await controller.start(handlers);
    controller.submit("long task");
    await provider.started;
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("half a reply"), { timeout: 5_000 });
    const messageFloor = c.messages.length;
    const statusFloor = c.status.length;
    controller.interrupt();
    provider.release();
    await tick(200); // let the aborted run's late catch/finally land
    const newMessages = c.messages.slice(messageFloor);
    expect(newMessages.filter((m) => m.text.includes("⊘ interrupted"))).toHaveLength(1);
    expect(
      newMessages.some((m) => /aborted/i.test(m.text)),
      newMessages.map((m) => m.text).join(" | "),
    ).toBe(false);
    const frames = c.status.slice(statusFloor);
    expect(frames.some((s) => s.busy === false && s.statusLabel === "interrupted")).toBe(true);
    expect(frames.some((s) => s.statusLabel === "ready")).toBe(false); // the stale finally did not flip the HUD back
    expect(frames.some((s) => s.settledTurn === true)).toBe(false); // Esc HOLDS the queue
    expect(streamEnds).toBe(1); // interrupt settled the stream once; the stale finally didn't end it again
  }, 30000);

  it("Esc mid-reply keeps the partial in model history — the next turn's request carries it plus an interrupted marker (findings 21/30)", async () => {
    const provider = new PartialReplyHangProvider("half an answer about LOCKS_TOKEN", 0);
    const c = collector();
    let interrupted = false;
    let controller!: ChatTuiController;
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onStreamDelta: (delta) => {
        c.handlers.onStreamDelta(delta);
        if (!interrupted && delta.includes("LOCKS_TOKEN")) {
          interrupted = true;
          controller.interrupt();
        }
      },
    };
    controller = mkController(provider);
    await controller.start(handlers);
    controller.submit("tell me about locks");
    await vi.waitFor(() => expect(interrupted).toBe(true), { timeout: 5_000 });
    await tick(80);
    controller.submit("thanks, please finish");
    const isSuccessorMainRequest = (serialized: string): boolean => {
      const request = JSON.parse(serialized) as ModelRequest;
      return !isHarnessSkeptic(request) && serialized.includes("thanks, please finish");
    };
    await vi.waitFor(() => expect(provider.seen.some(isSuccessorMainRequest)).toBe(true), {
      timeout: 5_000,
    });
    const successorRequest = provider.seen.find(isSuccessorMainRequest)!;
    expect(successorRequest).toContain("half an answer about LOCKS_TOKEN"); // the visible partial IS in context
    expect(successorRequest).toContain("interrupted the turn before it finished"); // marked, so the model knows it was cut off
  }, 30000);

  it("a provider failure mid-reply settles the partial on screen AND in model history, with a cut-off marker", async () => {
    // The UI folds the partial reply above the error card; the model context must hold the SAME text,
    // or "your next message steers from here" is false (the interrupt contract, findings 21/30).
    // No tool call in this fixture, so the whole streamed text is one assistant row on screen.
    const partial = "half an answer about FAILED_TURN_TOKEN";
    const provider = new PartialThenFailProvider(partial);
    const events: TuiEvent[] = [];
    const c = collector();
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onMessage: (message) => {
        c.handlers.onMessage(message);
        events.push({ type: "message", message });
      },
      onStreamDelta: (text) => {
        c.handlers.onStreamDelta(text);
        events.push({ type: "streamDelta", text });
      },
      onStreamEnd: () => events.push({ type: "streamEnd" }),
    };
    const controller = mkController(provider, ["--max-retries", "0"]);
    await controller.start(handlers);
    controller.submit("tell me about locks");
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("TUI-TURN-001"))).toBe(true),
      { timeout: 8_000 },
    );
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), {
      timeout: 8_000,
    });

    let state = initialTuiState(
      {
        model: "fixture",
        sandbox: true,
        turn: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        costPriced: false,
        bgTasks: 0,
        busy: false,
        statusLabel: "ready",
      },
      false,
    );
    for (const event of events) state = applyTuiEvent(state, event);
    const settledAssistant = state.messages.filter((m) => m.role === "assistant").at(-1)?.text;
    expect(settledAssistant).toBe(partial);

    controller.submit("thanks, please finish");
    const isSuccessor = (serialized: string): boolean =>
      serialized.includes("thanks, please finish");
    await vi.waitFor(() => expect(provider.seen.some(isSuccessor)).toBe(true), { timeout: 8_000 });
    const successor = JSON.parse(provider.seen.find(isSuccessor)!) as ModelRequest;
    const assistantRows = successor.messages
      .filter((m) => m.role === "assistant")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    expect(assistantRows).toContain(settledAssistant);
    expect(assistantRows.at(-1)).toContain("Turn failed: upstream stream reset mid-reply");
    expect(JSON.stringify(successor)).toContain("the turn failed before it finished");
  }, 30000);

  it("interrupt while idle is a no-op — no phantom '⊘ interrupted' line, no HUD flip (finding 11)", async () => {
    const c = collector();
    const controller = mkController(new FixtureProvider("all done"));
    await controller.start(c.handlers);
    controller.submit("hi");
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), {
      timeout: 5_000,
    });
    const messageFloor = c.messages.length;
    const statusFloor = c.status.length;
    controller.interrupt(); // e.g. the /processes panel 'c' fall-through on a non-cancellable row
    await tick(100);
    expect(c.messages.slice(messageFloor).some((m) => m.text.includes("⊘ interrupted"))).toBe(
      false,
    );
    expect(c.status.slice(statusFloor).some((s) => s.statusLabel === "interrupted")).toBe(false);
  }, 30000);

  it("an interrupted turn's late settle can NOT end the successor's stream, post its abort error, or emit a settle frame (finding 3)", async () => {
    const c = collector();
    let streamEnds = 0;
    const handlers: TuiEventHandlers = {
      ...c.handlers,
      onStreamEnd: () => {
        streamEnds += 1;
      },
    };
    const controller = mkController(new SlowThenFastProvider(1_200));
    await controller.start(handlers);
    controller.submit("turn A");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("OLD-A"), { timeout: 5_000 });
    const messageFloor = c.messages.length;
    const statusFloor = c.status.length;
    // The finding-3 race, pinned: interrupt then submit the successor in the SAME tick — turn A's
    // catch/finally has not run yet and lands while turn B is streaming.
    controller.interrupt();
    controller.submit("turn B");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("NEW-B-REPLY"), { timeout: 5_000 });
    // On a loaded CI runner the successor can emit its final delta before its post-turn persistence and
    // stream-end callback complete. Wait on the behavioral boundary itself instead of assuming 1.4s is
    // enough for both the successor settle and the predecessor's deliberately late completion.
    await vi.waitFor(() => expect(streamEnds).toBe(2), { timeout: 20_000 });
    await vi.waitFor(
      () => expect(c.status.slice(statusFloor).some((s) => s.settledTurn === true)).toBe(true),
      { timeout: 5_000 },
    );
    await tick(1_400); // let turn A's hung stream elapse fully — its late events must change nothing
    expect(c.messages.slice(messageFloor).some((m) => /aborted/i.test(m.text))).toBe(false); // A's abort error never lands in B's transcript
    expect(streamEnds).toBe(2); // interrupt (A) + B's genuine settle — A's stale finally added none
    expect(c.status.slice(statusFloor).filter((s) => s.settledTurn === true)).toHaveLength(1); // exactly ONE drain signal (B's)
    expect(c.deltas.join("")).not.toContain("OLD-AOLD-A"); // A's late replay never re-entered the stream
  }, 45000);
});

describe("managed model policy at the live TUI rebind boundary", () => {
  let workspaceRoot: string;
  beforeEach(async () => {
    workspaceRoot = await createGitTestWorkspace("omega-managed-model-rebind-");
  });
  afterEach(async () => {
    setManagedSettingsSystemPathForTests(undefined);
    await removeTestWorkspace(workspaceRoot);
  });

  it("refuses a denied canonical rebind before mutation or project persistence", async () => {
    const managedPath = path.join(workspaceRoot, "managed-settings.json");
    await writeFile(managedPath, JSON.stringify({ models: { denylist: ["echo"] } }), "utf8");
    setManagedSettingsSystemPathForTests(managedPath);
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("initial provider"),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
        env: { ...fileOmegaHome() },
      },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    const persistModelChoice = vi.fn();
    const action = startTuiModelSwitch(controller, "echo", "echo", {
      workspaceRoot,
      persistModelChoice,
    });
    await expect(
      action.kind === "controller-switch"
        ? action.result
        : Promise.reject(new Error("switch unavailable")),
    ).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("blocked by managed policy"),
    });
    expect(persistModelChoice).not.toHaveBeenCalled();
    expect(c.status.at(-1)?.model).not.toBe("echo");
  }, 30_000);
});
