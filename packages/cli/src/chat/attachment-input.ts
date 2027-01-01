import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { ContentPart } from "@omega/core";
import { assertPlainAttachmentFile, loadImagePart, type ImagePart } from "./image-input.js";

/** Maximum number of launch attachments in one submitted turn. */
export const CHAT_ATTACHMENT_MAX_COUNT = 8;
/** Maximum combined raw bytes for launch attachments. */
export const CHAT_ATTACHMENT_MAX_BYTES = 20_000_000;

export interface ChatAttachmentRef {
  readonly kind: "image" | "file";
  readonly path: string;
}

export interface ChatAttachmentInputResult {
  readonly parts: readonly ContentPart[];
  readonly notices: readonly string[];
}

interface AttachmentFile {
  readonly absolutePath: string;
  readonly name: string;
  readonly bytes: Buffer;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".ts": "text/typescript",
  ".tsx": "text/tsx",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".xml": "application/xml",
};

const TEXT_EXTENSIONS = new Set([
  ".csv",
  ".html",
  ".htm",
  ".json",
  ".md",
  ".txt",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".yaml",
  ".yml",
  ".xml",
]);

function extensionOf(filePath: string): string {
  return path.extname(filePath).toLowerCase();
}

function mimeTypeFor(filePath: string): string {
  return MIME_BY_EXT[extensionOf(filePath)] ?? "application/octet-stream";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function attachmentError(ref: ChatAttachmentRef, message: string): Error {
  return new Error(`could not attach ${ref.kind} "${ref.path}": ${message}`);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isProtectedPath(candidate: string): boolean {
  return candidate
    .split(path.sep)
    .some(
      (part) =>
        part === ".git" ||
        part === "secrets" ||
        part === ".ssh" ||
        part === ".env" ||
        part.startsWith(".env.") ||
        /^id_(?:rsa|dsa|ecdsa|ed25519)$/u.test(part),
    );
}

function signatureMatches(filePath: string, bytes: Buffer): boolean {
  const extension = extensionOf(filePath);
  if (extension === ".pdf") return bytes.subarray(0, 5).toString("latin1") === "%PDF-";
  if (extension === ".png")
    return bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (extension === ".jpg" || extension === ".jpeg")
    return bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (extension === ".gif")
    return (
      bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
      bytes.subarray(0, 6).toString("ascii") === "GIF89a"
    );
  if (extension === ".webp")
    return (
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP"
    );
  return true;
}

async function readAttachmentFile(
  ref: ChatAttachmentRef,
  workspaceRoot: string,
): Promise<AttachmentFile> {
  const absolutePath = path.isAbsolute(ref.path)
    ? path.resolve(ref.path)
    : path.resolve(workspaceRoot, ref.path);
  let metadata: Awaited<ReturnType<typeof lstat>>;
  let realWorkspace: string;
  let realFile: string;
  try {
    await assertPlainAttachmentFile(absolutePath, ref.path, ref.kind, workspaceRoot);
    metadata = await lstat(absolutePath);
    realWorkspace = await realpath(workspaceRoot);
    realFile = await realpath(absolutePath);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("is not a regular file")) {
      throw attachmentError(ref, "the path is not a regular file");
    }
    throw attachmentError(ref, msg);
  }
  if (!metadata.isFile()) {
    throw attachmentError(ref, "the path is not a regular file");
  }
  if (!isInside(realWorkspace, realFile) || isProtectedPath(realFile)) {
    throw attachmentError(ref, "the path is outside the trusted workspace or is protected");
  }
  if (metadata.size > CHAT_ATTACHMENT_MAX_BYTES) {
    throw attachmentError(
      ref,
      `the file is ${formatBytes(metadata.size)}; the per-file limit is ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)}`,
    );
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      absolutePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK,
    );
    const openedMeta = await handle.stat();
    if (!openedMeta.isFile()) {
      throw attachmentError(ref, "the path is not a regular file");
    }
    if (openedMeta.size > CHAT_ATTACHMENT_MAX_BYTES) {
      throw attachmentError(
        ref,
        `the file is ${formatBytes(openedMeta.size)}; the per-file limit is ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)}`,
      );
    }
    const bytes = await handle.readFile();
    if (!signatureMatches(absolutePath, bytes))
      throw attachmentError(ref, "the file extension does not match its contents");
    if (bytes.byteLength > CHAT_ATTACHMENT_MAX_BYTES) {
      throw attachmentError(
        ref,
        `the file grew past the ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)} per-file limit while it was read`,
      );
    }
    return { absolutePath: realFile, name: path.basename(realFile), bytes };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("could not attach ")) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
      throw attachmentError(ref, "the path is not a regular file");
    }
    throw attachmentError(ref, error instanceof Error ? error.message : String(error));
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function textPart(file: AttachmentFile, mimeType: string): ContentPart {
  const content = file.bytes.toString("utf8");
  return {
    type: "text",
    text: `<file name=${JSON.stringify(file.name)} mimeType=${JSON.stringify(mimeType)}>\n${content}\n</file>`,
  };
}

