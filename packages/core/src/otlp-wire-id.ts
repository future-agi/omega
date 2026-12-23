/**
 * The OTLP form of a trace or span id. In a module of its own: the span mapping (`otel-genai-spans.ts`) needs it, and so
 * does the OTLP sink (`otel-egress.ts`), which imports that mapping. Pure: no I/O.
 */
import { createHash } from "node:crypto";

/** `toOtlpWireId` of `otel-egress.ts`, which documents it. */
export function otlpWireId(value: string, hexChars: 16 | 32): string {
  if (value.length === hexChars && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value)) return value;
  const digest = createHash("sha256").update(value).digest("hex").slice(0, hexChars);
  // An all-zero id is invalid in OTLP and means "absent". Astronomically unlikely, cheap to exclude.
  return /^0+$/.test(digest) ? digest.slice(0, hexChars - 1) + "1" : digest;
}
