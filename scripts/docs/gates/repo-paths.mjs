/**
 * @module gates/repo-paths
 *
 * A link into the repository names a file that is there (A4.10, TR-10). The site build already
 * fails on a broken RELATIVE link (links.mjs), but it passes every `https:` URL through, and the
 * core `citation` check reads only the files `defaultDocFiles` lists. This gate closes both gaps:
 *
 *   repo-link-missing       a written-out `https://github.com/future-agi/omega/(blob|tree|raw)/<ref>/<path>`
 *                           (or `raw.githubusercontent.com/future-agi/omega/<ref>/<path>`) whose
 *                           path does not exist in the checked tree. The ref is not checked: the
 *                           tree IS the built commit. A ref with slashes (`step-zero/x`) is tried
 *                           at every split, so `blob/step-zero/x/README.md` finds `README.md`
 *   repo-link-line-range    such a link's `#Ln` / `#Ln-Lm` runs past the end of the file
 *   citation-missing        a `path:line` citation on a page the core citation check does not scan
 *                           (pages the site renders through INCLUDES: docs/memory, the ADRs,
 *                           CONTRIBUTING …; skills/**) names no file
 *   citation-line-range     such a citation's line is past the end of its file
 *
 * Links and citations inside fenced code and HTML comments are not read (a reader never follows
 * them). Every finding is a warning (A4 rule E13.8). Keys: the path, or `path:line`.
 */

import path from "node:path";
import { proseLines } from "./_page.mjs";

const NAME = "repo-paths";
const GITHUB = /\bhttps?:\/\/(?:www\.)?github\.com\/future-agi\/omega\/(blob|tree|raw)\/([^\s)<>"'`\]#?]+)(?:\?[^\s)<>"'`\]#]*)?(#L(\d+)(?:-L(\d+))?)?/gi;
const RAW = /\bhttps?:\/\/raw\.githubusercontent\.com\/future-agi\/omega\/([^\s)<>"'`\]#?]+)/gi;
const warn = (key) => ({ key, severity: "warning" });

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Line count of a repo file, or null when it is not a readable file. */
function lineCounter(context) {
  const counts = new Map();
  return (relative) => {
    if (!counts.has(relative)) {
      const text = context.isFile(relative) ? context.readText(relative) : null;
      counts.set(relative, text === null ? null : text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length);
    }
    return counts.get(relative);
  };
}

/**
 * The repo path a `<ref>/<path>` tail names, trying each split point (a ref may hold slashes):
 * `{ path, kind: "file"|"dir" }` for the first split whose path exists, else null.
 */
export function resolveTail(tail, context) {
  const parts = tail.replace(/\/+$/, "").split("/").map(decode);
  if (parts.length === 1) return { path: "", kind: "dir" };
  for (let cut = 1; cut < parts.length; cut += 1) {
    const candidate = parts.slice(cut).join("/");
    if (candidate === "" || candidate.split("/").includes("..")) continue;
    if (context.isFile(candidate)) return { path: candidate, kind: "file" };
    if (context.exists(candidate)) return { path: candidate, kind: "dir" };
  }
  return null;
}

/** Written-out repository URLs on one line: `{ url, tail, from, to, column }`. */
export function repositoryUrls(line) {
  const out = [];
  for (const match of line.matchAll(GITHUB)) {
    out.push({ url: match[0], tail: match[2], from: match[4] ? Number(match[4]) : null, to: match[5] ? Number(match[5]) : match[4] ? Number(match[4]) : null });
  }
  for (const match of line.matchAll(RAW)) out.push({ url: match[0], tail: match[1], from: null, to: null });
  return out;
}

export const gate = {
  name: NAME,
  description: "written-out GitHub links and path:line citations name files (and lines) that exist in the checked tree",
  check(context, report) {
    const lines = lineCounter(context);
    const coreScanned = new Set(context.lib.defaultDocFiles(context.root));
    for (const page of context.pages) {
      const prose = proseLines(page);
      prose.forEach((line, index) => {
        if (line === null) return;
        for (const link of repositoryUrls(line)) {
          const found = resolveTail(link.tail, context);
          if (!found) {
            report(page.file, index, "repo-link-missing", `${link.url} names a path that is not in the repository (checked at every split of <ref>/<path>)`, warn(link.tail));
            continue;
          }
          if (link.from === null) continue;
          const count = found.kind === "file" ? lines(found.path) : null;
          if (count === null || link.to > count || link.from < 1 || link.to < link.from) {
            report(page.file, index, "repo-link-line-range", `${link.url}: ${found.path} has ${count ?? 0} lines, so #L${link.from}${link.to !== link.from ? `-L${link.to}` : ""} is out of range`, warn(`${found.path}#L${link.from}`));
          }
        }
        if (coreScanned.has(page.file)) return;
        for (const citation of context.lib.extractCitations(line)) {
          const target = path.posix.normalize(citation.path.replace(/^\.\//, ""));
          if (target.startsWith("..") || !context.isFile(target)) {
            report(page.file, index, "citation-missing", `\`${citation.raw}\` cites ${citation.path}, which is not a file in the repository`, warn(citation.raw));
            continue;
          }
          const count = lines(target);
          if (citation.start < 1 || citation.end > count || citation.end < citation.start) {
            report(page.file, index, "citation-line-range", `\`${citation.raw}\`: ${target} has ${count} lines`, warn(citation.raw));
          }
        }
      });
    }
  }
};