function binaryPart(file: AttachmentFile, mimeType: string): ContentPart {
  return {
    type: "file",
    mimeType,
    data: file.bytes.toString("base64"),
    filename: file.name,
  };
}

/**
 * Read launch-level --image/--attach values into provider content parts.
 * Text-like documents become bounded text context so they work on text-only models; binary documents
 * remain file parts and are filtered by the caller when the selected model does not advertise files.
 */
export async function buildChatAttachmentInput(
  refs: readonly ChatAttachmentRef[],
  options: { readonly workspaceRoot: string; readonly signal?: AbortSignal },
): Promise<ChatAttachmentInputResult> {
  if (refs.length === 0) return { parts: [], notices: [] };
  if (refs.length > CHAT_ATTACHMENT_MAX_COUNT) {
    throw new Error(
      `too many chat attachments (${refs.length}); the limit is ${CHAT_ATTACHMENT_MAX_COUNT} files per turn`,
    );
  }

  const parts: ContentPart[] = [];
  const notices: string[] = [];
  let totalBytes = 0;
  for (const ref of refs) {
    if (options.signal?.aborted === true) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("attachment loading was aborted");
    }
    if (ref.kind === "image") {
      try {
        const absolutePath = path.isAbsolute(ref.path)
          ? path.resolve(ref.path)
          : path.resolve(options.workspaceRoot, ref.path);
        try {
          await assertPlainAttachmentFile(absolutePath, ref.path, "image", options.workspaceRoot);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (msg.includes("is not a regular file")) {
            throw attachmentError(ref, "the path is not a regular file");
          }
          throw attachmentError(ref, msg);
        }
        const [realWorkspace, realFile] = await Promise.all([
          realpath(options.workspaceRoot),
          realpath(absolutePath),
        ]);
        if (!isInside(realWorkspace, realFile) || isProtectedPath(realFile))
          throw attachmentError(ref, "the path is outside the trusted workspace or is protected");
        const part = await loadImagePart(
          { kind: "file", value: absolutePath },
          {
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            workspaceRoot: options.workspaceRoot,
          },
        );
        const bytes = part.data === undefined ? 0 : Buffer.byteLength(part.data, "base64");
        totalBytes += bytes;
        if (totalBytes > CHAT_ATTACHMENT_MAX_BYTES) {
          throw new Error(
            `combined attachments exceed the ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)} limit`,
          );
        }
        parts.push(part);
        notices.push(`  ↳ attached image ${path.basename(realFile)} (${formatBytes(bytes)})`);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.startsWith("combined attachments") ||
            error.message.startsWith("could not attach "))
        )
          throw error;
        throw attachmentError(ref, error instanceof Error ? error.message : String(error));
      }
      continue;
    }

    const file = await readAttachmentFile(ref, options.workspaceRoot);
    totalBytes += file.bytes.byteLength;
    if (totalBytes > CHAT_ATTACHMENT_MAX_BYTES) {
      throw attachmentError(
        ref,
        `combined attachments exceed the ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)} limit`,
      );
    }
    const mimeType = mimeTypeFor(file.name);
    if (TEXT_EXTENSIONS.has(extensionOf(file.name))) {
      parts.push(textPart(file, mimeType));
      notices.push(`  ↳ attached ${file.name} as text (${formatBytes(file.bytes.byteLength)})`);
    } else if (mimeType.startsWith("image/")) {
      const image: ImagePart = {
        type: "image",
        mimeType,
        data: file.bytes.toString("base64"),
        imageDetail: "original",
      };
      parts.push(image);
      notices.push(`  ↳ attached image ${file.name} (${formatBytes(file.bytes.byteLength)})`);
    } else {
      parts.push(binaryPart(file, mimeType));
      notices.push(
        `  ↳ attached ${file.name} (${mimeType}, ${formatBytes(file.bytes.byteLength)})`,
      );
    }
  }
  return { parts, notices };
}
