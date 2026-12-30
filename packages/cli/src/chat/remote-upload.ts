/**
 * What may leave this computer as a file of a message to a remote workspace, or of a task that runs elsewhere: a plain file of
 * the open project, and nothing that a name in it only leads to. A project can bring a link such as `report.pdf` to a private
 * key along, and the person who names `@report.pdf` sees the name alone.
 */
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { printableName } from "../consent-text.js";
import { attachmentKind, attachmentOnDisk } from "./image-input.js";
import { chatForbiddenPaths } from "./sandbox-policy.js";
import { isProtected } from "./tui/look/file-pieces.js";

const shown = (name: string): string => printableName(path.basename(name));

/** Environment files by every name (`.env.local`), beside what the chat keeps closed anyway. */
const isEnvFile = (part: string): boolean => /^\.env(?:\..*)?$/iu.test(part);

/** The real place of a file that may go, or an error with the reason. Nothing of its content is read. */
async function placeOf(root: string, name: string): Promise<string> {
  const given = path.resolve(attachmentOnDisk(name));
  const own = await lstat(given).catch(() => undefined);
  if (own === undefined)
    throw new Error(`${shown(name)} could not be read, so it was not uploaded.`);
  if (own.isSymbolicLink())
    throw new Error(
      `${shown(name)} is a link to another file, so it was not uploaded. To send that file, put a copy of it into the project.`,
    );
  if (!own.isFile()) throw new Error(`${shown(name)} is not a plain file, so it was not uploaded.`);
  const real = await realpath(given);
  const inside = path.relative(root, real);
  if (
    inside === "" ||
    inside === ".." ||
    inside.startsWith(`..${path.sep}`) ||
    path.isAbsolute(inside)
  )
    throw new Error(
      `${shown(name)} is outside this project, so it was not uploaded. To send it, put a copy of it into the project.`,
    );
  const closed = chatForbiddenPaths(root).map((entry) => path.resolve(root, entry));
  if (isProtected(real, closed) || inside.split(path.sep).some(isEnvFile))
    throw new Error(`${shown(name)} is a protected file, so it was not uploaded.`);
  return real;
}

/**
 * Reads a file that goes to another computer, at most `maxBytes` of it. The file is opened without following a link and is the
 * very one that was looked at: a name that changes meanwhile ends in an error, never in other bytes.
 */
export async function readForUpload(
  workspaceRoot: string,
  name: string,
  maxBytes: number,
): Promise<Buffer> {
  const root = await realpath(workspaceRoot);
  await placeOf(root, name);
  const file = await open(
    path.resolve(attachmentOnDisk(name)),
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(() => {
    throw new Error(`${shown(name)} could not be opened, so it was not uploaded.`);
  });
  try {
    const opened = await file.stat({ bigint: true });
    // Asked again now that it is open: what is read lies in the project, whatever its folders were a moment ago.
    const there = await stat(await placeOf(root, name), { bigint: true });
    if (!opened.isFile() || opened.ino !== there.ino || opened.dev !== there.dev)
      throw new Error(`${shown(name)} changed while it was read, so it was not uploaded.`);
    if (opened.size > BigInt(maxBytes))
      throw new Error(
        `${shown(name)} is larger than the ${maxBytes} bytes that can go, so it was not uploaded.`,
      );
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let read = 0;
    for (;;) {
      const { bytesRead } = await file.read(bytes, read, bytes.byteLength - read, read);
      read += bytesRead;
      if (bytesRead === 0 || read === bytes.byteLength) break;
    }
    if (read !== Number(opened.size))
      throw new Error(`${shown(name)} changed while it was read, so it was not uploaded.`);
    const content = bytes.subarray(0, read);
    if (!isWhatItsNameSays(name, content))
      throw new Error(`${shown(name)} does not hold what its name says, so it was not uploaded.`);
    return content;
  } finally {
    await file.close().catch(() => undefined);
  }
}

/** Refuses before anything is read when one of the files may not go. */
export async function checkForUpload(
  workspaceRoot: string,
  names: readonly string[],
): Promise<void> {
  const root = await realpath(workspaceRoot);
  for (const name of names) await placeOf(root, name);
}

/** A key or a note under the name of a PDF, a sound or a film does not pass for one. Pictures are looked at where they are read. */
function isWhatItsNameSays(name: string, bytes: Buffer): boolean {
  const at = (begin: number, text: string): boolean =>
    bytes.subarray(begin, begin + text.length).toString("latin1") === text;
  // A frame of MPEG audio begins with eleven set bits; the layer 0 of AAC (ADTS) lies among them.
  const isMpegFrame = bytes.length > 1 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  switch (path.extname(name).toLowerCase()) {
    case ".pdf":
      return bytes.subarray(0, 1024).includes("%PDF-"); // readers take a few bytes before it
    case ".wav":
      return (at(0, "RIFF") || at(0, "RF64")) && at(8, "WAVE");
    case ".avi":
      return at(0, "RIFF") && at(8, "AVI ");
    case ".mp3":
    case ".aac":
      return at(0, "ID3") || at(0, "ADIF") || isMpegFrame;
    case ".ogg":
      return at(0, "OggS");
    case ".flac":
      return at(0, "fLaC") || at(0, "ID3");
    case ".m4a":
    case ".mp4":
    case ".mov":
      return ["ftyp", "moov", "mdat", "wide", "free", "skip"].some((box) => at(4, box));
    case ".webm":
    case ".mkv":
      return bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    default:
      return attachmentKind(name) === "image";
  }
}
