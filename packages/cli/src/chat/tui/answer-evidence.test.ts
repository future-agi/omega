import { describe, expect, it } from "vitest";
import { answerEvidence } from "./answer-evidence.js";

const shell = {
  name: "terminal_exec",
  ok: true,
  content: { exitCode: 0, stdout: "total 8\ndrwxr-xr-x  3 dev  staff  96 .\n" },
};

describe("answerEvidence", () => {
  it("does not take the word after run as the tool name", () => {
    expect(
      answerEvidence("Run exactly this with your shell tool: ls -la", "Done.", [shell], []),
    ).toBe("Tool ran · result received");
    expect(answerEvidence("Please run pwd with the shell tool", "Done.", [shell], [])).toBe(
      "Tool ran · result received",
    );
    expect(answerEvidence("Please run pwd with the shell tool", "Done.", [], [])).toBe(
      "Tool not run · no tool result",
    );
  });

  it("keeps a named tool specific when a real result carries the name", () => {
    expect(
      answerEvidence("use the web_fetch tool", "title", [{ ...shell, name: "file_read" }], []),
    ).toContain("not run");
    expect(answerEvidence("call the terminal_exec tool", "done", [shell], [])).toBe(
      "Tool ran · result received",
    );
  });

  it("keeps a plain-word tool name specific when no result carries it", () => {
    const read = { ...shell, name: "file_read" };
    const fetch = { ...shell, name: "web_fetch" };
    expect(answerEvidence("use the browser tool to open example.com", "ok", [read], [])).toContain(
      "not run",
    );
    expect(answerEvidence("use the grep tool to find foo", "ok", [read], [])).toContain("not run");
    expect(answerEvidence("use the shell tool to list files", "ok", [fetch], [])).toContain(
      "not run",
    );
    expect(answerEvidence("use the shell tool to list files", "ok", [shell], [])).toBe(
      "Tool ran · result received",
    );
    expect(
      answerEvidence("use the browser tool", "ok", [{ ...shell, name: "browser_open" }], []),
    ).toBe("Tool ran · result received");
  });

  it("keeps the receipt when a negation sits beside a positive tool request", () => {
    expect(
      answerEvidence(
        "Use the web_fetch tool on https://x.com. Do not use any other tools.",
        "ok",
        [],
        [],
      ),
    ).toBe("Tool not run · no tool result");
    expect(
      answerEvidence("run the tests with the shell tool; do not modify tools/ dir", "ok", [], []),
    ).toBe("Tool not run · no tool result");
    expect(
      answerEvidence(
        "run the tests with the shell tool; do not modify tools/ dir",
        "ok",
        [shell],
        [],
      ),
    ).toBe("Tool ran · result received");
  });

  it("adds no tool note when the prompt asks for no tools", () => {
    expect(
      answerEvidence("How many lines? Answer in one sentence, do not use tools.", "Three.", [], []),
    ).toBe("");
    expect(
      answerEvidence(
        "Without using any tools: what exact shell command did you run to test?",
        "node --test",
        [],
        [],
      ),
    ).toBe("");
    expect(answerEvidence("Don't use any tools, answer from memory.", "ok", [], [])).toBe("");
  });

  it("counts bridged MCP results for a generic MCP request", () => {
    const add = { name: "adder_add", ok: true, content: "SUM=5" };
    const mcpTools = (name: string) => name === "adder_add";
    expect(answerEvidence("Use an MCP tool to add 2 and 3", "5", [add], [], mcpTools)).toBe(
      "Tool ran · result received",
    );
    expect(answerEvidence("Use the MCP server to add 2 and 3", "5", [add], [], mcpTools)).toBe(
      "Tool ran · result received",
    );
    expect(
      answerEvidence(
        "Use an MCP tool to add 2 and 3",
        "5",
        [{ ...add, name: "file_read" }],
        [],
        mcpTools,
      ),
    ).toContain("not run");
  });

  it("does not call fenced tool output a suggestion", () => {
    const answer = "Output:\n```bash\n$ ls -la\ntotal 8\ndrwxr-xr-x  3 dev  staff  96 .\n```";
    expect(answerEvidence("list files", answer, [shell], [])).toBe("");
    expect(answerEvidence("list files", answer.replace(/```/gu, "~~~"), [shell], ["a.ts"])).toBe(
      "",
    );
    expect(answerEvidence("list files", answer, [], [])).toContain(
      "Displayed code is a suggestion.",
    );
    expect(answerEvidence("fix it", "```ts\nconst x = 2;\n```", [shell], [])).toContain(
      "suggestion",
    );
    expect(
      answerEvidence("fix it", `${answer}\n\n\`\`\`ts\nconst x = 2;\n\`\`\``, [shell], []),
    ).toContain("suggestion");
  });
});
