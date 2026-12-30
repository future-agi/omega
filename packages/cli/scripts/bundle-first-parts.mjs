// The parts of the first screen of `omega chat`, joined into fewer files.
//
// esbuild puts a module into a part of its own for each different set of start points that reach it. There are 400 start points, so
// the first screen came in more than a hundred parts, most of them a few hundred lines. Node looks for each part, reads it, asks for
// its compiled code and links it, and the message box waits for all of them.
//
// Joining has a price for the other commands: one that needs a part gets the whole file, and what its modules do when they load. So
// parts are joined only while no start point beside the first screen loads more than MOST_EXTRA on top, and a part that others need and that
// does something when it loads stays alone (typing-held.js holds the keyboard).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CHAT_START } from "./bundle-start-graph.mjs";
import { loadTypeScript } from "../../../scripts/release/rewrite-specifiers.mjs";
import { FIRST_SCREEN } from "./start-pack.mjs";

const DIST = "packages/cli/dist";
/** What loads in one go. Between two of these something shows on the screen, or what was typed and what the terminal answers is read. */
export const MOMENTS = [
  ["index"],
  ["typing-held"],
  [
    "cli-fast-dispatch",
    "chat/far-start",
    "first-start",
    "user-data-migration-probe",
    "chat/tui/react-production-load",
    "chat/tui/fast-boot-start",
    "chat-command/env-key-settled",
    "chat/tui/background-question",
  ],
  ["chat/tui/themes", "chat-command/update-notice"],
  ["chat/tui/fast-boot"],
];
/** The start points that bundle-start-graph.mjs counts for the first screen. */
const COUNTED = CHAT_START[0].entries.map((entry) =>
  entry.slice("cli/dist/".length, -".js".length),
);
/** So much more, in bytes, may any start point beside the first screen load. Most of them load megabytes. */
export const MOST_EXTRA = 64_000;
/** Parts that nearly the same start points need find each other first. */
const STEPS = [0, 1 / 4, 1 / 2, 1];
/**
 * These start points of the first screen serve other commands, too: `omega theme` loads the themes, and cli-main.ts the probe. Every start point that is not of the
 * first screen counts as another one, and so does the chat behind it: `chat-command` is the whole chat of a pipe, of `--plain` and of
 * `--json`, which never draws that screen.
 */
const FOR_OTHERS_TOO = new Set([
  "index",
  "typing-held",
  "cli-fast-dispatch",
  "first-start",
  "user-data-migration-probe",
  "chat/tui/themes",
]);

const isStatement = ({ kind, external }) => kind === "import-statement" && external !== true;
const neededBy = (outputs, file) =>
  outputs[file].imports
    .filter((made) => isStatement(made) && outputs[made.path])
    .map((made) => made.path);

/** All files that load with `files`, each behind those it needs. */
function inOrder(outputs, files) {
  const seen = new Set();
  const order = [];
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const needed of neededBy(outputs, file)) visit(needed);
    order.push(file);
  };
  for (const file of files) visit(file);
  return order;
}

/** What loads with each start point beside the first screen, in bytes of program text, by its name. */
export function loadsOfOthers(outputs, moments = MOMENTS) {
  const ofTheScreen = new Set(
    moments
      .flat()
      .filter((name) => !FOR_OTHERS_TOO.has(name))
      .map((name) => `${DIST}/${name}.js`),
  );
  const loads = new Map();
  for (const [start, { entryPoint }] of Object.entries(outputs)) {
    if (entryPoint === undefined || ofTheScreen.has(entryPoint)) continue;
    let bytes = 0;
    for (const file of inOrder(outputs, [start]))
      for (const { bytesInOutput } of Object.values(outputs[file].inputs)) bytes += bytesInOutput;
    loads.set(entryPoint, bytes);
  }
  return loads;
}

/** Whether a part does something when it loads, beside making what it exports. */
export function doesSomething(text, ts) {
  const { statements } = ts.createSourceFile("part.mjs", text, ts.ScriptTarget.Latest);
  return statements.some(
    (statement) =>
      !(
        ts.isImportDeclaration(statement) ||
        ts.isExportDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isVariableStatement(statement) ||
        ts.isEmptyStatement(statement) ||
        (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression))
      ),
  );
}

/**
 * Which parts become one file: a list of lists of outputs, each group behind the groups it needs. `staysAlone` says it of a part that
 * another start point needs, too.
 */
