/**
 * @module emit/_twin
 *
 * A page's Markdown twin: the Markdown a coding agent reads instead of the HTML
 * (`<slug>.md`, llms-full.txt). A helper the emitters share; the leading `_` keeps it
 * out of the emitter registry. emit/_twin-meta.mjs writes the frontmatter and the two
 * preamble lines that `<slug>.md` starts with; this module writes the body.
 *
 * The body is the page's source with four changes:
 *
 *   1. HTML comments are removed: every directive (`<!-- page: … -->`, `<!-- include: … -->`,
 *      `<!-- tabs -->` …) is an HTML comment around plain Markdown, so what is left reads the
 *      way the page reads on GitHub. Comments inside fenced code and inline code are content
 *      and stay.
 *   2. What the HTML page shows but a bare comment-strip would lose is written as text
 *      (the `md-fidelity` docs gate checks it): a tab's label as a bold line (`**No API key**`), a
 *      prompt's title (`**Prompt: …**`), the command an output block is the output of
 *      (`Output (checked in CI):`), a diagram's alt text (`**Diagram:** …` above the mermaid
 *      source), a section's evidence chip (`*Evidence: Unit tests only.*` under its heading),
 *      and the labels of the learn, glance and model-view boxes. Matrix cells need nothing:
 *      they are already yes / no / partial words in the source.
 *   3. Includes are expanded: a fence under `<!-- include: path#Lx-Ly -->` holds those lines
 *      read from the file now (the docs gate keeps the page's copy equal to them), and its
 *      info string gains `title="path#Lx-Ly"`, so the reader still knows where the code lives.
 *   4. Links are rewritten for a file that is read away from the repository: a link to a
 *      built page points at that page's twin, an image the site copied points at the copy,
 *      and anything else in the repository points at the repository host at `--repo-ref`
 *      (always absolute). Page links are absolute when `--base-url` is, and otherwise
 *      relative to the file the twin is written into (see emit/_urls.mjs).
 *
 * A directive module (blocks/directives/*.mjs) may say how its directive reads in the twin
 * by adding `twin(parsed, ctx)` to its `directive` export. It returns null (drop the comment,
 * the default), the lines to write in its place, or `{ lines, next }` to also consume the
 * source lines before `next`. `ctx` is `{ page, lines, index, repoRoot, fromPath, link }`,
 * where `link(href)` rewrites a link as in 4. Such a hook wins over the built-in text of 2.
 * The file tree (`<!-- tree: dir -->`) and the computed diff (`<!-- diff-of: a b -->`) need no
 * hook: their modules export the text they draw (`treeText`, `diffText`), and the twin writes
 * it as a `text` / `diff` fence. Emitters call `loadTwinHooks()` before rendering; it imports
 * the directive modules at emit time, after the renderer has loaded them, never while this
 * module is still loading.
 *
 * Links are resolved the way links.mjs resolves them (against the directory of the page's
 * SOURCE file). This does not call the link gate again: every link already passed it, and
 * a second pass would count every link twice in the build report.
 */

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { EVIDENCE } from "../blocks/_badges.mjs";
import { parseDirective } from "../blocks/_directive.mjs";
import { fenceOpener, isFenceCloser } from "../blocks/code.mjs";
import { discover } from "../lib/discover.mjs";
import { isRepoPublicLink } from "../links.mjs";
import { inlineCode } from "./_agent.mjs";
import { headingOf, readMarker, toLines } from "./_source.mjs";
import { encodePath, siteHref } from "./_urls.mjs";

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const CODE_SPAN = /(`+)(.+?)\1(?!`)/g;

/** The built-in twin text of the directives whose HTML shows words the comment alone would lose. */
const LABELS = {
  tab: (parsed) => (parsed.colon && parsed.text ? `**${parsed.text}**` : null),
  prompt: (parsed) => (parsed.colon && parsed.text ? `**Prompt: ${parsed.text}**` : null),
  "model-view": () => "**What the model sees** (captured from the scripted model in CI):",
  learn: () => "**You will learn:**",
  glance: () => "**At a glance:**"
};

