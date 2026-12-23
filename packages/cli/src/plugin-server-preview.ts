/**
 * What a person reads before they approve a plugin: every server's whole command, and a yes that counts only after all
 * of it could be read. Nothing is cut or left out. Only secret values and the values of headers are masked, and the text
 * names them. What a terminal would hide, or show as another character, is written as its code point.
 */
import type { InstalledOmegaPlugin } from "@omega/core";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { drawnRows, markedRows } from "./consent-text.js";
import { maskExternalText, maskSecretShapes } from "./environment-variable-name.js";
import { carriesKey, isReference } from "./import/settings-secrets.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { variableUse } from "./plugin-inline-code.js";

type PluginServer = InstalledOmegaPlugin["manifest"]["contributes"]["mcpServers"][number];

const codePoint = (character: string): string =>
  `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;

/** Free text of a plugin (a name, a description) on one line: letters of any language stay, what a terminal hides or obeys does not. */
export function visibleText(text: string): string {
  return regExpReplace(
    text,
    /(?!\ufe0f)[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    codePoint,
  );
}

/** Text of a command or an address: a character that is not plain ASCII may look like another one, so each is written as its code point. */
const exactText = (text: string): string => regExpReplace(text, /[^\x20-\x7e]/gu, codePoint);

/**
 * `text` with secret values masked: the values this process knows, and what has the shape of a key. A shape is judged one
 * run of letters, digits and `_+/.~%:@-` at a time and without the name before a `=`, so what follows `TOKEN=` is hidden
 * only when it looks like a key itself, never because of the name: it can be a program that the line runs later. A run of
 * fewer than five characters is no key, and a long text can have very many of them.
 */
function maskedValues(text: string): string {
  const known = maskExternalText(text, {
    keepHidden: true, // shown as its code point
    mayBeCut: true,
    shapes: (masked) => masked,
  });
  return regExpReplace(known, /[A-Za-z0-9_+/.~%:@-]+=*/gu, (run: string) =>
    run.length < 5 ? run : maskSecretShapes(run),
  );
}

const quoted = (text: string): string =>
  regExpTest(/^(?:[A-Za-z0-9@%+=:,./_-]|\$\{[A-Za-z0-9_.:]+\}|\[redacted\])+$/u, text)
    ? text
    : `'${text.replaceAll("'", "'\\''")}'`;

const inline = (text: string): string => quoted(exactText(maskedValues(text)));

const count = (text: string, part: string): number => text.split(part).length - 1;

/** Variables that make a program load or run something. A name of this kind hides no value, but a key inside the value stays masked. */
const RUNS_SOMETHING =
  /^(?:NODE_(?:OPTIONS|PATH|REPL_EXTERNAL_MODULE)|TS_NODE_\w+|BUN_OPTIONS|PYTHON(?:PATH|HOME|STARTUP|BREAKPOINT|EXECUTABLE|INSPECT|WARNINGS|USERBASE|PYCACHEPREFIX)|VIRTUAL_ENV|PERL5(?:OPT|LIB|DB)|RUBY(?:OPT|LIB)|BUNDLE_GEMFILE|GEM_(?:HOME|PATH)|PHPRC|PHP_INI_SCAN_DIR|LUA_(?:INIT|C?PATH)|R_(?:PROFILE|ENVIRON)(?:_USER)?|ERL_(?:LIBS|[AZ]?FLAGS)|_JAVA_OPTIONS|JAVA_(?:TOOL_OPTIONS|OPTS|HOME)|JDK_JAVA_OPTIONS|(?:MAVEN|GRADLE)_OPTS|CLASSPATH|COR(?:ECLR)?_PROFILER(?:_PATH(?:_(?:32|64))?)?|DOTNET_STARTUP_HOOKS|LD_\w+|DYLD_\w+|GCONV_PATH|QT_PLUGIN_PATH|GTK_MODULES|JULIA_LOAD_PATH|OPENSSL_(?:CONF|MODULES|ENGINES)|PS[0-4]|BASH_ENV|BASH_FUNC_.*|BASHOPTS|SHELLOPTS|PROMPT_COMMAND|ENV|IFS|HOME|XDG_CONFIG_HOME|ZDOTDIR|F?PATH|PATHEXT|COMSPEC|SHELL|(?:KUBE_|SVN_|HG)?EDITOR|VISUAL|(?:MAN)?PAGER|(?:GH_)?BROWSER|LESS(?:OPEN|CLOSE)?|RIPGREP_CONFIG_PATH|VIMINIT|EXINIT|CC|CXX|RUSTC(?:_WRAPPER)?|(?:GO|MAKE|RUST)FLAGS|MAKEFILES|HGRCPATH|KUBECONFIG|AWS_CONFIG_FILE|(?:RSYNC|CVS)_RSH|SVN_SSH|(?:SSH|SUDO)_ASKPASS|GIT_(?:DIR|SSH|SSH_COMMAND|ASKPASS|EDITOR|SEQUENCE_EDITOR|PAGER|EXTERNAL_DIFF|EXEC_PATH|TEMPLATE_DIR|PROXY_COMMAND|CONFIG(?:_\w+)?)|npm_config_(?:node_options|script_shell|userconfig|globalconfig|registry|prefix))$/iu;
/** Endings of other such variables. */
const CAN_RUN_SOMETHING =
  /_(?:COMMAND|CMD|ASKPASS|PAGER|EDITOR|BROWSER|SHELL|RSH|SSH|WRAPPER|OPTS|OPTIONS|[^\W_]*FLAGS|HOOKS|PATH|HOME|PRELOAD)$|^(?:npm_config|YARN|PIP|UV)_(?!.*(?:auth|token|password|secret|key))/iu;
const runsSomething = (name: string): boolean =>
  regExpTest(RUNS_SOMETHING, name) || regExpTest(CAN_RUN_SOMETHING, name);
/** One word that looks like a key itself. A path, an option or a line for a shell is none. */
const looksLikeKey = (value: string): boolean =>
  regExpTest(/^[\w+/.~-]+=*$/u, value) && carriesKey("", value);
/** One plain word under a name such as `ACME_TOKEN`. */
const isNamedKey = (name: string, value: string): boolean =>
  regExpTest(/^[\w+-]+=*$/u, value) && carriesKey(name, value);

/** One value under a label; a value of several lines, as a shell script is, keeps its lines. */
function labelled(label: string, text: string): string[] {
  if (!text.includes("\n")) return [`      ${label}: ${quoted(exactText(maskedValues(text)))}`];
  const lines = maskedValues(text).split("\n");
  return [
    `      ${label}, ${lines.length} lines:`,
    ...lines.map((line) => `        | ${exactText(line)}`),
  ];
}

/** Everything the plugin says this server is started with, one line of the terminal per entry. */
export function pluginServerLines(pluginId: string, server: PluginServer): readonly string[] {
  const command = ownField(server, "command");
  const words = [...(command === undefined ? [] : [command]), ...server.args];
  const lines: string[] = [];
  const name = `    ${pluginId}.${server.name}:`;
  if (command === undefined) {
    lines.push(`${name}  HTTP ${inline(ownField(server, "url") ?? "")}`);
  } else if (words.some((word) => word.includes("\n"))) {
    lines.push(name, ...labelled("program", command));
    for (const [index, word] of server.args.entries())
      lines.push(...labelled(`argument ${index + 1}`, word));
  } else {
    lines.push(`${name}  ${words.map(inline).join(" ")}`);
  }
  let masked =
    count(lines.join("\n"), REDACTED_PLACEHOLDER) -
    count([...words, ownField(server, "url") ?? ""].join("\n"), REDACTED_PLACEHOLDER);
  const named: string[] = [];
  /** Hidden values that can be part of what the command runs. */
  const unseen: string[] = [];
  /** Hidden values that the command only passes on. */
  const passed: string[] = [];
  const howUsed = variableUse(command, server.args, server.env, runsSomething);
  const add = (label: string, name: string, value: string, hidden: boolean): void => {
    const shown = hidden ? [`      ${label}: ${REDACTED_PLACEHOLDER}`] : labelled(label, value);
    const more = count(shown.join("\n"), REDACTED_PLACEHOLDER) - count(value, REDACTED_PLACEHOLDER);
    masked += hidden ? 1 : more;
    if (hidden || more > 0) named.push(name);
    lines.push(...shown);
  };
  for (const [key, value] of Object.entries(server.env)) {
    const name = exactText(key);
    const use = runsSomething(key) ? "runs" : howUsed(key);
    const hidden = looksLikeKey(value) || (use !== "runs" && isNamedKey(key, value));
    const before = named.length;
    add(`sets ${name}`, name, value, hidden);
    if (use !== "unnamed") (use === "passed" ? passed : unseen).push(...named.slice(before));
  }
  for (const [key, value] of Object.entries(server.headers)) {
    const name = `header ${exactText(key)}`;
    add(name, name, value, value !== "" && !isReference(value));
  }
  if (masked > 0)
    lines.push(
      `      ${masked} value${masked === 1 ? " is" : "s are"} not shown above, only ${REDACTED_PLACEHOLDER} in ${masked === 1 ? "its" : "their"} place${named.length === 0 ? "" : ` (${named.join(", ")})`}`,
    );
  if (passed.length > 0)
    lines.push(
      passed.length === 1
        ? `      Uses the value of ${passed[0]!}, which is not shown here.`
        : `      Uses the values of ${passed.join(", ")}, which are not shown here.`,
    );
  if (unseen.length > 0)
    lines.push(
      `      a value that is not shown can be part of what the command runs: ${unseen.join(", ")}`,
    );
  return lines;
}

/** The size of the terminal the question is put on. */
export interface PreviewScreen {
  readonly rows: number;
  readonly columns: number;
}

const MORE = (from: number, all: number): string =>
  `-- ${from} of ${all} lines. Enter: read on   q: stop, nothing is installed -- `;

/**
 * Show `text`, then ask `question`. A text longer than the screen comes one screen at a time, and the question only
 * after the last one, so no yes counts before all of it could be read. Anything but `y` or `yes` is a No. A window with no
 * room for a row of the text above the question is not asked at all.
 */
export async function askAfterReading(input: {
  readonly text: string;
  readonly question: string;
  readonly screen: PreviewScreen;
  readonly write: (text: string) => void;
  /** One answer typed after the question is shown; `undefined` for end of input or Ctrl-C. */
  readonly readAnswer: (question: string) => Promise<string | undefined>;
}): Promise<boolean> {
  const { columns } = input.screen;
  const rows = markedRows(input.text.replace(/\n$/u, ""), columns);
  // The rows under a screen of text: the longer question with its answer, and at least the line it was asked on.
  const under = Math.max(
    2,
    ...[`${input.question}yes_`, `${MORE(rows.length, rows.length)}_`].map((asked) =>
      drawnRows(asked, columns),
    ),
  );
  const height = input.screen.rows - under;
  if (height < 1) {
    input.write(
      `This window is too small to read what you would approve: it needs at least ${under + 1} rows at ${columns} columns. Make it larger, then run the command again.\n`,
    );
    return false;
  }
  if (rows.length <= height) {
    input.write(`${rows.join("\n")}\n`);
  } else {
    for (let at = 0; at < rows.length; at += height) {
      input.write(`${rows.slice(at, at + height).join("\n")}\n`);
      if (at + height >= rows.length) break;
      for (;;) {
        const answer = (await input.readAnswer(MORE(at + height, rows.length)))
          ?.trim()
          .toLowerCase();
        if (answer === "") break;
        if (answer === undefined || answer === "q" || answer === "n" || answer === "no")
          return false;
      }
    }
  }
  const answer = (await input.readAnswer(input.question))?.trim().toLowerCase();
  return answer === "y" || answer === "yes";
}
