/**
 * Compare two parsed API reports of one entry point and say what changed, item by item.
 *
 * An item is an exported name (`createOmega`), a member of one (`AgentSpec.model`), a re-export
 * (`export { tool }`) or an `export * from` source. Each finding has a `change`:
 *
 *   removed          an exported item, or a member, is gone                      breaking
 *   changed          its text differs (a signature, a type, an extends clause)    breaking
 *   added-required   a required member was added to an interface, an object      breaking
 *                    type, or an object a caller passes (a parameter's inline
 *                    type): every object literal of that type now fails to compile;
 *                    or an abstract member to an abstract class: every subclass does
 *   added            a new exported item, a new optional member, a class method,  addition
 *                    a member of an object a caller receives (a return type)
 *   deprecated       it gained `@deprecated`                                     deprecation
 *   undeprecated     it lost `@deprecated`                                       addition
 *
 * A declaration's members are compared whatever form it has on either side (lib/api-members.mjs):
 * an interface that becomes a type alias, a class, or a merge with a namespace still reports every
 * member it loses as `removed`; the change of form itself is a `changed` of the name.
 *
 * Declarations are compared by name, and every exported name by what it stands for
 * (lib/api-bindings.mjs): its own declaration, an alias of another declaration of the report, a
 * re-export from another module, or `export *`. When a name changes form (a declaration becomes
 * `export { createThing_2 as createThing }`, or a re-export of the declaration that moved to
 * `@omega/core`), the declarations the two forms reach are compared under the exported name, and
 * a name whose declaration cannot be found on either side is `changed`: a move never hides a change.
 * Given the reports of every entry point on both sides (`context`), a forward resolves into the
 * report it names, and a declaration that moved between reports is also compared with every type
 * its text names (lib/api-bindings.mjs `referencedDifference`).
 *
 * A type that the entry point does not export but its signatures reach (API Extractor's forgotten
 * exports) is compared only when it is in both reports: its appearing or disappearing comes with a
 * change to the exported signature that reaches it, which is reported there, or with a move, which
 * the comparison of the moved declaration's referenced types covers.
 */

import { bindingOf, describeBinding, referencedDifference, resolveBinding, sameTarget, starBinding } from "./api-bindings.mjs";
import { declarationDeprecated, declarationForm, declarationShell, memberGroups, membersIn, opensInputPosition, statementText, topLevelBodies } from "./api-members.mjs";
import { withNamedTypesInlined } from "./api-inline-types.mjs";
import { exportedNames, restateDeclaration } from "./api-report-model.mjs";

export { opensInputPosition };

const BREAKING = new Set(["removed", "changed", "added-required"]);

export function isBreaking(change) {
  return BREAKING.has(change);
}

function deprecatedChange(before, after, item, base) {
  const was = before.has("@deprecated");
  const is = after.has("@deprecated");
  if (!was && is) return { ...base, item, change: "deprecated" };
  if (was && !is) return { ...base, item, change: "undeprecated" };
  return null;
}

/** Tags other than `@deprecated`: a change in a release tag (`@public` to `@beta`) is a change. */
function otherTags(tags) {
  return [...tags].filter((tag) => tag !== "@deprecated").sort().join(" ");
}

/**
 * The declaration's own text without its members. One statement with a body on each side, of one
 * kind: its header and the text after its body, each its own finding. Any other pair (a form change,
 * overloads, a namespace merged in, no body): the shell (lib/api-members.mjs), one finding whose
 * detail names the form change when there is one.
 */
function compareShell(before, after, base, findings) {
  const simple = before.statements.length === 1 && after.statements.length === 1 && before.body && after.body && before.kind === after.kind;
  if (simple) {
    if (statementText(before.body.header) !== statementText(after.body.header)) findings.push({ ...base, item: after.name, change: "changed", detail: "header" });
    if (before.body.tail !== after.body.tail) findings.push({ ...base, item: after.name, change: "changed", detail: "after the body" });
    return;
  }
  if (declarationShell(before) === declarationShell(after)) return;
  const was = declarationForm(before);
  const is = declarationForm(after);
  findings.push({ ...base, item: after.name, change: "changed", detail: was === is ? "declaration text" : `${was} -> ${is}` });
}

