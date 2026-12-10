import { describe, expect, it, vi } from "vitest";
import { writeWorkflowOutput, workflowOutputWriter } from "./workflow-output.js";

// Isolate display/layout. Real masking, including protected encodings, is in WDB.
vi.mock("./environment-variable-name.js", () => ({ maskEchoedValue: (value: string) => value, maskJsonDocumentText: (value: string) => value }));
function unsafeCount(text: string): number { return text.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0; }
function value(): string { return "left" + String.fromCodePoint(27) + "]0;title" + String.fromCodePoint(7, 10, 9, 0x202e, 0x2028, 0xe0001) + "right"; }

describe("WOU", () => {
  it("WOU-001", () => {
    let text = "";
    const input = value();
    writeWorkflowOutput(workflowOutputWriter("stdout", { write: (chunk) => { text += chunk; } }), { text: input });
    expect(unsafeCount(input) > 0, "WOU-PREDECESSOR-NEEDLE-COUNT").toBe(true);
    expect(unsafeCount(text) === 0 && text.split("\n").length === 2 && !text.includes(input), "WOU-ONE-DATA-ROW").toBe(true);
    expect(text.includes("left") && text.includes("right"), "WOU-FIELD-PRESERVED").toBe(true);
  });

  it("WOU-002", () => {
    let text = "";
    const lines = ["heading", value(), ""], before = JSON.stringify(lines);
    writeWorkflowOutput(workflowOutputWriter("stdout", { write: (chunk) => { text += chunk; } }), { lines });
    expect(text.split("\n").length === 4 && text.startsWith("heading\n") && text.endsWith("\n\n"), "WOU-AUTHORED-LAYOUT").toBe(true);
    expect(unsafeCount(text) === 0 && JSON.stringify(lines) === before, "WOU-LAYOUT-NON-MUTATION").toBe(true);
  });

  it("WOU-003", () => {
    let text = "";
    const input = { id: value(), lone: "left" + String.fromCharCode(0xd800) + "right" }, before = JSON.stringify(input);
    writeWorkflowOutput(workflowOutputWriter("stdout", { write: (chunk) => { text += chunk; } }), { json: input });
    let parsed: unknown; try { parsed = JSON.parse(text); } catch { throw new Error("WOU-JSON"); }
    expect(JSON.stringify(parsed) === before && JSON.stringify(input) === before && unsafeCount(text) === 0, "WOU-JSON-LOSSLESS").toBe(true);
  });

  it("WOU-004", () => {
    let text = "";
    const writer = { write: (chunk: string) => { text += chunk; } };
    const wrapped = workflowOutputWriter("stderr", writer), target = wrapped.kind === "writer" ? wrapped.writer : undefined;
    writeWorkflowOutput(wrapped, { text: value() });
    expect(target === writer && unsafeCount(text) === 0 && text.length > 0, "WOU-EXPLICIT-WRITER").toBe(true);
    const fallback = workflowOutputWriter("stdout");
    expect("channel" in fallback && fallback.channel === "stdout" && !("write" in fallback), "WOU-NO-RAW-DEFAULT-HANDLE").toBe(true);
  });
});

// R4c: metadata on an injected writer cannot select a process stream.
describe("WOU-R4C", () => {
  it("WOU-005", () => {
    let leaked = 0;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => { leaked += 1; return true; });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => { leaked += 1; return true; });
    const captured: { text: string; calls: number }[] = [];
    try {
      for (const channel of ["stdout", "stderr", "metadata"]) {
        const writer = { channel, kind: "default", text: "", calls: 0, write(chunk: string) { this.text += chunk; this.calls += 1; } };
        writeWorkflowOutput(workflowOutputWriter("stdout", writer), { text: value() });
        captured.push(writer);
      }
    } finally { stdout.mockRestore(); stderr.mockRestore(); }
    expect(captured.length === 3 && captured.every((entry) => entry.calls === 1 && entry.text.length > 0 && unsafeCount(entry.text) === 0), "WOU-METADATA-WRITER-RECEIVER").toBe(true);
    expect(leaked === 0, "WOU-NO-DEFAULT-STREAM-LEAK").toBe(true);
  });

  it("WOU-009", () => {
    const out = workflowOutputWriter("stdout"), err = workflowOutputWriter("stderr");
    let text = "", error = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { text += String(chunk); return true; });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { error += String(chunk); return true; });
    try { writeWorkflowOutput(out, { text: "late-out" }); writeWorkflowOutput(err, { text: "late-err" }); }
    finally { stdout.mockRestore(); stderr.mockRestore(); }
    expect(text === "late-out\n" && error === "late-err\n", "WOU-LATE-DEFAULT-RESOLUTION").toBe(true);
  });
});
