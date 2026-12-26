// Why a project did not load, for the entry that is shown in its place, and why a run failed. The words are ours, as those of the Python bridge
// (sdks/python/omega_bridge/_load_errors.py): the kind of the error, files inside the project, line numbers, a code of a fixed list, and the names
// of packages and variables. Nothing of the error's own text is said: it can hold what the project read, and no mask finds every value.
// `name` is a key that the project asked for while it was loading: Omega starts the project once more with it when it has it
// (packages/studio/src/boundary/protected-project-loader.ts).
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NEUTRAL = Object.freeze({
  code: "discovery_failed",
  message: "Adapter discovery failed",
  hint: null,
});
const PACKAGES = new Set(["node_modules", "venv", "env"]);
const KEY = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN)\b/;
const SECRET_NAMES = [
  "KEY",
  "TOKEN",
  "SECRET",
  "PASS",
  "AUTH",
  "CREDENTIAL",
  "_URL",
  "_URI",
  "DSN",
  "HEADERS",
  "PROXY",
];
/** The project's code runs in this process and can change RegExp.prototype: this pattern carries what a replacement reads of it. */
const REPLACE = RegExp.prototype[Symbol.replace],
  KEY_TEXT = Object.defineProperties(
    /\b(?:sk-|AIza|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9._*-]{4,}/gu,
    {
      exec: { value: RegExp.prototype.exec },
      flags: { value: "gu" },
      global: { value: true },
      unicode: { value: true },
    },
  );

/** A line of ours that names a file of the project: a folder or a file can have a key, or a value of the environment, in its name. */
function shown(text) {
  const values = Object.entries(process.env)
    .filter(
      ([name, value]) =>
        value.length >= 6 && SECRET_NAMES.some((part) => name.toUpperCase().includes(part)),
    )
    .map(([, value]) => value);
  for (const value of [...new Set(values)].sort((a, b) => b.length - a.length))
    text = text.replaceAll(value, "[redacted]");
  return Reflect.apply(REPLACE, KEY_TEXT, [text, "[redacted]"]);
}

/** The name of an error's class. A program can set it to any text, so only what can be a name is taken. */
const kindOf = (error) =>
  [error?.name, error?.constructor?.name].find(
    (name) => typeof name === "string" && name !== "Object" && /^[A-Za-z_$][\w$]{0,79}$/.test(name),
  ) ?? "Error";
const SYSTEM_CODES = new Set([...Object.keys(constants.errno), "ENOTFOUND", "EAI_AGAIN"]);
/** What the system or Node calls the fault (ECONNREFUSED, ERR_INVALID_URL), or the status that a provider answered with. */
function codeOf(error) {
  const code = [error?.code, error?.cause?.code].find(
    (value) =>
      typeof value === "string" &&
      (SYSTEM_CODES.has(value) || /^ERR_[A-Z][A-Z_]{1,59}$/.test(value)),
  );
  if (code !== undefined) return code;
  const status = ["statusCode", "status"]
    .map((name) => Object.getOwnPropertyDescriptor(Object(error), name)?.value)
    .find((value) => Number.isInteger(value) && value >= 400 && value <= 599);
  if (status !== undefined) return `status ${status}`;
  return error instanceof SyntaxError ? jsonPlace(error) : undefined;
}
/** Where a text stops being JSON. Node quotes a piece of the text beside it, and that is what the project read. */
function jsonPlace(error) {
  const text = String(error.message);
  if (!/is not valid JSON|in JSON at position|JSON input/u.test(text)) return undefined;
  const [, line, column] = /\(line (\d+) column (\d+)\)/u.exec(text) ?? [],
    position = /at position (\d+)/u.exec(text)?.[1];
  const place =
    line !== undefined
      ? `, line ${line} column ${column}`
      : position !== undefined
        ? `, position ${position}`
        : "";
  return `the text is not valid JSON${place}`;
}

