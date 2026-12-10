#!/usr/bin/env node
/**
 * The flags each `omega release` subcommand reads, derived from the source, and the generated table
 * `packages/cli/src/release-flag-table.ts` that `strict-flags.ts` checks a command line against.
 *
 * A subcommand reads a flag when the handler `releaseCommand` dispatches it to, or a function that
 * handler reaches, passes the flag as a literal to a flag reader: `valueAfter`, `valuesAfter`,
 * `flaggedValuesAfter`, `csvValuesAfter`, `optionalInt` or `optionalNumber` (a flag that takes a value), or `hasFlag` and
 * `args.includes` / `args.indexOf` (a switch). "Reaches" follows every top-level function a body names,
 * in release-command.ts and in the relative modules it imports from (a call that hands one of them the
 * command's arguments is followed into that module the same way).
 *
 * Usage (from the repository root):
 *   node packages/cli/scripts/release-flag-inventory.mjs           # print the inventory as JSON
 *   node packages/cli/scripts/release-flag-inventory.mjs --write   # rewrite release-flag-table.ts
 *   node packages/cli/scripts/release-flag-inventory.mjs --check   # exit 1 when the table is stale
 *
 * `release-subcommand-flags.test.ts` runs the same derivation and fails when the table differs.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const VALUE_READERS = new Set(["valueAfter", "valuesAfter", "flaggedValuesAfter", "csvValuesAfter", "optionalInt", "optionalNumber"]);
const SWITCH_READERS = new Set(["hasFlag"]);
const FLAG = /^--[A-Za-z0-9][A-Za-z0-9-]*$/u;
/**
 * Flags a subcommand reads in a way the derivation cannot see (a custom reader, a loop over the
 * arguments), by subcommand: `{ create: { valueFlags: ["--x"] } }`. Empty at this head.
 */
const EXTRA_READS = {};

const here = path.dirname(fileURLToPath(import.meta.url));
export const CLI_SRC = path.resolve(here, "../src");
export const RELEASE_FLAG_TABLE_PATH = path.join(CLI_SRC, "release-flag-table.ts");

/** Top-level functions of one module: what each reads, which local functions it names, and which imported ones it hands arguments to. */
function analyzeModule(file) {
  const source = readFileSync(file, "utf8");
  const unit = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const functions = new Map();
  const imports = new Map();
  const flagConstants = new Map();
  for (const statement of unit.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined && statement.body !== undefined) {
      functions.set(statement.name.text, statement);
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (ts.isIdentifier(declaration.name) && init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          functions.set(declaration.name.text, init);
        }
        // `const EVAL_SUITE_FLAG = "--eval-suite"`: a reader handed the constant reads that flag.
        if (ts.isIdentifier(declaration.name) && init !== undefined && ts.isStringLiteralLike(init) && FLAG.test(init.text)) {
          flagConstants.set(declaration.name.text, init.text);
        }
      }
    }
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith(".")) {
      const target = path.resolve(path.dirname(file), statement.moduleSpecifier.text.replace(/\.js$/u, ".ts"));
      const bindings = statement.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          imports.set(element.name.text, { file: target, name: (element.propertyName ?? element.name).text });
        }
      }
    }
  }
  const info = new Map();
  for (const [name, node] of functions) {
    const valueFlags = new Set();
    const booleanFlags = new Set();
    const literals = new Set();
    const calls = new Set();
    const foreign = [];
    // Imported names this body uses: one may be a flag constant of its module (resolved by the caller).
    const importedNames = new Set();
    const importedReads = [];
    const visit = (child) => {
      if (ts.isStringLiteralLike(child) && FLAG.test(child.text)) literals.add(child.text);
      if (ts.isIdentifier(child) && flagConstants.has(child.text)) literals.add(flagConstants.get(child.text));
      if (ts.isIdentifier(child) && imports.has(child.text)) importedNames.add(child.text);
      if (ts.isCallExpression(child)) {
        const callee = child.expression;
        const [first, second] = child.arguments;
        const flag = second === undefined
          ? undefined
          : ts.isStringLiteralLike(second) && FLAG.test(second.text)
            ? second.text
            : ts.isIdentifier(second)
              ? flagConstants.get(second.text)
              : undefined;
        if (ts.isIdentifier(callee) && flag !== undefined) {
          if (VALUE_READERS.has(callee.text)) valueFlags.add(flag);
          if (SWITCH_READERS.has(callee.text)) booleanFlags.add(flag);
        }
        // A reader handed an imported constant: resolved against that module by the caller.
        if (ts.isIdentifier(callee) && second !== undefined && ts.isIdentifier(second) && imports.has(second.text)) {
          if (VALUE_READERS.has(callee.text)) importedReads.push({ name: second.text, kind: "value" });
          if (SWITCH_READERS.has(callee.text)) importedReads.push({ name: second.text, kind: "switch" });
        }
        if (
          ts.isPropertyAccessExpression(callee) &&
          (callee.name.text === "includes" || callee.name.text === "indexOf") &&
          /args$/iu.test(callee.expression.getText(unit)) &&
          first !== undefined &&
          ts.isStringLiteralLike(first) &&
          FLAG.test(first.text)
        ) {
          booleanFlags.add(first.text);
        }
        if (ts.isIdentifier(callee) && imports.has(callee.text) && child.arguments.some((argument) => /args$/iu.test(argument.getText(unit).replace(/\.slice\(.*\)$/u, "")))) {
          foreign.push(callee.text);
        }
      }
      if (ts.isIdentifier(child) && child.text !== name && functions.has(child.text)) {
        const parent = child.parent;
        const isMemberName = (ts.isPropertyAccessExpression(parent) && parent.name === child) || (ts.isPropertyAssignment(parent) && parent.name === child);
        if (!isMemberName) calls.add(child.text);
      }
      ts.forEachChild(child, visit);
    };
    ts.forEachChild(node, visit);
    info.set(name, { valueFlags, booleanFlags, literals, calls, foreign, importedNames, importedReads });
  }
  return { unit, functions, imports, flagConstants, info };
}

