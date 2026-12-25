import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { GitExecError, GitExecOptions } from "./git-exec.js";
import { argumentToCopy } from "../copy-line.js";

/**
 * Which programs Omega's own git calls may start: those of the person's own git settings, never one the project names.
 *
 * Git starts programs its settings name (filters, diff and merge drivers, a file monitor, hooks, ssh, credential
 * helpers), and a project has settings of its own in `.git/config`, as has every repository nested in it. Omega's calls
 * run without a question, so each leaves the project's programs out. A call that would then store or write a file with
 * the wrong content is not made, and its error says so. Git that the person or the model runs is not changed.
 */

/**
 * No hooks: a path below a file, where no folder can be. Git LFS puts its own hooks in the folder this names, and on
 * Windows it takes `/dev/null` for a folder of the project.
 */
export const NO_HOOKS = `core.hooksPath=${process.platform === "win32" ? `${process.env.SystemRoot ?? "C:/Windows"}/System32/cmd.exe/none`.replaceAll("\\", "/") : "/dev/null"}`;

/**
 * Options for a git call that starts no filter or driver and writes neither the index nor a ref, such as `rev-parse`.
 * No clean-up follows a call: it can start a program too.
 */
export const NO_GIT_PROGRAMS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  NO_HOOKS,
  "-c",
  "core.pager=cat",
  "-c",
  "log.showSignature=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
] as const;

/**
 * The environment for a call that reads files or objects. In a partial clone git fetches an object that is missing,
 * and a project can make any repository look like one and name the program that answers.
 */
export const NO_GIT_FETCH = { GIT_ALLOW_PROTOCOL: "none" } as const;
/** The same, for a partial clone of the person's: from a server, not from another folder with settings of its own. */
const FETCH_FROM_SERVERS = { GIT_ALLOW_PROTOCOL: "git:http:https:ssh" } as const;

/** Omega did not make the call: it could store or write a file with the wrong content. */
export class GitProgramRefusal extends Error {
  /** `remedy` is the end of `message` that is not said twice. */
  constructor(
    message: string,
    private readonly remedy = "",
  ) {
    super(message + remedy);
  }

  /** The message for the person, with the remedy only the first time. */
  tell(): string {
    if (this.remedy === "" || !told.has(this.remedy)) {
      told.add(this.remedy);
      return this.message;
    }
    return this.message.slice(0, -this.remedy.length);
  }
}

/** The remedies the person has read. */
const told = new Set<string>();

type Environment = NonNullable<GitExecOptions["env"]>;
type RunGit = (args: readonly string[], options: GitExecOptions) => Promise<string>;

/** The settings of one repository, and those of them that name a program only the project chose. */
interface Settings {
  readonly all: readonly Setting[];
  readonly project: readonly Setting[];
}

interface Setting {
  readonly key: string;
  readonly value: string;
  /** From the person's system or global settings, or the environment. */
  readonly own: boolean;
  /** The file it is in, as git names it. */
  readonly origin: string;
}

/** The commands that need no setting and no missing object. */
const STARTS_NOTHING: ReadonlySet<string> = new Set([
  "check-ref-format",
  "config",
  "for-each-ref",
  "remote",
  "rev-parse",
  "symbolic-ref",
  "version",
]);
/**
 * The commands that apply no filter or driver, but may need an object or run a hook. None writes the index: git then
 * reads a file changed in the second of the last write once more, through its filter.
 */
const NO_FILTERS: ReadonlySet<string> = new Set([
  "branch",
  "cat-file",
  "check-ignore",
  "commit-tree",
  "log",
  "ls-files",
  "merge-base",
  "merge-file",
  "rev-list",
  "update-ref",
]);

