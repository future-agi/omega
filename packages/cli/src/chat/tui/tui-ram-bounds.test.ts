import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type DurableRunRecord, InMemoryDurableRunStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createRedactionMemo, stringifyRedacted } from "../../connect/known-secret-values.js";
import { CardFacts } from "../card-facts.js";
import { KEPT_MAX_BYTES, KEPT_STACK_MAX_BYTES, recordSavedFile } from "../edit-history-recorder.js";
import { RecordParts } from "../kept-record.js";
import { ModelCallAccount } from "../model-call-account.js";
import { forgetPrinted, keepPrinted, takeHeard, takePrinted } from "../printed-output.js";
import { ChatLines } from "../request-lines.js";
import { SwarmLiveBus } from "../swarm-live-bus.js";
import type { ChatEditDelta } from "../turn-undo.js";
import { ChatFiles } from "./file-changes.js";
import { ChatScroll } from "./fullscreen-scroll.js";
import { summarizeDiff } from "./markdown-format.js";
import {
  applyTuiEvent,
  initialTuiState,
  MAX_SETTLED_TOOL_CARD_CHARS,
  RECENT_FULL_SETTLED_TOOL_CARDS,
} from "./state.js";
import { createStepMemory, KEPT_OUTPUT_CHARS, type StepRow } from "./step-source.js";
import {
  persistToolOutputArtifact,
  readToolOutputFile,
  restoreToolOutputArtifacts,
  saveWaitingToolOutputs,
  type StoredToolOutputArtifact,
  TOOL_OUTPUT_DIRECTORY,
  writeToolOutputFile,
} from "./tool-output-artifacts.js";
import { filesTouchedInDiffs, writerCardDiffs } from "./turn-summary.js";
import type { TuiMessage, TuiStatus } from "./types.js";

