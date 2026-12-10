/**
 * THROWAWAY colored render dump — like _uxdump but KEEPS the ANSI (run with FORCE_COLOR=3) so the real
 * aurora palette can be converted to an image and actually SEEN. Delete after use.
 */
import { describe, it } from "vitest";
import { render } from "ink-testing-library";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { ChatApp } from "./App.js";
import { foldSocietyEvent } from "../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyTree } from "../../society/contract.js";
import type { ChatTuiController, TuiStatus, TuiEventHandlers } from "./types.js";

const OUT = process.env.OMEGA_COLOR_DUMP ?? join(tmpdir(), "omega-color-dump.txt");
const chunks: string[] = [];
function dump(label: string, frame: string | undefined): void {
  chunks.push(`@@LABEL ${label}\n${frame ?? ""}\n`);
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
const DIFF = "diff --git a/api.ts b/api.ts\nindex 1234567..89abcde 100644\n--- a/api.ts\n+++ b/api.ts\n@@ -10,6 +10,9 @@ export async function fetchJson(url: string) {\n-  const res = await fetch(url);\n-  return res.json();\n+  return withRetry(async () => {\n+    const res = await fetch(url);\n+    return res.json();\n+  }, { tries: 3 });";

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

describe("COLOR DUMP", () => {
  it("renders colored states", async () => {
    const W = 92;
    dump("idle", render(<ChatApp controller={ctl((h) => h.onStatus(STATUS))} initialStatus={STATUS} columns={W} />).lastFrame());
    {
      const c = ctl((h) => {
        h.onStatus(STATUS);
        h.onMessage({ id: "u1", role: "user", text: "Add a retry wrapper around the fetch call in api.ts" });
        h.onMessage({ id: "a1", role: "assistant", text: "I'll add a retry wrapper with exponential backoff:\n\n1. Wrap `fetchJson` in a `withRetry` helper\n2. Only retry on **5xx** / network errors" });
        h.onTool({ id: "t1", name: "file_write", state: "ok", detail: "api.ts", elapsedMs: 1840, output: DIFF });
        h.onTool({ id: "t2", name: "terminal_exec", state: "ok", detail: "npm test", elapsedMs: 4200, output: "PASS  api.test.ts\n  ✓ retries on 500" });
        h.onMessage({ id: "a2", role: "assistant", text: "Done. `fetchJson` now retries on 5xx/network errors. Tests pass." });
      });
      dump("conversation", render(<ChatApp controller={c} initialStatus={STATUS} columns={W} />).lastFrame());
    }
    {
      // A stamped MID-RUN so the in-app society shows the new live timings + the running frontier.
      const t0 = Date.now() - 72_000;
      const socRun = [
        { kind: "plan", nodeId: "root", title: "research the market for AI dev tools", at: t0 },
        { kind: "plan", nodeId: "research", parentId: "root", title: "research team", at: t0 + 4_000 },
        { kind: "plan", nodeId: "synth", parentId: "root", title: "synthesis team", at: t0 + 4_000 },
        { kind: "agent.start", nodeId: "research", agentId: "scout", label: "web-scout", task: "find vendors", at: t0 + 30_000 },
        { kind: "agent.delta", nodeId: "research", agentId: "scout", text: "scanning pricing pages for 6 vendors" },
        { kind: "agent.start", nodeId: "research", agentId: "reader", label: "doc-reader", task: "read docs", at: t0 + 41_000 },
        { kind: "agent.delta", nodeId: "research", agentId: "reader", text: "summarizing the LangChain changelog" },
        { kind: "agent.start", nodeId: "synth", agentId: "writer", label: "writer", task: "draft", at: t0 + 47_000 },
        { kind: "agent.end", nodeId: "synth", agentId: "writer", ok: true, summary: "drafted 3 of 5 sections", at: t0 + 65_000 },
      ];
      let tree: SocietyTree = EMPTY_SOCIETY_TREE;
      for (const ev of socRun) { tree = foldSocietyEvent(tree, ev as never); }
      const c = ctl((h) => {
        h.onStatus({ ...STATUS, busy: true, statusLabel: "society: working" });
        h.onMessage({ id: "u3", role: "user", text: "Research the market for AI dev tools" });
        h.onSocietyTree?.(tree);
      });
      dump("society", render(<ChatApp controller={c} initialStatus={{ ...STATUS, busy: true }} columns={W} />).lastFrame());
    }
    {
      // R3 — FULL-SCREEN app mode: fixed height, bounded transcript w/ scroll, pinned composer + status.
      const c = ctl((h) => {
        h.onStatus(STATUS);
        for (let i = 1; i <= 6; i++) {
          h.onMessage({ id: `u${i}`, role: "user", text: `Earlier question number ${i} that scrolled off the top` });
          h.onMessage({ id: `e${i}`, role: "assistant", text: `Earlier answer ${i}.` });
        }
        h.onMessage({ id: "u1", role: "user", text: "Add a retry wrapper around the fetch call in api.ts" });
        h.onMessage({ id: "a1", role: "assistant", text: "I'll add a retry wrapper with exponential backoff." });
        h.onTool({ id: "t1", name: "file_write", state: "ok", detail: "api.ts", elapsedMs: 1840, output: DIFF });
        h.onMessage({ id: "a2", role: "assistant", text: "Done. `fetchJson` now retries on 5xx/network errors." });
      });
      const el = <ChatApp controller={c} initialStatus={STATUS} columns={W} rows={34} fullscreen />;
      const r = render(el);
      await tick(); r.rerender(el); // direct (non-Static) render needs the effect-flush before lastFrame
      dump("fullscreen", r.lastFrame());
    }
    try { writeFileSync(OUT, chunks.join("\n")); } catch { /* best-effort */ }
  });
});
