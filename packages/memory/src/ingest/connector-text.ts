/**
 * PLAIN TEXT / MARKDOWN connector — the identity case, kept explicit.
 *
 * It would be tempting to let the registry "fall back to text" for anything it does not recognise.
 * That is precisely the behaviour that turns a PDF into 200KB of compressed noise stored as memory,
 * and a `.docx` (a ZIP) into a record whose content begins `PK`. The registry therefore fails closed
 * and this connector is the explicit, opt-in identity path for sources that really are text.
 *
 * It emits ONE segment for the whole document, which is the honest unit for a file with no declared
 * internal structure — the markdown chunker underneath still splits on headings and paragraphs
 * exactly as it does today, so prose behaviour is unchanged and the eval numbers for prose cannot
 * move because this exists.
 */

import { sourceExtensionOf, sourceStemOf, sourceText } from "./connector-tabular.js";
import type { MemorySourceConnector, MemoryConnectorParse, MemoryConnectorSource } from "./connector-types.js";
import { memIngFail } from "./types.js";

const TEXT_EXTENSIONS = ["txt", "md", "markdown", "mdx", "rst", "log", "text"] as const;
const TEXT_MEDIA_TYPES = ["text/plain", "text/markdown", "text/x-markdown"] as const;

/**
 * A NUL byte in the first kilobyte is the classic binary sniff, and it is the guard that stops a
 * mis-labelled binary being stored as text under a valid provenance chain.
 */
function looksBinary(text: string): boolean {
  return text.slice(0, 1024).includes("\u0000");
}

/**
 * Create a text/Markdown connector emitting one document segment. Parsing rejects blank text, or text with a NUL
 * within its first 1,024 UTF-16 code units (later NULs are not checked).
 */
export function textConnector(): MemorySourceConnector {
  return {
    id: "text",
    extensions: [...TEXT_EXTENSIONS],
    mediaTypes: [...TEXT_MEDIA_TYPES],
    canHandle(source: MemoryConnectorSource): boolean {
      const extension = sourceExtensionOf(source);
      if (extension !== undefined) {
        return (TEXT_EXTENSIONS as readonly string[]).includes(extension);
      }
      const mediaType = source.mediaType?.split(";")[0]?.trim().toLowerCase();
      return mediaType !== undefined && (TEXT_MEDIA_TYPES as readonly string[]).includes(mediaType);
    },
    parse(source: MemoryConnectorSource): MemoryConnectorParse {
      const text = sourceText(source);
      if (looksBinary(text)) {
        memIngFail(
          "MEMING_UNREADABLE_SOURCE",
          `Source "${source.uri}" was offered as text but contains NUL bytes, so it is binary. ` +
            "Storing it would write unrecallable noise under a valid provenance chain.",
          { uri: source.uri }
        );
      }
      if (text.trim().length === 0) {
        memIngFail("MEMING_EMPTY_SOURCE", `Source "${source.uri}" has no text.`, { uri: source.uri });
      }
      const title = sourceStemOf(source);
      return {
        connectorId: "text",
        sourceFormat: sourceExtensionOf(source) === "md" ? "markdown" : "text",
        ...(title !== undefined ? { title } : {}),
        segments: [
          {
            text,
            ...(title !== undefined ? { headingPath: [title] } : {}),
            unit: { type: "document", ordinal: 1, sourceStart: 0, sourceEnd: text.length }
          }
        ],
        dropped: [],
        warnings: []
      };
    }
  };
}
