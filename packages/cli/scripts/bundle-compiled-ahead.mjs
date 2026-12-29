// Has V8 compile the biggest functions of a chat's start together with their file, so that Node's compile cache keeps them.
//
// Node writes its compile cache as soon as a file is compiled. V8 leaves out every function that nothing has called by then,
// and compiles it at its first call: at each start again, however full the cache is. The chat's own function alone held the
// event loop for 50 ms that way, and no key was read meanwhile. V8 does not wait with a function expression that stands in
// parentheses. So this step writes the functions named here like that. What they do stays the same.
//
// A function belongs here when a start calls it and compiling it takes 2 ms or more: scripts/release/README.md says how to
// see that. One that a start does not call only makes the cache larger, and with it each start.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";

/**
 * The functions of each file; those around a named one go with it. The way to a function are the names of the functions around it and
 * its own, `outer/inner`. A function without a name is called after what it is given to: `calls.run()`.
 */
export const COMPILED_AHEAD = {
  "cli/dist/chat-command.js": ["runChatCommand"],
  "cli/dist/chat/background-runtime.js": ["createChatBackgroundRuntime"],
  "cli/dist/chat/chat-autonomy-tools.js": ["createChatAutonomyTools"],
  "cli/dist/chat/omega-runtime.js": ["createChatOmegaRuntime"],
  "cli/dist/chat/rewind-checkpoints.js": ["createRewindCheckpointStore"],
  "cli/dist/chat/session-runtime.js": ["createChatSessionRuntime"],
  "cli/dist/chat/slash-command-composition.js": ["createChatSlashComposition"],
  "cli/dist/chat/tool-runtime.js": ["createChatToolRuntime"],
  "cli/dist/chat/tui/App.js": ["ChatApp", "ChatApp/submit"],
  "cli/dist/chat/tui/components/Composer.js": ["Composer", "Composer/handleChunk"],
  "cli/dist/chat/tui/entry.js": ["prepareChatTuiLaunch"],
  "cli/dist/chat/tui/fast-boot.js": ["BootableChatRoot", "tryRunFastChatTui"],
  "cli/dist/chat/tui/live-controller.js": [
    "createLiveTuiController",
    "createLiveTuiController/start",
    "createLiveTuiController/start/runTurn",
    "createLiveTuiController/submit",
    "createLiveTuiController/submit/activeSpendGeneration.run()/turnCalls.run()",
    "createLiveTuiController/submit/activeSpendGeneration.run()/turnCalls.run()/runProviderPass",
  ],
  "cli/dist/chat/tui/run-block.js": ["createRunBlock"],
  "cli/dist/chat/tui/run-status.js": ["createRunTally"],
  "cli/dist/chat/tui/use-fullscreen-transcript.js": ["useFullscreenTranscript"],
  "cli/dist/chat/tui/use-team-board.js": ["useTeamBoard"],
  "core/dist/runtime.js": [
    "runInvocation",
    "runInvocation/runWithActiveEmbeddingRecorder()",
    "runInvocation/runWithActiveEmbeddingRecorder()/acceptFinalResponse",
  ],
  "memory/dist/stores/memory-tombstones.js": ["installMemoryTombstones"],
  "memory/dist/stores/memory.js": ["scoreAndOrderBaseMemoryRecords"],
};

/**
 * What draws the first picture of the chat. It calls most of their functions, thousands of small ones, so all of them go: that picture is
 * there 10 ms sooner. Here the files of the bundle that hold these are changed, because esbuild puts a function around some of them.
 */
export const WHOLLY_AHEAD = [
  /^node_modules\/\.pnpm\/react-reconciler@/u,
  /^packages\/cli\/dist\/chat\/tui\/components\/Composer\.js$/u,
  /^packages\/cli\/dist\/chat\/tui\/theme\.js$/u,
];

