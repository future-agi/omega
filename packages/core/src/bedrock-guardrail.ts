import { ownField, regExpTest } from "./own-fields.js";
import type { JsonObject } from "./types.js";

/** The `guardrail` option of a Bedrock provider: an Amazon Bedrock Guardrail that Converse applies to the input and the answer. */
export interface BedrockGuardrailOptions {
  /** The guardrail id (`gr1a2b3c4d5e`) or its ARN. */
  readonly id: string;
  /** The guardrail version: `DRAFT` or a version number. */
  readonly version: string;
  /**
   * Whether Bedrock returns the guardrail's assessment. Omega reads each assessment's action only. With `disabled`
   * every intervention is a block; use `enabled` to let an anonymized answer through.
   *
   * @default "disabled"
   */
  readonly trace?: "disabled" | "enabled" | "enabled_full";
  /**
   * How ConverseStream applies the guardrail: `sync` holds each chunk until it is assessed, `async` streams at once and
   * assesses afterwards. Sent on streamed calls only. When absent, Bedrock's default.
   */
  readonly streamProcessingMode?: "sync" | "async";
}

const FIELDS = ["id", "version", "trace", "streamProcessingMode"] as const;
const ID = /^(?:[a-z0-9]{1,64}|arn:aws(?:-[a-z]+)*:bedrock:[a-z0-9-]{1,20}:[0-9]{12}:guardrail\/[a-z0-9]{1,64})$/;
const VERSION = /^(?:DRAFT|[1-9][0-9]{0,7})$/;

/** A validated guardrail option. The error names the field, not its value. */
export function checkBedrockGuardrail(value: unknown): BedrockGuardrailOptions {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("guardrail must be an object with an id and a version.");
  for (const key of Object.keys(value)) if (!(FIELDS as readonly string[]).includes(key)) throw new TypeError("guardrail has an unsupported field.");
  const id = ownField(value, "id");
  if (typeof id !== "string" || !regExpTest(ID, id)) throw new TypeError("guardrail.id must be a guardrail id or ARN.");
  const version = ownField(value, "version");
  if (typeof version !== "string" || !regExpTest(VERSION, version)) throw new TypeError("guardrail.version must be DRAFT or a version number.");
  const trace = ownField(value, "trace");
  if (trace !== undefined && trace !== "disabled" && trace !== "enabled" && trace !== "enabled_full") throw new TypeError("guardrail.trace must be disabled, enabled or enabled_full.");
  const mode = ownField(value, "streamProcessingMode");
  if (mode !== undefined && mode !== "sync" && mode !== "async") throw new TypeError("guardrail.streamProcessingMode must be sync or async.");
  return Object.freeze({ id, version, ...(trace !== undefined ? { trace } : {}), ...(mode !== undefined ? { streamProcessingMode: mode } : {}) });
}

/** The `guardrailConfig` of a Converse (or, with `stream`, ConverseStream) body. */
export function bedrockGuardrailConfig(guardrail: BedrockGuardrailOptions, stream: boolean): JsonObject {
  return {
    guardrailIdentifier: guardrail.id,
    guardrailVersion: guardrail.version,
    trace: guardrail.trace ?? "disabled",
    ...(stream && guardrail.streamProcessingMode !== undefined ? { streamProcessingMode: guardrail.streamProcessingMode } : {})
  };
}

/**
 * What a response's guardrail trace says about the intervention, from the `action` of its assessments alone:
 * `blocked` when any assessment blocked, `anonymized` when the assessments only masked, `unknown` when the trace holds
 * neither. No match text, model output or other trace value is read or kept.
 */
export function guardrailVerdict(trace: unknown): "blocked" | "anonymized" | "unknown" {
  let blocked = false;
  let anonymized = false;
  let visited = 0;
  const walk = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== "object" || depth > 12 || visited++ > 5000) return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    for (const key of Object.keys(node)) {
      const item = ownField(node, key);
      if (key === "action") {
        if (item === "BLOCKED") blocked = true;
        else if (item === "ANONYMIZED") anonymized = true;
      } else if (key !== "modelOutput" && key !== "match") walk(item, depth + 1);
    }
  };
  const guardrail = trace !== null && typeof trace === "object" ? ownField(trace, "guardrail") : undefined;
  walk(guardrail, 0);
  return blocked ? "blocked" : anonymized ? "anonymized" : "unknown";
}
