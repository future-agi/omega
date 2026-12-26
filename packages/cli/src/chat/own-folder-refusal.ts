import path from "node:path";
import { regExpExec, regExpTest } from "../own-fields.js";
import { TOO_MANY_WORDS } from "./line-of-shell.js";

/** The sandbox's refusal of a protected path, up to the path it names (packages/core/src/sandbox.ts). */
export const PROTECTED_PATH_REFUSAL =
  /^Sandbox anti-leak policy forbids (?:command referencing|\w+ of) protected path: /u;

/** In the refusal of a file outside the open folder, behind the file and before the open folder (outside-folder-refusal.ts). */
export const LIES_OUTSIDE = " lies outside the folder that is open here (";

/** The beginning of the refusal of a move or copy from one open folder to another. */
export const ONE_FOLDER_ONLY = "Omega can move or copy a file only within one open folder";

/** The beginning of the sentence about a git command that the chat does not run. */
const DID_NOT_RUN = "Omega did not run it: ";

/**
 * What a person reads when the sandbox refused a git command that they can type themselves (sandbox-git-work.ts): why, and
 * where it works. The reason that the model gets asks it to say so; here it is said. The gate takes the full stop at its end
 * away and adds that nobody was asked (`sandboxPolicyRefusalReason`).
 */
