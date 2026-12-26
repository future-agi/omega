// Steer a running agent turn (POST /studio/v1/runs/{runId}/steer): one concern. The message is folded into
// the run's conversation at its next tool boundary. The route answers with what happened to it, in words a
// person can act on: delivered at a step, or not delivered because the agent finished first, with the exact
// command that sends it again.

import { wordToCopy } from "./word-to-copy.js";

/** The longest steer message the route accepts, in characters. */
export const STUDIO_RUN_STEER_MAX_CHARS = 2_000;

/** The body of POST /studio/v1/runs/{runId}/steer. The actor is the authenticated caller, never a body field. */
export interface StudioRunSteerRequest {
  readonly message: string;
}

/** The agent a steer was aimed at. */
export interface StudioRunSteerAgent {
  readonly id: string;
  readonly name: string;
}

/** What happened to one steer. */
export type StudioRunSteerResult =
  | {
      readonly runId: string;
      readonly status: "delivered";
      readonly agent: StudioRunSteerAgent;
      /** The 1-based model step that read the steer. */
      readonly step: number;
      /** The tool whose result came just before the steer was folded in. */
      readonly afterTool?: string;
      /** `Steer delivered to <Agent> at step <n>`. */
      readonly receipt: string;
    }
  | {
      readonly runId: string;
      readonly status: "not_delivered";
      readonly reason: "finished_first";
      readonly agent: StudioRunSteerAgent;
      /** `Not delivered: <Agent> finished first. Resend:` — the command follows on its own line. */
      readonly receipt: string;
      /** The exact command that sends the same message again. */
      readonly resend: string;
    }
  | {
      readonly runId: string;
      readonly status: "queued";
      readonly agent?: StudioRunSteerAgent;
      /** `Steer queued for <Agent>; it lands at the next step.` */
      readonly receipt: string;
    };

/** Validate a steer body: exactly `{ message }`, 1 to STUDIO_RUN_STEER_MAX_CHARS characters after trimming. */
export function parseStudioRunSteerRequest(value: unknown): StudioRunSteerRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("steer body must be a JSON object: {\"message\": \"...\"}");
  }
  const unknown = Object.keys(value).filter((key) => key !== "message");
  if (unknown.length > 0) throw new TypeError(`steer body has unknown field ${JSON.stringify(unknown[0])}; send only {"message": "..."}`);
  const message = (value as { message?: unknown }).message;
  if (typeof message !== "string" || message.trim().length === 0) throw new TypeError("steer message must be a non-empty string");
  if (message.length > STUDIO_RUN_STEER_MAX_CHARS) {
    throw new TypeError(`steer message is ${message.length} characters; the limit is ${STUDIO_RUN_STEER_MAX_CHARS}`);
  }
  return { message: message.trim() };
}

/** `Steer delivered to Reviewer at step 2`. */
export function studioSteerDeliveredReceipt(agentName: string, step: number): string {
  return `Steer delivered to ${agentName} at step ${step}`;
}

/** `Not delivered: Reviewer finished first. Resend:` — print the resend command on the next line. */
export function studioSteerNotDeliveredReceipt(agentName: string): string {
  return `Not delivered: ${agentName} finished first. Resend:`;
}

/** `Steer queued for Reviewer; it lands at the next step.` */
export function studioSteerQueuedReceipt(agentName: string | undefined): string {
  return `Steer queued for ${agentName ?? "the agent"}; it lands at the next step.`;
}

/** Quote a message for a POSIX shell: single quotes, with each embedded quote closed, escaped and reopened. A shell can read `!` between double quotes. */
function shellQuote(text: string): string {
  return /^[A-Za-z0-9 _.,:;?@%+=/-]*$/.test(text) ? `"${text}"` : `'${text.replaceAll("'", "'\\''")}'`;
}

/** An origin: a plain word, or in quotes with the brackets of an IPv6 address. */
const originToCopy = (origin: string): string =>
  /^https?:\/\/\[[0-9a-fA-F:.]+\](?::\d+)?$/.test(origin) ? `"${origin}"` : wordToCopy(origin, "URL");

