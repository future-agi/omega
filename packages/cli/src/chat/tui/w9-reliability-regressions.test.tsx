/**
 * Wave-9 TUI & CLI reliability regression suite:
 *  1. Stateful streaming terminal-escape sanitizer (no split CSI/OSC/C1 garbage across SSE chunks)
 *  2. CommonMark nested code fences in markdown-format, stream-format, and Markdown component
 *  3. Wide Unicode / CJK / ZWJ emoji terminal display-width alignment in responsive tables
 *  4. Cross-turn Ctrl-C reset (a second turn's first Ctrl-C interrupts cleanly instead of exiting)
 *  5. Post-stream phantom thinking shimmer prevention when assistant message settles
 *  6. Post-/fork session attestation routing (never bumps stale pre-fork record updatedAt)
 */
import { EMPTY_WHILE_IT_WORKS } from "./message-box.test-helper.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNonCanonicalOmegaExecutionCompositionAttestation } from "@omega/core";
import { ChatApp } from "./App.js";
import { Markdown } from "./components/Markdown.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import { createStreamTerminalSanitizer, safeTuiHandlers } from "./error-safety.js";
import {
  isMatchingFenceClose,
  parseFenceOpen,
  parseTableAt,
  renderTableLines,
  terminalDisplayWidth,
  unwrapMarkdownFence,
  wrapCellText
} from "./markdown-format.js";
import { splitStreamForRender } from "./stream-format.js";
import { applyTuiEvent, initialTuiState } from "./state.js";
import { resolveTuiTheme } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import { ChatSessionStoreV2 } from "../session-store-v2.js";
import { createForkedSession } from "../session-controls.js";
import { bindLiveChatSession, resolveLiveChatSessionRecordId, switchLiveChatSession } from "../session-switch.js";
import { persistChatExecutionCompositionAttestation } from "../session-runtime.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
});

const BASE_STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

describe("1. stateful streaming terminal-escape sanitizer", () => {
  it("strips ANSI CSI, alt-screen, C1, and OSC sequences split across arbitrary 1-byte chunks", () => {
    const sanitizer = createStreamTerminalSanitizer();
    const adversarial =
      "Hello \x1b[31mRED\x1b[0m \x1b[2J\x1b[H\x1b[?1049l" +
      "\x1b]0;INJECTED_TITLE\x07\x9b2JSAFE\r\nNEXT\rOVERWRITE";
    let out = "";
    for (let i = 0; i < adversarial.length; i += 1) {
      out += sanitizer.push(adversarial[i]!);
    }
    out += sanitizer.flush();

    expect(out).not.toContain("[31m");
    expect(out).not.toContain("[0m");
    expect(out).not.toContain("[2J");
    expect(out).not.toContain("[?1049l");
    expect(out).not.toContain("INJECTED_TITLE");
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\r");
    expect(out).toContain("Hello RED SAFE\nNEXTOVERWRITE");
  });

  it("leaves a row of JSON as the model wrote it when it comes in one piece, and still hides what its field says is secret", () => {
    for (const piece of ['{"id": 1, "tags": ["a", "b"]}\n', "[1, 2]\n", "\n  [ ]", '{\n  "id": 1\n}\n']) {
      const sanitizer = createStreamTerminalSanitizer();
      expect(sanitizer.push(piece) + sanitizer.push("[3, 4]\n") + sanitizer.flush()).toBe(`${piece}[3, 4]\n`);
    }
    const sanitizer = createStreamTerminalSanitizer();
    const out = sanitizer.push('{"id": 1, "password": "Fixture7Value9Shaped3Body5"}\n') + sanitizer.push("next") + sanitizer.flush();
    expect(out).not.toContain("Fixture7");
    expect(out.endsWith("}\nnext"), out).toBe(true);
  });

  it("wires stateful buffering through safeTuiHandlers and flushes/resets cleanly on boundaries", () => {
    const deltas: string[] = [];
    const messages: string[] = [];
    let ended = 0;
    const wrapped = safeTuiHandlers({
      onMessage: (m) => messages.push(m.text),
      onStreamDelta: (t) => deltas.push(t),
      onStreamEnd: () => { ended += 1; },
      onTool: () => undefined,
      onThinking: () => undefined,
      onStatus: () => undefined,
      onApproval: () => undefined,
      onModelOptions: () => undefined,
      onExit: () => undefined,
    });

    wrapped.onStreamDelta("before \x1b");
    wrapped.onStreamDelta("[32mgreen\x1b");
    wrapped.onStreamDelta("[0m after");
    wrapped.onStreamEnd();

    expect(deltas.join("")).toBe("before green after");
    expect(ended).toBe(1);
    expect(messages).toEqual([]);
  });
});

