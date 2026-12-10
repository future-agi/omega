/**
 * THROWAWAY UX render dump — renders the assembled App + key components in many states,
 * strips ANSI, and writes labeled frames to the scratchpad so a human/agent can SEE the UI.
 * Delete after use. (Handover §3.2 "make images" workflow.)
 */
import { describe, it } from "vitest";
import { render } from "ink-testing-library";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { ChatApp } from "./App.js";
import { StatusBar } from "./components/StatusBar.js";
import { Composer } from "./components/Composer.js";
import { ModelPicker } from "./components/ModelPicker.js";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { defaultTuiTheme as T } from "./theme.js";
import { foldSocietyEvent } from "../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyTree } from "../../society/contract.js";
import { SAMPLE_SOCIETY_RUN } from "../../society/fixture.js";
import type { ChatTuiController, TuiStatus, TuiEventHandlers } from "./types.js";

const strip = (s: string | undefined): string => (s ?? "").replace(/\x1b\[[0-9;]*m/g, "");
// Portable output path: env override → otherwise the OS temp dir (always writable, so the suite never fails on
// another machine/CI). Read it via `OMEGA_UX_DUMP` or just `cat $TMPDIR/omega-ux-dump.txt` after `vitest run`.
const OUT = process.env.OMEGA_UX_DUMP ?? join(tmpdir(), "omega-ux-dump.txt");
const chunks: string[] = [];
function dump(label: string, frame: string | undefined): void {
  // Add a right-edge ruler so column alignment is visible.
  chunks.push(`\n${"═".repeat(78)}\n▶ ${label}\n${"─".repeat(78)}\n${strip(frame)}\n`);
}

const STATUS: TuiStatus = {
  model: "claude-opus-4-8", branch: "main", sandbox: true, turn: 0,
  inputTokens: 18240, outputTokens: 3120, costUsd: 0.0934, costPriced: true,
  bgTasks: 0, busy: false, statusLabel: "ready", mode: "default", effort: "medium",
  contextUsed: 42000, contextMax: 200000
};

function ctl(emit: (h: TuiEventHandlers) => void): ChatTuiController {
  return { start(h: TuiEventHandlers) { emit(h); }, submit() {}, interrupt() {}, resolveApproval() {}, stop() {} } as unknown as ChatTuiController;
}

const DIFF = "diff --git a/api.ts b/api.ts\nindex 1234567..89abcde 100644\n--- a/api.ts\n+++ b/api.ts\n@@ -10,6 +10,12 @@ export async function fetchJson(url: string) {\n-  const res = await fetch(url);\n-  return res.json();\n+  return withRetry(async () => {\n+    const res = await fetch(url);\n+    if (res.status >= 500) throw new Error(`server ${res.status}`);\n+    return res.json();\n+  }, { tries: 3, baseMs: 200 });\n+}";

describe("UX DUMP", () => {
  it("renders states", () => {
    const W = 100;

    // 1. Idle empty
    dump("1. IDLE — first launch", render(<ChatApp controller={ctl((h) => h.onStatus(STATUS))} initialStatus={STATUS} columns={W} />).lastFrame());

    // 2. Settled conversation, correct order: user → assistant(plan) → tool card → assistant(done)
    {
      const c = ctl((h) => {
        h.onStatus(STATUS);
        h.onMessage({ id: "u1", role: "user", text: "Add a retry wrapper around the fetch call in api.ts" });
        h.onMessage({ id: "a1", role: "assistant", text: "I'll add a retry wrapper with exponential backoff:\n\n1. Wrap `fetchJson` in a `withRetry` helper\n2. Back off 200/400/800ms\n3. Only retry on 5xx / network errors" });
        h.onTool({ id: "t1", name: "file_write", state: "ok", detail: "api.ts", elapsedMs: 1840, output: DIFF });
        h.onTool({ id: "t2", name: "terminal_exec", state: "ok", detail: "npm test -- api.test.ts", elapsedMs: 4200, output: "PASS  api.test.ts\n  ✓ retries on 500 (12ms)\n  ✓ gives up after 3 tries (8ms)\n\nTest Suites: 1 passed, 1 total\nTests: 2 passed, 2 total" });
        h.onMessage({ id: "a2", role: "assistant", text: "Done. `fetchJson` now retries up to 3 times on 5xx/network errors with exponential backoff. Tests pass." });
      });
      dump("2. CONVERSATION — user → assistant → diff card → test card → assistant", render(<ChatApp controller={c} initialStatus={STATUS} columns={W} />).lastFrame());
    }

    // 3. Streaming in-flight: thinking + running tool + partial answer
    {
      const c = ctl((h) => {
        h.onStatus({ ...STATUS, busy: true, statusLabel: "thinking" });
        h.onMessage({ id: "u2", role: "user", text: "What does the auth middleware do?" });
        h.onThinking({ text: "The request path goes through several middlewares.\nLet me find the auth one and read it.\nIt likely validates a bearer token.", streaming: true });
        h.onTool({ id: "t3", name: "file_search", state: "running", detail: "auth middleware" });
        h.onStreamDelta("The auth middleware validates the bearer token on every request.\nIt rejects with 401 when ");
      });
      dump("3. STREAMING — thinking + running tool + partial line", render(<ChatApp controller={c} initialStatus={{ ...STATUS, busy: true }} columns={W} />).lastFrame());
    }

    // 4. Society board mid-run
    {
      let tree: SocietyTree = EMPTY_SOCIETY_TREE;
      for (const ev of SAMPLE_SOCIETY_RUN) { if (ev.kind !== "final") tree = foldSocietyEvent(tree, ev); }
      const c = ctl((h) => {
        h.onStatus({ ...STATUS, busy: true, statusLabel: "society: working" });
        h.onMessage({ id: "u3", role: "user", text: "Research the market for AI dev tools" });
        h.onSocietyTree?.(tree);
      });
      dump("4. SOCIETY — live board + decomposition mid-run", render(<ChatApp controller={c} initialStatus={{ ...STATUS, busy: true }} columns={W} />).lastFrame());
    }

    // 5. Slash menu open (Composer with "/" typed)
    {
      const entries = [
        { name: "/model", summary: "switch model / provider" },
        { name: "/mode", summary: "permission mode (default/auto-edit/plan)" },
        { name: "/diff", summary: "show working-tree diff" },
        { name: "/undo", summary: "undo last file changes" },
        { name: "/society-mode", summary: "toggle the multi-agent society" },
        { name: "/sessions", summary: "resume a past session" },
        { name: "/schedule", summary: "schedule a task" },
        { name: "/mcp", summary: "manage MCP servers" },
      ];
      dump("5. COMPOSER — slash menu open ('/')", render(<Composer theme={T} value="/" onChange={() => {}} onSubmit={() => {}} history={[]} busy={false} commands={entries.map(e => e.name)} commandEntries={entries} columns={W} placeholder="type a task, or /help" />).lastFrame());
    }

    // 6. Command palette
    dump("6. COMMAND PALETTE (Ctrl-P)", render(<CommandPalette theme={T} commands={[
      { name: "/model", summary: "switch model / provider" },
      { name: "/compact", summary: "summarize context to free tokens" },
      { name: "/diff", summary: "show working-tree diff" },
      { name: "/review", summary: "review the current diff" },
    ] as never} onSelect={() => {}} onCancel={() => {}} />).lastFrame());

    // 7. Model picker
    dump("7. MODEL PICKER", render(<ModelPicker theme={T} options={[
      { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
      { vendor: "google", label: "Google (Gemini)", defaultModel: "gemini-2.5-flash", configured: false, via: "none" },
    ]} currentVendor="anthropic" currentModel="claude-opus-4-8" onSelect={() => {}} onSelectModel={() => {}} onCancel={() => {}} />).lastFrame());

    // 8. Approval overlay
    dump("8. APPROVAL OVERLAY", render(<ApprovalOverlay theme={T} columns={W} request={{ id: "ap1", command: "rm -rf build/ && npm run build", risk: "high", factor: "destructive shell" }} onDecide={() => {}} />).lastFrame());

    // 9. StatusBar widths
    dump("9a. StatusBar @120", render(<StatusBar theme={T} status={STATUS} columns={120} />).lastFrame());
    dump("9b. StatusBar @80", render(<StatusBar theme={T} status={STATUS} columns={80} />).lastFrame());
    dump("9c. StatusBar @60 busy + full-access", render(<StatusBar theme={T} status={{ ...STATUS, busy: true, mode: "full-access", statusLabel: "running terminal_exec" }} columns={60} />).lastFrame());

    try { writeFileSync(OUT, chunks.join("\n")); } catch { /* best-effort dev dump — never fail the suite */ }
  });
});
