// Points each named import from an index file at the file that defines the name.
//
// `import { startInlineWorker } from "@omega/studio"` needs one small file. With code splitting, esbuild gives an entry
// every file that its import paths lead to, used or not, so that one line brought all of Studio into each start of the
// chat. This step reads the index files that only pass names on and writes the import of the defining file in their place.
//
// Some modules do something when they load: they register a route, a guard or the marks of erased memories. A module that
// imports an index file relied on that without naming it. So all of those that the index file leads to are imported beside
// the names. They are found by their code: a module counts as soon as it has a statement of its own at the top level or as
// soon as another module imports it without a name. Only the ones in OWN_THINGS_ONLY, which were read, are left out. Inside
// a declaration a call counts when it reaches another file of ours, `const x = add(...)`, unless it only reads or builds,
// and so does an assignment.
// Not seen: a function of the same file that does it, called in a declaration. bundle-direct-imports.test.mjs says so.
//
// `const { a } = await import("@omega/core")` at first use is the same case, only later: esbuild keeps every export of what
// import() names, and with them modules of core that load code in ways the bundle check refuses (load-sites.mjs). Such an
// import gets a small module that passes on only the names that the file takes.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Their top-level statements only finish what the same file defines. Nobody else can tell whether they ran. */
export const OWN_THINGS_ONLY = new Set([
  "core/dist/connectors/wikipedia-arxiv.js",
  "core/dist/framework.js",
  "core/dist/functional-api.js",
  "core/dist/harness-os/machine/machine-exec-provider.js",
  "core/dist/harness-os/sandbox/local-provider.js",
  "core/dist/own-programs.js",
  "core/dist/runtime-tool-forge.js",
  "core/dist/untrusted-tool-result-screen.js",
  "memory/dist/memory-selection-rerank.js",
]);

/** These keep what is there at the moment they load, so they load as early as before. */
export const ACTS_BY_ITS_TIME = new Set(["core/dist/native-fetch.js"]);

/** Index files that nobody loads whole at first use, only the names taken from them. The others stay as they are written. */
export const NAMED_AT_FIRST_USE = new Set(["@omega/core"]);
/** The small module in place of one of them: `omega-named:core/dist/index.js?a,b`. */
const NAMED = "omega-named";