/** A word of the source that Node names in a syntax error is left out, unless it is one of the language. */
const LANGUAGE = new Set([
  "async",
  "await",
  "case",
  "catch",
  "class",
  "const",
  "default",
  "else",
  "export",
  "extends",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "let",
  "new",
  "return",
  "static",
  "super",
  "this",
  "throw",
  "try",
  "typeof",
  "var",
  "while",
  "with",
  "yield",
]);
/** The parser's sentence about the source, without a word of the source. */
function grammar(said) {
  const first = String(said).split(/[\n\r\u2028\u2029]/u, 1)[0];
  // Of an import that a module does not give, both names stand in the source as names.
  if (
    /^The requested module '[\w@./:-]{1,120}' does not provide an export named '[\w$]{1,80}'$/u.test(
      first,
    )
  )
    return first;
  // What was found in place of the expected sign ("got ...") is a piece of the source.
  const words = first
    .replace(/(["'`])(?:(?!\1).)*\1/gu, (whole) =>
      LANGUAGE.has(whole.slice(1, -1)) || !/[\p{L}\p{N}]/u.test(whole) ? whole : "",
    )
    .replace(/^(Invalid regular expression).*$/u, "$1")
    .replace(/,? got .*$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
  return words.length <= 160 ? words : "";
}

function inProject(file, root) {
  let relative;
  try {
    relative = path.relative(
      root,
      realpathSync(file.startsWith("file:") ? fileURLToPath(file) : file),
    );
  } catch {
    return undefined;
  }
  const parts = relative.split(path.sep);
  return relative === "" ||
    path.isAbsolute(relative) ||
    parts.some((part) => part.startsWith(".") || PACKAGES.has(part))
    ? undefined
    : parts.join("/");
}
/** Where a file of the project has its syntax error: Node says it only when it runs the file itself, and for TypeScript in the stack. */
function syntaxError(error, root) {
  const named =
    typeof error.projectFile === "string"
      ? error.projectFile
      : /^(file:.*|\/.*):\d+\n/.exec(error.stack ?? "")?.[1];
  const file = named === undefined ? undefined : inProject(named, root);
  if (file === undefined) return undefined;
  let stack = String(error.stack ?? ""),
    said = error.message;
  if (!/^[^\n]*:\d+\n/.test(stack)) {
    stack =
      spawnSync(process.execPath, ["--check", path.join(root, file)], {
        encoding: "utf8",
        timeout: 5000,
        env: {},
      }).stderr ?? "";
    said = /^SyntaxError[^:\n]*: (.*)$/m.exec(stack)?.[1] ?? said;
  }
  const at = /^[^\n]*:(\d+)\n/.exec(stack)?.[1],
    words = grammar(said);
  const place = at === undefined ? file : `${file}:${at}`;
  return {
    ...NEUTRAL,
    message: shown(`${place} has a syntax error${words === "" ? "" : `: ${words}`}`),
    hint: shown(
      at === undefined
        ? `Correct ${file} and save the file.`
        : `Correct line ${at} of ${file} and save the file.`,
    ),
  };
}
/** The first line of the project's own on the stack, the nearest one to the error. */
function placeOf(error, root) {
  for (const [, file, at] of String(error?.stack ?? "").matchAll(
    /(?:\(|at (?:async )?)((?:file:|\/|[A-Za-z]:\\)[^()\n]*?):(\d+):\d+\)?$/gm,
  )) {
    const named = inProject(file, root);
    if (named !== undefined) return { file: named, at };
  }
  return undefined;
}
/** The command that shows a person the whole error in their own terminal. */
function runIt(file) {
  const flag =
    /\.[mc]?ts$/.test(file) && !process.features.typescript ? "--experimental-strip-types " : "";
  return `node ${flag}${/^[\w./@-]+$/.test(file) ? file : JSON.stringify(file)}`;
}
function askedFor(error) {
  for (
    let each = error, depth = 0;
    each instanceof Error && depth < 8;
    each = each.cause, depth++
  ) {
    const name = KEY.exec(each.message)?.[0];
    if (name !== undefined && !/^(FI_|OMEGA_|PYTHON|NODE_)/.test(name) && !process.env[name])
      return name;
  }
  return undefined;
}

/** An error in one line for a run that failed: its kind, its code, and the key that it asks for by its name. */
export function errorLine(error) {
  if (!(error instanceof Error) && typeof error?.message !== "string") return "";
  const name = askedFor(error);
  return [kindOf(error), codeOf(error), ...(name === undefined ? [] : [`${name} is not set`])]
    .filter((part) => part !== undefined)
    .join(": ");
}
/** The error behind a frame of runFailure, for tellFailure. */
const behind = new WeakMap();
/** The end of a run that failed. */
export function runFailure(error, code = "adapter_failed") {
  const said = errorLine(error);
  const frame = {
    kind: "error",
    message: `Agent execution failed${said === "" ? "" : `: ${said}`}`,
    code,
  };
  behind.set(frame, error);
  return frame;
}
/** An error with what caused it, as Node prints it. The fields that it carries (a request, its headers) are left out. */
function wholeError(error) {
  const parts = [];
  for (
    let each = error, depth = 0;
    each !== undefined && each !== null && depth < 8;
    each = each.cause, depth++
  )
    parts.push(
      typeof each.stack === "string" && each.stack !== ""
        ? each.stack
        : String(typeof each.message === "string" ? each.message : each),
    );
  return parts.join("\ncaused by ").slice(0, 65_536);
}
/** An error is the project's own object, and a field of it can throw. */
export function readable(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}
/**
 * What a failed run says beside its kind: the file and line in the project, and where a person sees the whole error. `log` is for this
 * process's error output, which the host shows with the project's keys hidden, as all output of an agent: the whole error in the
 * terminal of a person (`errors` is "whole", omega dev), and never a word of it on a server ("short", omega serve), where it can hold
 * what somebody typed. With the recording of contents off there is nothing to show.
 */
export function tellFailure(frame, { root, entry, errors, contentLane }) {
  const error = behind.get(frame);
  if (error === undefined || error === null) return { message: frame.message };
  const place = readable(() => placeOf(error, root));
  const line = shown(
    place === undefined ? frame.message : `${frame.message} (${place.file}:${place.at})`,
  );
  const message = line.length > 200 ? frame.message : line;
  if (!contentLane || (errors !== "whole" && errors !== "short")) return { message };
  const log = (errors === "whole" && readable(() => wholeError(error))) || message;
  return {
    message: `${message}. ${errors === "whole" ? "The whole error is in the terminal of omega dev" : "To see the whole error, run it with omega dev"}.`,
    log: `omega-bridge: run of ${entry} failed: ${log}\n`,
  };
}
/** The key that a model of the AI SDK would stop for: its provider reads the key when it makes the headers of a call, and names it when there is none. */
export function missingKey(model) {
  const headers = model?.config?.headers;
  if (typeof headers !== "function") return undefined;
  try {
    const made = headers();
    if (typeof made?.catch === "function") made.catch(() => {});
    return undefined;
  } catch (error) {
    return askedFor(error);
  }
}

/** `ship.libraries` of release/distribution.json, without the scope (tests/load-failure.test.mjs compares the two). */
const PUBLISHED_LIBRARIES = new Set(
  (
    "memory core sdk studio-protocol studio-ui agent-harness bench browser-tools-provider " +
    "code-worker-adapter gateway model-provider-adapter model-chat-provider " +
    "model-response-provider realtime-adapter realtime-room-provider realtime-web-provider " +
    "realtime-telephony-provider robotics-adapter robotics-ros2-provider " +
    "sandbox-hosted-provider workflow-runtime-adapter workflow-local-provider " +
    "workflow-graph-provider studio-adapter-omega-agents langchain-adapter " +
    "computer-use-provider hub bridge-runtime-node studio-adapter-bridge studio agent-server"
  ).split(" "),
);

/** The next step for a package that is not there. npm has Omega's under their published names, and somebody else's under the short ones. */
function installStep(name, file) {
  const short = /^@omega\/(.+)$/.exec(name)?.[1];
  if (short === undefined)
    return `Install ${name} in the project, for example with npm install, then save ${file}.`;
  return PUBLISHED_LIBRARIES.has(short)
    ? `Install it in the project with npm install "${name}@npm:@future-agi/omega-${short}@^1", then save ${file}.`
    : `Omega does not publish ${name}, and a package that npm has under this name is not Omega's. Correct the import in ${file} and save the file.`;
}

/** What an import names that is not there: a package by its name, or a file of the project. */
function notThere(error, root) {
  const missing = /Cannot find (?:package|module) '([^']+)'/.exec(error.message)?.[1],
    from = / imported from (.+)$/m.exec(error.message)?.[1] ?? error.requireStack?.[0];
  const file = from === undefined ? undefined : inProject(from, root);
  if (missing === undefined || file === undefined) return NEUTRAL;
  // A short name for a folder ("paths" of tsconfig.json), which the TypeScript compiler knows and Node does not.
  if (/^[@~]\/[\w./@-]{0,100}$/.test(missing))
    return {
      ...NEUTRAL,
      message: shown(`Error: Cannot find '${missing}' (${file})`),
      hint: shown(
        `Omega does not follow the short names of tsconfig.json ("paths"). Write the path of the file in the import in ${file}, for example ./tools.js, and save the file.`,
      ),
    };
  if (!path.isAbsolute(missing) && !missing.startsWith(".")) {
    const name = /^(?:@[\w.-]{1,100}\/)?[\w.-]{1,100}(?=\/|$)/.exec(missing)?.[0];
    return {
      ...NEUTRAL,
      message: shown(
        `Error: Cannot find ${name === undefined ? "a package" : `the package '${name}'`} (${file})`,
      ),
      hint: shown(
        name === undefined
          ? `Correct the import in ${file} and save the file.`
          : installStep(name, file),
      ),
    };
  }
  const relative = path.isAbsolute(missing) ? path.relative(root, missing) : missing;
  const name = relative.startsWith("..") ? path.basename(missing) : relative;
  return {
    ...NEUTRAL,
    message: shown(
      `Error: Cannot find ${/^[\w ./@-]{1,200}$/.test(name) ? `the file '${name.split(path.sep).join("/")}'` : "a file"} (${file})`,
    ),
    hint: shown(`Correct the import in ${file} and save the file.`),
  };
}

export function loadFailure(error, projectRoot) {
  const root = realpathSync(projectRoot);
  const syntax = error instanceof SyntaxError ? syntaxError(error, root) : undefined;
  if (syntax !== undefined) return { loadError: syntax };
  if (error?.code === "ERR_MODULE_NOT_FOUND" || error?.code === "MODULE_NOT_FOUND")
    return { loadError: notThere(error, root) };
  // `loadedFile` is the file that was being loaded (registry.mjs): an error can have no line of the project on its stack.
  const place = placeOf(error, root),
    loaded = typeof error?.loadedFile === "string" ? inProject(error.loadedFile, root) : undefined;
  const file = place?.file ?? loaded;
  if (file === undefined) return { loadError: NEUTRAL };
  const name = askedFor(error),
    code = codeOf(error),
    where = place === undefined ? file : `${file}:${place.at}`,
    line = place === undefined ? file : `${file} line ${place.at}`;
  return {
    loadError: {
      ...NEUTRAL,
      message: shown(`${kindOf(error)}${code === undefined ? "" : `: ${code}`} (${where})`),
      hint: shown(
        name === undefined
          ? `${place === undefined ? file : `Line ${place.at} of ${file}`} stopped it. To see the whole error, run \`${runIt(loaded ?? file)}\`. Repair the cause and save the file.`
          : `${line} needs ${name}.`,
      ),
    },
    ...(name === undefined ? {} : { name }),
  };
}

const NAME_ONE = "Write the name of a compiled graph of that file in langgraph.json and save.";
/** Why a graph that langgraph.json names is not taken, by the reason of registry.mjs and of the adapter. */
const GRAPH_REFUSALS = {
  export_not_found: ["export_not_found", "does not exist", NAME_ONE],
  not_compiled: ["kind_mismatch", "is a StateGraph that is not compiled", "Name the result of its compile() in langgraph.json and save."],
  factory: [
    "kind_mismatch",
    "is a function, not a compiled graph",
    "Export the graph that it returns, write the name of that export in langgraph.json and save.",
  ],
  kind_mismatch: ["kind_mismatch", "is not a compiled graph", NAME_ONE],
  other_copy: [
    "kind_mismatch",
    "is made with another copy of @langchain/langgraph than the one this project has",
    'Look at "npm ls @langchain/langgraph": the project may hold the package twice.',
  ],
  own_checkpointer: [
    "module_failed",
    "is compiled with a checkpointer of its own",
    "Compile it without one and save: Omega keeps the state of its threads.",
  ],
  own_pauses: [
    "module_failed",
    "is compiled with pauses (interruptBefore, interruptAfter)",
    "Compile it without them and save: Omega runs a JavaScript graph without pauses.",
  ],
};
/** Why a graph of langgraph.json (`module`, `exported`) did not load, as loadFailure says it of a project that is searched for agents. */
export function graphFailure(error, projectRoot, module, exported) {
  const root = realpathSync(projectRoot);
  const code = "module_failed";
  if (error?.message === "typescript_unavailable")
    return {
      loadError: {
        code,
        message:
          "This Omega installation cannot compile the TypeScript graph: the esbuild package is missing.",
        hint: "Build to .js/.mjs and point langgraph.json at the built file, or reinstall Omega.",
      },
    };
  if (error?.message === "typescript_invalid") {
    const file =
        typeof error.projectFile === "string" ? inProject(error.projectFile, root) : undefined,
      line = error.line;
    return {
      loadError: {
        code,
        message: shown(
          file === undefined
            ? "A TypeScript module of the graph does not compile"
            : `${file}${line === undefined ? "" : `:${line}`} does not compile`,
        ),
        hint: shown(
          file === undefined || line === undefined
            ? "Correct the syntax error that tsc --noEmit reports and save the file."
            : `Correct line ${line} of ${file} and save the file.`,
        ),
      },
    };
  }
  const refusal = Object.hasOwn(GRAPH_REFUSALS, error?.message ?? "")
    ? GRAPH_REFUSALS[error.message]
    : undefined;
  if (refusal !== undefined) {
    const file = String(module).replace(/^\.\//, "");
    return {
      loadError: {
        code: refusal[0],
        message: shown(`\`${exported}\` in ${file} ${refusal[1]}`),
        hint: refusal[2],
      },
    };
  }
  // Node names no file for a JavaScript file with a typing error: it is looked for in the graph's own file.
  if (
    error instanceof SyntaxError &&
    error.projectFile === undefined &&
    /\.[cm]?js$/.test(error.loadedFile ?? "") &&
    placeOf(error, root) === undefined &&
    spawnSync(process.execPath, ["--check", error.loadedFile], { timeout: 5000, env: {} }).status ===
      1
  )
    Object.defineProperty(error, "projectFile", { value: error.loadedFile });
  const failed = loadFailure(error, projectRoot);
  // What has no place in the project is a fault of the selection itself.
  return failed.loadError.hint === null
    ? undefined
    : { ...failed, loadError: { ...failed.loadError, code } };
}
