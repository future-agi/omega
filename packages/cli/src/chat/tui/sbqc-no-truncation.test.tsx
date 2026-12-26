/**
 * sandbox QC: verify that the sandbox screens render with zero clipped text at 80x24 and 100x40,
 * no lone horizontal rule wraps onto its own line, and the core journey walk matches the real trust-card default.
 * No model, provider, or network call is made.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloneElement } from "react";
import { Box, renderToString } from "ink";
import { Terminal } from "@xterm/headless";
import type { JsonObject, ToolResult } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { MessageLine } from "./components/MessageLine.js";
import { ReceiptBlock } from "./components/ReceiptBlock.js";
import { StatusBar } from "./components/StatusBar.js";
import { Transcript } from "./components/Transcript.js";
import { receiptHangingIndent } from "./receipt-layout.js";
import { plainTuiTheme } from "./theme.js";
import { previewToolResult } from "./tool-output-preview.js";
import { deriveToolResultState } from "./tool-result-status.js";
import { summarizeToolResult } from "./tool-result-summary.js";
import { formatWorkedSeparator } from "./turn-summary.js";
import type { TuiMessage, TuiStatus } from "./types.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { orchestrationNetworkNotRunText } from "../orchestration-script-network-refusal.js";
import {
  ORCHESTRATION_NETWORK_DISABLED_MESSAGE,
  orchestrationScriptInspectPointer,
} from "../orchestration-script-outcome.js";
import { chatStyle, sectionRule } from "../theme.js";

const ESC = "\u001b";
const plain = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");
const squashSpaces = (text: string): string => text.replace(/\s+/gu, " ").trim();

const SIZES = [
  { columns: 80, rows: 24 },
  { columns: 100, rows: 40 },
] as const;

const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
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

const tracked = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  tracked.cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The text rows under the head of a tool card, one per terminal line, without their two blanks. */
function cardInnerRows(frame: string): string[] {
  return frame
    .split("\n")
    .filter((line) => line.startsWith("  "))
    .map((line) => line.slice(2).trimEnd());
}

/** Replay the rendered bytes through a headless terminal of the same size to prove zero terminal soft-wraps. */
async function hasTerminalSoftWrap(frame: string, columns: number, rows: number): Promise<boolean> {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write(frame.replace(/\n/gu, "\r\n"), resolve));
    return Array.from(
      { length: terminal.buffer.active.length },
      (_, index) => terminal.buffer.active.getLine(index)?.isWrapped === true,
    ).some(Boolean);
  } finally {
    terminal.dispose();
  }
}

describe("sandbox QC 1: the folder question says its keys whole, once, at every size", () => {
  it.each([...SIZES, { columns: 61, rows: 30 }, { columns: 60, rows: 24 }, { columns: 40, rows: 20 }])(
    "ChatApp folder question at $columns x $rows",
    async ({ columns, rows }) => {
      const ws = mkdtempSync(path.join(tmpdir(), "omega-sbqc-footer-"));
      scratch.push(ws);
      const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
      const controller = {
        ...createMockTuiController({ schedule: () => {} }),
        applyDirectoryTrust: () => [] as readonly string[],
      };
      const tree = (
        <ChatApp
          controller={controller}
          initialStatus={STATUS}
          columns={columns}
          rows={rows}
          trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
          workspaceRoot={ws}
          env={env}
        />
      );
      const view = tracked.render(tree);
      Object.defineProperties(view.stdout, {
        columns: { value: columns, configurable: true },
        rows: { value: rows, configurable: true },
      });
      view.rerender(cloneElement(tree));

      await vi.waitFor(() => expect(plain(view.lastFrame() ?? "")).toMatch(/❯ Yes/u));
      const frame = plain(view.lastFrame() ?? "");
      expect(frame).toMatch(/do you trust the folder/i);
      for (const line of frame.split("\n")) expect([...line].length).toBeLessThanOrEqual(columns);
      expect(frame.split("Enter chooses · Esc back")).toHaveLength(2);
      expect(frame).toMatch(/❯ Yes/u);
      expect(frame).toContain("Not now, ask me before every step");
      expect(frame).not.toMatch(/\becho\b/u);
    },
  );
});

