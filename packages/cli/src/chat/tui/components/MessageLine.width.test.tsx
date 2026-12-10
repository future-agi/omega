import { describe, expect, it } from "vitest";
import { Box, renderToString } from "ink";
import { Terminal } from "@xterm/headless";
import { MessageLine } from "./MessageLine.js";
import { Transcript } from "./Transcript.js";
import { plainTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";

// The nested tool's name/detail/output are the actual shape captured by the 100×40 organism PTY.
const nested: TuiMessage = {
  id: "elastic-find", role: "tool", text: "",
  tool: { name: "elastic:find_files", state: "failed",
    detail: "Inspect git status, release branches, and CI/CD workflow configurations to map outstanding deployment gates and release blockers.",
    output: "Tool find_files was not run — this turn had no tool call left to spend. [TUI-TOOL-003]",
    elapsedMs: 840 }
};
const normal: TuiMessage = {
  id: "normal-read", role: "tool", text: "",
  tool: { name: "file_read", state: "ok", detail: "package.json", output: "package bytes", elapsedMs: 50 }
};

describe("tool cards fit the actual transcript width", () => {
  for (const [columns, rows] of [[100, 40], [80, 30]] as const) {
    for (const staticTranscript of [false, true]) {
      it(`${columns}×${rows} ${staticTranscript ? "static transcript" : "message component"} keeps nested card borders and words intact`, async () => {
        const frame = renderToString(
          <Box flexDirection="column">
            {staticTranscript
              ? <Transcript theme={plainTuiTheme} messages={[normal, nested]} columns={columns} />
              : <><MessageLine theme={plainTuiTheme} message={normal} columns={columns} /><MessageLine theme={plainTuiTheme} message={nested} columns={columns} /></>}
          </Box>, { columns }
        );
        const lines = frame.split("\n").filter(line => line.length > 0);
        expect(Math.max(...lines.map(line => line.length))).toBeLessThanOrEqual(columns);
        const borders = lines.filter(line => /[╭╰]/u.test(line));
        expect(borders).toHaveLength(4);
        expect(borders.every(line => /^  [╭╰]─+[╮╯]$/u.test(line))).toBe(true);
        const inner = lines.filter(line => line.trimStart().startsWith("│"));
        expect(inner.every(line => line.endsWith("│"))).toBe(true);
        const withoutFrame = inner.map(line => line.replace(/^  │ ?| ?│$/gu, "").trim()).join(" ").replace(/\s+/gu, " ");
        expect(withoutFrame).toContain("✗ Team find");
        expect(withoutFrame).toContain(nested.tool!.detail);
        expect(withoutFrame).toContain("(0.8s)");
        expect(frame).toContain("package bytes");
        expect(frame.split("\n").length).toBeLessThan(rows);
        // Feed actual rendered bytes to the requested terminal geometry: no border or label may
        // acquire a second, terminal-created soft-wrap row (the observed live defect).
        const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true });
        try {
          await new Promise<void>(resolve => terminal.write(frame.replace(/\n/gu, "\r\n"), resolve));
          expect(Array.from({ length: terminal.buffer.active.length }, (_, index) =>
            terminal.buffer.active.getLine(index)!.isWrapped).some(Boolean)).toBe(false);
        } finally { terminal.dispose(); }
      });
    }
  }
  for (const columns of [100, 80]) {
    it(`preserves intentional logical JSON receipt lines through the ${columns}-column transcript`, () => {
      const receipt = JSON.stringify({ agents: Array.from({ length: 4 }, (_, index) => ({
        id: `researcher-${index}`, route: `/delegate researcher-${index} <task>`
      })) });
      const frame = renderToString(<Transcript theme={plainTuiTheme} columns={columns} messages={[
        { id: "receipt", role: "system", text: receipt }
      ]} />, { columns });
      // JSON receipts deliberately use terminal soft wrapping so copying rejoins the document.
      // The prose/card width repair must not impose hard newlines or truncate those logical rows.
      expect(frame.split("\n").find(line => line.includes('{"agents"'))?.trim()).toBe(receipt);
    });
    it(`keeps a settled paragraph and list tail within ${columns} columns without shortening the answer`, () => {
      const paragraph = "The current workspace is evaluated across three primary dimensions: Harness and Verification Spine, Organism Orchestration Lanes, and State/Connector Integrations.";
      const tail = "Run the local connector inventory command to authorize and activate priority development and messaging connectors registered in the connector catalog.";
      const frame = renderToString(<Transcript theme={plainTuiTheme} columns={columns} messages={[
        { id: "answer", role: "assistant", text: `${paragraph}\n\n---\n\n1. **Configure Key App Connectors**: ${tail}` }
      ]} />, { columns });
      expect(Math.max(...frame.split("\n").map(line => line.length))).toBeLessThanOrEqual(columns);
      const text = frame.replace(/\s+/gu, " ");
      expect(text).toContain(paragraph);
      expect(text).toContain(tail);
      expect(text).toContain("Configure Key App Connectors");
    });
  }
});
