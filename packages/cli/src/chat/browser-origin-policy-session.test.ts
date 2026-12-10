// One browser origin policy per session: resolved once where the tool runtime is created, then the SAME object goes to the
// browser tools, the TUI turn binding and the background lanes. These source scans pin the entry points whose wiring runs only
// inside the full TUI controller or the line-mode chat command, and that nothing re-resolves the policy from a config later.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (relative: string): string => readFileSync(path.join(here, relative), "utf8");

/** The text of the object literal passed as the first argument of every `callee({ ... })` in `source`. */
function callArguments(source: string, callee: string): string[] {
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(`${callee}({`, from);
    if (at < 0) return found;
    const open = at + callee.length + 1;
    let depth = 0;
    let end = open;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (char === "{") depth += 1;
      else if (char === "}" && --depth === 0) break;
    }
    found.push(source.slice(open, end + 1));
    from = end;
  }
}

const SHARED = "browserOriginPolicy: toolRuntime.browserOriginPolicy";

describe("the session's browser origin policy", () => {
  it("reaches the TUI lane runtime from the tool runtime's own object", () => {
    const calls = callArguments(read("tui/live-controller.ts"), "createChatBackgroundRuntime");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(SHARED);
  });

  it("reaches the TUI turn binding from the tool runtime's own object", () => {
    const calls = callArguments(read("tui/live-controller.ts"), "assembleTuiTurnSurface");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(SHARED);
  });

  it("reaches the line-mode lane runtime from the tool runtime's own object", () => {
    const calls = callArguments(read("../chat-command.ts"), "createChatBackgroundRuntime");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(SHARED);
  });

  it("is resolved from a config in exactly one place, so a reloaded config cannot move the attestation off the tools", () => {
    for (const file of ["tui/live-controller.ts", "../chat-command.ts", "background-runtime.ts", "tui/tui-surface-binding.ts", "background-surface-attestation.ts", "slash-command-composition.ts"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/browserOriginPolicyFromConfig\(/);
      expect(source, file).not.toMatch(/browserPolicyOptions\(/);
    }
    const toolRuntime = read("tool-runtime.ts");
    expect(toolRuntime.match(/browserOriginPolicyFromConfig\(/g)).toHaveLength(1);
    expect(toolRuntime.match(/browserPolicyOptions\(/g)).toHaveLength(1);
    expect(toolRuntime).toContain("browserPolicyOptions(browserOriginPolicy)");
  });
});
