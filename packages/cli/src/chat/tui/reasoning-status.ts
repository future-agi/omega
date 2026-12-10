/**
 * reasoningStatusPhrase — distill a short "what it's doing" status phrase from the model's reasoning
 * stream (reasoning-as-status, the Codex trick). Reasoning summaries tend to lead each step with a
 * `**bold header**`; the LATEST such header is the freshest intent, so we prefer it, else fall back to
 * the last non-empty line. Whitespace-collapsed, markdown-stripped, sentence-capped — safe to drop
 * straight into the working-indicator label. Pure.
 */
export function reasoningStatusPhrase(reasoning: string, max = 56): string {
  const boldHeaders = [...reasoning.matchAll(/\*\*(.+?)\*\*/g)]
    .map((m) => m[1]?.trim() ?? "")
    .filter((s) => s.length > 0);
  const lastLine = reasoning.split("\n").map((l) => l.trim()).filter((l) => l.length > 0).at(-1) ?? "";
  const chosen = boldHeaders.at(-1) ?? lastLine;
  const one = chosen.replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
  if (one.length === 0) { return ""; }
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
