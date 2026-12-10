// Which tracked files are dependency lockfiles, and the `-L` argument OSV-Scanner 2.6.0 reads each by.
//
// Fix round 3 of OSS-CI-PUBLIC: the gate kept eight exact file names plus requirements*.txt, so two
// hashed pip locks that CI itself installs (such as python-requirements.lock, Semgrep's toolchain)
// and names OSV-Scanner's own discovery reads
// (npm-shrinkwrap.json, dev-requirements.txt) were scanned by nothing. Every tracked blob of the
// commit now goes through three nets, with no exclusion but the reviewed scan scope below (the seeds are scanned too; scan.mjs drops a
// finding on a recorded, byte-identical seed only):
//   1. names, per ecosystem (NAMED, PIP_NAME, go.sum mapped to the go.mod OSV-Scanner reads);
//   2. content: a file every line of which is pip requirement syntax with at least one exact pin is a
//      pip lock under any name (`requirements.txt:<path>`);
//   3. the catch-all: a *.lock, *.lockb or *.lockfile neither net classified is refused, so a lock
//      format the gate does not know fails the scan instead of passing unread.
// scan.mjs adds the fourth net: OSV-Scanner's own discovery over the exported tree must report no
// file this module did not list.

/** Lockfile names OSV-Scanner 2.6.0 reads by plain path (each checked with the pinned binary). */
export const NAMED = new Map([
  ["pnpm-lock.yaml", "pnpm"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
  ["yarn.lock", "yarn"],
  ["poetry.lock", "poetry"],
  ["uv.lock", "uv"],
  ["Pipfile.lock", "pipenv"],
  ["pdm.lock", "pdm"],
  ["Cargo.lock", "cargo"],
  ["go.mod", "go"],
]);

/** PEP 751 lock names: pylock.toml and pylock.<name>.toml. */
const PYLOCK = /^pylock(?:\.[^.]+)?\.toml$/;
/** pip files by name: *requirements*.txt / .in, *constraints*.txt / .in, or any .txt under requirements/. */
const PIP_NAME = /(?:requirements|constraints)[^/]*\.(?:txt|in)$/i;
/** The catch-all: a name that says "lock" in a form no ecosystem table above accounts for. */
const LOCK_NAME = /\.(?:lock|lockb|lockfile)$/i;

/** A line that may start a pin (`name==`, `name[extra] ==`): the cheap test before parsing. */
const PIN_LINE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]\n]*\])?[ \t]*==/m;
/** pip's option lines (requirements-file format). */
const OPTION = /^(?:-[rcief]|--(?:requirement|constraint|index-url|extra-index-url|no-index|find-links|editable|no-binary|only-binary|prefer-binary|require-hashes|pre|trusted-host|use-feature|config-settings|global-option|hash)\b)/;
const SPEC = String.raw`(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+`;
/** One requirement: name, extras, a specifier list or `@ url`, an environment marker. */
const REQUIREMENT = new RegExp(String.raw`^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\s*\[[A-Za-z0-9._,\s-]*\])?\s*(?:${SPEC}(?:\s*,\s*${SPEC})*|@\s*\S+)?\s*(?:;.*)?$`);

/**
 * Whether `text` is a pip requirements file with at least one exact pin: every logical line (a
 * trailing backslash joins lines) is blank, a comment, a pip option or a requirement, whose
 * `--hash=...` options are allowed. Pure.
 */