const FROM = /^(?:import|export)\b[^;"']*?\bfrom\s*["']([^"']+)["']|^import\s*["']([^"']+)["']/gmu;
const DIST = /[\\/]packages[\\/][^\\/]+[\\/]dist[\\/].*\.js$/;

/** A declaration may call these on what another file gives it: they only read, or build something new. */
const ONLY_READS =
  /^(?:map|filter|flatMap|join|slice|split|find|indexOf|startsWith|trimEnd|includes|some|every|has|get|at)$/;
/** Each of these was read: it gives back something new and changes nothing. A name that is missing here only makes a start larger. */
const ONLY_BUILDS =
  /^(?:regExpTester|regExpReplacer|ownField|hashCanonical|sha256Hex|pdfConnector|withBuiltInToolIdentity|vizVarDeclarations|resolveAgentReleasePolicy|lose|memoryAnswerContract|studioModuleSchemas|studioModuleOperations|runStartPrefer|locationHeader|runStart200|compileStudioRoutes|withStudioWriteReceipts|AsyncScope|createForbiddenNameTest|createGitGuard|shape|oneOf|listOf|builtText|workflowRunStoreUsageFragment)$/;

/** `then(name, text)`: what else is done with each file of ours; esbuild takes the text of one plugin only. */
export function directImportsPlugin({
  repoRoot,
  ownThingsOnly = OWN_THINGS_ONLY,
  then = (_name, text) => text,
}) {
  const K = ts.SyntaxKind;
  const packages = path.join(realpathSync(repoRoot), "packages") + path.sep;
  const files = new Map();
  const manifests = new Map();

  /** The file a specifier names, for our own packages only. */
  function resolve(from, specifier) {
    if (specifier.startsWith(".")) {
      const file = path.resolve(path.dirname(from), specifier);
      return DIST.test(file) && existsSync(file) ? file : undefined;
    }
    const match = /^@omega\/([a-z0-9-]+)(\/.+)?$/u.exec(specifier);
    if (match === null) return undefined;
    const folder = path.join(packages, match[1]);
    if (!manifests.has(folder)) {
      const manifest = path.join(folder, "package.json");
      manifests.set(
        folder,
        existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : undefined,
      );
    }
    const manifest = manifests.get(folder);
    if (manifest?.name !== `@omega/${match[1]}`) return undefined;
    let target = manifest.exports?.[`.${match[2] ?? ""}`];
    while (target !== null && typeof target === "object") target = target.import ?? target.default;
    if (typeof target !== "string") return undefined;
    const file = path.resolve(folder, target);
    return DIST.test(file) && existsSync(file) ? realpathSync(file) : undefined;
  }

  /** What a file imports, whether it only passes names on, and whether loading it does something. */
  function read(file) {
    let known = files.get(file);
    if (known !== undefined) return known;
    const text = readFileSync(file, "utf8");
    known = { text, leadsTo: [], wanted: [] };
    for (const [, named, unnamed] of text.matchAll(FROM)) {
      const target = resolve(file, named ?? unnamed);
      if (target === undefined) continue;
      known.leadsTo.push(target);
      if (unnamed !== undefined) known.wanted.push(target); // without a name: wanted for what it does
    }
    files.set(file, known);
    return known;
  }
  function parsed(file) {
    const known = read(file);
    if (known.names !== undefined) return known;
    const source = ts.createSourceFile(
      file,
      known.text,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.JS,
    );
    known.source = source;
    known.names = new Map();
    known.stars = [];
    known.passesOn = source.statements.length > 0;
    known.acts = false;
    const theirs = new Set(
      source.statements
        .filter(
          (node) =>
            node.kind === K.ImportDeclaration &&
            resolve(file, node.moduleSpecifier.text) !== undefined,
        )
        .flatMap(({ importClause: clause }) => [
          clause?.name,
          clause?.namedBindings?.name,
          ...(clause?.namedBindings?.elements ?? []).map((e) => e.name),
        ])
        .flatMap((name) => name?.text ?? []),
    );
    for (const node of source.statements) {
      const named = node.moduleSpecifier?.text ?? "";
      if (named.startsWith(".") && !existsSync(path.resolve(path.dirname(file), named)))
        throw new Error(`${file} names ${named}, which is not there; build the packages again`);
      if (node.kind === K.ExportDeclaration && node.moduleSpecifier !== undefined) {
        const target = resolve(file, node.moduleSpecifier.text);
        if (node.exportClause === undefined) known.stars.push(target);
        else if (node.exportClause.kind !== K.NamedExports) known.passesOn = false;
        else
          for (const e of node.exportClause.elements)
            known.names.set(e.name.text, { file: target, name: (e.propertyName ?? e.name).text });
        continue;
      }
      if (node.kind === K.ExportDeclaration && node.exportClause.elements.length === 0) continue; // `export {}`
      known.passesOn = false;
      if (node.kind === K.ExportDeclaration)
        for (const e of node.exportClause.elements) known.names.set(e.name.text, "own");
      else if (node.modifiers?.some((m) => m.kind === K.ExportKeyword)) {
        if (node.modifiers.some((m) => m.kind === K.DefaultKeyword))
          known.names.set("default", "own");
        else if (node.declarationList !== undefined)
          for (const d of node.declarationList.declarations)
            if (d.name.kind === K.Identifier) known.names.set(d.name.text, "own");
            else known.namesUnclear = true;
        if (node.name !== undefined) known.names.set(node.name.text, "own");
      } else if (node.kind === K.ExportAssignment) known.names.set("default", "own");
      if (doesSomething(node, known.text, source) || changesOthers(node, theirs)) known.acts = true;
    }
    return known;
  }

  function doesSomething(node, text, source) {
    switch (node.kind) {
      case K.ImportDeclaration:
      case K.ExportDeclaration:
      case K.ExportAssignment:
      case K.FunctionDeclaration:
      case K.ClassDeclaration:
      case K.EmptyStatement:
        return false;
      case K.ExpressionStatement:
        return !(
          node.expression.kind === K.VoidExpression &&
          node.expression.expression.kind === K.Identifier
        );
      case K.VariableStatement:
        return node.declarationList.declarations.some(
          (d) =>
            d.initializer !== undefined &&
            /^(?:await\s+)?(?:\w+\.)*(?:register|install)\w*\(/u.test(
              text.slice(d.initializer.getStart(source), d.initializer.end),
            ),
        );
      default:
        return true;
    }
  }

  /** Does a declaration change something for others while the module loads: by a call to another file of ours, such as `const id = add(one)`, or by itself? */
  function changesOthers(node, theirs) {
    if (
      [
        K.FunctionDeclaration,
        K.FunctionExpression,
        K.ArrowFunction,
        K.MethodDeclaration,
        K.GetAccessor,
        K.SetAccessor,
        K.Constructor,
        K.ImportDeclaration,
      ].includes(node.kind)
    )
      return false; // not now
    if (
      node.kind === K.PropertyDeclaration &&
      !node.modifiers?.some((m) => m.kind === K.StaticKeyword)
    )
      return false; // per object
    if (node.kind === K.CallExpression || node.kind === K.NewExpression) {
      let first = node.expression;
      const name = first.name?.text ?? first.text;
      while (first.expression !== undefined) first = first.expression;
      if (
        first.text === "process" &&
        /^(?:on|once|off|add|prepend|remove|set|emit|umask|chdir)/.test(name)
      )
        return true;
      if (
        theirs.has(first.text) &&
        !(first === node.expression ? ONLY_BUILDS.test(name) : ONLY_READS.test(name))
      )
        return true;
    }
    // A variable is the file's own. `globalThis[KEY] ??= new Map()` is a place that several files share: whoever comes first makes it.
    const isAssigned =
      node.kind === K.BinaryExpression &&
      node.operatorToken.kind >= K.FirstAssignment &&
      node.operatorToken.kind <= K.LastAssignment &&
      node.left.kind !== K.Identifier;
    if (
      node.kind === K.DeleteExpression ||
      (isAssigned &&
        !(
          node.operatorToken.kind === K.QuestionQuestionEqualsToken &&
          node.left.expression?.text === "globalThis"
        ))
    )
      return true;
    return ts.forEachChild(node, (child) => changesOthers(child, theirs) || undefined) ?? false;
  }

  /** The file that defines `name`, as `file` gives it out. Undefined when it is not one of our files or not clear. */
  function definition(file, name, seen = new Set()) {
    if (file === undefined || seen.has(file)) return undefined;
    seen.add(file);
    const known = parsed(file);
    const own = known.names.get(name);
    if (own === "own") return { file, name };
    if (own !== undefined) return known.passesOn ? definition(own.file, own.name) : { file, name };
    if (name === "default") return undefined;
    const found = known.stars.flatMap((star) => definition(star, name, seen) ?? []);
    if (found.length === 0) return undefined;
    // A file with code of its own stays the place to ask: it may do something before others see the name.
    return known.passesOn ? found[0] : { file, name };
  }

  /** Every module behind an index file that does something when it loads. */
  function acting(index) {
    const known = read(index);
    if (known.acting !== undefined) return known.acting;
    const seen = new Set([index]);
    for (const file of seen) for (const next of read(file).leadsTo) seen.add(next);
    const wanted = new Set(
      [...seen].flatMap((file) => read(file).wanted.filter((target) => !parsed(target).passesOn)),
    );
    known.acting = [...seen].filter((file) => {
      const name = path.relative(packages, file).split(path.sep).join("/");
      return (
        ACTS_BY_ITS_TIME.has(name) ||
        ((wanted.has(file) || parsed(file).acts) && !ownThingsOnly.has(name))
      );
    });
    return known.acting;
  }

  /**
   * Each `const … = await import("@omega/core")` of a file with the names it takes: those of `const { a, b: c }`, or for
   * `const core` those of every `core.a`. One that uses the whole in any other way is not among them.
   */
  function takenAtFirstUse(source) {
    const found = [];
    const visit = (block) => {
      if (block.kind === K.Block || block.kind === K.SourceFile)
        for (const { kind, modifiers, declarationList: list } of block.statements) {
          if (kind !== K.VariableStatement || modifiers !== undefined) continue;
          if ((list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) continue;
          for (const { name, initializer } of list.declarations) {
            const call =
              initializer?.kind === K.AwaitExpression ? initializer.expression : undefined;
            if (call?.expression?.kind !== K.ImportKeyword || call.arguments.length !== 1) continue;
            const [specifier] = call.arguments;
            if (!NAMED_AT_FIRST_USE.has(specifier.text)) continue;
            const names = name.kind === K.Identifier ? readFrom(name, block) : listedIn(name);
            if (names !== undefined && names.size > 0)
              found.push({ specifier, names: [...names].sort() });
          }
        }
      ts.forEachChild(block, visit);
    };
    visit(source);
    return found;
  }
  /** The names of `{ a, b: c }`. Undefined with a rest, which takes them all, or with a key that is not a plain name. */
  function listedIn(pattern) {
    const names = new Set();
    for (const { dotDotDotToken, propertyName, name } of pattern.elements) {
      const key = propertyName ?? name;
      if (dotDotDotToken !== undefined || key?.kind !== K.Identifier) return undefined;
      names.add(key.text);
    }
    return names;
  }
  /** The names read as `core.a` in the block that declares `core`. Undefined as soon as the block mentions `core` in any other way. */
  function readFrom(whole, block) {
    const names = new Set();
    let isWhole = false;
    const visit = (node) => {
      if (node.kind === K.PropertyAccessExpression && node.expression.text === whole.text) {
        names.add(node.name.text);
        return;
      }
      if (node.kind === K.Identifier && node.text === whole.text && node !== whole) isWhole = true;
      ts.forEachChild(node, visit);
    };
    visit(block);
    return isWhole ? undefined : names;
  }

  /** The files that define these `[name, as]` of an index file, and beside them each that does something. Undefined when a name is not clear. */
  function definitions(index, names, file) {
    const by = new Map();
    for (const [name, as] of names) {
      const found = definition(index, name);
      if (found === undefined || found.file === file) return undefined;
      if (!by.has(found.file)) by.set(found.file, []);
      by.get(found.file).push(found.name === as ? as : `${found.name} as ${as}`);
    }
    for (const act of acting(index)) if (!by.has(act) && act !== file) by.set(act, []);
    return by;
  }
  const written = (by, word, at) =>
    [...by]
      .map(([target, names]) =>
        names.length > 0
          ? `${word} { ${names.join(", ")} } from ${at(target)};`
          : `import ${at(target)};`,
      )
      .join(" ");

  /** The small module that `omega-named:` stands for. */
  function named(request) {
    const [index, names] = request.split("?");
    const by = definitions(
      path.join(packages, index),
      names.split(",").map((name) => [name, name]),
    );
    return written(by, "export", (target) => JSON.stringify(target));
  }

  /** The text of a file with its named imports from index files pointed at the defining files. The lines keep their numbers. */
  function direct(file) {
    const known = read(file);
    const mayTake = [...NAMED_AT_FIRST_USE].some((name) =>
      known.text.includes(`import("${name}")`),
    );
    if (!mayTake && !known.leadsTo.some((target) => parsed(target).passesOn)) return undefined;
    const changes = [];
    const source = parsed(file).source;
    const at = (target) => {
      const name = path.relative(path.dirname(file), target).split(path.sep).join("/");
      return JSON.stringify(name.startsWith("../") ? name : `./${name}`);
    };
    // An index file with `export *` keeps its form: whoever still names it gets all of it. One that passes on single names is
    // pointed at the defining files as well, or its first use in an open chat loads the whole package behind it.
    if (known.passesOn && known.stars.length > 0) return undefined;
    for (const node of source.statements) {
      const isImport = node.kind === K.ImportDeclaration;
      if (!isImport && !(node.kind === K.ExportDeclaration && node.moduleSpecifier !== undefined))
        continue;
      const index = resolve(file, node.moduleSpecifier.text);
      if (index === undefined || !parsed(index).passesOn) continue;
      if (isImport && node.importClause === undefined) {
        // An import without names asks only for what the modules do when they load.
        const text = acting(index)
          .map((act) => `import ${at(act)};`)
          .join(" ");
        changes.push([node.getStart(source), node.end, text]);
        continue;
      }
      const list = isImport ? node.importClause?.namedBindings : node.exportClause;
      if (
        list === undefined ||
        list.elements === undefined ||
        node.importClause?.name !== undefined
      )
        continue;
      const names = list.elements.map((e) => [(e.propertyName ?? e.name).text, e.name.text]);
      const by = definitions(index, names, file);
      if (by === undefined) continue;
      const text = written(by, isImport ? "import" : "export", at);
      const old = known.text.slice(node.getStart(source), node.end);
      changes.push([
        node.getStart(source),
        node.end,
        text + "\n".repeat(old.split("\n").length - 1),
      ]);
    }
    for (const { specifier, names } of mayTake ? takenAtFirstUse(source) : []) {
      const index = resolve(file, specifier.text);
      if (index === undefined || !parsed(index).passesOn) continue;
      if (names.some((name) => definition(index, name) === undefined)) continue;
      const small = `${NAMED}:${path.relative(packages, index).split(path.sep).join("/")}?${names.join(",")}`;
      changes.push([specifier.getStart(source), specifier.end, JSON.stringify(small)]);
    }
    if (changes.length === 0) return undefined;
    let text = known.text;
    for (const [from, to, next] of changes.sort((one, other) => other[0] - one[0]))
      text = text.slice(0, from) + next + text.slice(to);
    return text;
  }

  return {
    direct,
    acting,
    plugin: {
      name: "direct-imports",
      setup(build) {
        build.onResolve({ filter: new RegExp(`^${NAMED}:`) }, (args) => ({
          path: args.path.slice(NAMED.length + 1),
          namespace: NAMED,
        }));
        build.onLoad({ filter: /./, namespace: NAMED }, (args) => ({
          contents: named(args.path),
          loader: "js",
          resolveDir: packages,
        }));
        build.onLoad({ filter: DIST }, (args) => {
          if (!args.path.startsWith(packages) || args.namespace !== "file") return undefined;
          const name = path.relative(packages, args.path).split(path.sep).join("/");
          const before = direct(args.path) ?? read(args.path).text;
          const contents = then(name, before);
          return contents === read(args.path).text ? undefined : { contents, loader: "js" };
        });
      },
    },
  };
}