describe("sandbox QC 2 & 3: refused tool rows keep the full refusal code and next-action sentence at 80x24 and 100x40", () => {
  function gateRefusalMessage(
    code: string,
    messageText: string,
  ): {
    readonly message: TuiMessage;
    readonly expectedHeadline: string;
    readonly expectedBody: string;
  } {
    const reason = `${code}: ${messageText}`;
    const result: ToolResult = {
      id: `call-${code}`,
      name: "run_orchestration_script",
      ok: false,
      error: reason,
      content: { approval: "rejected", reason },
    };
    const summary = summarizeToolResult(result.name, result.content, false);
    const preview = previewToolResult(result, summary);
    const message: TuiMessage = {
      id: `row-${code}`,
      role: "tool",
      text: "",
      tool: {
        name: result.name,
        state: deriveToolResultState(result),
        ...(summary !== undefined ? { detail: summary, summary } : {}),
        output: preview.output,
        elapsedMs: 40,
      },
    };
    return {
      message,
      expectedHeadline: `Run Orchestration Script was refused and did not run. [${code}]`,
      expectedBody: messageText,
    };
  }

  const networkNotRun = orchestrationNetworkNotRunText('return fetch("https://example.com");');

  for (const { columns, rows } of SIZES) {
    for (const staticTranscript of [false, true]) {
      it(`network_disabled gate refusal at ${columns}x${rows} (${staticTranscript ? "Transcript" : "MessageLine"}): full code and whole next-action sentence, zero ellipsis`, async () => {
        expect(networkNotRun).toBeDefined();
        const { message, expectedHeadline, expectedBody } = gateRefusalMessage(
          "network_disabled",
          networkNotRun!,
        );
        const frame = plain(
          renderToString(
            <Box flexDirection="column">
              {staticTranscript ? (
                <Transcript theme={plainTuiTheme} messages={[message]} columns={columns} />
              ) : (
                <MessageLine theme={plainTuiTheme} message={message} columns={columns} />
              )}
            </Box>,
            { columns },
          ),
        );
        const lines = frame.split("\n").filter((line) => line.length > 0);
        expect(lines.length).toBeLessThanOrEqual(rows);
        for (const line of lines) expect([...line].length).toBeLessThanOrEqual(columns);
        expect(frame).not.toContain("…");

        expect(frame).not.toMatch(/[╭╮╰╯│]/u);

        const inner = cardInnerRows(frame);
        // The full refusal code stays unbroken on one row (not clipped to `[network_disab…`).
        expect(inner.some((row) => row.includes("[network_disabled]"))).toBe(true);
        const cardText = squashSpaces(inner.join(" "));
        expect(cardText).toContain(expectedHeadline);
        expect(cardText).toContain(expectedBody);
        expect(cardText).toContain("Edit it or ask for a version without network.");
        expect(await hasTerminalSoftWrap(frame, columns, rows)).toBe(false);
      });
    }
  }

  it("longer gate refusal code (script_display_redaction) stays whole at 80x24 without ellipsis", async () => {
    const detail = "This script contains a redacted secret value and cannot be approved here.";
    const { message, expectedHeadline } = gateRefusalMessage("script_display_redaction", detail);
    const frame = plain(
      renderToString(<MessageLine theme={plainTuiTheme} message={message} columns={80} />, {
        columns: 80,
      }),
    );
    const lines = frame.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeLessThanOrEqual(24);
    for (const line of lines) expect([...line].length).toBeLessThanOrEqual(80);
    expect(frame).not.toContain("…");
    const inner = cardInnerRows(frame);
    expect(inner.some((row) => row.includes("[script_display_redaction]"))).toBe(true);
    const cardText = squashSpaces(inner.join(" "));
    expect(cardText).toContain(expectedHeadline);
    expect(cardText).toContain(detail);
    expect(await hasTerminalSoftWrap(frame, 80, 24)).toBe(false);
  });

  it.each(SIZES)(
    "run-time network_disabled outcome in live failed state at $columns x $rows keeps full code and advice without ellipsis",
    async ({ columns, rows }) => {
      const runId = "osr-aaaabbbbccccdddd";
      const content: JsonObject = {
        ok: false,
        status: "failed",
        reason: "network_disabled",
        runId,
        error: "Network access is disabled for scripts (fetch).",
      };
      const result: ToolResult = {
        id: "call-rt-net",
        name: "run_orchestration_script",
        ok: true,
        content,
      };
      const summary = summarizeToolResult(result.name, result.content, true);
      const preview = previewToolResult(result, summary);
      const state = deriveToolResultState(result);
      expect(state).toBe("failed");

      const message: TuiMessage = {
        id: "row-rt-net",
        role: "tool",
        text: "",
        tool: {
          name: result.name,
          state,
          ...(summary !== undefined ? { detail: summary, summary } : {}),
          ...(preview.output.length > 0 ? { output: preview.output } : {}),
          ...(preview.raw !== undefined ? { raw: preview.raw } : {}),
          elapsedMs: 120,
        },
      };
      const frame = plain(
        renderToString(<MessageLine theme={plainTuiTheme} message={message} columns={columns} />, {
          columns,
        }),
      );
      const lines = frame.split("\n").filter((line) => line.length > 0);
      expect(lines.length).toBeLessThanOrEqual(rows);
      for (const line of lines) expect([...line].length).toBeLessThanOrEqual(columns);
      expect(frame).not.toContain("…");
      const cardText = squashSpaces(cardInnerRows(frame).join(" "));
      expect(cardText).toContain(`failed · network_disabled · Inspect: /scripts inspect ${runId}`);
      expect(cardText).toContain("Ran and was stopped: network is off.");
      expect(cardText).toContain(ORCHESTRATION_NETWORK_DISABLED_MESSAGE);
      expect(await hasTerminalSoftWrap(frame, columns, rows)).toBe(false);
    },
  );
});

