import { describe, expect, it } from "vitest";
import { BRAILLE_SPINNER_FRAMES, chatStyle, resolveChatColor, sectionRule } from "./theme.js";
import type { ChatCommandIo } from "./types.js";

describe("chat theme", () => {
  it("chatStyle is a no-op when color is off and wraps in ANSI when on", () => {
    const off = chatStyle(false);
    const on = chatStyle(true);
    expect(off.accent("x")).toBe("x");
    expect(off.bold("x")).toBe("x");
    expect(on.accent("x")).toBe("\x1b[38;2;212;160;106mx\x1b[0m");
    expect(on.bold("x")).toBe("\x1b[1mx\x1b[0m");
    expect(on.muted("x")).toBe("\x1b[90mx\x1b[0m");
  });

  it("resolveChatColor honors explicit io.color, then TTY + NO_COLOR", () => {
    expect(resolveChatColor({ color: true } as ChatCommandIo)).toBe(true);
    expect(resolveChatColor({ color: false } as ChatCommandIo)).toBe(false);
    expect(resolveChatColor({ isTty: true, env: {} } as ChatCommandIo, true)).toBe(true);
    expect(resolveChatColor({ isTty: true, env: { NO_COLOR: "1" } } as ChatCommandIo, true)).toBe(false);
    expect(resolveChatColor({} as ChatCommandIo, false)).toBe(false);
  });

  it("uses premium braille spinner frames (not ASCII)", () => {
    expect(BRAILLE_SPINNER_FRAMES[0]).toBe("⠋");
    expect(BRAILLE_SPINNER_FRAMES).toHaveLength(10);
    expect(BRAILLE_SPINNER_FRAMES).not.toContain("-");
  });

  it("sectionRule fills to width and is muted when colored", () => {
    const plain = sectionRule("sessions", 30, chatStyle(false));
    expect(plain.startsWith("── sessions ")).toBe(true);
    expect(plain).toHaveLength(30);
    const colored = sectionRule("x", 10, chatStyle(true));
    expect(colored).toContain("\x1b[90m");
  });
});