let hooks = new Map();

/**
 * Import the directive modules and collect their `twin` hooks. Call before rendering twins.
 * `directory` (a directory URL) replaces blocks/directives/, for tests.
 */
export async function loadTwinHooks(directory = new URL("../blocks/directives/", import.meta.url)) {
  const entries = await discover(directory, "directive");
  const found = new Map();
  // The file tree and the computed diff draw text the twin must carry too; their modules export
  // the text (`treeText`, `diffText`), so the twin prints exactly what the page shows.
  const exported = async (file, name) => {
    try {
      return (await import(new URL(file, directory).href))[name] ?? null;
    } catch {
      return null;
    }
  };
  const treeText = await exported("tree.mjs", "treeText");
  const diffText = await exported("diff-of.mjs", "diffText");
  const fence = "```";
  const fenced = (info, text) => [`${fence}${info}`, ...text.split("\n"), fence];
  if (treeText) {
    found.set("tree", (parsed, { repoRoot }) => {
      const tree = parsed.colon && parsed.text ? treeText(repoRoot, parsed.text) : { error: "no path" };
      return tree.error ? null : fenced(`text title="${parsed.text.replace(/\/+$/, "")}/"`, tree.text);
    });
  }
  if (diffText) {
    found.set("diff-of", (parsed, { repoRoot }) => {
      const [before, after, extra] = parsed.text.split(/\s+/);
      const diff = before && after && !extra ? diffText(repoRoot, before, after) : { error: "two paths" };
      return diff.error ? null : fenced(`diff title="${diff.before} → ${diff.after}"`, diff.text);
    });
  }
  for (const { value } of entries) if (typeof value.twin === "function") for (const name of value.names) found.set(name, value.twin);
  hooks = found;
  return hooks;
}

/** Remove the HTML comments on one line of prose. `opens`: an unclosed `<!--` hides the lines after it. */
function stripComments(text) {
  const spans = [];
  let masked = text.replace(CODE_SPAN, (span) => `\u0000${spans.push(span) - 1}\u0000`);
  masked = masked.replace(/<!--[\s\S]*?-->/g, "");
  const open = masked.indexOf("<!--");
  const opens = open >= 0;
  if (opens) masked = masked.slice(0, open);
  return { masked, spans, opens };
}

const unmask = (masked, spans) => masked.replace(/\u0000(\d+)\u0000/g, (_match, index) => spans[Number(index)]);

