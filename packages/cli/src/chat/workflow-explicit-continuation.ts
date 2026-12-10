import { parseTaskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";

/**
 * Routing hint only: do not create a new tree before an explicit operation on an existing one.
 * This never synthesizes a tool call, extracts an identity, or grants approval/eligibility.
 * Deliberately require a positive imperative and a concrete supported receipt selector.
 */
export function explicitTaskTreeContinuationRequested(text: string): boolean {
  // The scheduled-background protocol retains its existing host drive control.
  if (parseTaskTreeBackgroundContinuationPrompt(text) !== undefined) return false;
  const prose = text.replace(/```[\s\S]*?(?:```|$)/gu, " ")
    .replace(/~~~[\s\S]*?(?:~~~|$)/gu, " ")
    .replace(/^\s*>.*$/gmu, " ");
  for (const rawSentence of prose.split(/[.!\n]/u)) {
    // A constraint against creating a new tree is compatible with continuing an existing one.
    const sentence = rawSentence.replace(/\bwithout\s+(?:creating|starting|making)\s+(?:a\s+)?(?:new|fresh)\s+(?:plan|tree)\b/giu, " ");
    // Negation, quoted examples, and questions are not imperative continuation requests.
    if (/[?]/u.test(sentence) || /\b(?:not|never|avoid|without|example|explain|documentation|hypothetical)\b|\bdon['’]t\b/iu.test(sentence)) continue;
    const command = /(?:^|[:;])\s*(?:please\s+)?(?:then\s+)?(?:call|invoke|use|run)\s+`?(?:advance_task_tree|drive_task_tree)`?\b(.*)$/iu.exec(sentence);
    if (command === null) continue;
    const prefix = sentence.slice(0, command.index).trim();
    // A colon in a log/status/example label must not turn quoted prose into an instruction.
    if (prefix.length > 0 && !/\b(?:follow|perform|execute)\b.*\b(?:action|instruction)\b/iu.test(prefix)) continue;
    const args = command[1] ?? "";
    if (/\blatest["']?\s*[:=]\s*true\b/iu.test(args) || /\breceiptId["']?\s*[:=]\s*(["'])[^"'\s]+\1/u.test(args)) return true;
  }
  return false;
}
