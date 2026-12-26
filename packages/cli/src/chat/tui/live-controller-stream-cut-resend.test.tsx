/**
 * A reply cut mid-stream by the connection (a typed `ModelStreamInterruptedError` with `transportCut: true`) after
 * part of it was painted: the chat run opts into core's post-output resend, the runtime sends the call once more and
 * retracts the cut attempt (`stream_cut_after_output`), and the real ChatApp shows the resent reply in place of the
 * half-shown one, never both. Only the model provider is a fixture; the runtime, its retry layers and the App are real.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  ModelStreamInterruptedError,
  ModelStreamStalledError,
  trackModelFetch,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { ChatApp } from "./App.js";
import { createLiveTuiController } from "./live-controller.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  collector,
  createGitTestWorkspace,
  type SettleCollector,
} from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const PARTIAL = "HALF_SHOWN_PARTIAL_ANSWER";
const FULL = "RESENT_COMPLETE_ANSWER";
const NOTICE = "Connection dropped mid-reply";
const STATUS: TuiStatus = {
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
};

const isVerifier = (request: ModelRequest): boolean =>
  request.agent.id.includes("skeptic") || request.agent.id.includes("verifier");

/**
 * Each attempt goes through a tracked fetch, as Omega's own HTTP model clients do, so core can read the request it
 * sent (an attempt it cannot read fails closed and is never resent).
 */
const trackedFetch = trackModelFetch(
  (async () =>
    new Response("", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as unknown as typeof fetch,
);

/** Streams PARTIAL, waits until the test saw it painted, then cuts the connection; `cuts` attempts are cut. */
class CuttingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly painted = gate();
  readonly chatRequests: ModelRequest[] = [];
  cuts = 1;
  toolCallBeforeCut = false;
  goesSilent = false;
  /** What each request shows before it goes silent or its connection drops, the last one for all that follow; instead of `cuts`. */
  parts: readonly { readonly text: string; readonly silent: boolean }[] | undefined;
  /** The replacement shows this much, then stays on its way until the turn is stopped. */
  replacementStops: string | undefined;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isVerifier(request)) return { content: "VERDICT: CORRECT" };
    return { content: FULL };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isVerifier(request)) {
      yield { kind: "model.stream.completed", response: { content: "VERDICT: CORRECT" } };
      return;
    }
    this.chatRequests.push(request);
    await trackedFetch("http://127.0.0.1:9/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "fixture",
        stream: true,
        messages: [{ role: "user", content: "explain the fixture" }],
      }),
    });
    const part =
      this.parts?.[Math.min(this.chatRequests.length, this.parts.length) - 1] ??
      (this.chatRequests.length <= this.cuts
        ? { text: PARTIAL, silent: this.goesSilent }
        : undefined);
    if (part !== undefined) {
      if (part.text !== "") yield { kind: "model.stream.delta", content: part.text };
      if (this.toolCallBeforeCut) {
        yield {
          kind: "model.stream.tool_call",
          toolCall: { id: "cut-read", name: "file_read", arguments: { path: "note.txt" } },
        };
      }
      await this.painted.wait;
      if (part.silent)
        throw new ModelStreamStalledError({
          phase: "idle",
          afterMs: 180_000,
          providerId: this.id,
        });
      throw new ModelStreamInterruptedError(this.id, "chat.completions", "[DONE]", undefined, {
        eventsReceived: 1,
        bytesReceived: PARTIAL.length,
        transportCut: true,
        cause: new TypeError("terminated", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        }),
      });
    }
    if (this.replacementStops !== undefined && this.chatRequests.length === 2) {
      if (this.replacementStops !== "")
        yield { kind: "model.stream.delta", content: this.replacementStops };
      await new Promise((_, reject) => {
        const stop = () => reject(request.signal!.reason as Error);
        if (request.signal!.aborted) stop();
        else request.signal!.addEventListener("abort", stop, { once: true });
      });
    }
    yield { kind: "model.stream.delta", content: FULL };
    yield { kind: "model.stream.completed", response: { content: FULL } };
  }
}

