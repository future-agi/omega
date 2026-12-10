/**
 * Every member of one statement of an API report, at every depth (fix round 5, finding F1).
 *
 * API Extractor prints an object literal over several lines: the line that opens it ends with `{`,
 * its members sit four spaces deeper, and the line that closes it starts with `}` at the opener's
 * indentation. A statement is therefore a tree. A node is a member (or the statement itself): its
 * own lines are the lines at its indentation, and every own line but the last ends with `{` and opens
 * a body, whose members are the nodes four spaces deeper. That covers every place a literal sits: the
 * arms of a union or an intersection (`} | {`), a type parameter's constraint or default (`<T extends
 * {`, `get<T = {`), a heritage type argument (`extends Base<{`), a return type after a parameter
 * (`}): {`), and a member's own type (`readonly options: {`, `run(input: {`).
 *
 * Each member gets a path: its own key (lib/api-report-model.mjs `memberKey`) under its owner's path.
 * The first body of a node is unlabeled and every later one is labeled by position, so `Thing.id` is
 * a member of Thing's first literal, `Thing.(2).text` of its second (a union's second arm), and
 * `Thing.run.text` a member of the literal `run` takes. Reordering arms renumbers them: that reads as
 * removals, which fails closed. Members of one path in one body (overloads) are one member.
 *
 * A line this reading cannot place (deeper than a member, or a body that never closes) is an error,
 * never skipped: a member the gate cannot see is a member it cannot hold to the policy.
 *
 * Output, per statement with a body (`readStatement`): { header, tail, own, members }, where `own`
 * is the statement's own lines (indentation 0), `header` the first, `tail` the rest joined, and
 * `members` a Map path -> { key, name, optional, tags:Set, code, shape, owner, body, opener,
 * ownerText, variants, lines, bodies }. `code` is the member's own lines (its literals' members are their
 * own entries), `shape` the same lines joined by `…` (each `{…}` a body), `owner` the owner's path
 * (null for the statement), `body` the index of the literal it is in, `opener` the owner's text up to
 * that literal's `{`, `ownerText` the owner's first own line, `variants` how many members were merged
 * into the path, `lines` the indexes of its own lines in the statement, and `bodies` how many
 * literals its own lines open. The statement's tree also has `ownLines`, `shape` and `bodies`.
 */

// Modifiers before a member's name; the declaration keywords cover a namespace's nested statements.
const MEMBER_MODIFIERS = /^(?:(?:readonly|static|protected|private|public|abstract|override|declare|async|accessor|get|set|export|function|const|let|var|type|interface|class|enum|namespace)\s+)+/;
const TAG = /@[A-Za-z]+/g;
export const BODY = "{…}";

/** A comment line with `(undocumented)` removed; null when nothing is left to keep. */
export function normalizeComment(line) {
  const text = line.trim();
  if (/^\/\/\s*Warning:/.test(text)) return null;
  const cleaned = text.replace(/\s*\(undocumented\)/g, "").replace(/\s+$/, "");
  return /^\/\/\s*$/.test(cleaned) ? null : cleaned;
}

export function tagsOf(commentLines) {
  const tags = new Set();
  for (const line of commentLines) for (const tag of line.match(TAG) ?? []) tags.add(tag);
  return tags;
}

/**
 * The member key of a class or interface member line (indentation already removed). A static member
 * of a class is `(name:static)`, TSDoc's declaration-reference form, so dropping `static run` while
 * the instance `run` stays is the removal of `(run:static)`.
 */
export function memberKey(line) {
  const modifiers = MEMBER_MODIFIERS.exec(line)?.[0] ?? "";
  const own = keyOf(line.slice(modifiers.length));
  return /(?:^|\s)static\s/.test(modifiers) ? { ...own, key: `(${own.key}:static)` } : own;
}

