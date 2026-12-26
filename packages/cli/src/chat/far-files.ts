/**
 * far-files.ts: a file on another computer that the person names in a message, such as `look at \\server\share\plan.pdf`.
 *
 * Windows signs in there with the name of the person as soon as somebody asks about such a path, and a message can hold a text
 * that was only pasted. So one question comes first, with the name of the computer in it, and before the answer nobody looks.
 */
import path from "node:path";
import { regExpExec } from "../own-fields.js";
import { attachmentIsThere, attachmentOnDisk, type AttachmentRef } from "./image-input.js";
import { placeElsewhere } from "./other-computer.js";
import type { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";

/** Where a file lies, when that is another computer. A share that the person opened a folder on counts as here. */
interface FarPlace {
  /** Undefined where the path does not name it plainly, as in `\\\\?\\GLOBALROOT\\Device\\Mup\\...`. */
  readonly computer: string | undefined;
  /** Its whole path there. */
  readonly place: string;
}

function farPlaceOf(name: string): FarPlace | undefined {
  const file = path.resolve(attachmentOnDisk(name));
  const place = placeElsewhere(file);
  if (place === undefined) return undefined;
  const computer = regExpExec(/^[\\/]{2}(?:[?.][\\/]UNC[\\/])?([^\\/?.][^\\/]*)/iu, place)?.[1];
  // The text of the message keeps its large letters, a link is told as Windows reads it.
  return {
    computer,
    place: place.toLowerCase() === file.toLowerCase() ? file : place,
  };
}

const listed = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
/** So many files stand on the card with their whole path. */
const MOST_ROWS = 6;

function cardFor(computer: string | undefined, places: readonly string[]): ChatConfirmRequest {
  const names = places.map((place) => path.win32.basename(place));
  const isOne = places.length === 1;
  const more = places.length - MOST_ROWS;
  const where = computer === undefined ? "another computer" : `the computer "${computer}"`;
  return {
    command: `read ${places.join(", ")}`,
    risk: "moderate",
    factor: "another computer",
    grants: computer === undefined ? [] : ["session"],
    yes: {
      title: `read ${isOne ? "a file" : "files"} on another computer`,
      about: isOne ? "file" : "files",
      because: `Windows signs in on ${where} with your name for that`,
      ...(computer === undefined
        ? {}
        : {
            again: `other files on "${computer}" that you name, ${UNTIL_CLOSED}`,
            brief: `files on ${computer}`,
            note: "Your message goes on in any case; without a yes the model sees only the name. /permissions lists an answer for the chat, /approve clear ends it.",
          }),
    },
    outsideFolder: {
      command: `${names.length > 3 ? `${names.length} files` : listed(names)} ${isOne ? "lies" : "lie"} on ${where}. Read ${isOne ? "it" : "them"}?`,
      rows: [...places.slice(0, MOST_ROWS), ...(more > 0 ? [`and ${more} more`] : [])],
    },
  };
}

/** What one message does about its files on other computers. */
export interface FarFiles {
  /** Whether a name is a file: one on another computer counts, because nobody has looked yet. */
  readonly isThere: (ref: AttachmentRef) => boolean;
  /** Asks once for each computer. Says why a file is not read, or nothing when it may be. */
  readonly ask: (
    refs: readonly AttachmentRef[],
    answers: Pick<SessionToolApprovals, "allowComputer" | "allowsComputer">,
    confirm: (request: ChatConfirmRequest) => Promise<boolean>,
  ) => Promise<(name: string) => string | undefined>;
}

/** Nobody is there to be asked, as in a script or on a schedule: the one who wrote the path down has said it. */
const READS_ALL: FarFiles = {
  isThere: attachmentIsThere,
  ask: async () => () => undefined,
};

export function farFilesOf(isAsked: boolean): FarFiles {
  if (!isAsked) return READS_ALL;
  return {
    isThere: (ref) =>
      (ref.kind === "file" && farPlaceOf(ref.value) !== undefined) || attachmentIsThere(ref),
    ask: async (refs, answers, confirm) => {
      // Of each computer the names, and where each one lies. Those without a name of their own stand on one card.
      const far = new Map<string | undefined, Map<string, string>>();
      for (const { kind, value } of refs) {
        const found = kind === "file" ? farPlaceOf(value) : undefined;
        if (found === undefined) continue;
        const names = far.get(found.computer) ?? new Map<string, string>();
        far.set(found.computer, names.set(value, found.place));
      }
      const closed = new Map<string, string>();
      for (const [computer, names] of far) {
        if (computer !== undefined && answers.allowsComputer(computer)) continue;
        const card = cardFor(computer, [...new Set(names.values())]);
        const kept =
          computer === undefined
            ? {}
            : { onApprovalScope: (): void => answers.allowComputer(computer) };
        if (await confirm({ ...card, ...kept })) continue;
        const where = computer === undefined ? "another computer" : `the computer "${computer}"`;
        const why = `it lies on ${where}, and Omega reads it there only after your yes`;
        for (const name of names.keys()) closed.set(name, why);
      }
      return (name) => closed.get(name);
    },
  };
}
import { UNTIL_CLOSED } from "./kept-families.js";
