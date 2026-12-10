import { describe, expect, it } from "vitest";
import {
  TERMINAL_BENCH_HTML_SANITIZER_VERIFICATION_PROFILE_ID,
  resolveTerminalBenchHtmlSanitizerVerificationProfile
} from "./html-sanitizer-verification.js";

describe("Terminal-Bench HTML sanitizer host verification profile", () => {
  it("selects the profile only for explicit compatible sanitizer executable contracts", () => {
    const instructions = [
      "Implement a command-line HTML sanitizer script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup.",
      "Write a filter program to process an HTML document, strip active content that a browser can execute, and retain safe HTML markup.",
      "Create an executable sanitizer utility that reads an HTML file path, blocks browser-executable scripts, and keeps safe markup."
    ];

    for (const instruction of instructions) {
      expect(resolveTerminalBenchHtmlSanitizerVerificationProfile(instruction)).toMatchObject({
        id: TERMINAL_BENCH_HTML_SANITIZER_VERIFICATION_PROFILE_ID
      });
    }
  });

  it("fails open when the required executable contract is absent or incompatible", () => {
    const instructions = [
      "Remove browser-executable JavaScript from an HTML file while preserving safe markup.",
      "Sanitize HTML to prevent XSS.",
      "Audit a web application for security issues involving HTML sanitization.",
      "Triage a parser vulnerability; project notes mention HTML sanitization.",
      "Build an HTML sanitization library with a script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup.",
      "Write documentation for an HTML sanitizer script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup.",
      "Create an HTML renderer with a filter script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup.",
      "Implement multiple candidate HTML sanitizer scripts that accept an HTML file, remove browser-executable JavaScript, and preserve safe markup.",
      "Fix a web parser. The repository contains a script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup.",
      "Implement a script that accepts an HTML file and removes browser-executable JavaScript."
    ];

    for (const instruction of instructions) {
      expect(resolveTerminalBenchHtmlSanitizerVerificationProfile(instruction)).toBeUndefined();
    }
  });

  it("contains the concrete missed XSS vectors and clean-preservation cases", () => {
    const command = resolveTerminalBenchHtmlSanitizerVerificationProfile(
      "Implement a sanitizer script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup."
    )?.command;

    expect(command).toContain("<scr<script>ipt>alert(1)</scr</script>ipt>");
    expect(command).toContain("iframe-javascript");
    expect(command).toContain("iframe-data-html");
    expect(command).toContain("object-javascript");
    expect(command).toContain("embed-javascript");
    expect(command).toContain("mathml-maction");
    expect(command).toContain("meta-refresh");
    expect(command).toContain("clean = [");
    expect(command).toContain("OMEGA_HOST_HTML_SANITIZER_PROFILE: PASS");
  });
});
