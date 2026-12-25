// "Code no longer loads" in words (STUDIO-10X §6.9): the file and the error by line, the server's fix, what comes back.
import { describe, expect, it } from "vitest";
import { entryLoadProblem, fileName, loadProblemFile, loadProblemWords } from "./load-problem.js";

const syntax = {
  code: "module_failed" as const,
  message: 'Entry "support-tools": ./entries/support-tools.ts:135 has a syntax error: Unexpected token `=`. Expected yield, an identifier, [ or {',
  hint: "Fix it and save; Studio reloads on its own."
};

describe("loadProblemWords", () => {
  it("names the file and the line of a syntax error, with the server's fix and what comes back", () => {
    expect(loadProblemWords(syntax, "./entries/support-tools.ts", { hadTurns: true, canRetry: true })).toEqual({
      headline: "support-tools.ts no longer loads",
      detail: "Syntax error at line 135: Unexpected token `=`. Expected yield, an identifier, [ or {",
      hint: "Fix it and save; Studio reloads on its own.",
      next: "Send and Retry this step come back as soon as it loads; this card updates itself."
    });
  });

  it("says an agent that never ran doesn't load, and offers Retry only when a retry is among what comes back", () => {
    const words = loadProblemWords({ ...syntax, hint: null }, "entries/support-tools.ts", { hadTurns: false });
    expect(words.headline).toBe("support-tools.ts doesn't load");
    expect(words.next).toBe("Send comes back as soon as it loads: this card updates itself when you save the file.");
  });

  it("does not promise a card that updates itself with a save when the step is to start omega again or to deploy", () => {
    const next = (hint: string): string => loadProblemWords({ code: "module_failed", message: "Error (agent.py:2)", hint }, "agent.py", { hadTurns: false }).next;
    expect(next("agent.py line 2 needs OPENAI_API_KEY: set it in the shell where you start omega, and start omega again."))
      .toBe("Send comes back once omega has started again and it loads.");
    expect(next("Studio runs .venv/bin/python (3.12.3). Run `.venv/bin/python -m pip install -r requirements.txt`, then start Omega again."))
      .toBe("Send comes back once omega has started again and it loads.");
    expect(next("agent.py line 2 needs OPENAI_API_KEY: give it to the deployment with omega deploy --secret OPENAI_API_KEY."))
      .toBe("Send comes back once it is deployed again and loads.");
    expect(next("Line 2 of agent.py stopped it. Repair the cause and save the file.")).toBe("Send comes back as soon as it loads; this card updates itself.");
  });

  it("names what comes back by the screen's own action: Run on a run bar's screen, Send unless it says so", () => {
    const run = loadProblemWords({ ...syntax, hint: null }, "./entries/plan.ts", { hadTurns: true, action: "Run" });
    expect(run.next).toBe("Run comes back as soon as it loads: this card updates itself when you save the file.");
    expect(run.next).not.toContain("Send");
    // The server's fix already says to save: said once, with Run as what comes back.
    expect(loadProblemWords(syntax, "./entries/plan.ts", { hadTurns: true, action: "Run" }).next)
      .toBe("Run comes back as soon as it loads; this card updates itself.");
    // Everything else is the same words, whichever action comes back.
    expect({ ...run, next: undefined }).toEqual({ ...loadProblemWords({ ...syntax, hint: null }, "./entries/plan.ts", { hadTurns: true }), next: undefined });
    expect(loadProblemWords(syntax, "./entries/plan.ts", { hadTurns: true, action: "Send" }).next)
      .toBe("Send comes back as soon as it loads; this card updates itself.");
  });

  it("shows any other load error as the server wrote it, without its Entry prefix, naming the entry's own file", () => {
    const words = loadProblemWords({ code: "module_failed", message: 'Entry "throws": TypeError: boom at load\n    at file:///x.mjs:3', hint: null }, "./throws.mjs", { hadTurns: true });
    expect(words).toMatchObject({ headline: "throws.mjs no longer loads", detail: "TypeError: boom at load", hint: undefined });
  });

  it("names a file from a module path however it is written", () => {
    expect(fileName("./entries/support.ts")).toBe("support.ts");
    expect(fileName("entries\\support.ts")).toBe("support.ts");
    expect(fileName("support.ts")).toBe("support.ts");
  });
});

describe("the file that does not load, and an entry's load problem", () => {
  it("names the file a syntax error is in (one the entry imports), else the entry's own module, as the headline does", () => {
    expect(loadProblemFile(syntax, "./entries/support.ts")).toBe("support-tools.ts");
    expect(loadProblemWords(syntax, "./entries/support.ts", { hadTurns: true }).headline).toBe("support-tools.ts no longer loads");
    const other = { code: "module_failed" as const, message: 'Entry "throws": TypeError: boom at load', hint: null };
    expect(loadProblemFile(other, "./entries/throws.mjs")).toBe("throws.mjs");
  });

  it("reads an entry's load problem from its read: none while its file loads or before it is read", () => {
    const source = { module: "./entries/support.ts", export: null };
    expect(entryLoadProblem(undefined)).toBeUndefined();
    expect(entryLoadProblem({ loadError: null, source })).toBeUndefined();
    expect(entryLoadProblem({ loadError: syntax, source })).toEqual({ error: syntax, module: "./entries/support.ts" });
  });
});