describe("1b. the end of an answer that can be the start of a known value", () => {
  const VALUE = "Fixture7Value9Without3Prefix5Here"; // made up
  /** The most characters in a row of VALUE that `text` shows. */
  const longest = (text: string): number => {
    let most = 0;
    for (let from = 0; from < VALUE.length; from += 1)
      while (from + most < VALUE.length && text.includes(VALUE.slice(from, from + most + 1))) most += 1;
    return most;
  };

  it("shows up to three characters after a pause, and hides a value that goes on after them", () => {
    registerHeldSecretValues([VALUE]);
    for (let length = 1; length < VALUE.length; length += 1) {
      const stream = createStreamTerminalSanitizer();
      let out = stream.push(`The word ${VALUE.slice(0, length)}`) + stream.pause();
      expect(out, `${length}`).toBe(`The word ${length < 4 ? VALUE.slice(0, length) : ""}`);
      expect(stream.pause(), `${length}`).toBe("");
      for (const letter of VALUE.slice(length)) {
        out += stream.push(letter) + stream.pause();
        expect(longest(out), `${length}`).toBeLessThan(4);
      }
      out += stream.push(" ok") + stream.flush();
      expect(out.endsWith("[redacted-key] ok"), out).toBe(true);
      expect(longest(out), `${length}`).toBeLessThan(4);
    }
  });

  it("does not show an end twice", () => {
    registerHeldSecretValues([VALUE]);
    for (const [rest, whole] of [["es it", "Fixes it"], ["", "Fix"], ["ture", "Fixture"], ["Fix it", "FixFix it"]] as const) {
      const stream = createStreamTerminalSanitizer();
      const out = stream.push("The word Fix") + stream.pause() + stream.push(rest) + stream.pause();
      expect(out + stream.flush()).toBe(`The word ${whole}`);
    }
  });

  it("hides a key that is not saved when a pause showed the start it shares with a saved one", () => {
    registerHeldSecretValues(["sk-ant-api03-Saved8Key6Fixture4Body2Here"]);
    const stream = createStreamTerminalSanitizer();
    const out = stream.push("Use sk-") + stream.pause() + stream.push("ant-api03-Fixture7Value9Shaped3Body5Here now") + stream.flush();
    expect(out).not.toContain("Fixture7");
    expect(out.startsWith("Use sk-"), out).toBe(true);
    expect(out.endsWith(" now"), out).toBe(true);
  });

  it("keeps an escape sequence that has not arrived whole", () => {
    const stream = createStreamTerminalSanitizer();
    expect(stream.push("red \x1b[") + stream.pause() + stream.push("31m now") + stream.flush()).toBe("red  now");
  });

  it("shows the last letter of an answer when the model pauses", () => {
    registerHeldSecretValues([VALUE]);
    vi.useFakeTimers();
    try {
      let seen = "";
      const handlers = safeTuiHandlers({
        onStreamDelta: (text: string) => { seen += text; },
        onStreamEnd: () => {},
      } as unknown as Parameters<typeof safeTuiHandlers>[0]);
      for (const letter of "I read F") handlers.onStreamDelta(letter);
      expect(seen).toBe("I read ");
      vi.advanceTimersByTime(1_000);
      expect(seen).toBe("I read F");
      handlers.onStreamDelta("iles");
      handlers.onStreamEnd();
      vi.advanceTimersByTime(1_000);
      expect(seen).toBe("I read Files");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("2. CommonMark nested code fences", () => {
  it("distinguishes fence marker characters, lengths, and trailing info strings", () => {
    const outer4 = parseFenceOpen("````markdown");
    expect(outer4).toEqual({ marker: "`", length: 4, info: "markdown", indent: 0 });
    expect(isMatchingFenceClose("```", outer4!)).toBe(false);
    expect(isMatchingFenceClose("```ts", outer4!)).toBe(false);
    expect(isMatchingFenceClose("````ts", outer4!)).toBe(false);
    expect(isMatchingFenceClose("~~~~", outer4!)).toBe(false);
    expect(isMatchingFenceClose("````", outer4!)).toBe(true);
    expect(isMatchingFenceClose("`````", outer4!)).toBe(true);

    const tilde = parseFenceOpen("~~~text");
    expect(tilde).toEqual({ marker: "~", length: 3, info: "text", indent: 0 });
    expect(isMatchingFenceClose("```", tilde!)).toBe(false);
    expect(isMatchingFenceClose("~~~", tilde!)).toBe(true);
  });

  it("holds open nested fences in splitStreamForRender until the matching outer closer arrives", () => {
    const partial = [
      "Intro",
      "````markdown",
      "```ts",
      "const x = 1;",
      "```",
      "still inside outer fence",
    ].join("\n");
    const split = splitStreamForRender(partial);
    expect(split.stable).toBe("Intro");
    expect(split.pending).toContain("still inside outer fence");

    const closed = `${partial}\n\`\`\`\``;
    const closedSplit = splitStreamForRender(closed);
    expect(closedSplit.pending).toBe("");
    expect(closedSplit.stable).toBe(closed);
  });

  it("renders inner fences inside an outer block of code as its text", () => {
    const doc = [
      "~~~text",
      "```bash",
      "echo STILL_INSIDE_TILDE_FENCE",
      "```",
      "~~~",
    ].join("\n");
    const inst = render(<Markdown theme={resolveTuiTheme("color")} text={doc} columns={80} />);
    const frame = inst.lastFrame() ?? "";
    const inCard = frame.split("\n").filter((line) => !/^ *[▀▄]+ *$/u.test(line));
    expect(inCard.map((line) => line.replace(/^ *▕? */u, "").trimEnd()).slice(-3), frame).toEqual(["```bash", "echo STILL_INSIDE_TILDE_FENCE", "```"]);
  });

  it("unwraps whole-message ````markdown wrappers while keeping balanced inner fences intact", () => {
    const wrapped = [
      "````markdown",
      "# Title",
      "```ts",
      "const a = 1;",
      "```",
      "````",
    ].join("\n");
    expect(unwrapMarkdownFence(wrapped)).toBe("# Title\n```ts\nconst a = 1;\n```");
  });
});

describe("3. wide Unicode / CJK / ZWJ emoji table alignment", () => {
  it("measures terminal display widths accurately for CJK, ZWJ emoji, combining marks, and ANSI", () => {
    expect(terminalDisplayWidth("hello")).toBe(5);
    expect(terminalDisplayWidth("日本語")).toBe(6);
    expect(terminalDisplayWidth("中文数据表格")).toBe(12);
    expect(terminalDisplayWidth("🚀")).toBe(2);
    // As many as Ink lays out and as the Linux console draws, which shows its four parts; most terminals need two of them.
    expect(terminalDisplayWidth("👨‍👩‍👧‍👦")).toBe(8);
    expect(terminalDisplayWidth("e\u0301")).toBe(1);
    expect(terminalDisplayWidth("\x1b[31mhi\x1b[0m")).toBe(2);
  });

  it("aligns every row and divider to identical display width for CJK and ZWJ emoji cells", () => {
    const lines = [
      "| Module | 语言 / Status | Emoji | Latency |",
      "| :--- | :---: | :---: | ---: |",
      "| `tui-renderer` | 日本語テスト ✅ | 🚀👨‍👩‍👧‍👦 | 12.4ms |",
      "| `session-v2` | 中文数据表格 | ⚠️🔥 | 3.1ms |",
      "| `mcp-bridge` | 한국어테스트 | 🛠️✨ | 1.8ms |",
    ];
    const table = parseTableAt(lines, 0);
    expect(table).not.toBeNull();
    const layout = renderTableLines(table!, 120);
    expect(layout.strategy).toBe("natural");
    const rowWidths = layout.lines.map((ln) =>
      terminalDisplayWidth(ln.segments.map((s) => s.kind === "border" ? s.text : s.text.replace(/`([^`]+)`/g, "$1")).join(""))
    );
    const expected = rowWidths[0]!;
    for (const w of rowWidths) {
      expect(w).toBe(expected);
      expect(w).toBeLessThanOrEqual(120);
    }
  });

  it("wraps wide CJK tokens inside column budgets without splitting grapheme clusters", () => {
    const wrapped = wrapCellText("日本語テストデータ", 6);
    for (const row of wrapped) {
      expect(terminalDisplayWidth(row)).toBeLessThanOrEqual(6);
    }
    expect(wrapped.join("")).toBe("日本語テストデータ");
  });
});

describe("4. cross-turn Ctrl-C reset in ChatApp", () => {
  it("does not exit on the first Ctrl-C of a new turn within 2s of a prior clean Ctrl-C interrupt", async () => {
    let handlers: TuiEventHandlers | undefined;
    let interrupts = 0;
    let stops = 0;
    const controller: ChatTuiController = {
      start: async (h) => { handlers = h; },
      submit: () => {
        handlers?.onStatus({ busy: true, statusLabel: "thinking" });
      },
      interrupt: () => {
        interrupts += 1;
        handlers?.onStatus({ busy: false, statusLabel: "ready" });
      },
      resolveApproval: () => undefined,
      selectModel: () => undefined,
      stop: () => { stops += 1; },
    };

    const inst = render(<ChatApp controller={controller} initialStatus={BASE_STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(inst.lastFrame() ?? "").toContain("Ask anything"));

    // Turn 1: busy -> Ctrl-C interrupts cleanly and settles busy=false
    handlers!.onStatus({ busy: true, statusLabel: "thinking" });
    await vi.waitFor(() => expect(inst.lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    inst.stdin.write("\x03");
    await vi.waitFor(() => expect(interrupts).toBe(1));
    await vi.waitFor(() => expect(inst.lastFrame() ?? "").not.toMatch(EMPTY_WHILE_IT_WORKS));
    expect(stops).toBe(0);

    // Turn 2 (immediately, well within IDLE_CTRL_C_EXIT_WINDOW_MS): busy -> Ctrl-C must interrupt, NOT exit!
    handlers!.onStatus({ busy: true, statusLabel: "thinking" });
    await vi.waitFor(() => expect(inst.lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    inst.stdin.write("\x03");
    await vi.waitFor(() => expect(interrupts).toBe(2));
    expect(stops).toBe(0);
    expect(inst.lastFrame() ?? "").not.toContain("Saved. ");
  });
});

describe("5. post-stream phantom thinking shimmer prevention", () => {
  it("clears thinking state when the final assistant message settles into the transcript", () => {
    let state = initialTuiState({ ...BASE_STATUS, busy: true });
    state = applyTuiEvent(state, { type: "thinking", thinking: { text: "", streaming: true } });
    state = applyTuiEvent(state, { type: "streamDelta", text: "Final answer" });
    state = applyTuiEvent(state, {
      type: "message",
      message: { id: "a-final", role: "assistant", text: "Final answer" }
    });
    expect(state.streaming).toBe("");
    expect(state.thinking).toBeUndefined();
  });
});

describe("6. post-/fork live session record routing", () => {
  it("writes execution attestations to the active forked record instead of bumping the pre-fork record", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-w9-fork-"));
    try {
      const store = new ChatSessionStoreV2(path.join(dir, "chat-sessions.json"), { notify: () => undefined });
      const agent = { id: "chat", name: "chat", model: "echo", instructions: "" };
      const orig = await store.create({
        agent,
        input: { input: "", sessionId: "orig-session", workspaceId: "proj-1" },
        metadata: { chatSessionId: "orig-session", projectId: "proj-1" }
      });
      bindLiveChatSession(store, { sessionId: "orig-session", recordId: orig.id });
      const origBefore = (await store.get(orig.id))!.updatedAt;

      const fork = await createForkedSession(store, agent, "orig-session", "proj-1", [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" }
      ], "forked-session");
      expect(fork.ok).toBe(true);
      switchLiveChatSession(store, { sessionId: fork.sessionId, recordId: fork.durableRunId! });

      await new Promise((r) => setTimeout(r, 15));
      const targetRecordId = resolveLiveChatSessionRecordId(store, orig.id);
      expect(targetRecordId).toBe(fork.durableRunId);

      const attestation = createNonCanonicalOmegaExecutionCompositionAttestation({
        executionId: "exec-w9-fork-1",
        surface: {
          surfaceName: "cli-tui",
          presentationMode: "cli-tui/v1",
          transportMode: "cli-tui/v1"
        },
        bypass: {
          kind: "direct-runtime",
          reason: "Post-fork live-session routing regression check."
        }
      });
      const persisted = await persistChatExecutionCompositionAttestation(store, targetRecordId, attestation);
      expect(persisted).toBe(true);

      const origAfter = (await store.get(orig.id))!.updatedAt;
      const forkAfter = (await store.get(fork.durableRunId!))!.updatedAt;
      expect(origAfter).toBe(origBefore);
      expect(Date.parse(forkAfter)).toBeGreaterThanOrEqual(Date.parse(origAfter));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