/** The settings that name a program; the file monitor and the files in a hooks folder are off in every call. */
const PROGRAM_SETTING =
  /^(core\.(sshcommand|askpass|gitproxy|alternaterefscommand)|filter\..+|diff\.external|diff\..*\.(command|textconv)|merge\..*\.driver|hook\..*\.command|remote\..*\.(uploadpack|receivepack|vcs)|submodule\..*\.update|credential\.(.*\.)?helper|gpg\.(.*\.)?(program|defaultkeycommand)|protocol\..+|lfs\.(.*\.)?(extension\..+|customtransfer\..+|standalonetransferagent))$/su;

const HELPER = "git-credential-";

/**
 * What a project may set: the setting, the exact values that are accepted, and the tool they start, if any. The tool has
 * to come from the person's PATH; a folder of the project in it does not count.
 */
const ACCEPTED: readonly (readonly [RegExp, RegExp, ((value: string) => string)?])[] = [
  [/./su, /^$/u],
  [/^filter\..+\.required$/su, /^(true|false|yes|no|on|off|0|1)$/iu],
  [/^filter\..+\.(clean|smudge)$/su, /^cat$/u, () => "cat"],
  [/^filter\..+\.(clean|smudge)$/su, /^git-lfs (clean|smudge( --skip)?) -- %f$/u, () => "git-lfs"],
  [/^filter\..+\.process$/su, /^git-lfs filter-process( --skip)?$/u, () => "git-lfs"],
  [
    /^(filter\..+\.(clean|smudge)|diff\..*\.textconv)$/su,
    /^("git-crypt"|git-crypt) (clean|smudge|diff)( --key-name=[\w-]+)?$/u,
    () => "git-crypt",
  ],
  [/^merge\..*\.driver$/su, /^(true|false)$/u],
  [/^submodule\..*\.update$/su, /^(checkout|merge|rebase|none)$/u],
  [/^protocol\..+$/su, /^never$/u],
  [/^credential\.(.*\.)?helper$/su, /^(store|cache( --timeout[= ]\d+)?)$/u],
  [/^credential\.(.*\.)?helper$/su, /^[a-z][a-z-]*$/u, (value) => `${HELPER}${value}`],
  [/^credential\.(.*\.)?helper$/su, /^!gh auth git-credential$/u, () => "gh"],
  [
    /^core\.sshcommand$/u,
    /^ssh( -i [\w~/.@-]+| -F \/dev\/null| -o IdentitiesOnly=(yes|no))*$/u,
    () => "ssh",
  ],
];

/** Of the settings that name a program, those for reaching another repository. */
const REACHES_OUT = /^(core|remote|credential|protocol)\./u;

const NESTED_LINK = /(?:^|\0)160000 [0-9a-f]+ \d\t([^\0]+)/gu;
const INDEX_MAX_BYTES = 256 * 1024 * 1024;