/**
 * Every flag-shaped string literal (`"--x"`) in `roots` of `file` and the functions they reach, however
 * it is read: a reader call, `arg === "--x"`, a list of names. For a table that must cover what a
 * command reads (`omega memory list`), where an exact split into value flags and switches is not needed.
 */
export function flagLiteralsReachedFrom(file, roots) {
  const modules = new Map();
  const moduleFor = (target) => {
    if (!modules.has(target)) modules.set(target, analyzeModule(target));
    return modules.get(target);
  };
  const literals = new Set();
  const seen = new Set();
  const queue = roots.map((name) => ({ file, name }));
  while (queue.length > 0) {
    const next = queue.shift();
    const key = `${next.file}#${next.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const module = moduleFor(next.file);
    const fn = module.info.get(next.name);
    if (fn === undefined) continue;
    for (const flag of fn.literals) literals.add(flag);
    for (const callee of fn.calls) queue.push({ file: next.file, name: callee });
    for (const imported of fn.foreign) {
      const target = module.imports.get(imported);
      if (target !== undefined && existsSync(target.file)) queue.push(target);
    }
  }
  return [...literals].sort();
}

/** `if (command === "a" || command === "b") { ... }` in `releaseCommand`: the names and the functions the branch names. */
function dispatchBranches(module) {
  const releaseCommand = module.functions.get("releaseCommand");
  if (releaseCommand === undefined) throw new Error("release-command.ts: releaseCommand not found");
  const branches = [];
  for (const statement of releaseCommand.body.statements) {
    if (!ts.isIfStatement(statement)) continue;
    const names = [];
    const collect = (expression) => {
      if (ts.isParenthesizedExpression(expression)) return collect(expression.expression);
      if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        return collect(expression.left) && collect(expression.right);
      }
      if (
        ts.isBinaryExpression(expression) &&
        expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isIdentifier(expression.left) &&
        expression.left.text === "command" &&
        ts.isStringLiteralLike(expression.right)
      ) {
        names.push(expression.right.text);
        return true;
      }
      return false;
    };
    if (!collect(statement.expression) || names.includes("help") || names.includes("--help")) continue;
    const roots = new Set();
    const visit = (child) => {
      if (ts.isIdentifier(child) && module.functions.has(child.text)) roots.add(child.text);
      ts.forEachChild(child, visit);
    };
    visit(statement.thenStatement);
    branches.push({ names, roots: [...roots] });
  }
  return branches;
}

/** The inventory: for each subcommand (by its first dispatch name), its aliases and the flags it reads, sorted. */
export function deriveReleaseFlagInventory(srcDir = CLI_SRC) {
  const modules = new Map();
  const moduleFor = (file) => {
    if (!modules.has(file)) modules.set(file, analyzeModule(file));
    return modules.get(file);
  };
  const releaseFile = path.join(srcDir, "release-command.ts");
  const release = moduleFor(releaseFile);
  const subcommands = {};
  for (const branch of dispatchBranches(release)) {
    const valueFlags = new Set(EXTRA_READS[branch.names[0]]?.valueFlags ?? []);
    const booleanFlags = new Set(EXTRA_READS[branch.names[0]]?.booleanFlags ?? []);
    const mentioned = new Map();
    const seen = new Set();
    const queue = branch.roots.map((name) => ({ file: releaseFile, name }));
    while (queue.length > 0) {
      const { file, name } = queue.shift();
      const key = `${file}#${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const module = moduleFor(file);
      const fn = module.info.get(name);
      if (fn === undefined) continue;
      for (const flag of fn.valueFlags) valueFlags.add(flag);
      for (const flag of fn.booleanFlags) booleanFlags.add(flag);
      for (const flag of fn.literals) if (!mentioned.has(flag)) mentioned.set(flag, `${path.basename(file)} ${name}`);
      const importedFlag = (imported) => {
        const target = module.imports.get(imported);
        return target !== undefined && existsSync(target.file) ? moduleFor(target.file).flagConstants.get(target.name) : undefined;
      };
      for (const imported of fn.importedNames) {
        const flag = importedFlag(imported);
        if (flag !== undefined && !mentioned.has(flag)) mentioned.set(flag, `${path.basename(file)} ${name}`);
      }
      for (const read of fn.importedReads) {
        const flag = importedFlag(read.name);
        if (flag !== undefined) (read.kind === "value" ? valueFlags : booleanFlags).add(flag);
      }
      for (const callee of fn.calls) queue.push({ file, name: callee });
      for (const imported of fn.foreign) {
        const target = module.imports.get(imported);
        if (target !== undefined && existsSync(target.file)) queue.push(target);
      }
    }
    // A flag named in a reached function but read some other way (`args[i] === "--x"`, a reader not listed
    // above) cannot be classified here: say where, rather than leave it out of the table and refuse it.
    const unclassified = [...mentioned].filter(([flag]) => !valueFlags.has(flag) && !booleanFlags.has(flag));
    if (unclassified.length > 0) {
      throw new Error(
        `omega release ${branch.names[0]}: flags named but not read through a known reader: ` +
          `${unclassified.map(([flag, where]) => `${flag} (${where})`).join(", ")}. Add the reader to VALUE_READERS or SWITCH_READERS, ` +
          "or list the flag under EXTRA_READS in release-flag-inventory.mjs."
      );
    }
    const both = [...valueFlags].filter((flag) => booleanFlags.has(flag));
    if (both.length > 0) throw new Error(`omega release ${branch.names[0]}: read both as a value flag and a switch: ${both.join(", ")}`);
    subcommands[branch.names[0]] = {
      aliases: branch.names.slice(1),
      valueFlags: [...valueFlags].sort(),
      booleanFlags: [...booleanFlags].sort()
    };
  }
  return subcommands;
}