/**
 * Members, compared group by group whatever form either side has: a member the old side declares and
 * the new side does not is `removed`, even when the declaration changed form (an interface that became
 * a type alias, a class that became abstract): no note waives that, and the deprecation window holds.
 * Members are read at every depth (lib/api-member-tree.mjs), so a member of a union's second arm or
 * of a literal a member spells out is compared like any other. A member's `@deprecated` counts when
 * every statement that declares it tags it (lib/api-members.mjs).
 *
 * A member goes and comes with what holds it: the members of a removed member are not findings of
 * their own (its removal is), nor are the members of an added member or of a literal the old side did
 * not have (a new union arm, a parameter that became a literal), whose addition is a change of the
 * holder's own text. A literal the new side no longer has (a dropped arm) removes every member it
 * held. The members of a group the old side did not have at all (a namespace merged in) are added.
 */
function compareMembers(before, after, base, findings) {
  const was = memberGroups(before);
  const is = memberGroups(after);
  for (const group of new Set([...was.keys(), ...is.keys()])) {
    const oldMembers = membersIn(was, group);
    const newMembers = membersIn(is, group);
    // A group the old side did not have at all (a namespace merged in) adds its members as before.
    const oldTop = topLevelBodies(before, group);
    const literalExisted = (member) => (member.owner === null ? oldTop === 0 || member.body < oldTop : member.body < oldMembers.get(member.owner).bodies);
    for (const [key, member] of oldMembers) {
      const item = `${after.name}.${key}`;
      const next = newMembers.get(key);
      if (!next) {
        if (member.owner === null || newMembers.has(member.owner)) findings.push({ ...base, item, change: "removed" });
        continue;
      }
      if (member.tagged !== next.tagged) findings.push({ ...base, item, change: next.tagged ? "deprecated" : "undeprecated" });
      if (member.code !== next.code) findings.push({ ...base, item, change: "changed", detail: "member text" });
    }
    for (const [key, member] of newMembers) {
      if (oldMembers.has(key)) continue;
      if (member.owner !== null && !oldMembers.has(member.owner)) continue;
      if (!literalExisted(member)) continue;
      const item = `${after.name}.${key}`;
      const required = !member.optional && !/^\[index /.test(member.name) && member.writtenByCallers;
      findings.push({ ...base, item, change: required ? "added-required" : "added" });
      if (member.tagged) findings.push({ ...base, item, change: "deprecated" });
    }
  }
}

/**
 * The name is deprecated when every statement of it carries `@deprecated` (lib/api-members.mjs
 * `declarationDeprecated`), the rule the dry-run's deprecation window reads, so a tag on one overload
 * or one merged interface is not yet a deprecation of the name.
 */
const deprecationTags = (declaration) => new Set(declarationDeprecated(declaration) ? ["@deprecated"] : []);

/**
 * `reports` ({ before, after }) are the reports the two declarations come from: a literal extracted
 * into a named type of its report, or the reverse, is compared member by member through that type
 * (lib/api-inline-types.mjs), while the change of text stays a finding.
 */
function compareDeclaration(before, after, findings, reports = {}) {
  const base = { declaration: after.name, exported: before.exported || after.exported };
  const tagChange = deprecatedChange(deprecationTags(before), deprecationTags(after), after.name, base);
  if (tagChange) findings.push(tagChange);
  if (otherTags(before.tags) !== otherTags(after.tags)) {
    findings.push({ ...base, item: after.name, change: "changed", detail: `tags ${otherTags(before.tags) || "(none)"} -> ${otherTags(after.tags) || "(none)"}` });
  }
  compareShell(before, after, base, findings);
  const inlined = withNamedTypesInlined(before, after, reports);
  compareMembers(inlined.before, inlined.after, base, findings);
}

const EMPTY = Object.freeze({ declarations: new Map(), imports: new Map(), reexports: new Map(), starExports: [] });

/**
 * A name whose binding changed form: compare the declarations the two bindings reach, restated
 * under the exported name. Every finding names the form change in its detail.
 */
function compareMoved(name, was, is, sides, findings) {
  const form = `${describeBinding(name, was)}, now ${describeBinding(name, is)}`;
  // A star binding carries the module it comes through, so it resolves as a forward does.
  const from = resolveBinding(sides.before, sides.key, sides.oldReport, was);
  const to = resolveBinding(sides.after, sides.key, sides.newReport, is);
  if (!from || !to) {
    findings.push({ declaration: name, exported: true, item: name, change: "changed", detail: `${form}; the declaration it reaches cannot be found, so it cannot be compared` });
    return;
  }
  const local = [];
  const reports = { before: sides.before?.get(from.key)?.report ?? sides.oldReport, after: sides.after?.get(to.key)?.report ?? sides.newReport };
  compareDeclaration(restateDeclaration(from.declaration, name), restateDeclaration(to.declaration, name), local, reports);
  if (from.key !== to.key && !local.some((finding) => finding.item === name && isBreaking(finding.change))) {
    const difference = referencedDifference(sides.before, from, sides.after, to);
    if (difference) local.push({ declaration: name, exported: true, item: name, change: "changed", detail: `${difference}, a type its declaration names, is not the same` });
  }
  for (const finding of local) findings.push({ ...finding, detail: finding.detail ? `${finding.detail} (${form})` : form });
}

/**
 * Findings for one entry point. Either report may be null: a report that appears is an entry point
 * added (every item `added`), one that disappears is an entry point removed (every item `removed`).
 * `context`, when given, is { key, before, after }: this report's key and the reports of every
 * entry point on each side (Map reportKey -> { report }), so a re-export can be followed.
 */
export function diffReports(before, after, context = {}) {
  const findings = [];
  const oldReport = before ?? EMPTY;
  const newReport = after ?? EMPTY;
  const { key, before: beforeSide, after: afterSide } = context;
  const sides = { key, before: beforeSide, after: afterSide, oldReport, newReport };

  // Declarations of one name on both sides, exported or not, compared text to text.
  for (const [name, declaration] of oldReport.declarations) {
    const next = newReport.declarations.get(name);
    if (next) compareDeclaration(declaration, next, findings, { before: oldReport, after: newReport });
  }

  // Every exported name, by what it stands for on each side.
  for (const name of new Set([...exportedNames(oldReport), ...exportedNames(newReport)])) {
    const was = bindingOf(oldReport, name) ?? starBinding(beforeSide, key, oldReport, name);
    const is = bindingOf(newReport, name) ?? starBinding(afterSide, key, newReport, name);
    if (!was) {
      const declaration = newReport.declarations.get(name);
      const before = oldReport.declarations.get(name);
      findings.push({ declaration: name, exported: true, item: name, change: "added", ...(before && is.form === "declaration" ? { detail: "now exported" } : {}) });
      if (is.form === "declaration" && !before && declaration.tags.has("@deprecated")) findings.push({ declaration: name, exported: true, item: name, change: "deprecated" });
    } else if (!is) {
      const stillDeclared = was.form === "declaration" && newReport.declarations.has(name);
      findings.push({ declaration: name, exported: true, item: name, change: "removed", ...(stillDeclared ? { detail: "no longer exported" } : {}) });
    } else if (sameTarget(oldReport, newReport, was, is)) {
      continue;
    } else if (was.form === "forward" && is.form === "forward") {
      // Another module's name either way: a different module or name is a different item.
      findings.push({ declaration: name, exported: true, item: name, change: "changed", detail: `${was.local} from ${was.from} -> ${is.local} from ${is.from}` });
    } else {
      compareMoved(name, was, is, sides, findings);
    }
  }

  // `export * from` sources.
  for (const from of oldReport.starExports) {
    if (!newReport.starExports.includes(from)) findings.push({ declaration: `* from ${from}`, exported: true, item: `* from ${from}`, change: "removed" });
  }
  for (const from of newReport.starExports) {
    if (!oldReport.starExports.includes(from)) findings.push({ declaration: `* from ${from}`, exported: true, item: `* from ${from}`, change: "added" });
  }
  return findings;
}