export function createGitGuard(run: RunGit) {
  /** What calls made at the same moment ask alike, such as one `git diff` per new file. */
  const beingRead = new Map<string, Promise<unknown>>();
  /** The same for calls that one signal stops: what is stopped with them must not fail another call. */
  const beingReadUntil = new WeakMap<AbortSignal, Map<string, Promise<unknown>>>();
  const readingsOf = ({ readings, signal }: GitExecOptions) => {
    if (readings !== undefined || signal === undefined) return readings ?? beingRead;
    const own = beingReadUntil.get(signal) ?? new Map<string, Promise<unknown>>();
    beingReadUntil.set(signal, own);
    return own;
  };

  function once<T>(
    what: string,
    directory: string,
    options: GitExecOptions,
    readIt: () => Promise<T>,
  ): Promise<T> {
    // An index or an object folder of its own changes no setting. Calls that share `readings` have one index.
    const env =
      what === "nested" && options.readings === undefined
        ? options.env
        : Object.entries(options.env ?? {}).filter(([name]) => !/INDEX|OBJECT/u.test(name));
    const key = JSON.stringify([what, directory, env]);
    const readings = readingsOf(options);
    const reading =
      (readings.get(key) as Promise<T> | undefined) ??
      readIt().finally(() => options.readings ?? readings.delete(key));
    readings.set(key, reading);
    return reading;
  }

  /** `outer` is the project around a nested repository. With `forCheckout`, also what the project sets under a condition that a new checkout may meet. */
  async function readSettings(
    directory: string,
    options: GitExecOptions,
    forCheckout = false,
    outer?: string,
  ): Promise<Settings> {
    const listed = await listSettings(directory, options);
    const all = listed.filter(({ key }) => key === "core.hookspath" || PROGRAM_SETTING.test(key));
    const conditional = listed.filter(
      ({ key, own }) => forCheckout && !own && key.startsWith("includeif."),
    );
    const isNamed = ({ key, own }: Setting) => !own && key !== "core.hookspath";
    const folders =
      conditional.length === 0 && !all.some(isNamed)
        ? ""
        : await run(
            ["-C", directory, "rev-parse", "--show-toplevel", "--git-common-dir"],
            options,
          ).catch(unlessGitRefused);
    const [top = directory, common = directory] = (folders ?? "")
      .split("\n")
      .filter((folder) => folder !== "")
      .map((folder) => path.resolve(directory, folder));
    const seen = new Set<string>();
    for (const { origin } of conditional)
      all.push(
        ...(await readFile(path.resolve(top, origin.replace(/^file:/u, "")), options, seen)),
      );
    const named = all.filter(isNamed);
    const gitsOwn = named.some(({ key }) => key.startsWith("credential."))
      ? (await run(["--exec-path"], options)).trim()
      : undefined;
    const project = named.filter(
      (setting) =>
        !isAccepted(
          setting,
          [directory, top, path.dirname(common), ...(outer === undefined ? [] : [outer])],
          gitsOwn,
        ),
    );
    // Git LFS starts these itself, whoever chose Git LFS.
    return {
      all,
      project: project.some(({ key }) => key.startsWith("lfs."))
        ? all.filter(
            (setting) =>
              project.includes(setting) ||
              /^filter\.lfs\.(clean|smudge|process)$/u.test(setting.key),
          )
        : project,
    };
  }

  /** The program settings in `file` of the project and in every file it includes, whatever the condition. */
  async function readFile(
    file: string,
    options: GitExecOptions,
    seen: Set<string>,
  ): Promise<readonly Setting[]> {
    if (seen.has(file)) return [];
    seen.add(file);
    const ask = async (...what: string[]) =>
      (
        await run(["config", "--null", "--file", file, ...what], options).catch(
          (error: Partial<GitExecError>) => {
            if (error.exitCode === 1) return "";
            throw error;
          },
        )
      )
        .split("\0")
        .filter((setting) => setting !== "")
        .map((setting) => parseSetting(setting, false));
    const found = (await ask("--list")).filter(({ key }) => PROGRAM_SETTING.test(key));
    const includes = await ask("--type=path", "--get-regexp", "^include(if\\..*)?\\.path$");
    for (const { value } of includes) {
      const included = path.resolve(path.dirname(file), value);
      if (existsSync(included)) found.push(...(await readFile(included, options, seen)));
    }
    return found;
  }

  async function listSettings(
    directory: string,
    options: GitExecOptions,
  ): Promise<readonly Setting[]> {
    const list = (...how: string[]) =>
      run(["-C", directory, "config", "--null", "--show-origin", ...how, "--list"], options);
    const listed = await list("--show-scope").catch(unlessGitRefused);
    if (listed !== undefined) {
      const fields = listed.split("\0");
      return fields.flatMap((scope, index) =>
        index % 3 === 0 && scope !== ""
          ? [
              parseSetting(
                fields[index + 2] ?? "",
                /^(system|global|command)$/u.test(scope),
                fields[index + 1],
              ),
            ]
          : [],
      );
    }
    // Before git 2.26: the settings git lists where it finds no repository are the person's.
    const own = new Set(
      (
        await run(["config", "--null", "--list"], {
          ...options,
          env: { ...options.env, GIT_DIR: "/dev/null" },
        })
      ).split("\0"),
    );
    const fields = (await list()).split("\0");
    return fields.flatMap((setting, index) =>
      index % 2 === 1 ? [parseSetting(setting, own.has(setting), fields[index - 1])] : [],
    );
  }

  /** The program settings of every repository git enters from the one around `directory`; undefined when one has a name that no call can hold. */
  async function readNested(
    directory: string,
    options: GitExecOptions,
    outer?: string,
  ): Promise<readonly Setting[] | undefined> {
    let refused: unknown;
    // The whole index, whatever folder this is. `latin1` keeps the bytes of a name that is not UTF-8.
    const index = await run(
      ["-C", directory, ...NO_GIT_PROGRAMS, "ls-files", "--stage", "--full-name", "-z", "--", ":/"],
      {
        ...options,
        env: { ...options.env, GIT_LITERAL_PATHSPECS: undefined },
        encoding: "latin1",
        maxBufferBytes: INDEX_MAX_BYTES,
      },
    ).catch((error: Partial<GitExecError>) => {
      unlessGitRefused(error);
      refused = error;
    });
    const links = [...(index ?? "").matchAll(NESTED_LINK)];
    if (refused === undefined && links.length === 0) return [];
    const top = (
      await run(["-C", directory, "rev-parse", "--show-toplevel"], options).catch(unlessGitRefused)
    )?.replace(/\n$/u, "");
    if (top === undefined) return [];
    if (refused !== undefined) throw refused;
    const found: Setting[] = [];
    for (const [, name = ""] of links) {
      const bytes = Buffer.from(name, "latin1");
      // Nothing there. A project inside WSL is not to be seen from here, so git is asked.
      if (
        existsSync(top) &&
        !existsSync(
          Buffer.concat([Buffer.from(top + path.sep), bytes, Buffer.from(`${path.sep}.git`)]),
        )
      )
        continue;
      if (!Buffer.from(bytes.toString("utf8")).equals(bytes)) return undefined;
      const nested = path.join(top, bytes.toString("utf8"));
      const own = {
        ...options,
        env: {
          ...options.env,
          GIT_DIR: ".git",
          GIT_WORK_TREE: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_INDEX_FILE: undefined,
        },
      };
      // Asked as git asks it. Where this gets no answer, git does not go in either.
      if (
        (await run(["-C", nested, "rev-parse", "--git-dir"], own).catch(unlessGitRefused)) ===
        undefined
      )
        continue;
      const { project } = await readSettings(nested, own, false, outer ?? top);
      const inside = await readNested(
        nested,
        { ...own, env: fetching(own.env, project) },
        outer ?? top,
      );
      if (inside === undefined) return undefined;
      found.push(...project, ...inside);
    }
    return found;
  }

  /** Whether `git add` in `directory` could store a file that goes through `filter`; `off` leaves the project's programs out. */
  async function storesThrough(
    filter: string,
    directory: string,
    off: readonly string[],
    options: GitExecOptions,
  ): Promise<boolean> {
    const more = { ...options, maxBufferBytes: INDEX_MAX_BYTES };
    const top = (await run(["-C", directory, "rev-parse", "--show-toplevel"], options)).replace(
      /\n$/u,
      "",
    );
    const files = await run(
      ["-C", top, ...off, "ls-files", "-z", "--modified", "--others", "--exclude-standard"],
      more,
    );
    if (files === "") return false;
    // A name that is not UTF-8 cannot be asked for.
    if (files.includes("\uFFFD")) return true;
    const used = await run(["-C", top, ...off, "check-attr", "--stdin", "-z", "filter"], {
      ...more,
      input: files,
    });
    return used.split("\0").some((value, at) => at % 3 === 2 && value === filter);
  }

  /** The arguments to run instead of `args`, and the environment, so that git starts no program the project names. */
  return async function guard(
    args: readonly string[],
    options: GitExecOptions,
  ): Promise<{ readonly args: readonly string[]; readonly env: Environment }> {
    const { at, directory } = commandOf(args, options.cwd);
    const command = args[at] ?? "";
    const guarded = (before: readonly string[], after: Iterable<string> = []) => [
      ...args.slice(0, at),
      ...before,
      command,
      ...after,
      ...args.slice(at + 1),
    ];
    if (STARTS_NOTHING.has(command) || (command === "hash-object" && args.includes("--no-filters")))
      return { args: guarded(NO_GIT_PROGRAMS), env: { ...options.env, ...NO_GIT_FETCH } };
    // Omega pushes only after the person approved this very command, so it runs as if they had typed it.
    if (command === "push") return { args, env: { ...options.env } };

    const forCheckout = command === "worktree" && args[at + 1] === "add";
    const { all, project } = await once(`settings ${forCheckout}`, directory, options, () =>
      readSettings(directory, options, forCheckout),
    );
    const accepted = (key: string) =>
      all.filter((setting) => setting.key === key && !project.includes(setting)).at(-1)?.value;
    /** The option that sets `key`. */
    const set = (key: string, value: string): readonly [string, string] => {
      // `-c` splits at the first "=".
      if (key.includes("="))
        throw new GitProgramRefusal(
          `Omega did not run git ${command}: this project's git settings name a program that cannot be left out (${quoted(key.slice(0, 80))})`,
        );
      return ["-c", `${key}=${value}`];
    };
    /** The hooks named in the settings themselves (git 2.54), which `core.hooksPath` does not cover. */
    const withoutHooks = (keys: Iterable<string>) =>
      [...keys]
        .filter((key) => key.startsWith("hook.") && options.projectHooks !== true)
        .flatMap((key) => {
          const value = accepted(key);
          return value === undefined
            ? set(key.replace(/command$/u, "enabled"), "false")
            : set(key, value);
        });
    if (NO_FILTERS.has(command))
      return {
        args: guarded([...NO_GIT_PROGRAMS, ...withoutHooks(project.map(({ key }) => key))]),
        env: fetching(options.env, project),
      };
    const before: string[] = [...NO_GIT_PROGRAMS];
    const ownHooks = all
      .filter((setting) => setting.own && setting.key === "core.hookspath")
      .at(-1)?.value;
    if (options.projectHooks === true) before.splice(before.indexOf(NO_HOOKS) - 1, 2);
    else if (ownHooks !== undefined && /^(\/|~|[A-Za-z]:)/u.test(ownHooks))
      before.push("-c", `core.hooksPath=${ownHooks}`);

    const after = new Set<string>();
    const leftOut = new Set(project.map((setting) => setting.key));
    const enters =
      ["status", "diff", "diff-index", "add", "commit"].includes(command) &&
      !args.includes("--no-index");
    const nested = enters
      ? await once("nested", directory, options, () =>
          readNested(directory, { ...options, env: fetching(options.env, project) }),
        )
      : [];
    if (nested === undefined)
      throw new GitProgramRefusal(
        `Omega did not run git ${command}: a repository inside this project has a name that is not UTF-8`,
      );
    // Git looks into a nested repository with the options of this call, so what is left out there does not hide a change.
    for (const { key } of nested) leftOut.add(key);
    // Nor does git go into one that only a commit holds, where nothing is left out.
    if (enters && command === "diff") after.add("--submodule=short");
    const nestedLfs = nested.some(({ key }) => key.startsWith("lfs."));
    if (nestedLfs && command !== "status" && command !== "diff")
      throw new GitProgramRefusal(
        `Omega did not run git ${command}: a repository inside this project names a program for Git LFS`,
      );

    const reaches = project.find(({ key }) => REACHES_OUT.test(key));
    if (reaches !== undefined && (command === "fetch" || command === "submodule")) {
      throw new GitProgramRefusal(
        `Omega did not run git ${command}: this project's own git settings name a program for it (${quoted(reaches.key)}). Run git ${command} yourself, or put the setting in your own with git config --global`,
      );
    }
    if ([...leftOut].some((key) => key.startsWith("credential."))) {
      // Git asks every helper it finds. An empty one drops those before it, so the person's come after it again.
      before.push("-c", "credential.helper=");
      for (const setting of all)
        if (setting.key.startsWith("credential.") && !project.includes(setting))
          before.push("-c", `${setting.key}=${setting.value}`);
    }

    before.push(...withoutHooks(leftOut));
    for (const key of leftOut) {
      if (key.startsWith("hook.")) continue;
      const value = accepted(key);
      if (REACHES_OUT.test(key)) {
        // Git LFS reads these too. The environment keeps git itself from using any of them.
        if (key.startsWith("core.")) before.push("-c", `${key}=${value ?? "false"}`);
        continue;
      }
      const storesWrong = STORES_THROUGH_FILTER.get(
        command === "worktree" ? `worktree ${args[at + 1] ?? ""}` : command,
      );
      if (
        value === undefined &&
        project.some((setting) => setting.key === key) &&
        storesWrong?.test(key) === true &&
        !["--no-checkout", "--no-filters", "--intent-to-add"].some((option) =>
          args.includes(option),
        ) &&
        (command !== "add" ||
          (await storesThrough(
            key.slice("filter.".length, key.lastIndexOf(".")),
            directory,
            [
              ...NO_GIT_PROGRAMS,
              ...[...leftOut]
                .filter((name) => name.startsWith("filter."))
                .flatMap((name) => [
                  ...set(name, accepted(name) ?? switchedOff(name)),
                  "-c",
                  `${name.slice(0, name.lastIndexOf("."))}.required=false`,
                ]),
            ],
            { ...options, env: fetching(options.env, project) },
          )))
      ) {
        const filter = key.slice("filter.".length, key.lastIndexOf("."));
        const settings = project.filter(
          (setting) =>
            !setting.own &&
            (setting.key.startsWith(`filter.${filter}.`) ||
              (filter === "lfs" && setting.key.startsWith("lfs."))),
        );
        throw new GitProgramRefusal(
          `Omega did not run git ${command}: without this project's own filter ${quoted(filter)} the files would get the wrong content.`,
          ` Omega starts no program that only a project names. If you trust it, make it yours: ${settingsToCopy(settings)}`,
        );
      }
      if (key.startsWith("diff.") && value === undefined) {
        if (command === "diff")
          after.add(key.endsWith(".textconv") ? "--no-textconv" : "--no-ext-diff");
      } else {
        before.push(...set(key, value ?? switchedOff(key)));
        // Git stops at a required filter that is not there.
        if (value === undefined && key.startsWith("filter."))
          before.push("-c", `${key.slice(0, key.lastIndexOf("."))}.required=false`);
      }
    }
    // Git LFS starts the program itself, so it is off for this call.
    if (nestedLfs)
      for (const setting of ["clean=", "smudge=", "process=", "required=false"])
        before.push("-c", `filter.lfs.${setting}`);
    // A fetch and a hook the person asked for may use any address.
    // `merge-tree` goes into nested repositories that only a commit holds, and what it combines is here.
    if (command === "merge-tree")
      return { args: guarded(before, after), env: { ...options.env, ...NO_GIT_FETCH } };
    const asked = command === "fetch" || command === "submodule" || options.projectHooks === true;
    return {
      args: guarded(before, after),
      env:
        asked && reaches === undefined
          ? { ...options.env }
          : fetching(options.env, [...project, ...(nested ?? [])]),
    };
  };
}