export function isPipRequirements(text) {
  if (typeof text !== "string" || text.includes("\0") || !PIN_LINE.test(text)) return false;
  let pins = 0;
  for (const raw of text.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const line = raw.replace(/(?:^|\s)#.*$/, "").trim();
    if (!line || OPTION.test(line)) continue;
    const requirement = line.replace(/\s--hash[=\s]\s*\S+/g, "").trim();
    if (!REQUIREMENT.test(requirement)) return false;
    if (/^[^;@]*?(?<![=!<>~])===?(?!=)/.test(requirement)) pins += 1;
  }
  return pins > 0;
}

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const sibling = (path, name) => (parentOf(path) ? `${parentOf(path)}/${name}` : name);

/**
 * Every dependency lockfile among `trackedFiles` (all of a commit's blob paths), with the `-L`
 * argument OSV-Scanner reads it by, and every file that looks like a lockfile the gate cannot read.
 * `readText(path)` returns the file's text (or null); it is called only for files no name classified.
 * Pure but for `readText`.
 *
 * @returns {{ lockfiles: {path: string, kind: string, arg: string}[], refused: {path: string, reason: string}[] }}
 */
export function lockfilesOf(trackedFiles, readText) {
  const tracked = new Set(trackedFiles);
  const lockfiles = [];
  const refused = [];
  for (const path of [...tracked].sort()) {
    const name = path.split("/").pop();
    const inRequirementsDir = parentOf(path).split("/").pop() === "requirements" && /\.txt$/i.test(name);
    if (NAMED.has(name)) lockfiles.push({ path, kind: NAMED.get(name), arg: path });
    else if (PYLOCK.test(name)) lockfiles.push({ path, kind: "pylock", arg: path });
    else if (name === "go.sum") {
      const mod = sibling(path, "go.mod");
      if (tracked.has(mod)) lockfiles.push({ path, kind: "go", arg: mod });
      else refused.push({ path, reason: "a go.sum with no tracked go.mod beside it (OSV-Scanner reads the module graph from go.mod)" });
    } else if (PIP_NAME.test(name) || inRequirementsDir) lockfiles.push({ path, kind: "pip", arg: `requirements.txt:${path}` });
    else if (isPipRequirements(readText(path))) lockfiles.push({ path, kind: "pip", arg: `requirements.txt:${path}` });
    else if (LOCK_NAME.test(name)) refused.push({ path, reason: "a lock file in no format the gate reads: teach lockfiles.mjs its kind, or rename it if it is not a dependency lock" });
  }
  return { lockfiles, refused };
}

/** The distinct `-L` arguments, sorted (a go.sum and its go.mod share one). Pure. */
export const osvArguments = (lockfiles) => [...new Set(lockfiles.map((item) => item.arg))].sort();

/** The files OSV-Scanner's own discovery read that no `-L` argument names. Pure. */
export function unlisted(discovered, lockfiles) {
  const named = new Set(lockfiles.map((item) => item.arg.replace(/^requirements\.txt:/, "")));
  return [...new Set(discovered)].filter((file) => !named.has(file)).sort();
}

// Scan scope (scan-scope.json): the one reviewed way a tracked lockfile is left out of the OSV scan.
// An exclusion is a single path glob (`*` within a segment, `**` across segments) for one tool, with a
// reason, an owner listed in baseline.json, the date it was accepted and an expiry at most 30 days
// later. Like a baseline entry it fails closed: past its expiry the scan itself fails (nothing is
// quietly scanned less), and a malformed entry fails it too. Never excluded: anything under the kit's
// own directory (its hashed lock and the seeds). scan.mjs lists what was excluded in the receipt.

/** The kit's own directory: no exclusion reaches a file under it. */
export const KIT_DIR = "scripts/ci/security/";
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (value) => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/** A path glob as a RegExp: `**` matches across `/`, `*` and `?` stay within one segment. Pure. */
export function globToRegExp(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/**
 * Check scan-scope.json and return the exclusions that apply to `tool`. Throws when the file is
 * malformed, an entry lacks a reason, an owner listed in `owners`, valid dates or a
 * pattern or well-formed kinds, is accepted after `today`, lives more than 30 days, or has expired as of
 * `today` (YYYY-MM-DD). Pure.
 */
export function scopeExclusions(config, { tool, today, owners }) {
  if (!isDate(today)) throw new Error(`scan scope: today ${JSON.stringify(today)} is not a date`);
  if (!config || config.schemaVersion !== 1 || !Array.isArray(config.exclusions)) throw new Error("scan scope: scan-scope.json needs schemaVersion 1 and an exclusions list");
  const applying = [];
  for (const [index, entry] of config.exclusions.entries()) {
    const what = `scan scope: exclusion ${index + 1} (${JSON.stringify(entry?.pattern)})`;
    if (!entry || typeof entry !== "object") throw new Error(`${what} is not an object`);
    if (typeof entry.tool !== "string" || !entry.tool) throw new Error(`${what} names no tool`);
    if (typeof entry.pattern !== "string" || !entry.pattern || entry.pattern.startsWith("/") || entry.pattern.includes("..")) throw new Error(`${what} needs a relative path pattern`);
    if (typeof entry.reason !== "string" || entry.reason.trim().length < 20) throw new Error(`${what} needs a reason`);
    if (!Object.hasOwn(owners ?? {}, entry.owner ?? "")) throw new Error(`${what}: owner ${JSON.stringify(entry.owner)} is not a person listed in baseline.json owners`);
    if (!isDate(entry.accepted) || !isDate(entry.expires)) throw new Error(`${what} needs accepted and expires dates (YYYY-MM-DD)`);
    if (Date.parse(`${entry.expires}T00:00:00Z`) - Date.parse(`${entry.accepted}T00:00:00Z`) > 30 * DAY_MS) throw new Error(`${what} lives more than 30 days (${entry.accepted} to ${entry.expires})`);
    if (entry.accepted > today) throw new Error(`${what} is accepted on ${entry.accepted}, after today (${today}); an entry cannot start its 30 days in the future`);
    if (entry.kinds !== undefined && (!Array.isArray(entry.kinds) || entry.kinds.length === 0 || !entry.kinds.every((kind) => typeof kind === "string" && kind))) throw new Error(`${what}: kinds must be a non-empty list of lockfile kinds`);
    if (entry.expires < today) throw new Error(`${what} expired on ${entry.expires} (${entry.reason}); review it again or scan the files`);
    if (entry.tool === tool) applying.push(entry);
  }
  return applying;
}

/**
 * Split `lockfiles` into those still scanned and those a scope exclusion leaves out (one record per
 * excluded lockfile, with the exclusion that did it). An exclusion matches by path glob and, when it
 * lists `kinds`, only those lockfile kinds. Nothing under KIT_DIR is ever excluded. Pure.
 */
export function applyScope(lockfiles, exclusions) {
  const rules = exclusions.map((entry) => ({ entry, regexp: globToRegExp(entry.pattern) }));
  const kept = [];
  const excluded = [];
  for (const item of lockfiles) {
    const rule = item.path.startsWith(KIT_DIR) ? undefined : rules.find(({ entry, regexp }) => regexp.test(item.path) && (!entry.kinds || entry.kinds.includes(item.kind)));
    if (rule) excluded.push({ path: item.path, kind: item.kind, pattern: rule.entry.pattern, owner: rule.entry.owner, expires: rule.entry.expires });
    else kept.push(item);
  }
  return { lockfiles: kept, excluded };
}
