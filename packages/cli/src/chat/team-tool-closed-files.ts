/**
 * The files a tool the team wrote (chat/forged-tools.ts) may not read although Node's permission model lets it read
 * the whole workspace: the protected paths chat's own file tools refuse. `.env` and `secrets` at the workspace root,
 * every name chat protects at any depth (`.ssh`), and the home credential stores and Omega's own folder where the workspace holds them.
 *
 * `.git` and the project's `.omega` stay readable, as for the commands chat runs, and so does every path
 * `OMEGA_SHELL_KERNEL_READABLE` names. Asking about a closed file (exists, stat, a name pattern) still answers: its content is closed.
 *
 * Node has no "all but these" for `--allow-fs-read`, so a module loaded with `--import` before the tool's code puts a
 * check in front of every function of `fs` and `fs.promises`, which the module loader reads through too, and of
 * `process.loadEnvFile`, and leaves source maps off. It also refuses a link that leads out of the workspace: the link
 * check (forge-symlink-guard.ts) does not walk the closed folders. With child
 * processes, workers, native addons and `process.binding` refused by the permission model, these are the ways this code
 * reads a file; the exception is a database opened by path with `node:sqlite`. It is a second belt: where the host can,
 * the shell confinement (team-tool-sandbox.ts) hides the home stores from the process itself.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { classifyProtectedPath, isForbiddenNameFamily } from "@omega/core";
import { forgeLinkAllowList } from "./forge-symlink-guard.js";
import {
  CHAT_FORBIDDEN_NAMES,
  CHAT_SHELL_KERNEL_READABLE_ENV_VAR,
  chatForbiddenPaths,
  resolveChatKernelReadablePaths,
} from "./sandbox-policy.js";
/** What is closed: `folders` holds every spelling of each closed path; `preload` is the module that closes them. */
export interface TeamToolClosedFiles {
  readonly folders: readonly string[];
  readonly preload: string;
}
/** The path as the kernel sees it, or of a path that does not exist yet, its folder's. */
function realOf(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    try {
      return path.join(realpathSync.native(path.dirname(target)), path.basename(target));
    } catch {
      return target;
    }
  }
}
/** The same module, short: it travels on the command line beside the tool's source, and Windows takes 32,767 characters. */
function packed(source: string): string {
  const bytes = deflateRawSync(source).toString("base64");
  return `import { inflateRawSync } from "node:zlib"; await import("data:text/javascript;base64," + inflateRawSync(Buffer.from("${bytes}", "base64")).toString("base64"));`;
}
/** What is closed to a team-written tool in the workspace `root`, less what the operator opened. */
export function teamToolClosedFiles(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): TeamToolClosedFiles {
  const opened = resolveChatKernelReadablePaths(env);
  const readable = (entry: string): boolean =>
    opened.includes(entry) || classifyProtectedPath(entry, root) === "history-state";
  const closed = new Map<string, string>();
  for (const entry of chatForbiddenPaths(root)) {
    if (readable(entry)) continue;
    const at = path.resolve(root, entry);
    for (const spelling of [at, realOf(at)]) if (!closed.has(spelling)) closed.set(spelling, entry);
  }
  const kept = CHAT_FORBIDDEN_NAMES.filter((name) => !readable(name));
  const roots = [...new Set([path.resolve(root), realOf(path.resolve(root))])];
  const links = roots.flatMap((at) => forgeLinkAllowList(at));
  const facts = {
    closed: [...closed].map(([at, entry]) => ({ at, entry })),
    names: kept.filter((name) => !isForbiddenNameFamily(name)),
    // An entry such as `.env.*` as the start of the names it stands for, and the names the operator opened one by one.
    families: kept.filter(isForbiddenNameFamily).map((name) => name.slice(0, -1)),
    opened,
    ignoreCase: process.platform === "darwin" || process.platform === "win32",
    roots,
    allowed: [...new Set([...links, ...links.map(realOf)])],
    variable: CHAT_SHELL_KERNEL_READABLE_ENV_VAR,
  };
  return {
    folders: [...closed.keys()],
    preload: packed(PRELOAD.replace("__FACTS__", () => JSON.stringify(facts))),
  };
}
// Runs before the tool's code and beside it, so everything it needs is taken here, once: the tool may replace any
// built-in afterwards. That is why it walks strings and arrays by index and calls through `Reflect.apply`.
//
// The tool may also move between a check and the read it was for (`process.chdir` beside a waiting read, or inside a
// getter of its options), so a path is made absolute once, as text, and only that text goes on. What gives out content
// goes one step further, as the file tools do where the kernel cannot name an open file (core's confined-file-io.ts):
// open, find the real path again, require the opened file to be the one found there, and read from that descriptor.
const PRELOAD = `
import fs from "node:fs"; import path from "node:path"; import url from "node:url"; import { parseEnv } from "node:util"; import module, { syncBuiltinESMExports } from "node:module";
const { closed, names, families, opened, ignoreCase, roots, allowed, variable } = __FACTS__;
const { apply, defineProperty, getOwnPropertyDescriptor, getPrototypeOf, ownKeys } = Reflect, { isView } = ArrayBuffer, { cwd, env, loadEnvFile } = process, { isAbsolute, resolve, sep } = path, { fileURLToPath } = url;
const { closeSync, fstatSync, lstatSync, openAsBlob, openSync, readFileSync, statSync } = fs, { open: openHandle, readFile: readByHandle } = fs.promises, real = fs.realpathSync.native;
const soon = setImmediate, Failure = Error, WrongType = TypeError, Later = Promise, FileBlob = Blob, words = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }), { decode } = words;
// The tool cannot put a setter in the way of the two numbers that tell files apart.
const numbers = getPrototypeOf(lstatSync(".", { bigint: true }));
for (const key of ["dev", "ino"]) defineProperty(numbers, key, { value: 0n, writable: true });
// Node's own reading of a file handle's number, which the tool can replace on the handle's class later.
let numberOf = (handle) => handle.fd;
try {
  const probe = await openHandle("."), { get } = getOwnPropertyDescriptor(getPrototypeOf(probe), "fd");
  await probe.close();
  numberOf = (handle) => apply(get, handle, []);
} catch {} // no handle for a folder here: the number is read the plain way
const under = (folder, target) => {
  if (target.length < folder.length) return false;
  for (let i = 0; i < folder.length; i++) if (target[i] !== folder[i]) return false;
  return target.length === folder.length || target[folder.length] === sep || folder[folder.length - 1] === sep;
};
const underAny = (folders, target) => {
  for (let i = 0; i < folders.length; i++) if (under(folders[i], target)) return true;
  return false;
};
// The rule of core's forbidden-names.ts for one folder or file name; a template such as .env.example holds no real values.
const lower = String.prototype.toLowerCase, templates = ["example", "sample", "template", "dist"], comparable = (name) => (ignoreCase ? apply(lower, name, []) : name);
const among = (list, name) => {
  for (let i = 0; i < list.length; i++) if (list[i] === name) return true;
  return false;
};
const nameEntry = (part) => {
  const wanted = comparable(part);
  for (let i = 0; i < names.length; i++) if (wanted === comparable(names[i])) return names[i];
  for (let i = 0; i < families.length; i++) {
    const start = comparable(families[i]);
    let k = 0, ending = "";
    while (k < start.length && wanted[k] === start[k]) k++;
    if (k < start.length) continue;
    for (k = 0; k < part.length; k++) ending = part[k] === "." ? "" : ending + part[k];
    if (!among(templates, apply(lower, ending, [])) && !among(opened, part)) return part;
  }
  return undefined;
};
const entryOf = (target) => {
  for (let i = 0; i < closed.length; i++) if (under(closed[i].at, target)) return closed[i].entry;
  for (let r = 0; r < roots.length; r++) {
    if (!under(roots[r], target)) continue;
    let part = "";
    for (let i = roots[r].length; i <= target.length; i++) {
      if (i < target.length && target[i] !== sep) { part += target[i]; continue; }
      const entry = nameEntry(part);
      if (entry !== undefined) return entry;
      part = "";
    }
  }
  return undefined;
};
const coded = (error, code) => (defineProperty(error, "code", { value: code, enumerable: true }), error);
const denied = (message) => coded(new Failure(message), "ERR_ACCESS_DENIED");
// The real path of an absolute one, or undefined where nothing is; throws for a closed path and for a link that leads out.
const check = (whole) => {
  const written = resolve(whole);
  let entry = entryOf(written), found;
  if (entry === undefined) {
    try { found = real(whole); } catch { return undefined; }
    entry = entryOf(found);
    if (entry === undefined && underAny(roots, written) && !underAny(roots, found) && !underAny(allowed, found)) throw denied(whole + " leads out of the workspace, which is closed to a tool the team wrote");
  }
  if (entry !== undefined) throw denied(entry + " is closed to a tool the team wrote (to open it, start Omega with " + variable + "=" + entry + ")");
  return found;
};
// One reading of the argument, so what is checked is what is opened: a URL and bytes become text, a file handle its number.
const plain = (value) => {
  if (value === null || typeof value !== "object") return value;
  if (isView(value)) return apply(decode, words, [value]);
  const number = value.fd;
  return typeof number === "number" ? number : fileURLToPath(value);
};
const absolute = (given) => (given === "" || isAbsolute(given) ? given : apply(cwd, process, []) + sep + given);
// Node answers nothing about a path outside the workspace, so a file behind an allowed link is asked for through the link.
const proven = (fd, whole) => {
  try {
    const found = check(whole), opened = fstatSync(fd, { bigint: true });
    if (found !== undefined) { const there = underAny(roots, found) ? lstatSync(found, { bigint: true }) : statSync(whole, { bigint: true }); if (there.dev === opened.dev && there.ino === opened.ino) return fd; }
    throw denied(whole + " changed while a tool the team wrote opened it");
  } catch (error) { closeSync(fd); throw error; }
};
// Node throws a wrong argument at once, before it looks for the file, and hands every other error to the callback.
const misused = (error) => error !== null && typeof error === "object" && (error.code === "ERR_INVALID_ARG_TYPE" || error.code === "ERR_INVALID_ARG_VALUE" || error.code === "ERR_OUT_OF_RANGE");
const nothingOpen = 2147483647; // a number no file has: reading from it only checks the options
// The options are read once, before anything is opened.
const settled = (given) => {
  const options = given === null || typeof given !== "object" ? given : { __proto__: null, encoding: given.encoding, flag: given.flag, signal: given.signal };
  try { readFileSync(nothingOpen, options); } catch (error) { if (misused(error)) throw error; }
  return options;
};
const readNow = (whole, given) => {
  const options = settled(given), fd = proven(openSync(whole, options ? options.flag : undefined), whole);
  try { return readFileSync(fd, options); } finally { closeSync(fd); }
};
const abortedBy = (signal) => {
  const error = new Failure("The operation was aborted", { cause: signal.reason });
  defineProperty(error, "name", { value: "AbortError" });
  return coded(error, "ABORT_ERR");
};
// The work is done in one step, so the tool never runs while a file it may not have is open: it could read it by number.
// The answer waits for a turn of the event loop, as Node's does, or a tool that asks again and again would stop its own timers.
const answerLater = (work, signal, done) => {
  let failed = null, data;
  if (signal && signal.aborted) failed = abortedBy(signal);
  else try { data = work(); } catch (error) { if (misused(error)) throw error; failed = error; }
  soon(() => {
    if (failed === null && signal && signal.aborted) failed = abortedBy(signal);
    if (failed !== null) done(failed); else done(null, data);
  });
};
const openLater = (whole, flags, mode, done) => answerLater(() => proven(openSync(whole, flags, mode), whole), undefined, done);
const readLater = (from, given, done) => {
  const options = settled(given);
  answerLater(() => (typeof from === "number" ? readFileSync(from, options) : readNow(from, options)), options ? options.signal : undefined, done);
};
const last = (args) => args[args.length - 1];
// How the calls that give out content are made; every other call keeps its own way, on the checked path.
const content = {
  openSync: (whole, args) => proven(openSync(whole, args[1], args[2]), whole),
  open: (whole, args) => openLater(whole, args.length > 2 ? args[1] : undefined, args.length > 3 ? args[2] : undefined, last(args)),
  readFileSync: (whole, args) => readNow(whole, args[1]),
  readFile: (whole, args) => readLater(whole, args.length > 2 ? args[1] : undefined, last(args)),
  openAsBlob: (whole, args) => {
    let blob;
    try { blob = new FileBlob([readNow(whole)], args[1]); } catch (error) {
      // Node's own answers: a blob that fails when it is read, as any folder gives, or a wrong argument.
      if (error.code === "EISDIR" || error.code === "EACCES") return openAsBlob(roots[0], args[1]);
      throw error.code === "ENOENT" || error.code === "ENOTDIR" ? coded(new WrongType("Unable to open file as blob"), "ERR_INVALID_ARG_VALUE") : error;
    }
    return new Later((done) => done(blob));
  },
};
// Handles whose number is closed again: held, or Node would close that number a second time when it drops them.
const refused = [];
const contentLater = {
  open: async (whole, args) => {
    const handle = await openHandle(whole, args[1], args[2]);
    try { proven(numberOf(handle), whole); } catch (error) { defineProperty(refused, refused.length, { value: handle }); throw error; }
    return handle;
  },
};
// These put the given path into their result (a stream's or an entry's), and a stream opens through \`fs.open\`.
const keepsPath = /^(?:readdir|opendir|create)/;
const guarded = (original, waits, key) => {
  const own = (waits ? contentLater : content)[key], kept = keepsPath.test(key), calls = key === "open" || key === "readFile";
  return function (...args) {
    let whole;
    try {
      if (args.length > 0) { args[0] = plain(args[0]); if (typeof args[0] === "string") { whole = absolute(args[0]); check(whole); } }
    } catch (error) {
      if (waits) return new Later((_, fail) => fail(error));
      const callback = last(args);
      if (typeof callback !== "function" || (error.code !== "ERR_ACCESS_DENIED" && error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA")) throw error;
      soon(callback, error);
      return undefined;
    }
    if (whole !== undefined && own !== undefined && (waits || !calls || typeof last(args) === "function")) return own(whole, args);
    if (whole !== undefined && !kept) args[0] = whole;
    return apply(original, this, args);
  };
};
const passes = /^(?:_.*|[A-Z].*|(?:read|readv|write|writev|close)(?:Sync)?|f(?:chmod|chown|datasync|stat|sync|truncate|utimes)(?:Sync)?|exists(?:Sync)?|(?:access|l?stat|statfs|realpath|glob)(?:Sync)?|symlink(?:Sync)?|watch|watchFile|unwatchFile)$/;
for (const [target, waits] of [[fs, false], [fs.promises, true]]) for (const key of ownKeys(target)) {
  if (typeof key !== "string" || key === "promises" || passes.test(key) || typeof target[key] !== "function") continue;
  target[key] = guarded(target[key], waits, key);
}
fs.promises.readFile = function (file, options) {
  return new Later((done, fail) => {
    const given = plain(file), end = (error, data) => (error ? fail(error) : done(data));
    if (typeof given === "string") { const whole = absolute(given); check(whole); readLater(whole, options, end); }
    else if (typeof given === "number" && typeof file !== "number") readLater(given, options, end);
    else done(readByHandle(given, options));
  });
};
process.loadEnvFile = function (file = ".env") {
  const given = plain(file);
  if (typeof given !== "string") return apply(loadEnvFile, process, [given]);
  const whole = absolute(given);
  check(whole);
  let text;
  try { text = readNow(whole, "utf8"); } catch (error) {
    if (error.code === "EISDIR") return apply(loadEnvFile, process, [{}]); // a wrong argument to Node
    throw error.code === "EACCES" || error.code === "ENOTDIR" ? coded(new Failure("ENOENT: no such file or directory, open '" + given + "'"), "ENOENT") : error;
  }
  const found = parseEnv(text), keys = ownKeys(found);
  for (let i = 0; i < keys.length; i++) if (env[keys[i]] === undefined) env[keys[i]] = found[keys[i]];
};
// With source maps on, Node reads the map a comment names, by path: they stay off.
for (const [holder, key] of [[process, "setSourceMapsEnabled"], [module, "setSourceMapsSupport"]]) if (typeof holder[key] === "function") holder[key] = () => undefined;
syncBuiltinESMExports();
`;