/** `env` for a call in which git may fetch a missing object, unless one of the settings left out names a program for that. */
function fetching(env: Environment = {}, leftOut: readonly Setting[] = []): Environment {
  if (leftOut.some(({ key }) => REACHES_OUT.test(key))) return { ...env, ...NO_GIT_FETCH };
  return process.env.GIT_ALLOW_PROTOCOL === undefined ? { ...env, ...FETCH_FROM_SERVERS } : env;
}

/** The commands that store files as a filter gives them, or write them so, with the settings that filter is named in. */
const STORES_THROUGH_FILTER: ReadonlyMap<string, RegExp> = new Map([
  ["add", /^filter\..+\.(clean|process)$/su],
  ["commit", /^filter\..+\.(clean|process)$/su],
  ["hash-object", /^filter\..+\.(clean|process)$/su],
  ["worktree add", /^filter\..+\.(smudge|process)$/su],
]);

/** `gitsOwn` is the folder of git's own programs, where git looks first. */
function isAccepted(
  { key, value }: Setting,
  projectFolders: readonly string[],
  gitsOwn: string | undefined,
): boolean {
  return ACCEPTED.some(
    ([setting, exact, tool]) =>
      setting.test(key) &&
      exact.test(value) &&
      (tool === undefined || isThePersons(tool(value), projectFolders, gitsOwn)),
  );
}