describe("sandbox QC 4: no lone ─ wraps at 100 columns or 80 columns and rule lines size to terminal width", () => {
  const RUN_ID = "osr-aaaabbbbccccdddd";

  for (const { columns, rows } of SIZES) {
    for (const tools of [1, 2]) {
      it(`worked separator with script inspect pointer (${tools} tool${tools === 1 ? "" : "s"}) at ${columns}x${rows} wraps with no lone ─ and keeps the full text`, async () => {
        const worked = formatWorkedSeparator({
          elapsedMs: 25_000,
          tools,
          agents: 0,
          inspectPointer: orchestrationScriptInspectPointer(RUN_ID),
        });
        expect(worked).toBeDefined();
        const frame = plain(
          renderToString(
            <Transcript
              theme={plainTuiTheme}
              columns={columns}
              messages={[{ id: "worked", role: "system", text: worked! }]}
            />,
            { columns },
          ),
        );
        const lines = frame.split("\n").filter((line) => line.trim().length > 0);
        expect(lines.length).toBeLessThanOrEqual(rows);
        for (const line of lines) {
          expect([...line].length).toBeLessThanOrEqual(columns);
          expect(
            /^─+$/u.test(line.trim()),
            `lone rule glyph line at ${columns} cols: ${JSON.stringify(line)}`,
          ).toBe(false);
        }
        expect(frame).not.toContain("…");
        expect(squashSpaces(lines.join(" "))).toBe(worked);
        expect(await hasTerminalSoftWrap(frame, columns, rows)).toBe(false);
      });
    }

    it(`pure horizontal rules and sectionRule headers size to ${columns} columns on one line without wrapping lone ─`, async () => {
      const pureRule = "─".repeat(columns + 10);
      const pureFrame = plain(
        renderToString(<ReceiptBlock theme={plainTuiTheme} text={pureRule} columns={columns} />, {
          columns,
        }),
      );
      const pureLines = pureFrame.split("\n").filter((line) => line.trim().length > 0);
      expect(pureLines).toHaveLength(1);
      expect([...pureLines[0]!].length).toBe(columns);
      expect(pureFrame).not.toContain("…");
      expect(await hasTerminalSoftWrap(pureFrame, columns, rows)).toBe(false);

      const labeled = `  ${sectionRule("memory · workspace", columns, chatStyle(false))}`;
      const labeledFrame = plain(
        renderToString(<ReceiptBlock theme={plainTuiTheme} text={labeled} columns={columns} />, {
          columns,
        }),
      );
      const labeledLines = labeledFrame.split("\n").filter((line) => line.trim().length > 0);
      expect(labeledLines).toHaveLength(1);
      expect([...labeledLines[0]!].length).toBe(columns);
      expect(labeledLines[0]).toContain("── memory · workspace ");
      expect(labeledFrame).not.toContain("…");
      expect(await hasTerminalSoftWrap(labeledFrame, columns, rows)).toBe(false);
    });
  }

  it("framed-rule indent handles worked lines without suppressing dotted inline labels", () => {
    const worked = formatWorkedSeparator({
      elapsedMs: 25_000,
      tools: 1,
      agents: 0,
      inspectPointer: orchestrationScriptInspectPointer(RUN_ID),
    });
    expect(worked).toBeDefined();
    expect(receiptHangingIndent(worked!, 78)).toBe(2);
    expect(
      receiptHangingIndent(
        "  section · label: value that wraps past the edge of the terminal width",
        78,
      ),
    ).toBe(19);
  });
});

