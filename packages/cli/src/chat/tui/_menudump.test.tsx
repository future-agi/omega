/** THROWAWAY colored MENU dump (R4) — renders the overlays/pickers WITH ansi (FORCE_COLOR=3) to see + improve them. */
import { describe, it } from "vitest";
import { render } from "ink-testing-library";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { ModelPicker } from "./components/ModelPicker.js";
import { SlashMenu } from "./components/SlashMenu.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { SessionPicker } from "./components/SessionPicker.js";
import { ProcessPanel } from "./components/ProcessPanel.js";
import { AuthOverlay } from "./components/AuthOverlay.js";
import { ApiKeyOverlay } from "./components/ApiKeyOverlay.js";
import { defaultTuiTheme as T } from "./theme.js";
import { aggregateProcesses } from "../process-registry.js";

const OUT = process.env.OMEGA_MENU_DUMP ?? join(tmpdir(), "omega-menu-dump.txt");
const chunks: string[] = [];
const dump = (label: string, frame: string | undefined): void => { chunks.push(`@@LABEL ${label}\n${frame ?? ""}\n`); };

describe("MENU DUMP", () => {
  it("renders menus", () => {
    dump("model picker", render(<ModelPicker theme={T} options={[
      { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
      { vendor: "google", label: "Google (Gemini)", defaultModel: "gemini-2.5-flash", configured: false, via: "none" },
    ]} currentVendor="anthropic" currentModel="claude-opus-4-8" onSelect={() => {}} onSelectModel={() => {}} onLogin={() => {}} onCancel={() => {}} />).lastFrame());

    dump("slash menu", render(<SlashMenu theme={T} entries={[
      { name: "/model", summary: "switch model / provider", category: "core", categoryLabel: "Core", usage: "/model [model]", acceptsArgs: true },
      { name: "/diff", summary: "show working-tree diff", category: "workflow", categoryLabel: "Workflow and Code", usage: "/diff [--staged|--base <ref>]", acceptsArgs: true },
      { name: "/society-mode", summary: "toggle the multi-agent society", category: "workflow", categoryLabel: "Workflow and Code", usage: "/society-mode elastic|on|auto|off", acceptsArgs: true },
      { name: "/schedule", summary: "schedule a task", category: "workflow", categoryLabel: "Workflow and Code", usage: "/schedule in 5m <prompt> | list", acceptsArgs: true },
    ]} selected={0} columns={92} />).lastFrame());

    dump("command palette", render(<CommandPalette theme={T} commands={[
      { name: "/model", summary: "switch model / provider" },
      { name: "/compact", summary: "summarize context to free tokens" },
      { name: "/review", summary: "review the current diff" },
    ] as never} columns={92} onSelect={() => {}} onCancel={() => {}} />).lastFrame());

    dump("approval overlay", render(<ApprovalOverlay theme={T} columns={92} request={{ id: "a1", command: "rm -rf build/ && npm run build", risk: "high", factor: "destructive shell" }} onDecide={() => {}} />).lastFrame());

    dump("session picker", render(<SessionPicker theme={T} now={Date.parse("2026-06-26T00:00:00Z")} sessions={[
      { id: "a3f9c2d1e0", turns: 12, createdAt: "2026-06-25T10:00:00Z", current: true },
      { id: "7b1e04aa90", turns: 3, createdAt: "2026-06-24T09:00:00Z", current: false },
    ]} onResume={() => {}} onCancel={() => {}} />).lastFrame());

    dump("process panel", render(<ProcessPanel theme={T} processes={aggregateProcesses({
      backgroundTasks: [{ id: "bt1", label: "write integration tests", state: "running", detail: "code-worker" }, { id: "bt2", label: "refactor auth", state: "done" }],
      societyActive: true, societyLabel: "research the market", mcpServers: ["filesystem"],
    })} onCancel={() => {}} />).lastFrame());

    dump("auth overlay", render(<AuthOverlay theme={T} onChoose={() => {}} onCancel={() => {}} />).lastFrame());

    dump("api key overlay", render(<ApiKeyOverlay theme={T} onSubmit={() => {}} onCancel={() => {}} />).lastFrame());

    try { writeFileSync(OUT, chunks.join("\n")); } catch { /* best-effort */ }
  });
});
