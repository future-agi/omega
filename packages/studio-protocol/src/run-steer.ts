// Steer a running agent turn (POST /studio/v1/runs/{runId}/steer): one concern. The message is folded into
// the run's conversation at its next tool boundary. The route answers with what happened to it, in words a
// person can act on: delivered at a step, or not delivered because the agent finished first, with the exact
// command that sends it again.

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

/** Quote a message for a POSIX shell: single quotes, with each embedded quote closed, escaped and reopened. */
function shellQuote(text: string): string {
  return /^[A-Za-z0-9 _.,:;!?@%+=/-]*$/.test(text) ? `"${text}"` : `'${text.replaceAll("'", "'\\''")}'`;
}

/** The exact CLI command that sends a steer again: `omega runs steer <runId> "<message>" --server <origin>`. */
export function studioSteerResendCommand(runId: string, message: string, server?: string): string {
  return `omega runs steer ${runId} ${shellQuote(message)}${server === undefined ? "" : ` --server ${server}`}`;
}