const K = ts.SyntaxKind;
const WRITABLE = new Set([
  K.FunctionDeclaration,
  K.FunctionExpression,
  K.ArrowFunction,
  K.MethodDeclaration,
]);
/** What has a `this` of its own. */
const OWN_SELF = new Set([
  K.FunctionDeclaration,
  K.FunctionExpression,
  K.MethodDeclaration,
  K.Constructor,
  K.GetAccessor,
  K.SetAccessor,
  K.ClassDeclaration,
  K.ClassExpression,
]);

/** What a function without a name of its own is called after. */
function calledAfter(node, source) {
  const parent = node.parent.kind === K.ParenthesizedExpression ? node.parent.parent : node.parent;
  if (parent.kind === K.VariableDeclaration || parent.kind === K.PropertyAssignment)
    return parent.name.getText(source);
  if (parent.kind === K.BinaryExpression) return parent.left.getText(source);
  if (parent.kind === K.CallExpression) return `${parent.expression.getText(source)}()`;
  return "";
}

function functionsOf(source) {
  const found = [];
  const visit = (node, way) => {
    let inside = way;
    if (WRITABLE.has(node.kind)) {
      inside = [...way, node.name?.getText(source) ?? calledAfter(node, source)];
      found.push({ node, way: inside.join("/") });
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(source, []);
  return found;
}

/** Whether an arrow function uses `this` of the function around it. Throws for what no other function can stand in for. */
function usesOuterThis(arrow) {
  let isUsed = false;
  const visit = (node) => {
    if (node.kind === K.ThisKeyword) isUsed = true;
    const isOwn =
      node.kind === K.Identifier && node.text === "arguments" && node.parent.name !== node;
    if (
      isOwn ||
      node.kind === K.SuperKeyword ||
      (node.kind === K.MetaProperty && node.keywordToken === K.NewKeyword)
    )
      throw new Error("it uses what only the function around it has");
    if (OWN_SELF.has(node.kind)) return;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(arrow, visit);
  return isUsed;
}

/** The changes that write `node` in parentheses: `[from, to, words]`. `textOf` gives a part of the file as it is by now. */
function changesFor(node, source, textOf) {
  const start = node.getStart(source);
  const { end, parent } = node;
  const isAsync = node.modifiers?.some(({ kind }) => kind === K.AsyncKeyword) === true;
  const word = `${isAsync ? "async " : ""}function${node.asteriskToken === undefined ? "" : "*"}`;
  if (node.kind === K.FunctionExpression)
    return [
      [start, start, "("],
      [end, end, ")"],
    ];
  const body = textOf(node.body.getStart(source), node.body.end);
  const given =
    node.parameters.length === 0
      ? ""
      : textOf(node.parameters[0].getStart(source), node.parameters.at(-1).end);
  if (node.kind === K.ArrowFunction) {
    const own = node.body.kind === K.Block ? body : `{ return (${body}); }`;
    return [[start, end, `(${word}(${given}) ${own})${usesOuterThis(node) ? ".bind(this)" : ""}`]];
  }
  if (node.kind === K.FunctionDeclaration) {
    if (node.modifiers?.some(({ kind }) => kind === K.DefaultKeyword))
      throw new Error("it is a default export");
    const isExported = node.modifiers?.some(({ kind }) => kind === K.ExportKeyword) === true;
    // A declaration is there from the first line of the block that holds it.
    const first = parent.statements.find(
      ({ kind, expression }) =>
        kind !== K.ImportDeclaration && expression?.kind !== K.StringLiteral,
    );
    const top = first.getStart(source);
    // It gets its name from the variable. With one of its own it could not be given another value from inside, as a declared one can.
    const name = node.name.text;
    return [
      [top, top, `${isExported ? "export " : ""}var ${name} = (${word}(${given}) ${body}); `],
      [start, end, ""],
    ];
  }
  const name = node.name.getText(source);
  if (!/^[\w$]+$/u.test(name)) throw new Error("its name is not a plain word");
  if (parent.kind === K.ObjectLiteralExpression)
    return [[start, end, `${name}: (${word}(${given}) ${body})`]];
  // The method of a class stays one and hands on to a function that can still see the private fields.
  if (parent.name === undefined || node.modifiers?.some(({ kind }) => kind === K.StaticKeyword))
    throw new Error("its class has no name");
  return [
    [
      start,
      end,
      `static #${name}Ahead = (${word}(${given}) ${body}); ${name}(...given) { return ${parent.name.text}.#${name}Ahead.apply(this, given); }`,
    ],
  ];
}

/** `text` with the functions `ways` written in parentheses; with `"all"`, each one that can be. */
export function compiledAhead(file, text, ways) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const all = functionsOf(source);
  const wanted =
    ways === "all"
      ? [...all]
      : ways.map((way) => {
          const found = all.filter((one) => one.way === way);
          if (found.length !== 1)
            throw new Error(
              `${file} has ${found.length} functions ${way} and not one: a start calls it, so name it anew in bundle-compiled-ahead.mjs`,
            );
          return found[0];
        });
  // A function that waits for its first call takes those inside it along, in parentheses or not. So the ones around go with it.
  for (const { node } of ways === "all" ? [] : [...wanted])
    for (const one of all)
      if (
        one.node !== node &&
        one.node.pos <= node.pos &&
        one.node.end >= node.end &&
        !wanted.includes(one)
      )
        wanted.push(one);
  // Inner ones first: the text of an outer one then holds them as they are written by now.
  wanted.sort((a, b) => a.node.end - a.node.pos - (b.node.end - b.node.pos));
  let changes = [];
  const applied = (from, to, those) => {
    let now = "";
    let at = from;
    for (const [begin, end, words] of [...those].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      now += text.slice(at, begin) + words;
      at = end;
    }
    return now + text.slice(at, to);
  };
  for (const { node, way } of wanted) {
    const isInside = ([, , , owner]) => owner.pos >= node.pos && owner.end <= node.end;
    const inner = changes.filter(isInside);
    const textOf = (from, to) =>
      applied(
        from,
        to,
        inner.filter(([begin, end]) => begin >= from && end <= to),
      );
    try {
      const own = changesFor(node, source, textOf).map((change) => [...change, node]);
      changes = [
        ...(node.kind === K.FunctionExpression ? changes : changes.filter((one) => !isInside(one))),
        ...own,
      ];
    } catch (error) {
      if (ways === "all") continue;
      throw new Error(`${file}: ${way} cannot be written in parentheses: ${error.message}`);
    }
  }
  return applied(0, text.length, changes);
}

/** For the plugin that loads our own files (bundle-direct-imports.mjs): `name` is `cli/dist/...`. */
export function aheadStep(list = COMPILED_AHEAD) {
  const left = new Set(Object.keys(list));
  return {
    apply(name, text) {
      if (!Object.hasOwn(list, name)) return text;
      left.delete(name);
      return compiledAhead(name, text, list[name]);
    },
    assertApplied() {
      if (left.size > 0)
        throw new Error(
          `the bundle has no ${[...left].join(", ")} any more; review bundle-compiled-ahead.mjs`,
        );
    },
  };
}

/** Changes the files of the bundle that hold {@link WHOLLY_AHEAD}. Returns how many. */
export async function whollyAhead(metafile, repoRoot, wanted = WHOLLY_AHEAD) {
  const files = wanted.map((one) => {
    const found = Object.entries(metafile.outputs).filter(([, { inputs }]) =>
      Object.entries(inputs).some(
        ([input, { bytesInOutput }]) => one.test(input) && bytesInOutput > 0,
      ),
    );
    if (found.length === 0)
      throw new Error(
        `the bundle has nothing like ${one} any more; review bundle-compiled-ahead.mjs`,
      );
    return found.map(([name]) => name);
  });
  const names = new Set(files.flat());
  for (const name of names) {
    const file = path.join(repoRoot, name);
    await writeFile(file, compiledAhead(name, await readFile(file, "utf8"), "all"));
  }
  return names.size;
}
