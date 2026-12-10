/**
 * The members of a declaration, whatever form it has (fix round 3, finding 1), at every depth (fix
 * round 5, finding F1).
 *
 * A declaration (lib/api-report-model.mjs) is one or more statements of one name: an interface, a
 * class, an object type, a function whose parameter is an object literal, overloads, an interface
 * with a namespace of the same name. Each statement's members are read at every depth
 * (lib/api-member-tree.mjs): the arms of a union, a literal in a header, and the literal a member's
 * own type spells out each have their members, under paths like `Thing.(2).text` and
 * `Thing.run.text`. A declaration's members are the union of its statements' members, in four groups
 * by what the statement declares: `type` (an interface, a type alias, a class, an enum: the members
 * of the type), `value` (a const, let or var: the members of the value), `function` (the literals a
 * function's signature spells out) and `namespace` (what a namespace or module of the name declares).
 * A statement without a literal (`type Thing = Pick<Base, "id">`, `function f(): void;`) contributes
 * none: what it reaches cannot be read from the report.
 *
 * So the member comparison always runs, whatever form either side has: a member key on the old side
 * that is missing on the new side is `removed`, which no `api-compatible` note waives and the
 * release dry-run holds to the deprecation window. A change of form alone (`interface -> type`,
 * `class -> abstract class`, a namespace added) is a change of the declaration's shell: its headers,
 * its tails and its statements that have no body. A declaration that moves between groups (an
 * interface that becomes a function) loses the members of the old group.
 *
 * Overloads are signatures of one name, not members: dropping one is a change of the shell, which
 * needs a major for a stable name unless a reviewed note says the remaining signatures accept every
 * call the old ones did (an `f(a: string)` and `f(a: number)` merged into `f(a: string | number)`).
 * The overloads of one member are one member in the same way, and so are the members of their
 * literals: a member gone from every overload is removed, gone from some is a change of the member.
 */

// Kinds whose members callers write: an interface is implemented, an object type is built. An
// exported `let` or `var` is not among them: an imported binding is read-only to its importer.
const REQUIRED_MEMBER_BREAKS = new Set(["interface", "type"]);
// A member an abstract class declares `abstract` (after any access modifier) every subclass writes.
const ABSTRACT_MEMBER = /^(?:(?:public|protected|private|static|readonly|override|declare)\s+)*abstract\s/;
const GROUP_OF_KIND = new Map([
  ["namespace", "namespace"],
  ["module", "namespace"],
  ["const", "value"],
  ["let", "value"],
  ["var", "value"],
  ["function", "function"]
]);
const NO_MEMBERS = new Map();
// A property callers can assign (no `readonly`): a literal in its type is one callers write.
const MUTABLE_PROPERTY = /^(?!(?:\w+\s+)*readonly\s)(?:(?:public|protected|private|static|declare|override|accessor)\s+)*(?:#?[A-Za-z_$][\w$]*|"[^"]*"|'[^']*'|\[[^\]]*\])\??:/;
// A nested declaration of a type (inside a namespace): callers implement or build what it declares.
const NESTED_TYPE = /^(?:export\s+)?(?:declare\s+)?(?:interface|type)\s/;

/**
 * Whether the `{` that ends a declaration's first line opens an input position, where a new required
 * member stops existing callers compiling: a parameter (`function connect(options: {`, `const run:
 * (options: {`) or a type parameter's constraint (`function f<T extends {`). In output position (a
 * return type `): {` or `Promise<{`, a const's value type) a new member only gives callers more. A
 * callback's parameter (`(cb: (event: {`) counts as input too: stricter than it needs to be, never
 * looser.
 */
export function opensInputPosition(header) {
  const text = header.slice(0, header.lastIndexOf("{"));
  let parens = 0;
  let angles = 0;
  let sawParameters = false;
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(") {
      parens += 1;
      sawParameters = true;
    } else if (char === ")") parens -= 1;
    else if (char === "=" && text[index + 1] === ">") index += 1;
    else if (char === "<") angles += 1;
    else if (char === ">") angles -= 1;
  }
  return parens > 0 || (angles > 0 && !sawParameters);
}

/** A statement's text without `export` and `declare`: whether a name is exported is its binding's business. */
export function statementText(text) {
  return text.split("\n").map((line) => (/^\S/.test(line) ? line.replace(/^(?:export\s+)?(?:declare\s+)?/, "") : line)).join("\n");
}

function groupOf(statement) {
  return GROUP_OF_KIND.get(statement.kind) ?? "type";
}