const { render, cleanup } = createTrackedInkRenderer();
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  while (disposers.length > 0) await disposers.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(extraArgs: readonly string[] = [], stepsOpen = false) {
  const workspace = await createGitTestWorkspace("omega-stream-cut-");
  const home = await mkdtemp(path.join(tmpdir(), "omega-stream-cut-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  vi.stubEnv("OMEGA_TUI_AUTO_COMPACT", "0");
  const provider = new CuttingProvider();
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace,
    },
    args: ["--model", "fixture", "--session", "cut", "--no-society-auto", ...extraArgs],
    workspaceRoot: workspace,
  });
  disposers.push(async () => {
    provider.painted.open();
    controller.interrupt();
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
    await rm(workspace, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  let c: SettleCollector | undefined;
  const wrapped = Object.create(controller) as ChatTuiController;
  wrapped.start = (handlers: TuiEventHandlers) => {
    c = collector(handlers);
    c.handlers.onApproval = (request) => controller.resolveApproval(request.id, "once");
    return controller.start(c.handlers);
  };
  const view = render(
    <ChatApp controller={wrapped} initialStatus={STATUS} columns={160} stepsOpen={stepsOpen} />,
  );
  await vi.waitFor(() => expect(c?.status.some((s) => s.sessionReady)).toBe(true), {
    timeout: 20_000,
  });
  controller.setWorkflowMode?.("direct");
  return { controller, provider, c: c!, ...view };
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

describe("a reply cut mid-stream after it was painted", () => {
  it("is replaced by the resent reply, not shown next to it", async () => {
    const f = await fixture();
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });

    expect(f.provider.chatRequests).toHaveLength(2);
    await vi.waitFor(() => expect(f.lastFrame()).toContain(FULL));
    const frame = f.lastFrame() ?? "";
    expect(frame).not.toContain(PARTIAL);
    expect(occurrences(frame, FULL)).toBe(1);
    expect(frame).toContain(NOTICE);
    // One plain notice says what happened; no blank row, no cut-off marker on the replaced reply.
    const system = f.c.messages.filter((m) => m.role === "system");
    expect(system.filter((m) => m.text.includes(NOTICE))).toHaveLength(1);
    expect(system.some((m) => m.text.trim().length === 0)).toBe(false);
    const assistant = f.c.messages
      .filter((m) => m.role === "assistant")
      .map((m) => m.text)
      .join("\n");
    expect(assistant).not.toContain(PARTIAL);
    expect(occurrences(assistant, FULL)).toBe(1);
    expect(f.c.status.some((s) => s.statusLabel?.includes("replacing the cut-off reply"))).toBe(
      true,
    );

    // The cut text never becomes conversation history.
    const transcript = await f.controller.loadSessionTranscript!("cut");
    const saved = transcript
      .filter((m) => m.role === "assistant")
      .map((m) => m.text)
      .join("\n");
    expect(saved).not.toContain(PARTIAL);
    expect(occurrences(saved, FULL)).toBe(1);
  }, 60_000);

  it("closes a tool card the cut attempt streamed as not run, then shows the resent reply", async () => {
    const f = await fixture([], true);
    f.provider.toolCallBeforeCut = true;
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });
    expect(f.provider.chatRequests).toHaveLength(2);
    await vi.waitFor(() => expect(f.lastFrame()).toContain(FULL));
    const frame = f.lastFrame() ?? "";
    expect(frame).toContain("Not run: the connection dropped");
    expect(frame).not.toContain("did not produce a result before the turn ended");
    expect(occurrences(frame, FULL)).toBe(1);
    // Narration the cut attempt settled above its tool card stays on screen once (it cannot be taken back).
    expect(occurrences(frame, PARTIAL)).toBe(1);

    // Neither the cut text nor the tool call that never ran reaches the next request or the saved session.
    f.controller.submit("and then?");
    await vi.waitFor(() => expect(f.provider.chatRequests).toHaveLength(3), { timeout: 15_000 });
    await vi.waitFor(
      () => expect(f.c.status.filter((s) => s.settledTurn).length).toBeGreaterThanOrEqual(2),
      {
        timeout: 20_000,
      },
    );
    const next = JSON.stringify(f.provider.chatRequests[2]!.messages);
    expect(next).toContain("and then?");
    expect(next).not.toContain("cut-read");
    expect(next).not.toContain(PARTIAL);
    const transcript = JSON.stringify(await f.controller.loadSessionTranscript!("cut"));
    expect(transcript).not.toContain("cut-read");
    expect(transcript).not.toContain(PARTIAL);
  }, 60_000);

  it("is not resent when the user turned retries off", async () => {
    const f = await fixture(["--max-retries", "0"]);
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });
    expect(f.provider.chatRequests).toHaveLength(1);
    expect(f.c.messages.some((m) => m.text.includes(NOTICE))).toBe(false);
  }, 60_000);

  it("is resent at most once when the resend is cut too", async () => {
    const f = await fixture();
    f.provider.cuts = 2;
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
      timeout: 20_000,
    });
    expect(f.provider.chatRequests).toHaveLength(2);
    expect(f.c.messages.filter((m) => m.text.includes(NOTICE))).toHaveLength(1);
    // The second cut's partial is kept once, as the failed turn's partial, not twice.
    const shown = f.c.messages.map((m) => m.text).join("\n");
    expect(occurrences(shown, PARTIAL)).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe("a reply that went silent after it was painted", () => {
  it.each([1, 2])(
    "%i time(s): never two answers joined, and never none",
    async (times) => {
      const f = await fixture();
      f.provider.goesSilent = true;
      f.provider.cuts = times;
      f.controller.submit("explain the fixture");
      await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
      f.provider.painted.open();
      await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
        timeout: 20_000,
      });
      expect(f.provider.chatRequests).toHaveLength(2);
      const [kept, gone] = times === 1 ? [FULL, PARTIAL] : [PARTIAL, FULL];
      await vi.waitFor(() => expect(occurrences(f.lastFrame() ?? "", kept)).toBe(1));
      expect(f.lastFrame()).not.toContain(gone);
    },
    60_000,
  );
});

