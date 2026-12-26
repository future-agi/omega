import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Branding, prettyPath } from "./Branding.js";
import { defaultTuiTheme } from "../theme.js";

describe("Branding (UXC-4 + FUT-1 — futuristic session welcome)", () => {
  it("renders the Ω OMEGA hero, plain-mechanism tagline, cwd + branch, inside the framed hero panel", () => {
    const { lastFrame } = render(
      <Branding theme={defaultTuiTheme} model="claude-opus-4-8" branch="main" sandbox={true} cwd="/work/omega" columns={64} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Ω OMEGA");          // FUT-1 hero mark + wordmark
    expect(frame).toContain("runs tools");       // the tagline speaks mechanisms, not internal identity
    expect(frame).not.toContain("society");      // internal vocabulary stays out of the first screen
    expect(frame).toContain("/work/omega");      // the working dir (the "where am I" the HUD doesn't show)
    expect(frame).toContain("main");             // branch
    expect(frame).toContain("─");                // the hero panel's border frame
  });

  it("keeps model + sandbox OUT of the welcome — they live in the persistent bottom HUD (no duplication)", () => {
    const { lastFrame } = render(
      <Branding theme={defaultTuiTheme} model="claude-opus-4-8" branch="main" sandbox={true} cwd="/work/omega" />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("claude-opus-4-8");
    expect(frame).not.toContain("sandbox on");
  });

  it("shows a discoverability tip line by default, hideable via tips=false (O4)", () => {
    const withTip = render(<Branding theme={defaultTuiTheme} model="m" sandbox={false} columns={64} />);
    const f = withTip.lastFrame() ?? "";
    expect(f).toContain("/help commands");
    const noTip = render(<Branding theme={defaultTuiTheme} model="m" sandbox={false} tips={false} columns={64} />);
    expect(noTip.lastFrame() ?? "").not.toContain("/help commands");
  });

  it("uses document starters in a no-git document folder", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-branding-documents-"));
    try {
      for (const name of ["report.pdf", "budget.xlsx", "notes.md", "brief.docx"]) {
        writeFileSync(path.join(root, name), "fixture");
      }
      const frame = render(
        <Branding theme={defaultTuiTheme} model="m" sandbox={false} cwd={root} columns={80} />
      ).lastFrame() ?? "";
      expect(frame).toContain("What do you want done?");
      expect(frame).toContain("1 PDF");
      expect(frame).toContain("1 spreadsheet");
      expect(frame).not.toContain("explain this repo");
      expect(frame).not.toContain("@api.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shows the 'try' quick-start (2-3 typable example prompts) by default, hideable via quickStart=false (R9)", () => {
    const withQs = render(<Branding theme={defaultTuiTheme} model="m" sandbox={false} columns={72} />).lastFrame() ?? "";
    expect(withQs).toContain("try");
    expect(withQs).toContain("explain this repo"); // a plain ask anyone can imitate
    expect(withQs).toContain("find a small bug and fix it"); // an edit, in any project
    expect(withQs).not.toMatch(/@\w/);             // no file: the project may not have it
    expect(withQs).toContain("! npm test");        // a shell run
    const noQs = render(<Branding theme={defaultTuiTheme} model="m" sandbox={false} quickStart={false} columns={72} />).lastFrame() ?? "";
    expect(noQs).not.toContain("explain this repo"); // compact mode (e.g. fullscreen w/ a conversation) omits it
    expect(noQs).toContain("/help commands");        // ...but keeps the tip line
  });

  it.each([80, 110])("with no model connected, says so and how to connect one in place of the examples (%i columns)", (columns) => {
    const { lastFrame } = render(<Branding theme={defaultTuiTheme} model="echo" sandbox={true} columns={columns} noModel />);
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines.filter((line) => line.includes("no AI model connected yet — /login connects one (about a minute)"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("explain this repo");
    // The rows of an 80x24 screen are spoken for by the folder trust card: the box is no taller than with the examples.
    const usual = render(<Branding theme={defaultTuiTheme} model="m" sandbox={true} columns={columns} />).lastFrame() ?? "";
    expect(lines.length).toBeLessThanOrEqual(usual.split("\n").length);
  });

  it("renders a skin's rebranded mark + wordmark instead of the canonical Ω OMEGA (T2)", () => {
    const { lastFrame } = render(
      <Branding theme={defaultTuiTheme} model="m" sandbox={false} mark="> " wordmark="OMEGA" columns={64} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("> OMEGA");   // mono skin's ASCII-safe banner
    expect(frame).not.toContain("Ω ");    // the canonical glyph is replaced
  });

  it("prettyPath collapses $HOME to ~ and shortens very long paths to …/last/two", () => {
    expect(prettyPath("/home/me/proj", "/home/me")).toBe("~/proj");
    expect(prettyPath("/home/me", "/home/me")).toBe("~");
    expect(prettyPath("/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/end", "/none")).toBe("…/z/end");
    expect(prettyPath("/short/path", "/none")).toBe("/short/path");
    expect(prettyPath("C:\\Users\\me\\proj", "C:\\Users\\me", "win32")).toBe("~/proj");
  });
});
