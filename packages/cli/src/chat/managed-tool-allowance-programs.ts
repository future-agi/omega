/**
 * The commands a `tools.allow` rule (managed-tool-allowance.ts) can cover, read by name and by option.
 *
 * Every list here says what is known: a program, an option or an address that is not on it asks, as without the rule. So a
 * new option of `curl`, a shortened one and a program nobody thought of all open the card. An option belongs on a list only
 * when the line shows every file it reads or writes, and when it sends nothing but the request itself.
 */
import { classifyOmegaCommandRisk } from "@omega/core";
import { regExpExec, regExpTest } from "../own-fields.js";

/** What is known of one program. */
interface KnownOptions {
  /** A word of short options. The group is what follows an option that takes a value: empty when that is the next word. */
  readonly short: RegExp;
  /** Long options, by their full names. */
  readonly long: ReadonlySet<string>;
  /** Long options that take a value, in the same word after `=` or as the next one. */
  readonly valued: ReadonlySet<string>;
  /** What every other word must look like, when that is not left to the check of the paths. */
  readonly operand?: RegExp;
}

function known(short: RegExp, long: string, valued: string, operand?: RegExp): KnownOptions {
  const names = (list: string): ReadonlySet<string> => new Set(list.split(" "));
  return { short, long: names(long), valued: names(valued), ...(operand && { operand }) };
}

