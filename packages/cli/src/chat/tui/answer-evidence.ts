import { deriveToolResultState, type StructuredToolResultStatus } from "./tool-result-status.js";

const NEGATED_TOOLS = /(?:\b(?:not|never|without|no)|n['’]t)\s+(?:[\w-]+\s+){0,3}?tools?\b/giu;
// "<word> tool" names a tool to run ("any tool"/"other tools" do not).
const NAMED_TOOL =
  /\b(?!(?:a|an|any|all|other|no|the|this|that|these|those|some|your|of)\b)`?[\w.-]+`?\s+(?:tool|server)\b/iu;
// Plain words that are tool names on their own, with the tool names they stand for.
const TOOL_WORDS: Readonly<Record<string, readonly string[]>> = {
  browser: ["browser"],
  shell: ["shell", "terminal", "bash"],
  terminal: ["terminal", "shell", "bash"],
  bash: ["bash", "shell", "terminal"],
  grep: ["grep"],
};
const toolWord = (word: string): readonly string[] | undefined =>
  Object.hasOwn(TOOL_WORDS, word) ? TOOL_WORDS[word] : undefined;
const FENCE = /^[ \t]*(```|~~~)[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gmu;

function toolText(content: unknown, out: string[] = []): string[] {
  if (typeof content === "string") out.push(content);
  else if (Array.isArray(content)) for (const item of content) toolText(item, out);
  else if (typeof content === "object" && content !== null)
    for (const value of Object.values(content)) toolText(value, out);
  return out;
}

/** A fence whose every line (shell prompt lines aside) appears in a tool result quotes that output. */
function quotesToolOutput(body: string, text: string): boolean {
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^[$>]\s/u.test(line));
  return lines.length > 0 && lines.every((line) => text.includes(line));
}

function showsSuggestedCode(
  answer: string,
  results: readonly StructuredToolResultStatus[],
): boolean {
  const stripped = answer.replace(FENCE, "");
  if (/^\s*(?:```|~~~|diff --git )/mu.test(stripped)) return true;
  const fences = [...answer.matchAll(FENCE)];
  if (fences.length === 0) return false;
  const text = results.flatMap(({ content }) => toolText(content)).join("\n");
  return fences.some((fence) => !quotesToolOutput(fence[2] ?? "", text));
}

/** Receipts come from this turn's runtime results, never tool-shaped text in a reply. */
export function answerEvidence(
  prompt: string,
  answer: string,
  results: readonly StructuredToolResultStatus[],
  changed: readonly string[],
  isMcpTool: (name: string) => boolean = () => false,
): string {
  const notes: string[] = [];
  // Drop negated spans ("do not use any other tools") and judge the request on what remains.
  const scan = prompt.replace(NEGATED_TOOLS, " ");
  const negated = scan !== prompt;
  const request =
    /\b(?:use|run|call|invoke)\s+(?:the\s+)?`?([\w.-]+)(`?\s+(?:tool|server)\b)?/iu.exec(scan);
  const named = request?.[1]?.toLowerCase();
  const mcp = /\bmcp\b/iu.test(scan);
  const explicit = /\b(?:tools?|mcp|web_fetch|web_search|shell|browser)\b/iu.test(scan);
  const fetchUrl = /\b(?:fetch|browse)\s+https?:/iu.test(scan);
  const toolLike =
    named !== undefined &&
    !/^(?:a|an|tools?|mcp|your)$/u.test(named) &&
    (/[_.]/u.test(named) ||
      named === "fetch" ||
      Boolean(request?.[2]) ||
      toolWord(named) !== undefined);
  const requested =
    ((request && (explicit || named?.includes("_") || named === "fetch")) || fetchUrl) &&
    (!negated || toolLike || fetchUrl || NAMED_TOOL.test(scan));
  if (requested) {
    const matchesName = (tool: string, word: string) =>
      (toolWord(word) ?? [word]).some(
        (alias) =>
          tool.split(/[.:/]/u).includes(alias) ||
          tool.endsWith("_" + alias) ||
          tool.startsWith(alias + "_"),
      );
    // The word after "run"/"use" is a tool name only when it looks like one or a result carries it ("run pwd" is a command).
    const specific =
      named &&
      !/^(?:a|an|tools?|mcp|your)$/u.test(named) &&
      (toolLike || results.some(({ name }) => matchesName(name.toLowerCase(), named)))
        ? named
        : undefined;
    const relevant = results.filter(({ name }) => {
      const tool = name.toLowerCase();
      if (specific === "fetch")
        return tool === "fetch" || tool === "web_fetch" || tool === "fetch_url";
      if (specific) return matchesName(tool, specific);
      if (mcp) return isMcpTool(name) || tool.includes("mcp");
      return explicit || /fetch|browser/iu.test(tool);
    });
    const ran = relevant.some((result) => deriveToolResultState(result) === "ok");
    notes.push(
      ran
        ? "Tool ran · result received"
        : relevant.length
          ? "Tool ran but failed · no tool result"
          : "Tool not run · no tool result",
    );
  }
  if (showsSuggestedCode(answer, results)) {
    notes.push(
      "Displayed code is a suggestion." +
        (changed.length
          ? ` Applied changes recorded in ${changed.length} file(s).`
          : " No applied edits recorded."),
    );
  }
  return notes.join("\n");
}
