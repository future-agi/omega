// The files an answer sends (render/answer-shape.ts), a separate chunk that story/AnswerView.tsx loads through
// app/lazy-chunk.ts: one row each with its name, decoded size and, for a turn's answer, who sent it; its base64 data is
// not text to show. Open and Download use one object URL made from its bytes with a type that cannot run in Studio's
// origin (fileBlobType), revoked when the row unmounts; Open is offered only for a type a tab shows as data. A file by
// an http or https URL opens that URL. Both open in a new tab with noopener.

import { useEffect, useState, type ReactElement } from "react";
import type { AnswerFile } from "./answer-shape.js";

export interface AnswerFilesProps {
  readonly files: readonly AnswerFile[];
  /** The agent whose turn sent them (a turn's answer); the step view names no sender. */
  readonly sentBy?: string | undefined;
  /** The turn came from a chat channel, so a file the serve holds back says so (the serve's caps: channel-files.ts). */
  readonly channel?: boolean | undefined;
}

const EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["text/plain", ".txt"], ["text/csv", ".csv"], ["text/markdown", ".md"], ["application/json", ".json"], ["application/pdf", ".pdf"],
  ["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/gif", ".gif"], ["image/webp", ".webp"], ["audio/mpeg", ".mp3"], ["video/mp4", ".mp4"]
]);
const baseType = (mimeType: string | undefined): string => mimeType?.split(";", 1)[0]?.trim() ?? "";

/** The name a file downloads as: its own, else `file` with its type's extension. */
export function fileName(file: AnswerFile): string {
  return file.name ?? `file${EXTENSIONS.get(baseType(file.mimeType)) ?? ""}`;
}

const TEXT_TYPES: ReadonlySet<string> = new Set(["text/plain", "text/csv", "text/markdown", "application/json"]);
const SHOWN_TYPES: ReadonlySet<string> = new Set(["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp",
  "audio/mpeg", "audio/ogg", "audio/wav", "audio/mp4", "audio/webm", "video/mp4", "video/webm"]);

/**
 * The type a file's object URL is made with, and whether Open shows it in a tab: text as plain text; images, PDF, audio
 * and video as themselves. Any other type (HTML, SVG, scripts) would run in Studio's origin, so it downloads only.
 */
export function fileBlobType(mimeType: string | undefined): { readonly type: string; readonly opens: boolean } {
  const base = baseType(mimeType);
  if (TEXT_TYPES.has(base)) return { type: "text/plain;charset=utf-8", opens: true };
  if (SHOWN_TYPES.has(base)) return { type: base, opens: true };
  return { type: "application/octet-stream", opens: false };
}

/** The bytes of base64 data, or undefined when the browser cannot decode it. */
function decoded(data: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const text = atob(data);
    const bytes = new Uint8Array(new ArrayBuffer(text.length));
    for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
    return bytes;
  } catch { return undefined; }
}

// Its styles are inline: this chunk loads after the page, so they stay outside the initial load (build/budgets.mjs).
const ROW = { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 12px", padding: "8px 12px", border: "1px solid var(--border)", borderRadius: 8 } as const;
const META = { fontSize: 13, color: "var(--text-2)" } as const;
const ACTION = { display: "inline-flex", alignItems: "center", marginLeft: 8 } as const;

const MIB = 1024 * 1024;
/** Per file, why a channel reply holds it back (10 files, 20 MiB each, 25 MiB in all), or "" when it goes out. */
function heldBack(files: readonly AnswerFile[], agent: string): string[] {
  let count = 0, total = 0;
  return files.map((file) => {
    const bytes = file.bytes ?? 0, ask = `Ask ${agent} for`, why = file.data === undefined ? ""
      : count >= 10 ? `too many files (the limit is 10 in one reply). ${ask} the rest in another message.`
      : bytes > 20 * MIB ? `too large (${file.size}; the limit is 20 MB). ${ask} a smaller copy, or download it here.`
      : total + bytes > 25 * MIB ? `over the 25 MB limit for one reply. Ask ${agent} to send it in a separate message.` : "";
    if (why === "") { count += 1; total += bytes; }
    return why === "" ? "" : `Not sent to the chat: ${why}`;
  });
}

export function AnswerFiles({ files, sentBy, channel }: AnswerFilesProps): ReactElement {
  const held = channel === true ? heldBack(files, sentBy ?? "the agent") : [];
  return (
    <ul style={{ listStyle: "none", margin: "4px 0 0", padding: 0, display: "grid", gap: 6 }} aria-label={files.length === 1 ? "File" : "Files"}>
      {files.map((file, index) => (
        <li key={index} style={ROW} data-testid="answer-file">
          <span style={{ fontWeight: 500, overflowWrap: "anywhere" }} data-testid="answer-file-name">{file.name ?? "Unnamed file"}</span>
          {file.size !== undefined && <span style={META}>{file.size}</span>}
          {held[index] ? <span style={META} data-testid="answer-file-held">{held[index]}</span>
            : sentBy !== undefined && <span style={META}>Sent by {sentBy} in this turn</span>}
          {file.unreadable ? <span style={META}>Studio could not read this file's data.</span> : <FileActions file={file} />}
        </li>
      ))}
    </ul>
  );
}

function FileActions({ file }: { readonly file: AnswerFile }): ReactElement | null {
  const [url, setUrl] = useState<string>();
  const { type, opens } = fileBlobType(file.mimeType);
  useEffect(() => {
    const bytes = file.data === undefined ? undefined : decoded(file.data);
    if (bytes === undefined) { setUrl(undefined); return undefined; }
    const made = URL.createObjectURL(new Blob([bytes], { type }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file.data, type]);
  const name = fileName(file);
  const href = file.url ?? url;
  if (href === undefined) return null;
  return (
    <span style={{ marginLeft: "auto" }}>
      {(file.url !== undefined || opens) && (
        <a className="link-button" style={ACTION} href={href} target="_blank" rel="noopener noreferrer" data-testid="answer-file-open"
          aria-label={`Open ${name} in a new tab`}>Open</a>
      )}
      {file.url === undefined && (
        <a className="link-button" style={ACTION} href={href} download={name} data-testid="answer-file-download" aria-label={`Download ${name}`}>Download</a>
      )}
    </span>
  );
}
