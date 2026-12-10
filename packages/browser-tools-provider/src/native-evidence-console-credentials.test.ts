import { describe, expect, it } from "vitest";

import { nativeEvidenceDiagnosticText } from "./native-evidence-console.js";

describe("native evidence diagnostic text credential masking", () => {
  it("masks a double-quoted multi-word value after a credential key in full", () => {
    const text = nativeEvidenceDiagnosticText('login password="fake ab cd" ok');
    expect(text).not.toMatch(/fake|\bab\b|\bcd\b/);
    expect(text).toBe("login password=[REDACTED] ok");
  });

  it("masks a single-quoted multi-word value after a credential key in full", () => {
    const text = nativeEvidenceDiagnosticText("config api_key: 'fake ef gh' loaded");
    expect(text).not.toMatch(/fake|\bef\b|\bgh\b/);
    expect(text).toBe("config api_key:[REDACTED] loaded");
  });

  it("masks an escaped quote inside a double-quoted value without leaving a tail", () => {
    const text = nativeEvidenceDiagnosticText('token="fake \\"ij\\" kl" after');
    expect(text).not.toMatch(/fake|\bij\b|\bkl\b/);
    expect(text).toBe("token=[REDACTED] after");
  });

  it("masks the whole word when a quoted value is joined to more characters", () => {
    expect(nativeEvidenceDiagnosticText('secret="fake"mn after')).toBe("secret=[REDACTED] after");
  });

  it("keeps an unquoted key value byte-identical", () => {
    expect(nativeEvidenceDiagnosticText("token=abc123 after")).toBe("token=[REDACTED] after");
  });
});
