import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalDiagnosticsSnapshot } from "./local-diagnostics.js";
import { buildFeedbackPack, writeFeedbackPack } from "./local-feedback-pack.js";
import { createFeedbackSlashCommand } from "./feedback-surface.js";
import { createDefaultChatOperatorState } from "./operator-state.js";

const at = new Date("2026-07-05T12:00:00.000Z");
const fixtures = ["password=correct horse battery staple", '{"token":"two words here"}'];
const secretWords = ["correct", "horse", "battery", "staple", "two", "words", "here"];

function diagnostics(details: readonly string[]): LocalDiagnosticsSnapshot {
  return {
    enabled: true,
    chainOk: true,
    entries: details.map((detail, index) => ({
      id: index + 1, kind: "error", summary: "provider unavailable", detail,
      createdAt: at.toISOString(), hash: "fixture-hash", prevHash: "fixture-previous",
    })),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

describe("feedback export credential withholding", () => {
  let workspaceRoot: string;
  beforeEach(() => { workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-pack-withhold-")); });
  afterEach(() => { rmSync(workspaceRoot, { recursive: true, force: true }); });

  it("writes whole-field markers for multiword notes and diagnostic details before hashing", () => {
    const written = writeFeedbackPack({
      workspaceRoot, now: at,
      feedbackItems: fixtures.map((text, index) => ({ id: `fb-${index}`, text, createdAt: at.toISOString() })),
      diagnostics: diagnostics(fixtures),
    });
    const onDisk = readFileSync(written.absolutePath, "utf8");
    for (const word of secretWords) expect.soft(onDisk).not.toContain(word);
    expect(written.pack.feedback.map((note) => note.text)).toEqual(["[redacted]", "[redacted]"]);
    expect(written.pack.diagnostics.entries.map((entry) => entry.detail)).toEqual(["[redacted]", "[redacted]"]);
    expect(written.pack.redaction.redactedFields).toBe(4);
    const { integrity, ...body } = written.pack;
    expect(integrity.hash).toBe(createHash("sha256").update(canonicalJson(body)).digest("hex"));
    expect(JSON.parse(onDisk)).toEqual(written.pack);
  });

  it("withholds diagnostic summaries and each session free-text field too", () => {
    const snapshot = diagnostics(["unchanged detail"]);
    const pack = buildFeedbackPack({
      workspaceRoot, now: at, feedbackItems: [],
      diagnostics: { ...snapshot, entries: snapshot.entries.map((entry) => ({ ...entry, summary: fixtures[0]! })) },
      session: { id: fixtures[0]!, model: fixtures[1]!, provider: fixtures[0]! },
    });
    expect(pack.diagnostics.entries[0]?.summary).toBe("[redacted]");
    expect(pack.diagnostics.entries[0]?.detail).toBe("unchanged detail");
    expect(pack.session).toEqual({ id: "[redacted]", model: "[redacted]", provider: "[redacted]" });
    expect(pack.redaction.redactedFields).toBe(4);
  });

  it("preserves benign notes and home-path-only detail rewrites", () => {
    const pack = buildFeedbackPack({
      workspaceRoot, now: at,
      feedbackItems: [{ id: "fb-plain", text: "  connection closed\ntry again  ", createdAt: at.toISOString() }],
      diagnostics: diagnostics(["open /Users/fixture/work/file.txt", "already [redacted] in /home/fixture/work"]),
      session: { id: "session-1", model: "fixture", provider: "fixture" },
    });
    expect(pack.feedback[0]?.text).toBe("  connection closed\ntry again  ");
    expect(pack.diagnostics.entries.map((entry) => entry.detail)).toEqual([
      "open ~/work/file.txt", "already [redacted] in ~/work",
    ]);
    expect(pack.session).toEqual({ id: "session-1", model: "fixture", provider: "fixture" });
    expect(pack.redaction.redactedFields).toBe(2);
  });

  it("embeds only withheld notes in /feedback export --json and its on-disk pack", async () => {
    const state = createDefaultChatOperatorState();
    fixtures.forEach((text, index) => state.feedbackItems.push({ id: `fb-${index}`, text, createdAt: at.toISOString() }));
    let output = "";
    const command = createFeedbackSlashCommand<unknown>({
      io: { stdout: { write: (text: string) => { output += text; return true; } } },
      json: true, state, workspaceRoot,
      env: { OMEGA_HOME: path.join(workspaceRoot, "home") }, now: () => at,
    });
    await command.run("/feedback export --json", {});
    for (const word of secretWords) expect.soft(output).not.toContain(word);
    const receipt = JSON.parse(output).feedbackExport;
    expect(receipt.ok).toBe(true);
    expect(receipt.pack.feedback.map((note: { text: string }) => note.text)).toEqual(["[redacted]", "[redacted]"]);
    expect(JSON.parse(readFileSync(path.join(workspaceRoot, receipt.file), "utf8"))).toEqual(receipt.pack);
  });
});
