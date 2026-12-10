/** Conservative terminal-cell bound: non-Latin code points reserve two cells. */
const cellWidth = (value: string) => value.codePointAt(0)! > 0xff ? 2 : 1;

/** No usable terminal width means output is unbounded, not an assumed 80-column terminal. */
export function agentOutputWidth(): number {
  const width = process.stdout.columns;
  return Number.isSafeInteger(width) && width >= 16 ? Math.min(width, 240) : Infinity;
}

/** Reflow existing text only, preferring word boundaries and preserving every non-whitespace code point. */
export function wrapAgentText(text: string): string {
  const width = agentOutputWidth();
  if (!Number.isFinite(width)) return text;
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [""];
    const originalIndent = line.match(/^ */u)![0].length;
    const firstIndent = Math.min(originalIndent, Math.floor(width / 2));
    const continuation = originalIndent ? firstIndent : line.startsWith("--") ? Math.min(24, Math.floor(width / 2)) : line.startsWith("Usage:") ? 7 : 2;
    const output: string[] = [];
    const points = Array.from(line.trimStart());
    let start = 0, indent = firstIndent;
    while (start < points.length) {
      let end = start, used = 0, space = -1;
      while (end < points.length && used + cellWidth(points[end]!) <= width - indent) {
        if (points[end] === " ") space = end;
        used += cellWidth(points[end++]!);
      }
      const cut = end === points.length ? end : space > start ? space : end;
      output.push(" ".repeat(indent) + points.slice(start, cut).join("").trimEnd());
      start = cut;
      while (points[start] === " ") start++;
      indent = continuation;
    }
    return output;
  }).join("\n");
}