describe("sandbox QC 5: core journey README, walk.sh, and pty-walk match the trust card, which opens on Yes", () => {
  const coreJourneyDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../../../examples/journeys/core",
  );

  it("examples/journeys/core/README.md documents Enter = trust, ↓ then Enter = reduced, and a concrete step-4 recovery", () => {
    const readme = readFileSync(path.join(coreJourneyDir, "README.md"), "utf8");
    expect(readme).not.toContain("run reduced");
    expect(readme).toContain("opens on **Yes**");
    expect(readme).toMatch(/Press Enter to trust/u);
    expect(readme).toMatch(/↓ then Enter[^.\n]*reduced/iu);
    const step4 = readme.split("### 4. ")[1]?.split("### 5. ")[0] ?? "";
    const ifItFails = step4.split("\n").find((line) => line.startsWith("- **If it fails:**")) ?? "";
    expect(ifItFails).toContain("omega permissions trust-directory status");
    expect(ifItFails).toContain("/trust");
    expect(ifItFails).toContain("omega chat --backend gateway");
    expect(ifItFails).toContain("move to the answer you want with ↑/↓, then press Enter");
    expect(ifItFails).toContain("`/trust reset` forgets a saved trust");
  });

  it("examples/journeys/core/walk.sh says Enter trusts it, also next time", () => {
    const walk = readFileSync(path.join(coreJourneyDir, "walk.sh"), "utf8");
    expect(walk).toContain('"Enter trusts it, also next time"');
  });

  it("examples/journeys/core/pty-walk.mjs sends Enter for accept and ↓ then Enter for reduced", () => {
    const script = readFileSync(path.join(coreJourneyDir, "pty-walk.mjs"), "utf8");
    expect(script).toMatch(
      /choice === "accept"\s*\?\s*\[\["send",\s*"\\r"\]\]\s*:\s*\[\["send",\s*"\\u001b\[B"\],\s*(?:\[[^\]]*\],\s*)*\["send",\s*"\\r"\]\]/u,
    );
  });
});
