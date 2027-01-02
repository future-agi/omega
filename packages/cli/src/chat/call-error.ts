import path from "node:path";
import {
  applyFileEdits,
  type JsonObject,
  type LocalSandbox,
  type ToolApprovalRequest,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { editRequestsFromArguments } from "./approval-edit-preview.js";
import { whyNobodyStarts } from "./why-nobody-starts.js";

/** What the tool ends with: an error that it throws, or a value with the error in it that it returns. */
export interface CallError {
  readonly error: string;
  readonly returned?: JsonObject;
}
const thrown = (error: string): CallError => ({ error });
const returned = (value: JsonObject & { readonly error: string }): CallError => ({
  error: value.error,
  returned: value,
});

/**
 * The error that one of Omega's own file tools, or a team that starts nobody, ends with, whatever anybody answers: the file is not there, the text to
 * replace is not in it, and the like. The gate looks before it asks, and the model gets the tool's own words at once. Undefined
 * when the call may work, and when that is not certain. Nothing is changed. It is asked only about places in the open
 * folder: the gate has refused the others before.
 */
export async function errorOfTheCall(
  request: ToolApprovalRequest,
  tool: string | undefined,
  sandbox: LocalSandbox,
): Promise<CallError | undefined> {
  const look = tool !== undefined && Object.hasOwn(LOOKS, tool) ? LOOKS[tool] : undefined;
  if (look === undefined) return undefined;
  const { arguments: args } = request;
  return look((name) => ownField(args, name), sandbox, args).catch(() => undefined);
}

type Look = (
  field: (name: string) => unknown,
  sandbox: LocalSandbox,
  args: ToolApprovalRequest["arguments"],
) => Promise<CallError | undefined>;

const LOOKS: Readonly<Record<string, Look>> = {
  delegate_to_society: async (_field, _sandbox, args) => {
    const error = whyNobodyStarts(args);
    return error === undefined ? undefined : returned({ ok: false, error });
  },
  file_delete: async (field, sandbox) => {
    const file = nameOf(field("path"));
    if (file === undefined) return undefined;
    const missing = await notThere(sandbox, file);
    if (missing !== undefined) return thrown(missing);
    if (field("recursive") === true) return undefined;
    const inside = await sandbox.listFiles(file).catch(() => []);
    const error = `${file} is a non-empty directory. Pass recursive:true to delete it and everything under it.`;
    return inside.length === 0
      ? undefined
      : returned({ path: file, ok: false, error, evidence: { path: file } });
  },
  file_move: async (field, sandbox) => {
    const from = nameOf(field("from"));
    const to = nameOf(field("to"));
    if (from === undefined || to === undefined) return undefined;
    const missing = await notThere(sandbox, from);
    if (missing !== undefined) return thrown(missing);
    const place = await sandbox.realPath(to).catch(() => undefined);
    if (place === undefined) return undefined;
    if (place === (await sandbox.realPath(from)))
      return returned({
        ok: false,
        error: "Source and destination are the same file. Choose a different destination.",
        evidence: { from, to },
      });
    return field("overwrite") === true
      ? undefined
      : thrown(`Sandbox destination already exists: ${to} (pass overwrite to replace it)`);
  },
  edit_file: async (field, sandbox, args) => {
    const file = nameOf(field("path"));
    const edits = editRequestsFromArguments(args);
    if (file === undefined || edits === undefined || field("operations") !== undefined)
      return undefined;
    const missing = await notThere(sandbox, file);
    if (missing !== undefined)
      return returned({ ok: false, error: `could not read ${file}: ${missing}` });
    // The tool reads the bytes and wants them to be text. What is no text for sure is left to it.
    const bytes = await sandbox.readFileBytes(file);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes("\0")) return undefined;
    const outcome = applyFileEdits(text, edits);
    return outcome.ok
      ? undefined
      : returned({
          ok: false,
          path: file,
          error: `${outcome.error} (${file})`,
          ...(outcome.missingEdits === undefined
            ? {}
            : { failedEdits: outcome.missingEdits.map((index) => index + 1), consecutiveMisses: 1 }),
        });
  },
  file_write: async (field, sandbox) => {
    const file = nameOf(field("path"));
    const content = field("content");
    if (file === undefined || typeof content !== "string") return undefined;
    const isText = field("encoding") === undefined || field("encoding") === "utf8";
    const replaces = field("mode") === undefined || field("mode") === "overwrite";
    if (!isText || !replaces || field("overwrite") === true || content.includes("\0"))
      return undefined;
    const before = (await sandbox.readFileBytes(file)).byteLength;
    const after = Buffer.byteLength(content);
    const error = `Not written: ${file} has ${before} bytes and this content has ${after}, so writing it would delete most of the file. file_write replaces the whole file. To change or add part of it, edit it in place (edit_file). To replace the whole file on purpose, call file_write again with overwrite: true.`;
    return before < SHRINKS_FROM || after * 2 >= before
      ? undefined
      : returned({ path: file, ok: false, error, evidence: { path: file } });
  },
};

/** The size from which file_write keeps a file from losing most of its text (core's file-write-replaced.ts). */
const SHRINKS_FROM = 4_096;

const nameOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" && !value.includes("\0") ? value : undefined;

/** The sandbox's own words for a file that is not there. A link that leads nowhere is something else. */
async function notThere(sandbox: LocalSandbox, file: string): Promise<string | undefined> {
  try {
    await sandbox.realPath(file);
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return message.startsWith("No such file or directory: ") &&
      path.basename(message) === path.basename(path.resolve(file))
      ? message
      : undefined;
  }
}
