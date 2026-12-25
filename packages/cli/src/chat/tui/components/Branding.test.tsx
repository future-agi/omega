import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Branding, prettyPath } from "./Branding.js";
import { defaultTuiTheme } from "../theme.js";

describe("Branding (UXC-4 + FUT-1 — futuristic session welcome)", () => {
  it("renders the Ω OMEGA mark, cwd + branch, inside the framed panel, without a slogan or a row of keys", () => {
    const { lastFrame } = render(
      <Branding theme={defaultTuiTheme} model="claude-opus-4-8" branch="main" sandbox={true} cwd="/work/omega" columns={64} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Ω OMEGA");          // FUT-1 hero mark + wordmark
    expect(frame).toContain("/work/omega");      // the working dir
    expect(frame).toContain("main");             // branch
    expect(frame).toContain("─");                // the panel's border frame
    expect(frame).not.toMatch(/runs tools|remembers|\/help commands/u); // the keys stand under the input
  });

  it("keeps model + sandbox OUT of the welcome — they live in the persistent bottom HUD (no duplication)", () => {
    const { lastFrame } = render(
      <Branding theme={defaultTuiTheme} model="claude-opus-4-8" branch="main" sandbox={true} cwd="/work/omega" />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("claude-opus-4-8");
    expect(frame).not.toContain("sandbox on");
  });

  it("shows the 'try' quick-start (2-3 typable example prompts) by default, hideable via quickStart=false (R9)", () => {
    const withQs = render(<Branding theme={defaultTuiTheme} model="m" sandbox={false} columns={72} />).lastFrame() ?? "";
    expect(withQs).toContain("try");
    expect(withQs).toContain("explain this repo"); // a plain ask anyone can imitate
    expect(withQs).toContain("@api.ts");           // a file-scoped edit example
    expect(withQs).toContain("! npm test");        // a shell run
    const noQs = render(<Branding theme={defaultTuiTheme} model="m" sandbox={false} quickStart={false} columns={72} />).lastFrame() ?? "";
    expect(noQs).not.toContain("explain this repo"); // compact mode (e.g. fullscreen w/ a conversation) omits it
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