/** A mermaid fence's alt text: `title="…"` in its info string, else its accTitle, plus any accDescr. */
function diagramText(info, body) {
  const title = /\btitle=(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(info);
  const read = (key) => body.map((line) => new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`).exec(line)?.[1]?.trim()).find(Boolean) ?? null;
  const name = title ? (title[1] ?? title[2] ?? title[3]).trim() : read("accTitle");
  const description = read("accDescr");
  if (!name && !description) return null;
  return `**Diagram:** ${[name, description].filter(Boolean).map((part) => part.replace(/[.\s]+$/, "")).join(". ")}.`;
}

const renderers = new WeakMap();

/** The twin renderer for one build (cached per build: it caches file reads). */
export function twinRenderer(site) {
  if (!renderers.has(site)) renderers.set(site, createTwinRenderer(site));
  return renderers.get(site);
}

function createTwinRenderer({ pages, config, repoRoot, gate }) {
  const { baseUrl = "", repoUrl, repoRef, repoPublic = false } = config;
  const bySource = new Map(pages.map((page) => [page.sourcePath, page]));
  const kinds = new Map();
  const files = new Map();

  function kind(relative) {
    if (!kinds.has(relative)) {
      let found = null;
      try {
        const stat = statSync(path.join(repoRoot, relative));
        found = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : null;
      } catch {
        found = null;
      }
      kinds.set(relative, found);
    }
    return kinds.get(relative);
  }

  function fileLines(relative) {
    if (!files.has(relative)) {
      let lines = null;
      try {
        lines = toLines(readFileSync(path.join(repoRoot, relative), "utf8"));
      } catch {
        lines = null;
      }
      files.set(relative, lines);
    }
    return files.get(relative);
  }

  /** The lines an include marker names, or null when they cannot be read (the page's copy is kept). */
  function included(marker) {
    const lines = fileLines(marker.path);
    if (!lines) return null;
    if (marker.start === null) return lines;
    if (marker.start < 1 || marker.end < marker.start || marker.end > lines.length) return null;
    return lines.slice(marker.start - 1, marker.end);
  }

  /**
   * Where a link written on `page` goes: `{ kind: "page", page, anchor }` for a built page,
   * `"asset"` / `"repo"` with the repo-relative `target`, `"self"` for a same-page anchor,
   * and `"other"` for a URL with a scheme, an absolute path or something that does not exist.
   */
  function locate(page, href) {
    if (SCHEME.test(href) || href.startsWith("//")) return { kind: "other" };
    const hashAt = href.indexOf("#");
    const pathPart = (hashAt >= 0 ? href.slice(0, hashAt) : href).split("?")[0];
    const anchor = hashAt >= 0 ? href.slice(hashAt) : "";
    if (pathPart === "") return { kind: "self", anchor };
    if (pathPart.startsWith("/")) return { kind: "other" };
    let decoded;
    try {
      decoded = decodeURIComponent(pathPart);
    } catch {
      return { kind: "other" };
    }
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(page.sourcePath), decoded));
    if (joined === ".." || joined.startsWith("../")) return { kind: "other" };
    const target = joined.replace(/\/+$/, "").replace(/^\.$/, "");
    const found = kind(target);
    const prefix = target === "" ? "" : `${target}/`;
    const targetPage =
      bySource.get(target) ?? (found === "dir" ? (bySource.get(`${prefix}README.md`) ?? bySource.get(`${prefix}index.md`)) : null);
    if (targetPage) return { kind: "page", page: targetPage, anchor, target, found };
    if (found === null) return { kind: "other" };
    return { kind: "repo", target, found, anchor };
  }

  function resolve(page, fromPath, href, image) {
    const where = locate(page, href);
    const own = `${page.slug}.md`;
    if (where.kind === "self") return fromPath === own ? href : `${siteHref(fromPath, own, baseUrl)}${where.anchor}`;
    if (where.kind === "page" && !image) return `${siteHref(fromPath, `${where.page.slug}.md`, baseUrl)}${where.anchor}`;
    if (!image && repoPublic !== true && !SCHEME.test(href) && !href.startsWith("//") && isRepoPublicLink(href)) return null;
    if (where.kind === "other") return href; // a broken link is written only under --keep-going: leave it as the author wrote it
    if (image && gate?.assets?.has(where.target)) return siteHref(fromPath, `assets/${where.target}`, baseUrl);
    if (!where.found) return href;
    return `${repoUrl}/${where.found === "dir" ? "tree" : "blob"}/${repoRef}/${encodePath(where.target)}${where.anchor ?? ""}`;
  }

  /** Images, then links, with the renderer's patterns (blocks/_inline.mjs); a rewritten image is parked so the link pass skips it. */
  function rewriteLinks(page, fromPath, masked) {
    const images = [];
    return masked
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_match, alt, src) => `\u0001${images.push(`![${alt}](${resolve(page, fromPath, src, true)})`) - 1}\u0001`)
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, text, href) => {
        const resolved = resolve(page, fromPath, href, false);
        if (resolved !== null) return `[${text}](${resolved})`;
        // A label at the start of a line must not become a Markdown block.
        return /^(?:[ \t#>*+\-=~`_]|\d+[.)]\s)/.test(text) ? `<span>${text}</span>` : text;
      })
      .replace(/\u0001(\d+)\u0001/g, (_match, index) => images[Number(index)]);
  }

  /**
   * The twin body of `page`, as written into the file at `fromPath` (a path from the site
   * root; by default the twin's own `<slug>.md`). Ends with one newline.
   */
  function twin(page, fromPath = `${page.slug}.md`) {
    const out = [];
    const push = (line) => {
      if (line.trim() === "" && (out.length === 0 || out[out.length - 1] === "")) return;
      out.push(line.trim() === "" ? "" : line);
    };
    const block = (lines) => {
      push("");
      out.push(...lines); // written as given: a hook's fence may hold blank or space-only lines
      push("");
    };
    const lines = toLines(page.markdown);
    let fence = null;
    let skipBody = false;
    let include = null;
    let inComment = false;
    let chip = null; // an `<!-- evidence: x -->` waiting for its heading
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (fence) {
        if (isFenceCloser(line, fence)) {
          out.push(line);
          fence = null;
          skipBody = false;
        } else if (!skipBody) {
          out.push(line);
        }
        continue;
      }
      let text = line;
      if (inComment) {
        const close = text.indexOf("-->");
        if (close < 0) continue;
        inComment = false;
        text = text.slice(close + 3);
        if (text.trim() === "") continue;
      }
      const opener = text === line ? fenceOpener(line) : null;
      if (opener) {
        if (opener.language.toLowerCase() === "mermaid") {
          const body = [];
          for (let at = index + 1; at < lines.length && !isFenceCloser(lines[at], opener); at += 1) body.push(lines[at]);
          const alt = diagramText(opener.info, body);
          if (alt) block([alt]);
        }
        const code = include ? included(include) : null;
        if (code) {
          const range = include.start === null ? "" : `#L${include.start}-L${include.end}`;
          const titled = opener.language && !/\btitle=/.test(opener.info);
          out.push(titled ? `${line.trimEnd()} title="${include.path}${range}"` : line);
          const indent = " ".repeat(opener.indent);
          for (const codeLine of code) out.push(codeLine === "" ? "" : `${indent}${codeLine}`);
          skipBody = true;
        } else {
          out.push(line);
        }
        include = null;
        fence = opener;
        continue;
      }
      const marker = readMarker(text);
      if (marker) {
        if (marker.kind === "include") include = marker.malformed ? null : marker;
        if (marker.kind === "output-of" && marker.target) block(["Output (checked in CI):"]);
        continue;
      }
      const parsed = text === line ? parseDirective(line) : null;
      if (parsed) {
        const hook = hooks.get(parsed.name);
        const given = hook
          ? hook(parsed, { page, lines, index, repoRoot, fromPath, link: (href) => resolve(page, fromPath, href, false) })
          : null;
        if (given) {
          const written = Array.isArray(given) ? given : given.lines;
          block(written ?? []);
          if (!Array.isArray(given) && Number.isInteger(given.next) && given.next > index) index = given.next - 1;
          continue;
        }
        if (!parsed.closing && parsed.name === "evidence" && Object.hasOwn(EVIDENCE, parsed.text)) {
          chip = `*Evidence: ${EVIDENCE[parsed.text].text}.*`;
          continue;
        }
        const label = !parsed.closing && LABELS[parsed.name] ? LABELS[parsed.name](parsed) : null;
        if (label) {
          block([label]);
          continue;
        }
      }
      if (text.trim() === "") {
        push("");
        continue;
      }
      include = null; // a marker belongs to a fence only across blank lines and other markers
      const { masked, spans, opens } = stripComments(text);
      inComment = opens;
      if (masked.trim() === "") continue;
      push(unmask(rewriteLinks(page, fromPath, masked), spans).trimEnd());
      if (chip && headingOf(masked.trim())) {
        block([chip]);
        chip = null;
      }
    }
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return `${out.join("\n")}\n`;
  }

  /** The built page a link written on `page` points at, with its `#anchor` (or ""), or null. */
  function linkedPage(page, href) {
    const where = locate(page, href);
    return where.kind === "page" ? { page: where.page, anchor: where.anchor } : null;
  }

  return { twin, linkedPage, link: (page, fromPath, href) => resolve(page, fromPath, href, false) };
}