export function refusedGitSentence(error: string): string | undefined {
  const among = regExpExec(
    /^Sandbox command is denied by policy: git \((git (?:clean|restore)) changes files here,/u,
    error,
  )?.[1];
  if (among !== undefined) return `${DID_NOT_RUN}${amongOthers(among)}`;
  const reason =
    regExpExec(/^Sandbox command is refused: ([^\n]+)/u, error)?.[1]?.split(
      " — the sandbox policy refused this ",
      1,
    )[0] ?? "";
  for (const [form, say] of GIT_FORMS) {
    const parts = regExpExec(form, reason);
    if (parts !== null) return `${DID_NOT_RUN}${say(parts[1]!, parts[2])}`;
  }
  return undefined;
}

const amongOthers = (command: string): string =>
  `with other words around it, ${command} could reach protected files. Omega can run it in a line by itself.`;
/** How such a reason ends, and what the person reads for it: the reason itself, and the command that it names. */
const GIT_FORMS: readonly (readonly [RegExp, (why: string, named?: string) => string])[] = [
  [
    /^(.+?) (?:Say so, and that the person can run this command in a terminal of their own|Run it in a terminal of your own)\.?$/u,
    (why) => `${why} You can type it in a terminal of your own.`,
  ],
  [
    // The command could be read, so the model has it back to run it first.
    /^Omega cannot promise that (git clean) .+ after it the rest of this line in another one\. .+$/u,
    amongOthers,
  ],
  [
    // Between the reason and the end stands what the model may do instead; the person reads the reason.
    /^(.+?(?: that is not in the chat yet| the protected files alone in this line)\.) .+ For everything else say so, and that the person can run this command in a terminal of their own\.?$/u,
    (why) => `${why} You can type it in a terminal of your own.`,
  ],
  [
    // The command is named only when it can be typed as it stands: every shell takes each of its words as one plain word.
    /^(.+)\. Say so, and that the person can type it in a terminal of their own: (?:(`git (?:switch [A-Za-z0-9][A-Za-z0-9_./-]*|(?:checkout|cherry-pick|merge|reset|restore|revert|stash)(?: (?:--|--?[a-z][a-z-]*|[A-Za-z0-9][A-Za-z0-9_./~-]*))+)`)|.*)$/u,
    (why, command) =>
      `${why}. You can type it in a terminal of your own${command === undefined ? "." : `: ${command}`}`,
  ],
  [
    /^(there is no branch .+)\. (`git branch --all`) lists the names\.?$/u,
    (why, list) => `${why}. ${list} lists the names.`,
  ],
  [
    // What helps is something to do first. The model reads what, and can do it.
    /^(git would (?:stop here, because .+|write over .+, which it was told not to look at)|there is (?:no such stash|nothing to end here))\. What works is .+$/u,
    (why) => `${why}.`,
  ],
  [
    /^(git [a-z-]+ runs only in a call of its own here, and this line does more)\. What works .+$/u,
    (why) => `${why}. Omega can run its commands one after the other.`,
  ],
];

/** The beginning of the sentence about a protected file that a file tool does not change. */
const DID_NOT_CHANGE = "Omega did not change it: ";
const WHY_PROTECTED: Readonly<Record<string, string>> = {
  ".env": ".env is protected here, because it usually holds keys",
  secrets: "what lies in the folder secrets is protected here",
  ".git": "git keeps its own data in .git, and that is protected here",
};

/** What a person reads when a file tool does not change a protected file of the project: why, and that they can do it. */
export function protectedFileSentence(error: string): string | undefined {
  const named = regExpExec(
    /^Sandbox anti-leak policy forbids write of protected path: (\.env|secrets|(?:[^\n]*[\\/])?\.git)(?: — [^\n]*)?$/u,
    error,
  )?.[1];
  if (named === undefined) return undefined;
  const why = WHY_PROTECTED[Object.hasOwn(WHY_PROTECTED, named) ? named : ".git"]!;
  return `${DID_NOT_CHANGE}${why}. You can change it yourself.`;
}

/** The sentence about a command that would write outside the open folder (refused-anyway.ts). It is the whole text. */
export const COMMAND_KEPT_INSIDE =
  /^[^\n]+ lies outside the folder that is open here \([^\n]+\), and a command cannot write there, so Omega did not ask\. You can type the command in a terminal of your own\.$/u;

/** What the person reads about a line that ends programs, where a command cannot do that (refused-anyway.ts). It is the whole text. */
export const CANNOT_END_OTHERS =
  "This line ends programs that another command started, and no command of Omega can do that here, so Omega did not ask. You can type the command in a terminal of your own.";

/** The whole sentence of such a refusal, from the text or the card it stands in. */
export function outsideFolderSentence(text: string): string | undefined {
  return text
    .split("\n")
    .find(
      (line) =>
        line.includes(LIES_OUTSIDE) ||
        line.startsWith(ONE_FOLDER_ONLY) ||
        line.startsWith(DID_NOT_RUN) ||
        line.startsWith(DID_NOT_CHANGE) ||
        line === TOO_MANY_WORDS ||
        line === CANNOT_END_OTHERS,
    );
}

const SHORT: readonly (readonly [RegExp, string])[] = [
  [/^you said no to (?:the web|an address like this) for this message\.$/u, "you said no"],
  [/^you allowed only the one page for this message\.$/u, "only the one page"],
  [/^you allowed searches and the pages they find for this message/u, "only what a search finds"],
  [/^you were asked about the web once already/u, "you were asked once"],
  [/^a helper made up this address/u, "a made-up address"],
  [/^there is no branch /u, "no such branch"],
  [/^there is no such stash\./u, "no such stash"],
  [/^there is nothing to end here\./u, "nothing to end"],
  [/^git would stop here, because .+ in no commit\.$/u, "your changes are in the way"],
  [/^git would write over .+, which it was told not to look at\.$/u, "your changes are in the way"],
  [/^git would stop here, /u, "git would stop"],
  [/^git [a-z-]+ runs only in a call of its own here, /u, "one at a time"],
  [/^with other words around it, /u, "one at a time"],
];

/** The few words for the row of such a call. */
export function outsideFolderWords(text: string): string | undefined {
  const sentence = outsideFolderSentence(text);
  if (sentence === undefined) return undefined;
  const why = sentence.startsWith(DID_NOT_RUN) ? sentence.slice(DID_NOT_RUN.length) : "";
  const known = SHORT.find(([form]) => regExpTest(form, why));
  if (known !== undefined) return known[1];
  if (sentence.startsWith(DID_NOT_RUN)) return "type it yourself";
  if (sentence.startsWith(DID_NOT_CHANGE)) return "change it yourself";
  if (sentence === TOO_MANY_WORDS) return "too long to be checked";
  if (sentence === CANNOT_END_OTHERS) return "type it yourself";
  return sentence.startsWith(ONE_FOLDER_ONLY) ? "between two folders" : "outside the open folder";
}

/** Whether a refusal is about one of Omega's own folders: a part of the protected path it names has one of their names. */
export function refusesOwnFolder(reason: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const start = regExpExec(PROTECTED_PATH_REFUSAL, reason)?.[0];
  if (start === undefined) return false;
  const named = reason
    .slice(start.length)
    .split(/ — |\. | \(|\n/u, 1)[0]!
    .trim();
  const own = env["OMEGA_HOME"]?.trim() ?? "";
  const parts = named.split(/[\\/]/u);
  return (
    parts.includes(".omega") || (own !== "" && parts.includes(path.basename(path.resolve(own))))
  );
}
