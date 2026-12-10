/**
 * A package README as the reference publishes it (`package.readme.markdown`).
 *
 * READMEs pin their code samples to tested files with `<!-- include: path#Lx-Ly -->` markers (and say
 * what checks a command with `<!-- verified-by: ... -->`). Those markers are repository plumbing: the
 * published README gets the code itself, and neither the marker nor its repository path.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const INCLUDE = /^\s*<!--\s*include:\s*([^\s#]+)(?:#L(\d+)-L(\d+))?\s*-->\s*$/;
const MARKER = /^\s*<!--\s*(?:include|verified-by)\s*:.*-->\s*$/;
const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;

/** The lines an include marker names, or undefined when the file or the range does not exist. */
function includedLines(repoRoot, file, start, end) {
  const full = path.resolve(repoRoot, file);
  if (!full.startsWith(path.resolve(repoRoot) + path.sep) || !existsSync(full) || !statSync(full).isFile()) return undefined;
  const lines = readFileSync(full, "utf8").replace(/\n$/, "").split("\n");
  if (start === undefined) return lines;
  if (start < 1 || end < start || end > lines.length) return undefined;
  return lines.slice(start - 1, end);
}

/**
 * Resolve every include marker into the code fence that follows it (or a new fence when none does) and
 * drop the marker lines. A marker whose file cannot be read keeps the fence the README already has.
 */
export function publishedReadme(markdown, repoRoot) {
  const lines = String(markdown).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const include = INCLUDE.exec(line);
    if (!include) {
      if (!MARKER.test(line)) out.push(line);
      continue;
    }
    const [, file, start, end] = include;
    const body = includedLines(repoRoot, file, start === undefined ? undefined : Number(start), end === undefined ? undefined : Number(end));
    const open = FENCE.exec(lines[i + 1] ?? "");
    if (open) {
      // Skip the README's own copy of the fence; it is replaced by the file's lines when they resolve.
      let close = i + 2;
      while (close < lines.length && !(lines[close].trim().startsWith(open[2]) && lines[close].trim().replace(/[`~]/g, "") === "")) close += 1;
      const kept = lines.slice(i + 2, close);
      out.push(lines[i + 1], ...(body ?? kept), lines[close] ?? open[1] + open[2]);
      i = close;
      continue;
    }
    if (body) {
      const lang = path.extname(file).replace(/^\./, "");
      out.push(`\`\`\`${lang}`, ...body, "```");
    }
  }
  return out.join("\n");
}
