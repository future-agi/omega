/**
 * A tool call the runtime refuses because the tool is not in this session's tool list. The grade (Agents step 3): the
 * full-screen card read "Tool load_skill couldn't complete. [TUI-TOOL-001] tool 'load_skill' is not permitted for agent
 * 'omega-chat' (not in its runtime tool allowlist). Check the connection and configuration, then retry." Nothing failed
 * and no connection is involved. The rule: the card (full screen and line mode) names why the tool is not available in
 * this session and the command that helps, with no connection hint. The directory-trust refusal keeps its own card.
 */
import { describe, expect, it } from "vitest";
import { renderToolResultCard } from "./stream-records.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { LOAD_SKILL_TRUST_HINT } from "./load-skill-trust-refusal.js";

const RUNTIME_DENIAL = (name: string): string => `tool '${name}' is not permitted for agent 'omega-chat' (not in its runtime tool allowlist).`;
const denied = (name: string) => ({
  id: `call-${name}`,
  name,
  ok: false as const,
  content: { error: "runtime tool allowlist denied", reason: RUNTIME_DENIAL(name) },
  error: RUNTIME_DENIAL(name),
  metadata: { runtimeToolDenied: true }
});

describe("a runtime allowlist refusal names its own cause and next step, with no connection hint", () => {
  it("load_skill and another tool, full-screen card and line-mode card", () => {
    const tui = previewToolResult(denied("load_skill")).output;
    expect(tui).not.toMatch(/Check the connection|TUI-TOOL-001|couldn't complete/);
    expect(tui).toContain("load_skill is not available in this session: ");
    expect(tui).toContain("Next: /skills lists what loaded; /trust trusts this folder so its skills load.");
    const line = renderToolResultCard(denied("load_skill"));
    expect(line).not.toMatch(/Check the connection|failed/);
    expect(line).toContain("load_skill is not available in this session: ");
    expect(line).toContain("Next: ");

    const other = previewToolResult(denied("web_fetch")).output;
    expect(other).not.toMatch(/Check the connection|TUI-TOOL-001/);
    expect(other).toContain("web_fetch is not available in this session: it is not in this session's tool list.");
    expect(other).toContain("Next: /tools lists the tools this session offers.");

    // Without the runtime's mark these are the words of a tool that ran.
    const said = { ...denied("fx_note"), content: null, metadata: { durationMs: 1 } };
    expect(renderToolResultCard(said)).not.toContain("was not run");
    expect(previewToolResult(said).output).toContain("Tool fx_note couldn't complete. [TUI-TOOL-001]");

    // The directory-trust refusal for a withheld project skill keeps its own card and code.
    const withheld = previewToolResult({ id: "w", name: "load_skill", ok: false, content: {}, error: `The skill file "x" comes from this project, and this directory runs reduced (or its trust log does not verify), so its text is withheld. ${LOAD_SKILL_TRUST_HINT}` }).output;
    expect(withheld).toContain("[SKILL_WITHHELD_BY_DIRECTORY_TRUST]");
    expect(withheld).not.toContain("not available in this session");
  });
});
