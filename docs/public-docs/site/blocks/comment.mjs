/**
 * @module blocks/comment
 *
 * HTML comments. They are dropped from the page, the same as on GitHub, with one
 * exception: provenance markers caption the fenced block that follows them.
 *
 *   <!-- include: <path>[#L<start>-L<end>] -->   Source: <link>
 *   <!-- verified-by: <script> -->               Verified by: <link>
 *
 * Several markers may be stacked (an include and a verified-by); they are handed to
 * the next block as `pending`, and blocks/code.mjs renders their captions. Any other
 * comment ends the stack. Each marker is resolved, and so checked, the moment it is
 * read, whether or not a fence follows it: a marker that loses its fence must still
 * name a real file, the same as in scripts/check-public-docs.mjs. Text after the
 * closing `-->` is kept and rendered.
 */

/** A provenance marker, resolved through `options.sourceResolver` (the link gate). */
function readProvenance(kind, target, options) {
  const href = typeof options.sourceResolver === "function" ? options.sourceResolver(kind, target) : null;
  return { kind, target, href };
}

export const block = {
  name: "comment",
  order: 10,
  read({ lines, index, line, options, provenance }) {
    if (!/^\s*<!--/.test(line)) return null;
    let buffer = line.slice(line.indexOf("<!--"));
    let end = index;
    while (!buffer.includes("-->") && end + 1 < lines.length) {
      end += 1;
      buffer += `\n${lines[end]}`;
    }
    const close = buffer.indexOf("-->");
    const comment = close >= 0 ? buffer.slice(4, close) : buffer.slice(4);
    const rest = close >= 0 ? buffer.slice(close + 3) : "";
    const marker = /^\s*(include|verified-by):\s*(\S+)\s*$/.exec(comment);
    const pending = marker ? [...(provenance ?? []), readProvenance(marker[1], marker[2], options)] : null;
    if (rest.trim() !== "") {
      lines[end] = rest;
      return { html: null, next: end, pending };
    }
    return { html: null, next: end + 1, pending };
  }
};