/** An address `curl` and `wget` read as written: no user name in it, and no list or range that `curl` would expand. */
const WEB_ADDRESS = /^https?:\/\/(?:[\w.-]+|\[[\da-fA-F:.]+\])(?::\d+)?(?:[/?#][^\s[\]{}]*)?$/u;

const DOWNLOADS: ReadonlyMap<string, KnownOptions> = new Map([
  [
    "curl",
    known(
      /^-(?:[#046fiILNOqRsSv]+|[#046fiILNOqRsSv]*[Amor](.*))$/u,
      "compressed create-dirs disable fail fail-early fail-with-body head http1.0 http1.1 http2 include ipv4 ipv6 location " +
        "no-buffer no-progress-meter progress-bar remote-name remote-name-all remote-time retry-all-errors " +
        "retry-connrefused show-error silent tlsv1.2 tlsv1.3 verbose",
      "connect-timeout limit-rate max-filesize max-redirs max-time output output-dir range retry retry-delay " +
        "retry-max-time user-agent",
      WEB_ADDRESS,
    ),
  ],
  [
    "wget",
    known(
      /^-(?:[46cNqSvx]*(?:n[cdHv])?|[46cNqSvx]*[OPTtU](.*))$/u,
      "continue force-directories https-only inet4-only inet6-only no-clobber no-directories no-host-directories " +
        "no-verbose quiet retry-connrefused server-response show-progress spider timestamping verbose",
      "connect-timeout directory-prefix max-redirect output-document progress read-timeout timeout tries user-agent " +
        "wait waitretry",
      WEB_ADDRESS,
    ),
  ],
]);

const NODE_PACKAGES = known(
  /^-(?:[BDEOPSdqsWy]+|[CFw](.*))$/u,
  "dev dry-run exact frozen-lockfile ignore-scripts ignore-workspace-root-check immutable json legacy-peer-deps no-audit no-fund " +
    "no-lockfile no-optional no-package-lock no-progress no-save offline optional package-lock-only peer prefer-dedupe " +
    "prefer-offline prod production quiet save save-dev save-exact save-optional save-peer save-prod silent " +
    "strict-peer-deps verbose workspace-root workspaces",
  "audit cwd dir filter fund include loglevel omit prefix progress reporter workspace",
);
const PYTHON_PACKAGES = known(
  /^-(?:[qUv]+|[qUv]*[cert](.*))$/u,
  "disable-pip-version-check dry-run force-reinstall no-cache-dir no-compile no-deps no-input pre prefer-binary quiet " +
    "require-hashes upgrade verbose",
  "constraint editable no-binary only-binary progress-bar requirement retries target timeout upgrade-strategy",
);
const SYSTEM_PACKAGES = known(
  /^-[qy]+$/u,
  "assume-yes assumeyes no-cache no-install-recommends quiet yes",
  "",
);

/** Read after `install`, `add` or `i`. What a package's own scripts do is not checked. */
const INSTALLERS: ReadonlyMap<string, KnownOptions> = new Map([
  ...["npm", "pnpm", "yarn"].map((name) => [name, NODE_PACKAGES] as const),
  ...["pip", "pip3"].map((name) => [name, PYTHON_PACKAGES] as const),
  ...["apk", "apt", "apt-get", "brew", "yum"].map((name) => [name, SYSTEM_PACKAGES] as const),
]);

/** Programs that only read text and print it: the only ones that may stand after a pipe. */
const FILTERS: ReadonlySet<string> = new Set("cat cut grep head jq nl sort tail tr wc".split(" "));
const FILTER_OPTIONS = known(
  /^-[^-]/u,
  "compact-output count ignore-case invert-match line-number only-matching raw-output",
  "bytes lines max-count",
);

/**
 * Programs that may stand beside a download or an install in one line, when the command is of low risk on its own. No
 * command of the shell that sets a variable is among them (`read`, `printf -v`, `unset`): it could change what a later one runs.
 */
const BESIDE: ReadonlySet<string> = new Set(
  "cargo echo git go ls make mkdir node npm pip pip3 pnpm pwd pytest python python3 true tsc yarn".split(
    " ",
  ),
);

/**
 * Whether a command is one a rule can cover: a download or an install whose options are all known, a filter, `cd` to one named
 * folder, or a command of low risk by a program known to be harmless beside them or shown as a file (`./build.sh`).
 *
 * @param command - The command's words, joined by single spaces; no word holds one.
 */
export function isKnownCommand(command: string): boolean {
  const all = command.split(" ");
  const words = /^python[\d.]* -m pip /u.test(command) ? all.slice(2) : all;
  const [program = "", ...args] = words;
  // `cd` alone is the home folder, `cd -` the previous one, and two names are a replacement in zsh.
  if (program === "cd" || program === "pushd") return args.length === 1 && /^[^-+]/u.test(args[0]!);
  const options = FILTERS.has(program) ? FILTER_OPTIONS : DOWNLOADS.get(program);
  if (options !== undefined) return hasOnlyKnownOptions(args, options);
  const installer = INSTALLERS.get(program);
  const verb = args.findIndex((word) => /^(?:install|add|i)$/u.test(word));
  // An option before the word `install` is one no list was read for.
  if (installer !== undefined && verb >= 0)
    return verb === 0 && hasOnlyKnownOptions(args.slice(1), installer);
  return (
    (BESIDE.has(all[0]!) || all[0]!.includes("/")) &&
    classifyOmegaCommandRisk(command).level === "low"
  );
}

/** Whether every pipe in a line leads into a filter. Its quoted parts must be replaced before, so no pipe in them counts. */
export function pipesOnlyIntoFilters(line: string): boolean {
  return [...line.matchAll(/(?<!\|)\|(?!\|)&?[ \t]*([^\s|&;<>]*)/gu)].every(([, program]) =>
    FILTERS.has(program!),
  );
}

function hasOnlyKnownOptions(args: readonly string[], listed: KnownOptions): boolean {
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at]!;
    if (word === "-" || !word.startsWith("-")) {
      if (listed.operand !== undefined && !regExpTest(listed.operand, word)) return false;
      continue;
    }
    let takesNext: boolean;
    if (word.startsWith("--")) {
      const [name = "", ...rest] = word.slice(2).split("=");
      if (listed.long.has(name) && rest.length === 0) continue;
      if (name === "" || !listed.valued.has(name)) return false;
      takesNext = rest.length === 0;
    } else {
      const short = regExpExec(listed.short, word);
      if (short === null) return false;
      takesNext = short[1] === "";
    }
    // The value must not look like an option itself: a program may read it as one.
    if (takesNext) {
      at += 1;
      if (at >= args.length || /^-./u.test(args[at]!)) return false;
    }
  }
  return true;
}
