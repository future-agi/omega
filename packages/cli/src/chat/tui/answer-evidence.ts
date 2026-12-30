import type { ToolResult } from "@omega/core";
import { previewToolResult } from "./tool-output-preview.js";
import { deriveToolResultState, type StructuredToolResultStatus } from "./tool-result-status.js";
import { whyToolDidNotRun } from "./turn-error-copy.js";

type EvidenceResult = StructuredToolResultStatus & Partial<Pick<ToolResult, "error" | "metadata">>;

/** Why none of these calls ran, in the words of their cards; undefined when one of them did start. */
function whyNoneRan(results: readonly EvidenceResult[]): string | undefined {
  const reasons = results.map((result) =>
    result.ok ? undefined : whyToolDidNotRun(previewToolResult({ id: "", ...result } as ToolResult).output),
  );
  return reasons.includes(undefined) ? undefined : reasons[0];
}

/** Fence labels that mark a quotation or prose, not code. */
const PROSE_FENCE = /^(?:text|txt|plain|plaintext|markdown|md)$/iu;

/** Whether the answer shows code: a diff, or a fenced block that is not labelled as text. */
function showsCode(answer: string): boolean {
  let open: string | undefined;
  for (const line of answer.split(/[\n\r\u2028\u2029]/u)) {
    const text = line.trimStart();
    if (open === undefined && text.startsWith("diff --git ")) return true;
    const marks = /^(?:`{3,}|~{3,})/u.exec(text)?.[0];
    if (marks === undefined) continue;
    const label = text.slice(marks.length).trim().split(" ", 1)[0]!;
    if (open !== undefined) {
      if (marks.startsWith(open) && label === "") open = undefined;
      continue;
    }
    if (!PROSE_FENCE.test(label)) return true;
    open = marks;
  }
  return false;
}

/**
 * "run `npm test` with the shell tool" asks for the shell, not for a tool called "npm". Only this exact form counts: a
 * sentence that starts with the request, the command line in backticks, and the shell named right behind it. A line
 * break alone starts no sentence: "do not" can stand on the line before.
 */
const QUOTED_COMMAND_FOR_SHELL =
  /(?<=(?:^|[.!?])\s*(?:(?:please|now|then)\s+)*)run\s+`(?!fetch\b|\w*_)[^`\n]+`\s+(?:with|using|via|through)\s+(?:the|your)\s+`?shell`?\s+tool(?=\s*(?:$|[.,;:!?\n]|(?:and|then)\b))/iuy;

/** Read once, where the request stands: a search through the whole prompt takes seconds in a long run of blank lines. */
function asksShellForCommandLine(prompt: string, at: number): boolean {
  QUOTED_COMMAND_FOR_SHELL.lastIndex = at;
  return QUOTED_COMMAND_FOR_SHELL.test(prompt);
}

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

/** {@link showsCode}, leaving out fences that only quote this turn's tool output. */
function showsSuggestedCode(
  answer: string,
  results: readonly StructuredToolResultStatus[],
): boolean {
  if (!showsCode(answer)) return false;
  // A call that did not run (declined, refused) has no output, only Omega's words, which can repeat its command.
  const text = results.filter(({ ok }) => ok).flatMap(({ content }) => toolText(content)).join("\n");
  return showsCode(answer.replace(FENCE, (fence: string, _marks: string, body: string) => (quotesToolOutput(body, text) ? "" : fence)));
}

/** Receipts come from this turn's runtime results, never tool-shaped text in a reply. */
export function answerEvidence(
  prompt: string,
  answer: string,
  results: readonly EvidenceResult[],
  changed: readonly string[],
  mayHaveChanged = false,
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
    // A word in backticks stays specific: QUOTED_COMMAND_FOR_SHELL alone decides when such a command line asks for the shell.
    const quoted =
      request !== null &&
      request[0].slice(0, request[0].length - request[1]!.length - (request[2]?.length ?? 0)).endsWith("`");
    const specific =
      named &&
      !/^(?:a|an|tools?|mcp|your)$/u.test(named) &&
      (toolLike || quoted || results.some(({ name }) => matchesName(name.toLowerCase(), named)))
        ? named
        : undefined;
    const asked = results.filter(({ name }) => {
      const tool = name.toLowerCase();
      if (specific === "fetch")
        return tool === "fetch" || tool === "web_fetch" || tool === "fetch_url";
      if (specific) return matchesName(tool, specific);
      if (mcp) return isMcpTool(name) || tool.includes("mcp");
      return explicit || /fetch|browser/iu.test(tool);
    });
    // A tool with the first word's name always wins; the shell counts only when that word names no result.
    const relevant = asked.length === 0 && request !== null && asksShellForCommandLine(scan, request.index) ? results.filter(({ name }) => name === "shell") : asked;
    const ran = relevant.some((result) => deriveToolResultState(result) === "ok");
    const why = ran ? undefined : relevant.length === 0 ? "no tool result" : whyNoneRan(relevant);
    notes.push(ran ? "Tool ran · result received" : why !== undefined ? `Tool not run · ${why}` : "Tool ran but failed · no tool result");
  }
  // After a command nobody knows whether this code already stands in a file.
  if (showsSuggestedCode(answer, results) && (changed.length > 0 || !mayHaveChanged)) {
    notes.push("Displayed code is a suggestion." + (changed.length ? ` Applied changes recorded in ${changed.length} file(s).` : " No applied edits recorded."));
  }
  return notes.join("\n");
}