/** `kept` is once in what "continue" sends and in the saved session; `gone` in neither. */
async function expectInSession(
  f: Awaited<ReturnType<typeof fixture>>,
  kept: string,
  gone?: string,
): Promise<void> {
  f.provider.cuts = 0;
  f.provider.parts = undefined;
  f.provider.replacementStops = undefined;
  const before = f.provider.chatRequests.length;
  const settled = () => f.c.status.filter((status) => status.settledTurn).length;
  const settledBefore = settled();
  f.controller.submit("continue");
  await vi.waitFor(() => expect(f.provider.chatRequests).toHaveLength(before + 1), {
    timeout: 15_000,
  });
  const next = JSON.stringify(f.provider.chatRequests[before]!.messages.map((m) => m.content));
  expect(occurrences(next, kept)).toBe(1);
  if (gone !== undefined) expect(next).not.toContain(gone);
  await vi.waitFor(() => expect(settled()).toBeGreaterThan(settledBefore), {
    timeout: 20_000,
  });
  const saved = (await f.controller.loadSessionTranscript!("cut")).map((m) => m.text).join("\n");
  expect(occurrences(saved, kept), saved).toBe(1);
  if (gone !== undefined) expect(saved).not.toContain(gone);
}

describe("a long part, then a short one, and no answer after that", () => {
  const SHORT = "NEW_BIT";
  it.each([
    ["silent, dropped, dropped", [true, false, false]],
    ["dropped, silent, silent", [false, true, true]],
    ["silent, dropped, silent", [true, false, true]],
  ] as const)(
    "%s: the long part comes back and is kept",
    async (_, [first, second, third]) => {
      const f = await fixture();
      f.provider.parts = [
        { text: PARTIAL, silent: first },
        { text: SHORT, silent: second },
        { text: "", silent: third },
      ];
      f.controller.submit("explain the fixture");
      await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
      f.provider.painted.open();
      await vi.waitFor(() => expect(f.c.status.some((s) => s.settledTurn)).toBe(true), {
        timeout: 20_000,
      });
      await vi.waitFor(() => expect(occurrences(f.lastFrame() ?? "", PARTIAL)).toBe(1));
      expect(f.lastFrame()).not.toContain(SHORT);
      await expectInSession(f, PARTIAL, SHORT);
    },
    60_000,
  );
});

describe("the turn is stopped while the answer that replaces a cut one is on its way", () => {
  const ESC = "\u001b";
  const CTRL_C = "\u0003";
  /** After the stop: `kept` is on screen once, and kept in the session; `gone` is nowhere. */
  const expectKept = async (
    f: Awaited<ReturnType<typeof fixture>>,
    kept: string,
    gone?: string,
  ): Promise<void> => {
    await vi.waitFor(() => expect(f.lastFrame()).toMatch(/interrupted|stopped/iu), { timeout: 15_000 });
    await vi.waitFor(() => expect(occurrences(f.lastFrame() ?? "", kept)).toBe(1));
    if (gone !== undefined) expect(f.lastFrame()).not.toContain(gone);
    await expectInSession(f, kept, gone);
  };

  it.each([
    ["dropped, then Esc", false, ESC],
    ["dropped, then Ctrl-C", false, CTRL_C],
    ["silent, then Esc", true, ESC],
    ["silent, then Ctrl-C", true, CTRL_C],
  ] as const)(
    "%s: the half answer stays on screen and in the session",
    async (_, silent, key) => {
      const f = await fixture();
      f.provider.goesSilent = silent;
      f.provider.replacementStops = "";
      f.controller.submit("explain the fixture");
      await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
      f.provider.painted.open();
      await vi.waitFor(() => expect(f.provider.chatRequests).toHaveLength(2), { timeout: 15_000 });
      f.stdin.write(key);
      await expectKept(f, PARTIAL);
    },
    60_000,
  );

  it("a shorter new part gives way to the longer one", async () => {
    const f = await fixture();
    f.provider.replacementStops = "NEW_BIT";
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.lastFrame()).toContain("NEW_BIT"), { timeout: 15_000 });
    f.stdin.write(ESC);
    await expectKept(f, PARTIAL, "NEW_BIT");
    expect(f.lastFrame()).toContain("The longer part of the two answers is shown.");
  }, 60_000);

  it("a longer new part stays, and the half answer does not come back", async () => {
    const longer = "THE_NEW_ANSWER_IS_ALREADY_LONGER_THAN_THE_OLD_ONE";
    const f = await fixture();
    f.provider.replacementStops = longer;
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.provider.painted.open();
    await vi.waitFor(() => expect(f.lastFrame()).toContain(longer), { timeout: 15_000 });
    f.stdin.write(ESC);
    await expectKept(f, longer, PARTIAL);
  }, 60_000);

  it("Esc during an answer that was not cut keeps what is shown, as before", async () => {
    const f = await fixture();
    f.controller.submit("explain the fixture");
    await vi.waitFor(() => expect(f.lastFrame()).toContain(PARTIAL), { timeout: 15_000 });
    f.stdin.write(ESC);
    await expectKept(f, PARTIAL);
    expect(f.lastFrame()).not.toContain("The longer part of the two");
  }, 60_000);
});