export function groupsOf(
  outputs,
  { moments = MOMENTS, mostExtra = MOST_EXTRA, staysAlone = () => false } = {},
) {
  const startPoints = new Map(
    Object.entries(outputs)
      .filter(([, { entryPoint }]) => entryPoint !== undefined)
      .map(([file, { entryPoint }]) => [entryPoint, file]),
  );
  const fileOf = (name) => {
    const file = startPoints.get(`${DIST}/${name}.js`);
    if (file === undefined)
      throw new Error(
        `the bundle has no part for ${DIST}/${name}.js, which the first screen of the chat loads (scripts/bundle-first-parts.mjs)`,
      );
    return file;
  };
  // What the screen itself needs stays apart from what is only asked on the way to it: bundle-start-graph.mjs counts the first.
  const ofTheScreen = new Set(
    inOrder(outputs, COUNTED.filter((name) => moments.flat().includes(name)).map(fileOf)),
  );
  const parts = [];
  const place = new Map();
  // omega.mjs and the other files of the package's folder keep their names.
  for (const [moment, starts] of moments.entries())
    for (const file of inOrder(outputs, starts.map(fileOf)))
      if (!place.has(file) && path.posix.basename(path.posix.dirname(file)) === "chunks") {
        place.set(file, parts.length);
        parts.push({ file, kind: `${moment} ${ofTheScreen.has(file)}` });
      }

  const load = (file) =>
    new Set(
      inOrder(outputs, [file])
        .map((needed) => place.get(needed))
        .filter((at) => at !== undefined),
    );
  const weigh = (all, without) => {
    let bytes = 0;
    for (const at of all) if (!without.has(at)) bytes += outputs[parts[at].file].bytes;
    return bytes;
  };
  const forTheScreen = new Set(
    moments
      .flat()
      .filter((name) => !FOR_OTHERS_TOO.has(name))
      .map(fileOf),
  );
  const others = [...startPoints.values()]
    .filter((start) => !forTheScreen.has(start))
    .map((start) => ({ loads: load(start), extra: 0 }))
    .filter(({ loads }) => loads.size > 0);
  const isShared = (at) => others.some(({ loads }) => loads.has(at));

  // `needs`: every part that loads with the group, its own among them.
  let groups = parts.map(({ file, kind }, at) => {
    const shared = isShared(at);
    return {
      own: [at],
      needs: load(file),
      kind: `${kind} ${shared}`,
      shared,
      isAlone: shared && staysAlone(file),
    };
  });
  const has = (all, own) => own.some((at) => all.has(at));
  /** What the start point that pays most for it would load on top in all, or undefined where a file would come to need itself. */
  const priceOf = (one, two) => {
    const own = [...one.own, ...two.own];
    const needs = new Set([...one.needs, ...two.needs]);
    if (
      groups.some(
        (group) => group !== one && group !== two && has(needs, group.own) && has(group.needs, own),
      )
    )
      return undefined;
    let most = 0;
    if (one.shared)
      for (const { loads, extra } of others)
        if (has(loads, own)) most = Math.max(most, extra + weigh(needs, loads));
    return most;
  };
  for (const step of STEPS)
    for (let one = 0; one < groups.length; one += 1)
      for (;;) {
        const { [one]: first } = groups;
        const best = groups
          .filter(
            (second) =>
              second !== first && second.kind === first.kind && !first.isAlone && !second.isAlone,
          )
          .map((second) => ({ second, price: priceOf(first, second) }))
          .filter(({ price }) => price !== undefined && price <= mostExtra * step)
          .sort((a, b) => a.price - b.price || a.second.own[0] - b.second.own[0])[0];
        if (best === undefined) break;
        const { second } = best;
        const now = {
          ...first,
          own: [...first.own, ...second.own],
          needs: new Set([...first.needs, ...second.needs]),
        };
        for (const other of others)
          if (has(other.loads, now.own)) {
            other.extra += weigh(now.needs, other.loads);
            for (const at of now.needs) other.loads.add(at);
          }
        for (const group of groups)
          if (has(group.needs, now.own)) for (const at of now.needs) group.needs.add(at);
        groups = groups
          .map((group) => (group === first ? now : group))
          .filter((group) => group !== second);
        one = groups.indexOf(now);
      }
  // A group behind those it needs: whoever needs another one loads more than that.
  return groups
    .sort((a, b) => a.needs.size - b.needs.size || Math.min(...a.own) - Math.min(...b.own))
    .filter(({ own }) => own.length > 1)
    .map(({ own }) => own.sort((a, b) => a - b).map((at) => parts[at].file));
}

