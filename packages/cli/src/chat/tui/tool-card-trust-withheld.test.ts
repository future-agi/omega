import { describe, expect, it } from "vitest";
import { LOAD_SKILL_TRUST_HINT } from "../learned-skills-loader.js";
import { formatTuiToolNotRun } from "./turn-error-copy.js";
import { previewToolResult } from "./tool-output-preview.js";

const WITHHELD = `The skill file "quokka-notes" comes from this project, and this directory runs reduced (or its trust log does not verify), so its text is withheld. ${LOAD_SKILL_TRUST_HINT}`;

describe("the load_skill trust card", () => {
  it("load_skill refused by directory trust gets a trust card naming /trust, without the connection tail", () => {
    const output = previewToolResult({ id: "c1", name: "load_skill", ok: false, content: null, error: WITHHELD }).output;
    expect(output).toContain("[TUI-TOOL-008]");
    expect(output).toContain("Type /trust to trust this folder");
    expect(output).toContain("so its text is withheld");
    expect(output).not.toMatch(/TUI-TOOL-001|Check the connection/);
  });

  it("another tool's error with the same words keeps the failure card", () => {
    expect(formatTuiToolNotRun("file_read", WITHHELD)).toBeUndefined();
    expect(previewToolResult({ id: "c2", name: "file_read", ok: false, content: null, error: WITHHELD }).output).toContain("[TUI-TOOL-001]");
  });

  it("a load_skill error without the trust line keeps the failure card", () => {
    expect(formatTuiToolNotRun("load_skill", "No stored skill is loaded under the name \"x\". Loaded: a.")).toBeUndefined();
  });
});