/** Whether `tool`, as git finds it, lies in none of `folders`. */
function isThePersons(
  tool: string,
  folders: readonly string[],
  gitsOwn: string | undefined,
): boolean {
  const real = (folder: string): string => {
    try {
      return realpathSync(folder);
    } catch {
      return folder;
    }
  };
  const names =
    process.platform === "win32" ? [tool, `${tool}.exe`, `${tool}.cmd`, `${tool}.bat`] : [tool];
  const isProgram = (file: string): boolean => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const entry = [
    ...(gitsOwn === undefined ? [] : [gitsOwn]),
    ...(process.env.PATH ?? "").split(path.delimiter),
  ]
    // Git runs its programs in the project, so a relative entry is one of its folders.
    .map((folder) => path.resolve(folders[0] ?? "", folder))
    .find((folder) => names.some((name) => isProgram(path.join(folder, name))));
  // For a credential helper that is nowhere git takes an alias, which the project can set.
  if (entry === undefined) return !tool.startsWith(HELPER);
  return !folders.some((folder) =>
    `${real(entry)}${path.sep}`.startsWith(`${real(folder)}${path.sep}`),
  );
}

function parseSetting(listed: string, own: boolean, origin = ""): Setting {
  const end = listed.indexOf("\n");
  return end === -1
    ? { key: listed, value: "", own, origin }
    : { key: listed.slice(0, end), value: listed.slice(end + 1), own, origin };
}

