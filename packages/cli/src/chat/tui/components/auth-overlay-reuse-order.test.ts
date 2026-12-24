import { describe, expect, it } from "vitest";
import { authOverlayAction, orderAuthMethods } from "./AuthOverlay.js";

describe("AuthOverlay per-vendor reuse rows and X03 row-1 safety", () => {
  it("keeps Use an API key at row 1 and lists ChatGPT (Codex) and Anthropic Claude Code as separate explicit-pick rows right below it", () => {
    const methods = orderAuthMethods(undefined, [
      { vendor: "codex", source: "file" },
      { vendor: "claude-code", source: "binary-unchecked" },
    ]);
    expect(methods[0]?.method).toBe("apikey");
    expect(methods[1]?.method).toBe("reuse-codex");
    expect(methods[1]?.label).toContain("ChatGPT (Codex)");
    expect(methods[2]?.method).toBe("reuse-claude-code");
    expect(methods[2]?.label).toContain("Check and reuse Anthropic Claude Code login");
    expect(methods[2]?.hint).toContain("sign-in not checked");
    expect(methods.some((m) => m.method === "reuse")).toBe(false);
  });

  it("keeps row 1 / bare Enter on Use an API key and keeps Enter disarmed after typing", () => {
    const methods = orderAuthMethods("Continue with your ChatGPT (Codex) login");
    expect(methods[0]?.method).toBe("apikey");
    expect(methods[1]?.method).toBe("reuse");
    // Enter at default selection (0) picks Use an API key, never silently reusing Codex.
    expect(authOverlayAction("", { return: true }, 0, methods.length, methods, false)).toEqual({
      kind: "choose",
      method: "apikey",
    });
    // Typing disarms Enter so stray text never submits a login choice.
    expect(authOverlayAction("", { return: true }, 0, methods.length, methods, true)).toEqual({
      kind: "refuse",
    });
  });
});
