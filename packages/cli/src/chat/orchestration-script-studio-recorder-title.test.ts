// The Studio run title of a chat orchestration script: only a first-line comment's text, never code from that line.
import { describe, expect, it } from "vitest";
import { ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE, orchestrationScriptRunTitle } from "./orchestration-script-studio-recorder.js";

describe("orchestrationScriptRunTitle", () => {
  it("keeps a closed block comment's text and drops nothing else", () => {
    expect(orchestrationScriptRunTitle("/* Fan out reviews */\nreturn 1;")).toBe("Fan out reviews");
    expect(orchestrationScriptRunTitle("/** Sum the first 20 primes **/\nreturn 639;")).toBe("Sum the first 20 primes");
  });

  it("uses the default title when code follows the comment's close on the first line", () => {
    expect(orchestrationScriptRunTitle('/* Fan out reviews */ const host = "build.internal.corp"; await agent(args.p)')).toBe(ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE);
    expect(orchestrationScriptRunTitle("/**/ code()")).toBe(ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE);
    expect(orchestrationScriptRunTitle(" * note */ run()")).toBe(ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE);
  });

  it("clips by code point, so no lone surrogate is sent", () => {
    const title = orchestrationScriptRunTitle(`// ${"a".repeat(118)}\u{1F600}\u{1F600}\u{1F600}`);
    expect(Array.from(title).length).toBeLessThanOrEqual(120);
    expect(title.endsWith("…")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(title)).toBe(false);
    expect(title.includes("\u{1F600}")).toBe(true);
  });
});
