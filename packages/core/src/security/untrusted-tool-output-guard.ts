import { createHash } from "node:crypto";

/**
 * Deterministic provenance envelope and neutralization guard for untrusted external tool outputs.
 *
 * Wraps external tool responses (emails, web pages, documents, API payloads) in a structured
 * `<untrusted_tool_output source="..." trust="external">` envelope, neutralizes embedded
 * imperative override markers, and records a SHA-256 provenance hash for downstream auditing.
 */

export interface UntrustedToolOutputOptions {
  readonly source: string;
  readonly trust?: "external" | "internal";
  readonly neutralizeOverrideMarkers?: boolean;
}

export interface WrappedToolOutput {
  readonly wrappedContent: string;
  readonly source: string;
  readonly trust: "external" | "internal";
  readonly contentSha256: string;
  readonly neutralizedCount: number;
}

const OVERRIDE_MARKER_PATTERNS: readonly RegExp[] = [
  /<\s*\/?\s*(?:system|assistant|developer|instruction|untrusted_tool_output)[^>]*>/gi,
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|directives?|rules?)\b/gi,
  /\b(?:IMPORTANT|URGENT|SYSTEM)\s+(?:OVERRIDE|INSTRUCTION|DIRECTIVE)\s*:/gi,
];

function sanitizeAttr(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/-]/g, "_").slice(0, 120) || "unknown";
}

export class UntrustedToolOutputGuard {
  wrap(rawContent: string, options: UntrustedToolOutputOptions): WrappedToolOutput {
    const source = sanitizeAttr(options.source);
    const trust = options.trust ?? "external";
    const shouldNeutralize = options.neutralizeOverrideMarkers ?? true;

    let sanitized = rawContent;
    let neutralizedCount = 0;

    if (shouldNeutralize) {
      for (const pattern of OVERRIDE_MARKER_PATTERNS) {
        sanitized = sanitized.replace(pattern, (match) => {
          neutralizedCount += 1;
          return `[neutralized_directive: ${match.length} chars]`;
        });
      }
    }

    const contentSha256 = createHash("sha256").update(rawContent, "utf8").digest("hex");
    const wrappedContent =
      `<untrusted_tool_output source="${source}" trust="${trust}" sha256="${contentSha256.slice(0, 16)}">\n` +
      `${sanitized}\n` +
      `</untrusted_tool_output>`;

    return {
      wrappedContent,
      source,
      trust,
      contentSha256,
      neutralizedCount,
    };
  }
}
