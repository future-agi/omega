/** What a chat does with a picture, a PDF, a sound or a film that a message names with `@`. */
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import { VIEW_IMAGE_MAX_BYTES, type BinaryPart, type Message } from "@omega/core";
import {
  assertPlainAttachmentFile,
  attachmentKind,
  attachmentOnDisk,
  attachmentPartOf,
  CHAT_IMAGE_INPUT_MAX_COUNT,
  CHAT_IMAGE_INPUT_MAX_RAW_BYTES,
  loadAttachmentPart,
  type AttachmentRef,
  type ImageLoadOptions,
} from "./image-input.js";

type FileKind = BinaryPart["type"];

/** A file that was read. Without a `part` it goes to no model, and `notSent` says why. */
export interface MentionedFile {
  readonly path: string;
  readonly kind: FileKind;
  readonly bytes: number;
  readonly part?: BinaryPart;
  readonly notSent?: string;
}

/** How much of a file has to be read to know that it is too large. */
export const MENTIONED_FILE_READ_BYTES = VIEW_IMAGE_MAX_BYTES + 1;

const megabytes = (bytes: number): string => `${bytes / 1_000_000} MB`;

/** Why a file of so many `bytes` does not go along, or undefined. `before`: the files that the same message names before it. */
function limitReached(bytes: number, before: readonly MentionedFile[]): string | undefined {
  const sent = before.filter(({ part }) => part !== undefined);
  const together = sent.reduce((sum, one) => sum + one.bytes, bytes);
  if (bytes > VIEW_IMAGE_MAX_BYTES) return `it is larger than ${megabytes(VIEW_IMAGE_MAX_BYTES)}`;
  if (sent.length >= CHAT_IMAGE_INPUT_MAX_COUNT)
    return `one message takes ${CHAT_IMAGE_INPUT_MAX_COUNT} files at most`;
  if (together > CHAT_IMAGE_INPUT_MAX_RAW_BYTES)
    return `the files of one message may have ${megabytes(CHAT_IMAGE_INPUT_MAX_RAW_BYTES)} together`;
  return undefined;
}

/** The words of the loader without its lead, because the line about the file names it. */
const reasonOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error))
    .replace(/^could not read (?:image|attachment) file "(?:\\.|[^"\\])*": /u, "")
    .replace(/^[A-Z]+: ([^,]+), .*$/su, "$1");

/** A file whose bytes were read elsewhere, in a chat without the full screen. */
export function mentionedFile(
  path: string,
  bytes: Uint8Array,
  before: readonly MentionedFile[],
  byBytes?: true,
): MentionedFile {
  const file = { path, kind: attachmentKind(path) ?? "file", bytes: bytes.byteLength };
  const notSent = limitReached(file.bytes, before);
  if (notSent !== undefined) return { ...file, notSent };
  try {
    const part = attachmentPartOf(bytes, path, byBytes);
    return { ...file, kind: part.type, part };
  } catch (error) {
    return { ...file, notSent: reasonOf(error) };
  }
}

/**
 * The files that a message of the full screen names, read in its order. One that cannot be sent never stops the others.
 * `stays`: why nobody looks at a file. `takes`: the kinds that the model takes; of the others it gets the name only, so nobody
 * looks at them either.
 */
