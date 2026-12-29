/**
 * memory-erase-ask.ts: the selectors of `omega memory erase` add up. `--workspace-id shop --sessions main` takes all of the project shop,
 * and somebody who types both means the one chat more often than not. There is no way back, so a person at a terminal reads how much
 * goes and is asked first. A script is not: it gets what the reference says, as before.
 */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { noAnswerAfterStop } from "./after-stop.js";
import { ciEnvironment } from "./cli-headless-exit.js";
import { ownField, regExpTest } from "./own-fields.js";

export interface EraseAskIo {
  readonly stderr?: { write(chunk: string): unknown };
  /** Whether a person can read the question and answer it. Default: what the terminal says. */
  readonly isTty?: boolean;
  /** Asks. Default: on stderr, with the answer from stdin; only `y` and `yes` are a yes. */
  readonly confirm?: (question: string) => Promise<boolean>;
}

interface Selectors {
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly sessionIds?: readonly string[];
}

/**
 * What the selectors take together, in one or two lines; undefined when there is only one. `areExact`: each chat is named by an id of
 * its own. A name such as `main` can be of chats in several projects, so without --workspace-id it would not be less, but another one.
 */
export function selectorsAddUp(
  given: Selectors,
  shown: (value: string) => string,
  areExact = true,
): string | undefined {
  const [ownerId, workspaceId] = [ownField(given, "ownerId"), ownField(given, "workspaceId")];
  const sessionIds = ownField(given, "sessionIds");
  const flags = [
    ...(ownerId === undefined ? [] : ["--user"]),
    ...(workspaceId === undefined ? [] : ["--workspace-id"]),
    ...(sessionIds === undefined ? [] : ["--sessions"]),
  ];
  if (flags.length < 2) return undefined;
  const all = [
    ...(workspaceId === undefined ? [] : [`everything of the project ${shown(workspaceId)}`]),
    ...(ownerId === undefined ? [] : [`everything of ${shown(ownerId)}`]),
  ].join(" and ");
  const more = sessionIds === undefined ? "" : ", not only the chats you named";
  // Without --user the records of a user stay, also those in a chat that is named, so there it is no way to less.
  const less =
    ownerId === undefined && areExact ? "\nFor these chats alone, leave out --workspace-id." : "";
  return `${flags.slice(0, -1).join(", ")} and ${flags.at(-1)!} add up: ${all} goes${more}.${less}`;
}

/** The answer of a person who is asked whether all of this may go; undefined where nobody is there to be asked. */
export async function mayEraseAll(io: EraseAskIo, what: string): Promise<boolean | undefined> {
  const isPerson =
    ownField(io, "isTty") ??
    (process.stdin.isTTY === true && process.stderr.isTTY === true && !ciEnvironment(process.env));
  if (isPerson !== true) return undefined;
  const stderr = io.stderr ?? process.stderr;
  const ask = ownField(io, "confirm") ?? ((question: string) => askAtTerminal(question, stderr));
  if (await ask(`${what}\nErase all of this? It cannot be undone.`)) return true;
  stderr.write("Nothing was erased.\n");
  return false;
}

async function askAtTerminal(
  question: string,
  stderr: { write(chunk: string): unknown },
): Promise<boolean> {
  const output = new Writable({
    write(chunk, _encoding, done) {
      stderr.write(String(chunk));
      done();
    },
  });
  const streams = { input: process.stdin, output, terminal: false };
  const lines = noAnswerAfterStop(createInterface(streams));
  try {
    const answer = await new Promise<string>((resolve) => {
      // Ctrl+D is a no.
      const ended = (): void => {
        stderr.write("\n");
        resolve("");
      };
      lines.once("close", ended);
      lines.question(`${question} [y/N] `, (typed) => {
        lines.off("close", ended);
        resolve(typed);
      });
    });
    return regExpTest(/^\s*y(?:es)?\s*$/iu, answer);
  } finally {
    lines.close();
  }
}