/** Git's own "no" is an answer; no answer in time is not. */
function unlessGitRefused(error: Partial<GitExecError>): undefined {
  if (error.exitCode === undefined) throw error;
}

/** The value of `key` with which git starts nothing for it. */
function switchedOff(key: string): string {
  if (key.startsWith("submodule.")) return "checkout";
  // An empty filter is none; `false` is off, or a program that fails.
  return key.startsWith("filter.") && !key.endsWith(".required") ? "" : "false";
}

/** Where the git command stands in `args`, and the folder its `-C` options lead to from `cwd`. */
function commandOf(
  args: readonly string[],
  cwd: string,
): { readonly at: number; readonly directory: string } {
  let directory = cwd;
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) {
    if (args[at] === "-C") directory = path.resolve(directory, args[at + 1] ?? "");
    at += args[at] === "-C" || args[at] === "-c" ? 2 : 1;
  }
  return { at, directory };
}

/** `text` as one word of a shell line, with nothing in it that a terminal acts on. */
/** The commands that make these settings the person's own; in words when no quotes keep one of the values. */
function settingsToCopy(settings: readonly { key: string; value: string }[]): string {
  const lines = settings.flatMap(({ key, value }) => {
    const words = [argumentToCopy(key), argumentToCopy(value)];
    return words.includes(undefined) ? [] : [`git config --global ${words.join(" ")}`];
  });
  return lines.length === settings.length
    ? lines.join(" && ")
    : `set ${settings.map(({ key }) => quoted(key)).join(" and ")} with git config --global. git config --list --show-origin shows the values.`;
}

function quoted(text: string): string {
  return `'${text.replace(/[\p{Cc}\p{Cf}]/gu, "?").replaceAll("'", "'\\''")}'`;
}