/** esbuild names the module above its code, and the checks of a release read that. It drops such a line when it reads the file again. */
const NAMED = /^\/\/ (\S+)$/gm;
const KEPT = /^\/\*! omega-part-of (\S+) \*\/$/gm;
const IMPORTS = /^import (?:\{([^{}]*)\} from )?"(\.\/(?:chunks\/)?)([A-Za-z0-9_-]+\.mjs)";$/gm;

const names = (list) =>
  list
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .map((name) => {
      const [from, to = from] = name.split(/\s+as\s+/);
      return { from, to };
    });

/** `text` with the imports of joined parts from the file that they are in now. `joined`: name of the part -> { to, before }. */
export function fromJoined(text, joined) {
  return text.replace(IMPORTS, (written, list, folder, part) => {
    const now = joined.get(part);
    if (now === undefined) return written;
    if (list === undefined) return `import "${folder}${now.to}";`;
    const taken = names(list).map(({ from, to }) => `  ${now.before}${from} as ${to}`);
    return `import {\n${taken.join(",\n")}\n} from "${folder}${now.to}";`;
  });
}

/** Everything that loads with `start`, when `start` itself is among it: then the file waits for itself. */
function needsItself(outputs, start) {
  const waiting = neededBy(outputs, start);
  const seen = new Set();
  while (waiting.length > 0) {
    const file = waiting.pop();
    if (file === start) return true;
    if (seen.has(file)) continue;
    seen.add(file);
    waiting.push(...neededBy(outputs, file));
  }
  return false;
}

/**
 * Joins the groups in the files that esbuild wrote, and brings its record of them up to date: every check behind it reads that.
 * A part that something loads later, with `import()`, keeps its name and hands on what it had. Returns [parts, files].
 */