function wrapFlags(flags, indent) {
  const lines = [];
  let line = "";
  for (const flag of flags) {
    const item = `${JSON.stringify(flag)},`;
    if (line.length > 0 && indent.length + line.length + 1 + item.length > 118) {
      lines.push(`${indent}${line}`);
      line = item;
    } else {
      line = line.length === 0 ? item : `${line} ${item}`;
    }
  }
  if (line.length > 0) lines.push(`${indent}${line.replace(/,$/u, "")}`);
  return lines.join("\n");
}

/** The text of release-flag-table.ts for an inventory. */
export function renderReleaseFlagTable(inventory) {
  const entries = Object.entries(inventory).map(([name, entry]) => [
    `  ${JSON.stringify(name)}: Object.freeze({`,
    `    aliases: Object.freeze([${entry.aliases.map((alias) => JSON.stringify(alias)).join(", ")}]),`,
    entry.valueFlags.length === 0 ? "    valueFlags: Object.freeze([])," : `    valueFlags: Object.freeze([\n${wrapFlags(entry.valueFlags, "      ")}\n    ]),`,
    entry.booleanFlags.length === 0 ? "    booleanFlags: Object.freeze([])" : `    booleanFlags: Object.freeze([\n${wrapFlags(entry.booleanFlags, "      ")}\n    ])`,
    "  })"
  ].join("\n"));
  return `/**
 * The flags each \`omega release\` subcommand reads (generated; do not edit by hand).
 *
 * Generated from release-command.ts by \`node packages/cli/scripts/release-flag-inventory.mjs --write\`:
 * a subcommand reads a flag when its handler, or a function the handler reaches, passes the flag as a
 * literal to \`valueAfter\`, \`valuesAfter\`, \`csvValuesAfter\`, \`optionalInt\` or \`optionalNumber\` (it takes
 * a value) or to \`hasFlag\` (a switch). Each subcommand accepts only its own flags: one only a sibling
 * reads is refused like any unknown flag. \`release-subcommand-flags.test.ts\` derives the table again
 * and fails when the two differ.
 */

/** One subcommand: its other names and the flags it reads. */
export interface ReleaseSubcommandFlags {
  readonly aliases: readonly string[];
  readonly valueFlags: readonly string[];
  readonly booleanFlags: readonly string[];
}

export const RELEASE_SUBCOMMAND_FLAGS: Readonly<Record<string, ReleaseSubcommandFlags>> = Object.freeze({
${entries.join(",\n")}
});
`;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inventory = deriveReleaseFlagInventory();
  const text = renderReleaseFlagTable(inventory);
  if (process.argv.includes("--write")) {
    writeFileSync(RELEASE_FLAG_TABLE_PATH, text, "utf8");
    console.log(`wrote ${path.relative(process.cwd(), RELEASE_FLAG_TABLE_PATH)}: ${Object.keys(inventory).length} subcommands`);
  } else if (process.argv.includes("--check")) {
    const current = existsSync(RELEASE_FLAG_TABLE_PATH) ? readFileSync(RELEASE_FLAG_TABLE_PATH, "utf8") : "";
    if (current !== text) {
      console.error("release-flag-table.ts is stale: run node packages/cli/scripts/release-flag-inventory.mjs --write");
      process.exit(1);
    }
    console.log(`release-flag-table.ts matches release-command.ts: ${Object.keys(inventory).length} subcommands`);
  } else {
    console.log(JSON.stringify(inventory, null, 2));
  }
}