/**
 * Whether callers write member `member` of one statement (`written`: the flags of the members
 * before it, owners first): at the top, a member of an interface or type (callers build it or
 * implement it), of a literal in input position (a parameter, a type parameter's constraint), or an
 * abstract member of an abstract class; deeper, a member of a literal its owner's callers write, of a
 * literal in input position within its owner (`run(input: {`), of a mutable property's type, or of a
 * type a namespace declares.
 */
function writtenByCallers(statement, member, written) {
  if (member.owner === null) {
    return REQUIRED_MEMBER_BREAKS.has(statement.kind) || opensInputPosition(member.opener) || (statement.kind === "abstract class" && ABSTRACT_MEMBER.test(member.code));
  }
  return Boolean(written.get(member.owner)) || opensInputPosition(member.opener) || MUTABLE_PROPERTY.test(member.ownerText) || NESTED_TYPE.test(member.ownerText);
}

/**
 * Map group -> Map memberPath -> { key, name, owner, body, opener, shape, variants, lines, optional,
 * tags, code, writtenByCallers, tagged, deprecated }. A path two statements of one group share is
 * one member: its code joins both, its tags are their union, it is optional only when both say so,
 * and written by callers when either statement is. As TypeScript reads a deprecation of merged
 * declarations, it counts only when every statement that declares the member makes it: `tagged` when
 * each tags the member itself (what the diff reports as `deprecated`), `deprecated` when each tags
 * the member, a member it is nested in, or is itself deprecated (what the release dry-run's
 * deprecation window reads).
 */
export function memberGroups(declaration) {
  const groups = new Map();
  for (const statement of declaration.statements) {
    if (!statement.body) continue;
    const group = groupOf(statement);
    if (!groups.has(group)) groups.set(group, new Map());
    const members = groups.get(group);
    const statementDeprecated = statement.tags.has("@deprecated");
    const written = new Map();
    const deprecatedHere = new Map();
    for (const [key, member] of statement.body.members) {
      const writtenHere = writtenByCallers(statement, member, written);
      written.set(key, writtenHere);
      const tagged = member.tags.has("@deprecated");
      const deprecated = statementDeprecated || tagged || (member.owner !== null && Boolean(deprecatedHere.get(member.owner)));
      deprecatedHere.set(key, deprecated);
      const previous = members.get(key);
      if (!previous) {
        members.set(key, { ...member, tags: new Set(member.tags), writtenByCallers: writtenHere, tagged, deprecated });
        continue;
      }
      previous.code = `${previous.code}\n${member.code}`;
      previous.shape = `${previous.shape}\n${member.shape}`;
      previous.variants += member.variants;
      previous.bodies = Math.max(previous.bodies, member.bodies);
      previous.lines = null;
      for (const tag of member.tags) previous.tags.add(tag);
      previous.optional = previous.optional && member.optional;
      previous.writtenByCallers = previous.writtenByCallers || writtenHere;
      previous.tagged = previous.tagged && tagged;
      previous.deprecated = previous.deprecated && deprecated;
    }
  }
  return groups;
}

/** How many literals the statements of `group` open at their top level (the most any one opens). */
export function topLevelBodies(declaration, group) {
  return Math.max(0, ...declaration.statements.filter((statement) => statement.body && groupOf(statement) === group).map((statement) => statement.body.bodies));
}

export function membersIn(groups, group) {
  return groups.get(group) ?? NO_MEMBERS;
}

/** What a declaration is without its members: each statement's header and tail, or its whole text when it has no body. */
export function declarationShell(declaration) {
  return declaration.statements
    .map((statement) => (statement.body ? `${statementText(statement.body.header)}\n${statement.body.tail}` : statementText(statement.code)))
    .join("\n");
}

/** The form of a declaration, for a finding's detail: `interface`, `interface + namespace`, `function + function`. */
export function declarationForm(declaration) {
  return declaration.statements.map((statement) => statement.kind).join(" + ");
}

/** Whether a whole declaration was deprecated: every statement of the name carries `@deprecated`. */
export function declarationDeprecated(declaration) {
  return declaration.statements.every((statement) => statement.tags.has("@deprecated"));
}

/** Whether member `key` of a declaration was deprecated in every group that declares it; false when none does. */
export function memberDeprecated(declaration, key) {
  const declaring = [...memberGroups(declaration).values()].map((members) => members.get(key)).filter(Boolean);
  return declaring.length > 0 && declaring.every((member) => member.deprecated);
}
