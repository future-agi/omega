/**
 * A literal and the named type it became, compared member by member (fix round 5, finding A6).
 *
 * Extracting an object literal into a named type (`connect(options: { a; b? })` becomes
 * `connect(options: ConnectOptions)` with `interface ConnectOptions { a; b? }`), or inlining one, keeps
 * every member. Read literally, the side with the name has no members there, so each member of the
 * literal would be `removed`, which no note waives. This module puts the named type's members back
 * where the literal was, for the member comparison only: the member findings then say what really
 * changed (a member ConnectOptions lacks is still `removed`, a required one it adds `added-required`),
 * and the text change itself stays a `changed` finding of the declaration or of the member, which
 * needs a major or a reviewed `api-compatible` note like any other.
 *
 * It applies only to the plain case, and anything else leaves the removals standing (fail closed):
 *   - both declarations are one statement each;
 *   - the two texts of the declaration, or of one member (merged from one statement only), are equal
 *     except that one literal `{…}` on one side is a bare identifier on the other (not `Partial<N>`,
 *     not `N<T>`, not with another edit in the same text: make an extraction its own change);
 *   - the identifier names, in the same report as the side that has it, a declaration that is exactly
 *     `interface N {…}` or `type N = {…};`: one statement, no type parameters, no heritage, not
 *     `@deprecated`, and not the declaration being compared;
 *   - neither compared statement declares a type parameter of that name (lib/type-parameters.mjs):
 *     in `connect<N>(options: N)` the name is the type parameter, not the report's `N` (fix round 6,
 *     finding 4).
 * A member of a named type that is inlined and removed in the same release reads as never deprecated
 * in the release dry-run (its deprecation was on the named type): deprecate and remove such a member
 * in separate releases.
 */

import { BODY, readStatement } from "./api-member-tree.mjs";
import { typeParameterNames } from "./type-parameters.mjs";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const MAX_LIFTS = 16;
const stripExport = (line) => line.replace(/^(?:export\s+)?(?:declare\s+)?/, "");

/** The member lines of `name` when it is exactly `interface name {…}` or `type name = {…};` in `report`. */
function literalLinesOf(report, name, compared) {
  if (!report || name === compared) return null;
  const declaration = report.declarations.get(name);
  if (!declaration || declaration.statements.length !== 1) return null;
  const [statement] = declaration.statements;
  const body = statement.body;
  if (!body || statement.tags.has("@deprecated") || body.own.length !== 2) return null;
  const lines = statement.code.split("\n");
  if (body.ownLines[1] !== lines.length - 1) return null;
  const header = stripExport(body.header);
  const plain = (header === `interface ${name} {` && body.own[1] === "}") || (header === `type ${name} = {` && body.own[1] === "};");
  return plain ? lines.slice(1, -1) : null;
}

/** Where `named` is `literal` with one of its literals replaced by a bare identifier: { offset, name }. */
function swapOf(literal, named) {
  for (let at = literal.indexOf(BODY); at !== -1; at = literal.indexOf(BODY, at + 1)) {
    const prefix = literal.slice(0, at);
    const suffix = literal.slice(at + BODY.length);
    if (named.length <= prefix.length + suffix.length || !named.startsWith(prefix) || !named.endsWith(suffix)) continue;
    const name = named.slice(prefix.length, named.length - suffix.length);
    if (IDENTIFIER.test(name)) return { offset: prefix.length, name };
  }
  return null;
}

/** The comparable texts of a statement: the statement itself (path null) and each member of one variant. */
function textsOf(statement) {
  const lines = statement.code.split("\n");
  const texts = new Map();
  if (!statement.body) {
    texts.set(null, { own: lines, lines: lines.map((_, index) => index), indent: 0 });
    return texts;
  }
  texts.set(null, { own: statement.body.own, lines: statement.body.ownLines, indent: 0 });
  for (const [path, member] of statement.body.members) {
    if (member.variants !== 1) continue;
    texts.set(path, { own: member.code.split("\n"), lines: member.lines, indent: /^ */.exec(lines[member.lines[0]])[0].length });
  }
  return texts;
}

/** The statement's code lines with the identifier at `offset` of `text` replaced by the literal `literalLines`. */
function inline(code, text, offset, name, literalLines) {
  let start = 0;
  for (let index = 0; index < text.own.length; index += 1) {
    const length = text.own[index].length;
    if (offset < start + length) {
      const at = text.lines[index];
      const line = code[at];
      const column = text.indent + offset - start;
      if (line.slice(column, column + name.length) !== name) return null;
      const pad = " ".repeat(text.indent);
      return [...code.slice(0, at), `${line.slice(0, column)}{`, ...literalLines.map((member) => `${pad}${member}`), `${pad}}${line.slice(column + name.length)}`, ...code.slice(at + 1)];
    }
    start += length + 1; // the "…" between two own lines
  }
  return null;
}

function reparse(statement, code) {
  try {
    return { ...statement, code: code.join("\n"), body: readStatement(code) };
  } catch {
    return null;
  }
}

/**
 * The two declarations to compare members of: `before` and `after` themselves, or with each named type
 * that replaced a literal (or that a literal replaced) put back as that literal. `reports` are the
 * reports the two declarations come from. A member whose own text named the type keeps its original
 * text, so the change of text is still reported.
 */
export function withNamedTypesInlined(before, after, reports) {
  if (before.statements.length !== 1 || after.statements.length !== 1) return { before, after };
  const sides = { before: { statement: before.statements[0], report: reports.before, kept: new Map() }, after: { statement: after.statements[0], report: reports.after, kept: new Map() } };
  const shadowed = new Set([...typeParameterNames(before.statements[0].code), ...typeParameterNames(after.statements[0].code)]);
  for (let lift = 0; lift < MAX_LIFTS; lift += 1) {
    const was = textsOf(sides.before.statement);
    const is = textsOf(sides.after.statement);
    let applied = false;
    for (const [path, old] of was) {
      const next = is.get(path);
      if (!next) continue;
      const oldShape = old.own.join("…");
      const newShape = next.own.join("…");
      if (oldShape === newShape) continue;
      // The literal on the old side and the name on the new (an extraction), or the reverse (an inlining).
      for (const [namedSide, namedText, swap] of [["after", next, swapOf(oldShape, newShape)], ["before", old, swapOf(newShape, oldShape)]]) {
        if (!swap || shadowed.has(swap.name)) continue;
        const target = sides[namedSide];
        const literalLines = literalLinesOf(target.report, swap.name, (namedSide === "after" ? after : before).name);
        if (!literalLines) continue;
        const code = inline(target.statement.code.split("\n"), namedText, swap.offset, swap.name, literalLines);
        const statement = code && reparse(target.statement, code);
        if (!statement?.body) continue;
        if (path !== null && !target.kept.has(path)) target.kept.set(path, namedText.own.join("\n"));
        target.statement = statement;
        applied = true;
        break;
      }
      if (applied) break;
    }
    if (!applied) break;
  }
  const rebuilt = (declaration, side) => {
    if (side.statement === declaration.statements[0]) return declaration;
    for (const [path, code] of side.kept) {
      const member = side.statement.body.members.get(path);
      if (member) side.statement.body.members.set(path, { ...member, code });
    }
    return { ...declaration, code: side.statement.code, body: side.statement.body, statements: [side.statement] };
  };
  return { before: rebuilt(before, sides.before), after: rebuilt(after, sides.after) };
}