export async function attachedFiles(
  refs: readonly AttachmentRef[],
  options: ImageLoadOptions & {
    readonly takes: (kind: FileKind) => boolean;
    readonly stays?: (name: string) => string | undefined;
  },
): Promise<MentionedFile[]> {
  const files: MentionedFile[] = [];
  for (const ref of refs) {
    const file: Pick<MentionedFile, "path" | "kind"> = {
      path: ref.value,
      kind: ref.modality ?? "image",
    };
    let bytes = 0;
    if (!options.takes(file.kind)) {
      files.push({ ...file, bytes, notSent: "the model does not take such a file" });
      continue;
    }
    const closed = ref.kind === "file" ? options.stays?.(ref.value) : undefined;
    if (closed !== undefined) {
      files.push({ ...file, bytes, notSent: closed });
      continue;
    }
    try {
      if (ref.kind === "file" && (attachmentKind(ref.value) !== undefined || options.byBytes === true)) {
        const diskPath = attachmentOnDisk(ref.value);
        const label = file.kind === "image" ? "image" : "attachment";
        await assertPlainAttachmentFile(diskPath, ref.value, label, options.workspaceRoot);
        bytes = (await lstat(diskPath)).size;
      }
      const notSent = limitReached(bytes, files);
      const part = notSent === undefined ? await loadAttachmentPart(ref, options) : undefined;
      files.push(
        // A picture called .pdf is a picture, for the model as for the words about it.
        part !== undefined
          ? { ...file, kind: part.type, bytes, part }
          : { ...file, bytes, ...(notSent === undefined ? {} : { notSent }) },
      );
    } catch (error) {
      if (options.signal?.aborted === true) throw error;
      files.push({ ...file, bytes, notSent: reasonOf(error) });
    }
  }
  return files;
}

/** The bytes of the files that were read from this computer. */
export function localFilesOf(
  files: readonly MentionedFile[],
): { readonly name: string; readonly mimeType: string; readonly bytes: Buffer }[] {
  return files.flatMap(({ path, part }) =>
    part?.data === undefined
      ? []
      : [
          {
            name: basename(path),
            mimeType: part.mimeType!,
            bytes: Buffer.from(part.data, "base64"),
          },
        ],
  );
}

/** For one turn, what the files are called that go along: the question has no names of them, because the chat saves it. */
export function namesOfSentFiles(files: readonly MentionedFile[]): readonly Message[] {
  const names = files.flatMap(({ path, part }) =>
    part?.data === undefined ? [] : [JSON.stringify(path)],
  );
  if (names.length === 0) return [];
  const content = `Attached to the user's next message, in the order in which it names them: ${names.join(", ")}. You have the content already, so do not open them again to look at them. Use the names for what is to be done with the files themselves, such as to rename one.`;
  // The mark keeps the note where it stands, behind the conversation, so what the provider has cached of that still counts.
  return [{ role: "developer", content, metadata: { omegaTurnHint: true } }];
}

/** The name of each kind, and what works for a model that does not take it. */
const KINDS: Readonly<Record<FileKind, readonly [name: string, instead: string]>> = {
  image: ["pictures", ""],
  file: ["PDF files", " Omega can read the text of a PDF with its own tool."],
  audio: ["sound files", " Gemini on Vertex AI can (--backend vertex)."],
  video: ["film files", ""],
};

/**
 * The files of a message for the `model` that answers it. A question is never refused because the model does not `take` a
 * file: it goes on with the name, the person reads that in `notSent`, and the model in `forModel`, so that it does not
 * speak of a content that it has not seen.
 */
export function filesForModel(
  files: readonly MentionedFile[],
  model: string,
  takes: (kind: FileKind) => boolean,
): {
  readonly parts: readonly BinaryPart[];
  readonly sent: readonly string[];
  readonly notSent: readonly string[];
  readonly forModel: string;
} {
  const parts: BinaryPart[] = [];
  const sent: string[] = [];
  const notSent: string[] = [];
  const unseen: string[] = [];
  for (const { path, kind, bytes, part, notSent: why } of files) {
    const [name, instead] = KINDS[kind];
    if (part !== undefined && takes(kind)) {
      parts.push(part);
      sent.push(`attached ${kind === "image" ? "image " : ""}${path} (${bytes} B)`);
      continue;
    }
    unseen.push(path);
    notSent.push(
      takes(kind)
        ? `${path} was not sent: ${why}. ${model} only sees its name.`
        : `${model} cannot take ${name}; it only sees the name ${path}.${instead}`,
    );
  }
  const forModel =
    unseen.length === 0
      ? ""
      : `\n\nNot sent to you: ${unseen.join(", ")}. You know the name, not the content. If the question needs the content, read the file with a tool where one can (file_read gives the text of a PDF), and otherwise say that you have not seen it.`;
  return { parts, sent, notSent, forModel };
}