function keyOf(text) {
  if (/^constructor\s*\(/.test(text)) return { key: "constructor", optional: false };
  if (/^new\s*[(<]/.test(text)) return { key: "new()", optional: false };
  if (/^[(<]/.test(text)) return { key: "()", optional: false };
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    const inner = text.slice(1, close === -1 ? undefined : close);
    const optional = close !== -1 && text[close + 1] === "?";
    return { key: /:/.test(inner) && !/^Symbol\./.test(inner) ? `[index ${inner.split(":").slice(1).join(":").trim()}]` : `[${inner}]`, optional };
  }
  const quoted = /^(["'])((?:\\.|(?!\1).)*)\1(\??)/.exec(text);
  if (quoted) return { key: quoted[2], optional: quoted[3] === "?" };
  const named = /^(#?[A-Za-z_$][\w$]*)(\??)/.exec(text);
  if (named) return { key: named[1], optional: named[2] === "?" };
  return { key: text.trim().slice(0, 40), optional: false };
}

const indentOf = (line) => /^ */.exec(line)[0].length;

/**
 * A line's code with its comments removed (a whole-line `//` comment, and `/* *\/` comments, which the
 * TypeScript emitter keeps inside a union), and whether a block comment is still open after it. A
 * comment never opens a literal, whatever it ends with.
 */
export function codeOfLine(line, inComment = false) {
  if (!inComment && line.trimStart().startsWith("//")) return { code: "", inComment: false };
  let code = "";
  let quote = null;
  let open = inComment;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (open) {
      if (char === "*" && line[index + 1] === "/") {
        open = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      code += char;
      if (char === "\\") {
        code += line[index + 1] ?? "";
        index += 1;
      } else if (char === quote) quote = null;
      continue;
    }
    if (char === "/" && line[index + 1] === "*") {
      open = true;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    code += char;
  }
  return { code: code.replace(/\s+$/, ""), inComment: open };
}

function placeError(lines, index, why) {
  return new Error(`cannot place line ${index + 1} of the statement ${JSON.stringify((lines[0] ?? "").slice(0, 80))} (${why}): ${JSON.stringify((lines[index] ?? "").trim().slice(0, 80))}`);
}

// A line that continues a member's type rather than starting a member: a union or intersection
// operator, or a comment the emitter kept inside the type.
const CONTINUATION = /^(?:\||&|\/\*|\*)/;

/**
 * The node whose first own line is lines[index], at `indent`: { own, ownCode, ownLines, bodies, openers, end }.
 * The statement itself (`root`) owns every line at indentation 0; a member owns the lines that close
 * its literals and the continuation lines after them.
 */
function readNode(lines, index, indent, root = false) {
  const own = [];
  const ownCode = [];
  const ownLines = [];
  const bodies = [];
  const openers = []; // for each body, the index in `own` of the line that opened it
  let inComment = false;
  const take = (at) => {
    const text = lines[at].slice(indent);
    const read = codeOfLine(text, inComment);
    own.push(text);
    ownCode.push(read.code);
    ownLines.push(at);
    inComment = read.inComment;
  };
  take(index);
  let at = index + 1;
  for (;;) {
    if (!inComment && ownCode[ownCode.length - 1].endsWith("{")) {
      const opened = ownLines[ownLines.length - 1];
      const body = readBody(lines, at, indent + 4);
      const closer = lines[body.end];
      if (closer === undefined) throw placeError(lines, opened, "its literal never closes");
      if (indentOf(closer) !== indent || !closer.slice(indent).startsWith("}")) throw placeError(lines, body.end, `expected the \`}\` that closes the literal opened on line ${opened + 1}`);
      bodies.push(body.members);
      openers.push(own.length - 1);
      take(body.end);
      at = body.end + 1;
      continue;
    }
    const next = lines[at];
    if (next === undefined || next.trim() === "") break;
    // After a comment the emitter may indent a literal's opening brace alone on its line; its members
    // still sit four spaces deeper than the node and its `}` at the node's indentation.
    const lone = next.trim() === "{" && indentOf(next) >= indent;
    if (!lone && indentOf(next) !== indent) break;
    if (!(lone || root || inComment || CONTINUATION.test(next.slice(indent)))) break;
    take(at);
    at += 1;
  }
  return { own, ownCode, ownLines, bodies, openers, end: at };
}

/** The members of a literal whose members sit at `indent`, from lines[index] to the line that closes it. */
function readBody(lines, index, indent) {
  const members = [];
  let pending = [];
  let at = index;
  while (at < lines.length) {
    const line = lines[at];
    if (line.trim() === "") {
      at += 1;
      continue;
    }
    const lineIndent = indentOf(line);
    if (lineIndent < indent) break;
    if (lineIndent > indent) throw placeError(lines, at, `deeper than a member at ${indent} spaces`);
    const text = line.slice(indent);
    if (text.startsWith("//")) {
      const kept = normalizeComment(text);
      if (kept) pending.push(kept);
      at += 1;
      continue;
    }
    if (text.startsWith("}")) throw placeError(lines, at, "a `}` where a member was expected");
    if (CONTINUATION.test(text)) throw placeError(lines, at, "a continuation where a member was expected");
    const node = readNode(lines, at, indent);
    members.push({ ...memberKey(text), tags: tagsOf(pending), node });
    pending = [];
    at = node.end;
  }
  return { members, end: at };
}

/** The path of member `key` in body `body` of the node at `owner` (null: the statement). */
export function memberPath(owner, body, key) {
  const label = body === 0 ? "" : `(${body + 1}).`;
  return owner === null ? `${label}${key}` : `${owner}.${label}${key}`;
}

/** The code of a node's own lines up to and including the `{` that opens its body `body`. */
function openerOf(node, body) {
  return node.ownCode.slice(0, node.openers[body] + 1).join("…");
}

function flatten(node, owner, members) {
  node.bodies.forEach((body, index) => {
    const opener = openerOf(node, index);
    for (const member of body) {
      const path = memberPath(owner, index, member.key);
      const entry = { key: path, name: member.key, optional: member.optional, tags: member.tags, code: member.node.own.join("\n"), shape: member.node.own.join("…"), owner, body: index, opener, ownerText: node.own[0], variants: 1, lines: member.node.ownLines, bodies: member.node.bodies.length };
      const previous = members.get(path);
      if (previous) {
        previous.code = `${previous.code}\n${entry.code}`;
        previous.shape = `${previous.shape}\n${entry.shape}`;
        for (const tag of entry.tags) previous.tags.add(tag);
        previous.optional = previous.optional && entry.optional;
        previous.variants += 1;
        previous.bodies = Math.max(previous.bodies, entry.bodies);
        previous.lines = [...previous.lines, ...entry.lines];
      } else members.set(path, entry);
      flatten(member.node, path, members);
    }
  });
}

/**
 * The tree of a statement's code lines (indentation 0 for its own lines), or null when no line of it
 * opens a literal. Throws when a line cannot be placed.
 */
export function readStatement(codeLines) {
  if (codeLines.length === 0) return null;
  const root = readNode(codeLines, 0, 0, true);
  if (root.end < codeLines.length) throw placeError(codeLines, root.end, "after the statement's last line");
  if (root.bodies.length === 0) return null;
  const members = new Map();
  flatten(root, null, members);
  return { header: root.own[0], tail: root.own.slice(1).join("\n"), own: root.own, ownLines: root.ownLines, shape: root.own.join("…"), bodies: root.bodies.length, members };
}
