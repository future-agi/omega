/**
 * What the question before an install says about the variables that a plugin sets for a server: which ones the command
 * uses itself, and when a value that is not shown is certain not to run.
 */
import { regExpTest, regExpTester } from "./own-fields.js";

/** `$NAME`, `${NAME}` or `%NAME%`, and nothing else. */
const REFERENCE = String.raw`(?:\$\w+|\$\{(?:(?:env|config|input):)?\w+\}|%\w+%)`;
/** The end of the name of an option or a variable that takes a secret. */
const SECRET = String.raw`(?:[\w.-]*[-_.])?(?:api)?(?:token|key|secret|pass(?:word|wd|phrase)?|pat|auth(?:orization)?|bearer|credentials?)`;
const HEADER = String.raw`[\w-]+:\s*(?:(?:bearer|basic|token)\s+)?`;
/** `--token=$NAME`, `API_KEY=$NAME`, `--header=X-Key:$NAME`, or an address. */
const passesOn = regExpTester(
  new RegExp(
    `^(?:-{0,2}${SECRET}=|--headers?=${HEADER})${REFERENCE}$|^--env=\\w+$|^(?:https?|wss?|\\w+sql)://\\S*$`,
    "i",
  ),
);
/** The options before a value that is only passed on, and such a value. */
const takesValue = regExpTester(new RegExp(`^(?:-e|--env|-H|--headers?|--?${SECRET})$`, "i"));
const isValue = regExpTester(new RegExp(`^(?:(?:\\w+=|${HEADER})?${REFERENCE}|\\w+)$`, "i"));

/**
 * A test for the variables in `env`: does a word of the command, or the value of another variable, use this one for more
 * than to pass it on, as `sh -c "$NAME"` does and `--token $NAME` does not? The question then shows its value, also when
 * the name sounds like a secret. Nothing depends on a complete answer: a value that stays hidden is warned of.
 */
export function variablesInCommand(
  command: string | undefined,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): (name: string) => boolean {
  /** For each word, two of the places that have it: enough to find one that is not the variable's own value. */
  const places = new Map<string, readonly string[]>();
  const add = (place: string, text: string): void => {
    for (const word of new Set(text.toLowerCase().split(/\W+/u))) {
      const known = places.get(word) ?? [];
      if (known.length < 2) places.set(word, [...known, place]);
    }
  };
  for (const [at, word] of [command ?? "", ...args].entries())
    if (!passesOn(word) && !(at > 1 && takesValue(args[at - 2]!) && isValue(word))) add("", word);
  for (const [name, value] of Object.entries(env)) if (!passesOn(value)) add(name, value);
  return (name) => (places.get(name.toLowerCase()) ?? []).some((place) => place !== name);
}

const isContainerProgram = regExpTester(/^(?:docker|podman|nerdctl)$/u);
const isContainerSwitch = regExpTester(/^(?:-i|-t|-it|--interactive|--tty|--rm|--init)$/u);
const isSecretName = regExpTester(new RegExp(`^${SECRET}$`, "i"));
const isImage = regExpTester(/^[a-z0-9][\w./:@-]*$/iu);
/** Variables that only change how a program writes. */
const HARMLESS = /^(?:TZ|LANG|LC_ALL|NO_COLOR|FORCE_COLOR|DEBUG|LOG_LEVEL)$/u;

/**
 * True when nothing that the command starts here can run a value of `env` that is not shown: `docker run -i --rm
 * -e NAME image`, with no other option, nothing after the image, and no variable that can change what docker does. There
 * is no second form: with any other program a few plain words are enough to run a variable, as with `xargs` and
 * `/proc/self/environ`.
 */
export function onlyPassesOn(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): boolean {
  if (!isContainerProgram(command) || args[0] !== "run") return false;
  const passed = new Set<string>();
  let at = 1;
  while (at < args.length - 1) {
    if (isContainerSwitch(args[at]!)) at += 1;
    else if (regExpTest(/^(?:-e|--env)$/u, args[at]!) && isSecretName(args[at + 1]!)) {
      passed.add(args[at + 1]!);
      at += 2;
    } else return false;
  }
  return (
    at === args.length - 1 &&
    isImage(args[at]!) &&
    Object.keys(env).every((name) => passed.has(name) || regExpTest(HARMLESS, name))
  );
}
