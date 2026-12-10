/**
 * @module blocks/directives/tree
 *
 * A project file tree drawn from the real directory at build time (A4-CR2 UX-19), so it
 * cannot drift from the files a tutorial ships:
 *
 *   <!-- tree: examples/docs/tutorials/support-desk -->
 *
 * The path is repo-relative. The tree lists the files git would publish under it (tracked,
 * or new and not ignored; blocks/_repo-files.mjs), directories first, then files, each in
 * natural order:
 *
 *   support-desk/
 *   ├── challenges/
 *   │   └── escalate.ts
 *   ├── README.md
 *   └── support-desk.ts
 *
 * It renders as a text code block titled with the path, so it has the copy button every
 * block has. On GitHub the comment vanishes; the Markdown twin gets the same text from
 * `treeText` below (emit/_twin.mjs, see the B7 report).
 *
 * Fails the build: no path, a path outside the repository, a path that is not a
 * directory, a directory with no files, or one with more than MAX_FILES files (a tree
 * that large does not belong on a page).
 */

import { escapeHtml } from "../../lib/html.mjs";
import { block as codeBlock } from "../code.mjs";
import { cleanPath, kindOf, listFiles, repoRootOf } from "../_repo-files.mjs";
import { directiveError } from "../_directive.mjs";

export const MAX_FILES = 200;

const byName = (left, right) => left.localeCompare(right, "en", { numeric: true, sensitivity: "base" }) || (left < right ? -1 : left > right ? 1 : 0);

/** Nested { dirs: Map, files: [] } from paths relative to the root directory. */
function nest(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push(parts.at(-1));
  }
  return root;
}

function draw(node, prefix, out) {
  const entries = [
    ...[...node.dirs.keys()].sort(byName).map((name) => ({ name: `${name}/`, child: node.dirs.get(name) })),
    ...node.files.sort(byName).map((name) => ({ name, child: null }))
  ];
  entries.forEach((entry, position) => {
    const last = position === entries.length - 1;
    out.push(`${prefix}${last ? "└── " : "├── "}${entry.name}`);
    if (entry.child) draw(entry.child, `${prefix}${last ? "    " : "│   "}`, out);
  });
}

/**
 * The tree of a repo-relative directory as text, or an error message (a string starting
 * with "tree:") when it cannot be drawn. The Markdown twin uses this too.
 *
 * @returns {{ text: string, count: number } | { error: string }}
 */
export function treeText(root, dir) {
  const clean = cleanPath(dir);
  if (!clean) return { error: `tree: ${JSON.stringify(dir)} is not a repo-relative path inside the repository` };
  if (kindOf(root, clean) !== "dir") return { error: `tree: ${clean} is not a directory in the repository` };
  const files = listFiles(root, clean);
  if (files.length === 0) return { error: `tree: ${clean} has no files` };
  if (files.length > MAX_FILES) return { error: `tree: ${clean} has ${files.length} files, over the ${MAX_FILES} a page may show` };
  const out = [`${clean.split("/").at(-1)}/`];
  draw(nest(files), "", out);
  return { text: out.join("\n"), count: files.length };
}

export const directive = {
  names: ["tree"],
  read(ctx, parsed) {
    if (!parsed.colon || parsed.text === "") throw directiveError(ctx, "<!-- tree --> needs a directory: <!-- tree: examples/docs/tutorials/<slug> -->");
    const tree = treeText(repoRootOf(ctx.options), parsed.text);
    if (tree.error) throw directiveError(ctx, tree.error);
    const fence = ["```text title=\"" + cleanPath(parsed.text) + "/\"", ...tree.text.split("\n"), "```"];
    const rendered = codeBlock.read({ ...ctx, lines: fence, index: 0, line: fence[0], provenance: null });
    const label = `${tree.count} file${tree.count === 1 ? "" : "s"} in ${cleanPath(parsed.text)}`;
    return { html: `<figure class="file-tree" aria-label="${escapeHtml(label)}">${rendered.html}</figure>`, next: ctx.index + 1 };
  }
};