export async function joinFirstParts({ esbuild, metafile, repoRoot, groups, ...how }) {
  const { outputs } = metafile;
  const {
    moments = MOMENTS,
    mostExtra = groups === undefined ? MOST_EXTRA : Number.POSITIVE_INFINITY,
  } = how;
  const loadedBefore = loadsOfOthers(outputs, moments);
  if (groups === undefined) {
    const ts = loadTypeScript();
    const staysAlone = (file) => doesSomething(readFileSync(path.join(repoRoot, file), "utf8"), ts);
    groups = groupsOf(outputs, { staysAlone, ...how });
  }
  const chunks = path.join(repoRoot, path.posix.dirname(groups[0]?.[0] ?? "."));
  const loadedLater = new Set(
    Object.values(outputs).flatMap(({ imports }) =>
      imports.filter(({ kind }) => kind === "dynamic-import").map((made) => made.path),
    ),
  );
  const joined = new Map();
  let count = 0;
  for (const group of groups) {
    const own = new Map(
      group.map((file, at) => [path.posix.basename(file), { file, before: `p${at}_` }]),
    );
    const handsOn = [...own].map(([part, { file, before }]) =>
      outputs[file].exports.length === 0
        ? `import "./${part}";`
        : `export { ${outputs[file].exports.map((name) => `${name} as ${before}${name}`).join(", ")} } from "./${part}";`,
    );
    const { outputFiles } = await esbuild.build({
      absWorkingDir: repoRoot,
      stdin: {
        contents: handsOn.join("\n"),
        resolveDir: chunks,
        sourcefile: "omega-first-parts.js",
      },
      outfile: path.join(chunks, "joined.mjs"),
      write: false,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      treeShaking: false, // each of them is needed, and what a part does when it loads stays
      legalComments: "inline",
      logLevel: "warning",
      plugins: [
        {
          name: "own-parts",
          setup(build) {
            build.onResolve({ filter: /.*/ }, ({ kind, path: wanted }) => {
              if (kind === "entry-point") return undefined;
              const part = wanted.replace(/^\.\//, "");
              return kind === "import-statement" && wanted.startsWith("./") && own.has(part)
                ? { path: path.join(chunks, part) }
                : { path: wanted, external: true };
            });
            build.onLoad({ filter: /\.mjs$/ }, async ({ path: file }) => ({
              contents: (await readFile(file, "utf8")).replace(NAMED, "/*! omega-part-of $1 */"),
              loader: "js",
            }));
          },
        },
      ],
    });
    const text = fromJoined(
      outputFiles[0].text
        .replace(NAMED, "")
        .replace(KEPT, "// $1")
        .replace(/\n{3,}/g, "\n\n"),
      joined,
    );
    const to = `first-${createHash("sha256").update(text).digest("hex").slice(0, 8).toUpperCase()}.mjs`;
    await writeFile(path.join(chunks, to), text);
    const file = path.posix.join(path.posix.dirname(group[0]), to);
    const inputs = {};
    const imports = new Map();
    for (const part of group) {
      for (const [input, held] of Object.entries(outputs[part].inputs)) inputs[input] = held;
      for (const made of outputs[part].imports)
        if (!isStatement(made) || !own.has(path.posix.basename(made.path)))
          imports.set(`${made.kind} ${made.path}`, made);
    }
    outputs[file] = {
      bytes: Buffer.byteLength(text),
      inputs,
      imports: [...imports.values()],
      exports: [...own.values()].flatMap(({ file: part, before }) =>
        outputs[part].exports.map((name) => before + name),
      ),
    };
    for (const [part, { file: was, before }] of own) joined.set(part, { to, before, was, file });
    count += group.length;
  }

  // Whoever needs a joined part takes it from the new file.
  const folder = path.dirname(chunks);
  const files = [folder, chunks].map(async (where) =>
    (await readdir(where))
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => path.join(where, name)),
  );
  for (const file of (await Promise.all(files)).flat()) {
    if (joined.has(path.basename(file))) continue;
    const text = await readFile(file, "utf8");
    const now = fromJoined(text, joined);
    if (now !== text) await writeFile(file, now);
  }
  for (const output of Object.values(outputs)) {
    const imports = new Map();
    for (const made of output.imports) {
      const part = isStatement(made) ? joined.get(path.posix.basename(made.path)) : undefined;
      const now = part?.was === made.path ? { ...made, path: part.file } : made;
      imports.set(`${now.kind} ${now.path}`, now);
    }
    output.imports = [...imports.values()];
  }
  for (const [part, { to, before, was, file }] of joined) {
    const { entryPoint, exports } = outputs[was];
    if (entryPoint === undefined && !loadedLater.has(was)) {
      delete outputs[was];
      await rm(path.join(chunks, part));
      continue;
    }
    const text =
      exports.length === 0
        ? `import "./${to}";\n`
        : `export {\n${exports.map((name) => `  ${before}${name} as ${name}`).join(",\n")}\n} from "./${to}";\n`;
    await writeFile(path.join(chunks, part), text);
    outputs[was] = {
      bytes: Buffer.byteLength(text),
      inputs: {},
      imports: [{ path: file, kind: "import-statement" }],
      exports,
      ...(entryPoint === undefined ? {} : { entryPoint }),
    };
  }
  await assertJoined({ outputs, joined, folder, chunks });
  // Not what was planned, but what each of them loads now.
  for (const [start, bytes] of loadsOfOthers(outputs, moments)) {
    const more = bytes - loadedBefore.get(start);
    if (more > mostExtra)
      throw new Error(
        `${start} would load ${more} bytes more for the first screen of the chat, over the ${mostExtra} that scripts/bundle-first-parts.mjs allows`,
      );
  }
  return [count, groups.length];
}

/** No file of the bundle names a part that is gone, and none of the new files waits for itself. */
async function assertJoined({ outputs, joined, folder, chunks }) {
  const gone = new Set(
    [...joined].filter(([, { was }]) => outputs[was] === undefined).map(([part]) => part),
  );
  for (const where of [folder, chunks])
    for (const name of await readdir(where)) {
      if (!name.endsWith(".mjs")) continue;
      for (const [, part] of (await readFile(path.join(where, name), "utf8")).matchAll(
        /["'`]\.\/(?:chunks\/)?([A-Za-z0-9_-]+\.mjs)["'`]/g,
      ))
        if (gone.has(part))
          throw new Error(
            `${name} still asks for ${part}, which was joined with others (scripts/bundle-first-parts.mjs)`,
          );
    }
  for (const file of new Set([...joined.values()].map((now) => now.file)))
    if (needsItself(outputs, file))
      throw new Error(`${file} needs a file that needs it (scripts/bundle-first-parts.mjs)`);
}

const named = new Set(MOMENTS.flat());
if (named.size !== FIRST_SCREEN.length || FIRST_SCREEN.some((name) => !named.has(name)))
  throw new Error(
    "MOMENTS in bundle-first-parts.mjs and FIRST_SCREEN in start-pack.mjs name different parts",
  );