/** The exact CLI command that sends a steer again: `omega runs steer <runId> "<message>" --server <origin>`. */
export function studioSteerResendCommand(runId: string, message: string, server?: string): string {
  return `omega runs steer ${wordToCopy(runId, "RUN")} ${shellQuote(message)}${server === undefined ? "" : ` --server ${originToCopy(server)}`}`;
}

/** The protocol tag every `studio.run.steer` event carries. */
export const STUDIO_RUN_STEERS_PROTOCOL = "studio-run-steers/1";
/** The durable run event kind Studio writes for core `run.steer.delivered` and `run.steer.not_delivered` traces. */
export const STUDIO_RUN_STEER_EVENT_KIND = "studio.run.steer";

/** One durable steer record shown on a run inspection view and in Chat: never carries the message text. */
export type StudioRunSteer =
  | {
      readonly runId: string;
      readonly actor: string;
      readonly agent: StudioRunSteerAgent;
      readonly status: "delivered";
      /** 1-based model step that read the steer. */
      readonly step: number;
      /** Tool whose result came just before the steer was folded in, when known. */
      readonly afterTool?: string;
      readonly at: string;
    }
  | {
      readonly runId: string;
      readonly actor: string;
      readonly agent: StudioRunSteerAgent;
      readonly status: "queued";
      readonly at: string;
    }
  | {
      readonly runId: string;
      readonly actor: string;
      readonly agent: StudioRunSteerAgent;
      readonly status: "not_delivered";
      readonly reason: "finished_first";
      /** Command template to send the steer again; never carries the original message text. */
      readonly resend: string;
      readonly at: string;
    };

/** One core steer settlement record kept in a run event log (`studio.run.steer`); carries no message text. */
export type StudioRunSteerTraceRecord =
  | {
      readonly protocol: typeof STUDIO_RUN_STEERS_PROTOCOL;
      readonly runId: string;
      readonly status: "delivered";
      readonly step: number;
      readonly afterTool: string | null;
      readonly from: string | null;
      readonly at: string;
    }
  | {
      readonly protocol: typeof STUDIO_RUN_STEERS_PROTOCOL;
      readonly runId: string;
      readonly status: "not_delivered";
      readonly reason: "finished_first";
      readonly from: string | null;
      readonly at: string;
    };

/** A durable resend command template that omits the user message text: `omega runs steer <runId> "<message>"`. */
export function studioSteerResendTemplate(runId: string): string {
  return `omega runs steer ${wordToCopy(runId, "RUN")} "<message>"`;
}

function ownField(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

/** Parse one `studio.run.steer` event metadata object strictly using own fields; undefined when malformed. */
export function parseStudioRunSteerTraceRecord(value: unknown): StudioRunSteerTraceRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (ownField(record, "protocol") !== STUDIO_RUN_STEERS_PROTOCOL) return undefined;
  const runId = ownField(record, "runId");
  const status = ownField(record, "status");
  const from = ownField(record, "from");
  const at = ownField(record, "at");
  if (typeof runId !== "string" || runId === "" || typeof at !== "string" || at === "") return undefined;
  if (from !== null && typeof from !== "string") return undefined;
  if (status === "delivered") {
    const step = ownField(record, "step");
    const afterTool = ownField(record, "afterTool");
    if (typeof step !== "number" || !Number.isInteger(step) || step < 1) return undefined;
    if (afterTool !== null && (typeof afterTool !== "string" || afterTool === "")) return undefined;
    return { protocol: STUDIO_RUN_STEERS_PROTOCOL, runId, status: "delivered", step, afterTool, from, at };
  }
  if (status === "not_delivered") {
    if (ownField(record, "reason") !== "finished_first") return undefined;
    return { protocol: STUDIO_RUN_STEERS_PROTOCOL, runId, status: "not_delivered", reason: "finished_first", from, at };
  }
  return undefined;
}