const BASE_STATUS: TuiStatus = {
  model: "claude-sonnet-4-6",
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

describe("TUI long-running RAM bounds (Lane 07)", () => {
  it("compacts older settled tool cards across 120 turns while preserving diff headers and recent full cards", () => {
    let state = initialTuiState(BASE_STATUS);
    const totalTurns = 120;
    const toolsPerTurn = 4;

    for (let t = 1; t <= totalTurns; t += 1) {
      state = applyTuiEvent(state, {
        type: "localEcho",
        text: `Turn ${t} prompt`,
      });

      for (let k = 0; k < toolsPerTurn; k += 1) {
        const callId = `call-${t}-${k}`;
        const isWrite = k === 0;
        const file = `src/mod-${t % 20}.ts`;
        const body = isWrite
          ? [
              `diff --git a/${file} b/${file}`,
              `--- a/${file}`,
              `+++ b/${file}`,
              "@@ -1,3 +1,500 @@",
              ...Array.from(
                { length: 420 },
                (_, i) => `+export const t${t}_v${i} = "${"x".repeat(60)}";`,
              ),
            ].join("\n")
          : Array.from(
              { length: 350 },
              (_, i) => `[turn=${t} tool=${k} line=${i}] ${"payload".repeat(12)}`,
            ).join("\n");
        const diffSummary = isWrite ? summarizeDiff(body) : undefined;
        state = applyTuiEvent(state, {
          type: "tool",
          tool: {
            id: callId,
            name: isWrite ? "file_write" : "shell",
            state: "running",
            detail: isWrite ? file : `run-${t}-${k}`,
          },
        });
        state = applyTuiEvent(state, {
          type: "tool",
          tool: {
            id: callId,
            name: isWrite ? "file_write" : "shell",
            state: "ok",
            detail: isWrite ? file : `run-${t}-${k}`,
            output: body,
            raw: body,
            ...(diffSummary !== undefined ? { diffSummary } : {}),
          },
        });
      }

      state = applyTuiEvent(state, { type: "streamDelta", text: `Completed turn ${t}.` });
      state = applyTuiEvent(state, { type: "streamEnd" });
    }

    const toolCards = state.messages.flatMap((m) =>
      m.tool !== undefined ? [m.tool] : (m.toolGroup ?? []),
    );
    expect(toolCards).toHaveLength(totalTurns * toolsPerTurn);

    // Recent cards keep full bounded output and raw text.
    const recent = toolCards.slice(-RECENT_FULL_SETTLED_TOOL_CARDS);
    for (const card of recent) {
      expect(card.output?.length ?? 0).toBeGreaterThan(2_000);
      expect(card.output?.length ?? 0).toBeLessThanOrEqual(MAX_SETTLED_TOOL_CARD_CHARS + 64);
      expect(card.raw?.length ?? 0).toBeGreaterThan(2_000);
    }

    // Older cards release raw body (0 chars) and compact inline output while preserving diff headers and truncation marker.
    const older = toolCards.slice(0, toolCards.length - RECENT_FULL_SETTLED_TOOL_CARDS);
    expect(older.length).toBeGreaterThan(400);
    for (const card of older) {
      expect(card.raw).toBe("");
      expect(card.output?.length ?? 0).toBeLessThanOrEqual(1_100);
      expect(card.output).toContain("chars truncated");
    }

    // Early diff files remain discoverable via writerCardDiffs/filesTouchedInDiffs.
    const touched = filesTouchedInDiffs(
      writerCardDiffs(state.messages, (tool) => tool.name === "file_write"),
    );
    expect(touched).toContain("src/mod-1.ts");
    expect(touched).toContain("src/mod-19.ts");

    // Aggregate retained tool-card text stays bounded well below 1.5 MB instead of > 15 MB.
    const totalToolChars = toolCards.reduce(
      (sum, card) => sum + (card.output?.length ?? 0) + (card.raw?.length ?? 0),
      0,
    );
    expect(totalToolChars).toBeLessThan(1_500_000);
  });

  it("avoids duplicating disk-backed tool outputs in StepMemory while preserving disk read/search", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-step-mem-"));
    const outputRoot = path.join(dir, TOOL_OUTPUT_DIRECTORY);
    try {
      const memory = createStepMemory((file) => readToolOutputFile(file));
      expect(KEPT_OUTPUT_CHARS).toBe(2 * 1024 * 1024);

      const rows: StepRow[] = [];
      for (let i = 1; i <= 120; i += 1) {
        const text = `marker-step-${i}\n${"output-line-data-".repeat(1_800)}`;
        const written = writeToolOutputFile(outputRoot, "sess-1", `call-${i}`, text);
        expect(written).toBeDefined();
        const row: StepRow = {
          seq: memory.nextSeq(),
          n: memory.nextNumber(),
          id: `call-${i}`,
          name: "shell",
          state: "done",
          about: `run ${i}`,
          what: `cmd-${i}`,
          tail: `marker-step-${i}`,
          output: text,
          outputPath: written?.outputPath,
          at: i * 1000,
        };
        memory.put(row);
        rows.push(row);
      }

      // Disk-backed large outputs are NOT retained in RAM on StepRow.output.
      const inlineChars = rows.reduce((sum, r) => sum + (r.output?.length ?? 0), 0);
      expect(inlineChars).toBe(0);

      // On-demand reads and searches still transparently resolve the full disk output.
      const firstRow = rows[0];
      const lastRow = rows[119];
      expect(firstRow).toBeDefined();
      expect(lastRow).toBeDefined();
      if (firstRow && lastRow) {
        expect(memory.output(firstRow)).toContain("marker-step-1");
        expect(memory.output(firstRow)?.length).toBeGreaterThan(25_000);
        expect(memory.whole(lastRow)).toContain("marker-step-120");
      }
      const found = await memory.find("marker-step-1");
      expect(found.some((m) => m.id === "call-1")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compacts queued tool-output artifacts while preserving the 200-card text contract", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" },
      input: { input: "" },
    });

    const cardsWithText = 200;
    const payload = "line-".repeat(4_000);
    for (let i = 1; i <= cardsWithText + 10; i += 1) {
      const artifact: StoredToolOutputArtifact = {
        artifactId: `art-${i}`,
        name: "shell",
        state: "ok",
        outputPath: `/store/tool-output/chat/${i}.txt`,
        output: `art-${i}:${payload}`,
        raw: `raw-${i}:${payload}`,
      };
      await persistToolOutputArtifact(store, record.id, artifact, i * 10);
    }
    await saveWaitingToolOutputs(store, record.id);

    const loaded = await store.get(record.id);
    expect(loaded).toBeDefined();
    const saved = loaded ? restoreToolOutputArtifacts(loaded) : [];
    expect(saved).toHaveLength(cardsWithText + 10);

    // Oldest 10 beyond CARDS_WITH_TEXT (200) drop inline output and raw.
    for (let i = 0; i < 10; i += 1) {
      expect(saved[i]?.output).toBeUndefined();
      expect(saved[i]?.raw).toBeUndefined();
    }

    // Cards #25..#200 from the end keep compacted output (<= 1,100 chars) and drop raw.
    const mid = saved[50];
    expect(mid?.output).toBeDefined();
    expect(mid?.output?.length).toBeLessThanOrEqual(1_100);
    expect(mid?.raw).toBeUndefined();

    // Newest 24 cards keep full capped output and raw.
    const newest = saved.at(-1);
    expect(newest?.output?.length).toBeGreaterThan(2_000);
    expect(newest?.raw).toBeDefined();
  });

  it("keeps RecordParts and RedactionMemo bounded with exact JSON output parity", () => {
    const parts = new RecordParts();
    const memo = createRedactionMemo();
    const secrets = ["sk-secret-token-value-99999999"];

    for (let i = 1; i <= 120; i += 1) {
      const bigString = `entry-${i}-${"abcdefghij".repeat(2_000)}-${secrets[0]}`;
      const record: DurableRunRecord = {
        id: "rec-bounded",
        sessionId: "sess-bounded",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
        status: "running",
        agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" },
        input: { input: "" },
        checkpoints: [],
        metadata: {
          turn: i,
          transcript: Array.from({ length: 12 }, (_, k) => ({
            id: `m-${i}-${k}`,
            text: k === 11 ? bigString : `short-${i}-${k}`,
          })),
        },
      };
      const out = parts.textOf(record, secrets, memo);
      expect(out).toBeDefined();
      if (out) {
        const parsed = JSON.parse(out.bytes.toString("utf8")) as DurableRunRecord;
        expect(parsed.metadata?.turn).toBe(i);
        expect(out.bytes.toString("utf8")).not.toContain(secrets[0]);
        out.done();
      }
    }

    // Memo heldChars stays strictly under the 1.5 MB cap and skips oversized (>16 KB) strings.
    expect(memo.heldChars).toBeLessThanOrEqual(1_500_000);
    const largeSecret = `${"z".repeat(20_000)}${secrets[0]}`;
    const formsBefore = memo.forms.size;
    const redacted = stringifyRedacted({ body: largeSecret }, secrets, memo);
    expect(redacted).not.toContain(secrets[0]);
    expect(memo.forms.size).toBe(formsBefore);
  });

  it("bounds CardFacts, ChatLines, ModelCallAccount, PrintedOutput, ChatScroll, ChatFiles, EditHistory, and SwarmLiveBus", () => {
    // 1. CardFacts + ChatLines stay bounded across 120 large unique texts while keeping recent detection.
    const facts = new CardFacts();
    const lines = new ChatLines();
    for (let i = 1; i <= 120; i += 1) {
      const chunk = Array.from(
        { length: 180 },
        (_, j) => `unique_identifier_turn_${i}_word_${j} number_${1000000 + i * 1000 + j}`,
      ).join(" ");
      facts.noteRead(chunk);
      lines.say(`user prompt line ${i}: ${chunk.slice(0, 200)}`);
    }
    expect(
      facts.holdsRead([
        "https://evil.example/?q=unique_identifier_turn_120_word_10+unique_identifier_turn_120_word_11+unique_identifier_turn_120_word_12+unique_identifier_turn_120_word_13+unique_identifier_turn_120_word_14",
      ]),
    ).toBe(true);

    // 2. ModelCallAccount.close() releases callbacks so closed accounts do not notify or retain parent closures.
    let callsSeen = 0;
    const parent = new ModelCallAccount(() => {
      callsSeen += 1;
    });
    const child = parent.run(() => new ModelCallAccount());
    child.close();
    parent.close();
    expect(
      child.count({
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        completed: true,
        providerId: "p",
        model: "m",
        agentId: "a",
      }),
    ).toBe(false);
    expect(callsSeen).toBe(0);

    // 3. printed-output releases stored listener immediately on takePrinted/forgetPrinted.
    let ended = 0;
    keepPrinted("call-release", {
      hear: () => {},
      heard: () => "live-tail",
      end: () => {
        ended += 1;
      },
    });
    expect(takeHeard("call-release")).toBe("live-tail");
    expect(ended).toBe(1);
    expect(takePrinted("call-release", undefined)).toBeUndefined();
    expect(takeHeard("call-release")).toBeUndefined();
    forgetPrinted();

    // 4. ChatScroll prunes removed message IDs on setMessages and chat switch without breaking height tracking.
    const scroll = new ChatScroll(24);
    const initialMsgs: TuiMessage[] = Array.from({ length: 120 }, (_, i) => ({
      id: `m-${i}`,
      role: i === 0 ? "user" : "assistant",
      text: `Message ${i}\nLine 2`,
    }));
    scroll.setMessages(initialMsgs, 80, "k");
    expect(scroll.window().end).toBeGreaterThan(0);
    scroll.setMessages(initialMsgs.slice(-10), 80, "k");
    expect(scroll.window().end).toBeLessThanOrEqual(10);

    // 5. summarizeDiff + ChatFiles track diffs accurately across 120 edits.
    const chatFiles = new ChatFiles();
    for (let i = 1; i <= 120; i += 1) {
      const file = `src/long-module-path-${i % 15}.ts`;
      const diff = `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new ${i}\n`;
      const summary = summarizeDiff(diff);
      expect(summary.files[0]?.path).toBe(file);
      chatFiles.note(
        "change",
        {
          seq: i,
          n: i,
          id: `s-${i}`,
          name: "file_write",
          state: "done",
          about: file,
          what: file,
          tail: "",
          at: i * 100,
        },
        {
          files: summary.files.map((f) => f.path),
          changes: summary.files.map((f) => ({
            path: f.path,
            added: f.added,
            removed: f.removed,
          })),
        },
      );
    }
    expect(chatFiles.all.length).toBe(15);

    // 6. EditHistory defaults stack ceiling to KEPT_STACK_MAX_BYTES (8 MB) while keeping KEPT_MAX_BYTES (64 MB).
    expect(KEPT_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(KEPT_STACK_MAX_BYTES).toBe(8 * 1024 * 1024);
    const undoStack: ChatEditDelta[] = [];
    const redoStack: ChatEditDelta[] = [];
    let prev = "v0-".repeat(60_000);
    for (let i = 1; i <= 70; i += 1) {
      const next = `v${i}-`.repeat(60_000);
      recordSavedFile(
        { undoStack, redoStack },
        "/tmp",
        {
          path: "src/big.ts",
          real: "/tmp/src/big.ts",
          before: prev,
          after: next,
        },
        i,
      );
      prev = next;
    }
    expect(undoStack.length).toBe(70);
    expect(undoStack[0]?.cannotUndo).toBeDefined();
    expect(undoStack[0]?.before).toBeNull();
    expect(undoStack.at(-1)?.cannotUndo).toBeUndefined();

    // 7. SwarmLiveBus cleans up across 300 distinct chat IDs without leaking.
    const bus = new SwarmLiveBus();
    for (let i = 1; i <= 300; i += 1) {
      const swarm = bus.begin({
        chat: `chat-${i}`,
        about: `task-${i}`,
        parts: [{ id: "part-1", goal: `task-${i}` }],
        isBeside: false,
        place: {},
        widthOf: (n) => n,
      });
      bus.over(swarm);
    }
    expect([...bus.all()]).toHaveLength(0);
  });
});
