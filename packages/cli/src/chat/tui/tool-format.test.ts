import { describe, expect, it } from "vitest";
import { memberObjectiveDetail, salientToolCallDetail, toolDisplayName, titleizeToolName, salientToolDetail } from "./tool-format.js";

describe("salientToolDetail (UXC-2 — clean tool target, not raw JSON)", () => {
  it("extracts the path for file ops", () => {
    expect(salientToolDetail({ path: "src/api.ts", content: "….….….lots of code…." })).toBe("src/api.ts");
    expect(salientToolDetail({ file_path: "README.md" })).toBe("README.md");
  });

  it("shows the command WITH its args for shell/exec", () => {
    expect(salientToolDetail({ command: "git", args: ["status", "--short"] })).toBe("git status --short");
    expect(salientToolDetail({ command: "npm test -- api.test.ts" })).toBe("npm test -- api.test.ts");
  });

  it("extracts query / url / pattern for search-shaped tools", () => {
    expect(salientToolDetail({ query: "best vector db 2026" })).toBe("best vector db 2026");
    expect(salientToolDetail({ url: "https://example.com/docs" })).toBe("https://example.com/docs");
    expect(salientToolDetail({ pattern: "TODO\\(", path: "src" })).toBe("TODO\\("); // pattern beats path for grep
  });

  it("passes through a plain string arg", () => {
    expect(salientToolDetail("api.ts")).toBe("api.ts");
  });

  it("falls back to compact JSON for an unrecognized shape (never the raw multi-line blob)", () => {
    const out = salientToolDetail({ foo: 1, bar: 2 });
    expect(out).toContain("foo");
    expect(out).not.toContain("\n");
  });

  it("reads provider-serialized JSON-string arguments instead of dumping them onto the card", () => {
    // Measured in the real TUI: `✓ Plan tasks · {"task":"the test in this repo…`. Providers deliver tool
    // arguments as a JSON STRING, and the string path used to cap and print it verbatim.
    const task = "the test in this repo fails. run it and fix it";
    expect(salientToolCallDetail("run_task_tree", JSON.stringify({ task }))).toBe(task);
    expect(salientToolDetail(JSON.stringify({ path: "src/api.ts", content: "x" }))).toBe("src/api.ts");
    expect(salientToolDetail(JSON.stringify({ command: "git", args: ["status"] }))).toBe("git status");
    // A preview that was already capped mid-JSON still reads as its first value, never as `{"…`.
    expect(salientToolDetail('{"task":"the test in this repo…')).toBe("the test in this repo…");
    // A brace glob is a human string, not a JSON fragment.
    expect(salientToolDetail("{src,test}/**/*.ts")).toBe("{src,test}/**/*.ts");
  });

  it("never renders braces or quoted keys for an unrecognized argument shape", () => {
    for (const args of [{ latest: true }, { foo: 1, bar: 2 }, JSON.stringify({ latest: true, limit: 3 })]) {
      const out = salientToolDetail(args);
      expect(out).not.toMatch(/[{}"]/);
    }
    expect(salientToolDetail({ latest: true })).toBe("latest");
    expect(salientToolDetail({ nested: { deep: 1 }, list: [1, 2] })).toBe("");
  });

  it("caps long targets with an ellipsis", () => {
    const long = "a/very/deep/nested/path/that/keeps/going/and/going/way/past/sixty/chars/file.ts";
    const out = salientToolDetail({ path: long });
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out.endsWith("…")).toBe(true);
  });

  it("empty / nullish args → empty string (no '{}' noise)", () => {
    expect(salientToolDetail(undefined)).toBe("");
    expect(salientToolDetail(null)).toBe("");
    expect(salientToolDetail({})).toBe("");
  });
});

describe("salientToolCallDetail — find/glob identity", () => {
  it("shows the glob name and root so same-root find_files calls stay distinguishable", () => {
    expect(salientToolCallDetail("find_files", { name: "**/*.ts", path: "." })).toBe("**/*.ts in .");
    expect(salientToolCallDetail("find_files", { name: "**/*.tsx", path: "." })).toBe("**/*.tsx in .");
  });

  it("supports glob-shaped pattern/root args, including serialized provider arguments", () => {
    expect(salientToolCallDetail("glob", { pattern: "src/**/*.test.ts", root: "packages" })).toBe("src/**/*.test.ts in packages");
    expect(salientToolCallDetail("glob", JSON.stringify({ pattern: "*.md", path: "docs" }))).toBe("*.md in docs");
  });

  it("never dumps an unrecognized find argument object as raw JSON", () => {
    expect(salientToolCallDetail("find_files", { includeHidden: true })).toBe("");
  });

  it("preserves the established detail priority for every other tool", () => {
    expect(salientToolCallDetail("grep", { pattern: "TODO\\(", path: "src" })).toBe("TODO\\(");
    expect(salientToolCallDetail("file_write", { path: "src/api.ts", content: "hidden" })).toBe("src/api.ts");
    expect(salientToolCallDetail("terminal_exec", { command: "git", args: ["status", "--short"] })).toBe("git status --short");
  });
});

describe("memberObjectiveDetail", () => {
  it("titles a member card with the objective's first line, capped — never its whole prompt", () => {
    const objective = "Assemble the single final deliverable for: Parallel team 2: memory workstream evidence synthesis\n\nParent task context:\nRoot task: fix the bug\n- planning intent: organism_entry";
    const detail = memberObjectiveDetail(objective);
    expect(detail).not.toContain("\n");
    expect(detail).not.toContain("Parent task context");
    expect(detail.startsWith("Assemble the single final deliverable")).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(80);
    expect(memberObjectiveDetail("\n\n  inspect calc.js  \n")).toBe("inspect calc.js");
  });
});

describe("toolDisplayName (UXC-1 — humanize tool names)", () => {
  it("maps the real runtime tool names to product verbs", () => {
    expect(toolDisplayName("file_read")).toBe("Read");
    expect(toolDisplayName("read_file")).toBe("Read");
    expect(toolDisplayName("file_write")).toBe("Write");
    expect(toolDisplayName("write_file")).toBe("Write");
    expect(toolDisplayName("str_replace")).toBe("Edit");
    expect(toolDisplayName("apply_patch")).toBe("Edit");
    expect(toolDisplayName("file_delete")).toBe("Delete");
    expect(toolDisplayName("file_list")).toBe("List");
    expect(toolDisplayName("file_search")).toBe("Search");
    expect(toolDisplayName("glob")).toBe("Find");
    expect(toolDisplayName("grep")).toBe("Grep");
    expect(toolDisplayName("terminal_exec")).toBe("Shell");
    expect(toolDisplayName("shell")).toBe("Shell");
    expect(toolDisplayName("web_search")).toBe("Web search");
    expect(toolDisplayName("web_fetch")).toBe("Fetch");
    expect(toolDisplayName("remember")).toBe("Remember");
    expect(toolDisplayName("schedule_task")).toBe("Schedule");
    expect(toolDisplayName("diff")).toBe("Diff");
  });

  it("is case-insensitive on the raw name", () => {
    expect(toolDisplayName("FILE_WRITE")).toBe("Write");
    expect(toolDisplayName("Terminal_Exec")).toBe("Shell");
  });

  it("reads browser actions as 'Browser: <action>' (built-in + MCP-namespaced)", () => {
    expect(toolDisplayName("browser_click")).toBe("Browser: click");
    expect(toolDisplayName("browser_open")).toBe("Browser: open");
    // Playwright MCP namespaces tools as `<server>_browser_<action>` — still reads cleanly.
    expect(toolDisplayName("playwright_browser_navigate")).toBe("Browser: navigate");
  });

  it("falls back to Title Case for UNMAPPED names — never bare snake_case", () => {
    expect(toolDisplayName("custom_thing")).toBe("Custom Thing");
    expect(toolDisplayName("github_create_issue")).toBe("Github Create Issue");
    expect(toolDisplayName("my-kebab-tool")).toBe("My Kebab Tool");
    // The key invariant: an unknown name never renders raw.
    expect(toolDisplayName("some_new_tool")).not.toContain("_");
  });

  it("names a delegated member's tool by its verb, not by the lane's protocol prefix", () => {
    // Measured in the real TUI: `✓ Explored 12 society:file reads · 8 elastic:file reads` and
    // `✗ Society:file Read · …` cards for helper-agent tool calls.
    expect(toolDisplayName("society:file_read")).toBe("Team read");
    expect(toolDisplayName("elastic:file_search")).toBe("Team search");
    expect(toolDisplayName("elastic:find_files")).toBe("Team find");
    expect(toolDisplayName("society:web_search")).toBe("Team web search");
    expect(toolDisplayName("society:custom_thing")).toBe("Team custom thing");
  });

  it("never returns blank for empty/garbage input", () => {
    expect(toolDisplayName(undefined)).toBe("Tool");
    expect(toolDisplayName("")).toBe("Tool");
    expect(toolDisplayName("   ")).toBe("Tool");
  });

  it("titleizeToolName de-underscores + title-cases", () => {
    expect(titleizeToolName("foo_bar_baz")).toBe("Foo Bar Baz");
    expect(titleizeToolName("already Nice")).toBe("Already Nice");
  });
});

it("a changed file keeps its name in the row, however long its path is", () => {
  const file = `/Users/ana/${"a-long-folder/".repeat(8)}todo.txt`;
  for (const tool of ["file_write", "edit_file"]) {
    const row = salientToolCallDetail(tool, { path: file, content: "x" });
    expect(row).toBe("…/a-long-folder/a-long-folder/a-long-folder/todo.txt");
    expect(salientToolCallDetail(tool, { path: "src/a.ts" })).toBe("src/a.ts");
  }
  expect(salientToolCallDetail("edit_file", { path: `/x/${"n".repeat(90)}.txt` })).toMatch(/^…n+\.txt$/u);
});
