import path from "node:path";
import { regExpExec } from "../own-fields.js";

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

/** How such a reason ends, and what the person reads for it: the reason itself, and the command that it names. */
const GIT_FORMS: readonly (readonly [RegExp, (why: string, named?: string) => string])[] = [
  [
    /^(.+?) (?:Say so, and that the person can run this command in a terminal of their own|Run it in a terminal of your own)\.?$/u,
    (why) => `${why} You can type it in a terminal of your own.`,
  ],
  [
    // Between the reason and the end stands what the model may do instead; the person reads the reason.
    /^(.+? that is not in the chat yet\.) .+ For everything else say so, and that the person can run this command in a terminal of their own\.?$/u,
    (why) => `${why} You can type it in a terminal of your own.`,
  ],
  [
    // The command is named only when its branch can be typed as it stands: every shell takes such a name as one plain word.
    /^(.+)\. Say so, and that the person can type it in a terminal of their own: (?:(`git (?:switch|checkout) [A-Za-z0-9][A-Za-z0-9_./-]*`)|.*)$/u,
    (why, command) =>
      `${why}. You can type it in a terminal of your own${command === undefined ? "." : `: ${command}`}`,
  ],
  [
    /^(there is no branch .+)\. (`git branch --all`) lists the names\.?$/u,
    (why, list) => `${why}. ${list} lists the names.`,
  ],
];

/** The whole sentence of such a refusal, from the text or the card it stands in. */
export function outsideFolderSentence(text: string): string | undefined {
  return text
    .split("\n")
    .find(
      (line) =>
        line.includes(LIES_OUTSIDE) ||
        line.startsWith(ONE_FOLDER_ONLY) ||
        line.startsWith(DID_NOT_RUN),
    );
}

/** The few words for the row of such a call. */
export function outsideFolderWords(text: string): string | undefined {
  const sentence = outsideFolderSentence(text);
  if (sentence === undefined) return undefined;
  if (sentence.startsWith(`${DID_NOT_RUN}there is no branch `)) return "no such branch";
  if (sentence.startsWith(DID_NOT_RUN)) return "type it yourself";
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
