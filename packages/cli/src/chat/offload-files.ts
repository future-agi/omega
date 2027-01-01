/** The files that a task of `/offload` names. Loaded when a task is queued. */
import path from "node:path";
import { printableName } from "../consent-text.js";
import { prepareAttachments } from "./browser-upload-attachments.js";
import { attachmentIsThere, detectAttachmentRefs } from "./image-input.js";
import {
  stageSessionHandoffAttachments,
  type SessionHandoffAttachments,
} from "./session-handoff.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

/**
 * The task as it is queued, with the files that it names kept beside the queue; no place on this computer goes along. Undefined
 * when one cannot go: the person has read why, and nothing is queued.
 */
export async function taskWithFiles(
  input: { readonly io: ChatCommandIo; readonly workspaceRoot: string },
  line: string,
  instruction: string,
  json: boolean,
  remoteUpload: boolean,
): Promise<
  { readonly instruction: string; readonly attachments?: SessionHandoffAttachments } | undefined
> {
  const named = detectAttachmentRefs(
    instruction,
    (ref) => ref.kind === "file" && attachmentIsThere(ref),
  );
  if (named.refs.length === 0) return { instruction };
  if (!remoteUpload) {
    writeOut(
      input.io,
      json
        ? `${JSON.stringify({ upload: "disabled", files: named.refs.length })}\n`
        : `\n  Remote file upload is disabled; the task was queued with file names only.\n`,
    );
    // The names stay in the task, and no place on this computer goes along.
    return {
      instruction: named.refs.reduce(
        (text, { value }) => text.replaceAll(value, path.basename(value)),
        instruction,
      ),
    };
  }
  try {
    return {
      instruction: named.cleanedText.trim() || "See the attached files.",
      attachments: stageSessionHandoffAttachments(
        input.workspaceRoot,
        await prepareAttachments(input.workspaceRoot, named.refs),
      ),
    };
  } catch (error) {
    const why = printableName(error instanceof Error ? error.message : String(error));
    writeOut(
      input.io,
      json
        ? `${JSON.stringify({ commandError: { input: line.trim(), token: "/offload", reason: "attachment", detail: why } })}\n`
        : `\n  Command not run: ${why}\n`,
    );
    return undefined;
  }
}
